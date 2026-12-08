# database

Local file checkpoints and PostgreSQL persistence. Start at `world_store.ts` for world loading, saves, leases, and atlas summaries.

`accounts.ts` keeps one world ID per account and checks sessions. A world checkpoint commits the snapshot, atlas summary, and new bot history together. Skill edits include their request receipts in the snapshot. Worker ownership is renewed on each successful checkpoint, and a worker must hold the same ownership version to save.
