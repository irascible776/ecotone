import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import type { AtlasWorld, WorldMessage, WorldOwner, WorldView } from '../shared/protocol.js';

const port = 49473;
const base = 'http://127.0.0.1:' + port;
const password = 'household-test-only';

async function waitFor<T>(get: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const result = await get();
    if (result !== undefined) return result;
    await delay(30);
  }
  throw new Error('Timed out waiting for the world.');
}

function watch(id: string) {
  const messages: WorldMessage[] = [];
  const socket = new WebSocket('ws://127.0.0.1:' + port + '/live?world=' + id);
  socket.on('message', data => messages.push(JSON.parse(data.toString()) as WorldMessage));
  return { socket, messages };
}

async function stop(server?: ChildProcess) {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const exited = once(server, 'exit');
  server.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
}

const request = (path: string, method = 'GET', payload?: unknown, cookie?: string) => fetch(base + path, {
  method,
  headers: { ...(cookie ? { Cookie: cookie } : {}), ...(payload ? { 'Content-Type': 'application/json' } : {}) },
  body: payload ? JSON.stringify(payload) : undefined,
});

async function createAccount(username: string) {
  const response = await request('/api/accounts', 'POST', { username, password });
  assert.equal(response.status, 201);
  const fullCookie = response.headers.get('set-cookie')!;
  assert.ok(fullCookie.includes('HttpOnly') && fullCookie.includes('SameSite=Strict'));
  const cookie = fullCookie.split(';')[0];
  const { owner } = await response.json() as { owner: WorldOwner };
  return { owner, cookie };
}

test('owners have isolated public worlds, viewers see live updates, and accounts and edits survive restart', { timeout: 30000 }, async () => {
  const folder = await mkdtemp(join(tmpdir(), 'ecotone-access-'));
  const env: NodeJS.ProcessEnv = { ...process.env, HOST: '127.0.0.1', PORT: String(port),
    WORLD_FILE: join(folder, 'world.json'), ACCOUNT_FILE: join(folder, 'accounts.json'), ADOPT_LOCAL_WORLD: '1' };
  delete env.DATABASE_URL;
  delete env.RENDER;
  delete env.SECURE_COOKIES;
  let server: ChildProcess | undefined;
  const sockets: WebSocket[] = [];
  async function start() {
    server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: 'inherit' });
    await waitFor(async () => {
      try { return (await request('/health')).ok ? true : undefined; }
      catch { return undefined; }
    });
  }
  try {
    await start();
    const alice = await createAccount('alice');
    const bob = await createAccount('bob');
    assert.equal(alice.owner.worldId, 'alder-basin');
    assert.notEqual(alice.owner.worldId, bob.owner.worldId);
    assert.equal((await request('/api/accounts', 'POST', { username: ' ALICE ', password })).status, 409);
    const atlas = await (await request('/api/atlas')).json() as AtlasWorld[];
    assert.deepEqual(atlas.map(world => world.owner), ['alice', 'bob']);
    assert.ok(atlas.every(world => world.population === 4));

    const aliceWorld = '/api/worlds/' + alice.owner.worldId;
    const bobWorld = '/api/worlds/' + bob.owner.worldId;
    const ownerTab = watch(alice.owner.worldId);
    const viewerTab = watch(alice.owner.worldId);
    const otherWorld = watch(bob.owner.worldId);
    const tabs = [ownerTab, viewerTab, otherWorld];
    sockets.push(...tabs.map(tab => tab.socket));
    for (const [index, tab] of tabs.entries()) {
      const first = await waitFor(() => tab.messages[0]);
      assert.equal(first.type, 'snapshot');
      if (first.type === 'snapshot') assert.equal(first.world.id, index === 2 ? bob.owner.worldId : alice.owner.worldId);
    }
    const assignment = { skill: 'gatherer', additionalSkills: ['farmer'], requestId: 'isolation-check' };
    const skillPath = '/bots/bot-1/skill';
    assert.equal((await request(aliceWorld + skillPath, 'POST', assignment)).status, 401);
    assert.equal((await request(aliceWorld + skillPath, 'POST', assignment, bob.cookie)).status, 403);
    assert.equal((await request(aliceWorld + skillPath, 'POST', assignment, alice.cookie)).status, 200);
    assert.equal((await request(aliceWorld + skillPath, 'POST', assignment, alice.cookie)).status, 200);
    const gotEdit = (messages: WorldMessage[]) => messages.some(message => message.type === 'update' &&
      message.world.history.some(entry => entry.text.startsWith('Player assigned gatherer')));
    for (const tab of [ownerTab, viewerTab]) await waitFor(() => gotEdit(tab.messages) ? true : undefined);
    assert.equal(gotEdit(otherWorld.messages), false);
    const untouched = await (await request(bobWorld)).json() as WorldView;
    assert.equal(untouched.bots[0].skill, 'lumberjack');
    for (const socket of sockets) socket.close();
    const previous = await (await request(bobWorld)).json() as WorldView;
    await waitFor(async () => ((await (await request(bobWorld)).json()) as WorldView).revision > previous.revision ? true : undefined);

    await stop(server);
    await start();
    const session = await (await request('/api/session', 'GET', undefined, alice.cookie)).json() as { owner: WorldOwner };
    assert.deepEqual(session.owner, alice.owner);
    const history = await (await request(aliceWorld + '/bots/bot-1/history')).json() as { text: string }[];
    assert.equal(history.filter(entry => entry.text.startsWith('Player assigned gatherer')).length, 1);
    const restored = await (await request(aliceWorld)).json() as WorldView;
    assert.equal(restored.bots[0].skill, 'gatherer');
    assert.ok(restored.bots[0].household);
    assert.equal((await request('/api/session', 'POST', { username: 'bob', password: 'wrong-password' })).status, 401);
    const login = await request('/api/session', 'POST', { username: 'bob', password }, bob.cookie);
    assert.equal(login.status, 200);
    const newCookie = login.headers.get('set-cookie')!.split(';')[0];
    assert.notEqual(newCookie, bob.cookie);
    assert.deepEqual(await (await request('/api/session', 'GET', undefined, bob.cookie)).json(), { owner: null });
    assert.equal((await request('/api/session', 'DELETE', undefined, newCookie)).status, 204);
    assert.equal((await request(bobWorld + skillPath, 'POST', assignment, newCookie)).status, 401);
  } finally {
    for (const socket of sockets) socket.terminate();
    await stop(server);
    await rm(folder, { recursive: true, force: true });
  }
});
