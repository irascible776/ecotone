import type { Pool } from 'pg';
import { createDatabasePool } from './postgres.js';
import type { WorldOwner } from '../../shared/protocol.js';
import { readJsonFile, saveJsonFile } from './json_file.js';

export type Account = WorldOwner & { passwordHash: string };
type Session = { username: string; expiresAt: number; tokenHash: string };
export interface Accounts {
  open(): Promise<void>;
  listWorlds(): Promise<WorldOwner[]>;
  findAccount(username: string): Promise<Account | undefined>;
  register(account: Account): Promise<Account | undefined>;
  replaceSession(session: Session, oldToken?: string): Promise<void>;
  ownerForSession(tokenHash: string): Promise<WorldOwner | undefined>;
  removeSession(tokenHash: string): Promise<void>;
  close(): Promise<void>;
}

const publicOwner = ({ username, worldId }: WorldOwner): WorldOwner => ({ username, worldId });
type SavedAccounts = { accounts: Account[]; sessions: Session[] };

export class FileAccounts implements Accounts {
  private state: SavedAccounts = { accounts: [], sessions: [] };
  private writes = Promise.resolve();
  constructor(private readonly path: string, private readonly adoptExistingWorld = false) {}
  async open() { this.state = await readJsonFile(this.path, () => ({ accounts: [], sessions: [] })); }
  async listWorlds() { return this.state.accounts.map(publicOwner); }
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
      const worldId = this.adoptExistingWorld && state.accounts.length === 0 ? 'alder-basin' : account.worldId;
      const registered = { ...account, worldId };
      state.accounts.push(registered);
      return registered;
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
        username text PRIMARY KEY, world_id text NOT NULL UNIQUE, password_hash text NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ecotone_sessions (
        token_hash text PRIMARY KEY, username text NOT NULL REFERENCES ecotone_accounts(username), expires_at bigint NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ecotone_sessions_expiration ON ecotone_sessions(expires_at);
      ALTER TABLE ecotone_accounts ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ecotone_sessions ENABLE ROW LEVEL SECURITY;
    `);
  }
  async listWorlds(): Promise<WorldOwner[]> {
    return (await this.pool.query('SELECT username, world_id AS "worldId" FROM ecotone_accounts ORDER BY username')).rows;
  }
  async findAccount(username: string): Promise<Account | undefined> {
    return (await this.pool.query('SELECT username, world_id AS "worldId", password_hash AS "passwordHash" FROM ecotone_accounts WHERE username=$1', [username])).rows[0];
  }
  async register(account: Account): Promise<Account | undefined> {
    const inserted = await this.pool.query(`INSERT INTO ecotone_accounts(username, world_id, password_hash)
      VALUES($1,$2,$3) ON CONFLICT (username) DO NOTHING RETURNING username`, [account.username, account.worldId, account.passwordHash]);
    return inserted.rowCount ? account : undefined;
  }
  async replaceSession(session: Session, oldToken?: string) {
    await this.pool.query(`WITH removed AS (DELETE FROM ecotone_sessions WHERE expires_at <= $1 OR token_hash=$2)
      INSERT INTO ecotone_sessions(token_hash, username, expires_at) VALUES($3,$4,$5)`,
      [Date.now(), oldToken ?? '', session.tokenHash, session.username, session.expiresAt]);
  }
  async ownerForSession(tokenHash: string): Promise<WorldOwner | undefined> {
    return (await this.pool.query(`SELECT a.username, a.world_id AS "worldId" FROM ecotone_accounts a
      JOIN ecotone_sessions s USING(username) WHERE s.token_hash=$1 AND s.expires_at>$2`, [tokenHash, Date.now()])).rows[0];
  }
  async removeSession(tokenHash: string) { await this.pool.query('DELETE FROM ecotone_sessions WHERE token_hash=$1', [tokenHash]); }
  async close() { await this.pool.end(); }
}
