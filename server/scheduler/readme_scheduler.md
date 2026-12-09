# scheduler

Wakes the simulation for due work and keeps each write ordered. Start at `world_scheduler.ts`.

`worker_scheduler.ts` owns the single wake timer. Each `WorldRuntime` keeps its own simulation queue and offloads cloned checkpoint saves onto an asynchronous `persistQueue` so PostgreSQL latency does not stall simulation events.
