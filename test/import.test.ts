import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetDb, closeDb, seedAdmin, mkApartment, mkResident, ADMIN, pool, q, one, tx, setToday } from './helpers.js';
import { makeSyntheticReport, FICTIONAL_OCTOBER, SynReport } from '../src/importer/synthetic.js';
import { parseTashlumetPdf } from '../src/importer/tashlumet.js';
import { uploadReport, decideRow, bulkConfirmClear, addAlias, batchCounts, refreshProposals } from '../src/services/imports.js';
import { runBilling } from '../src/services/billing.js';
import { createCharge, apartmentStatus, cancelPayment, recordPayment } from '../src/services/ledger.js';
import { config } from '../src/lib/config.js';

config.storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bayit16-test-'));
before(async () => { await resetDb(); await seedAdmin(); });
after(closeDb);

const clone = (r: SynReport): SynReport => JSON.parse(JSON.stringify(r));

test('parser: fictional report reproduces every sample control', async () => {
  const pdf = await makeSyntheticReport(FICTIONAL_OCTOBER);
  const r = await parseTashlumetPdf(new Uint8Array(pdf));
  assert.deepEqual(r.period, { from: '2026-10-01', to: '2026-10-31' });
  assert.equal(r.collections.length, 12, 'exactly twelve candidate collections, no payment for total lines');
  const bank = r.collections.filter((c) => c.section === 'bank');
  assert.deepEqual(bank.map((c) => c.amountIls), [22000, 11000, 22000, 22000, 17000, 22000]);
  assert.equal(r.sections.bank.printedSubtotal, 116000);
  const credit = r.collections.filter((c) => c.section === 'credit');
  assert.deepEqual(credit.map((c) => c.amountIls), [22000, 22000, 22000, 22000, 35000, 22000]);
  assert.equal(r.sections.credit.printedSubtotal, 145000);
  assert.equal(r.grandTotal.printed, 261000);
  assert.equal(r.grandTotal.computed, 261000);
  // grouped date carried within the bank section only; end date is not a payment date
  assert.ok(bank.every((c) => c.paymentDate === '2026-10-20'));
  assert.equal(bank[1].dateInferred, true);
  assert.equal(bank[1].endDate, '2028-06-20');
  assert.ok(credit.every((c) => c.paymentDate === '2026-10-09' && !c.dateInferred));
  // leading zeros kept, identifiers masked, card expiry dropped
  assert.match(bank[3].accountMasked!, /^52-186-•+444$/);
  assert.equal(credit[0].accountMasked, '****1001');
  assert.equal(credit[0].cells.expiry, undefined);
  // settlement: two currencies, signed amounts, net check
  const s = r.settlement!;
  assert.deepEqual(s.period, { from: '2026-11-04', to: '2026-11-04' });
  assert.equal(s.gross, 261000);
  assert.equal(s.deductions, -(1400 + 4200 + 1711));
  assert.equal(s.computedNet, 253689);
  assert.equal(s.printedNet, 253689);
  const usd = s.lines.filter((l) => l.currency === 'USD');
  assert.deepEqual(usd.map((l) => [l.amount, l.amountIls]), [[-4, -1400], [-12, -4200]]);
  assert.ok(s.lines.every((l) => l.date === '2026-11-04'));
  assert.equal(r.discrepancies.filter((d) => d.severity === 'error').length, 0);
  // purpose is building-wide; addressee/subject never treated as apartment
  assert.ok(r.collections.every((c) => c.purpose === 'יהודה המכבי 16ג'));
  assert.equal(r.subject, 'יהודה המכבי 16ג');
});

test('parser: multi-page with repeated headers, canceled and returned rows, mismatch detection', async () => {
  const rep = clone(FICTIONAL_OCTOBER);
  rep.rowsPerPage = 4;
  rep.bank[2].returned = true; rep.bank[2].reason = 'אין כיסוי';
  rep.credit[1].canceled = true;
  rep.total = '2,600.00'; // deliberately wrong printed total
  const r = await parseTashlumetPdf(new Uint8Array(await makeSyntheticReport(rep)));
  assert.ok(r.pages >= 2);
  assert.equal(r.collections.length, 12);
  assert.equal(r.collections.filter((c) => c.isReturned).length, 1);
  assert.equal(r.collections.find((c) => c.isReturned)!.returnReason, 'אין כיסוי');
  assert.equal(r.collections.filter((c) => c.isCanceled).length, 1);
  assert.ok(r.discrepancies.some((d) => d.code === 'total_mismatch' && d.severity === 'error'));
  // grouped date carried across the page break within the bank section
  assert.ok(r.collections.filter((c) => c.section === 'bank').every((c) => c.paymentDate === '2026-10-20'));
});

test('parser: unknown section and non-PDF/scanned inputs return actionable errors', async () => {
  const rep = clone(FICTIONAL_OCTOBER);
  rep.extraSectionTitle = 'פירוט גביות מזומן';
  const r = await parseTashlumetPdf(new Uint8Array(await makeSyntheticReport(rep)));
  assert.ok(r.discrepancies.some((d) => d.code === 'unknown_section'));
  await assert.rejects(() => parseTashlumetPdf(new Uint8Array(Buffer.from('hello'))), /אינו PDF/);
  const { newDoc, toBuffer } = await import('../src/lib/hebpdf.js');
  const blank = newDoc(); blank.rect(10, 10, 100, 100).fill('#000');
  const blankPdf = await toBuffer(blank);
  await assert.rejects(() => parseTashlumetPdf(new Uint8Array(blankPdf)), /סרוק/);
});

test('private sample (skipped unless PRIVATE_SAMPLE_PDF is set): controls only, no names printed', { skip: !process.env.PRIVATE_SAMPLE_PDF }, async () => {
  const r = await parseTashlumetPdf(new Uint8Array(fs.readFileSync(process.env.PRIVATE_SAMPLE_PDF!)));
  assert.equal(r.collections.length, 12);
  assert.deepEqual(r.collections.filter((c) => c.section === 'bank').map((c) => c.amountIls), [22000, 11000, 22000, 22000, 17000, 22000]);
  assert.deepEqual(r.collections.filter((c) => c.section === 'credit').map((c) => c.amountIls), [22000, 22000, 22000, 22000, 35000, 22000]);
  assert.equal(r.sections.bank.printedSubtotal, 116000);
  assert.equal(r.sections.credit.printedSubtotal, 145000);
  assert.equal(r.grandTotal.printed, 261000);
  assert.equal(r.settlement!.gross, 261000);
  assert.equal(r.settlement!.deductions, -7311);
  assert.equal(r.settlement!.printedNet, 253689);
  assert.equal(r.settlement!.computedNet, 253689);
  assert.deepEqual(r.period, { from: '2026-10-01', to: '2026-10-31' });
  assert.equal(r.settlement!.period!.from, '2026-11-04');
  assert.equal(r.collections[1].endDate, '2028-06-20');
  assert.equal(r.discrepancies.filter((d) => d.severity === 'error').length, 0);
});

test('staging, matching, linking, posting, aliases, duplicates and reconciliation totals', async () => {
  setToday('2026-10-01');
  // Fictional building: apartments for some payers.
  const katz = await mkApartment('4', 'כץ', { fee: 10000, mode: 'automatic', dueDay: 20, start: '2026-10-01' });
  await mkResident(katz, 'משה כץ', 'katz@example.test');
  const aptA = await mkApartment('1', 'דוגמני', { fee: 22000, dueDay: 20, start: '2026-10-01' });
  await mkResident(aptA, 'אברהם דוגמני', 'a@example.test');
  const aptR = await mkApartment('2', 'רוזן', { fee: 22000, dueDay: 10, start: '2026-10-01' });
  await mkResident(aptR, 'אסתר רוזן', 'r@example.test');
  const aptB = await mkApartment('3', 'ברגר', { fee: 22000, dueDay: 10, start: '2026-10-01' });
  await mkResident(aptB, 'רחל ברגר', null);
  const aptG = await mkApartment('5', 'שטיין', { fee: 22000, dueDay: 10, start: '2026-10-01' }); // relative pays under another surname
  // Katz: dues 100 + plan 120 in October = 220 automatic
  const debt = await tx((c) => createCharge(c, ADMIN, { apartmentId: katz, kind: 'opening', description: 'חוב קודם', amount: 120000, dueDate: '2026-09-30', postedOn: '2026-09-30' }));
  const { createDebtPlan } = await import('../src/services/ledger.js');
  await tx((c) => createDebtPlan(c, ADMIN, { apartmentId: katz, chargeIds: [debt!], installmentAmount: 12000, firstDue: '2026-10-20', collectionMode: 'automatic' }));
  // Elevator assessment for Berger (₪350 credit row would otherwise look like "dues + extra").
  const elev = await tx((c) => createCharge(c, ADMIN, { apartmentId: aptB, kind: 'special', description: 'תיקון מעלית', amount: 13000, dueDate: '2026-10-31' }));
  setToday('2026-10-25');
  await runBilling('2026-10-25');
  const katzAuto = await one(pool, `SELECT * FROM payments WHERE apartment_id=$1 AND source='automatic'`, [katz]);
  assert.equal(katzAuto.amount, 22000);
  const receiptsBefore = (await q(pool, 'SELECT id FROM receipts')).length;

  const pdf = await makeSyntheticReport(FICTIONAL_OCTOBER);
  const batchId = await uploadReport(ADMIN, { buffer: pdf, originalName: 'october.pdf' });
  const batch = await one(pool, 'SELECT * FROM import_batches WHERE id=$1', [batchId]);
  assert.equal(batch.status, 'staged');
  assert.equal(batch.summary.candidates, 12);
  assert.equal(batch.summary.grossPrinted, 261000);
  assert.equal(batch.summary.settlement.netComputed, 253689);
  // Staging changed no balance.
  assert.equal((await q(pool, 'SELECT id FROM payments')).length, 1);

  // Exact re-upload is refused.
  await assert.rejects(() => uploadReport(ADMIN, { buffer: pdf, originalName: 'again.pdf' }), /כבר הועלה/);

  const rows = await q(pool, 'SELECT * FROM import_rows WHERE batch_id=$1 ORDER BY id', [batchId]);
  const byName = (n: string) => rows.find((r) => r.payer_name === n)!;
  // Katz bank row links to the existing automatic payment
  const kr = byName('כץ משה');
  assert.equal(kr.match_kind, 'clear');
  assert.equal(kr.proposal.action, 'link');
  assert.equal(kr.proposal.paymentId, katzAuto.id);
  assert.equal(kr.proposal.clear, true);
  // Dugmani ₪220 bank: new money exactly covering October dues → clear
  assert.equal(byName('דוגמני אברהם').proposal.action, 'new');
  assert.equal(byName('דוגמני אברהם').proposal.clear, true);
  // Berger ₪350 credit: dues 220 + 130 extra → not clear; never auto-assigned to the elevator charge
  const br = byName('ברגר רחל');
  assert.equal(br.proposal.clear, false);
  assert.ok(!br.proposal.allocations.some((a: any) => a.chargeId === elev));
  assert.equal(br.proposal.credit, 13000);
  // Unknown payer is unmatched; partial surname is ambiguous
  assert.equal(byName('גולד בתיה רבקה').match_kind, 'unmatched');

  // Bulk confirm posts only clear rows.
  const res = await bulkConfirmClear(ADMIN, batchId);
  assert.equal(res.failed.length, 0);
  let counts = await batchCounts(pool, batchId);
  assert.equal(counts.linked, 1);
  assert.ok(counts.posted >= 2);
  // Linking added no income and no receipt for Katz
  assert.equal((await q(pool, `SELECT id FROM payments WHERE apartment_id=$1`, [katz])).length, 1);
  const newReceipts = (await q(pool, 'SELECT id FROM receipts')).length - receiptsBefore;
  assert.equal(newReceipts, counts.posted, 'one receipt per genuinely new payment only');

  // Berger: Israel explicitly splits dues + elevator assessment → closes the selected assessment
  const brDues = await one(pool, `SELECT id FROM charges WHERE apartment_id=$1 AND kind='dues'`, [aptB]);
  await decideRow(ADMIN, br.id, { action: 'new', apartmentId: aptB, allocations: [{ chargeId: brDues.id, amount: 22000 }, { chargeId: elev!, amount: 13000 }] });
  const sb = await apartmentStatus(pool, aptB, '2026-11-05');
  assert.equal(sb.overdue, 0);
  assert.equal(sb.openTotal, 0);

  // Alias for a relative with a different surname → becomes clear
  await addAlias(ADMIN, aptG, 'גולד בתיה רבקה', 'אמא של משפחת שטיין');
  const gr = await one(pool, 'SELECT * FROM import_rows WHERE id=$1', [byName('גולד בתיה רבקה').id]);
  assert.equal(gr.match_kind, 'clear');
  assert.equal(gr.apartment_id, aptG);

  // Concurrent confirmation of the same row: exactly one succeeds
  const rr = byName('רוזן אסתר');
  const cur = await one(pool, 'SELECT * FROM import_rows WHERE id=$1', [rr.id]);
  if (cur.status === 'staged') {
    const dec = { action: 'new' as const, apartmentId: aptR, allocations: [] };
    const out = await Promise.allSettled([decideRow(ADMIN, rr.id, dec), decideRow(ADMIN, rr.id, dec)]);
    assert.equal(out.filter((o) => o.status === 'fulfilled').length, 1);
  }
  assert.equal((await q(pool, `SELECT id FROM payments WHERE external_key LIKE 'import:%' AND payer_name='רוזן אסתר'`)).length, 1);

  // Skip the rest with reasons; batch completes; settlement totals are unchanged by linking.
  for (const r of await q(pool, `SELECT id FROM import_rows WHERE batch_id=$1 AND status IN ('staged','deferred')`, [batchId]))
    await decideRow(ADMIN, r.id, { action: 'skip', note: 'דייר לא מזוהה – יבורר' });
  counts = await batchCounts(pool, batchId);
  assert.equal(counts.unresolved, 0);
  assert.equal((await one(pool, 'SELECT status FROM import_batches WHERE id=$1', [batchId])).status, 'completed');
  const settle = await q(pool, 'SELECT kind, sum(amount_ils)::bigint s FROM import_settlement_lines WHERE batch_id=$1 GROUP BY kind', [batchId]);
  assert.equal(settle.find((s) => s.kind === 'gross')!.s, 261000);
  assert.equal(settle.reduce((a, s) => a + Number(s.s), 0), 253689);
  // Provenance: every imported payment points to its row and approver
  const prov = await q(pool, `SELECT p.id, ir.decided_by FROM payments p JOIN import_rows ir ON ir.payment_id=p.id WHERE p.source='import'`);
  assert.ok(prov.length >= 3 && prov.every((p) => p.decided_by === 1));
});

test('overlapping report, collisions, returns reversing the original, interrupted confirmation', async () => {
  setToday('2026-11-05');
  // Second report overlapping October with one identical row and a returned row.
  const rep = clone(FICTIONAL_OCTOBER);
  rep.periodFrom = '15/10/26'; rep.periodTo = '14/11/26';
  rep.bank = [{ date: '20/10/26', payer: 'דוגמני אברהם', bank: '09', branch: '001', account: '1111111', amount: '220.00', returned: true, reason: 'חשבון מוגבל' }];
  rep.credit = [{ date: '09/10/26', payer: 'רוזן אסתר', card4: '1001', expiry: '0130', amount: '220.00' }];
  rep.settlement = undefined;
  const batchId = await uploadReport(ADMIN, { buffer: await makeSyntheticReport(rep), originalName: 'overlap.pdf' });
  const b = await one(pool, 'SELECT * FROM import_batches WHERE id=$1', [batchId]);
  assert.ok(b.discrepancies.some((d: any) => d.code === 'overlap'));
  const rows = await q(pool, 'SELECT * FROM import_rows WHERE batch_id=$1 ORDER BY id', [batchId]);
  const dup = rows.find((r) => r.payer_name === 'רוזן אסתר')!;
  assert.ok(dup.collision_row_ids.length >= 1, 'identical row from earlier report flagged');
  assert.equal(dup.proposal.clear, false);
  const ret = rows.find((r) => r.is_returned)!;
  assert.equal(ret.proposal.action, 'reverse');
  // Bulk excludes returns and collisions
  const res = await bulkConfirmClear(ADMIN, batchId);
  assert.equal(res.ok, 0);
  // Posting the return reverses the specific original and cancels its receipt
  const orig = ret.proposal.paymentCandidates[0].id;
  await decideRow(ADMIN, ret.id, { action: 'reverse', paymentId: orig });
  const p = await one(pool, 'SELECT p.status, r.canceled_at FROM payments p JOIN receipts r ON r.payment_id=p.id WHERE p.id=$1', [orig]);
  assert.equal(p.status, 'canceled');
  assert.ok(p.canceled_at);
  // Interrupted confirmation: a failure inside the transaction leaves the row staged and no payment behind
  const before = (await q(pool, 'SELECT id FROM payments')).length;
  await assert.rejects(() => decideRow(ADMIN, dup.id, { action: 'new', apartmentId: dup.apartment_id, allocations: [{ chargeId: 999999, amount: 100 }] }));
  assert.equal((await one(pool, 'SELECT status FROM import_rows WHERE id=$1', [dup.id])).status, 'staged');
  assert.equal((await q(pool, 'SELECT id FROM payments')).length, before);
  // Duplicate collision resolved explicitly as a skip
  await decideRow(ADMIN, dup.id, { action: 'skip', note: 'כפילות של דוח אוקטובר' });
  assert.equal((await one(pool, 'SELECT status FROM import_rows WHERE id=$1', [dup.id])).status, 'skipped');
});

test('report confirming a payment previously marked "not paid" requires an explicit replacement', async () => {
  setToday('2027-01-01');
  const apt = await mkApartment('30', 'החלפה', { fee: 22000, mode: 'automatic', dueDay: 5, start: '2026-12-01' });
  await mkResident(apt, 'יונתן החלפה', null);
  await runBilling('2026-12-10');
  const auto = await one(pool, `SELECT id FROM payments WHERE apartment_id=$1`, [apt]);
  await tx((c) => cancelPayment(c, ADMIN, auto.id, 'הבנק דיווח שלא נגבה'));
  const rep = clone(FICTIONAL_OCTOBER);
  rep.periodFrom = '01/12/26'; rep.periodTo = '31/12/26';
  rep.bank = [{ date: '05/12/26', payer: 'החלפה יונתן', bank: '10', branch: '100', account: '7777', amount: '220.00' }];
  rep.credit = [{ date: '06/12/26', payer: 'אחר בדוי', card4: '9999', expiry: '0130', amount: '50.00' }];
  rep.settlement = undefined;
  const batchId = await uploadReport(ADMIN, { buffer: await makeSyntheticReport(rep), originalName: 'dec.pdf' });
  const row = await one(pool, `SELECT * FROM import_rows WHERE batch_id=$1 AND section='bank'`, [batchId]);
  assert.equal(row.proposal.action, 'replacement');
  assert.equal(row.proposal.clear, false);
  await bulkConfirmClear(ADMIN, batchId);
  assert.equal((await q(pool, `SELECT id FROM payments WHERE apartment_id=$1`, [apt])).length, 1, 'canceled payment not silently recreated');
  const dues = await one(pool, `SELECT id FROM charges WHERE apartment_id=$1 AND kind='dues' AND period='2026-12-01'`, [apt]);
  await decideRow(ADMIN, row.id, { action: 'new', apartmentId: apt, allocations: [{ chargeId: dues.id, amount: 22000 }], replacesPaymentId: auto.id });
  const rep2 = await one(pool, `SELECT p.replaces_payment_id, r.replaces_receipt_id FROM payments p JOIN receipts r ON r.payment_id=p.id WHERE p.apartment_id=$1 AND p.status='active'`, [apt]);
  assert.equal(rep2.replaces_payment_id, auto.id);
  assert.ok(rep2.replaces_receipt_id);
  await refreshProposals(pool);
});

test('a payer name assigned once is remembered: the next row with that name matches automatically', async () => {
  setToday('2027-03-01');
  const apt = await mkApartment('50', 'זיכרון', { fee: 22000, dueDay: 5, start: '2027-01-01' });
  await mkResident(apt, 'דוד זיכרון', null);
  await runBilling('2027-03-01');
  const rep = clone(FICTIONAL_OCTOBER);
  rep.periodFrom = '01/02/27'; rep.periodTo = '28/02/27'; rep.settlement = undefined;
  rep.bank = [{ date: '05/02/27', payer: 'סבתא חנה בדויה', bank: '10', branch: '100', account: '5555', amount: '220.00' }];
  rep.credit = [{ date: '06/02/27', payer: 'סבתא חנה בדויה', card4: '1111', expiry: '0130', amount: '220.00' }];
  const batchId = await uploadReport(ADMIN, { buffer: await makeSyntheticReport(rep), originalName: 'feb.pdf' });
  const rows = await q(pool, 'SELECT * FROM import_rows WHERE batch_id=$1 ORDER BY id', [batchId]);
  assert.ok(rows.every((r) => r.match_kind !== 'clear'), 'unknown relative at first');
  const jan = await one(pool, `SELECT id FROM charges WHERE apartment_id=$1 AND period='2027-01-01'`, [apt]);
  await decideRow(ADMIN, rows[0].id, { action: 'new', apartmentId: apt, allocations: [{ chargeId: jan.id, amount: 22000 }], remember: true });
  await refreshProposals(pool, batchId);
  const second = await one(pool, 'SELECT * FROM import_rows WHERE id=$1', [rows[1].id]);
  assert.equal(second.match_kind, 'clear');
  assert.equal(second.apartment_id, apt);
  assert.equal((await q(pool, `SELECT id FROM payer_aliases WHERE apartment_id=$1 AND removed_at IS NULL`, [apt])).length, 1);
  // remembering again is a no-op; a resident's own exact name is never saved as an alias
  const { rememberPayer } = await import('../src/services/imports.js');
  assert.equal(await rememberPayer(pool, ADMIN, apt, 'בדויה חנה סבתא', 'x'), 'known');
  assert.equal(await rememberPayer(pool, ADMIN, apt, 'זיכרון דוד', 'x'), 'known');
});

test('a name approved earlier (even without "remember") is recognised in the next report – and in other open reports', async () => {
  setToday('2027-05-01');
  const apt = await mkApartment('51', 'היסטוריה', { fee: 22000, dueDay: 5, start: '2027-03-01' });
  await runBilling('2027-05-01');
  const mk = async (from: string, to: string, date: string, name: string, payer = 'דודה רחל ממציאה') => {
    const rep = clone(FICTIONAL_OCTOBER);
    rep.periodFrom = from; rep.periodTo = to; rep.settlement = undefined; rep.credit = [];
    rep.bank = [{ date, payer, bank: '10', branch: '100', account: '7777', amount: '220.00' }];
    return uploadReport(ADMIN, { buffer: await makeSyntheticReport(rep), originalName: name });
  };
  const b1 = await mk('01/03/27', '31/03/27', '05/03/27', 'mar.pdf');
  const b2 = await mk('01/04/27', '30/04/27', '05/04/27', 'apr.pdf'); // uploaded before anything was approved
  const r1 = await one(pool, 'SELECT * FROM import_rows WHERE batch_id=$1', [b1]);
  assert.notEqual(r1.match_kind, 'clear');
  const mar = await one(pool, `SELECT id FROM charges WHERE apartment_id=$1 AND period='2027-03-01'`, [apt]);
  await decideRow(ADMIN, r1.id, { action: 'new', apartmentId: apt, allocations: [{ chargeId: mar.id, amount: 22000 }] }); // no remember
  await refreshProposals(pool);
  const r2 = await one(pool, 'SELECT * FROM import_rows WHERE batch_id=$1', [b2]);
  assert.equal(r2.match_kind, 'clear', 'the other open report updates too');
  assert.equal(r2.apartment_id, apt);
  const b3 = await mk('01/05/27', '31/05/27', '05/05/27', 'may.pdf');
  const r3 = await one(pool, 'SELECT * FROM import_rows WHERE batch_id=$1', [b3]);
  assert.equal(r3.match_kind, 'clear', 'a new report recognises the name immediately');

  const linkedPayer = 'משלם חיצוני בדוי';
  const linkedBatch = await mk('01/03/27', '31/03/27', '06/03/27', 'linked-mar.pdf', linkedPayer);
  const linkedRow = await one(pool, 'SELECT * FROM import_rows WHERE batch_id=$1', [linkedBatch]);
  assert.equal(linkedRow.apartment_id, null);
  const payment = await tx((c) => recordPayment(c, ADMIN, {
    apartmentId: apt, amount: 22000, paymentDate: '2027-03-06', source: 'manual', method: 'bank_transfer',
  }));
  await decideRow(ADMIN, linkedRow.id, { action: 'link', paymentId: payment!.paymentId });
  assert.equal((await one(pool, 'SELECT apartment_id FROM import_rows WHERE id=$1', [linkedRow.id])).apartment_id, apt);

  // Older linked rows may have been saved without an apartment ID.
  await q(pool, 'UPDATE import_rows SET apartment_id=NULL WHERE id=$1', [linkedRow.id]);
  const nextBatch = await mk('01/04/27', '30/04/27', '06/04/27', 'linked-apr.pdf', linkedPayer);
  const nextRow = await one(pool, 'SELECT * FROM import_rows WHERE batch_id=$1', [nextBatch]);
  assert.equal(nextRow.match_kind, 'clear');
  assert.equal(nextRow.apartment_id, apt);
});
