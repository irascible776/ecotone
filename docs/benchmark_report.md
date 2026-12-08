# Ecotone Benchmark & Verification Report

All numbers below were measured after the engineering fixes at commit `3da82cf` across three environments:
1. **Local host:** Node `v20.20.2`, `linux x64` (loopback & in-memory engine/WS benchmarks via `npm run bench`).
2. **Managed PostgreSQL:** Supabase Session Pooler (`aws-0-ap-south-1.pooler.supabase.com:5432`) over TLS from the local client (`npm run bench:prod -- db-bench`).
3. **Deployed cluster:** Render Free Tier Singapore (`ecotone-gateway`, `ecotone-w1`, `ecotone-w2`; `0.1 vCPU` shared burstable, `512 MB` RAM limit per service) connected to Supabase PostgreSQL.

> **Scope note:** `npm run test:cluster` (automated local multi-process cluster test) was not executed locally because no local PostgreSQL instance was running; distributed cluster placement, 220-bot stability, and crash failover were instead verified directly on the live Render + Supabase deployment.

---

## 1. Automated Test Suite Status

Ran `npm run build && npm test && npm run test:integration`:
- **`npm run build`:** Passed (`tsc --noEmit`, `tsc -p tsconfig.server.json`, Vite client bundle across 791 modules in `12.91s`).
- **`npm test`:** **61 / 61 passed** (`0` failed, `0` skipped, `9.33s`), including 5 regression tests in [tests/engineering_fixes.test.ts](../tests/engineering_fixes.test.ts):
  - IPv6 `/64` rate-limit grouping & LRU bucket eviction under full map capacity
  - Structural `tileEqual` equality across nested field state
  - Revision-keyed `WorldRuntime.view()` memoization, snapshot isolation, & store fallback history pagination
  - Dirty-gated `renewLease()` on idle checkpoints vs `save()` on world mutations
  - HTTP verification of legacy `/api/atlas`, paginated/filtered `/api/atlas?page=&limit=&q=`, `/api/atlas/:id`, and `/metrics`
- **`npm run test:integration`:** **1 / 1 passed** (`phase_two.integration.js`, `3.18s`).

---

## 2. Local Engine, Memory & Wire Efficiency (`npm run bench`)

| Benchmark Scenario | Measurement Before / Baseline | Measurement After Optimization | Impact |
| --- | --- | --- | --- |
| **50 worlds × 4 bots** (200 bots, 4h sim / 39,000 events) | — | `5,673.7 ms` (**6,874 events/s**, **42.3× real-time**)<br>Slice `p50 = 124.05 ms`, `p99 = 380.22 ms` | High simulation headroom on single Node thread |
| **4 worlds × 50 bots** (200 bots, 4h sim / 41,408 events) | — | `4,668.0 ms` (**8,871 events/s**, **51.4× real-time**)<br>Slice `p50 = 89.49 ms`, `p99 = 196.40 ms` | Handles `AGENTS.md` 200-bot 4-world load cleanly |
| **Real-time 200-bot soak** (1.5s, 4×50 + `WorldFeed` diffs) | — | Lag `p50 = 10.34 ms`, **`p99 = 17.58 ms`**, `max = 25.59 ms`<br>`rss = 112 MB`, `wsMsgs = 52` (`2,182 KB`) | Sub-20ms P99 loop lag under live diffs |
| **WebSocket wire frame** (40×40 map, 2 changed tiles) | `34,247 B` full snapshot | `3,119 B` incremental delta | **90.9% smaller** wire payload |
| **1,000 flushes × 1,600 tiles diffing** | `1,418.05 ms` (`JSON.stringify`) | `1,288.02 ms` (`tileEqual`) | **1.1× faster** CPU + zero per-tile string allocations |
| **World state serialization (20,000 history events)** | `2,276 KB` unbounded | `61 KB` (250-entry tail) | **97.3% smaller** in-RAM / snapshot footprint |
| **View construction (`WorldRuntime.view()`)** | `9.953 ms` (`1` uncached `publicWorld`) | `0.800 ms` across `1,000` calls (`viewBuilds = 1`, `~0.8 µs/call`) | Eliminates redundant tile/bot cloning on read bursts |
| **Idle checkpoints (`140ms` @ `25ms` cadence)** | `5` full snapshot writes (`~305 KB`) | `0` snapshot saves, `5` `renewLease()` calls | Eliminates unnecessary idle JSONB rewrites |
| **`AtlasCache` burst (`100` cold concurrent + `100` warm)** | `200` uncached origin queries | **`1` origin query** (`hits = 100`, `misses = 1`, `26.1 ms`) | **99.5% DB query coalescing** on thundering herd |
| **Live standalone gateway loopback (16 worlds, 24 WS viewers)** | — | `24/24` snapshots, `0` dropped slow viewers<br>`/api/atlas?page=1&limit=12` `p99 = 86.83 ms`, `rss = 84 MB`, `heap = 17 MB` | Responsive local HTTP/WS serving |

---

## 3. Direct Supabase PostgreSQL Benchmarks (`npm run bench:prod -- db-bench`)

Measured across TLS (`ap-south-1` Session Pooler) after seeding **30 worlds × 6 bots (180 bots)** and **4,000 rows** in `ecotone_bot_history`:
- **Bulk seed (`30` worlds, `180` bots, `4,000` history rows):** `3,292.7 ms`
- **Bounded world load (`250`-entry history tail):** **`183.8 ms`**
- **Dirty `PostgreSqlWorldStore.save()` (full JSONB snapshot + tx):** `p50 = 180.8 ms`, **`p99 = 398.3 ms`**
- **Clean `PostgreSqlWorldStore.renewLease()` (heartbeat only):** `p50 = 51.2 ms`, **`p99 = 74.2 ms`** *(~3.5× faster p50, ~5.4× faster p99 vs dirty `save()`)*
- **Indexed `ecotone_bot_history` pagination (`bot_id` generated index, `limit=40`):** `p50 = 46.9 ms`, **`p99 = 51.7 ms`**

---

## 4. Live Render Cluster Benchmarks (`ecotone-gateway`, `ecotone-w1`, `ecotone-w2`)

### 4.1 Multi-World Cluster Stability (Up to `33` Live Worlds / `220` Bots)
Weighted routing balanced load (`1 + bots * 0.25 + viewers * 1.5` + lag penalty) evenly across both Render Free Tier workers:
- **2-worker steady state (`uptimeSec: 3293`, ~55 minutes continuous, ~8,942 cumulative DB saves):**
  - `ecotone-gateway`: `92 MB` RSS (`15 MB` heap), `eventLoopLagMs.p99 = 20.97 ms`, `droppedSlowViewers = 0`
  - `ecotone-w1`: `17 worlds` (`112` bots), `score = 45`, `96 MB` RSS, `lagP99Ms = 21.14 ms`, `avgSaveMs = 332.11 ms`
  - `ecotone-w2`: `16 worlds` (`108` bots), `score = 43`, `98 MB` RSS, `lagP99Ms = 21.07 ms`, `avgSaveMs = 341.39 ms`

### 4.2 Paginated Atlas & Live WebSocket Fan-Out
- **Paginated `/api/atlas?page=1&limit=12` (15-request concurrent bursts):**
  - Uncached burst #1: `584.6 ms` total (`p99 = 579.3 ms`)
  - Cached burst #2 (<5s TTL): `126.9 ms` total (`p99 = 120.4 ms`, **~4.6× faster**)
- **Spaced / moderate WebSocket spectator bursts (`12` distinct worlds, `4` shared world, or `15/batch`):**
  - Snapshot TTFB ranged **`402–731 ms`** with `0` errors.
  - During an intense `80`-viewer ramp (`20/batch`) immediately after waking 30 cold DB worlds, snapshot TTFB stretched to `p50 = 5,419.4 ms`, `p99 = 5,718.1 ms`, delivering all `80/80` snapshots and `1,033` live deltas (`droppedSlowViewers = 0`).
- **Observed Free-Tier proxy behavior:** External WS spectators on Render Free Tier observed `code=1006` disconnects around **`~21–31s`** (`task-701`, `task-709`, `task-725`, and `7` auto-reconnect cycles across a 180s monitor), which browser clients recover from via `1.25s` automatic reconnect in `useLiveWorld`. Chrome DevTools also hit one transient Cloudflare `Error 522` timeout on `/?view=atlas` while all 3 Render origins remained healthy (`HTTP 200` right after).

### 4.3 Live Production Worker Crash Failover (`ecotone-w1` Suspended → `ecotone-w2`)
Triggered by manually suspending **`ecotone-w1`** in Render Dashboard while `16` live WebSocket spectators monitored **33 worlds (~220 bots)**:
- **`t = 71.9s`:** `ecotone-w1` disconnect detected (`activeWorkers: 2 → 1`, `totalOwned: 16/33`, `w1 /metrics` → `503`).
- **`t = 107.8s → 118.4s`:** After the `45s` PostgreSQL lease TTL expired, `ecotone-w2` progressively reclaimed all `17` orphaned worlds (`16 → 20 → 22 → 24 → 28 → 31 → 33/33`).
- **Total failover recovery time:** **`46.4 seconds`** from disconnect detection (`45s` lease TTL + `~1.4s` reclaim completion).
- **Single surviving worker peak (`ecotone-w2` owning ALL `33` worlds / `220` bots alone):**
  - **`rssMb = 106 MB`** (+`5 MB` over its 16-world baseline, well within Render's `512 MB` RAM cap)
  - **`lagP99Ms = 21.07 ms`**
  - **`avgSaveMs = 340.66 ms`**
  - `ecotone-gateway`: `98 MB` RSS, `lagP99Ms = 20.99 ms`, `droppedSlowViewers = 0`, spectators reconnected seamlessly (`snapshots: 48 → 56`).

---

## 5. End-to-End Chrome Browser QA Summary
Verified live on `https://ecotone-gateway.onrender.com` with Google Chrome DevTools:
- **Landing page:** Assets/sprites loaded (`200`); initially flagged `/favicon.ico` `404` and `.watermark_bubble` text overlap on shorter desktop viewports, subsequently resolved in `web/public/favicon.svg`, `web/index.html`, and `web/src/style.css` (alongside `15s` WS `ping` keepalive, `keepAliveTimeout = 65_000`, `x-forwarded-for` WS rate-limit parsing, and `web/src/atlas.tsx` transient fetch retry).
- **World Atlas (`/?view=atlas`):** Confirmed `32` public ecosystems, `Page 1 ↔ Page 2` pagination, search filtering (`Bench Basin 015`), and direct open of world #15 (`/?world=bench-world-015`).
- **Alder Basin (`/?world=alder-basin`):** Verified live 40×40 PixiJS map movement, bounded scrollable `Bot inspector`, `"View more"`, and indexed `"Load older actions"` pagination.
- **Owner signup & persistence:** Registered `@qarendercheck`, created 3-bot colony `QA Hollow`, changed `Rowan`'s primary skill to `fisher` (`POST /api/worlds/.../bots/bot-1/skill [200]`), reloaded page, and verified `fisher` skill, `fisher XP`, `"Player assigned fisher."` history entry, and active fishing behavior persisted cleanly.

---

## 6. Multi-Gateway Mesh & Leader Failover Verification (Isolated Local PostgreSQL 16)
Executed via `npm run test:cluster` against a clean disposable PostgreSQL 16 instance (`tests/cluster.integration.ts`):
- **Single-gateway rebalancing & 45s lease crash recovery:** Passed in **`49.57 s`** (`6/6` worlds rebalanced across `w1`/`w2`/`w3` and reclaimed by single surviving worker after `SIGKILL`).
- **2-Gateway Mesh (`G1` + `G2` ↔ `w1` + `w2`) + Placement Leader Failover:** Passed in **`9.37 s`**:
  - Both Gateways attached cleanly to both workers (`workers = 2` on both `/health` checks) with exactly `1` elected placement leader (`ecotone_gateway_leader` + `pg_try_advisory_xact_lock`).
  - Session created on `G1` authenticated `POST .../skill` sent to standby `G2` (`200 OK`), and the live update streamed simultaneously to WebSocket viewers connected to both `G1` and `G2`.
  - After `SIGKILL` crashed the active placement leader, the standby Gateway kept all worker links and live viewer streams open uninterrupted (`standbyClosed = false`), reclaimed `placementLeader = true`, and provisioned new worlds cleanly.


