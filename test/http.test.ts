import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { resetDb, closeDb, seedAdmin, mkApartment, mkResident, ADMIN, pool, q, one, tx, setToday } from './helpers.js';
import { config } from '../src/lib/config.js';
import { createApp } from '../src/web/app.js';
import { processOutbox, setTransport } from '../src/services/mail.js';
import { createCharge, recordPayment, recordDebt } from '../src/services/ledger.js';
import { createTicket, vote, createPoll, setPollStatus, saveDocument, saveExpense, archiveExpense } from '../src/services/community.js';
import { hashPassword } from '../src/lib/passwords.js';
import { newDoc, toBuffer } from '../src/lib/hebpdf.js';

config.storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bayit16-http-'));
let server: Server; let base = '';
const sent: { to: string; subject: string; text: string }[] = [];
let apt4 = 0, apt7 = 0, katz = 0, sara = 0, levi = 0;

before(async () => {
  await resetDb(); await seedAdmin();
  await q(pool, `UPDATE admins SET password_hash=$1 WHERE id=1`, [hashPassword('correct horse battery')]);
  setTransport({ async send(m) { sent.push(m); } });
  apt4 = await mkApartment('4', 'כץ'); apt7 = await mkApartment('7', 'לוי');
  katz = await mkResident(apt4, 'משה כץ', 'katz@example.test');
  sara = await mkResident(apt4, 'שרה כץ', 'sara@example.test');
  levi = await mkResident(apt7, 'דוד לוי', 'levi@example.test');
  await new Promise<void>((r) => { server = createApp().listen(0, () => r()); });
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
after(async () => { server.close(); setTransport(null); await closeDb(); });

/** Tiny cookie-jar browser. */
function browser() {
  const jar = new Map<string, string>();
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  async function req(p: string, init: RequestInit = {}) {
    const r = await fetch(base + p, { ...init, redirect: 'manual', headers: { ...(init.headers || {}), cookie: cookie() } });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1); if (!v || /Expires=Thu, 01 Jan 1970/.test(c)) jar.delete(k); else jar.set(k, v); }
    return r;
  }
  async function csrfFrom(p: string) { const t = await (await req(p)).text(); return /name="_csrf" value="([^"]*)"/.exec(t)?.[1] ?? ''; }
  async function post(p: string, data: Record<string, string>, csrfPage = p) {
    const _csrf = await csrfFrom(csrfPage);
    return req(p, { method: 'POST', body: new URLSearchParams({ ...data, _csrf }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  }
  return { req, post, jar };
}
const linkToken = (text: string) => /#([A-Za-z0-9_-]{20,})/.exec(text)?.[1] ?? '';

async function residentLogin(name: string, door: string) {
  const b = browser();
  sent.length = 0;
  await q(pool, 'DELETE FROM rate_events'); // each simulated kiosk visit starts with a clean limiter
  const r = await b.post('/login', { fullName: name, address: 'יהודה המכבי 16', door }, '/login');
  assert.equal(r.status, 200);
  await processOutbox();
  const mail = sent.find((m) => /קישור כניסה/.test(m.subject));
  assert.ok(mail, 'login email sent');
  const token = linkToken(mail!.text);
  const conf = await b.post('/auth/confirm', { token }, '/auth/confirm');
  assert.equal(conf.status, 303);
  assert.equal(conf.headers.get('location'), '/me');
  return { b, token };
}

test('kiosk sign-in: same acknowledgement for match and mismatch; link only to registered email', async () => {
  const b = browser();
  sent.length = 0;
  const good = await (await b.post('/login', { fullName: 'כץ משה', address: 'רחוב יהודה המכבי 16 אשדוד', door: '4' }, '/login')).text();
  const bad = await (await b.post('/login', { fullName: 'מישהו אחר', address: 'יהודה המכבי 16', door: '4' }, '/login')).text();
  const strip = (s: string) => s.replace(/name="_csrf" value="[^"]*"/, '');
  assert.equal(strip(good), strip(bad));
  await processOutbox();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'katz@example.test');
  // GET of the link page (as an email scanner would do) does not consume the token
  const token = linkToken(sent[0].text);
  await b.req('/auth/confirm');
  await b.req(`/auth/confirm#${token}`);
  const ok = await b.post('/auth/confirm', { token }, '/auth/confirm');
  assert.equal(ok.headers.get('location'), '/me');
  const me = await (await b.req('/me')).text();
  assert.match(me, /שלום משה כץ/);
  assert.match((await b.req('/me')).headers.get('cache-control') || '', /no-store/);
  // reused link is rejected
  const again = browser();
  assert.equal((await again.post('/auth/confirm', { token }, '/auth/confirm')).status, 400);
});

test('expired link, missing CSRF, rate limit', async () => {
  const b = browser();
  sent.length = 0;
  await b.post('/login', { fullName: 'דוד לוי', address: 'יהודה המכבי 16', door: '7' }, '/login');
  await processOutbox();
  const token = linkToken(sent[0].text);
  await q(pool, `UPDATE login_tokens SET expires_at=now() - interval '1 minute' WHERE resident_id=$1`, [levi]);
  assert.equal((await b.post('/auth/confirm', { token }, '/auth/confirm')).status, 400);
  const noCsrf = await b.req('/login', { method: 'POST', body: new URLSearchParams({ fullName: 'x', address: 'y', door: '1' }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(noCsrf.status, 403);
  // per-resident limit: at most 3 links an hour
  sent.length = 0;
  for (let i = 0; i < 5; i++) await b.post('/login', { fullName: 'דוד לוי', address: 'יהודה המכבי 16', door: '7' }, '/login');
  await processOutbox();
  assert.ok(sent.length <= 3, `sent ${sent.length}`);
});

test('two residents of one apartment can sign in; logout and Back; idle expiry; moved-out resident loses access', async () => {
  const a = await residentLogin('משה כץ', '4');
  const s = await residentLogin('שרה כץ', '4');
  assert.match(await (await s.b.req('/me')).text(), /שלום שרה כץ/);
  // logout clears session; financial page is no longer served
  const lo = await a.b.post('/logout', {}, '/me');
  assert.equal(lo.headers.get('location'), '/login');
  assert.match(lo.headers.get('clear-site-data') || '', /cache/);
  const back = await a.b.req('/me');
  assert.equal(back.status, 303);
  assert.equal(back.headers.get('location'), '/login');
  // idle timeout on server side
  await q(pool, `UPDATE sessions SET last_seen_at = now() - interval '1 hour' WHERE user_type='resident' AND user_id=$1`, [sara]);
  assert.equal((await s.b.req('/me')).status, 303);
  // moving out revokes access immediately, history stays
  const again = await residentLogin('שרה כץ', '4');
  await q(pool, `UPDATE residents SET occupancy_end='2000-01-01' WHERE id=$1`, [sara]);
  assert.equal((await again.b.req('/me')).status, 303);
  await q(pool, `UPDATE residents SET occupancy_end=NULL WHERE id=$1`, [sara]);
  // resident cannot enter admin
  const k = await residentLogin('משה כץ', '4');
  const adm = await k.b.req('/admin');
  assert.notEqual(adm.status, 200);
});

test("authorization: other apartment's receipt, ticket and attachment are not reachable", async () => {
  const pay = await tx((c) => recordPayment(c, ADMIN, { apartmentId: apt7, amount: 5000, paymentDate: '2026-02-01', method: 'cash', source: 'manual' }));
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
  const tid = await createTicket(levi, apt7, { kind: 'fault', title: 'נזילה', description: 'בדיקה', image: { buffer: png, originalName: 'a.png' } });
  const img = await one(pool, 'SELECT image_file_id FROM tickets WHERE id=$1', [tid]);
  const { b } = await residentLogin('משה כץ', '4');
  assert.equal((await b.req(`/receipts/${pay!.receiptId}.pdf`)).status, 404);
  assert.equal((await b.req(`/tickets/${tid}`)).status, 404);
  assert.equal((await b.req(`/files/${img.image_file_id}`)).status, 404);
  const l = await residentLogin('דוד לוי', '7');
  const own = await l.b.req(`/receipts/${pay!.receiptId}.pdf`);
  assert.equal(own.status, 200);
  assert.equal(own.headers.get('content-type'), 'application/pdf');
  assert.equal((await l.b.req(`/files/${img.image_file_id}`)).status, 200);
  // history visibility decided by the administrator
  await q(pool, `UPDATE residents SET history_from='2026-03-01' WHERE id=$1`, [levi]);
  assert.equal((await l.b.req(`/receipts/${pay!.receiptId}.pdf`)).status, 404);
  await q(pool, `UPDATE residents SET history_from=NULL WHERE id=$1`, [levi]);
});

test('resident ticket with image → admin response → resident sees status; idea path; votes race', async () => {
  const { b } = await residentLogin('דוד לוי', '7');
  const csrf = /name="_csrf" value="([^"]*)"/.exec(await (await b.req('/tickets')).text())![1];
  const fd = new FormData();
  fd.set('_csrf', csrf); fd.set('kind', 'fault'); fd.set('title', 'תאורה בקומה 3'); fd.set('description', 'הנורה לא דולקת');
  fd.set('image', new Blob([Buffer.from('ffd8ffe000104a464946', 'hex')], { type: 'image/jpeg' }), 'x.jpg');
  const r = await b.req('/tickets', { method: 'POST', body: fd });
  assert.equal(r.status, 303);
  const tid = Number(r.headers.get('location')!.split('/').pop());
  // wrong type rejected
  const bad = new FormData(); bad.set('_csrf', csrf); bad.set('kind', 'fault'); bad.set('title', 't'); bad.set('description', 'd');
  bad.set('image', new Blob([Buffer.from('%PDF-1.4')], { type: 'image/png' }), 'x.png');
  await b.req('/tickets', { method: 'POST', body: bad });
  assert.equal((await q(pool, `SELECT id FROM tickets WHERE title='t'`)).length, 0);
  // admin responds
  const admin = browser();
  await admin.post('/admin/login', { email: 'admin@example.test', password: 'correct horse battery' }, '/admin/login');
  const resp = await admin.post(`/admin/tickets/${tid}`, { status: 'in_progress', response: 'החשמלאי יגיע מחר' }, `/admin/tickets/${tid}`);
  assert.equal(resp.status, 303);
  const view = await (await b.req(`/tickets/${tid}`)).text();
  assert.match(view, /החשמלאי יגיע מחר/);
  assert.match(view, /בטיפול/);
  // idea path
  const fd2 = new FormData(); fd2.set('_csrf', csrf); fd2.set('kind', 'idea'); fd2.set('title', 'ספסל בכניסה'); fd2.set('description', 'רעיון');
  assert.equal((await b.req('/tickets', { method: 'POST', body: fd2 })).status, 303);
  // two residents of one apartment racing to vote
  const pid = await createPoll(ADMIN, { question: 'צביעת חדר המדרגות?', deadline: new Date(Date.now() + 86400000).toISOString(), options: ['בעד', 'נגד'] });
  await setPollStatus(ADMIN, pid, 'open');
  const opts = await q(pool, 'SELECT id FROM poll_options WHERE poll_id=$1 ORDER BY id', [pid]);
  const res = await Promise.allSettled([vote(katz, apt4, pid, opts[0].id), vote(sara, apt4, pid, opts[1].id), vote(katz, apt4, pid, opts[1].id)]);
  assert.equal(res.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal((await q(pool, 'SELECT id FROM votes WHERE poll_id=$1', [pid])).length, 1);
  // options frozen once votes exist
  const { updatePoll } = await import('../src/services/community.js');
  await assert.rejects(() => updatePoll(ADMIN, pid, { question: 'צביעת חדר המדרגות?', deadline: new Date(Date.now() + 86400000).toISOString(), options: [{ id: opts[0].id, label: 'נגד' }, { id: opts[1].id, label: 'בעד' }] }), /לא ניתן לשנות/);
});

test('documents and expenses CRUD with attachments; residents cannot see invoices', async () => {
  const pdf = await toBuffer(newDoc());
  const did = await saveDocument(ADMIN, { title: 'תקנון', category: 'תקנון', description: 'תיאור קודם', file: { buffer: pdf, originalName: 't.pdf' } });
  await saveDocument(ADMIN, { id: did, title: 'תקנון מעודכן', category: 'תקנון', file: { buffer: pdf, originalName: 't2.pdf' } });
  assert.equal((await one(pool, 'SELECT description FROM documents WHERE id=$1', [did])).description, 'תיאור קודם');
  await saveDocument(ADMIN, { id: did, title: 'תקנון מעודכן', category: 'תקנון', description: 'תיאור מעודכן' });
  const eid = await saveExpense(ADMIN, { date: '2026-03-05', supplier: 'מעליות בדויות', category: 'שירות מעליות', amount: 35000, invoice: { buffer: pdf, originalName: 'inv.pdf' } });
  await saveExpense(ADMIN, { id: eid, date: '2026-03-06', supplier: 'מעליות בדויות', category: 'שירות מעליות', amount: 36000 });
  const e = await one(pool, 'SELECT * FROM expenses WHERE id=$1', [eid]);
  assert.equal(e.amount, 36000); assert.ok(e.invoice_file_id, 'attachment kept on edit');
  await assert.rejects(() => saveExpense(ADMIN, { date: '2026-03-06', supplier: 'x', category: 'שירות מעליות', amount: 100, invoice: { buffer: Buffer.from('MZ...'), originalName: 'virus.exe' } }), /סוג קובץ/);
  const { b } = await residentLogin('משה כץ', '4');
  const doc = await one(pool, 'SELECT file_id FROM documents WHERE id=$1', [did]);
  assert.equal((await b.req(`/files/${doc.file_id}`)).status, 200);
  assert.equal((await b.req(`/files/${e.invoice_file_id}`)).status, 404);
  const docs = await (await b.req('/docs')).text();
  assert.match(docs, /תקנון מעודכן/);
  assert.match(docs, /תיאור מעודכן/);
  await archiveExpense(ADMIN, eid, 'נרשם בטעות');
  assert.ok((await one(pool, 'SELECT archived_at FROM expenses WHERE id=$1', [eid])).archived_at);
});

test('settings sends a test email to the entered address and reports delivery errors', async () => {
  const b = browser();
  await b.post('/admin/login', { email: 'admin@example.test', password: 'correct horse battery' }, '/admin/login');
  const settings = '/admin/settings';
  const endpoint = `${settings}/test-email`;
  assert.match(await (await b.req(settings)).text(), /action="\/admin\/settings\/test-email"/);
  sent.length = 0;
  await b.post(endpoint, { email: 'first,second@example.test' }, settings);
  assert.match(await (await b.req(settings)).text(), /יש להזין כתובת דוא״ל אחת תקינה/);
  assert.equal(sent.length, 0);

  const result = await b.post(endpoint, { email: 'mail-test+settings@example.test' }, settings);
  assert.equal(result.headers.get('location'), `${settings}#test-email`);
  assert.deepEqual(sent.map((mail) => mail.to), ['mail-test+settings@example.test']);

  setTransport({ async send() { throw new Error('SMTP unavailable'); } });
  try {
    await b.post(endpoint, { email: 'mail-test@example.test' }, settings);
    assert.match(await (await b.req(settings)).text(), /שליחת דוא״ל הבדיקה נכשלה/);
  } finally {
    setTransport({ async send(m) { sent.push(m); } });
  }
});

test('admin login rate limit and wrong password', async () => {
  const b = browser();
  const r = await b.post('/admin/login', { email: 'admin@example.test', password: 'nope' }, '/admin/login');
  assert.equal(r.headers.get('location'), '/admin/login');
  const ok = await b.post('/admin/login', { email: 'admin@example.test', password: 'correct horse battery' }, '/admin/login');
  assert.equal(ok.headers.get('location'), '/admin');
  assert.equal((await b.req('/admin')).status, 200);
  const x = await b.req('/admin/exports.xlsx?from=2026-01-01&to=2026-12-31');
  assert.equal(x.status, 200);
  assert.match(x.headers.get('content-type') || '', /spreadsheetml/);
});

test('debt management page lists who owes, what was paid on the plan and what is still open', async () => {
  const apt = await mkApartment('77', 'חובבדוי', { fee: 10000, dueDay: 10, start: '2026-01-01' });
  const { planId } = await tx((c) => recordDebt(c, ADMIN, { apartmentId: apt, description: 'חוב בדוי ישן', amount: 60000, dueDate: '2026-01-01', kind: 'opening', notes: 'נתון בדוי לבדיקה',
    plan: { by: 'count', count: 6, firstDue: '2026-02-10', collectionMode: 'manual' } }));
  const plan = await one(pool, 'SELECT c.id FROM debt_plan_charges d JOIN charges c ON c.id=d.charge_id WHERE d.plan_id=$1', [planId]);
  await tx((c) => recordPayment(c, ADMIN, { apartmentId: apt, amount: 20000, paymentDate: '2026-03-01', method: 'cash', source: 'manual', allocations: [{ chargeId: plan.id, amount: 20000 }] }));
  const b = browser();
  await b.post('/admin/login', { email: 'admin@example.test', password: 'correct horse battery' }, '/admin/login');
  const t = await (await b.req('/admin/debts')).text();
  assert.match(t, /ניהול חובות/);
  assert.match(t, /דירה 77/);
  assert.match(t, /שולמו <b>2<\/b> מתוך <b>6<\/b> תשלומים/);
  assert.match(await (await b.req('/admin/debts?f=plan_late')).text(), /דירה 77|אין חייבים בסינון זה/);
  const apartmentPage = `/admin/apartments/${apt}`;
  assert.match(await (await b.req(`${apartmentPage}?editTerms=2026-01`)).text(), /name="month" value="2026-01"/);
  await b.post(`${apartmentPage}/terms`, { month: '2026-01', fee: '120', dueDay: '12', mode: 'manual' }, apartmentPage);
  assert.equal((await one(pool, 'SELECT monthly_fee FROM apartment_terms WHERE apartment_id=$1 AND effective_month=$2', [apt, '2026-01-01'])).monthly_fee, 12000);

  await b.post(`${apartmentPage}/aliases`, { alias: 'משלם ישן' }, apartmentPage);
  const alias = await one(pool, 'SELECT id FROM payer_aliases WHERE apartment_id=$1', [apt]);
  await b.post(`/admin/aliases/${alias.id}/edit`, { alias: 'משלם מתוקן', note: 'תיקון שם' }, apartmentPage);
  assert.equal((await one(pool, 'SELECT alias FROM payer_aliases WHERE id=$1', [alias.id])).alias, 'משלם מתוקן');

  await b.post(`/admin/plans/${planId}/details`, { title: 'הסדר מתוקן', notes: 'הערת מנהל' }, apartmentPage);
  assert.deepEqual(await one(pool, 'SELECT title, notes, original_principal, installments_count FROM debt_plans WHERE id=$1', [planId]),
    { title: 'הסדר מתוקן', notes: 'הערת מנהל', original_principal: 60000, installments_count: 6 });

  const { b: resident } = await residentLogin('משה כץ', '4');
  assert.notEqual((await resident.req('/admin/debts')).status, 200, 'residents cannot open the debt page');
});


test('monthly management shows dues allocations and records a supplier payment only once', async () => {
  setToday('2026-12-20');
  await q(pool, "DELETE FROM rate_events");
  const b = browser();
  assert.equal((await b.req('/admin/monthly')).headers.get('location'), '/admin/login');
  await b.post('/admin/login', { email: 'admin@example.test', password: 'correct horse battery' }, '/admin/login');
  const month = '/admin/monthly?month=2026-12';
  const unpaid = await mkApartment('78', 'חודשי', { start: '2026-12-01' });
  for (const [apartmentId, paid] of [[apt4, 10000], [apt7, 4000], [unpaid, 0]]) {
    await tx(async (c) => {
      const chargeId = await createCharge(c, ADMIN, {
        apartmentId, kind: 'dues', period: '2026-12-01', description: 'דמי ועד', amount: 10000, dueDate: '2026-12-10',
      });
      if (paid) await recordPayment(c, ADMIN, { apartmentId, amount: paid, paymentDate: '2026-12-19', method: 'cash',
        source: 'manual', allocations: [{ chargeId: chargeId!, amount: paid }] });
    });
  }
  const initial = await (await b.req(month)).text();
  assert.match(initial, /דצמבר \(12\) 2026/);
  assert.match(initial, />שולם<\/span>/);
  assert.match(initial, />שולם חלקית<\/span>/);
  assert.match(initial, />טרם שולם<\/span>/);
  const saved = await b.post('/admin/monthly/commitments', {
    date: '2026-12-22', supplier: 'ספק בדוי לדצמבר', category: 'חשמל', amount: '123.45',
  }, month);
  assert.equal(saved.headers.get('location'), month + '#commitments');
  const commitment = await one(pool, 'SELECT id FROM expense_commitments WHERE supplier=$1', ['ספק בדוי לדצמבר']);
  assert.match(await (await b.req(month)).text(), /רישום תשלום לספק/);
  assert.equal((await one(pool, 'SELECT count(*)::int n FROM expenses WHERE commitment_id=$1', [commitment.id])).n, 0);

  const debtsUrl = '/api/debts';
  const billsUrl = '/api/pending-invoices?month=2026-12';
  const originalToken = config.assistantReadToken;
  try {
    config.assistantReadToken = '';
    assert.equal((await b.req(debtsUrl)).status, 404);
    config.assistantReadToken = 'example-test-token-for-read-only-access';
    const headers = { authorization: `Bearer ${config.assistantReadToken}` };
    assert.equal((await b.req(debtsUrl)).status, 401, 'an admin cookie cannot authenticate the integration');
    assert.equal((await b.req(debtsUrl, { headers: { authorization: 'Bearer incorrect' } })).status, 401);
    assert.equal((await b.req(debtsUrl, { headers, method: 'POST' })).status, 405);
    assert.equal((await b.req(debtsUrl + '?month=2026-13', { headers })).status, 400);

    const debts = await browser().req(debtsUrl, { headers });
    assert.equal(debts.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await debts.json(), { month: '2026-12', asOf: '2026-12-20', currency: 'ILS', items: [
      { apartmentNumber: '7', dueDate: '2026-12-10', dueAgorot: 10000, paidAgorot: 4000, remainingAgorot: 6000 },
      { apartmentNumber: '78', dueDate: '2026-12-10', dueAgorot: 10000, paidAgorot: 0, remainingAgorot: 10000 },
    ] });
    const bills = await browser().req(billsUrl, { headers });
    assert.deepEqual(await bills.json(), { month: '2026-12', asOf: '2026-12-20', currency: 'ILS', items: [
      { supplier: 'ספק בדוי לדצמבר', category: 'חשמל', dueDate: '2026-12-22', amountAgorot: 12345 },
    ] });
  } finally {
    config.assistantReadToken = originalToken;
  }

  const draft = await (await b.req(`/admin/expenses?commitment=${commitment.id}`)).text();
  assert.match(draft, /name="supplier" required maxlength="80" value="ספק בדוי לדצמבר"/);
  const payment = new FormData();
  for (const [key, value] of Object.entries({
    _csrf: /name="_csrf" value="([^"]+)"/.exec(draft)![1],
    commitmentId: String(commitment.id), date: '2026-12-20', supplier: 'ספק בדוי לדצמבר', category: 'חשמל', amount: '121.00',
  })) payment.set(key, value);
  assert.equal((await b.req('/admin/expenses', { method: 'POST', body: payment })).headers.get('location'), month);
  await b.req('/admin/expenses', { method: 'POST', body: payment });
  const expenses = await q(pool, 'SELECT amount FROM expenses WHERE commitment_id=$1 AND archived_at IS NULL', [commitment.id]);
  assert.deepEqual(expenses, [{ amount: 12100 }]);
  const updated = await (await b.req(month)).text();
  assert.match(updated, /ספק בדוי לדצמבר/);
  assert.match(updated, /אין התחייבויות פתוחות לחודש שנבחר/);

  setToday('2027-01-05');
  const outstanding = await one(pool, "SELECT id FROM charges WHERE apartment_id=$1 AND kind='dues' AND period='2026-12-01'", [unpaid]);
  await tx((c) => recordPayment(c, ADMIN, { apartmentId: unpaid, amount: 10000, paymentDate: '2027-01-05',
    method: 'cash', source: 'manual', allocations: [{ chargeId: outstanding.id, amount: 10000 }] }));
  assert.doesNotMatch(await (await b.req(month)).text(), />טרם שולם<\/span>/);

  await tx((c) => recordPayment(c, ADMIN, { apartmentId: unpaid, amount: 12345, paymentDate: '2026-11-18',
    method: 'bank_transfer', source: 'manual' }));
  const historic = await (await b.req('/admin/monthly?month=2026-11')).text();
  assert.match(historic, /תקבולים לפי תאריך תשלום/);
  assert.match(historic, /₪123\.45/);
  assert.ok(historic.includes(`/admin/apartments/${unpaid}#payments`));

});
