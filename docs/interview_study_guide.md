# Ecotone Engineering & Interview Study Guide

A complete phase-by-phase guide to Ecotone's architecture, function-level code flows, distributed systems invariants, and engineering tradeoffs.

---

## 1. System Mental Model in 30 Seconds

Ecotone is a **persistent, server-authoritative multi-world ecosystem simulation** split across four decoupled folders:

- [shared/](../shared/readme_shared.md) — Shared TypeScript protocol types (`WorldView`, `WorldMessage`, `WorldUpdate`, `AtlasPage`, `Tile`, `BotView`) used cleanly by client and server.
- [game/](../game/readme_game.md) — **Pure simulation engine** (zero HTTP, database, or browser imports). Uses deterministic virtual timestamps (`world.time`), a seeded PRNG (`nextRandom`), and a priority event queue (`world.events`).
- [server/](../server/readme_server.md) — Node/Express gateway (`main.ts`), standalone or remote workers (`worker.ts`), scheduler (`WorldRuntime`, `WorkerScheduler`), WebSocket delta broadcaster (`WorldFeed`, `createLiveWorld`), and PostgreSQL / JSON file persistence (`PostgreSqlWorldStore`, `PostgreSqlAccounts`).
- [web/](../web/readme_web.md) — React inspector/atlas/landing UI (`main.tsx`, `atlas.tsx`, `BotInspector`, `LandingPage`, `EcosystemBuilder`) and PixiJS WebGL tilemap (`WorldMap`) that animates server-approved routes locally.

**Core architectural invariant:**  
The server runs the simulation continuously in memory (`WorldRuntime`) whether anyone watches or not. Exactly **one worker holds an active lease** per world at any time (`owner_id`, `owner_version`, `owner_until` in PostgreSQL). Browsers are read-only WebSocket spectators except authenticated world owners issuing idempotent skill commands.

---

## 2. Phase-by-Phase Breakdown

### Phase 1: Deterministic Engine & Autonomous Colonists (`game/`)

**Goal:** Build a testable, replayable 40 × 40 ecosystem where autonomous bots survive, learn from delayed rewards, form households, mentor each other, and resolve resource contention without HTTP or database dependencies.

1. **Deterministic Clock & Replayability (`game/world.ts`, `game/settings.ts`)**
   - `1` real minute = `1` game hour; `1` game day = `24` real minutes (`gameDay`).
   - Worlds never depend on `Math.random()` or wall-clock `Date.now()` inside simulation rules. Every random roll uses `nextRandom(world)` (updating `world.randomSeed`), and all scheduled actions live in `world.events` sorted by `(due, sequence)` via `scheduleEvent(world, due, event)`.
   - Snapshots store `time`, `randomSeed`, `revision`, `nextSequence`, `nextHistoryId`, `nextBotId`, and `events` so saving/reloading reproduces identical execution (`npm test` verifies replay equality across restarts).

2. **Event-Driven Simulation Loop (`game/actions.ts`)**
   - `advanceWorld(world, time, stepLimit)` migrates older saves cleanly (`updateSavedLifespan`, `migrateSharedSupplies`, `staggerSavedMeals`, `initializeEconomy`), then pops due events where `event.due <= time`:
     - World events: `"new day"` (`runNewDay`), `"new trees"` (`growTrees`), `"berries regrow"`, `"compost ready"`, `"review shelter"`, `"review birth"`.
     - Bot lifecycle events (`handleWorldEvent`):
       - `"bot thinks"` → `chooseNextAction(world, bot)`
       - `"bot arrives"` → `arriveAtDestination(world, bot)`
       - `"bot finishes work"` → `resolveWildClaims(world, bot)` → `finishScheduledWork` / `finishBotTurn`
       - `"meal"` → `feedBot(world, bot)`
       - `"old age"` → `removeBot(world, bot, "Died of old age.")`
   - Each processed event increments `world.revision++`.

3. **Movement & Reachability Caching (`game/bot_movement.ts`, `game/bot_housing.ts`)**
   - `reachableTiles(world, origin)` computes BFS reachability across walkable tiles, cached per world until buildings/crossings mutate terrain (`clearRouteCache(world)`).
   - `findRoute(world, origin, target)` extracts server-approved paths (`Movement`), which clients smoothly interpolate using `currentBotPosition`.
   - `canPlaceBuilding` + `connectedBuildingEntrance` guarantee builders never seal existing home entrances or strand colonists.

4. **Delayed Learning & Social/Economic Rules**
   - **Compost learning (`game/compost_learning.ts`):** When a farmer applies compost (`canTryFirstCompost`), `world.compostApplied[tile]` records who applied it and prior soil fertility. At harvest (`plantOrHarvestField`), the bot receives delayed reward combining yield gain and soil recovery credit, updating per-bot weights (`compostWeights`).
   - **Multi-choice decisions (`game/bot_behavior.ts`, `game/colony_choices.ts`, `game/bot_scouting.ts`):** Lightweight per-bot scorers (`chooseOption`, `decisionScore`, `learnFromDecision`) evaluate farming vs. berry gathering (`rankFoodWork`), scouting vs. break (`considerScouting`, `finishScoutTrip`), shelter timing (`considerBuilding`, `reviewBuiltShelter`), pairing (`canStartFamilyWith`, `pairingDecision`, `areCloseRelatives`), and sharing discoveries/meals (`shareBerryDiscovery`, `considerSharingFood`).
   - **Households & Economy (`game/household_stock.ts`, `game/household_economy.ts`, `game/toolmaking.ts`, `game/fishing.ts`, `game/construction_learning.ts`):** Separate town hall vs. shelter pantries/wallets, fixed-price tool escrow (`placeToolOrder`, `fulfillToolOrder`, `expireToolOrders`), riverbank fishing stretches (`fishStock`, `turnBerryIntoBait`), and bridge/crossing discovery (`noteDeliveryDetour`, `compareCrossing`).

---

### Phase 2: Persistence, Gateway API, Auth, Paginated Atlas & Live Streaming (`server/` + `web/`)

**Goal:** Turn the pure engine into a persistent multi-user web app with owner accounts, live read-only spectating, fast WebSocket delta delivery, and bounded memory/DB growth.

1. **Scheduler & Runtime Loop (`server/scheduler/worker_scheduler.ts`, `server/scheduler/world_scheduler.ts`)**
   - `WorkerScheduler` maintains a single coalesced `setTimeout` (`arm()`) across all worlds hosted in one worker process, firing due `wakeAt` callbacks cleanly.
   - Each live world runs inside a `WorldRuntime` instance:
     - `runInOrder()` serializes event steps, checkpoints, skill mutations, and clean shutdown via a per-world promise chain so concurrent async DB saves can never reorder world mutations.
     - `enqueueCheckpoint()` runs every `10s`, cloning a snapshot when dirty and chaining `store.save(snapshot)` or `store.renewLease()` onto an asynchronous serialized `persistQueue` so slow TLS PostgreSQL commits (~400 ms) never stall simulation events on the worker thread (confirmed skill edits and clean shutdown await `persistQueue`).
     - `view()` memoizes `publicWorld(world, serverTime)` keyed by `world.revision` so multiple viewers or flushes within the same revision avoid repeated clones (`publicWorld` also uses explicit shallow cloning instead of `structuredClone`).

2. **Bounded History & Indexed DB Pagination (`server/database/world_store.ts`, `server/scheduler/world_scheduler.ts`)**
   - **Problem fixed:** Unbounded `world.history` previously grew in RAM and forced every load to pull full event tables.
   - **Fix:** `PostgreSqlWorldStore.load()` loads only the latest `historyMemoryLimit = 250` rows into RAM (`ORDER BY event_id DESC LIMIT 250`). On `save()`, new entries beyond `savedHistoryId` are bulk-inserted via `unnest(...)` inside the same PostgreSQL transaction as the world snapshot, and post-`COMMIT` RAM trims back to `250` entries.
   - `prepareWorldTables()` defines a generated stored column `bot_id text GENERATED ALWAYS AS (entry->>'botId') STORED` and composite index `ecotone_bot_history_bot(world_id, bot_id, event_id DESC)`.
   - `WorldRuntime.history(botId, before)` scans the in-memory tail backwards first and seamlessly pages older entries via `store.history(botId, dbUpper, remaining)` when the UI clicks `"View more"` / `"Load older actions"`.

3. **Accounts, Auth, Rate Limiting & Atlas (`server/database/accounts.ts`, `server/api/`, `server/main.ts`)**
   - **Sessions (`account_session.ts`):** Passwords use Node `scrypt` + per-password salt with `timingSafeEqual`; sessions store SHA-256 token hashes in `HttpOnly`, `SameSite=Strict` cookies (`30` days).
   - **Rate Limiting (`rate_limit.ts`):** `rateLimitKey()` normalizes IPv4-mapped IPv6 and groups IPv6 clients by `/64` prefix; `allowRequests()` evicts expired/oldest buckets in O(1) LRU order so a full bucket map (`2048`) never locks out legitimate new IPs. Also applies per-username sign-in throttling and WebSocket `/live` upgrade throttling.
   - **Read-through Ownership (`main.ts`, `accounts.ts`):** `ensureKnownWorld(id)` checks in-memory `directory`, falling back to indexed `accounts.findWorldOwner(id)` on cache miss with a bounded 10s negative cache (`unknownWorlds`).
   - **Singleflight Paginated Atlas (`atlas_cache.ts`, `main.ts`, `web/src/atlas.tsx`):**
     - `AtlasCache` shares a single in-flight database refresh across concurrent callers for a 5-second TTL, tracks `hits`/`misses`, and uses generation tokens so stale queries completed after `invalidate()` cannot overwrite fresh registrations.
     - Unparameterized `GET /api/atlas` stays backwards-compatible (`AtlasWorld[]`), while `GET /api/atlas?page=1&limit=12&q=...` returns paginated `AtlasPage` objects backed by `WorldRouter.summariesFor(ids)` primary-key lookups (`WHERE id = ANY($2)`), and `GET /api/atlas/:worldId` serves single-world metadata so opening world #13+ directly never fetches the whole atlas.

4. **Live WebSocket Streaming (`server/api/live_world.ts`, `shared/protocol.ts`, `web/src/connection/live_world.ts`)**
   - `WorldFeed.notify()` batches updates over `100ms`, compares all 1,600 tiles using zero-allocation `tileEqual()`, diffs per-bot fields (`diffBots` / `diffBot`) and history tails (`diffHistory`), and emits `{ type: 'update', baseRevision, world: { ...update, botChanges, removedBotIds, tiles: changedPairs } }` deltas via shared `applyWorldUpdate()`. During quiet periods, `createLiveWorld()` sends `3s` JSON `keepalive` frames alongside `15s` WS `ping`/`pong` keepalives so browsers detect silent proxy drops immediately.
   - `createLiveWorld()` caps rooms (`40`/world, `160` global), shares serialized JSON strings across viewers via a `WeakMap<WorldMessage, string>`, and drops slow clients (`client.bufferedAmount > 256_000`) so slow viewers never backpressure the simulation.
   - Clients validate `current.revision === message.baseRevision`; on mismatch, silent proxy stall (`6s` dead-socket watchdog in `useLiveWorld`), or socket drop, `useLiveWorld` reconnects cleanly (`250ms` on watchdog / `1.25s` on drop) for a fresh `snapshot`.

---

### Phase 3: Distributed Workers, Fencing Leases & Failover (`server/worker.ts`, `server/workers/`)

**Goal:** Run Gateway and N stateless simulation workers (`w1`, `w2`, ...) in separate processes/containers backed by PostgreSQL leases, weighted rebalancing, and crash recovery.

1. **Worker Connection & Telemetry (`server/worker.ts`, `server/workers/worker_connection.ts`, `server/workers/worker_messages.ts`)**
   - Workers connect *outbound* over `wss://.../internal/worker` authenticated with `Bearer <WORKER_SECRET>` (`timingSafeEqual`) + UUID `x-ecotone-worker-id` header, so workers can run in separate private networks or cloud accounts behind NAT without opening inbound worker ports.
   - `WorkerConnection.request()` multiplexes gateway commands (`start`, `stop`, `view`, `history`, `changeSkill`, `subscribe`, `unsubscribe`) with `256` inflight limits and `8s` timeouts.
   - Workers measure event-loop delay (`monitorEventLoopDelay({ resolution: 20 })`), `rssMb`, per-world bot counts, and save/renewal stats, publishing `WorkerLoad` on `'ready'` and every 10s heartbeat `'ping'` (`'telemetry'`).

2. **Weighted Routing & Hysteresis Rebalancing (`server/workers/world_router.ts`)**
   - `WorldRouter.worldCost(id, worker)` computes `1 + bots * 0.25 + viewers * 1.5`.
   - `WorldRouter.workerScore(worker)` sums hosted world costs plus `pendingStarts.size * 2` and a penalty `(lagP99Ms - 40) * 0.1` when a worker's event loop starts lagging.
   - `assignWorlds()` places unleased worlds (max 8 per 1.5s cycle) on the lowest-score worker, and rebalances with hysteresis (`countGap >= 2 || scoreGap >= 4`) preferring 0-viewer worlds so live spectators aren't needlessly disrupted.

3. **Lease Fencing & Crash Recovery (`server/database/world_store.ts`, `server/workers/worlds.ts`)**
   - **Single-writer fencing:** `PostgreSqlWorldStore.load()` acquires a world with:
     ```sql
     UPDATE ecotone_worlds
     SET owner_id = $2, owner_version = owner_version + 1,
         owner_until = clock_timestamp() + interval '45 seconds'
     WHERE id = $1 AND (owner_id IS NULL OR owner_until <= clock_timestamp())
     ```
     Every checkpoint (`save()`) and heartbeat (`renewLease()`) requires `WHERE id = $1 AND owner_id = $2 AND owner_version = $3 AND owner_until > clock_timestamp()`. Even if a network-partitioned/paused zombie worker wakes up later, `rowCount === 0` throws `WorldOwnershipUnavailable`, calling `markUnavailable()` immediately so stale writers can never overwrite newer state.
   - **Crash failover:** If `ecotone-w1` crashes or is suspended, `WorldRouter.removeWorker()` closes affected streams (`1012` reconnect). Once `owner_until` (`45s` TTL) expires in PostgreSQL, `assignWorlds()` reassigns orphaned worlds to `ecotone-w2`, which resumes simulation from each world's last committed checkpoint.

---

## 3. Code Flow Traces (Walkthroughs for Interviews)

### Trace A: Autonomous Bot Action → DB Checkpoint → Live Browser Render
1. `WorkerScheduler.arm()` (`server/scheduler/worker_scheduler.ts`) fires timer for earliest due event across hosted worlds.
2. `WorldRuntime.scheduleWake()` (`server/scheduler/world_scheduler.ts`) queues `runDueEvents()` inside `runInOrder()`.
3. `advanceWorld()` (`game/actions.ts`) pops `{ kind: "bot thinks", botId }` → `handleWorldEvent()` → `chooseNextAction()` picks work (e.g. `availableWork()` + `rankFoodWork()`), plans route via `findRoute()` (`game/bot_movement.ts`), sets `bot.action`, schedules `"bot arrives"`, and increments `world.revision++`.
4. `WorldRuntime` sets `this.dirty = true`, clears `cachedView`, and invokes `onWorldChange()` → `WorldFeed.notify()` (`server/api/live_world.ts`).
5. After `100ms` batching, `WorldFeed` calls `runtime.view()`, diffs bots, history, and 1,600 tiles (`diffBots`, `diffHistory`, `tileEqual`), emits a sparse `WorldUpdate` delta (`server/worker.ts`), or emits a `3s` idle JSON `keepalive`.
6. `WorldRouter.receiveWorld()` (`server/workers/world_router.ts`) updates gateway cache via `applyWorldUpdate()` and broadcasts cached `WeakMap` JSON payloads (`bufferedAmount <= 256_000`).
7. Browser `useLiveWorld()` (`web/src/connection/live_world.ts`) reconstructs updates via `applyWorldUpdate()` (forcing a `250ms` reconnect if the `6s` watchdog sees silence), `WorldMap` (`web/src/map/world_map.tsx`) interpolates sprite movement along `bot.movement.path`, and `BotInspector` (`web/src/bot_inspector/bot_inspector.tsx`) updates stats/thoughts.
8. Within `10s`, `WorldRuntime.enqueueCheckpoint()` clones the snapshot onto `persistQueue` so `PostgreSqlWorldStore.save()` commits asynchronously in one DB transaction (`ecotone_worlds` JSONB update + `ecotone_bot_history` unnest insert + `owner_until` extension) without stalling live bot turns, trimming `world.history` in RAM back to 250 entries afterwards.

### Trace B: Owner Skill Edit with Idempotency
1. Owner changes dropdown in `BotInspector` and clicks **Save skills** → `POST /api/worlds/:worldId/bots/:id/skill` with `{ skill, additionalSkills, requestId }` (`UUID`).
2. `server/main.ts` checks `allowApi`, `currentOwner(accounts, request)` cookie session hash, `owner.worldId === id` ownership, and `isSpecialistSkill` validation.
3. `WorldRouter.changeSkill()` forwards command to the owning worker (`WorkerConnection.request`).
4. `WorldRuntime.changeSkill()` runs inside `runInOrder()`:
   - Checks `world.ownerCommands[requestId]`; if already present, returns `matchesSkillAssignment(...)` immediately (safe retry without re-applying).
   - Clones candidate state, runs `assignSkill()` (`game/actions.ts`) recording `"Player assigned ..."` in history and storing `ownerCommands[requestId]`, then awaits `this.store.save(next)` **before** mutating `this.world` in memory or returning `true` (`HTTP 200`).

### Trace C: Worker Crash & Automatic Lease Failover
1. Worker `ecotone-w1` disconnects (crash or suspend) → `WorldRouter.removeWorker()` clears its `workers` entry and closes active WS streams (`closeWorkerStreams`).
2. `assignWorlds()` calls `stores.activeLeases()` (`owner_until > clock_timestamp()`). Orphaned worlds still hold valid DB leases until their 45s window expires, preventing split-brain dual ownership.
3. After `45s`, `owner_until <= clock_timestamp()`, `activeLeases()` stops returning `w1`'s worlds, and `assignWorlds()` dispatches `start` (up to 8 worlds per `1.5s` cycle) to `ecotone-w2`.
4. `ecotone-w2` calls `PostgreSqlWorldStore.load()`, atomically bumping `owner_version` and loading only the last `250` history items; reconnecting viewer WebSockets automatically receive fresh snapshots from `w2`.

---

## 4. Tough Interview Questions & Tradeoffs

- **Why keep live worlds in RAM + checkpoint every 10s instead of reading/writing PostgreSQL on every bot event?**  
  With 200 bots firing ~7k–9k events/sec locally (and ~340ms round-trip latency per Supabase write over TLS), per-event DB commits would collapse throughput to ~3 events/sec. In-memory simulation + 10s dirty-gated checkpoints trade at most 10s of routine work on an ungraceful crash while keeping confirmed owner edits durable before ACK (`changeSkill`).
- **How does Ecotone scale past a single Gateway SPOF, and why a worker↔gateway mesh instead of Redis?**  
  Workers hold stateful simulation loops in RAM (`owner_version` fencing in PostgreSQL), while Gateways serve auth, Atlas, and viewer WebSockets. Instead of inserting Redis Pub/Sub into the live simulation stream (which adds a second network hop, fire-and-forget drop risk during failovers, and another middleman SPOF unless run Multi-AZ), each worker dials **every** Gateway (`GATEWAY_URLS`) directly with independent per-gateway stream subscriptions (`server/worker.ts`), and Gateways coordinate world placement via a short-TTL PostgreSQL leader lock (`ecotone_gateway_leader` + `pg_try_advisory_xact_lock(60978202)` in `server/database/world_store.ts` & `server/workers/world_router.ts`). If the active leader crashes, surviving gateways keep streaming live worlds uninterrupted and automatically take over placement leadership.
- **What happens if `w1` pauses (GC/network freeze >45s) and wakes up after `w2` took over?**  
  Because `w2` incremented `owner_version` in PostgreSQL during `load()`, `w1`'s next `save()` or `renewLease()` matches `0` rows (`owner_version = $3` fails), throws `WorldOwnershipUnavailable`, triggers `markUnavailable()`, and shuts down `w1`'s stale `WorldRuntime` cleanly.
- **Proxy, Keepalive & Browser Hardening Applied After Live QA:**  
  `server/api/live_world.ts` extracts trusted `x-forwarded-for` client IPs for raw WS upgrade rate limiting (`forwardedClientIp`), sends 3s idle JSON `keepalive` frames alongside 15s protocol `ping`/`pong` keepalives, and compacts deltas (`diffBots` / `diffHistory`) so 18-bot updates shrink dramatically (`<25%` of raw full-bot updates). `web/src/connection/live_world.ts` enforces a 6s dead-socket watchdog (`250ms` reconnect) to defeat silent edge-proxy WS blackholes, `server/scheduler/world_scheduler.ts` moves checkpoint DB writes onto asynchronous `persistQueue`, `game/` balances adult cooldown (`4d`), tree regrowth (`gameDay`, up to `4/day`), capped shelter growth (`shelterBuildLimit`), and 2-day abandoned shelter reclamation, `server/main.ts` sets `keepAliveTimeout = 65_000` / `headersTimeout = 66_000`, `web/src/atlas.tsx` retries transient errors once, `web/public/favicon.svg` + `/favicon.ico` redirect eliminate console 404s, and `.landing_watermarks` hides below `1200×821` cleanly.

