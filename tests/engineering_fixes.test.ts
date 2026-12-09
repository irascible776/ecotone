import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { addBot, colonyBedCount, createWorld, publicWorld, tileIndex } from '../game/world.js';
import { advanceWorld } from '../game/actions.js';
import { gameDay, settings } from '../game/settings.js';
import { applyWorldUpdate, type AtlasPage, type AtlasWorld, type HistoryEntry, type WorldMessage } from '../shared/protocol.js';
import { allowRequests, forwardedClientIp, rateLimitKey } from '../server/api/rate_limit.js';
import { createLiveWorld, tileEqual, WorldFeed } from '../server/api/live_world.js';
import type { WorldStore } from '../server/database/world_store.js';
import { WorldRuntime } from '../server/scheduler/world_scheduler.js';
import { parseGatewayTargets } from '../server/workers/worker_messages.js';

const integrationPort = 49479;
const baseUrl = 'http://127.0.0.1:' + integrationPort;

async function stopChild(child?: ChildProcess) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
}

async function waitReady(url: string) {
  const until = Date.now() + 8000;
  while (Date.now() < until) {
    try {
      const response = await fetch(url + '/health');
      if (response.ok) return;
    } catch { /* retrying startup */ }
    await delay(30);
  }
  throw new Error('Server failed to start.');
}

test('rate limiter normalizes IPv6 /64 prefixes and evicts oldest buckets instead of failing closed', () => {
  assert.equal(rateLimitKey('::ffff:192.0.2.10'), '192.0.2.10');
  assert.equal(rateLimitKey('2001:db8:abcd:0012::1'), rateLimitKey('2001:db8:abcd:0012:feed::99'));
  assert.notEqual(rateLimitKey('2001:db8:abcd:0012::1'), rateLimitKey('2001:db8:abcd:0013::1'));

  const allow = allowRequests(2, 10_000, 3);
  const now = 1_000_000;
  assert.equal(allow('ip-a', now), true);
  assert.equal(allow('ip-a', now), true);
  assert.equal(allow('ip-a', now), false);
  assert.equal(allow('ip-b', now), true);
  // Touch ip-a again so ip-b becomes LRU
  assert.equal(allow('ip-c', now), true);
  assert.equal(allow('ip-a', now), false);
  // Adding ip-d beyond capacity must evict oldest (ip-b), NOT lock out ip-d
  assert.equal(allow('ip-d', now), true);
  assert.equal(allow('ip-b', now), true);
});

test('tileEqual compares tiles and nested field state without JSON stringify', () => {
  const a = { ground: 'grass' as const, tree: 2, berries: 1, field: { fertility: 80, readyAt: 500, plantedFertility: 75, fallowSince: 100, home: 42 } };
  const b = { ...a, field: { ...a.field } };
  assert.equal(tileEqual(a, b), true);
  assert.equal(tileEqual(a, { ...b, tree: 1 }), false);
  assert.equal(tileEqual(a, { ...b, field: { ...a.field, fallowSince: 101 } }), false);
  assert.equal(tileEqual(a, { ...b, field: undefined }), false);
});

test('WorldRuntime memoizes views by revision, isolates snapshots, and paginates older history via store', async () => {
  const world = createWorld('history-test');
  const archive: HistoryEntry[] = [];
  for (let id = 1; id <= 300; id++) {
    const botId = id % 2 === 0 ? 'bot-1' : 'bot-2';
    const entry = { id, botId, time: id * 1000, text: 'entry-' + id };
    if (id <= 280) archive.push(entry);
    else world.history.push(entry);
  }
  world.nextHistoryId = 301;
  world.events = [];

  const store: WorldStore = {
    load: async () => world,
    save: async () => { },
    renewLease: async () => { },
    history: async (botId, before, limit = 40) =>
      archive.filter(entry => entry.botId === botId && entry.id < before).slice(-limit).reverse(),
    close: async () => { },
  };

  const runtime = new WorldRuntime(world, store, () => { });
  const view1 = runtime.view();
  const view2 = runtime.view();
  assert.equal(runtime.metrics.viewBuilds, 1);
  view2.tiles[0].ground = 'river';
  view2.bots[0].food = 999;
  assert.notEqual(world.tiles[0].ground, 'river');
  assert.notEqual(world.bots[0].food, 999);
  assert.equal(view1.bots.length, world.bots.length);

  // Page 1 gets 10 entries in RAM (281..300 even IDs = 10 for bot-1) + 30 older from DB archive = 40 total
  const page1 = await runtime.history('bot-1');
  assert.equal(page1.length, 40);
  assert.equal(page1[0].id, 300);
  assert.equal(page1[9].id, 282);
  assert.equal(page1[10].id, 280);
  assert.equal(page1[39].id, 222);

  // Page 2 pages purely from store before oldest item on page 1
  const page2 = await runtime.history('bot-1', page1.at(-1)!.id);
  assert.equal(page2.length, 40);
  assert.equal(page2[0].id, 220);
  assert.ok(page2.every((entry, idx) => idx === 0 || entry.id < page2[idx - 1].id));
  await runtime.stop();
});

test('WorldRuntime uses renewLease when clean and writes save only after world mutation', async () => {
  const cleanWorld = createWorld('dirty-gate-clean');
  cleanWorld.events = [];
  let cleanSaves = 0;
  let cleanRenewals = 0;
  const cleanStore: WorldStore = {
    load: async () => cleanWorld,
    save: async () => { cleanSaves++; },
    renewLease: async () => { cleanRenewals++; },
    close: async () => { },
  };

  const cleanRuntime = new WorldRuntime(cleanWorld, cleanStore, () => { }, undefined, () => { }, 25);
  cleanRuntime.start();
  await delay(135);
  assert.ok(cleanRenewals >= 2, `expected clean checkpoints to renew lease, got renewals=${cleanRenewals}`);
  assert.equal(cleanSaves, 0, 'clean world must not rewrite full JSON snapshot');
  await cleanRuntime.stop();

  const dirtyWorld = createWorld('dirty-gate-active');
  dirtyWorld.events = [{ kind: 'bot thinks', botId: 'bot-1', due: 1, sequence: dirtyWorld.nextSequence++ }];
  let dirtySaves = 0;
  const dirtyStore: WorldStore = {
    load: async () => dirtyWorld,
    save: async () => { dirtySaves++; },
    renewLease: async () => { },
    close: async () => { },
  };
  const dirtyRuntime = new WorldRuntime(dirtyWorld, dirtyStore, () => { }, undefined, () => { }, 25);
  dirtyRuntime.start();
  const until = Date.now() + 500;
  while (Date.now() < until && dirtySaves === 0) await delay(20);
  assert.ok(dirtySaves >= 1, 'dirty world must save full snapshot on checkpoint');
  assert.equal(advanceWorld(dirtyWorld, dirtyWorld.time, 0), 0);
  await dirtyRuntime.stop();
});

test('HTTP API keeps legacy /api/atlas array, supports paginated/filtered /api/atlas and /api/atlas/:id, and exposes /metrics', { timeout: 20000 }, async () => {
  const folder = await mkdtemp(join(tmpdir(), 'ecotone-fixes-'));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(integrationPort),
    WORLD_FILE: join(folder, 'world.json'),
    ACCOUNT_FILE: join(folder, 'accounts.json'),
  };
  delete env.DATABASE_URL;
  delete env.RENDER;
  delete env.SECURE_COOKIES;

  let child: ChildProcess | undefined;
  try {
    child = spawn(process.execPath, ['dist/server/main.js'], { cwd: process.cwd(), env, stdio: 'pipe' });
    await waitReady(baseUrl);

    for (const [username, worldName] of [['alphauser', 'Pinehollow'], ['betauser', 'Mossbank'], ['gammauser', 'Sedgeford']]) {
      const reg = await fetch(baseUrl + '/api/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'test-password-123', deferWorld: true }),
      });
      assert.equal(reg.status, 201);
      const cookie = reg.headers.get('set-cookie')!.split(';')[0];
      const worldRes = await fetch(baseUrl + '/api/worlds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          name: worldName,
          bots: [
            { name: 'Ada', sex: 'female', skill: 'farmer' },
            { name: 'Ben', sex: 'male', skill: 'lumberjack' },
          ],
        }),
      });
      assert.equal(worldRes.status, 201);
    }

    const legacyAtlas = await (await fetch(baseUrl + '/api/atlas')).json() as AtlasWorld[];
    assert.ok(Array.isArray(legacyAtlas));
    assert.equal(legacyAtlas.length, 4);

    const page1 = await (await fetch(baseUrl + '/api/atlas?page=1&limit=2')).json() as AtlasPage;
    assert.equal(page1.page, 1);
    assert.equal(page1.limit, 2);
    assert.equal(page1.total, 4);
    assert.equal(page1.totalPages, 2);
    assert.equal(page1.worlds.length, 2);
    assert.equal(page1.worlds[0].id, 'alder-basin');

    const page2 = await (await fetch(baseUrl + '/api/atlas?page=2&limit=2')).json() as AtlasPage;
    assert.equal(page2.page, 2);
    assert.equal(page2.worlds.length, 2);

    const filtered = await (await fetch(baseUrl + '/api/atlas?page=1&limit=12&q=mossbank')).json() as AtlasPage;
    assert.equal(filtered.total, 1);
    assert.equal(filtered.worlds[0].name, 'Mossbank');

    const single = await fetch(baseUrl + '/api/atlas/' + encodeURIComponent(filtered.worlds[0].id));
    assert.equal(single.status, 200);
    assert.equal((await single.json() as AtlasWorld).name, 'Mossbank');

    const missing = await fetch(baseUrl + '/api/atlas/does-not-exist');
    assert.equal(missing.status, 404);

    const favicon = await fetch(baseUrl + '/favicon.ico');
    assert.equal(favicon.status, 200);
    assert.ok((favicon.headers.get('content-type') ?? '').includes('svg'));

    const metricsRes = await fetch(baseUrl + '/metrics');
    assert.equal(metricsRes.status, 200);
    const metrics = await metricsRes.json() as { mode: string; worldsKnown: number; eventLoopLagMs: { p99: number }; memoryMb: { rss: number }; local: { worlds: number } };
    assert.equal(metrics.mode, 'standalone');
    assert.equal(metrics.worldsKnown, 4);
    assert.equal(metrics.local.worlds, 4);
    assert.ok(metrics.memoryMb.rss > 0);
    assert.ok(metrics.eventLoopLagMs.p99 >= 0);
  } finally {
    await stopChild(child);
    await rm(folder, { recursive: true, force: true });
  }
});

test('parseGatewayTargets supports deduplicated GATEWAY_URLS, GATEWAY_URL fallback, and TLS checks', () => {
  const mesh = parseGatewayTargets('https://g1.example.com, http://127.0.0.1:4173, https://g1.example.com/');
  assert.deepEqual(mesh.map(url => url.href), [
    'wss://g1.example.com/internal/worker',
    'ws://127.0.0.1:4173/internal/worker',
  ]);
  const single = parseGatewayTargets(undefined, 'http://localhost:4173');
  assert.deepEqual(single.map(url => url.href), ['ws://localhost:4173/internal/worker']);
  assert.throws(() => parseGatewayTargets('', ''), /GATEWAY_URL or GATEWAY_URLS/);
  assert.throws(() => parseGatewayTargets('http://insecure.example.com'), /Use an HTTPS gateway URL/);
});

test('forwardedClientIp and createLiveWorld rate-limit per proxy IP and send WS keepalive pings', { timeout: 10000 }, async () => {
  assert.equal(forwardedClientIp('10.0.0.2', '198.51.100.1, 203.0.113.9', true), '203.0.113.9');
  assert.equal(forwardedClientIp('10.0.0.2', '198.51.100.1, 203.0.113.9', false), '10.0.0.2');
  assert.equal(forwardedClientIp('::ffff:127.0.0.1', undefined, true), '::ffff:127.0.0.1');

  const server = createServer();
  const allow = allowRequests(1, 10_000);
  let pingsReceived = 0;
  const live = createLiveWorld(
    server,
    () => () => { },
    ip => allow(rateLimitKey(ip)),
    { trustProxy: true, pingIntervalMs: 35 },
  );
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const wsUrl = `ws://127.0.0.1:${address.port}/live?world=alder-basin`;
  const opened: WebSocket[] = [];
  try {
    const first = new WebSocket(wsUrl, { headers: { 'x-forwarded-for': '203.0.113.10' } });
    opened.push(first);
    first.on('ping', () => { pingsReceived++; });
    await once(first, 'open');

    // Same forwarded client hits limit=1 and must be rejected; distinct forwarded IP must succeed
    const blocked = new WebSocket(wsUrl, { headers: { 'x-forwarded-for': '203.0.113.10' } });
    opened.push(blocked);
    await once(blocked, 'error').catch(() => { });

    const distinct = new WebSocket(wsUrl, { headers: { 'x-forwarded-for': '203.0.113.11' } });
    opened.push(distinct);
    await once(distinct, 'open');

    const pingUntil = Date.now() + 1000;
    while (pingsReceived < 2 && Date.now() < pingUntil) await delay(20);
    assert.ok(pingsReceived >= 2, `expected server WS pings, got ${pingsReceived}`);
    assert.equal(first.readyState, WebSocket.OPEN);
  } finally {
    for (const sock of opened) if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) sock.terminate();
    live.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('WorldFeed emits compact bot/history patches and keepalives, and applyWorldUpdate reconstructs full WorldView', async () => {
  const world = createWorld('delta-test');
  for (let i = 0; i < 14; i++) addBot(world, 'Colonist ' + i, 'gatherer', i % 2 ? 'male' : 'female', { x: 20, y: 22 }, 2);
  let current = publicWorld(world, 1000);
  const feed = new WorldFeed(() => current);
  const received: WorldMessage[] = [];
  const unsubscribe = feed.subscribe({ send: message => received.push(message), close: () => { } })!;
  assert.equal(received[0].type, 'snapshot');
  let reconstructed = (received[0] as Extract<WorldMessage, { type: 'snapshot' }>).world;

  // Move only 1 bot and keep remaining bots untouched
  const next = structuredClone(current);
  next.revision = current.revision + 1;
  next.time = current.time + 260;
  next.bots[0].position = { x: 21, y: 22 };
  next.bots[0].movement = { path: [{ x: 20, y: 22 }, { x: 21, y: 22 }], startedAt: 1000, stepMs: 260 };
  next.bots[0].bubble = { kind: 'thought', text: 'Moving', at: 1000, until: 4000 };
  next.history = [...next.history, { id: next.history.length + 1, botId: next.bots[0].id, time: next.time, text: 'Started moving' }];
  current = next;
  feed.notify();
  await delay(140);

  const delta1 = received.at(-1)!;
  assert.equal(delta1.type, 'update');
  if (delta1.type === 'update') {
    assert.equal(delta1.world.bots, undefined);
    assert.equal(delta1.world.botChanges?.length, 1);
    assert.equal(delta1.world.history.length, 1);
    const fullBytes = JSON.stringify(next).length;
    const deltaBytes = JSON.stringify(delta1).length;
    assert.ok(deltaBytes < fullBytes * 0.25, `expected delta (${deltaBytes}B) << full (${fullBytes}B)`);
    reconstructed = applyWorldUpdate(reconstructed, delta1.world);
    assert.deepEqual(reconstructed, next);
  }

  // Clear temporary bubble & movement, remove one bot -> cleared keys & removedBotIds reconcile identically
  const next2 = structuredClone(next);
  next2.revision = next.revision + 1;
  delete next2.bots[0].bubble;
  delete next2.bots[0].movement;
  next2.bots.pop();
  current = next2;
  feed.notify();
  await delay(140);
  const delta2 = received.at(-1)!;
  assert.equal(delta2.type, 'update');
  if (delta2.type === 'update') {
    reconstructed = applyWorldUpdate(reconstructed, delta2.world);
    assert.deepEqual(reconstructed, next2);
  }
  unsubscribe();
  feed.close();

  // Application-level JSON keepalive keeps idle connections warm through proxies
  const server = createServer();
  const live = createLiveWorld(server, () => () => { }, undefined, { pingIntervalMs: 0, keepaliveMs: 35 });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const client = new WebSocket(`ws://127.0.0.1:${addr.port}/live?world=alder-basin`);
  let keepalives = 0;
  client.on('message', raw => { if ((JSON.parse(raw.toString()) as WorldMessage).type === 'keepalive') keepalives++; });
  try {
    await once(client, 'open');
    const until = Date.now() + 800;
    while (keepalives < 2 && Date.now() < until) await delay(20);
    assert.ok(keepalives >= 2, `expected JSON keepalive frames, got ${keepalives}`);
  } finally {
    client.terminate();
    live.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('colony ecology replenishes trees and reclaims abandoned excess shelters over multi-day growth', () => {
  const world = createWorld('balance-test');
  const vacant = [
    tileIndex(24, 25), tileIndex(26, 28), tileIndex(19, 27),
    tileIndex(17, 30), tileIndex(25, 32), tileIndex(28, 30),
  ];
  for (const tile of vacant) world.tiles[tile].building = 'shelter';
  for (const tile of world.tiles) if (tile.tree) tile.tree = 0;

  const startWood = world.stock.wood;
  for (let day = 1; day <= 4; day++) advanceWorld(world, day * gameDay + 1000);

  const liveTrees = world.tiles.filter(tile => Boolean(tile.tree)).length;
  assert.ok(liveTrees >= 4, `expected regrown trees, got ${liveTrees}`);
  assert.ok(colonyBedCount(world) < 4 + vacant.length * settings.shelterCapacity, 'abandoned excess shelters should be reclaimed');
  assert.ok(world.stock.wood > startWood || world.bots.some(b => b.wood > 0), 'wood reserves should replenish from salvage and forest');
});

test('WorldRuntime runs scheduled events without waiting on slow asynchronous checkpoint saves', async () => {
  const world = createWorld('nonblocking-save');
  world.events = [];
  for (let i = 1; i <= 4; i++) {
    world.events.push({ kind: 'bot thinks', botId: 'bot-1', due: i * 35, sequence: world.nextSequence++ });
  }
  let saveStarted = 0;
  let saveCompleted = 0;
  const slowStore: WorldStore = {
    load: async () => world,
    save: async () => { saveStarted++; await delay(180); saveCompleted++; },
    renewLease: async () => { },
    close: async () => { },
  };
  const runtime = new WorldRuntime(world, slowStore, () => { }, undefined, () => { }, 20);
  runtime.start();
  await delay(145);
  assert.ok(saveStarted >= 1, 'slow checkpoint should have started');
  assert.equal(saveCompleted, 0, 'slow checkpoint should still be mid-flight');
  assert.ok(world.revision >= 4, `expected simulation to advance during slow DB save, rev=${world.revision}`);
  await runtime.stop();
  assert.ok(saveCompleted >= 1, 'stop() must await in-flight persistence');
});

