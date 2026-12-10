import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import pg from 'pg';
import { resetDb, closeDb, seedAdmin, mkApartment, mkResident, ADMIN, pool, q, one, tx, setToday } from './helpers.js';
import { createCharge, createDebtPlan, cancelPayment, recordPayment, apartmentStatus, suggestAllocation } from '../src/services/ledger.js';
import { runBilling } from '../src/services/billing.js';
import { saveReminderSettings, DEFAULT_REMINDER, scheduleReminders, sendDueEmails, whatsappHandoff, renderReminder } from '../src/services/reminders.js';
import { setTransport, retryNow } from '../src/services/mail.js';
import { buildWorkbook, monthSummary, recordedBalance, safeText } from '../src/services/reports.js';
import { archiveExpense, saveExpense } from '../src/services/community.js';

before(async () => { await resetDb(); await seedAdmin(); });
after(async () => { setTransport(null); await closeDb(); });

// 08:00 UTC = 10:00/11:00 in Jerusalem → after the default send hour
const at = (d: string) => new Date(`${d}T09:00:00Z`);

test('reminders: Katz eligibility, plan installments excluded, repeats, template, failed retry, WhatsApp text', async () => {
  setToday('2026-01-01');
  const katz = await mkApartment('4', 'כץ', { fee: 10000, dueDay: 10, mode: 'automatic', start: '2026-01-01' });
  const moshe = await mkResident(katz, 'משה כץ', 'katz@example.test', { phone: '050-1234567' });
  const noMail = await mkResident(katz, 'שרה כץ', null, { phone: '12' });
  const debt = await tx((c) => createCharge(c, ADMIN, { apartmentId: katz, kind: 'opening', description: 'חוב קודם', amount: 100000, dueDate: '2025-12-31', postedOn: '2025-12-31' }));
  await tx((c) => createDebtPlan(c, ADMIN, { apartmentId: katz, chargeIds: [debt!], installmentAmount: 10000, firstDue: '2026-01-10', collectionMode: 'automatic' }));
  await saveReminderSettings(ADMIN, { ...DEFAULT_REMINDER, enabled: true, graceDays: 3, repeatDays: 7, maxReminders: 2 });

  // Current under plan: ₪900 future principal must not trigger a reminder.
  setToday('2026-01-20');
  await runBilling('2026-01-20');
  assert.equal((await scheduleReminders(at('2026-01-20'), '2026-01-20')).queued, 0);

  // Missed installment → after grace, a reminder for ₪200 (dues + one installment), not ₪1,000.
  const p = await one(pool, `SELECT id FROM payments WHERE apartment_id=$1`, [katz]);
  setToday('2026-01-21');
  await tx((c) => cancelPayment(c, ADMIN, p.id, 'לא נגבה'));
  setToday('2026-01-25');
  assert.equal((await scheduleReminders(new Date('2026-01-25T04:00:00Z'), '2026-01-25')).queued, 0, 'before send hour');
  assert.equal((await scheduleReminders(at('2026-01-25'), '2026-01-25')).queued, 1);
  assert.equal((await scheduleReminders(at('2026-01-25'), '2026-01-25')).queued, 0, 'no duplicate on rerun');
  const rem = await one(pool, 'SELECT * FROM reminders WHERE apartment_id=$1', [katz]);
  assert.equal(rem.overdue_amount, 20000);
  assert.match(rem.body, /₪200\.00/);
  assert.match(rem.body, /תשלומי הסדר עתידיים אינם כלולים/);
  const out = await q(pool, 'SELECT * FROM email_outbox WHERE reminder_id=$1', [rem.id]);
  assert.equal(out.length, 1, 'only residents with email (שרה has none)');

  // Failed email → retry with snapshot preserved.
  let fail = true;
  const sent: any[] = [];
  setTransport({ async send(m) { if (fail) throw new Error('SMTP down'); sent.push(m); } });
  const r1 = await sendDueEmails();
  assert.equal(r1.failed, 1);
  const f = await one(pool, 'SELECT * FROM email_outbox WHERE id=$1', [out[0].id]);
  assert.equal(f.status, 'failed'); assert.equal(f.attempts, 1); assert.match(f.last_error, /SMTP down/);
  fail = false;
  await retryNow(f.id);
  const r2 = await sendDueEmails();
  assert.equal(r2.sent, 1);
  assert.equal(sent[0].text, out[0].body_text, 'exact snapshot sent');

  // Repeat after 7 days, max 2 per episode.
  setToday('2026-01-30');
  assert.equal((await scheduleReminders(at('2026-01-30'), '2026-01-30')).queued, 0, 'within repeat interval');
  setToday('2026-02-01');
  assert.equal((await scheduleReminders(at('2026-02-01'), '2026-02-01')).queued, 1);
  setToday('2026-02-09');
  await runBilling('2026-02-09');
  assert.equal((await scheduleReminders(at('2026-02-09'), '2026-02-09')).queued, 0, 'max reminders reached');

  // Paid before dispatch → suppressed.
  await q(pool, `INSERT INTO reminders (apartment_id, scheduled_for, overdue_amount, subject, body) VALUES ($1,'2026-02-08',1,'s','b')`, [katz]);
  const rr = await one(pool, `SELECT id FROM reminders WHERE scheduled_for='2026-02-08'`);
  await q(pool, `INSERT INTO email_outbox (kind, to_email, subject, body_text, reminder_id, resident_id) VALUES ('reminder','katz@example.test','s','b',$1,$2)`, [rr.id, moshe]);
  await tx(async (c) => {
    const sug = await suggestAllocation(c, katz, 20000, '2026-02-09');
    return recordPayment(c, ADMIN, { apartmentId: katz, amount: 20000, paymentDate: '2026-02-09', method: 'cash', source: 'manual', allocations: sug.allocations });
  });
  assert.equal((await apartmentStatus(pool, katz, '2026-02-09')).overdue, 0);
  const r3 = await sendDueEmails();
  assert.equal(r3.suppressed, 2, 'queued 1 Feb reminder and the injected one are both suppressed after payment');
  assert.equal(r3.sent, 0);

  // WhatsApp: exact historical text; invalid phone is a visible error.
  const wa = await whatsappHandoff(ADMIN, moshe, rem.id);
  assert.equal(wa.text, out[0].body_text);
  assert.equal(wa.url, `https://wa.me/972501234567?text=${encodeURIComponent(out[0].body_text)}`);
  await assert.rejects(() => whatsappHandoff(ADMIN, noMail, null), /פורמט תקין/);
  const custom = await renderReminder(pool, katz, 'משה כץ', 12345, '2026-02-09', { subject: 'דירה {דירה}', body: '{שם}: {סכום} {לא_קיים}' });
  assert.equal(custom.subject, 'דירה 4');
  assert.equal(custom.body, 'משה כץ: ₪123.45 {לא_קיים}');
});

test('Excel export: Hebrew headings, numeric cells, month boundary totals, formula-injection safe', async () => {
  setToday('2026-03-01');
  const apt = await mkApartment('9', '=HYPERLINK("x")', { fee: 10000, start: '2026-03-01' });
  await runBilling('2026-03-01');
  await tx((c) => recordPayment(c, ADMIN, { apartmentId: apt, amount: 10000, paymentDate: '2026-03-31', method: 'cash', source: 'manual', payerName: '+cmd|calc' }));
  await tx((c) => recordPayment(c, ADMIN, { apartmentId: apt, amount: 5000, paymentDate: '2026-04-01', method: 'cash', source: 'manual' }));
  await saveExpense(ADMIN, { date: '2026-03-31', supplier: '@evil', category: 'חשמל', amount: 2500 });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await buildWorkbook('2026-03-01', '2026-03-31') as any);
  const pays = wb.getWorksheet('תשלומים')!;
  assert.equal(pays.getRow(1).getCell(4).value, 'סכום');
  const marchRows = pays.getSheetValues().slice(2).filter(Boolean) as any[];
  const amounts = marchRows.filter((r) => r[1]).map((r) => r[4]);
  assert.ok(amounts.includes(100), 'March 31 payment included as a number');
  assert.ok(!amounts.includes(50), 'April 1 payment excluded');
  assert.ok(marchRows.some((r) => r[3] instanceof Date));
  const payer = marchRows.find((r) => String(r[7] || '').includes('cmd'))[7];
  assert.equal(payer, "'+cmd|calc");
  const exp = wb.getWorksheet('הוצאות')!;
  assert.equal(exp.getRow(2).getCell(2).value, "'@evil");
  assert.equal(exp.getRow(2).getCell(5).value, 25);
  assert.equal(wb.getWorksheet('מצב דירות')!.views[0].rightToLeft, true);
  assert.equal(safeText('=1+1'), "'=1+1");
  const summ = wb.getWorksheet('סיכום')!;
  assert.match(String(summ.getRow(3).getCell(1).value), /ברוטו/);
  const m = await monthSummary(pool, '2026-03-01');
  assert.ok(m.gross >= 10000);
});

test('recorded balance carries earlier activity forward and respects the cutoff', async () => {
  setToday('2025-01-15');
  const apt = await mkApartment('10', 'יתרה', { start: '2025-01-01' });
  const payment = await tx((c) => recordPayment(c, ADMIN, {
    apartmentId: apt, amount: 12550, paymentDate: '2025-01-15', method: 'cash', source: 'manual',
  }));
  await saveExpense(ADMIN, { date: '2025-01-31', supplier: 'חשמל', category: 'חשמל', amount: 2550 });
  const archived = await saveExpense(ADMIN, { date: '2025-01-31', supplier: 'חשמל', category: 'חשמל', amount: 500 });
  await archiveExpense(ADMIN, archived, 'רישום כפול');

  setToday('2025-02-10');
  await tx((c) => cancelPayment(c, ADMIN, payment!.paymentId, 'לא שולם'));
  assert.deepEqual(await recordedBalance(pool, '2025-02-01'), { collected: 12550, spent: 2550, remaining: 10000 });
  assert.deepEqual(await recordedBalance(pool, '2025-02-10'), { collected: 0, spent: 2550, remaining: -2550 });
});

test('persistence after restart: a new connection pool sees the same ledger', async () => {
  const before = await one(pool, 'SELECT count(*)::int n, COALESCE(sum(amount),0)::bigint s FROM payments');
  const fresh = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/bayit16_test' });
  const after = (await fresh.query('SELECT count(*)::int n, COALESCE(sum(amount),0)::bigint s FROM payments')).rows[0];
  await fresh.end();
  assert.equal(after.n, before.n);
  assert.equal(Number(after.s), before.s);
});
