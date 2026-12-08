# database

Local file checkpoints and optional PostgreSQL persistence. Start at `world_store.ts` for loading, saving, and ownership.

`accounts.ts` keeps one world ID per account and checks sessions. `world_store.ts` saves each world independently.
