# api

Live WebSocket delivery. Start at `live_world.ts` for snapshots, batches, and slow viewer handling. Reads the current world from the scheduler.

`account_session.ts` signs users in. `live_world.ts` groups public, read-only WebSocket viewers by world ID.

`atlas_cache.ts` keeps one public atlas response in the gateway for five seconds after a refresh. Concurrent requests share one PostgreSQL query. Registering a world invalidates the response immediately, and a query started before that registration cannot replace it. Population and day come from the latest saved summaries.
