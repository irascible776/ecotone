import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import type { AtlasWorld, SessionOwner, WorldMessage, WorldOwner, WorldView } from '../shared/protocol.js';

const port = 49477;
const base = 'http://127.0.0.1:' + port;
const password = 'three-accounts-test-pass';

async function waitFor<T>(get: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const result = await get();
    if (result !== undefined) return result;
    await delay(30);
  }
  throw new Error('Timed out waiting for condition.');
}

function watch(id: string) {
  const messages: WorldMessage[] = [];
  const socket = new WebSocket('ws://127.0.0.1:' + port + '/live?world=' + encodeURIComponent(id));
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

async function registerDeferred(username: string) {
  const response = await request('/api/accounts', 'POST', { username, password, deferWorld: true });
  assert.equal(response.status, 201);
  const cookie = response.headers.get('set-cookie')!.split(';')[0];
  const { owner } = await response.json() as { owner: SessionOwner };
  assert.equal(owner.username, username);
  assert.equal(owner.worldId, null);
  return { owner, cookie };
}

test('three accounts exercise deferred creation, all setup and skill controls, spectating, and restart persistence', { timeout: 30000 }, async () => {
  const folder = await mkdtemp(join(tmpdir(), 'ecotone-three-accounts-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    WORLD_FILE: join(folder, 'world.json'),
    ACCOUNT_FILE: join(folder, 'accounts.json'),
  };
  delete env.DATABASE_URL;
  delete env.RENDER;
  delete env.SECURE_COOKIES;
  delete env.ADOPT_LOCAL_WORLD;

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
    const landing = await request('/');
    assert.equal(landing.status, 200);
    assert.ok((await landing.text()).includes('id="root"'));

    // Account 1: alice (deferred registration -> validation -> custom 3-bot world -> skill controls + live socket)
    const alice = await registerDeferred('alice');
    const sessionBefore = await (await request('/api/session', 'GET', undefined, alice.cookie)).json() as { owner: SessionOwner };
    assert.deepEqual(sessionBefore.owner, { username: 'alice', worldId: null });

    const atlasInitial = await (await request('/api/atlas')).json() as AtlasWorld[];
    assert.deepEqual(atlasInitial.map(w => w.id), ['alder-basin']);

    // Validation checks on POST /api/worlds
    assert.equal((await request('/api/worlds', 'POST', { bots: [{ sex: 'female', skill: 'farmer' }] }, alice.cookie)).status, 400);
    assert.equal((await request('/api/worlds', 'POST', {
      bots: Array.from({ length: 7 }, () => ({ sex: 'female', skill: 'farmer' })),
    }, alice.cookie)).status, 400);
    assert.equal((await request('/api/worlds', 'POST', {
      bots: [{ sex: 'female', skill: 'toolmaker' }, { sex: 'male', skill: 'gatherer' }],
    }, alice.cookie)).status, 400);
    assert.equal((await request('/api/worlds', 'POST', {
      name: 'x'.repeat(41),
      bots: [{ sex: 'female', skill: 'farmer' }, { sex: 'male', skill: 'gatherer' }],
    }, alice.cookie)).status, 400);
    assert.equal((await request('/api/worlds', 'POST', {
      bots: [{ sex: 'female', skill: 'farmer' }, { sex: 'male', skill: 'gatherer' }],
    })).status, 401);

    const aliceCreate = await request('/api/worlds', 'POST', {
      name: 'Moss Haven',
      bots: [
        { name: 'Fern', sex: 'female', skill: 'farmer', additionalSkills: ['lumberjack'] },
        { name: 'Reed', sex: 'male', skill: 'builder' },
        { name: 'Bryn', sex: 'female', skill: 'fisher', additionalSkills: ['farmer'] },
      ],
    }, alice.cookie);
    assert.equal(aliceCreate.status, 201);
    const aliceOwner = (await aliceCreate.json() as { owner: WorldOwner }).owner;
    assert.equal(aliceOwner.worldName, 'Moss Haven');
    assert.equal((await request('/api/worlds', 'POST', {
      name: 'Duplicate',
      bots: [{ sex: 'female', skill: 'farmer' }, { sex: 'male', skill: 'gatherer' }],
    }, alice.cookie)).status, 409);

    const aliceTab = watch(aliceOwner.worldId);
    sockets.push(aliceTab.socket);
    const aliceFirst = await waitFor(() => aliceTab.messages[0]);
    assert.equal(aliceFirst.type, 'snapshot');
    if (aliceFirst.type === 'snapshot') {
      assert.equal(aliceFirst.world.bots.length, 3);
      assert.deepEqual(aliceFirst.world.bots.map(b => [b.name, b.sex, b.skill]), [
        ['Fern', 'female', 'farmer'],
        ['Reed', 'male', 'builder'],
        ['Bryn', 'female', 'fisher'],
      ]);
      assert.deepEqual(aliceFirst.world.bots[0].additionalSkills, ['lumberjack']);
      assert.deepEqual(aliceFirst.world.bots[2].additionalSkills, ['farmer']);
      assert.equal(aliceFirst.world.housing.beds, 4);
      assert.equal(aliceFirst.world.stock.food, 6);
    }

    const aliceSkillUrl = `/api/worlds/${aliceOwner.worldId}/bots/bot-1/skill`;
    const aliceSkillCmd = { skill: 'gatherer', additionalSkills: ['farmer', 'builder'], requestId: 'alice-cmd-1' };
    assert.equal((await request(aliceSkillUrl, 'POST', aliceSkillCmd, alice.cookie)).status, 200);
    assert.equal((await request(aliceSkillUrl, 'POST', aliceSkillCmd, alice.cookie)).status, 200);
    assert.equal((await request(aliceSkillUrl, 'POST', { skill: 'builder', requestId: 'alice-cmd-1' }, alice.cookie)).status, 409);
    await waitFor(() => aliceTab.messages.some(m => m.type === 'update' && m.world.history.some(e => e.text.startsWith('Player assigned gatherer'))) ? true : undefined);
    const aliceHistory = await (await request(`/api/worlds/${aliceOwner.worldId}/bots/bot-1/history`)).json() as { text: string }[];
    assert.equal(aliceHistory.filter(e => e.text.startsWith('Player assigned gatherer')).length, 1);

    // Account 2: bob (5-bot ecosystem -> expanded starter beds -> spectate + isolation + sign-out/sign-in)
    const bob = await registerDeferred('bob');
    const bobCreate = await request('/api/worlds', 'POST', {
      name: 'Pine Hollow',
      bots: [
        { name: 'Oak', sex: 'male', skill: 'lumberjack' },
        { name: 'Sage', sex: 'female', skill: 'farmer' },
        { name: 'Clay', sex: 'male', skill: 'builder' },
        { name: 'Wren', sex: 'female', skill: 'fisher' },
        { name: 'Ash', sex: 'male', skill: 'gatherer', additionalSkills: ['builder'] },
      ],
    }, bob.cookie);
    assert.equal(bobCreate.status, 201);
    const bobOwner = (await bobCreate.json() as { owner: WorldOwner }).owner;
    const bobView = await (await request('/api/worlds/' + bobOwner.worldId)).json() as WorldView;
    assert.equal(bobView.bots.length, 5);
    assert.equal(bobView.housing.beds, 5);
    assert.equal(bobView.stock.food, 10);

    // Isolation & read-only spectating
    assert.equal((await request(aliceSkillUrl, 'POST', { skill: 'builder', requestId: 'bob-intrude' }, bob.cookie)).status, 403);
    const bobSpectatingAlice = watch(aliceOwner.worldId);
    sockets.push(bobSpectatingAlice.socket);
    const spectateMsg = await waitFor(() => bobSpectatingAlice.messages[0]);
    assert.equal(spectateMsg.type, 'snapshot');
    const spectateWriteClosed = new Promise<number>(resolve => bobSpectatingAlice.socket.once('close', code => resolve(code)));
    bobSpectatingAlice.socket.send('illegal-write');
    assert.equal(await spectateWriteClosed, 1008);

    // Sign out & sign back in
    assert.equal((await request('/api/session', 'DELETE', undefined, bob.cookie)).status, 204);
    assert.deepEqual(await (await request('/api/session', 'GET', undefined, bob.cookie)).json(), { owner: null });
    assert.equal((await request(`/api/worlds/${bobOwner.worldId}/bots/bot-1/skill`, 'POST', { skill: 'farmer', requestId: 'signed-out' }, bob.cookie)).status, 401);
    assert.equal((await request('/api/session', 'POST', { username: 'bob', password: 'wrong-password' })).status, 401);
    const bobRelogin = await request('/api/session', 'POST', { username: 'bob', password });
    assert.equal(bobRelogin.status, 200);
    const bobCookie2 = bobRelogin.headers.get('set-cookie')!.split(';')[0];
    const bobLoginBody = await bobRelogin.json() as { owner: SessionOwner };
    assert.deepEqual(bobLoginBody.owner, bobOwner);

    // Account 3: carol (2-bot ecosystem -> own skill edits -> cross-account blocked)
    const carol = await registerDeferred('carol');
    const carolCreate = await request('/api/worlds', 'POST', {
      name: 'Riverbend',
      bots: [
        { name: 'Brook', sex: 'female', skill: 'fisher', additionalSkills: ['builder'] },
        { name: 'Flint', sex: 'male', skill: 'gatherer' },
      ],
    }, carol.cookie);
    assert.equal(carolCreate.status, 201);
    const carolOwner = (await carolCreate.json() as { owner: WorldOwner }).owner;
    assert.equal((await request(`/api/worlds/${carolOwner.worldId}/bots/bot-2/skill`, 'POST', {
      skill: 'farmer', additionalSkills: ['lumberjack'], requestId: 'carol-edit-1',
    }, carol.cookie)).status, 200);
    assert.equal((await request(`/api/worlds/${bobOwner.worldId}/bots/bot-1/skill`, 'POST', {
      skill: 'gatherer', requestId: 'carol-intrude',
    }, carol.cookie)).status, 403);

    // Account 4 (dave): registered without creating ecosystem yet
    const dave = await registerDeferred('dave');

    // Atlas should show Alder Basin + 3 created colonies (and NOT dave)
    const atlas = await (await request('/api/atlas')).json() as AtlasWorld[];
    assert.equal(atlas.length, 4);
    const byName = new Map(atlas.map(entry => [entry.name, entry]));
    assert.equal(byName.get('Alder Basin')?.population, 4);
    assert.equal(byName.get('Moss Haven')?.owner, 'alice');
    assert.equal(byName.get('Moss Haven')?.population, 3);
    assert.equal(byName.get('Pine Hollow')?.owner, 'bob');
    assert.equal(byName.get('Pine Hollow')?.population, 5);
    assert.equal(byName.get('Riverbend')?.owner, 'carol');
    assert.equal(byName.get('Riverbend')?.population, 2);

    // Restart server and verify everything persists cleanly
    for (const socket of sockets) socket.close();
    await stop(server);
    await start();

    const aliceAfter = await (await request('/api/session', 'GET', undefined, alice.cookie)).json() as { owner: SessionOwner };
    const bobAfter = await (await request('/api/session', 'GET', undefined, bobCookie2)).json() as { owner: SessionOwner };
    const carolAfter = await (await request('/api/session', 'GET', undefined, carol.cookie)).json() as { owner: SessionOwner };
    const daveAfter = await (await request('/api/session', 'GET', undefined, dave.cookie)).json() as { owner: SessionOwner };
    assert.deepEqual(aliceAfter.owner, aliceOwner);
    assert.deepEqual(bobAfter.owner, bobOwner);
    assert.deepEqual(carolAfter.owner, carolOwner);
    assert.deepEqual(daveAfter.owner, { username: 'dave', worldId: null });

    const restoredAlice = await (await request('/api/worlds/' + aliceOwner.worldId)).json() as WorldView;
    assert.equal(restoredAlice.bots[0].skill, 'gatherer');
    assert.deepEqual(restoredAlice.bots[0].additionalSkills, ['farmer', 'builder']);
    const restoredCarol = await (await request('/api/worlds/' + carolOwner.worldId)).json() as WorldView;
    assert.equal(restoredCarol.bots[1].skill, 'farmer');
    assert.deepEqual(restoredCarol.bots[1].additionalSkills, ['lumberjack']);
  } finally {
    for (const socket of sockets) socket.terminate();
    await stop(server);
    await rm(folder, { recursive: true, force: true });
  }
});

