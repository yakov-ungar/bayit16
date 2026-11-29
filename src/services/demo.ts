/**
 * Fictional demo dataset. All names, emails and phone numbers are invented (example.test domain).
 * Refuses to run in production or on a database that already has apartments.
 */
import { pool, q, one, tx } from '../lib/db.js';
import { config, isProd } from '../lib/config.js';
import { hashPassword } from '../lib/passwords.js';
import { today, addMonths, monthStart, addDays, setToday } from '../lib/clock.js';
import { Actor } from '../lib/audit.js';
import { createApartment, addResident } from './apartments.js';
import { createCharge, createDebtPlan, recordPayment, suggestAllocation } from './ledger.js';
import { runBilling, createAssessment } from './billing.js';
import { saveContact, saveDocument, saveExpense, createPoll, setPollStatus, createTicket, respondTicket } from './community.js';
import { saveReminderSettings, DEFAULT_REMINDER } from './reminders.js';
import { uploadReport } from './imports.js';
import { makeSyntheticReport, FICTIONAL_OCTOBER } from '../importer/synthetic.js';
import { newDoc, rtl, toBuffer } from '../lib/hebpdf.js';

const FAMILIES: [string, string, string, 'manual' | 'automatic'][] = [
  ['1', 'דוגמני', 'אברהם דוגמני', 'automatic'], ['2', 'רוזן', 'אסתר רוזן', 'manual'], ['3', 'ברגר', 'רחל ברגר', 'manual'], ['4', 'כץ', 'משה כץ', 'automatic'],
  ['5', 'שטיין', 'יוסף שטיין', 'manual'], ['6', 'קליין', 'מרים קליין', 'automatic'], ['7', 'שפירא', 'שלום שפירא', 'manual'], ['8', 'פלוני', 'יוסף פלוני', 'automatic'],
  ['9', 'אלמוני', 'דוד אלמוני', 'automatic'], ['10', 'ניסיוני', 'יעקב ניסיוני', 'automatic'], ['11', 'שטרן', 'יהושע שטרן', 'manual'], ['12', 'בדויה', 'שרה לאה בדויה', 'automatic'],
];

/** Demo admin (ישראל). Demo mode only; override with DEMO_ADMIN_EMAIL / DEMO_ADMIN_PASSWORD. */
export const DEMO_ADMIN = {
  email: (process.env.DEMO_ADMIN_EMAIL || 'a0533185626@gmail.com').trim().toLowerCase(),
  password: process.env.DEMO_ADMIN_PASSWORD || '12345678',
  name: 'ישראל',
};

/** Creates or updates the demo admin and disables the old placeholder demo account. */
export async function upsertDemoAdmin() {
  if (isProd()) throw new Error('The demo admin is not available in production – use create-admin');
  const admin = await one(pool, `INSERT INTO admins (email, name, password_hash) VALUES ($1,$2,$3)
     ON CONFLICT (email) DO UPDATE SET password_hash=EXCLUDED.password_hash, name=EXCLUDED.name, disabled_at=NULL RETURNING id`,
    [DEMO_ADMIN.email, DEMO_ADMIN.name, hashPassword(DEMO_ADMIN.password)]);
  await q(pool, `UPDATE admins SET disabled_at=now() WHERE email='demo-admin@example.test' AND email<>$1 AND disabled_at IS NULL`, [DEMO_ADMIN.email]);
  return admin;
}

export async function seedDemo() {
  if (isProd()) throw new Error('Refusing to seed demo data in production');
  const existing = (await one(pool, 'SELECT count(*)::int n FROM apartments'))!.n;
  if (existing > 0) throw new Error('Database already has apartments – demo seed only runs on an empty database');
  const admin = await upsertDemoAdmin();
  const A: Actor = { type: 'admin', id: admin.id };
  await q(pool, `UPDATE building SET admin_phone='050-0000000', issuer_name='ועד הבית יהודה המכבי 16 ג׳ (הדגמה)', default_fee=10000, default_due_day=10 WHERE id=1`);

  const now = today();
  const start = addMonths(monthStart(now), -5);
  setToday(start); // build history month by month so automatic collections and plans look real
  const ids: Record<string, number> = {};
  for (const [num, fam, name, mode] of FAMILIES) {
    const fee = ['1', '4', '6', '8', '9', '10', '12'].includes(num) ? 10000 : 10000;
    ids[num] = await createApartment(A, { number: num, floor: String(Math.ceil(Number(num) / 4)), familyName: fam, billingStart: start, fee, dueDay: 10, mode });
    await addResident(A, ids[num], { fullName: name, email: `apt${num}@example.test`, phone: `050-00000${num.padStart(2, '0')}`, occupancyStart: '2020-01-01', historyFrom: null });
  }
  await addResident(A, ids['4'], { fullName: 'שרה כץ', email: 'apt4b@example.test', phone: '052-0000004', occupancyStart: '2020-01-01', historyFrom: null });
  // Katz: documented opening balance ₪1,000 rescheduled over 10 months with the automatic arrangement
  const debt = await tx((c) => createCharge(c, A, { apartmentId: ids['4'], kind: 'opening', description: 'חוב קודם (יתרת פתיחה)', amount: 100000, dueDate: addDays(start, -1), postedOn: addDays(start, -1), notes: 'לפי דף חשבון הוועד הקודם (נתון בדוי להדגמה)' }));
  await tx((c) => createDebtPlan(c, A, { apartmentId: ids['4'], chargeIds: [debt!], installmentAmount: 10000, firstDue: addDays(start, 9), collectionMode: 'automatic', title: 'הסדר חוב 10 תשלומים' }));
  // Shtern: old unpaid debt, no plan (overdue example)
  await tx((c) => createCharge(c, A, { apartmentId: ids['11'], kind: 'opening', description: 'חוב קודם (יתרת פתיחה)', amount: 45000, dueDate: addDays(start, -1), postedOn: addDays(start, -1), notes: 'נתון בדוי להדגמה' }));

  for (let i = 0; i <= 5; i++) {
    const m = addMonths(start, i);
    const d = i === 5 ? now : addDays(m, 14);
    setToday(d);
    await runBilling(d);
    if (i === 5) await createAssessment(A, { title: 'תיקון מעלית', purpose: 'החלפת מנוע דלת המעלית (בדוי)', amount: 15000, dueDate: addDays(now, 20), apartmentIds: Object.values(ids) });
    // manual payers pay most months (Berger pays late, Stein prepaid)
    for (const num of ['2', '3', '5', '7']) {
      if (num === '3' && i >= 4) continue;
      if (num === '5' && i > 0) continue;
      const amount = num === '5' ? 70000 : 10000;
      await tx(async (c) => {
        const s = await suggestAllocation(c, ids[num], amount, d);
        return recordPayment(c, A, { apartmentId: ids[num], amount, paymentDate: addDays(m, 11), method: num === '7' ? 'cash' : 'bank_transfer', source: 'manual', allocations: s.allocations, note: num === '5' ? 'מקדמה לחצי שנה' : null });
      });
    }
  }
  setToday(null);

  await saveContact(A, { name: 'שירות מעליות (בדוי)', role: 'שירות מעליות', phone: '03-0000001', emergency: true });
  await saveContact(A, { name: 'אינסטלטור (בדוי)', role: 'אינסטלטור', phone: '050-0000002', emergency: true });
  await saveContact(A, { name: 'מוקד עירוני', role: 'עירייה', phone: '106', emergency: true });
  await saveContact(A, { name: 'ישראל', role: 'ועד הבית', phone: '050-0000000' });
  const rules = newDoc(); rtl(rules, 'תקנון הבניין – מסמך לדוגמה', 555, 60, { size: 18, bold: true }); rtl(rules, 'מסמך בדוי להדגמת ספריית המסמכים.', 555, 100);
  await saveDocument(A, { title: 'תקנון הבניין (לדוגמה)', category: 'תקנון וטפסים', file: { buffer: await toBuffer(rules), originalName: 'takanon-demo.pdf' } });
  for (const [cat, sup, amt, day] of [['חשמל', 'חברת החשמל', 41200, 3], ['שירות מעליות', 'מעליות לדוגמה בע״מ', 35000, 5], ['בדיקת מעלית שבת', 'בודק מוסמך (בדוי)', 12000, 8], ['ניקיון', 'ניקיון הבניין (בדוי)', 60000, 1], ['גינון', 'גנן (בדוי)', 15000, 12]] as const) {
    const inv = newDoc(); rtl(inv, `חשבונית לדוגמה – ${sup}`, 555, 60, { size: 16, bold: true });
    await saveExpense(A, { date: addDays(monthStart(now), day - 1) > now ? addDays(addMonths(monthStart(now), -1), day - 1) : addDays(monthStart(now), day - 1), supplier: sup, category: cat, amount: amt, description: 'נתון בדוי', invoice: { buffer: await toBuffer(inv), originalName: 'invoice-demo.pdf' } });
  }
  const poll = await createPoll(A, { question: 'האם להתקין תאורת חיישן בחדר המדרגות?', description: 'הצבעה לדוגמה', deadline: new Date(Date.now() + 10 * 86400000).toISOString(), options: ['בעד', 'נגד', 'נמנע'] });
  await setPollStatus(A, poll, 'open');
  const resid = await one(pool, 'SELECT id FROM residents WHERE apartment_id=$1 LIMIT 1', [ids['7']]);
  const t = await createTicket(resid.id, ids['7'], { kind: 'fault', title: 'נורה שרופה בקומה 2', description: 'הנורה ליד המעלית לא דולקת (דוגמה).' });
  await respondTicket(A, t, 'in_progress', 'תודה, החשמלאי יגיע השבוע.');
  await saveReminderSettings(A, { ...DEFAULT_REMINDER, enabled: true });
  // A fictional provider report waiting for review
  await uploadReport(A, { buffer: await makeSyntheticReport(FICTIONAL_OCTOBER), originalName: 'tashlumet-demo-october.pdf' });

  console.log('Demo data created (fictional).');
  console.log(`Admin login: ${DEMO_ADMIN.email}  password: ${DEMO_ADMIN.password}`);
  console.log('Resident login example: name "משה כץ", address "יהודה המכבי 16", door 4 → link appears in /admin/dev-mailbox');
  console.log(`Base URL: ${config.baseUrl}`);
}
