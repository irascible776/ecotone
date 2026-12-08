# tests

Headless tests for autonomous work, restart recovery, compost credit, and retrying commands. Start at `world.test.ts`.

`households.test.ts` checks private supplies, voluntary visits, shared homes, moving out, shelter access, emergency food, and wild resource disputes. Run `npm run test:integration` for the Phase 2 API, session, live viewer, and restart check on a disposable loopback server.

`bot_daily_life.test.ts` covers meal timing and save migration, companionship, experience, wider emergency searches, and voluntary food requests.

`market_and_invention.test.ts` checks repeated settlement, order refunds, bait, and evaluating a new crossing before using wood.

`household_resilience.test.ts` checks specialization, supply shocks, workshop recovery, and paired invention-enabled/control simulations.

Run `ECOTONE_CLUSTER_TEST_DATABASE_URL='<disposable PostgreSQL URL>' npm run test:cluster` for the gateway and worker integration suite. It starts separate Node processes, checks authorization, worker rebalancing, worker crash lease recovery, and a multi-gateway mesh failover test (two gateways sharing two workers with PostgreSQL placement leader election and standby stream continuity after leader kill). Use a fresh test database.

`atlas_cache.test.ts` checks shared refreshes, expiry, registration invalidation, and retrying a failed refresh.

`three_accounts.test.ts` exercises deferred account registration, custom ecosystem creation (2–5 bots), input validation, skill assignment controls, read-only spectating, cross-account isolation, and restart persistence across three accounts.

`engineering_fixes.test.ts` verifies IPv6 `/64` + LRU rate-limiter eviction, trusted proxy WebSocket IP extraction + `ping` keepalive, `parseGatewayTargets`, structural `tileEqual` diffing, view memoization, bounded RAM history with DB fallback pagination, dirty-gated lease renewals, paginated/filtered `/api/atlas`, `/favicon.ico`, and `/metrics`.
