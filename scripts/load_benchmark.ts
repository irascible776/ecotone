import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { advanceWorld } from '../game/actions.js';
import { addBotHistory, createWorld, publicWorld, type World } from '../game/world.js';
import { AtlasCache } from '../server/api/atlas_cache.js';
import { tileEqual, WorldFeed } from '../server/api/live_world.js';
import { FileAccounts } from '../server/database/accounts.js';
import { saveJsonFile } from '../server/database/json_file.js';
import { hashPassword } from '../server/api/account_session.js';
import { WorkerScheduler } from '../server/scheduler/worker_scheduler.js';
import type { WorldStore } from '../server/database/world_store.js';
import { WorldRuntime } from '../server/scheduler/world_scheduler.js';
import type { AtlasPage, WorldMessage, WorldView } from '../shared/protocol.js';

function header(title: string) {
  console.log('\n=== ' + title + ' ===');
}

function populateBots(world: World, count: number) {
  const starter = world.bots.slice();
  const skills = ['farmer', 'lumberjack', 'builder', 'gatherer', 'fisher'] as const;
  while (world.bots.length < count) {
    const template = structuredClone(starter[world.bots.length % starter.length]);
    const n = world.bots.length + 1;
    template.id = 'bot-' + n;
    template.name = 'Bot' + n;
    template.skill = skills[n % skills.length];
    world.bots.push(template);
    world.events.push({ kind: 'bot thinks', botId: template.id, due: world.time + n * 40, sequence: world.nextSequence++ });
    world.events.push({ kind: 'meal', botId: template.id, due: world.time + ((n * 7) % 24) * 60_000, sequence: world.nextSequence++ });
  }
  world.events.sort((a, b) => a.due - b.due || a.sequence - b.sequence);
}

function benchmarkSimulationThroughput(label: string, worldCount: number, botsPerWorld: number, gameHours: number) {
  const worlds = Array.from({ length: worldCount }, (_, index) => {
    const world = createWorld('bench-' + index);
    populateBots(world, botsPerWorld);
    return world;
  });
  const totalBots = worldCount * botsPerWorld;
  const horizonMs = gameHours * 60_000;
  const stepSliceMs = 5_000;
  let totalEvents = 0;
  const stepTimesMs: number[] = [];

  const startWall = performance.now();
  for (let t = stepSliceMs; t <= horizonMs; t += stepSliceMs) {
    const sliceStart = performance.now();
    for (const world of worlds) totalEvents += advanceWorld(world, t, 500);
    stepTimesMs.push(performance.now() - sliceStart);
  }
  const elapsedMs = performance.now() - startWall;
  stepTimesMs.sort((a, b) => a - b);
  const p50 = stepTimesMs[Math.floor(stepTimesMs.length * 0.5)] ?? 0;
  const p99 = stepTimesMs[Math.floor(stepTimesMs.length * 0.99)] ?? 0;
  const max = stepTimesMs.at(-1) ?? 0;
  const eventsPerSec = Math.round(totalEvents / (elapsedMs / 1000));
  const simSpeedVsRealtime = Number((horizonMs / elapsedMs).toFixed(1));
  console.log(
    `${label}: ${totalBots} bots (${worldCount}x${botsPerWorld}), ${gameHours}h sim (${totalEvents} events) in ${elapsedMs.toFixed(1)} ms | ` +
    `${eventsPerSec} events/s | ${simSpeedVsRealtime}x realtime | slice p50=${p50.toFixed(2)}ms p99=${p99.toFixed(2)}ms max=${max.toFixed(2)}ms`
  );
}

async function benchmarkLiveRuntimeSoak() {
  header('1. 200-Bot Engine Throughput & Real-Time Event Loop Lag');
  benchmarkSimulationThroughput('Multi-world colony mix', 50, 4, 4);
  benchmarkSimulationThroughput('AGENTS.md 4-world dense', 4, 50, 4);

  // Real-time scheduler + WS WorldFeed active viewers (4 worlds x 50 bots = 200 bots for 1.5s wall-clock)
  const loopDelay = monitorEventLoopDelay({ resolution: 10 });
  loopDelay.enable();
  const scheduler = new WorkerScheduler();
  const runtimes: WorldRuntime[] = [];
  const feeds: WorldFeed[] = [];
  const unsubscribes: (() => void)[] = [];
  let wsMessages = 0;
  let wsBytes = 0;

  for (let index = 0; index < 4; index++) {
    const world = createWorld('live-soak-' + index);
    populateBots(world, 50);
    const noopStore: WorldStore = {
      load: async () => world,
      save: async () => {},
      renewLease: async () => {},
      close: async () => {},
    };
    let runtime!: WorldRuntime;
    const feed = new WorldFeed(() => runtime.view());
    runtime = new WorldRuntime(world, noopStore, () => feed.notify(), scheduler, () => {}, 500);
    runtimes.push(runtime);
    feeds.push(feed);
    runtime.start();
    const unsub = feed.subscribe({
      send(message) {
        wsMessages++;
        wsBytes += JSON.stringify(message).length;
      },
      close() {},
    });
    if (unsub) unsubscribes.push(unsub);
  }

  await delay(1500);
  for (const unsub of unsubscribes) unsub();
  for (const feed of feeds) feed.close();
  await Promise.all(runtimes.map(runtime => runtime.stop()));
  loopDelay.disable();

  const saves = runtimes.reduce((sum, item) => sum + item.metrics.saves, 0);
  const renewals = runtimes.reduce((sum, item) => sum + item.metrics.leaseRenewals, 0);
  const mem = process.memoryUsage();
  console.log(
    `Realtime 200-bot soak (1.5s, 4x50 + WS feeds): lag p50=${(loopDelay.percentile(50) / 1e6).toFixed(2)}ms ` +
    `p99=${(loopDelay.percentile(99) / 1e6).toFixed(2)}ms max=${(loopDelay.max / 1e6).toFixed(2)}ms | ` +
    `wsMsgs=${wsMessages} (${Math.round(wsBytes / 1024)} KB) | saves=${saves} renewals=${renewals} | rss=${Math.round(mem.rss / 1048576)} MB`
  );
}

function benchmarkTileDiffAndPayloads() {
  header('2. Tile Diffing (tileEqual vs JSON.stringify) & Snapshot vs Delta Size');
  const world = createWorld('diff-bench');
  const viewA: WorldView = publicWorld(world, Date.now());
  const viewB: WorldView = { ...viewA, revision: viewA.revision + 1, tiles: viewA.tiles.map(tile => ({ ...tile, field: tile.field ? { ...tile.field } : undefined })) };
  viewB.tiles[42] = { ground: 'path' };
  viewB.tiles[88] = { ground: 'grass', berries: 2 };

  const flushes = 1000;
  let warm = 0;
  for (let run = 0; run < 50; run++) {
    for (let i = 0; i < viewB.tiles.length; i++) if (!tileEqual(viewB.tiles[i], viewA.tiles[i])) warm++;
  }
  const stringifyStart = performance.now();
  let changedStringify = 0;
  for (let run = 0; run < flushes; run++) {
    for (let i = 0; i < viewB.tiles.length; i++) {
      if (JSON.stringify(viewB.tiles[i]) !== JSON.stringify(viewA.tiles[i])) changedStringify++;
    }
  }
  const stringifyMs = performance.now() - stringifyStart;

  const tileEqualStart = performance.now();
  let changedStructural = 0;
  for (let run = 0; run < flushes; run++) {
    for (let i = 0; i < viewB.tiles.length; i++) {
      if (!tileEqual(viewB.tiles[i], viewA.tiles[i])) changedStructural++;
    }
  }
  const tileEqualMs = performance.now() - tileEqualStart;
  if (warm < 0) console.log(warm);

  const fullSnapshotBytes = Buffer.byteLength(JSON.stringify({ type: 'snapshot', world: viewB }));
  const deltaTiles: [number, typeof viewB.tiles[number]][] = [];
  for (let i = 0; i < viewB.tiles.length; i++) if (!tileEqual(viewB.tiles[i], viewA.tiles[i])) deltaTiles.push([i, viewB.tiles[i]]);
  const { id: _id, ...updateRest } = viewB;
  const deltaBytes = Buffer.byteLength(JSON.stringify({ type: 'update', baseRevision: viewA.revision, world: { ...updateRest, tiles: deltaTiles } }));
  const speedup = Number((stringifyMs / tileEqualMs).toFixed(1));
  const payloadReductionPct = Number(((1 - deltaBytes / fullSnapshotBytes) * 100).toFixed(1));
  console.log(
    `1,000 flushes x 1,600 tiles: JSON.stringify=${stringifyMs.toFixed(2)}ms vs tileEqual=${tileEqualMs.toFixed(2)}ms (${speedup}x faster, diffs=${changedStructural}/${changedStringify})`
  );
  console.log(
    `Wire payload: full snapshot=${fullSnapshotBytes} B vs 2-tile update delta=${deltaBytes} B (${payloadReductionPct}% smaller)`
  );
}

async function benchmarkBoundedHistoryAndViewCache() {
  header('3. Bounded RAM History & View Memoization');
  const heavyWorld = createWorld('mem-heavy');
  for (let i = 1; i <= 20_000; i++) addBotHistory(heavyWorld, 'bot-1', 'Sample historical log entry describing autonomous colony work #' + i);
  const unboundedBytes = Buffer.byteLength(JSON.stringify(heavyWorld));
  const boundedWorld = { ...heavyWorld, history: heavyWorld.history.slice(-250) };
  const boundedBytes = Buffer.byteLength(JSON.stringify(boundedWorld));
  const memReductionPct = Number(((1 - boundedBytes / unboundedBytes) * 100).toFixed(1));
  console.log(
    `World state serialization (20,000 events vs 250-entry tail): ${Math.round(unboundedBytes / 1024)} KB -> ${Math.round(boundedBytes / 1024)} KB (${memReductionPct}% reduction)`
  );

  const store: WorldStore = { load: async () => boundedWorld, save: async () => {}, renewLease: async () => {}, close: async () => {} };
  const runtime = new WorldRuntime(boundedWorld, store, () => {});
  const t0 = performance.now();
  publicWorld(boundedWorld, Date.now());
  const firstCallMs = performance.now() - t0;

  const t1 = performance.now();
  for (let i = 0; i < 1000; i++) runtime.view();
  const cached1000Ms = performance.now() - t1;
  console.log(
    `View calls: 1 uncached publicWorld=${firstCallMs.toFixed(3)}ms, 1,000 revision-cached runtime.view() calls=${cached1000Ms.toFixed(3)}ms (viewBuilds=${runtime.metrics.viewBuilds})`
  );

  // Idle world checkpoint comparison (renewLease vs save) over 140ms with 25ms interval
  const idleWorld = { ...boundedWorld, events: [] };
  let idleSaves = 0;
  let idleRenewals = 0;
  const idleStore: WorldStore = {
    load: async () => idleWorld,
    save: async () => { idleSaves++; },
    renewLease: async () => { idleRenewals++; },
    close: async () => {},
  };
  const idleRuntime = new WorldRuntime(idleWorld, idleStore, () => {}, undefined, () => {}, 25);
  idleRuntime.start();
  await delay(140);
  await idleRuntime.stop();
  console.log(
    `Idle checkpoints (140ms @ 25ms cadence): full snapshot saves=${idleSaves}, cheap leaseRenewals=${idleRenewals} (avoided ~${idleRenewals * Math.round(boundedBytes / 1024)} KB JSON rewrites)`
  );
}

async function benchmarkAtlasSingleflight() {
  header('4. AtlasCache Singleflight Burst (100 Concurrent Readers)');
  let originQueries = 0;
  const cache = new AtlasCache(async () => {
    originQueries++;
    await delay(25);
    return [{ id: 'alder-basin', name: 'Alder Basin', population: 4, day: 1 }];
  });
  const start = performance.now();
  await Promise.all(Array.from({ length: 100 }, () => cache.read()));
  await Promise.all(Array.from({ length: 100 }, () => cache.read()));
  const elapsed = performance.now() - start;
  const stats = cache.metrics();
  console.log(
    `200 reads (100 concurrent cold + 100 warm) -> originQueries=${originQueries}, cache hits=${stats.hits}, misses=${stats.misses}, elapsed=${elapsed.toFixed(1)}ms`
  );
}

async function benchmarkLiveHttpServer() {
  header('5. Live Gateway Loopback HTTP + WS End-to-End Micro-Benchmark');
  const port = 49481;
  const baseUrl = 'http://127.0.0.1:' + port;
  const folder = await mkdtemp(join(tmpdir(), 'ecotone-bench-'));
  const worldFile = join(folder, 'world.json');
  const accountFile = join(folder, 'accounts.json');
  const accounts = new FileAccounts(accountFile);
  await accounts.open();
  const pwHash = await hashPassword('bench-password-123');
  const worldIds: string[] = ['alder-basin'];
  for (let i = 1; i <= 15; i++) {
    const id = 'bench-world-' + i;
    await accounts.register({ username: 'benchuser' + i, worldId: id, worldName: 'Colony ' + i, passwordHash: pwHash });
    await saveJsonFile(join(folder, 'worlds', id + '.json'), createWorld(id, {
      name: 'Colony ' + i,
      bots: [{ name: 'Ada', sex: 'female', skill: 'farmer' }, { name: 'Ben', sex: 'male', skill: 'lumberjack' }],
    }));
    worldIds.push(id);
  }
  await accounts.close();

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    WORLD_FILE: worldFile,
    ACCOUNT_FILE: accountFile,
  };
  delete env.DATABASE_URL;
  delete env.RENDER;
  delete env.SECURE_COOKIES;

  let child: ChildProcess | undefined;
  const sockets: WebSocket[] = [];
  try {
    child = spawn(process.execPath, ['dist/server/main.js'], { cwd: process.cwd(), env, stdio: 'pipe' });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try { if ((await fetch(baseUrl + '/health')).ok) break; } catch { /* starting */ }
      await delay(30);
    }

    // Open 24 live WS viewers spread across worlds and wait for initial snapshots
    let snapshots = 0;
    let updates = 0;
    await Promise.all(Array.from({ length: 24 }, (_, idx) => new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/live?world=${encodeURIComponent(worldIds[idx % worldIds.length])}`);
      sockets.push(ws);
      ws.on('error', reject);
      ws.on('message', raw => {
        const msg = JSON.parse(raw.toString()) as WorldMessage;
        if (msg.type === 'snapshot') { snapshots++; resolve(); }
        else updates++;
      });
    })));
    await delay(300);

    // Measure 50 paginated GET /api/atlas?page=1&limit=12 requests
    const atlasLatencies: number[] = [];
    for (let i = 0; i < 50; i++) {
      const start = performance.now();
      const page = await (await fetch(baseUrl + '/api/atlas?page=1&limit=12')).json() as AtlasPage;
      if (page.worlds.length > 0) atlasLatencies.push(performance.now() - start);
    }
    atlasLatencies.sort((a, b) => a - b);
    const atlasP99 = atlasLatencies[Math.floor(atlasLatencies.length * 0.99)] ?? 0;

    const metrics = await (await fetch(baseUrl + '/metrics')).json() as Record<string, unknown>;
    console.log(
      `HTTP/WS End-to-End (${worldIds.length} live worlds, 24 WS viewers): snapshots=${snapshots}, updates=${updates}, ` +
      `/api/atlas?page=1&limit=12 p99=${atlasP99.toFixed(2)}ms`
    );
    console.log('/metrics snapshot:', JSON.stringify(metrics));
  } finally {
    for (const ws of sockets) ws.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    await rm(folder, { recursive: true, force: true });
  }
}

async function main() {
  console.log(`Ecotone Load & Performance Benchmark (Node ${process.version}, ${process.platform} ${process.arch})`);
  await benchmarkLiveRuntimeSoak();
  benchmarkTileDiffAndPayloads();
  await benchmarkBoundedHistoryAndViewCache();
  await benchmarkAtlasSingleflight();
  await benchmarkLiveHttpServer();
}

void main();
