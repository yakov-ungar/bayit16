import type { PoolClient } from 'pg';
import { Db, q, one } from '../lib/db.js';
import { today as todayFn, addMonths, dueDateFor, monthStart, monthLabel } from '../lib/clock.js';
import { Actor, audit, adminId } from '../lib/audit.js';
import { UserError } from '../lib/errors.js';
import { issueReceipt, cancelReceiptForPayment } from './receipts.js';

export type Method = 'standing_order' | 'credit_card' | 'bank_transfer' | 'cash' | 'check' | 'other';
export type Source = 'automatic' | 'manual' | 'import';
export const METHOD_LABEL: Record<Method, string> = {
  standing_order: 'הוראת קבע', credit_card: 'כרטיס אשראי', bank_transfer: 'העברה בנקאית',
  cash: 'מזומן', check: 'המחאה', other: 'אחר',
};
export const SOURCE_LABEL: Record<Source, string> = { automatic: 'אוטומטי', manual: 'רישום ידני', import: 'ייבוא דוח' };
export const KIND_LABEL: Record<string, string> = { dues: 'דמי ועד', special: 'חיוב מיוחד', opening: 'יתרת פתיחה', other: 'חיוב אחר' };

export interface Terms { monthly_fee: number; due_day: number; collection_mode: 'manual' | 'automatic'; effective_month: string }

export async function termsFor(db: Db, apartmentId: number, month: string): Promise<Terms | undefined> {
  return one<Terms>(db, `SELECT monthly_fee, due_day, collection_mode, effective_month FROM apartment_terms
     WHERE apartment_id=$1 AND effective_month <= $2 ORDER BY effective_month DESC LIMIT 1`, [apartmentId, monthStart(month)]);
}

export async function setTerms(db: Db, actor: Actor, apartmentId: number, t: Omit<Terms, 'effective_month'> & { effective_month: string }) {
  const month = monthStart(t.effective_month);
  await q(db, `INSERT INTO apartment_terms (apartment_id, effective_month, monthly_fee, due_day, collection_mode, created_by)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (apartment_id, effective_month) DO UPDATE SET monthly_fee=EXCLUDED.monthly_fee, due_day=EXCLUDED.due_day,
       collection_mode=EXCLUDED.collection_mode, created_by=EXCLUDED.created_by, created_at=now()`,
    [apartmentId, month, t.monthly_fee, t.due_day, t.collection_mode, adminId(actor)]);
  await audit(db, actor, 'terms.set', 'apartment', apartmentId, { ...t, effective_month: month });
}

// ---------------------------------------------------------------- charges

export async function createCharge(db: PoolClient, actor: Actor, c: {
  apartmentId: number; kind: 'dues' | 'special' | 'opening' | 'other'; description: string; amount: number;
  dueDate: string; period?: string | null; assessmentId?: number | null; notes?: string | null; postedOn?: string;
}): Promise<number | null> {
  if (!(c.amount > 0)) throw new UserError('סכום החיוב חייב להיות חיובי');
  const row = await one<{ id: number }>(db, `INSERT INTO charges (apartment_id, kind, period, description, amount, due_date, posted_on, assessment_id, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING id`,
    [c.apartmentId, c.kind, c.period ?? null, c.description, c.amount, c.dueDate, c.postedOn ?? todayFn(), c.assessmentId ?? null, c.notes ?? null, adminId(actor)]);
  if (!row) return null; // already generated (idempotent)
  await audit(db, actor, 'charge.create', 'charge', row.id, { apartmentId: c.apartmentId, kind: c.kind, amount: c.amount, dueDate: c.dueDate });
  return row.id;
}

export async function voidCharge(db: PoolClient, actor: Actor, chargeId: number, reason: string) {
  if (!reason?.trim()) throw new UserError('יש לציין סיבה לביטול החיוב');
  const ch = await one(db, 'SELECT * FROM charges WHERE id=$1 FOR UPDATE', [chargeId]);
  if (!ch) throw new UserError('החיוב לא נמצא', 404);
  if (ch.voided_at) throw new UserError('החיוב כבר בוטל');
  const act = await one<{ n: number }>(db, 'SELECT count(*)::int n FROM allocations WHERE charge_id=$1 AND reversed_at IS NULL', [chargeId]);
  if (act!.n > 0) throw new UserError('לחיוב יש תשלומים משויכים. יש לבטל קודם את השיוך (התשלום יישאר כזכות).');
  const inPlan = await one(db, `SELECT 1 FROM debt_plan_charges dpc JOIN debt_plans p ON p.id=dpc.plan_id WHERE dpc.charge_id=$1 AND p.canceled_at IS NULL`, [chargeId]);
  if (inPlan) throw new UserError('החיוב כלול בהסדר חוב פעיל. יש לבטל את ההסדר קודם.');
  await q(db, 'UPDATE charges SET voided_at=now(), voided_on=$2, voided_by=$3, void_reason=$4 WHERE id=$1', [chargeId, todayFn(), adminId(actor), reason]);
  await audit(db, actor, 'charge.void', 'charge', chargeId, { reason });
}

/** Generate monthly dues for one apartment and month, once. Applies existing credit. */
export async function ensureDues(db: PoolClient, apartmentId: number, month: string, actor: Actor): Promise<number | null> {
  const t = await termsFor(db, apartmentId, month);
  if (!t || t.monthly_fee <= 0) return null;
  const id = await createCharge(db, actor, {
    apartmentId, kind: 'dues', period: monthStart(month), description: `דמי ועד ${monthLabel(month)}`,
    amount: t.monthly_fee, dueDate: dueDateFor(month, t.due_day), postedOn: monthStart(month) > todayFn() ? todayFn() : monthStart(month),
  });
  if (id) await applyCredit(db, actor, apartmentId, [id], 'קיזוז אוטומטי מזכות קיימת');
  return id;
}

// ---------------------------------------------------------------- payments & allocations

async function lockApartment(db: PoolClient, apartmentId: number) {
  // Serialises ledger writes per apartment so concurrent jobs/imports cannot over-allocate.
  const a = await one(db, 'SELECT id FROM apartments WHERE id=$1 FOR UPDATE', [apartmentId]);
  if (!a) throw new UserError('הדירה לא נמצאה', 404);
}

export async function chargeOpen(db: Db, chargeId: number): Promise<number> {
  const r = await one<{ open: number }>(db, `SELECT c.amount - COALESCE((SELECT sum(amount) FROM allocations a WHERE a.charge_id=c.id AND a.reversed_at IS NULL),0) AS open
     FROM charges c WHERE c.id=$1 AND c.voided_at IS NULL`, [chargeId]);
  return r ? Number(r.open) : 0;
}
export async function paymentUnallocated(db: Db, paymentId: number): Promise<number> {
  const r = await one<{ free: number }>(db, `SELECT p.amount - COALESCE((SELECT sum(amount) FROM allocations a WHERE a.payment_id=p.id AND a.reversed_at IS NULL),0) AS free
     FROM payments p WHERE p.id=$1 AND p.status='active'`, [paymentId]);
  return r ? Number(r.free) : 0;
}

export async function allocate(db: PoolClient, actor: Actor, paymentId: number, chargeId: number, amount: number, note?: string) {
  if (!(amount > 0)) return;
  const pay = await one(db, 'SELECT * FROM payments WHERE id=$1', [paymentId]);
  const ch = await one(db, 'SELECT * FROM charges WHERE id=$1', [chargeId]);
  if (!pay || !ch) throw new UserError('תשלום או חיוב לא נמצאו', 404);
  if (pay.apartment_id !== ch.apartment_id) throw new UserError('לא ניתן לשייך תשלום לחיוב של דירה אחרת');
  if (pay.status !== 'active') throw new UserError('התשלום בוטל');
  if (ch.voided_at) throw new UserError('החיוב בוטל');
  const free = await paymentUnallocated(db, paymentId);
  const open = await chargeOpen(db, chargeId);
  if (amount > free) throw new UserError('הסכום גבוה מהיתרה הפנויה בתשלום');
  if (amount > open) throw new UserError('הסכום גבוה מהיתרה הפתוחה בחיוב');
  const r = await one(db, `INSERT INTO allocations (payment_id, charge_id, amount, posted_on, note, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [paymentId, chargeId, amount, todayFn(), note ?? null, adminId(actor)]);
  await audit(db, actor, 'allocation.create', 'payment', paymentId, { allocationId: r.id, chargeId, amount, note });
}

export async function reverseAllocation(db: PoolClient, actor: Actor, allocationId: number, reason: string) {
  if (!reason?.trim()) throw new UserError('יש לציין סיבה');
  const a = await one(db, 'SELECT a.*, p.apartment_id FROM allocations a JOIN payments p ON p.id=a.payment_id WHERE a.id=$1', [allocationId]);
  if (!a) throw new UserError('השיוך לא נמצא', 404);
  await lockApartment(db, a.apartment_id);
  if (a.reversed_at) throw new UserError('השיוך כבר בוטל');
  await q(db, 'UPDATE allocations SET reversed_at=now(), reversed_on=$2, reversed_by=$3, reverse_reason=$4 WHERE id=$1', [allocationId, todayFn(), adminId(actor), reason]);
  await audit(db, actor, 'allocation.reverse', 'payment', a.payment_id, { allocationId, reason });
}

export interface OpenCharge { id: number; kind: string; description: string; amount: number; open: number; due_date: string; plan_id: number | null; assessment_id: number | null; period: string | null }

export async function openCharges(db: Db, apartmentId: number): Promise<OpenCharge[]> {
  return q<OpenCharge>(db, `SELECT c.id, c.kind, c.description, c.amount, c.due_date, c.period, c.assessment_id,
      c.amount - COALESCE((SELECT sum(a.amount) FROM allocations a WHERE a.charge_id=c.id AND a.reversed_at IS NULL),0) AS open,
      (SELECT p.id FROM debt_plan_charges dpc JOIN debt_plans p ON p.id=dpc.plan_id WHERE dpc.charge_id=c.id AND p.canceled_at IS NULL LIMIT 1) AS plan_id
    FROM charges c WHERE c.apartment_id=$1 AND c.voided_at IS NULL
    AND c.amount > COALESCE((SELECT sum(a.amount) FROM allocations a WHERE a.charge_id=c.id AND a.reversed_at IS NULL),0)
    ORDER BY c.due_date, c.id`, [apartmentId]);
}

/** Suggested split: charges due by `asOf` oldest first (plan charges only up to scheduled amount), remainder is credit. */
export async function suggestAllocation(db: Db, apartmentId: number, amount: number, asOf = todayFn()) {
  const charges = await openCharges(db, apartmentId);
  const status = await apartmentStatus(db, apartmentId, asOf);
  let left = amount;
  const out: { chargeId: number; amount: number }[] = [];
  let planBudget = status.plan ? status.plan.overdue + status.plan.dueToday : 0;
  for (const c of charges) {
    if (left <= 0) break;
    if (c.plan_id) {
      const take = Math.min(left, c.open, planBudget);
      if (take > 0) { out.push({ chargeId: c.id, amount: take }); left -= take; planBudget -= take; }
    } else if (c.due_date <= asOf || c.kind === 'dues') {
      const take = Math.min(left, c.open);
      out.push({ chargeId: c.id, amount: take }); left -= take;
    }
  }
  return { allocations: out, credit: left };
}

export interface NewPayment {
  apartmentId: number; amount: number; paymentDate: string; method: Method; source: Source;
  externalKey?: string | null; payerName?: string | null; reference?: string | null; note?: string | null;
  allocations?: { chargeId: number; amount: number }[]; replacesPaymentId?: number | null;
}

/** Records money that already arrived (no checkout), allocates it and issues a receipt — atomically. */
export async function recordPayment(db: PoolClient, actor: Actor, p: NewPayment): Promise<{ paymentId: number; receiptId: number } | null> {
  if (!Number.isInteger(p.amount) || p.amount <= 0) throw new UserError('סכום התשלום חייב להיות חיובי');
  await lockApartment(db, p.apartmentId);
  const sum = (p.allocations || []).reduce((s, a) => s + a.amount, 0);
  if (sum > p.amount) throw new UserError('סכום השיוכים גבוה מסכום התשלום');
  let replacesReceiptId: number | null = null;
  if (p.replacesPaymentId) {
    const orig = await one(db, 'SELECT p.*, r.id AS receipt_id FROM payments p LEFT JOIN receipts r ON r.payment_id=p.id WHERE p.id=$1', [p.replacesPaymentId]);
    if (!orig || orig.apartment_id !== p.apartmentId) throw new UserError('התשלום המוחלף לא נמצא בדירה זו');
    if (orig.status !== 'canceled') throw new UserError('ניתן לרשום תשלום חלופי רק לתשלום שסומן כלא שולם');
    const dup = await one(db, `SELECT id FROM payments WHERE replaces_payment_id=$1 AND status='active'`, [p.replacesPaymentId]);
    if (dup) throw new UserError('כבר נרשם תשלום חלופי לתשלום זה');
    replacesReceiptId = orig.receipt_id;
  }
  const row = await one<{ id: number }>(db, `INSERT INTO payments (apartment_id, amount, payment_date, posted_on, method, source, external_key, payer_name, reference, note, replaces_payment_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (external_key) DO NOTHING RETURNING id`,
    [p.apartmentId, p.amount, p.paymentDate, todayFn(), p.method, p.source, p.externalKey ?? null, p.payerName ?? null, p.reference ?? null, p.note ?? null, p.replacesPaymentId ?? null, adminId(actor)]);
  if (!row) return null; // external key already used (also when that payment was later canceled)
  await audit(db, actor, 'payment.create', 'payment', row.id, { apartmentId: p.apartmentId, amount: p.amount, source: p.source, method: p.method, paymentDate: p.paymentDate, externalKey: p.externalKey, replaces: p.replacesPaymentId });
  for (const a of p.allocations || []) await allocate(db, actor, row.id, a.chargeId, a.amount);
  const receiptId = await issueReceipt(db, row.id, replacesReceiptId);
  return { paymentId: row.id, receiptId };
}

/** "לא שולם": the payment never arrived. Reverses allocations, keeps the payment & receipt as canceled history. */
export async function cancelPayment(db: PoolClient, actor: Actor, paymentId: number, reason: string) {
  if (!reason?.trim()) throw new UserError('יש לציין סיבה');
  const pay = await one(db, 'SELECT * FROM payments WHERE id=$1', [paymentId]);
  if (!pay) throw new UserError('התשלום לא נמצא', 404);
  await lockApartment(db, pay.apartment_id);
  const fresh = await one(db, 'SELECT status FROM payments WHERE id=$1 FOR UPDATE', [paymentId]);
  if (fresh.status === 'canceled') throw new UserError('התשלום כבר סומן כלא שולם');
  const d = todayFn();
  await q(db, `UPDATE allocations SET reversed_at=now(), reversed_on=$2, reversed_by=$3, reverse_reason=$4 WHERE payment_id=$1 AND reversed_at IS NULL`,
    [paymentId, d, adminId(actor), `ביטול תשלום: ${reason}`]);
  await q(db, `UPDATE payments SET status='canceled', canceled_at=now(), canceled_on=$2, canceled_by=$3, cancel_reason=$4 WHERE id=$1`, [paymentId, d, adminId(actor), reason]);
  await cancelReceiptForPayment(db, actor, paymentId, reason);
  await audit(db, actor, 'payment.cancel', 'payment', paymentId, { reason });
}

/** Apply unallocated credit (oldest payment first) to the given charges, or to all open charges due. */
export async function applyCredit(db: PoolClient, actor: Actor, apartmentId: number, chargeIds?: number[], note = 'שימוש בזכות') {
  const pays = await q<{ id: number; free: number }>(db, `SELECT p.id, p.amount - COALESCE((SELECT sum(amount) FROM allocations a WHERE a.payment_id=p.id AND a.reversed_at IS NULL),0) AS free
      FROM payments p WHERE p.apartment_id=$1 AND p.status='active' ORDER BY p.payment_date, p.id`, [apartmentId]);
  const credits = pays.filter((p) => p.free > 0);
  if (!credits.length) return 0;
  let charges = await openCharges(db, apartmentId);
  if (chargeIds) charges = charges.filter((c) => chargeIds.includes(c.id));
  else charges = charges.filter((c) => !c.plan_id && c.due_date <= todayFn());
  let applied = 0;
  for (const c of charges) {
    let open = c.open;
    for (const p of credits) {
      if (open <= 0) break;
      const take = Math.min(open, p.free);
      if (take > 0) { await allocate(db, actor, p.id, c.id, take, note); p.free -= take; open -= take; applied += take; }
    }
  }
  return applied;
}

// ---------------------------------------------------------------- debt plans

export async function createDebtPlan(db: PoolClient, actor: Actor, p: {
  apartmentId: number; chargeIds: number[]; installmentAmount: number; firstDue: string; collectionMode: 'manual' | 'automatic'; title?: string; notes?: string;
}): Promise<number> {
  await lockApartment(db, p.apartmentId);
  if (!p.chargeIds.length) throw new UserError('יש לבחור את החיובים הכלולים בהסדר');
  if (!(p.installmentAmount > 0)) throw new UserError('סכום התשלום החודשי חייב להיות חיובי');
  const open = await openCharges(db, p.apartmentId);
  const chosen = open.filter((c) => p.chargeIds.includes(c.id));
  if (chosen.length !== p.chargeIds.length) throw new UserError('חלק מהחיובים אינם פתוחים בדירה זו');
  if (chosen.some((c) => c.plan_id)) throw new UserError('חלק מהחיובים כבר כלולים בהסדר אחר');
  const principal = chosen.reduce((s, c) => s + c.open, 0);
  const n = Math.ceil(principal / p.installmentAmount);
  const plan = await one<{ id: number }>(db, `INSERT INTO debt_plans (apartment_id, title, original_principal, installment_amount, installments_count, first_due, collection_mode, notes, created_by, created_on)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [p.apartmentId, p.title || 'הסדר חוב', principal, p.installmentAmount, n, p.firstDue, p.collectionMode, p.notes ?? null, adminId(actor), todayFn()]);
  for (const c of chosen) await q(db, 'INSERT INTO debt_plan_charges (plan_id, charge_id) VALUES ($1,$2)', [plan!.id, c.id]);
  let left = principal;
  for (let i = 1; i <= n; i++) {
    const amt = Math.min(p.installmentAmount, left); // last installment capped at the remaining principal
    await q(db, 'INSERT INTO debt_plan_installments (plan_id, seq, due_date, amount) VALUES ($1,$2,$3,$4)', [plan!.id, i, addMonths(p.firstDue, i - 1), amt]);
    left -= amt;
  }
  await audit(db, actor, 'plan.create', 'apartment', p.apartmentId, { planId: plan!.id, principal, installment: p.installmentAmount, count: n, charges: p.chargeIds });
  return plan!.id;
}

export async function updateDebtPlanDetails(db: PoolClient, actor: Actor, planId: number, title: string, notes: string) {
  const name = title.trim();
  if (!name || name.length > 80 || notes.length > 200) throw new UserError('שם ההסדר או ההערות אינם תקינים');
  const previous = await one(db, 'SELECT apartment_id, title, notes FROM debt_plans WHERE id=$1 AND canceled_at IS NULL FOR UPDATE', [planId]);
  if (!previous) throw new UserError('הסדר החוב הפעיל לא נמצא', 404);
  await q(db, 'UPDATE debt_plans SET title=$2, notes=$3 WHERE id=$1', [planId, name, notes.trim() || null]);
  await audit(db, actor, 'plan.update_details', 'apartment', previous.apartment_id, { planId, previousTitle: previous.title, previousNotes: previous.notes, title: name, notes });
  return previous.apartment_id;
}

export async function cancelDebtPlan(db: PoolClient, actor: Actor, planId: number, reason: string) {
  if (!reason?.trim()) throw new UserError('יש לציין סיבה');
  const r = await one(db, `UPDATE debt_plans SET canceled_at=now(), canceled_on=$2, cancel_reason=$3 WHERE id=$1 AND canceled_at IS NULL RETURNING apartment_id`, [planId, todayFn(), reason]);
  if (!r) throw new UserError('ההסדר לא נמצא או כבר בוטל');
  await audit(db, actor, 'plan.cancel', 'apartment', r.apartment_id, { planId, reason });
}

// ---------------------------------------------------------------- balances (as-of aware)

export interface PlanStatus {
  id: number; title: string; originalPrincipal: number; remainingPrincipal: number; paid: number;
  installmentAmount: number; installmentsCount: number; finalPayment: { date: string; amount: number } | null;
  scheduledToDate: number; overdue: number; dueToday: number; future: number; collectionMode: string;
  schedule: { seq: number; due_date: string; amount: number; state: 'paid' | 'overdue' | 'due_today' | 'future' | 'partial' }[];
  completed: boolean; current: boolean;
}
export interface ApartmentStatus {
  asOf: string; overdue: number; dueToday: number; upcoming: number; credit: number; openTotal: number;
  planFuture: number; currentMonthDues: { amount: number; open: number; due_date: string } | null; plan: PlanStatus | null;
}

const ACTIVE_ALLOC = (alias: string) => `${alias}.posted_on <= $2 AND (${alias}.reversed_on IS NULL OR ${alias}.reversed_on > $2)`;

export async function apartmentStatus(db: Db, apartmentId: number, asOf = todayFn()): Promise<ApartmentStatus> {
  const charges = await q<{ id: number; kind: string; amount: number; due_date: string; period: string | null; paid: number; plan_id: number | null }>(db,
    `SELECT c.id, c.kind, c.amount, c.due_date, c.period,
       COALESCE((SELECT sum(a.amount) FROM allocations a WHERE a.charge_id=c.id AND ${ACTIVE_ALLOC('a')}),0) AS paid,
       (SELECT p.id FROM debt_plan_charges dpc JOIN debt_plans p ON p.id=dpc.plan_id
          WHERE dpc.charge_id=c.id AND (p.canceled_on IS NULL OR p.canceled_on > $2) AND p.created_on <= $2 LIMIT 1) AS plan_id
     FROM charges c WHERE c.apartment_id=$1 AND c.posted_on <= $2 AND (c.voided_on IS NULL OR c.voided_on > $2)`, [apartmentId, asOf]);
  let overdue = 0, dueToday = 0, upcoming = 0, openTotal = 0;
  let currentMonthDues: ApartmentStatus['currentMonthDues'] = null;
  const planIds = new Set<number>();
  for (const c of charges) {
    const open = c.amount - c.paid;
    if (c.kind === 'dues' && c.period === monthStart(asOf)) currentMonthDues = { amount: c.amount, open, due_date: c.due_date };
    if (open <= 0) continue;
    openTotal += open;
    if (c.plan_id) { planIds.add(c.plan_id); continue; }
    if (c.due_date < asOf) overdue += open; else if (c.due_date === asOf) dueToday += open; else upcoming += open;
  }
  const credRow = await one<{ credit: number }>(db, `SELECT COALESCE(sum(p.amount - COALESCE((SELECT sum(a.amount) FROM allocations a WHERE a.payment_id=p.id AND ${ACTIVE_ALLOC('a')}),0)),0) AS credit
      FROM payments p WHERE p.apartment_id=$1 AND p.posted_on <= $2 AND (p.canceled_on IS NULL OR p.canceled_on > $2)`, [apartmentId, asOf]);
  let plan: PlanStatus | null = null;
  const activePlan = await one(db, `SELECT * FROM debt_plans WHERE apartment_id=$1 AND created_on <= $2 AND (canceled_on IS NULL OR canceled_on > $2) ORDER BY id DESC LIMIT 1`, [apartmentId, asOf]);
  if (activePlan) plan = await planStatus(db, activePlan, asOf);
  if (plan) { overdue += plan.overdue; dueToday += plan.dueToday; }
  return { asOf, overdue, dueToday, upcoming, credit: Number(credRow!.credit), openTotal, planFuture: plan ? plan.future : 0, currentMonthDues, plan };
}

export async function planStatus(db: Db, p: any, asOf: string): Promise<PlanStatus> {
  const rem = await one<{ remaining: number }>(db, `SELECT COALESCE(sum(c.amount - COALESCE((SELECT sum(a.amount) FROM allocations a WHERE a.charge_id=c.id AND ${ACTIVE_ALLOC('a')}),0)),0) AS remaining
     FROM debt_plan_charges dpc JOIN charges c ON c.id=dpc.charge_id WHERE dpc.plan_id=$1`, [p.id, asOf]);
  const remaining = Math.max(0, Number(rem!.remaining));
  const paid = p.original_principal - remaining;
  const inst = await q<{ seq: number; due_date: string; amount: number }>(db, 'SELECT seq, due_date, amount FROM debt_plan_installments WHERE plan_id=$1 ORDER BY seq', [p.id]);
  let cum = 0, schedBefore = 0, schedThrough = 0;
  const schedule: PlanStatus['schedule'] = [];
  for (const i of inst) {
    const prevCum = cum; cum += i.amount;
    if (i.due_date < asOf) schedBefore += i.amount;
    if (i.due_date <= asOf) schedThrough += i.amount;
    let state: PlanStatus['schedule'][number]['state'];
    if (paid >= cum) state = 'paid';
    else if (paid > prevCum) state = 'partial';
    else state = i.due_date < asOf ? 'overdue' : i.due_date === asOf ? 'due_today' : 'future';
    if (state === 'partial' && i.due_date < asOf) state = 'overdue';
    schedule.push({ ...i, state });
  }
  const overdue = Math.min(remaining, Math.max(0, schedBefore - paid));
  const dueToday = Math.min(remaining - overdue, Math.max(0, schedThrough - paid) - overdue);
  const last = inst[inst.length - 1];
  return {
    id: p.id, title: p.title, originalPrincipal: p.original_principal, remainingPrincipal: remaining, paid,
    installmentAmount: p.installment_amount, installmentsCount: p.installments_count,
    finalPayment: last ? { date: last.due_date, amount: last.amount } : null,
    scheduledToDate: schedThrough, overdue, dueToday, future: remaining - overdue - dueToday, collectionMode: p.collection_mode,
    schedule, completed: remaining === 0, current: overdue === 0,
  };
}

/** Amount of plan installments scheduled for a given month (used by automatic collection). */
export async function planInstallmentForMonth(db: Db, apartmentId: number, month: string, mode: 'automatic' | 'manual' = 'automatic') {
  const rows = await q<{ plan_id: number; amount: number }>(db, `SELECT i.plan_id, sum(i.amount)::bigint AS amount FROM debt_plan_installments i JOIN debt_plans p ON p.id=i.plan_id
      WHERE p.apartment_id=$1 AND p.canceled_at IS NULL AND p.collection_mode=$3 AND date_trunc('month', i.due_date)::date=$2 GROUP BY i.plan_id`,
    [apartmentId, monthStart(month), mode]);
  return rows;
}

/**
 * "רישום חוב": records what an apartment owes and, optionally, over which period it will be paid – in one step.
 * The debt is a charge (an opening balance when it predates the system); a payment plan reschedules it together
 * with any open charges the admin chose to include, so the principal is never counted twice.
 */
export async function recordDebt(db: PoolClient, actor: Actor, d: {
  apartmentId: number; description: string; amount: number | null; dueDate: string; kind: 'opening' | 'other'; notes?: string | null;
  includeChargeIds?: number[];
  plan?: { by: 'count' | 'installment'; count?: number; installment?: number; firstDue: string; collectionMode: 'manual' | 'automatic' } | null;
}): Promise<{ chargeId: number | null; planId: number | null }> {
  await lockApartment(db, d.apartmentId);
  const include = [...new Set(d.includeChargeIds ?? [])];
  if (!(d.amount && d.amount > 0) && !include.length) throw new UserError('יש להזין סכום חוב, או לבחור חיובים קיימים לכלול בהסדר');
  if (d.kind === 'opening' && d.amount && !String(d.notes || '').trim()) throw new UserError('לחוב קודם יש לתעד מאיפה הגיע הסכום (למשל: דף חשבון של הוועד הקודם)');
  if (include.length && !d.plan) throw new UserError('חיובים קיימים נכללים רק בהסדר תשלומים');
  let chargeId: number | null = null;
  if (d.amount && d.amount > 0) {
    chargeId = await createCharge(db, actor, { apartmentId: d.apartmentId, kind: d.kind, description: d.description.trim() || 'חוב', amount: d.amount, dueDate: d.dueDate, notes: d.notes ?? null });
  }
  let planId: number | null = null;
  if (d.plan) {
    const ids = [...(chargeId ? [chargeId] : []), ...include];
    const open = await openCharges(db, d.apartmentId);
    const principal = open.filter((c) => ids.includes(c.id)).reduce((s, c) => s + c.open, 0);
    let installment: number;
    if (d.plan.by === 'count') {
      const n = Math.round(Number(d.plan.count));
      if (!(n >= 1 && n <= 120)) throw new UserError('מספר התשלומים צריך להיות בין 1 ל-120');
      installment = Math.ceil(principal / n);
    } else {
      installment = Math.round(Number(d.plan.installment));
      if (!(installment > 0)) throw new UserError('סכום התשלום החודשי חייב להיות חיובי');
      if (Math.ceil(principal / installment) > 120) throw new UserError('יותר מ-120 תשלומים – יש להגדיל את התשלום החודשי');
    }
    planId = await createDebtPlan(db, actor, { apartmentId: d.apartmentId, chargeIds: ids, installmentAmount: installment, firstDue: d.plan.firstDue,
      collectionMode: d.plan.collectionMode, title: d.description.trim() || 'הסדר חוב', notes: d.notes ?? undefined });
  }
  return { chargeId, planId };
}
