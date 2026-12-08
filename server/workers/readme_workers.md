# workers

Start with `worlds.ts` for the runtime lifecycle. The same runtime runs in standalone mode and on dedicated workers. Each worker has one scheduler and holds only its assigned worlds in memory.

`world_router.ts` accepts authenticated worker connections. It routes by world ID, assigns worlds to ready workers, and moves a world when worker counts differ by at least two. For a handoff, the source stops taking work, saves, and releases its database lease. The destination can then acquire a new ownership version and restore the save. If a worker crashes, the gateway waits for its lease to expire before another worker restores the last checkpoint.

`worker_messages.ts` defines the worker protocol. `worker_connection.ts` tracks requests, deadlines, and connection health. `../worker.ts` connects out to the gateway and serves health checks. The gateway forwards one live stream per watched world and sends a fresh snapshot on viewer reconnect.
