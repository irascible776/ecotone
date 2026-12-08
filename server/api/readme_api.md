# api

Live WebSocket delivery. Start at `live_world.ts` for snapshots, batches, and slow viewer handling. Reads the current world from the scheduler.

`account_session.ts` signs users in. `live_world.ts` groups public, read-only WebSocket viewers by world ID.
