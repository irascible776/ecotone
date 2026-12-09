# Ecotone

Ecotone is a persistent ecosystem simulation. The Node server runs one 40 × 40 world per account, each starting with four autonomous bots. The browser animates their routes and lets you inspect each bot or assign primary and additional skills.

## Run locally

Use Node.js 20.19+ on the 20.x line, or 22.12+.

```sh
npm ci
npm run build
npm start
```

Open http://127.0.0.1:4173. Create an account to get a colony, or use the World atlas to watch one without an account. Select Rowan to watch the lumberjack choose a tree, carry wood to the town hall, and record the delivery in the inspector. No database account is required for this run. The original colony save is `.local/world.json`. Other saves live under `.local/worlds/`, and local accounts and sessions use `.local/accounts.json`. Closing the browser leaves the simulation running. Restarting the server resumes from its last checkpoint.

Run `npm test` for the simulation and restart checks, and `npm run test:integration` for the account and spectator flow. Crops use the agreed game clock and can take 16 real minutes to mature. The harvest test uses simulated time.

## Follow a wood delivery

1. [game/actions.ts](game/actions.ts) finds useful work, chooses the route, and applies the result when Rowan reaches the destination.
2. [server/scheduler/world_scheduler.ts](server/scheduler/world_scheduler.ts) wakes the world when its next event is due and saves it periodically.
3. [server/api/live_world.ts](server/api/live_world.ts) batches world changes for connected viewers.
4. [web/src/map/world_map.tsx](web/src/map/world_map.tsx) animates movement. [web/src/bot_inspector/bot_inspector.tsx](web/src/bot_inspector/bot_inspector.tsx) shows the matching result and history.

Phase 1 adds learned decisions for scouting, gathering versus farming, shelter timing, pairing, and sharing. Follow a scout's thought bubble, watch it tell another bot about berries, then open the scout's learning panel after that tip is used. The same simulation runs when the browser disconnects. Public live spectating and owner-only editing are implemented. The gateway can run separately from the simulation workers. Hosted capacity testing is a later milestone.

A birth records both parents, the child's sex, and its inherited skills. The inspector shows the birth in all three bots' histories. Curiosity and friendliness partly come from the parents. Bots can learn specialist skills through practice and finish skilled work faster as they gain experience. Meals take place at different times each day. Bots pursue personal goals for exploration, companionship, or craft. Housing starts with four town hall beds and gains three per shelter, bounded cleanly by colony demand with abandoned huts reclaimed over time. The population cap of 24 is a tunable prototype setting. The town hall pantry belongs to its residents. Each occupied shelter has separate supplies and a pair of garden plots. Wild resources are open to all; bots can yield or insist when a resource runs short.

Households have separate wallets and can sell excess food or buy it from the town hall. A communal school teaches toolmaking and workshops fulfill orders for rods and ploughs. A rod lets any bot fish from a riverbank, and bots learn when to spend bait. Each household favors fishing, farming, or foraging based on its location, skills, and supplies. A new maker can use a workshop left vacant by its former maker. Builders can test candidate crossings on copied terrain after repeated delivery detours, then place a useful crossing using household wood.

## Storage and deployment

The local file store is for **one local process**. Set `DATABASE_URL` to use the PostgreSQL store, which creates its own world and history tables and uses a database lease to protect ownership. For separate gateway and worker services, follow the setup below. The standalone build and tests run without a hosted database.

Only a signed-in owner may submit skill edits. The world ID scopes saves, history, actions, and live subscriptions. A checkpoint saves the world and history together. A confirmed skill edit is saved before the server returns success.

On a trusted loopback-only setup, use `ADOPT_LOCAL_WORLD=1 npm start` before creating the first account to attach the original save to that account. Otherwise the original colony is a public demo and new accounts start fresh. On a hosted HTTPS instance outside Render, set `SECURE_COOKIES=1`. Use PostgreSQL for hosted persistence.

The gateway caches the public atlas for five seconds and shares one refresh among concurrent viewers. Registering a world clears the cache so the next request includes it. Population and day come from durable checkpoints. Live WebSocket views follow the worker that owns the world.

## Deploy the gateway and workers on Render

Create one **Web Service** for the gateway. To run a worker in another workspace, create a separate service from the same repository and revision. Workers connect out over `wss://`, so they can run in another Render account without access to the gateway’s private network. A paid **Background Worker** can also run the worker start command.

| Setting | Gateway Web Service | Worker Web Service |
| --- | --- | --- |
| Root directory | Repository root | Repository root |
| Build command | `npm ci --include=dev && npm run build` | `npm ci --include=dev && npm run build` |
| Start command | `npm run start:gateway` | `npm run start:worker` |
| Health check path | `/health` | `/health` |
| `DATABASE_URL` | Shared PostgreSQL URL | Same PostgreSQL URL |
| `WORKER_SECRET` | Random shared secret | Same secret |
| `GATEWAY_URL` | | Gateway’s public HTTPS URL |

Copy [the gateway template](.env.gateway.example) to `.env.gateway.local` and [the worker template](.env.worker.example) to `.env.worker.local`. Fill in the copies and use **Environment → Add variable → Import from .env** in each Render service. Both workers use the same completed worker file. Git ignores the completed local copies.

Use a database connection string from Supabase’s **Connect** dialog, with TLS enabled. For IPv4 use the **Session pooler** connection string. Use the same database role that owns the tables on every process. Generate `WORKER_SECRET` once with `openssl rand -hex 32`. Set both secrets in the Render environment settings.

Deploy the gateway first, then the worker. The gateway’s `/health` should report a connected worker and `worldReady: true` when the demo world is ready. Visit the gateway URL, create a user world, and open its live view in a second tab. Then add a second worker and check that the gateway reports two workers and both worlds still open. The worker’s public HTTP listener serves only health checks.

Run one gateway replica. Each worker has a distinct connection to the gateway, including when Render launches several replicas of one worker service. Workers acquire world leases in PostgreSQL. Adding a worker automatically places new worlds and redistributes existing worlds by count. Viewers reconnect and receive a fresh snapshot after a move. A crashed worker’s worlds can resume from their last durable checkpoint after its 45-second lease expires. The simulation clock resumes from that checkpoint.

Render Free is suitable for a deployment smoke test and can idle. Each free service has one instance. For platform autoscaling, run the worker service on eligible paid compute with a Pro workspace or higher and configure CPU or memory targets in Render. [Render scaling](https://render.com/docs/scaling) · [Render Free](https://render.com/docs/free) · [Supabase connection options](https://supabase.com/docs/guides/database/connecting-to-postgres)
