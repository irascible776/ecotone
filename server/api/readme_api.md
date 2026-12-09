# api

Live WebSocket delivery. Start at `live_world.ts` for snapshots, sparse bot/history `WorldUpdate` deltas, 3s idle JSON `keepalive` broadcasts + 15s WebSocket `ping`/`pong` keepalives, proxy IP rate limiting, and slow viewer handling. Reads the current world from the scheduler.

`account_session.ts` signs users in. `live_world.ts` groups public, read-only WebSocket viewers by world ID.

`atlas_cache.ts` keeps one public atlas response in the gateway for five seconds after a refresh. Concurrent requests share one PostgreSQL query. Registering a world invalidates the response immediately, and a query started before that registration cannot replace it. Population and day come from the latest saved summaries.

`rate_limit.ts` extracts trusted proxy client IPs (`forwardedClientIp`), normalizes client IPv4/IPv6 `/64` keys, and applies bounded fixed-window LRU rate limiting across HTTP endpoints and WebSocket upgrades.
