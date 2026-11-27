import pg from 'pg';
import { config } from './config.js';

// DATE -> 'YYYY-MM-DD' string, BIGINT -> number (agorot fit safely in a JS number).
pg.types.setTypeParser(1082, (v) => v);
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

export type Db = pg.Pool | pg.PoolClient;
export let pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

export function setPool(p: pg.Pool) { pool = p; }

export async function q<T = any>(db: Db, text: string, params: unknown[] = []): Promise<T[]> {
  const r = await db.query(text, params as any[]);
  return r.rows as T[];
}
export async function one<T = any>(db: Db, text: string, params: unknown[] = []): Promise<T | undefined> {
  const rows = await q<T>(db, text, params);
  return rows[0];
}

/** Run fn inside a transaction. All ledger writes go through here. */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally {
    c.release();
  }
}
