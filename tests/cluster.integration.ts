import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { WebSocket } from 'ws';
import test from 'node:test';
import type { WorldMessage, WorldOwner, WorldView } from '../shared/protocol.js';

const databaseUrl = process.env.ECOTONE_CLUSTER_TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('Set ECOTONE_CLUSTER_TEST_DATABASE_URL to a disposable PostgreSQL database.');
const secret = 'cluster-test-worker-secret-with-32-plus-characters';
const children: { child: ChildProcess; output: () => string }[] = [];
const pool = new Pool({ connectionString: databaseUrl, max: 2 });

async function port() {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const value = address.port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return value;
}

function launch(args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, args, { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', value => output += value);
  child.stderr.on('data', value => output += value);
  const proc = { child, output: () => output };
  children.push(proc);
  return proc;
}

async function waitFor<T>(get: () => T | undefined | Promise<T | undefined>, timeout = 12000): Promise<T> {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const found = await get();
    if (found !== undefined) return found;
    await delay(50);
  }
  throw new Error('Timed out waiting for cluster state.');
}

async function http(base: string, path: string, method = 'GET', payload?: unknown, cookie?: string) {
  return fetch(base + path, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(payload ? { 'Content-Type': 'application/json' } : {}) }, body: payload ? JSON.stringify(payload) : undefined });
}

async function stop(proc: { child: ChildProcess; output: () => string }, signal: NodeJS.Signals = 'SIGTERM') {
  if (proc.child.exitCode !== null || proc.child.signalCode !== null) return;
  const exited = once(proc.child, 'exit');
  proc.child.kill(signal);
  await exited;
}

function socket(url: string, headers?: Record<string, string>) {
  return new WebSocket(url, { headers, handshakeTimeout: 3000 });
}

test('gateway and workers rebalance leased worlds and recover safely', { timeout: 180000 }, async () => {
  const gatewayPort = await port();
  const gatewayUrl = `http://127.0.0.1:${gatewayPort}`;
  const workerPorts = [await port(), await port(), await port()];
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: databaseUrl, WORKER_SECRET: secret, HOST: '127.0.0.1' };
  delete env.RENDER;
  const gateway = launch(['dist/server/main.js', '--gateway'], { ...env, PORT: String(gatewayPort) });
  const worker = (index: number) => launch(['dist/server/worker.js'], { ...env, PORT: String(workerPorts[index]), GATEWAY_URL: gatewayUrl });
  let workers: ReturnType<typeof worker>[] = [];
  const sockets: WebSocket[] = [];
  const ids: string[] = [];
  try {
    await waitFor(async () => (await http(gatewayUrl, '/health').catch(() => undefined))?.ok ? true : undefined);
    workers.push(worker(0), worker(1));
    await waitFor(async () => (await http(gatewayUrl, '/health').then(r => r.json()) as { workers: number }).workers === 2 ? true : undefined);
    const bad = socket(`ws://127.0.0.1:${gatewayPort}/internal/worker`, { authorization: 'Bearer wrong', 'x-ecotone-worker-id': '00000000-0000-4000-8000-000000000000' });
    const authCode = await new Promise<number>(resolve => { bad.once('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0)); bad.once('open', () => resolve(101)); });
    assert.equal(authCode, 401, gateway.output());

    for (let index = 0; index < 5; index++) {
      const response = await http(gatewayUrl, '/api/accounts', 'POST', { username: `cluster${index}`, password: 'cluster-test-password' });
      assert.equal(response.status, 201, gateway.output());
      ids.push((await response.json() as { owner: WorldOwner }).owner.worldId);
    }
    await waitFor(async () => {
      const { rows } = await pool.query(`SELECT owner_id FROM ecotone_worlds WHERE id=ANY($1) AND owner_until>clock_timestamp()`, [ids]);
      return rows.length === ids.length ? true : undefined;
    });
    const allIds = [...ids, 'alder-basin'];
    await waitFor(async () => {
      const { rows } = await pool.query(`SELECT id FROM ecotone_worlds WHERE id=ANY($1) AND owner_until>clock_timestamp()`, [allIds]);
      return rows.length === allIds.length ? true : undefined;
    });
    const initial = await pool.query<{ owner_id: string; count: string }>(`SELECT owner_id,count(*) FROM ecotone_worlds WHERE id=ANY($1) AND owner_until>clock_timestamp() GROUP BY owner_id`, [allIds]);
    assert.equal(initial.rows.length, 2, 'worlds should be distributed to both workers');

    const ownerCookie = (await http(gatewayUrl, '/api/session', 'POST', { username: 'cluster0', password: 'cluster-test-password' })).headers.get('set-cookie')!.split(';')[0];
    const ws = socket(`ws://127.0.0.1:${gatewayPort}/live?world=${ids[0]}`);
    sockets.push(ws);
    const messages: WorldMessage[] = [];
    ws.on('message', data => messages.push(JSON.parse(data.toString()) as WorldMessage));
    const first = await waitFor(() => messages[0]);
    assert.equal(first.type, 'snapshot');
    const assign = { skill: 'gatherer', additionalSkills: ['farmer'], requestId: 'cluster-idempotent-command' };
    assert.equal((await http(gatewayUrl, `/api/worlds/${ids[0]}/bots/bot-1/skill`, 'POST', assign)).status, 401);
    assert.equal((await http(gatewayUrl, `/api/worlds/${ids[0]}/bots/bot-1/skill`, 'POST', assign, ownerCookie)).status, 200);
    assert.equal((await http(gatewayUrl, `/api/worlds/${ids[0]}/bots/bot-1/skill`, 'POST', assign, ownerCookie)).status, 200);
    await waitFor(() => messages.some(message => message.type === 'update' && message.world.history.some(entry => entry.text.startsWith('Player assigned gatherer'))) ? true : undefined);
    const rev = (await http(gatewayUrl, `/api/worlds/${ids[0]}`).then(r => r.json()) as WorldView).revision;
    await waitFor(async () => ((await http(gatewayUrl, `/api/worlds/${ids[0]}`).then(r => r.json()) as WorldView).revision > rev) ? true : undefined);
    ws.terminate();
    const reconnect = socket(`ws://127.0.0.1:${gatewayPort}/live?world=${ids[0]}`);
    sockets.push(reconnect);
    const reconnectMessages: WorldMessage[] = [];
    reconnect.on('message', data => reconnectMessages.push(JSON.parse(data.toString()) as WorldMessage));
    assert.equal((await waitFor(() => reconnectMessages[0])).type, 'snapshot');

    const ownersBeforeScaleUp = await pool.query<{ id: string; owner_id: string; owner_version: string }>(
      'SELECT id,owner_id,owner_version FROM ecotone_worlds WHERE id=ANY($1)', [allIds]);
    const spectators = allIds.map(id => {
      const viewer = socket(`ws://127.0.0.1:${gatewayPort}/live?world=${id}`);
      sockets.push(viewer);
      const spectator: { id: string; firstMessage?: WorldMessage; closeCode?: number } = { id };
      viewer.once('message', data => { spectator.firstMessage = JSON.parse(data.toString()) as WorldMessage; });
      viewer.once('close', code => { spectator.closeCode = code; });
      return spectator;
    });
    const viewsBeforeScaleUp = await Promise.all(spectators.map(viewer => waitFor(() => viewer.firstMessage)));
    assert.ok(viewsBeforeScaleUp.every(message => message.type === 'snapshot'));

    workers.push(worker(2));
    await waitFor(async () => (await http(gatewayUrl, '/health').then(r => r.json()) as { workers: number }).workers === 3 ? true : undefined);
    await waitFor(async () => {
      const { rows } = await pool.query(`SELECT owner_id FROM ecotone_worlds WHERE id=ANY($1) AND owner_until>clock_timestamp()`, [allIds]);
      return rows.length === allIds.length && new Set(rows.map(row => row.owner_id)).size === 3 ? true : undefined;
    }, 30000);
    const stableOwners = await pool.query<{ id: string; owner_id: string; owner_version: string }>(`SELECT id,owner_id,owner_version FROM ecotone_worlds WHERE id=ANY($1)`, [allIds]);
    assert.equal(new Set(stableOwners.rows.map(row => row.owner_id)).size, 3);
    const moved = stableOwners.rows.find(current => {
      const before = ownersBeforeScaleUp.rows.find(previous => previous.id === current.id)!;
      return before.owner_id !== current.owner_id && BigInt(current.owner_version) > BigInt(before.owner_version);
    });
    assert.ok(moved, 'a world should move to another worker under a new lease');
    const movedIndex = spectators.findIndex(viewer => viewer.id === moved.id);
    const closeCode = await waitFor(() => spectators[movedIndex].closeCode);
    assert.equal(closeCode, 1012, 'handoff should close the old stream');

    await waitFor(async () => (await http(gatewayUrl, `/api/worlds/${moved.id}`)).ok ? true : undefined);
    const movedViewer = socket(`ws://127.0.0.1:${gatewayPort}/live?world=${moved.id}`);
    sockets.push(movedViewer);
    let firstMovedMessage: WorldMessage | undefined;
    movedViewer.once('message', data => { firstMovedMessage = JSON.parse(data.toString()) as WorldMessage; });
    const movedSnapshot = await waitFor(() => firstMovedMessage);
    assert.equal(movedSnapshot.type, 'snapshot');
    if (movedSnapshot.type === 'snapshot') {
      assert.equal(movedSnapshot.world.id, moved.id);
      assert.ok(movedSnapshot.world.revision >= viewsBeforeScaleUp[movedIndex].world.revision);
    }

    const termTarget = workers[2];
    await stop(termTarget, 'SIGTERM');
    await waitFor(async () => (await http(gatewayUrl, '/health').then(r => r.json()) as { workers: number }).workers === 2 ? true : undefined);
    await waitFor(async () => (await pool.query(`SELECT count(*) FROM ecotone_worlds WHERE id=ANY($1) AND owner_until>clock_timestamp()`, [allIds])).rows[0].count === '6' ? true : undefined, 30000);
    const postTerm = await pool.query<{ owner_id: string; count: string }>(`SELECT owner_id,count(*) FROM ecotone_worlds WHERE id=ANY($1) AND owner_until>clock_timestamp() GROUP BY owner_id`, [allIds]);
    assert.equal(postTerm.rows.length, 2);

    const killTarget = workers[0];
    const beforeKill = await pool.query<{ id: string; owner_id: string; owner_version: string }>(`SELECT id,owner_id,owner_version FROM ecotone_worlds WHERE id=ANY($1)`, [allIds]);
    killTarget.child.kill('SIGKILL');
    await once(killTarget.child, 'exit');
    // SIGKILL cannot release leases; allow the real 45-second lease to expire.
    await waitFor(async () => {
      const { rows } = await pool.query(`SELECT id FROM ecotone_worlds WHERE id=ANY($1) AND owner_until>clock_timestamp()`, [allIds]);
      return rows.length < allIds.length ? true : undefined;
    }, 60000);
    await waitFor(async () => (await pool.query(`SELECT count(*) FROM ecotone_worlds WHERE id=ANY($1) AND owner_until>clock_timestamp()`, [allIds])).rows[0].count === '6' ? true : undefined, 30000);
    const { rows: history } = await pool.query<{ n: string }>(`SELECT count(*) AS n FROM ecotone_bot_history WHERE world_id=$1 AND entry->>'text' LIKE 'Player assigned gatherer%'`, [ids[0]]);
    assert.equal(history[0].n, '1', 'idempotent skill command should persist once');
    const world = await waitFor(async () => {
      const response = await http(gatewayUrl, `/api/worlds/${ids[0]}`);
      return response.ok ? await response.json() as WorldView : undefined;
    });
    assert.equal(world.bots[0].skill, 'gatherer');
    const final = await pool.query<{ id: string; owner_id: string; owner_version: string }>(`SELECT id,owner_id,owner_version FROM ecotone_worlds WHERE id=ANY($1)`, [allIds]);
    const finalById = new Map(final.rows.map(row => [row.id, row]));
    const recovered = beforeKill.rows.filter(previous => {
      const current = finalById.get(previous.id)!;
      return current.owner_id !== previous.owner_id && BigInt(current.owner_version) > BigInt(previous.owner_version);
    });
    assert.ok(recovered.length > 0, `expired worlds were not reclaimed; gateway=${gateway.output()} workers=${workers.map(item => item.output()).join('\n')}`);
    assert.equal(new Set(final.rows.map(row => row.owner_id)).size, 1, 'the single surviving worker should own all six live worlds');
  } finally {
    for (const ws of sockets) if (ws.readyState === WebSocket.OPEN) ws.terminate();
    for (const proc of children) await stop(proc).catch(() => {});
    await pool.query('DELETE FROM ecotone_bot_history WHERE world_id=ANY($1)', [ids]).catch(() => {});
    await pool.query('DELETE FROM ecotone_worlds WHERE id=ANY($1)', [ids]).catch(() => {});
    await pool.query("DELETE FROM ecotone_bot_history WHERE world_id='alder-basin'").catch(() => {});
    await pool.query("DELETE FROM ecotone_worlds WHERE id='alder-basin'").catch(() => {});
    await pool.query('DELETE FROM ecotone_accounts WHERE world_id=ANY($1)', [ids]).catch(() => {});
  }
});

test('multiple gateways share workers via mesh, elect one placement leader, and survive leader crash without dropping spectators', { timeout: 120000 }, async () => {
  const g1Port = await port();
  const g2Port = await port();
  const g1Url = `http://127.0.0.1:${g1Port}`;
  const g2Url = `http://127.0.0.1:${g2Port}`;
  const workerPorts = [await port(), await port()];
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: databaseUrl, WORKER_SECRET: secret, HOST: '127.0.0.1' };
  delete env.RENDER;
  const g1 = launch(['dist/server/main.js', '--gateway'], { ...env, PORT: String(g1Port) });
  const g2 = launch(['dist/server/main.js', '--gateway'], { ...env, PORT: String(g2Port) });
  const meshEnv = { ...env, GATEWAY_URLS: `${g1Url},${g2Url}` };
  const w1 = launch(['dist/server/worker.js'], { ...meshEnv, PORT: String(workerPorts[0]) });
  const w2 = launch(['dist/server/worker.js'], { ...meshEnv, PORT: String(workerPorts[1]) });
  const sockets: WebSocket[] = [];
  const ids: string[] = [];
  try {
    await Promise.all([
      waitFor(async () => (await http(g1Url, '/health').then(r => r.json()).catch(() => undefined) as { workers?: number } | undefined)?.workers === 2 ? true : undefined),
      waitFor(async () => (await http(g2Url, '/health').then(r => r.json()).catch(() => undefined) as { workers?: number } | undefined)?.workers === 2 ? true : undefined),
    ]);

    const leaderInfo = await waitFor(async () => {
      const h1 = await http(g1Url, '/health').then(r => r.json()) as { placementLeader: boolean };
      const h2 = await http(g2Url, '/health').then(r => r.json()) as { placementLeader: boolean };
      if (Number(h1.placementLeader) + Number(h2.placementLeader) === 1) return { g1Leader: h1.placementLeader, g2Leader: h2.placementLeader };
    });

    const reg = await http(g1Url, '/api/accounts', 'POST', { username: 'mesh0', password: 'cluster-test-password' });
    assert.equal(reg.status, 201, g1.output());
    const cookie = reg.headers.get('set-cookie')!.split(';')[0];
    const worldId = (await reg.json() as { owner: WorldOwner }).owner.worldId;
    ids.push(worldId);

    const standbyUrl = leaderInfo.g1Leader ? g2Url : g1Url;
    const standbyPort = leaderInfo.g1Leader ? g2Port : g1Port;
    const leaderPort = leaderInfo.g1Leader ? g1Port : g2Port;
    const leaderProc = leaderInfo.g1Leader ? g1 : g2;

    const wsLeader = socket(`ws://127.0.0.1:${leaderPort}/live?world=${worldId}`);
    const wsStandby = socket(`ws://127.0.0.1:${standbyPort}/live?world=${worldId}`);
    sockets.push(wsLeader, wsStandby);
    const msgsLeader: WorldMessage[] = [];
    const msgsStandby: WorldMessage[] = [];
    wsLeader.on('message', data => msgsLeader.push(JSON.parse(data.toString()) as WorldMessage));
    wsStandby.on('message', data => msgsStandby.push(JSON.parse(data.toString()) as WorldMessage));
    assert.equal((await waitFor(() => msgsLeader[0])).type, 'snapshot');
    assert.equal((await waitFor(() => msgsStandby[0])).type, 'snapshot');

    // Cross-gateway authenticated write on standby routes cleanly to the owning worker and streams to both gateways
    const skillRes = await http(standbyUrl, `/api/worlds/${worldId}/bots/bot-1/skill`, 'POST', {
      skill: 'gatherer', additionalSkills: ['farmer'], requestId: 'mesh-cross-gateway-skill',
    }, cookie);
    assert.equal(skillRes.status, 200, `standby mutation failed: ${standbyUrl}`);
    await waitFor(() => msgsStandby.some(m => m.type === 'update' && m.world.history.some(e => e.text.startsWith('Player assigned gatherer'))) ? true : undefined);
    await waitFor(() => msgsLeader.some(m => m.type === 'update' && m.world.history.some(e => e.text.startsWith('Player assigned gatherer'))) ? true : undefined);

    // Hard crash active placement leader gateway (SIGKILL) -> surviving gateway keeps workers/streams alive and wins placement leadership
    let standbyClosed = false;
    wsStandby.once('close', () => { standbyClosed = true; });
    leaderProc.child.kill('SIGKILL');
    await once(leaderProc.child, 'exit');

    await waitFor(async () => {
      const h = await http(standbyUrl, '/health').then(r => r.json()) as { workers: number; placementLeader: boolean };
      return h.workers === 2 && h.placementLeader ? true : undefined;
    }, 15000);
    assert.equal(standbyClosed, false, 'surviving gateway live stream must not drop when peer gateway crashes');

    const reg2 = await http(standbyUrl, '/api/accounts', 'POST', { username: 'mesh1', password: 'cluster-test-password' });
    assert.equal(reg2.status, 201);
    const worldId2 = (await reg2.json() as { owner: WorldOwner }).owner.worldId;
    ids.push(worldId2);
    await waitFor(async () => {
      const { rows } = await pool.query('SELECT owner_id FROM ecotone_worlds WHERE id=$1 AND owner_until>clock_timestamp()', [worldId2]);
      return rows.length === 1 ? true : undefined;
    });
  } finally {
    for (const ws of sockets) if (ws.readyState === WebSocket.OPEN) ws.terminate();
    for (const proc of [w1, w2, g1, g2]) await stop(proc).catch(() => {});
    await pool.query('DELETE FROM ecotone_bot_history WHERE world_id=ANY($1)', [ids]).catch(() => {});
    await pool.query('DELETE FROM ecotone_worlds WHERE id=ANY($1)', [ids]).catch(() => {});
    await pool.query("DELETE FROM ecotone_bot_history WHERE world_id='alder-basin'").catch(() => {});
    await pool.query("DELETE FROM ecotone_worlds WHERE id='alder-basin'").catch(() => {});
    await pool.query('DELETE FROM ecotone_accounts WHERE world_id=ANY($1)', [ids]).catch(() => {});
    await pool.query('DELETE FROM ecotone_sessions WHERE username = ANY($1)', [['mesh0', 'mesh1']]).catch(() => {});
    await pool.query("DELETE FROM ecotone_gateway_leader WHERE role='placement'").catch(() => {});
    await pool.end();
  }
});
