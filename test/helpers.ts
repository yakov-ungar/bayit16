import pg from 'pg';
import { setPool, pool, q, one, tx } from '../src/lib/db.js';
import { migrate } from '../src/lib/migrate.js';
import { setToday } from '../src/lib/clock.js';
import { setTerms } from '../src/services/ledger.js';
import { SYSTEM, Actor } from '../src/lib/audit.js';

process.env.APP_MODE = process.env.APP_MODE || 'test';
const base = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/bayit16_test';

/** Fresh schema for each test file. Refuses to run against a database whose name lacks "test". */
export async function resetDb() {
  if (!/test/.test(base)) throw new Error('TEST_DATABASE_URL must name a test database');
  const p = new pg.Pool({ connectionString: base, max: 10 });
  const tables = await p.query(`SELECT tablename FROM pg_tables WHERE schemaname='public'`);
  if (tables.rowCount) await p.query(`DROP TABLE IF EXISTS ${tables.rows.map((r) => `"${r.tablename}"`).join(',')} CASCADE`);
  await migrate(p, () => {});
  setPool(p);
  setToday(null);
  return p;
}
export async function closeDb() { await pool.end(); }
export const ADMIN: Actor = { type: 'admin', id: 1 };

export async function seedAdmin() {
  await q(pool, `INSERT INTO admins (id, email, name, password_hash) VALUES (1,'admin@example.test','ישראל (בדיקה)','x') ON CONFLICT DO NOTHING`);
  await q(pool, `SELECT setval('admins_id_seq', 1)`);
}
export async function mkApartment(number: string, family: string, o: { fee?: number; dueDay?: number; mode?: 'manual' | 'automatic'; start?: string } = {}) {
  const start = o.start ?? '2026-01-01';
  const a = await one<{ id: number }>(pool, 'INSERT INTO apartments (number, family_name, billing_start) VALUES ($1,$2,$3) RETURNING id', [number, family, start]);
  await setTerms(pool, SYSTEM, a!.id, { effective_month: start, monthly_fee: o.fee ?? 10000, due_day: o.dueDay ?? 10, collection_mode: o.mode ?? 'manual' });
  return a!.id;
}
export async function mkResident(aptId: number, name: string, email: string | null, o: { phone?: string; start?: string; end?: string | null } = {}) {
  const r = await one<{ id: number }>(pool, 'INSERT INTO residents (apartment_id, full_name, email, phone, occupancy_start, occupancy_end) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
    [aptId, name, email, o.phone ?? null, o.start ?? '2020-01-01', o.end ?? null]);
  return r!.id;
}
export { pool, q, one, tx, setToday };
