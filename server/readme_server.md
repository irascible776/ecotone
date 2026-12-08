# server

Start at `main.ts` for sessions, access checks, HTTP routes, and public WebSocket upgrades. It starts a local runtime with `npm start`, or routes to dedicated simulation workers with `npm run start:gateway`.

`worker.ts` starts a simulation worker with `npm run start:worker`. See `workers/readme_workers.md` for world placement, live streams, and failover. Each world runs while its viewing room is empty.
