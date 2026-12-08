import { dirname, join, resolve } from "node:path";
import { readJsonFile, saveJsonFile } from "./json_file.js";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { createWorld, type World } from "../../game/world.js";

export interface WorldStore {
  load(): Promise<World>;
  save(world: World): Promise<void>;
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
  private readonly workerId=randomUUID();
  private version?: string;
  constructor(private readonly pool: Pool, private readonly worldId: string) {}

  async load(): Promise<World> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS ecotone_worlds (
        id text PRIMARY KEY, snapshot jsonb NOT NULL, owner_id text,
        owner_version bigint NOT NULL DEFAULT 0, owner_until timestamptz
      );
      CREATE TABLE IF NOT EXISTS ecotone_bot_history (
        world_id text REFERENCES ecotone_worlds(id), event_id bigint,
        entry jsonb NOT NULL, PRIMARY KEY(world_id,event_id)
      );
    `);
    const initial=createWorld(this.worldId);
    await this.pool.query("INSERT INTO ecotone_worlds(id,snapshot) VALUES($1,$2) ON CONFLICT DO NOTHING",[initial.id,JSON.stringify(initial)]);
    const result=await this.pool.query(`
      UPDATE ecotone_worlds SET owner_id=$2, owner_version=owner_version+1,
        owner_until=clock_timestamp()+interval '45 seconds'
      WHERE id=$1 AND (owner_id IS NULL OR owner_until<=clock_timestamp())
      RETURNING snapshot, owner_version
    `,[initial.id,this.workerId]);
    const row=result.rows[0];
    if (!row) throw new WorldOwnershipUnavailable("Another process owns the world.");
    this.version=row.owner_version;
    const world=row.snapshot as World;
    if (world.formatVersion!==1) throw new Error("This world save uses an unsupported format.");
    const history=await this.pool.query("SELECT entry FROM ecotone_bot_history WHERE world_id=$1 ORDER BY event_id",[world.id]);
    world.history=history.rows.map(row=>row.entry);
    return world;
  }

  async save(world: World): Promise<void> {
    const client=await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result=await client.query(`
        UPDATE ecotone_worlds SET snapshot=$4, owner_until=clock_timestamp()+interval '45 seconds'
        WHERE id=$1 AND owner_id=$2 AND owner_version=$3 AND owner_until>clock_timestamp()
        RETURNING id
      `,[world.id,this.workerId,this.version,JSON.stringify({...world,history:[]})]);
      if (!result.rowCount) throw new WorldOwnershipUnavailable("World ownership expired or changed.");
      await client.query(`
        INSERT INTO ecotone_bot_history(world_id,event_id,entry)
        SELECT $1,(entry->>'id')::bigint,entry FROM jsonb_array_elements($2::jsonb) AS history(entry)
        ON CONFLICT DO NOTHING
      `,[world.id,JSON.stringify(world.history)]);
      await client.query("COMMIT");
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

export function createWorldStores(connectionString?: string) {
  const pool = connectionString ? new Pool({ connectionString, max: 4 }) : undefined;
  const legacyPath = resolve(process.env.WORLD_FILE ?? '.local/world.json');
  return {
    forWorld(id: string): WorldStore {
      if (pool) return new PostgreSqlWorldStore(pool, id);
      const path = id === 'alder-basin' ? legacyPath : join(dirname(legacyPath), 'worlds', id + '.json');
      return new FileWorldStore(path, id);
    },
    async close() { if (pool) await pool.end(); },
  };
}
