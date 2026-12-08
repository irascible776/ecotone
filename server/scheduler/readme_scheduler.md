# scheduler

Wakes the simulation for due work and keeps each write ordered. Start at `world_scheduler.ts`.

`worker_scheduler.ts` owns the single wake timer. Each `WorldRuntime` keeps its own simulation queue and checkpoint boundary.
