import ExcelJS from 'exceljs';
import { pool, q, one, Db } from '../lib/db.js';
import { monthStart, monthEnd, today as todayFn } from '../lib/clock.js';
import { apartmentStatus } from './ledger.js';

/** Running balance based on recorded collections and expenses through the dashboard date. */
export async function recordedBalance(db: Db, asOf: string) {
  const totals = (await one<{ collected: number; spent: number }>(db, `SELECT
    (SELECT COALESCE(sum(amount), 0)::bigint FROM payments
      WHERE payment_date <= $1 AND (canceled_on IS NULL OR canceled_on > $1)) AS collected,
    (SELECT COALESCE(sum(amount), 0)::bigint FROM expenses
      WHERE expense_date <= $1 AND archived_at IS NULL) AS spent`, [asOf]))!;
  const collected = Number(totals.collected), spent = Number(totals.spent);
  return { collected, spent, remaining: collected - spent };
}

/** Monthly dashboard numbers. Gross = money credited to residents (by payment date); net cash comes from settlements. */
export async function monthSummary(db: Db, month: string) {
  const from = monthStart(month), to = monthEnd(month);
  const asOf = to < todayFn() ? to : todayFn();
  const gross = (await one(db, `SELECT COALESCE(sum(amount),0)::bigint s, count(*)::int n FROM payments WHERE payment_date BETWEEN $1 AND $2 AND (canceled_on IS NULL OR canceled_on > $3)`, [from, to, asOf]))!;
  const bySource = await q(db, `SELECT source, COALESCE(sum(amount),0)::bigint s FROM payments WHERE payment_date BETWEEN $1 AND $2 AND (canceled_on IS NULL OR canceled_on > $3) GROUP BY source`, [from, to, asOf]);
  const exp = (await one(db, `SELECT COALESCE(sum(amount),0)::bigint s FROM expenses WHERE expense_date BETWEEN $1 AND $2 AND archived_at IS NULL`, [from, to]))!;
  const apts = await q(db, 'SELECT id, number, family_name FROM apartments WHERE archived_at IS NULL ORDER BY length(number), number');
  const rows = [];
  let overdueTotal = 0, overdueCount = 0, currentCount = 0, planCurrent = 0, creditTotal = 0;
  for (const a of apts) {
    const s = await apartmentStatus(db, a.id, asOf);
    const special = (await one(db, `SELECT COALESCE(sum(c.amount - COALESCE((SELECT sum(x.amount) FROM allocations x WHERE x.charge_id=c.id AND x.posted_on <= $2 AND (x.reversed_on IS NULL OR x.reversed_on > $2)),0)),0)::bigint s
        FROM charges c WHERE c.apartment_id=$1 AND c.kind='special' AND c.posted_on <= $2 AND (c.voided_on IS NULL OR c.voided_on > $2)`, [a.id, asOf]))!.s;
    const paidMonth = (await one(db, `SELECT COALESCE(sum(amount),0)::bigint s FROM payments WHERE apartment_id=$1 AND payment_date BETWEEN $2 AND $3 AND (canceled_on IS NULL OR canceled_on > $4)`, [a.id, from, to, asOf]))!.s;
    const mode = (await one(db, `SELECT collection_mode FROM apartment_terms WHERE apartment_id=$1 AND effective_month <= $2 ORDER BY effective_month DESC LIMIT 1`, [a.id, from]))?.collection_mode;
    overdueTotal += s.overdue; creditTotal += s.credit;
    if (s.overdue > 0) overdueCount++; else currentCount++;
    if (s.plan && !s.plan.completed && s.plan.overdue === 0) planCurrent++;
    rows.push({ ...a, status: s, special: Number(special), paidMonth: Number(paidMonth), mode });
  }
  return { from, to, asOf, gross: Number(gross.s), paymentsCount: gross.n, bySource, expenses: Number(exp.s), overdueTotal, overdueCount, currentCount, planCurrent, creditTotal, apartments: rows };
}

const SAFE = /^[=+\-@\t\r]/;
/** Prevent spreadsheet formula injection for any text that came from users or reports. */
export const safeText = (v: unknown) => { const s = v === null || v === undefined ? '' : String(v); return SAFE.test(s) ? `'${s}` : s; };
const ils = (agorot: number | null | undefined) => (agorot === null || agorot === undefined ? null : Math.round(Number(agorot)) / 100);
const dt = (d: string | null | undefined) => (d ? new Date(`${String(d).slice(0, 10)}T00:00:00Z`) : null);
const MONEY = '[$₪-he-IL] #,##0.00;[Red]-[$₪-he-IL] #,##0.00';

function sheet(wb: ExcelJS.Workbook, name: string, cols: { header: string; key: string; width?: number; type?: 'money' | 'date' | 'text' | 'int' }[], rows: Record<string, unknown>[]) {
  const ws = wb.addWorksheet(name, { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] });
  ws.columns = cols.map((c) => ({ header: c.header, key: c.key, width: c.width ?? (c.type === 'money' ? 14 : c.type === 'date' ? 12 : 22) }));
  for (const r of rows) {
    const out: Record<string, unknown> = {};
    for (const c of cols) {
      const v = r[c.key];
      out[c.key] = c.type === 'money' ? ils(v as number) : c.type === 'date' ? dt(v as string) : c.type === 'int' ? v : safeText(v);
    }
    ws.addRow(out);
  }
  cols.forEach((c, i) => {
    const col = ws.getColumn(i + 1);
    if (c.type === 'money') col.numFmt = MONEY;
    if (c.type === 'date') col.numFmt = 'dd/mm/yyyy';
  });
  ws.getRow(1).font = { bold: true };
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
  return ws;
}

export async function buildWorkbook(from: string, to: string): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'בית 16'; wb.created = new Date();
  const asOf = to < todayFn() ? to : todayFn();
  const pay = await q(pool, `SELECT p.*, a.number, r.number AS receipt_number FROM payments p JOIN apartments a ON a.id=p.apartment_id LEFT JOIN receipts r ON r.payment_id=p.id
      WHERE p.payment_date BETWEEN $1 AND $2 ORDER BY p.payment_date, p.id`, [from, to]);
  const activeGross = pay.filter((p) => p.status === 'active').reduce((s, p) => s + Number(p.amount), 0);
  const exp = await q(pool, `SELECT * FROM expenses WHERE expense_date BETWEEN $1 AND $2 AND archived_at IS NULL ORDER BY expense_date, id`, [from, to]);
  const expTotal = exp.reduce((s, e) => s + Number(e.amount), 0);
  const settlements = await q(pool, `SELECT l.*, b.id AS batch_id FROM import_settlement_lines l JOIN import_batches b ON b.id=l.batch_id WHERE l.line_date BETWEEN $1 AND $2 ORDER BY l.line_date, l.id`, [from, to]);
  const netCash = settlements.reduce((s, l) => s + Number(l.amount_ils), 0);

  sheet(wb, 'סיכום', [{ header: 'נושא', key: 'k', width: 46 }, { header: 'ערך', key: 'v', type: 'money' }, { header: 'הסבר', key: 'h', width: 70 }], [
    { k: `תקופה ${from} – ${to}`, v: null, h: 'תאריכים לפי שעון ישראל' },
    { k: 'גבייה ברוטו (תשלומים פעילים לפי תאריך תשלום)', v: activeGross, h: 'כל הכסף שנזקף לזכות הדירות. עמלות ספק אינן מפחיתות את זיכוי הדייר.' },
    { k: 'זיכוי נטו מחברת הגבייה (לפי תאריך זיכוי)', v: netCash, h: 'ברוטו פחות עמלות כפי שהופיע בדוח הזיכוי. מועד הזיכוי שונה מתקופת הגבייה.' },
    { k: 'הוצאות', v: expTotal, h: 'הוצאות פעילות לפי תאריך הוצאה' },
    { k: 'יתרה בפיגור (נכון לסוף התקופה)', v: null, h: 'ראו גיליון "מצב דירות"' },
  ]);
  const apts = await q(pool, 'SELECT id, number, family_name FROM apartments WHERE archived_at IS NULL ORDER BY length(number), number');
  const status = [];
  for (const a of apts) {
    const s = await apartmentStatus(pool, a.id, asOf);
    status.push({ number: a.number, family: a.family_name, overdue: s.overdue, dueToday: s.dueToday, upcoming: s.upcoming, planFuture: s.planFuture, credit: s.credit,
      planRemaining: s.plan?.remainingPrincipal ?? null, state: s.overdue > 0 ? 'בפיגור' : s.plan && !s.plan.completed ? 'עומד בהסדר' : 'מעודכן' });
  }
  sheet(wb, 'מצב דירות', [{ header: 'דירה', key: 'number', width: 8 }, { header: 'משפחה', key: 'family' }, { header: 'מצב', key: 'state', width: 14 },
    { header: 'בפיגור', key: 'overdue', type: 'money' }, { header: 'לתשלום היום', key: 'dueToday', type: 'money' }, { header: 'חיובים עתידיים', key: 'upcoming', type: 'money' },
    { header: 'תשלומי הסדר עתידיים', key: 'planFuture', type: 'money' }, { header: 'יתרת קרן בהסדר', key: 'planRemaining', type: 'money' }, { header: 'זכות לא משויכת', key: 'credit', type: 'money' }], status);
  const charges = await q(pool, `SELECT c.*, a.number, c.amount - COALESCE((SELECT sum(x.amount) FROM allocations x WHERE x.charge_id=c.id AND x.reversed_at IS NULL),0) AS open
      FROM charges c JOIN apartments a ON a.id=c.apartment_id WHERE c.due_date BETWEEN $1 AND $2 ORDER BY c.due_date, a.number`, [from, to]);
  sheet(wb, 'חיובים', [{ header: 'מס׳', key: 'id', type: 'int', width: 8 }, { header: 'דירה', key: 'number', width: 8 }, { header: 'סוג', key: 'kind', width: 12 }, { header: 'תיאור', key: 'description', width: 30 },
    { header: 'מועד', key: 'due_date', type: 'date' }, { header: 'סכום', key: 'amount', type: 'money' }, { header: 'פתוח', key: 'open', type: 'money' }, { header: 'בוטל', key: 'void_reason' }],
    charges.map((c) => ({ ...c, kind: ({ dues: 'דמי ועד', special: 'חיוב מיוחד', opening: 'יתרת פתיחה', other: 'אחר' } as any)[c.kind], open: c.voided_at ? 0 : c.open })));
  sheet(wb, 'תשלומים', [{ header: 'מס׳', key: 'id', type: 'int', width: 8 }, { header: 'דירה', key: 'number', width: 8 }, { header: 'תאריך תשלום', key: 'payment_date', type: 'date' },
    { header: 'סכום', key: 'amount', type: 'money' }, { header: 'מקור', key: 'source', width: 12 }, { header: 'אמצעי', key: 'method', width: 14 }, { header: 'משלם', key: 'payer_name' },
    { header: 'מצב', key: 'st', width: 10 }, { header: 'סיבת ביטול', key: 'cancel_reason' }, { header: 'קבלה', key: 'receipt_number', type: 'int', width: 10 }, { header: 'אסמכתה', key: 'reference', width: 30 }],
    pay.map((p) => ({ ...p, st: p.status === 'active' ? 'פעיל' : 'לא שולם', source: ({ automatic: 'אוטומטי', manual: 'ידני', import: 'ייבוא' } as any)[p.source] })));
  const alloc = await q(pool, `SELECT x.*, c.description, a.number FROM allocations x JOIN charges c ON c.id=x.charge_id JOIN payments p ON p.id=x.payment_id JOIN apartments a ON a.id=p.apartment_id
      WHERE p.payment_date BETWEEN $1 AND $2 ORDER BY x.id`, [from, to]);
  sheet(wb, 'שיוכים', [{ header: 'תשלום', key: 'payment_id', type: 'int', width: 9 }, { header: 'דירה', key: 'number', width: 8 }, { header: 'חיוב', key: 'description', width: 30 },
    { header: 'סכום', key: 'amount', type: 'money' }, { header: 'נרשם', key: 'posted_on', type: 'date' }, { header: 'בוטל', key: 'reversed_on', type: 'date' }, { header: 'סיבה', key: 'reverse_reason' }], alloc);
  const inst = await q(pool, `SELECT i.*, p.title, a.number FROM debt_plan_installments i JOIN debt_plans p ON p.id=i.plan_id JOIN apartments a ON a.id=p.apartment_id
      WHERE i.due_date BETWEEN $1 AND $2 AND p.canceled_at IS NULL ORDER BY i.due_date`, [from, to]);
  sheet(wb, 'תשלומי הסדר', [{ header: 'דירה', key: 'number', width: 8 }, { header: 'הסדר', key: 'title' }, { header: 'מס׳ תשלום', key: 'seq', type: 'int', width: 10 },
    { header: 'מועד', key: 'due_date', type: 'date' }, { header: 'סכום', key: 'amount', type: 'money' }], inst);
  const rc = await q(pool, `SELECT r.number, r.issued_at, r.canceled_at, r.cancel_reason, (r.snapshot->>'total')::bigint AS total, r.snapshot->'apartment'->>'number' AS apt, rr.number AS replaces
      FROM receipts r JOIN payments p ON p.id=r.payment_id LEFT JOIN receipts rr ON rr.id=r.replaces_receipt_id WHERE p.payment_date BETWEEN $1 AND $2 ORDER BY r.number`, [from, to]);
  sheet(wb, 'קבלות', [{ header: 'מספר', key: 'number', type: 'int', width: 10 }, { header: 'דירה', key: 'apt', width: 8 }, { header: 'הונפקה', key: 'issued', type: 'date' },
    { header: 'סכום', key: 'total', type: 'money' }, { header: 'מצב', key: 'st', width: 10 }, { header: 'סיבת ביטול', key: 'cancel_reason' }, { header: 'מחליפה קבלה', key: 'replaces', type: 'int' }],
    rc.map((r) => ({ ...r, issued: new Date(r.issued_at).toISOString().slice(0, 10), st: r.canceled_at ? 'מבוטלת' : 'תקפה' })));
  sheet(wb, 'הוצאות', [{ header: 'תאריך', key: 'expense_date', type: 'date' }, { header: 'ספק', key: 'supplier' }, { header: 'קטגוריה', key: 'category', width: 16 },
    { header: 'תיאור', key: 'description', width: 30 }, { header: 'סכום', key: 'amount', type: 'money' }, { header: 'חשבונית מצורפת', key: 'inv', width: 12 }],
    exp.map((e) => ({ ...e, inv: e.invoice_file_id ? 'כן' : 'לא' })));
  sheet(wb, 'התאמת סליקה', [{ header: 'ייבוא', key: 'batch_id', type: 'int', width: 8 }, { header: 'תאריך זיכוי', key: 'line_date', type: 'date' }, { header: 'תיאור', key: 'description', width: 26 },
    { header: 'סוג', key: 'kindHe', width: 10 }, { header: 'סכום מקורי', key: 'amount', type: 'int', width: 12 }, { header: 'מטבע', key: 'currency', width: 8 }, { header: 'סכום בש״ח', key: 'amount_ils', type: 'money' }],
    settlements.map((l) => ({ ...l, kindHe: l.kind === 'gross' ? 'ברוטו' : l.kind === 'deduction' ? 'ניכוי' : 'אחר' })));
  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf as ArrayBuffer);
}

/** Gross collected and expenses per month, oldest first, ending with `endMonth`. */
export async function monthlySeries(db: Db, endMonth: string, count = 6) {
  const out: { month: string; gross: number; expenses: number }[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const m = monthStart(addMonthsLocal(endMonth, -i));
    const e = monthEnd(m);
    const g = await one(db, `SELECT COALESCE(sum(amount),0)::bigint s FROM payments WHERE payment_date BETWEEN $1 AND $2 AND status='active'`, [m, e]);
    const x = await one(db, `SELECT COALESCE(sum(amount),0)::bigint s FROM expenses WHERE expense_date BETWEEN $1 AND $2 AND archived_at IS NULL`, [m, e]);
    out.push({ month: m, gross: Number(g!.s), expenses: Number(x!.s) });
  }
  return out;
}
function addMonthsLocal(d: string, n: number) {
  const [y, mo] = d.split('-').map(Number);
  const idx = y * 12 + (mo - 1) + n;
  return `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}-01`;
}
