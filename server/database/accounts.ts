import type { Pool } from 'pg';
import { createDatabasePool } from './postgres.js';
import type { SessionOwner, WorldOwner } from '../../shared/protocol.js';
import { readJsonFile, saveJsonFile } from './json_file.js';

export type Account = SessionOwner & { passwordHash: string };
type Session = { username: string; expiresAt: number; tokenHash: string };
export interface Accounts {
  open(): Promise<void>;
  listWorlds(): Promise<WorldOwner[]>;
  findWorldOwner(worldId: string): Promise<WorldOwner | undefined>;
  findAccount(username: string): Promise<Account | undefined>;
  register(account: Account): Promise<Account | undefined>;
  assignWorld(username: string, worldId: string, worldName?: string): Promise<WorldOwner | undefined>;
  replaceSession(session: Session, oldToken?: string): Promise<void>;
  ownerForSession(tokenHash: string): Promise<SessionOwner | undefined>;
  removeSession(tokenHash: string): Promise<void>;
  close(): Promise<void>;
}

const publicOwner = ({ username, worldId, worldName }: SessionOwner): SessionOwner =>
  worldName ? { username, worldId, worldName } : { username, worldId };
const worldOwner = ({ username, worldId, worldName }: { username: string; worldId: string; worldName?: string | null }): WorldOwner =>
  worldName ? { username, worldId, worldName } : { username, worldId };
type SavedAccounts = { accounts: Account[]; sessions: Session[] };

export class FileAccounts implements Accounts {
  private state: SavedAccounts = { accounts: [], sessions: [] };
  private writes = Promise.resolve();
  constructor(private readonly path: string, private readonly adoptExistingWorld = false) {}
  async open() { this.state = await readJsonFile(this.path, () => ({ accounts: [], sessions: [] })); }
  async listWorlds() {
    return this.state.accounts
      .filter((account): account is Account & { worldId: string } => typeof account.worldId === 'string')
      .map(worldOwner);
  }
  async findWorldOwner(worldId: string) {
    const account = this.state.accounts.find(entry => entry.worldId === worldId);
    return account?.worldId ? worldOwner({ username: account.username, worldId: account.worldId, worldName: account.worldName }) : undefined;
  }
  async findAccount(username: string) { return this.state.accounts.find(account => account.username === username); }
  private change<T>(update: (state: SavedAccounts) => T): Promise<T> {
    const operation = this.writes.then(async () => {
      const next = structuredClone(this.state);
      const result = update(next);
      await saveJsonFile(this.path, next);
      this.state = next;
      return result;
    });
    this.writes = operation.then(() => {}, () => {});
    return operation;
  }
  register(account: Account) {
    return this.change(state => {
      if (state.accounts.some(existing => existing.username === account.username)) return undefined;
      const worldId = account.worldId === null ? null :
        (this.adoptExistingWorld && !state.accounts.some(existing => existing.worldId === 'alder-basin') ? 'alder-basin' : account.worldId);
      const registered = { ...account, worldId };
      state.accounts.push(registered);
      return registered;
    });
  }
  assignWorld(username: string, worldId: string, worldName?: string) {
    return this.change(state => {
      const existing = state.accounts.find(account => account.username === username);
      if (!existing || existing.worldId !== null) return undefined;
      const assignedId = this.adoptExistingWorld && !state.accounts.some(account => account.worldId === 'alder-basin')
        ? 'alder-basin' : worldId;
      existing.worldId = assignedId;
      if (worldName) existing.worldName = worldName;
      else delete existing.worldName;
      return worldOwner({ username: existing.username, worldId: assignedId, worldName: existing.worldName });
    });
  }
  replaceSession(session: Session, oldToken?: string) {
    return this.change(state => {
      state.sessions = state.sessions.filter(entry => entry.expiresAt > Date.now() && entry.tokenHash !== oldToken);
      state.sessions.push(session);
    });
  }
  async ownerForSession(tokenHash: string) {
    const entry = this.state.sessions.find(session => session.tokenHash === tokenHash && session.expiresAt > Date.now());
    const owner = entry && await this.findAccount(entry.username);
    return owner ? publicOwner(owner) : undefined;
  }
  removeSession(tokenHash: string) {
    return this.change(state => { state.sessions = state.sessions.filter(entry => entry.tokenHash !== tokenHash); });
  }
  async close() { await this.writes; }
}

export class PostgreSqlAccounts implements Accounts {
  private readonly pool: Pool;
  constructor(connectionString: string) { this.pool = createDatabasePool(connectionString, 3); }
  async open() {
    await this.pool.query(`
      SELECT pg_advisory_xact_lock(60978202);
      CREATE TABLE IF NOT EXISTS ecotone_accounts (
        username text PRIMARY KEY, world_id text UNIQUE, world_name text, password_hash text NOT NULL
      );
      ALTER TABLE ecotone_accounts ALTER COLUMN world_id DROP NOT NULL;
      ALTER TABLE ecotone_accounts ADD COLUMN IF NOT EXISTS world_name text;
      CREATE TABLE IF NOT EXISTS ecotone_sessions (
        token_hash text PRIMARY KEY, username text NOT NULL REFERENCES ecotone_accounts(username), expires_at bigint NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ecotone_sessions_expiration ON ecotone_sessions(expires_at);
      ALTER TABLE ecotone_accounts ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ecotone_sessions ENABLE ROW LEVEL SECURITY;
    `);
  }
  async listWorlds(): Promise<WorldOwner[]> {
    const { rows } = await this.pool.query<{ username: string; worldId: string; worldName: string | null }>(
      'SELECT username, world_id AS "worldId", world_name AS "worldName" FROM ecotone_accounts WHERE world_id IS NOT NULL ORDER BY username'
    );
    return rows.map(worldOwner);
  }
  async findWorldOwner(worldId: string): Promise<WorldOwner | undefined> {
    const row = (await this.pool.query<{ username: string; worldId: string; worldName: string | null }>(
      'SELECT username, world_id AS "worldId", world_name AS "worldName" FROM ecotone_accounts WHERE world_id=$1',
      [worldId]
    )).rows[0];
    return row ? worldOwner(row) : undefined;
  }
  async findAccount(username: string): Promise<Account | undefined> {
    const row = (await this.pool.query<{ username: string; worldId: string | null; worldName: string | null; passwordHash: string }>(
      'SELECT username, world_id AS "worldId", world_name AS "worldName", password_hash AS "passwordHash" FROM ecotone_accounts WHERE username=$1',
      [username]
    )).rows[0];
    if (!row) return undefined;
    return row.worldName ? { username: row.username, worldId: row.worldId, worldName: row.worldName, passwordHash: row.passwordHash } :
      { username: row.username, worldId: row.worldId, passwordHash: row.passwordHash };
  }
  async register(account: Account): Promise<Account | undefined> {
    const inserted = await this.pool.query(`INSERT INTO ecotone_accounts(username, world_id, world_name, password_hash)
      VALUES($1,$2,$3,$4) ON CONFLICT (username) DO NOTHING RETURNING username`,
      [account.username, account.worldId, account.worldName ?? null, account.passwordHash]);
    return inserted.rowCount ? account : undefined;
  }
  async assignWorld(username: string, worldId: string, worldName?: string): Promise<WorldOwner | undefined> {
    const row = (await this.pool.query<{ username: string; worldId: string; worldName: string | null }>(
      `UPDATE ecotone_accounts SET world_id=$2, world_name=$3
       WHERE username=$1 AND world_id IS NULL
       RETURNING username, world_id AS "worldId", world_name AS "worldName"`,
      [username, worldId, worldName ?? null]
    )).rows[0];
    return row ? worldOwner(row) : undefined;
  }
  async replaceSession(session: Session, oldToken?: string) {
    await this.pool.query(`WITH removed AS (DELETE FROM ecotone_sessions WHERE expires_at <= $1 OR token_hash=$2)
      INSERT INTO ecotone_sessions(token_hash, username, expires_at) VALUES($3,$4,$5)`,
      [Date.now(), oldToken ?? '', session.tokenHash, session.username, session.expiresAt]);
  }
  async ownerForSession(tokenHash: string): Promise<SessionOwner | undefined> {
    const row = (await this.pool.query<{ username: string; worldId: string | null; worldName: string | null }>(
      `SELECT a.username, a.world_id AS "worldId", a.world_name AS "worldName" FROM ecotone_accounts a
       JOIN ecotone_sessions s USING(username) WHERE s.token_hash=$1 AND s.expires_at>$2`,
      [tokenHash, Date.now()]
    )).rows[0];
    return row ? publicOwner({ username: row.username, worldId: row.worldId, worldName: row.worldName ?? undefined }) : undefined;
  }
  async removeSession(tokenHash: string) { await this.pool.query('DELETE FROM ecotone_sessions WHERE token_hash=$1', [tokenHash]); }
  async close() { await this.pool.end(); }
}
