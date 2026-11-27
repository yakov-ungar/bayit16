/**
 * Background worker: monthly dues, automatic collections, reminders and the email sender.
 * Every job is idempotent (unique keys + row locks), catches up after downtime, and a
 * Postgres advisory lock keeps two workers from running the same cycle concurrently.
 */
import { pool, q } from './lib/db.js';
import { migrate } from './lib/migrate.js';
import { runBilling } from './services/billing.js';
import { scheduleReminders, sendDueEmails } from './services/reminders.js';
import { processOutbox } from './services/mail.js';

export async function runCycle(now = new Date()) {
  const c = await pool.connect();
  try {
    const got = (await c.query('SELECT pg_try_advisory_lock(160017) AS ok')).rows[0].ok;
    if (!got) return { skipped: 'another worker is running' };
    const out: Record<string, unknown> = {};
    for (const [name, fn] of [['billing', () => runBilling()], ['reminders', () => scheduleReminders(now)], ['email', () => sendDueEmails()]] as const) {
      try { out[name] = await fn(); }
      catch (e: any) { out[name] = { error: e.message }; console.error(`[worker] ${name} failed:`, e.message); }
      await q(pool, `INSERT INTO job_runs (job, last_run_at, last_result) VALUES ($1, now(), $2) ON CONFLICT (job) DO UPDATE SET last_run_at=now(), last_result=EXCLUDED.last_result`, [name, JSON.stringify(out[name])]);
    }
    return out;
  } finally {
    await c.query('SELECT pg_advisory_unlock(160017)').catch(() => {});
    c.release();
  }
}

const isMain = import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('worker.ts') || process.argv[1]?.endsWith('worker.js');
if (isMain) {
  await migrate(pool, (m) => console.log(m));
  const once = process.argv.includes('--once');
  const tick = async () => { const r = await runCycle(); console.log(new Date().toISOString(), JSON.stringify(r)); };
  await tick();
  if (!once) {
    setInterval(tick, 5 * 60 * 1000);                                  // billing/reminders every 5 minutes (cheap, idempotent)
    setInterval(() => processOutbox().catch((e) => console.error(e.message)), 30 * 1000); // login links go out quickly
  } else await pool.end();
}
