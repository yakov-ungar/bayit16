import { pool, q, one, tx } from '../lib/db.js';
import { today as todayFn, monthStart, monthsBetween, monthLabel, addMonths } from '../lib/clock.js';
import { SYSTEM, Actor, audit, adminId } from '../lib/audit.js';
import { UserError } from '../lib/errors.js';
import { ensureDues, termsFor, planInstallmentForMonth, recordPayment, openCharges, createCharge, applyCredit } from './ledger.js';

/** Generates any missing monthly dues up to today's month. Safe to rerun (catch-up after downtime). */
export async function generateDues(asOf = todayFn()) {
  const apts = await q<{ id: number; billing_start: string }>(pool, 'SELECT id, billing_start FROM apartments WHERE archived_at IS NULL');
  let created = 0;
  for (const a of apts) {
    for (const m of monthsBetween(a.billing_start, asOf)) {
      const id = await tx((c) => ensureDues(c, a.id, m, SYSTEM));
      if (id) created++;
    }
  }
  return { created };
}

/**
 * Automatic arrangement: on each due date (and catching up on missed ones) records the installment as
 * paid with source "automatic" and issues a receipt. Amount = that month's dues + scheduled automatic
 * debt-plan installments. The external key auto:<apartment>:<month> is never reused, so a payment that
 * Israel marked "לא שולם" is not silently recreated.
 */
export async function autoCollect(asOf = todayFn()) {
  const apts = await q<{ id: number; billing_start: string }>(pool, 'SELECT id, billing_start FROM apartments WHERE archived_at IS NULL');
  let recorded = 0;
  for (const a of apts) {
    for (const m of monthsBetween(a.billing_start, asOf)) {
      const t = await termsFor(pool, a.id, m);
      if (!t || t.collection_mode !== 'automatic') continue;
      const res = await tx(async (c) => {
        const key = `auto:${a.id}:${m.slice(0, 7)}`;
        if (await one(c, 'SELECT 1 FROM payments WHERE external_key=$1', [key])) return null;
        const dues = await one(c, `SELECT id, amount, due_date FROM charges WHERE apartment_id=$1 AND kind='dues' AND period=$2 AND voided_at IS NULL`, [a.id, m]);
        const dueDate = dues?.due_date ?? null;
        const plans = await planInstallmentForMonth(c, a.id, m, 'automatic');
        const planDate = plans.length ? (await one(c, `SELECT min(i.due_date) d FROM debt_plan_installments i WHERE i.plan_id = ANY($1) AND date_trunc('month', i.due_date)::date=$2`, [plans.map((p) => p.plan_id), m]))!.d : null;
        const collectOn = dueDate || planDate;
        if (!collectOn || collectOn > asOf) return null;
        const allocations: { chargeId: number; amount: number }[] = [];
        let amount = 0;
        if (dues) {
          amount += Number(dues.amount);
          const open = (await openCharges(c, a.id)).find((x) => x.id === dues.id)?.open ?? 0;
          if (open > 0) allocations.push({ chargeId: dues.id, amount: open });
        }
        for (const p of plans) {
          const rem = await one<{ r: number }>(c, `SELECT COALESCE(sum(c.amount - COALESCE((SELECT sum(x.amount) FROM allocations x WHERE x.charge_id=c.id AND x.reversed_at IS NULL),0)),0) r
               FROM debt_plan_charges d JOIN charges c ON c.id=d.charge_id WHERE d.plan_id=$1`, [p.plan_id]);
          const planAmt = Math.min(Number(p.amount), Number(rem!.r)); // never collect beyond the remaining principal
          if (planAmt <= 0) continue;
          amount += planAmt;
          let left = planAmt;
          for (const ch of (await openCharges(c, a.id)).filter((x) => x.plan_id === p.plan_id)) {
            if (left <= 0) break;
            const take = Math.min(left, ch.open);
            allocations.push({ chargeId: ch.id, amount: take }); left -= take;
          }
        }
        if (amount <= 0) return null;
        return recordPayment(c, SYSTEM, {
          apartmentId: a.id, amount, paymentDate: collectOn, method: 'standing_order', source: 'automatic', externalKey: key,
          note: `גבייה אוטומטית ${monthLabel(m)}`, allocations,
        });
      });
      if (res) recorded++;
    }
  }
  return { recorded };
}

export async function createAssessment(actor: Actor, a: { title: string; purpose: string; amount: number; dueDate: string; apartmentIds: number[] }) {
  if (!a.title.trim() || !a.purpose.trim()) throw new UserError('יש למלא שם ומטרה לחיוב המיוחד');
  if (!(a.amount > 0)) throw new UserError('סכום לא תקין');
  if (!a.apartmentIds.length) throw new UserError('יש לבחור לפחות דירה אחת');
  return tx(async (c) => {
    const r = await one<{ id: number }>(c, 'INSERT INTO special_assessments (title, purpose, amount, due_date, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [a.title, a.purpose, a.amount, a.dueDate, adminId(actor)]);
    for (const apt of a.apartmentIds) {
      const id = await createCharge(c, actor, { apartmentId: apt, kind: 'special', description: a.title, amount: a.amount, dueDate: a.dueDate, assessmentId: r!.id, notes: a.purpose });
      if (id) await applyCredit(c, actor, apt, [id], 'קיזוז מזכות קיימת');
    }
    await audit(c, actor, 'assessment.create', 'assessment', r!.id, a);
    return r!.id;
  });
}

export async function runBilling(asOf = todayFn()) {
  const d = await generateDues(asOf);
  const c = await autoCollect(asOf);
  return { ...d, ...c };
}
export { addMonths, monthStart };
