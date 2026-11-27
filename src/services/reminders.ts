import { pool, q, one, tx, Db } from '../lib/db.js';
import { today as todayFn, jerusalemHour, addDays, diffDays, fmtDate } from '../lib/clock.js';
import { fmtMoneyExact } from '../lib/money.js';
import { renderTemplate, isEmail, waPhone } from '../lib/text.js';
import { Actor, audit, adminId } from '../lib/audit.js';
import { UserError } from '../lib/errors.js';
import { apartmentStatus } from './ledger.js';
import { enqueue, processOutbox } from './mail.js';

export interface ReminderSettings {
  enabled: boolean; graceDays: number; firstAfterDays: number; repeatDays: number; maxReminders: number; sendHour: number;
  subject: string; body: string;
}
export const DEFAULT_REMINDER: ReminderSettings = {
  enabled: false, graceDays: 5, firstAfterDays: 0, repeatDays: 14, maxReminders: 3, sendHour: 10,
  subject: 'תזכורת תשלום – ועד הבית, דירה {דירה}',
  body: 'שלום {שם},\n\nלפי רישומי ועד הבית, לדירה {דירה} קיימת יתרה לתשלום בסך {סכום}.\n{פירוט}\n\nאם התשלום כבר בוצע – תודה רבה, ואפשר להתעלם מהודעה זו.\nלבירורים: {מנהל}.\n\nבברכה,\n{ועד}',
};

export async function getReminderSettings(db: Db = pool): Promise<ReminderSettings> {
  const r = await one(db, `SELECT value FROM settings WHERE key='reminders'`);
  return { ...DEFAULT_REMINDER, ...(r?.value || {}) };
}
export async function saveReminderSettings(actor: Actor, s: ReminderSettings) {
  if (s.graceDays < 0 || s.graceDays > 60 || s.repeatDays < 0 || s.repeatDays > 90 || s.sendHour < 6 || s.sendHour > 21 || s.maxReminders < 1 || s.maxReminders > 12)
    throw new UserError('ערכי הגדרה מחוץ לטווח');
  if (!s.subject.trim() || !s.body.trim()) throw new UserError('יש למלא נושא ותוכן');
  await q(pool, `INSERT INTO settings (key, value) VALUES ('reminders',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [JSON.stringify(s)]);
  await audit(pool, actor, 'reminders.settings', 'settings', 'reminders', s);
}

/** Overdue that a reminder may mention: past due + grace, excluding future plan installments and paid amounts. */
export async function remindableOverdue(db: Db, apartmentId: number, asOf: string, graceDays: number) {
  const s = await apartmentStatus(db, apartmentId, addDays(asOf, -graceDays));
  const now = await apartmentStatus(db, apartmentId, asOf);
  // count only debt that existed `graceDays` ago and is still unpaid now
  return { amount: Math.min(s.overdue, now.overdue), status: now };
}

export async function renderReminder(db: Db, apartmentId: number, residentName: string, overdue: number, asOf: string, tpl?: { subject: string; body: string }) {
  const set = tpl ?? (await getReminderSettings(db));
  const a = await one(db, 'SELECT number, family_name FROM apartments WHERE id=$1', [apartmentId]);
  const b = await one(db, 'SELECT committee_name, admin_name, admin_phone FROM building WHERE id=1');
  const st = await apartmentStatus(db, apartmentId, asOf);
  const lines: string[] = [];
  if (st.plan && st.plan.overdue > 0) lines.push(`• תשלומי הסדר שמועדם עבר: ${fmtMoneyExact(st.plan.overdue)} (תשלומי הסדר עתידיים אינם כלולים)`);
  const nonPlan = st.overdue - (st.plan?.overdue || 0);
  if (nonPlan > 0) lines.push(`• חיובים שמועדם עבר: ${fmtMoneyExact(nonPlan)}`);
  if (st.credit > 0) lines.push(`• זכות קיימת לדירה: ${fmtMoneyExact(st.credit)}`);
  const vars = {
    'שם': residentName, 'דירה': a.number, 'משפחה': a.family_name, 'סכום': fmtMoneyExact(overdue), 'פירוט': lines.join('\n'),
    'תאריך': fmtDate(asOf), 'ועד': b.committee_name, 'מנהל': [b.admin_name, b.admin_phone].filter(Boolean).join(' '),
  };
  return { subject: renderTemplate(set.subject, vars), body: renderTemplate(set.body, vars) };
}

/**
 * Daily: decides which apartments get a reminder today (Asia/Jerusalem) and queues one email per
 * opted-in resident. UNIQUE(apartment, date) + outbox dedupe keys make reruns harmless.
 */
export async function scheduleReminders(now = new Date(), asOf = todayFn(now)) {
  const s = await getReminderSettings();
  if (!s.enabled) return { queued: 0, skipped: 'disabled' };
  if (jerusalemHour(now) < s.sendHour) return { queued: 0, skipped: 'before send hour' };
  const apts = await q(pool, 'SELECT id FROM apartments WHERE archived_at IS NULL ORDER BY id');
  let queued = 0;
  for (const a of apts) {
    const { amount } = await remindableOverdue(pool, a.id, asOf, s.graceDays + s.firstAfterDays);
    if (amount <= 0) continue;
    const prev = await q(pool, `SELECT scheduled_for FROM reminders WHERE apartment_id=$1 ORDER BY scheduled_for DESC`, [a.id]);
    // an "episode" = consecutive reminders since the apartment was last fully current
    const lastClear = await lastCurrentDate(a.id, asOf, prev.map((p) => p.scheduled_for));
    const episode = prev.filter((p) => !lastClear || p.scheduled_for > lastClear);
    if (episode.length) {
      if (s.repeatDays === 0) continue; // one-time mode
      if (episode.length >= s.maxReminders) continue;
      if (diffDays(asOf, episode[0].scheduled_for) < s.repeatDays) continue;
    }
    const residents = await q(pool, `SELECT * FROM residents WHERE apartment_id=$1 AND receive_reminders AND occupancy_start <= $2 AND (occupancy_end IS NULL OR occupancy_end >= $2) ORDER BY id`, [a.id, asOf]);
    const ok = await tx(async (c) => {
      const first = residents[0]?.full_name || '';
      const msg = await renderReminder(c, a.id, first, amount, asOf);
      const r = await one(c, `INSERT INTO reminders (apartment_id, scheduled_for, overdue_amount, subject, body) VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (apartment_id, scheduled_for) DO NOTHING RETURNING id`, [a.id, asOf, amount, msg.subject, msg.body]);
      if (!r) return false;
      for (const res of residents) {
        if (!isEmail(res.email)) continue; // visible on the reminders screen as "אין דוא״ל"
        const m = await renderReminder(c, a.id, res.full_name, amount, asOf);
        await enqueue(c, { kind: 'reminder', to: res.email, subject: m.subject, text: m.body, residentId: res.id, reminderId: r.id, dedupeKey: `reminder:${r.id}:${res.id}` });
      }
      return true;
    });
    if (ok) queued++;
  }
  return { queued };
}

/** Last date the apartment had nothing overdue (used to restart the repeat counter after payment). */
async function lastCurrentDate(apartmentId: number, asOf: string, reminderDates: string[]): Promise<string | null> {
  for (const d of reminderDates) {
    // if between this reminder and now the apartment became current at some point, start a new episode
    const next = addDays(d, 1);
    if (next > asOf) continue;
    const s = await apartmentStatus(pool, apartmentId, next);
    if (s.overdue === 0) return next;
  }
  return null;
}

/** Called by the sender right before dispatch: still overdue? */
export async function stillOverdue(row: any) {
  if (!row.reminder_id) return true;
  const r = await one(pool, 'SELECT apartment_id FROM reminders WHERE id=$1', [row.reminder_id]);
  if (!r) return false;
  const s = await getReminderSettings();
  const { amount } = await remindableOverdue(pool, r.apartment_id, todayFn(), s.graceDays);
  return amount > 0;
}

export async function sendDueEmails() { return processOutbox({ recheck: stillOverdue }); }

/** Builds the wa.me link with the exact text; logs that the chat was opened (not that it was delivered). */
export async function whatsappHandoff(actor: Actor, residentId: number, reminderId: number | null) {
  const res = await one(pool, 'SELECT * FROM residents WHERE id=$1', [residentId]);
  if (!res) throw new UserError('הדייר לא נמצא', 404);
  const phone = waPhone(res.phone);
  if (!phone) throw new UserError(`למספר הטלפון של ${res.full_name} אין פורמט תקין. יש לעדכן טלפון בכרטיס הדייר.`);
  let text: string;
  if (reminderId) {
    const r = await one(pool, 'SELECT * FROM reminders WHERE id=$1 AND apartment_id=$2', [reminderId, res.apartment_id]);
    if (!r) throw new UserError('התזכורת לא נמצאה');
    const m = await one(pool, `SELECT body_text FROM email_outbox WHERE reminder_id=$1 AND resident_id=$2 ORDER BY id LIMIT 1`, [reminderId, residentId]);
    text = m?.body_text ?? r.body; // reuse the saved text of the historical email
  } else {
    const s = await getReminderSettings();
    const { amount } = await remindableOverdue(pool, res.apartment_id, todayFn(), s.graceDays);
    text = (await renderReminder(pool, res.apartment_id, res.full_name, amount, todayFn())).body;
  }
  await q(pool, 'INSERT INTO whatsapp_handoffs (reminder_id, resident_id, phone, message, opened_by) VALUES ($1,$2,$3,$4,$5)', [reminderId, residentId, phone, text, adminId(actor)]);
  await audit(pool, actor, 'whatsapp.open', 'resident', residentId, { reminderId });
  return { url: `https://wa.me/${phone}?text=${encodeURIComponent(text)}`, text, phone };
}
