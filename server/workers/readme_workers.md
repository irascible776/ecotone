# workers

Start with `worlds.ts` for the runtime lifecycle. The same runtime runs in standalone mode and on dedicated workers. Each worker has one scheduler and holds only its assigned worlds in memory.

`world_router.ts` accepts authenticated worker connections. Each gateway checks PostgreSQL placement leadership (`ecotone_gateway_leader`) via a short-TTL transaction lock so only one leader assigns or rebalances worlds across ready workers, while standby gateways still serve reads, authenticated writes, and live streams over the worker mesh. For a handoff, the source stops taking work, saves, and releases its database lease so the destination can acquire a new ownership version and restore the save.

`worker_messages.ts` defines the worker protocol and `parseGatewayTargets()`. `worker_connection.ts` tracks requests, deadlines, and connection health. `../worker.ts` connects out to every configured gateway (`GATEWAY_URLS` or `GATEWAY_URL`) with isolated per-gateway stream subscriptions and serves `/health` and `/metrics`.
