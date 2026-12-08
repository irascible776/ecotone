import { Pool } from 'pg';

export function createDatabasePool(connectionString: string, max: number) {
  const pool = new Pool({
    connectionString,
    max,
    connectionTimeoutMillis: 5000,
    query_timeout: 6500,
    async onConnect(connection) {
      await connection.query("SET statement_timeout = '5s'; SET idle_in_transaction_session_timeout = '5s'");
    },
  });
  pool.on('error', error => console.error('PostgreSQL connection:', error.message));
  return pool;
}
