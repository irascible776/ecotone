# connection

Opens the WebSocket, reconstructs full state from sparse `WorldUpdate` deltas via `applyWorldUpdate`, and forces fast reconnect via a 6s dead-socket watchdog. Start at `live_world.ts`.

`accounts.tsx` handles local sign-in. `live_world.ts` opens one public subscription for the currently viewed world.
