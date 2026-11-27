import { pool, q, one, tx } from '../lib/db.js';
import { Actor, audit } from '../lib/audit.js';
import { UserError } from '../lib/errors.js';
import { monthStart, today, isIsoDate } from '../lib/clock.js';
import { isEmail, waPhone } from '../lib/text.js';
import { setTerms } from './ledger.js';
import { revokeResidentSessions } from './auth.js';

export async function createApartment(actor: Actor, a: { number: string; floor?: string; familyName: string; billingStart: string; fee?: number; dueDay?: number; mode?: 'manual' | 'automatic'; notes?: string }) {
  if (!a.number.trim() || !a.familyName.trim()) throw new UserError('יש למלא מספר דירה ושם משפחה');
  if (!isIsoDate(a.billingStart)) throw new UserError('חודש תחילת חיוב לא תקין');
  const b = await one(pool, 'SELECT default_fee, default_due_day, default_mode FROM building WHERE id=1');
  return tx(async (c) => {
    const ex = await one(c, 'SELECT id FROM apartments WHERE number=$1 AND archived_at IS NULL', [a.number.trim()]);
    if (ex) throw new UserError('כבר קיימת דירה פעילה עם מספר זה');
    const r = await one<{ id: number }>(c, 'INSERT INTO apartments (number, floor, family_name, billing_start, notes) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [a.number.trim(), a.floor || null, a.familyName.trim(), monthStart(a.billingStart), a.notes || null]);
    await setTerms(c, actor, r!.id, { effective_month: a.billingStart, monthly_fee: a.fee ?? b.default_fee, due_day: a.dueDay ?? b.default_due_day, collection_mode: a.mode ?? b.default_mode });
    await audit(c, actor, 'apartment.create', 'apartment', r!.id, a);
    return r!.id;
  });
}
export async function updateApartment(actor: Actor, id: number, a: { number: string; floor?: string; familyName: string; notes?: string }) {
  if (!a.number.trim() || !a.familyName.trim()) throw new UserError('יש למלא מספר דירה ושם משפחה');
  const ex = await one(pool, 'SELECT id FROM apartments WHERE number=$1 AND archived_at IS NULL AND id<>$2', [a.number.trim(), id]);
  if (ex) throw new UserError('כבר קיימת דירה פעילה עם מספר זה');
  await q(pool, 'UPDATE apartments SET number=$2, floor=$3, family_name=$4, notes=$5 WHERE id=$1', [id, a.number.trim(), a.floor || null, a.familyName.trim(), a.notes || null]);
  await audit(pool, actor, 'apartment.update', 'apartment', id, a);
}
/** Archive (never delete): history stays, billing and resident access stop. */
export async function archiveApartment(actor: Actor, id: number, reason: string) {
  if (!reason?.trim()) throw new UserError('יש לציין סיבה');
  await q(pool, 'UPDATE apartments SET archived_at=now() WHERE id=$1 AND archived_at IS NULL', [id]);
  const res = await q(pool, 'SELECT id FROM residents WHERE apartment_id=$1', [id]);
  for (const r of res) await revokeResidentSessions(r.id);
  await audit(pool, actor, 'apartment.archive', 'apartment', id, { reason });
}

export interface ResidentInput { fullName: string; email?: string; phone?: string; receiveReminders?: boolean; occupancyStart: string; occupancyEnd?: string | null; historyFrom?: string | null }
function validateResident(r: ResidentInput) {
  if (!r.fullName.trim()) throw new UserError('יש למלא שם מלא');
  if (r.email && !isEmail(r.email)) throw new UserError('כתובת הדוא״ל אינה תקינה');
  if (r.phone && !waPhone(r.phone)) throw new UserError('מספר הטלפון אינו תקין (לדוגמה 050-1234567)');
  if (!isIsoDate(r.occupancyStart)) throw new UserError('תאריך כניסה לא תקין');
  if (r.occupancyEnd && (!isIsoDate(r.occupancyEnd) || r.occupancyEnd < r.occupancyStart)) throw new UserError('תאריך עזיבה לא תקין');
  if (r.historyFrom && !isIsoDate(r.historyFrom)) throw new UserError('תאריך הרשאת היסטוריה לא תקין');
}
export async function addResident(actor: Actor, apartmentId: number, r: ResidentInput) {
  validateResident(r);
  const dup = await one(pool, `SELECT id FROM residents WHERE apartment_id=$1 AND lower(full_name)=lower($2) AND (occupancy_end IS NULL OR occupancy_end >= $3)`, [apartmentId, r.fullName.trim(), today()]);
  if (dup) throw new UserError('שם הדייר כבר קיים בדירה');
  const row = await one(pool, `INSERT INTO residents (apartment_id, full_name, email, phone, receive_reminders, occupancy_start, occupancy_end, history_from) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [apartmentId, r.fullName.trim(), r.email?.trim().toLowerCase() || null, r.phone?.trim() || null, r.receiveReminders ?? true, r.occupancyStart, r.occupancyEnd || null, r.historyFrom || null]);
  await audit(pool, actor, 'resident.create', 'apartment', apartmentId, { residentId: row.id, name: r.fullName, historyFrom: r.historyFrom ?? 'all' });
  return row.id as number;
}
export async function updateResident(actor: Actor, residentId: number, r: ResidentInput) {
  validateResident(r);
  const old = await one(pool, 'SELECT * FROM residents WHERE id=$1', [residentId]);
  if (!old) throw new UserError('הדייר לא נמצא', 404);
  await q(pool, `UPDATE residents SET full_name=$2, email=$3, phone=$4, receive_reminders=$5, occupancy_start=$6, occupancy_end=$7, history_from=$8, updated_at=now() WHERE id=$1`,
    [residentId, r.fullName.trim(), r.email?.trim().toLowerCase() || null, r.phone?.trim() || null, r.receiveReminders ?? true, r.occupancyStart, r.occupancyEnd || null, r.historyFrom || null]);
  if (r.occupancyEnd && r.occupancyEnd < today()) await revokeResidentSessions(residentId);
  if (old.email !== (r.email?.trim().toLowerCase() || null)) await revokeResidentSessions(residentId);
  await audit(pool, actor, 'resident.update', 'apartment', old.apartment_id, { residentId, before: { email: old.email, end: old.occupancy_end, historyFrom: old.history_from }, after: r });
}
