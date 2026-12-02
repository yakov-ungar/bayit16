import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, closeDb, seedAdmin, mkApartment, ADMIN, pool, q, one, tx, setToday } from './helpers.js';
import { createCharge, createDebtPlan, apartmentStatus, cancelPayment, recordPayment, suggestAllocation, applyCredit, openCharges } from '../src/services/ledger.js';
import { runBilling } from '../src/services/billing.js';
import { receiptPdf } from '../src/services/receipts.js';

before(async () => { await resetDb(); await seedAdmin(); });
after(closeDb);

/** Katz: ₪1,000 old debt, ₪100 dues, automatic ₪200/month for ten months. */
async function katzSetup() {
  setToday('2026-01-01');
  const apt = await mkApartment('4', 'כץ', { fee: 10000, dueDay: 10, mode: 'automatic', start: '2026-01-01' });
  const debtId = await tx((c) => createCharge(c, ADMIN, { apartmentId: apt, kind: 'opening', description: 'חוב קודם (יתרת פתיחה)', amount: 100000, dueDate: '2025-12-31', postedOn: '2025-12-31', notes: 'לפי דף חשבון ועד קודם' }));
  await tx((c) => createDebtPlan(c, ADMIN, { apartmentId: apt, chargeIds: [debtId!], installmentAmount: 10000, firstDue: '2026-01-10', collectionMode: 'automatic' }));
  return apt;
}

test('Katz acceptance: plan, automatic collection, reversal, completion', async () => {
  const apt = await katzSetup();
  // Before first due date: nothing overdue, future plan installments not overdue.
  await runBilling('2026-01-01');
  let s = await apartmentStatus(pool, apt, '2026-01-05');
  assert.equal(s.overdue, 0);
  assert.equal(s.plan!.remainingPrincipal, 100000);
  assert.equal(s.plan!.future, 100000);

  // Due date: automatic ₪200 = ₪100 dues + ₪100 plan.
  setToday('2026-01-10');
  await runBilling('2026-01-10');
  const pays = await q(pool, 'SELECT * FROM payments WHERE apartment_id=$1', [apt]);
  assert.equal(pays.length, 1);
  assert.equal(pays[0].amount, 20000);
  assert.equal(pays[0].source, 'automatic');
  const rcpt = await one(pool, 'SELECT * FROM receipts WHERE payment_id=$1', [pays[0].id]);
  assert.ok(rcpt, 'receipt issued');
  assert.deepEqual(rcpt.snapshot.items.map((i: any) => i.amount).sort(), [10000, 10000]);
  s = await apartmentStatus(pool, apt, '2026-01-10');
  assert.equal(s.currentMonthDues!.open, 0, 'current month paid');
  assert.equal(s.plan!.remainingPrincipal, 90000);
  assert.equal(s.overdue, 0);

  // Rerun is idempotent.
  await runBilling('2026-01-10');
  assert.equal((await q(pool, 'SELECT id FROM payments WHERE apartment_id=$1', [apt])).length, 1);

  // Reverse after due date (לא שולם).
  setToday('2026-01-15');
  await tx((c) => cancelPayment(c, ADMIN, pays[0].id, 'הוראת הקבע חזרה'));
  s = await apartmentStatus(pool, apt, '2026-01-15');
  assert.equal(s.plan!.remainingPrincipal, 100000);
  assert.equal(s.overdue, 20000);
  const canceledReceipt = await one(pool, 'SELECT * FROM receipts WHERE payment_id=$1', [pays[0].id]);
  assert.ok(canceledReceipt.canceled_at, 'original receipt canceled, still exists');
  assert.equal(canceledReceipt.number, rcpt.number);
  // History as of the due date still shows it paid (as-of reporting).
  assert.equal((await apartmentStatus(pool, apt, '2026-01-12')).overdue, 0);

  // A later job does not silently recreate the canceled payment.
  await runBilling('2026-01-15');
  assert.equal((await q(pool, `SELECT id FROM payments WHERE apartment_id=$1`, [apt])).length, 1);

  // Explicit replacement payment (money arrived after all).
  const rep = await tx(async (c) => {
    const sug = await suggestAllocation(c, apt, 20000, '2026-01-15');
    return recordPayment(c, ADMIN, { apartmentId: apt, amount: 20000, paymentDate: '2026-01-15', method: 'bank_transfer', source: 'manual', allocations: sug.allocations, replacesPaymentId: pays[0].id });
  });
  s = await apartmentStatus(pool, apt, '2026-01-15');
  assert.equal(s.overdue, 0);
  assert.equal(s.plan!.remainingPrincipal, 90000);
  const repR = await one(pool, 'SELECT * FROM receipts WHERE id=$1', [rep!.receiptId]);
  assert.equal(repR.replaces_receipt_id, canceledReceipt.id);
  assert.ok(repR.number > rcpt.number);

  // Months 2..10 collected automatically after downtime (catch-up in a single run).
  setToday('2026-10-20');
  await runBilling('2026-10-20');
  s = await apartmentStatus(pool, apt, '2026-10-20');
  assert.equal(s.plan!.remainingPrincipal, 0);
  assert.equal(s.plan!.completed, true);
  assert.equal(s.overdue, 0);
  const last = s.plan!.schedule[s.plan!.schedule.length - 1];
  assert.equal(last.amount, 10000);

  // Month eleven collects only ₪100.
  setToday('2026-11-10');
  await runBilling('2026-11-10');
  const nov = await one(pool, `SELECT amount FROM payments WHERE external_key=$1`, [`auto:${apt}:2026-11`]);
  assert.equal(nov.amount, 10000);
  assert.equal((await apartmentStatus(pool, apt, '2026-11-10')).credit, 0);

  // Printable receipt PDF (canceled stamp included).
  const pdf = await receiptPdf(canceledReceipt);
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
});

test('manual collection: charge stays open until recorded; partial, prepaid credit, special assessment', async () => {
  setToday('2026-03-01');
  const apt = await mkApartment('7', 'לוי', { fee: 10000, dueDay: 10, mode: 'manual', start: '2026-03-01' });
  await runBilling('2026-03-01');
  setToday('2026-03-12');
  await runBilling('2026-03-12');
  let s = await apartmentStatus(pool, apt, '2026-03-12');
  assert.equal(s.overdue, 10000);
  assert.equal((await q(pool, 'SELECT 1 FROM payments WHERE apartment_id=$1', [apt])).length, 0, 'no automatic payment for manual mode');

  // Partial payment ₪60 cash.
  await tx(async (c) => {
    const sug = await suggestAllocation(c, apt, 6000);
    return recordPayment(c, ADMIN, { apartmentId: apt, amount: 6000, paymentDate: '2026-03-12', method: 'cash', source: 'manual', allocations: sug.allocations });
  });
  s = await apartmentStatus(pool, apt, '2026-03-12');
  assert.equal(s.overdue, 4000);

  // Prepayment ₪340: ₪40 closes March, ₪300 held as credit.
  await tx(async (c) => {
    const sug = await suggestAllocation(c, apt, 34000);
    assert.equal(sug.credit, 30000);
    return recordPayment(c, ADMIN, { apartmentId: apt, amount: 34000, paymentDate: '2026-03-13', method: 'check', source: 'manual', reference: 'המחאה 0012', allocations: sug.allocations });
  });
  s = await apartmentStatus(pool, apt, '2026-03-13');
  assert.equal(s.overdue, 0);
  assert.equal(s.credit, 30000);
  // April dues consume credit automatically on generation.
  setToday('2026-04-01');
  await runBilling('2026-04-01');
  s = await apartmentStatus(pool, apt, '2026-04-01');
  assert.equal(s.credit, 20000);
  assert.equal(s.currentMonthDues!.open, 0);

  // A special assessment stays open until paid and is not consumed by dues payments unless chosen.
  const sp = await tx((c) => createCharge(c, ADMIN, { apartmentId: apt, kind: 'special', description: 'תיקון מעלית', amount: 50000, dueDate: '2026-04-30' }));
  const oc = await openCharges(pool, apt);
  assert.ok(oc.find((c) => c.id === sp));
  await tx((c) => applyCredit(c, ADMIN, apt, [sp!]));
  s = await apartmentStatus(pool, apt, '2026-05-02');
  assert.equal(s.credit, 0);
  // ₪500 assessment − ₪200 credit = ₪300, plus May dues not yet generated at as-of → overdue ₪300.
  assert.equal(s.overdue, 30000);
});

test('allocation guards: cannot over-allocate or cross apartments', async () => {
  setToday('2026-05-01');
  const a1 = await mkApartment('11', 'אלפא', { start: '2026-05-01' });
  const a2 = await mkApartment('12', 'בטא', { start: '2026-05-01' });
  await runBilling('2026-05-01');
  const c2 = await one(pool, 'SELECT id FROM charges WHERE apartment_id=$1', [a2]);
  await assert.rejects(() => tx((c) => recordPayment(c, ADMIN, { apartmentId: a1, amount: 5000, paymentDate: '2026-05-01', method: 'cash', source: 'manual', allocations: [{ chargeId: c2.id, amount: 5000 }] })), /דירה אחרת/);
  const c1 = await one(pool, 'SELECT id FROM charges WHERE apartment_id=$1', [a1]);
  await assert.rejects(() => tx((c) => recordPayment(c, ADMIN, { apartmentId: a1, amount: 50000, paymentDate: '2026-05-01', method: 'cash', source: 'manual', allocations: [{ chargeId: c1.id, amount: 50000 }] })), /גבוה מהיתרה הפתוחה/);
  // Failed transaction left nothing behind (no receipt number consumed).
  assert.equal((await q(pool, 'SELECT 1 FROM payments WHERE apartment_id=$1', [a1])).length, 0);
});

test('receipt numbers are unique and sequential under concurrency', async () => {
  setToday('2026-06-01');
  const apt = await mkApartment('20', 'מקביל', { start: '2026-06-01' });
  await Promise.all(Array.from({ length: 8 }, (_, i) => tx((c) => recordPayment(c, ADMIN, { apartmentId: apt, amount: 1000 + i, paymentDate: '2026-06-01', method: 'cash', source: 'manual' }))));
  const nums = (await q(pool, 'SELECT r.number FROM receipts r JOIN payments p ON p.id=r.payment_id WHERE p.apartment_id=$1 ORDER BY 1', [apt])).map((r) => Number(r.number));
  assert.equal(new Set(nums).size, 8);
  assert.equal(nums[7] - nums[0], 7);
});

test('רישום חוב: debt with a payment period in one step, without double-counting included charges', async () => {
  const { recordDebt } = await import('../src/services/ledger.js');
  setToday('2026-12-01');
  const apt = await mkApartment('40', 'חוב', { fee: 10000, start: '2026-11-01' });
  await runBilling('2026-12-01');
  // ₪1,000 in 3 payments from January: 333.34 + 333.34 + 333.32, nothing overdue now
  const r = await tx((c) => recordDebt(c, ADMIN, { apartmentId: apt, description: 'חוב קודם', amount: 100000, dueDate: '2026-11-30', kind: 'opening', notes: 'דף חשבון',
    plan: { by: 'count', count: 3, firstDue: '2027-01-10', collectionMode: 'manual' } }));
  const inst = await q(pool, 'SELECT due_date, amount FROM debt_plan_installments WHERE plan_id=$1 ORDER BY seq', [r.planId]);
  assert.deepEqual(inst.map((i) => i.amount), [33334, 33334, 33332]);
  assert.deepEqual(inst.map((i) => i.due_date), ['2027-01-10', '2027-02-10', '2027-03-10']);
  let s = await apartmentStatus(pool, apt, '2026-12-15');
  assert.equal(s.plan!.remainingPrincipal, 100000);
  assert.equal(s.plan!.future, 100000);
  // an opening balance needs its source documented; a debt paid at once creates no plan
  await assert.rejects(() => tx((c) => recordDebt(c, ADMIN, { apartmentId: apt, description: 'x', amount: 500, dueDate: '2026-12-01', kind: 'opening' })), /לתעד/);
  const once = await tx((c) => recordDebt(c, ADMIN, { apartmentId: apt, description: 'נזק לדלת', amount: 25000, dueDate: '2026-12-20', kind: 'other' }));
  assert.equal(once.planId, null);
  // include existing open dues in a second plan by monthly amount: principal = open dues only once
  const apt2 = await mkApartment('41', 'חוב2', { fee: 10000, start: '2026-10-01' });
  await runBilling('2026-12-01');
  const dues = await q(pool, `SELECT id FROM charges WHERE apartment_id=$1 AND kind='dues' ORDER BY period`, [apt2]);
  const r2 = await tx((c) => recordDebt(c, ADMIN, { apartmentId: apt2, description: 'הסדר', amount: null, dueDate: '2026-12-01', kind: 'other',
    includeChargeIds: dues.map((x) => x.id), plan: { by: 'installment', installment: 12000, firstDue: '2027-01-05', collectionMode: 'manual' } }));
  const p2 = await one(pool, 'SELECT original_principal, installments_count FROM debt_plans WHERE id=$1', [r2.planId]);
  assert.equal(p2.original_principal, 30000);
  assert.equal(p2.installments_count, 3);
  s = await apartmentStatus(pool, apt2, '2026-12-15');
  assert.equal(s.overdue, 0, 'overdue dues moved into the plan are not overdue any more');
});
