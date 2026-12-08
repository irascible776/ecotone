import { access } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { readJsonFile, saveJsonFile } from "./json_file.js";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { createDatabasePool } from "./postgres.js";
import { gameDay } from "../../game/settings.js";
import { createWorld, type World } from "../../game/world.js";
import type { HistoryEntry } from "../../shared/protocol.js";

export const historyMemoryLimit = 250;

export interface WorldStore {
  load(): Promise<World>;
  save(world: World): Promise<void>;
  renewLease?(): Promise<void>;
  history?(botId: string, before: number, limit?: number): Promise<HistoryEntry[]>;
  close(): Promise<void>;
}

export class FileWorldStore implements WorldStore {
  constructor(private readonly file: string, private readonly worldId = 'alder-basin') {}
  async load(): Promise<World> {
    const world = await readJsonFile(this.file, () => createWorld(this.worldId));
    if (world.formatVersion !== 1 || world.id !== this.worldId) throw new Error('Unexpected world save.');
    return world;
  }
  async save(world: World): Promise<void> { await saveJsonFile(this.file, world); }
  async close(): Promise<void> {}

}

export class WorldOwnershipUnavailable extends Error {}

export class PostgreSqlWorldStore implements WorldStore {
  private version?: string;
  private savedHistoryId = 0;
  constructor(private readonly pool: Pool, private readonly worldId: string, private readonly workerId: string = randomUUID()) {}

  async load(): Promise<World> {
    const existing = await this.pool.query('SELECT 1 FROM ecotone_worlds WHERE id=$1', [this.worldId]);
    if (!existing.rowCount) {
      await this.pool.query('INSERT INTO ecotone_worlds(id,snapshot) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [this.worldId, JSON.stringify(createWorld(this.worldId))]);
    }
    const result=await this.pool.query(`
      UPDATE ecotone_worlds SET owner_id=$2, owner_version=owner_version+1,
        owner_until=clock_timestamp()+interval '45 seconds'
      WHERE id=$1 AND (owner_id IS NULL OR owner_until<=clock_timestamp())
      RETURNING snapshot, owner_version
    `,[this.worldId,this.workerId]);
    const row=result.rows[0];
    if (!row) throw new WorldOwnershipUnavailable("Another process owns the world.");
    this.version=row.owner_version;
    const world=row.snapshot as World;
    if (world.formatVersion!==1) throw new Error("This world save uses an unsupported format.");
    const history=await this.pool.query(
      `SELECT entry FROM (
         SELECT entry, event_id FROM ecotone_bot_history
         WHERE world_id=$1 ORDER BY event_id DESC LIMIT $2
       ) recent ORDER BY event_id`,
      [world.id, historyMemoryLimit]
    );
    world.history=history.rows.map(row=>row.entry);
    this.savedHistoryId = world.history.at(-1)?.id ?? 0;
    return world;
  }

  async renewLease(): Promise<void> {
    const result = await this.pool.query(`
      UPDATE ecotone_worlds SET owner_until=clock_timestamp()+interval '45 seconds'
      WHERE id=$1 AND owner_id=$2 AND owner_version=$3 AND owner_until>clock_timestamp()
      RETURNING id
    `, [this.worldId, this.workerId, this.version]);
    if (!result.rowCount) throw new WorldOwnershipUnavailable("World ownership expired or changed.");
  }

  async history(botId: string, before = Infinity, limit = 40): Promise<HistoryEntry[]> {
    const upper = Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER;
    const { rows } = await this.pool.query<{ entry: HistoryEntry }>(
      `SELECT entry FROM ecotone_bot_history
       WHERE world_id=$1 AND bot_id=$2 AND event_id < $3
       ORDER BY event_id DESC LIMIT $4`,
      [this.worldId, botId, upper, limit]
    );
    return rows.map(row => row.entry);
  }

  async save(world: World): Promise<void> {
    const client=await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result=await client.query(`
        UPDATE ecotone_worlds SET snapshot=$4, owner_until=clock_timestamp()+interval '45 seconds',
          population=$5, day=$6
        WHERE id=$1 AND owner_id=$2 AND owner_version=$3 AND owner_until>clock_timestamp()
        RETURNING id
      `,[world.id, this.workerId, this.version, JSON.stringify({ ...world, history: [] }),
        world.bots.length, 1 + Math.floor(world.time / gameDay)]);
      if (!result.rowCount) throw new WorldOwnershipUnavailable("World ownership expired or changed.");
      let firstNewEntry = world.history.length;
      while (firstNewEntry > 0 && world.history[firstNewEntry - 1].id > this.savedHistoryId) firstNewEntry--;
      const newHistory = world.history.slice(firstNewEntry);
      if (newHistory.length) await client.query(`
        INSERT INTO ecotone_bot_history(world_id,event_id,entry)
        SELECT $1,(entry->>'id')::bigint,entry FROM jsonb_array_elements($2::jsonb) AS history(entry)
        ON CONFLICT DO NOTHING
      `,[world.id,JSON.stringify(newHistory)]);
      await client.query("COMMIT");
      this.savedHistoryId = newHistory.at(-1)?.id ?? this.savedHistoryId;
      if (world.history.length > historyMemoryLimit) {
        world.history.splice(0, world.history.length - historyMemoryLimit);
      }
    } catch (error) {
      await client.query("ROLLBACK").catch(()=>{});
      throw error;
    } finally { client.release(); }
  }

  async close(): Promise<void> {
    if (!this.version) return;
    await this.pool.query("UPDATE ecotone_worlds SET owner_id=NULL, owner_until=NULL WHERE id=$1 AND owner_id=$2 AND owner_version=$3",
      [this.worldId, this.workerId, this.version]);
    this.version = undefined;
  }

}

async function prepareWorldTables(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(60978201)');
    await client.query(`
      CREATE TABLE IF NOT EXISTS ecotone_worlds (
        id text PRIMARY KEY, snapshot jsonb NOT NULL, owner_id text,
        owner_version bigint NOT NULL DEFAULT 0, owner_until timestamptz
      );
      ALTER TABLE ecotone_worlds ADD COLUMN IF NOT EXISTS population integer;
      ALTER TABLE ecotone_worlds ADD COLUMN IF NOT EXISTS day integer;
      CREATE TABLE IF NOT EXISTS ecotone_bot_history (
        world_id text REFERENCES ecotone_worlds(id), event_id bigint,
        entry jsonb NOT NULL, PRIMARY KEY(world_id,event_id)
      );
      ALTER TABLE ecotone_bot_history ADD COLUMN IF NOT EXISTS bot_id text GENERATED ALWAYS AS (entry->>'botId') STORED;
      CREATE INDEX IF NOT EXISTS ecotone_bot_history_bot ON ecotone_bot_history(world_id, bot_id, event_id DESC);
      CREATE TABLE IF NOT EXISTS ecotone_gateway_leader (
        role text PRIMARY KEY, leader_id text NOT NULL, lease_until timestamptz NOT NULL
      );
      ALTER TABLE ecotone_worlds ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ecotone_bot_history ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ecotone_gateway_leader ENABLE ROW LEVEL SECURITY;
    `);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

export function createWorldStores(connectionString?: string, workerId?: string) {
  const pool = connectionString ? createDatabasePool(connectionString, 4) : undefined;
  const legacyPath = resolve(process.env.WORLD_FILE ?? '.local/world.json');
  return {
    async open() { if (pool) await prepareWorldTables(pool); },
    async checkConnection() { if (pool) await pool.query('SELECT 1'); },
    async activeLeases(): Promise<Map<string, string>> {
      if (!pool) throw new Error('Worker routing requires PostgreSQL.');
      const { rows } = await pool.query<{ id: string; owner_id: string }>(`
        SELECT id, owner_id FROM ecotone_worlds WHERE owner_until > clock_timestamp()
      `);
      return new Map(rows.map(row => [row.id, row.owner_id]));
    },
    async claimPlacementLeadership(leaderId: string, leaseMs = 5000): Promise<boolean> {
      if (!pool) throw new Error('Worker routing requires PostgreSQL.');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const lock = await client.query<{ pg_try_advisory_xact_lock: boolean }>('SELECT pg_try_advisory_xact_lock(60978202)');
        if (!lock.rows[0]?.pg_try_advisory_xact_lock) {
          await client.query('ROLLBACK');
          return false;
        }
        const claimed = await client.query(`
          INSERT INTO ecotone_gateway_leader (role, leader_id, lease_until)
          VALUES ('placement', $1, clock_timestamp() + ($2 * interval '1 millisecond'))
          ON CONFLICT (role) DO UPDATE
            SET leader_id = EXCLUDED.leader_id, lease_until = EXCLUDED.lease_until
            WHERE ecotone_gateway_leader.leader_id = $1
               OR ecotone_gateway_leader.lease_until <= clock_timestamp()
          RETURNING leader_id
        `, [leaderId, leaseMs]);
        await client.query('COMMIT');
        return Boolean(claimed.rowCount);
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally { client.release(); }
    },
    async releasePlacementLeadership(leaderId: string): Promise<void> {
      if (!pool) return;
      await pool.query("DELETE FROM ecotone_gateway_leader WHERE role='placement' AND leader_id=$1", [leaderId]);
    },
    async summaries(limit?: number, offset = 0, search?: string) {
      if (!pool) throw new Error('Stored summaries require PostgreSQL.');
      const query = search ?
        `SELECT w.id, coalesce(w.population, jsonb_array_length(w.snapshot->'bots')) AS population,
           coalesce(w.day, 1 + floor((w.snapshot->>'time')::bigint / $1::numeric)::int) AS day
         FROM ecotone_worlds w
         LEFT JOIN ecotone_accounts a ON a.world_id = w.id
         WHERE w.id ILIKE $2 OR coalesce(a.world_name, a.username, 'Alder Basin') ILIKE $2
         ORDER BY w.id = 'alder-basin' DESC, w.id
         LIMIT $3 OFFSET $4` :
        `SELECT id, coalesce(population, jsonb_array_length(snapshot->'bots')) AS population,
           coalesce(day, 1 + floor((snapshot->>'time')::bigint / $1::numeric)::int) AS day
         FROM ecotone_worlds` + (limit === undefined ? '' : ' ORDER BY id = \'alder-basin\' DESC, id LIMIT $2 OFFSET $3');
      const params = search ? [gameDay, `%${search}%`, limit ?? 100, offset] :
        limit === undefined ? [gameDay] : [gameDay, limit, offset];
      const { rows } = await pool.query<{ id: string; population: number; day: number }>(query, params);
      return new Map(rows.map(({ id, ...summary }) => [id, summary]));
    },
    async summariesFor(ids: string[]) {
      if (!pool) throw new Error('Stored summaries require PostgreSQL.');
      if (!ids.length) return new Map<string, { population: number; day: number }>();
      const { rows } = await pool.query<{ id: string; population: number; day: number }>(
        `SELECT id, coalesce(population, jsonb_array_length(snapshot->'bots')) AS population,
           coalesce(day, 1 + floor((snapshot->>'time')::bigint / $1::numeric)::int) AS day
         FROM ecotone_worlds WHERE id = ANY($2)`,
        [gameDay, ids]
      );
      return new Map(rows.map(({ id, ...summary }) => [id, summary]));
    },
    forWorld(id: string): WorldStore {
      if (pool) return new PostgreSqlWorldStore(pool, id, workerId);
      const path = id === 'alder-basin' ? legacyPath : join(dirname(legacyPath), 'worlds', id + '.json');
      return new FileWorldStore(path, id);
    },
    async seedWorld(world: World): Promise<void> {
      if (pool) {
        await pool.query(
          `INSERT INTO ecotone_worlds(id, snapshot, population, day) VALUES($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`,
          [world.id, JSON.stringify({ ...world, history: [] }), world.bots.length, 1 + Math.floor(world.time / gameDay)]
        );
        return;
      }
      const path = world.id === 'alder-basin' ? legacyPath : join(dirname(legacyPath), 'worlds', world.id + '.json');
      try { await access(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') await saveJsonFile(path, world);
        else throw error;
      }
    },
    async close() { if (pool) await pool.end(); },
  };
}
