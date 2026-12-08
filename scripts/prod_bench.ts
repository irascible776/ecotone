import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { WebSocket } from 'ws';
import { addBotHistory, createWorld, type World } from '../game/world.js';
import { hashPassword } from '../server/api/account_session.js';
import { PostgreSqlWorldStore } from '../server/database/world_store.js';
import { gameDay } from '../game/settings.js';
import type { AtlasPage, WorldMessage } from '../shared/protocol.js';

const defaultGateway = 'https://ecotone-gateway.onrender.com';
const defaultW1 = 'https://ecotone-w1.onrender.com';
const defaultW2 = 'https://ecotone-w2.onrender.com';

function createSupabasePool(connectionString: string) {
  const needsSsl = /supabase\.co|pooler\.supabase\.com|sslmode=require/i.test(connectionString);
  return new Pool({
    connectionString,
    max: 4,
    ...(needsSsl ? { ssl: { rejectUnauthorized: false } } : {}),
  });
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
}

async function fetchJson<T>(url: string, init?: RequestInit & { timeoutMs?: number }): Promise<{ status: number; ms: number; body?: T }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), init?.timeoutMs ?? 60_000);
  const start = performance.now();
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    const ms = performance.now() - start;
    let body: T | undefined;
    try { body = text ? JSON.parse(text) as T : undefined; }
    catch { body = undefined; }
    return { status: response.status, ms, body };
  } finally {
    clearTimeout(timeout);
  }
}

async function wakeAndSnapshot(gateway: string, w1: string, w2: string) {
  const targets = [
    ['gateway', gateway],
    ['w1', w1],
    ['w2', w2],
  ] as const;
  for (const [name, base] of targets) {
    const res = await fetchJson<Record<string, unknown>>(base + '/metrics', { timeoutMs: 90_000 }).catch(error => ({ status: 0, ms: 0, body: { error: String(error) } }));
    console.log(`[metrics:${name}] status=${res.status} rtt=${res.ms.toFixed(1)}ms`, JSON.stringify(res.body));
  }
}

function populateBots(world: World, count: number) {
  const starter = world.bots.slice();
  const skills = ['farmer', 'lumberjack', 'builder', 'gatherer', 'fisher'] as const;
  while (world.bots.length < count) {
    const template = structuredClone(starter[world.bots.length % starter.length]);
    const n = world.bots.length + 1;
    template.id = 'bot-' + n;
    template.name = 'BenchBot' + n;
    template.skill = skills[n % skills.length];
    world.bots.push(template);
    world.events.push({ kind: 'bot thinks', botId: template.id, due: world.time + n * 50, sequence: world.nextSequence++ });
  }
  world.events.sort((a, b) => a.due - b.due || a.sequence - b.sequence);
}

async function runDbBench(connectionString: string, count: number, botsPerWorld: number, historyRows: number) {
  const pool = createSupabasePool(connectionString);
  await pool.query(`
    SELECT pg_advisory_xact_lock(60978201);
    CREATE TABLE IF NOT EXISTS ecotone_worlds (id text PRIMARY KEY, snapshot jsonb NOT NULL, owner_id text, owner_version bigint NOT NULL DEFAULT 0, owner_until timestamptz);
    ALTER TABLE ecotone_worlds ADD COLUMN IF NOT EXISTS population integer;
    ALTER TABLE ecotone_worlds ADD COLUMN IF NOT EXISTS day integer;
    CREATE TABLE IF NOT EXISTS ecotone_bot_history (world_id text REFERENCES ecotone_worlds(id), event_id bigint, entry jsonb NOT NULL, PRIMARY KEY(world_id,event_id));
    ALTER TABLE ecotone_bot_history ADD COLUMN IF NOT EXISTS bot_id text GENERATED ALWAYS AS (entry->>'botId') STORED;
    CREATE INDEX IF NOT EXISTS ecotone_bot_history_bot ON ecotone_bot_history(world_id, bot_id, event_id DESC);
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ecotone_accounts (username text PRIMARY KEY, world_id text UNIQUE, world_name text, password_hash text NOT NULL);
    CREATE TABLE IF NOT EXISTS ecotone_sessions (token_hash text PRIMARY KEY, username text NOT NULL REFERENCES ecotone_accounts(username), expires_at bigint NOT NULL);
  `);

  const pwHash = await hashPassword('bench-only-pass-1234');
  const seedStart = performance.now();
  const sampleWorldId = 'bench-world-001';

  for (let i = 1; i <= count; i++) {
    const suffix = String(i).padStart(3, '0');
    const username = 'bench_' + suffix;
    const worldId = 'bench-world-' + suffix;
    const worldName = 'Bench Basin ' + suffix;
    const world = createWorld(worldId, {
      name: worldName,
      bots: [
        { name: 'Ada', sex: 'female', skill: 'farmer' },
        { name: 'Ben', sex: 'male', skill: 'lumberjack' },
      ],
    });
    populateBots(world, botsPerWorld);
    await pool.query(
      `INSERT INTO ecotone_accounts(username, world_id, world_name, password_hash)
       VALUES($1, $2, $3, $4) ON CONFLICT (username) DO NOTHING`,
      [username, worldId, worldName, pwHash]
    );
    await pool.query(
      `INSERT INTO ecotone_worlds(id, snapshot, population, day)
       VALUES($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`,
      [worldId, JSON.stringify({ ...world, history: [] }), world.bots.length, 1 + Math.floor(world.time / gameDay)]
    );
  }

  // Insert bulk history rows on sampleWorldId to benchmark indexed pagination + bounded tail load
  const baseWorld = createWorld(sampleWorldId);
  for (let h = 1; h <= historyRows; h++) addBotHistory(baseWorld, h % 4 === 0 ? 'bot-1' : 'bot-' + (1 + (h % 4)), 'Bench action #' + h);
  if (historyRows > 0) {
    const ids = baseWorld.history.map(item => item.id);
    const entries = baseWorld.history.map(item => JSON.stringify(item));
    await pool.query(
      `INSERT INTO ecotone_bot_history(world_id, event_id, entry)
       SELECT $1, unnest($2::bigint[]), unnest($3::jsonb[])
       ON CONFLICT DO NOTHING`,
      [sampleWorldId, ids, entries]
    );
    await pool.query(
      `UPDATE ecotone_worlds SET snapshot = jsonb_set(snapshot, '{nextHistoryId}', to_jsonb($2::int)) WHERE id=$1`,
      [sampleWorldId, baseWorld.nextHistoryId]
    );
  }
  console.log(`[db-seed] seeded ${count} worlds x ${botsPerWorld} bots (${count * botsPerWorld} total bots) + ${historyRows} history rows in ${(performance.now() - seedStart).toFixed(1)}ms`);

  // Benchmark PostgreSqlWorldStore load(), save(), renewLease(), and indexed history()
  const store = new PostgreSqlWorldStore(pool, sampleWorldId, 'bench-worker-1');
  const loadStart = performance.now();
  const loaded = await store.load();
  const loadMs = performance.now() - loadStart;

  const saveTimes: number[] = [];
  const renewTimes: number[] = [];
  const histTimes: number[] = [];

  for (let i = 0; i < 8; i++) {
    addBotHistory(loaded, 'bot-1', 'Probe save #' + i);
    loaded.revision++;
    const t0 = performance.now();
    await store.save(loaded);
    saveTimes.push(performance.now() - t0);

    const t1 = performance.now();
    await store.renewLease();
    renewTimes.push(performance.now() - t1);

    const t2 = performance.now();
    const page = await store.history('bot-1', Infinity, 40);
    if (!page.length) throw new Error('Expected indexed history results.');
    histTimes.push(performance.now() - t2);
  }

  // Clear temporary lease so Render workers claim bench worlds immediately
  await pool.query(`UPDATE ecotone_worlds SET owner_id=NULL, owner_until=NULL WHERE id LIKE 'bench-world-%'`);

  console.log(`[db-bench] load(${loaded.history.length} recent history tail)=${loadMs.toFixed(1)}ms`);
  console.log(`[db-bench] dirty save() p50=${percentile(saveTimes, 0.5).toFixed(1)}ms p99=${percentile(saveTimes, 0.99).toFixed(1)}ms`);
  console.log(`[db-bench] clean renewLease() p50=${percentile(renewTimes, 0.5).toFixed(1)}ms p99=${percentile(renewTimes, 0.99).toFixed(1)}ms`);
  console.log(`[db-bench] indexed history(40) p50=${percentile(histTimes, 0.5).toFixed(1)}ms p99=${percentile(histTimes, 0.99).toFixed(1)}ms`);
  await pool.end();
}

async function runLiveLoad(gateway: string, w1: string, w2: string, targetViewers: number, holdSeconds: number) {
  await wakeAndSnapshot(gateway, w1, w2);

  // Discover public worlds via paginated Atlas
  const page1 = await fetchJson<AtlasPage>(gateway + '/api/atlas?page=1&limit=48');
  if (!page1.body?.worlds.length) throw new Error('No worlds returned from /api/atlas.');
  const worldIds = page1.body.worlds.map(world => world.id);
  console.log(`[load] discovered ${page1.body.total} total worlds via paginated atlas (showing ${worldIds.length} on page 1, latency=${page1.ms.toFixed(1)}ms)`);

  // Wait briefly for gateway to assign newly synced DB worlds across workers
  for (let waitAttempt = 0; waitAttempt < 12; waitAttempt++) {
    const snap = await fetchJson<{ worldsKnown?: number; workers?: { worlds: number }[] }>(gateway + '/metrics');
    const assigned = (snap.body?.workers ?? []).reduce((sum, w) => sum + w.worlds, 0);
    if (assigned >= (snap.body?.worldsKnown ?? 1)) break;
    await delay(2000);
  }

  // Atlas burst benchmark (stays safely under 100 req / 10s IP limit)
  const coldBurstStart = performance.now();
  const coldBurst = await Promise.all(Array.from({ length: 15 }, () => fetchJson<AtlasPage>(gateway + '/api/atlas?page=1&limit=12')));
  const coldBurstMs = performance.now() - coldBurstStart;
  await delay(200);
  const warmBurstStart = performance.now();
  const warmBurst = await Promise.all(Array.from({ length: 15 }, () => fetchJson<AtlasPage>(gateway + '/api/atlas?page=1&limit=12')));
  const warmBurstMs = performance.now() - warmBurstStart;
  console.log(
    `[load:atlas] 15-concurrent burst #1=${coldBurstMs.toFixed(1)}ms (p99=${percentile(coldBurst.map(r => r.ms), 0.99).toFixed(1)}ms) | ` +
    `burst #2 cached=${warmBurstMs.toFixed(1)}ms (p99=${percentile(warmBurst.map(r => r.ms), 0.99).toFixed(1)}ms)`
  );

  // Ramp WS spectators in safe batches of 20 every 11s (allowLiveUpgrade allows 30 per 10s, 40 per world, 160 total)
  const wsUrlBase = gateway.replace(/^http/, 'ws');
  const sockets: WebSocket[] = [];
  const snapshotTtfb: number[] = [];
  let deltaCount = 0;
  let errors = 0;
  let closedEarly = 0;
  let finishing = false;

  const batchSize = 20;
  for (let offset = 0; offset < targetViewers; offset += batchSize) {
    if (offset > 0) {
      console.log(`[load:ws] waiting 11s before next upgrade batch (${sockets.length}/${targetViewers} connected)...`);
      await delay(11_000);
    }
    const batchCount = Math.min(batchSize, targetViewers - offset);
    await Promise.all(Array.from({ length: batchCount }, (_, i) => new Promise<void>(resolve => {
      const idx = offset + i;
      const worldId = worldIds[idx % worldIds.length];
      const startedAt = performance.now();
      const ws = new WebSocket(`${wsUrlBase}/live?world=${encodeURIComponent(worldId)}`);
      sockets.push(ws);
      let gotSnapshot = false;
      let settled = false;
      const done = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } };
      const timer = setTimeout(() => { if (!gotSnapshot) errors++; done(); }, 20_000);
      ws.on('error', () => { errors++; done(); });
      ws.on('close', () => { if (!finishing) closedEarly++; done(); });
      ws.on('message', raw => {
        const message = JSON.parse(raw.toString()) as WorldMessage;
        if (message.type === 'snapshot' && !gotSnapshot) {
          gotSnapshot = true;
          snapshotTtfb.push(performance.now() - startedAt);
          done();
        } else if (message.type === 'update') {
          deltaCount++;
        }
      });
    })));
    console.log(`[load:ws] connected batch: ${snapshotTtfb.length}/${targetViewers} snapshots, errors=${errors}, closedEarly=${closedEarly}`);
  }

  console.log(`[load:ws] holding ${sockets.length} live spectators for ${holdSeconds}s...`);
  await delay(holdSeconds * 1000);
  await wakeAndSnapshot(gateway, w1, w2);

  finishing = true;
  for (const ws of sockets) ws.close();
  console.log(
    `[load:summary] viewersTarget=${targetViewers} snapshots=${snapshotTtfb.length} snapshotTtfb p50=${percentile(snapshotTtfb, 0.5).toFixed(1)}ms ` +
    `p99=${percentile(snapshotTtfb, 0.99).toFixed(1)}ms | liveDeltas=${deltaCount} | errors=${errors} | closedEarly=${closedEarly}`
  );
}

async function runFailoverMonitor(gateway: string, w1: string, w2: string, viewers: number, seconds: number) {
  const page1 = await fetchJson<AtlasPage>(gateway + '/api/atlas?page=1&limit=12');
  const worldIds = (page1.body?.worlds ?? [{ id: 'alder-basin' }]).map(w => w.id);
  const wsUrlBase = gateway.replace(/^http/, 'ws');
  const openSockets: WebSocket[] = [];
  let reconnectSnapshots = 0;

  function connectViewer(idx: number) {
    const worldId = worldIds[idx % worldIds.length];
    const ws = new WebSocket(`${wsUrlBase}/live?world=${encodeURIComponent(worldId)}`);
    openSockets.push(ws);
    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString()) as WorldMessage;
      if (msg.type === 'snapshot') reconnectSnapshots++;
    });
    ws.on('close', () => {
      setTimeout(() => { if (!stopping) connectViewer(idx); }, 1000);
    });
  }

  let stopping = false;
  for (let i = 0; i < Math.min(viewers, 20); i++) connectViewer(i);
  await delay(3000);
  const baseline = await fetchJson<{ workers?: { id: string; worlds: number }[] }>(gateway + '/metrics');
  console.log('[failover] READY! Suspend or restart ONE worker (e.g. ecotone-w1) in Render now. Watching for ' + seconds + 's...');
  console.log('[failover:baseline]', JSON.stringify(baseline.body?.workers ?? []));

  const start = performance.now();
  let dropSeenAt: number | undefined;
  let recoveredAt: number | undefined;
  while ((performance.now() - start) / 1000 < seconds) {
    await delay(2000);
    const elapsed = (performance.now() - start) / 1000;
    const snap = await fetchJson<{ workers?: { id: string; worlds: number }[]; worldsKnown?: number }>(gateway + '/metrics').catch(() => undefined);
    const workers = snap?.body?.workers ?? [];
    const totalOwned = workers.reduce((sum, w) => sum + w.worlds, 0);
    console.log(`[t=${elapsed.toFixed(1)}s] activeWorkers=${workers.length} totalOwned=${totalOwned}/${snap?.body?.worldsKnown ?? '?'} snapshots=${reconnectSnapshots}`);
    if (workers.length === 1 && dropSeenAt === undefined) dropSeenAt = elapsed;
    if (dropSeenAt !== undefined && workers.length === 1 && totalOwned >= (snap?.body?.worldsKnown ?? 1)) {
      recoveredAt = elapsed;
      console.log(`[failover:reclaimed] surviving worker reclaimed all ${totalOwned} worlds at t=${recoveredAt.toFixed(1)}s (${(recoveredAt - dropSeenAt).toFixed(1)}s after disconnect)`);
      break;
    }
  }
  stopping = true;
  for (const ws of openSockets) ws.close();
  await wakeAndSnapshot(gateway, w1, w2);
}

async function resetDatabase(connectionString: string, mode: 'bench' | 'all') {
  const pool = createSupabasePool(connectionString);
  if (mode === 'bench') {
    await pool.query(`DELETE FROM ecotone_sessions WHERE username LIKE 'bench\\_%' ESCAPE '\\'`);
    await pool.query(`DELETE FROM ecotone_bot_history WHERE world_id LIKE 'bench-world-%'`);
    await pool.query(`DELETE FROM ecotone_accounts WHERE username LIKE 'bench\\_%' ESCAPE '\\' OR world_id LIKE 'bench-world-%'`);
    await pool.query(`DELETE FROM ecotone_worlds WHERE id LIKE 'bench-world-%'`);
    console.log('[db-reset] removed bench_* test accounts, worlds, sessions, and history cleanly.');
  } else {
    await pool.query(`TRUNCATE ecotone_sessions, ecotone_accounts, ecotone_bot_history, ecotone_worlds`);
    console.log('[db-reset] truncated all accounts, sessions, bot history, and worlds for a fresh launch.');
  }
  await pool.end();
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      gateway: { type: 'string', default: defaultGateway },
      w1: { type: 'string', default: defaultW1 },
      w2: { type: 'string', default: defaultW2 },
      worlds: { type: 'string', default: '30' },
      bots: { type: 'string', default: '6' },
      history: { type: 'string', default: '4000' },
      viewers: { type: 'string', default: '80' },
      seconds: { type: 'string', default: '15' },
      mode: { type: 'string', default: 'bench' },
    },
  });

  const command = positionals[0] ?? 'metrics';
  switch (command) {
    case 'metrics':
      await wakeAndSnapshot(values.gateway, values.w1, values.w2);
      break;
    case 'db-bench': {
      const url = process.env.DATABASE_URL;
      if (!url) throw new Error('Set DATABASE_URL env var for db-bench.');
      await runDbBench(url, Number(values.worlds), Number(values.bots), Number(values.history));
      break;
    }
    case 'load':
      await runLiveLoad(values.gateway, values.w1, values.w2, Number(values.viewers), Number(values.seconds));
      break;
    case 'failover':
      await runFailoverMonitor(values.gateway, values.w1, values.w2, Number(values.viewers), Number(values.seconds));
      break;
    case 'reset': {
      const url = process.env.DATABASE_URL;
      if (!url) throw new Error('Set DATABASE_URL env var for reset.');
      await resetDatabase(url, values.mode === 'all' ? 'all' : 'bench');
      break;
    }
    default:
      throw new Error('Unknown command: ' + command);
  }
}

void main();
