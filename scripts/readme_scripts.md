# scripts

Developer tools and benchmarks. Start at `load_benchmark.ts` for the reproducible 200-bot throughput, tile-delta, memory, singleflight cache, and gateway HTTP/WebSocket benchmark (`npm run bench`). Use `prod_bench.ts` (`npm run bench:prod`) to probe deployed Render `/metrics`, run rate-limit-safe WS spectator load tests, benchmark live PostgreSQL stores, monitor lease failover, and reset synthetic bench rows. Uses `game/` and `server/` modules.

