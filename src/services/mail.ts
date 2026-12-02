import nodemailer from 'nodemailer';
import { pool, q, one, Db } from '../lib/db.js';
import { config } from '../lib/config.js';

export interface MailTransport { send(m: { to: string; subject: string; text: string }): Promise<void> }

/** devbox: messages land in the local test mailbox (/admin/dev-mailbox). Never used in production. */
const devbox: MailTransport = { async send(m) { await q(pool, 'INSERT INTO dev_mailbox (to_email, subject, body_text) VALUES ($1,$2,$3)', [m.to, m.subject, m.text]); } };

let transport: MailTransport | null = null;
export function setTransport(t: MailTransport | null) { transport = t; }
function getTransport(): MailTransport {
  if (transport) return transport;
  if (config.mailMode === 'smtp') {
    if (!config.smtpUrl) throw new Error('SMTP_URL is not configured');
    const t = nodemailer.createTransport(config.smtpUrl);
    transport = { async send(m) { await t.sendMail({ from: config.mailFrom, to: m.to, subject: m.subject, text: m.text }); } };
  } else {
    if (config.mode === 'production') throw new Error('MAIL_MODE=devbox is not allowed in production');
    transport = devbox;
  }
  return transport;
}

export async function sendTestEmail(to: string) {
  await getTransport().send({
    to,
    subject: 'דוא״ל בדיקה מבית 16',
    text: 'זוהי הודעת בדיקה ממערכת ניהול ועד הבית של בית 16.',
  });
}

export async function enqueue(db: Db, m: { kind: 'login' | 'reminder' | 'other'; to: string; subject: string; text: string; residentId?: number | null; reminderId?: number | null; dedupeKey?: string | null }) {
  const r = await one(db, `INSERT INTO email_outbox (kind, to_email, subject, body_text, resident_id, reminder_id, dedupe_key) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`, [m.kind, m.to, m.subject, m.text, m.residentId ?? null, m.reminderId ?? null, m.dedupeKey ?? null]);
  return r?.id ?? null;
}

const BACKOFF_MIN = [1, 5, 15, 60, 240];
export const MAX_ATTEMPTS = 5;

/**
 * Sends due messages. Claims rows with SKIP LOCKED so two workers never send the same message.
 * `recheck` lets reminders be suppressed when the debt was paid after queuing.
 */
export async function processOutbox(opts: { recheck?: (row: any) => Promise<boolean>; limit?: number } = {}) {
  const limit = Math.min(opts.limit ?? config.mailMaxPerMinute, config.mailMaxPerMinute);
  const c = await pool.connect();
  let rows: any[] = [];
  try {
    await c.query('BEGIN');
    rows = (await c.query(`SELECT * FROM email_outbox WHERE status IN ('queued','failed') AND attempts < $2 AND next_attempt_at <= now()
        ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`, [limit, MAX_ATTEMPTS])).rows;
    if (rows.length) await c.query(`UPDATE email_outbox SET status='sending' WHERE id = ANY($1)`, [rows.map((r) => r.id)]);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  let sent = 0, failed = 0, suppressed = 0;
  for (const r of rows) {
    if (opts.recheck && r.kind === 'reminder' && !(await opts.recheck(r))) {
      await q(pool, `UPDATE email_outbox SET status='suppressed', last_error='החוב שולם לפני השליחה' WHERE id=$1`, [r.id]); suppressed++; continue;
    }
    if (r.kind === 'login' && r.created_at < new Date(Date.now() - config.loginLinkMinutes * 60000)) {
      await q(pool, `UPDATE email_outbox SET status='suppressed', last_error='קישור הכניסה פג תוקף לפני השליחה' WHERE id=$1`, [r.id]); suppressed++; continue;
    }
    try {
      await getTransport().send({ to: r.to_email, subject: r.subject, text: r.body_text });
      await q(pool, `UPDATE email_outbox SET status='sent', sent_at=now(), attempts=attempts+1, last_error=NULL WHERE id=$1`, [r.id]); sent++;
    } catch (e: any) {
      const attempts = r.attempts + 1;
      const wait = BACKOFF_MIN[Math.min(attempts - 1, BACKOFF_MIN.length - 1)];
      await q(pool, `UPDATE email_outbox SET status='failed', attempts=$2, last_error=$3, next_attempt_at=now() + ($4 || ' minutes')::interval WHERE id=$1`,
        [r.id, attempts, String(e?.message || e).slice(0, 300), String(wait)]);
      failed++;
    }
  }
  return { sent, failed, suppressed };
}

export async function retryNow(id: number) {
  await q(pool, `UPDATE email_outbox SET status='queued', next_attempt_at=now(), attempts=LEAST(attempts, $2 - 1) WHERE id=$1 AND status IN ('failed')`, [id, MAX_ATTEMPTS]);
}
