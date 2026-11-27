import type { PoolClient } from 'pg';
import { Db, q, one } from '../lib/db.js';
import { Actor, audit, adminId } from '../lib/audit.js';
import { isDemo } from '../lib/config.js';
import { fmtDate, fmtDateTime } from '../lib/clock.js';
import { fmtMoneyExact } from '../lib/money.js';
import { newDoc, rtl, toBuffer } from '../lib/hebpdf.js';

const METHOD: Record<string, string> = { standing_order: 'הוראת קבע', credit_card: 'כרטיס אשראי', bank_transfer: 'העברה בנקאית', cash: 'מזומן', check: 'המחאה', other: 'אחר' };
const SOURCE: Record<string, string> = { automatic: 'גבייה אוטומטית', manual: 'רישום ידני', import: 'ייבוא דוח גבייה' };

export interface ReceiptSnapshot {
  number: number; issuedAt: string; isDemo: boolean; approved: boolean;
  committee: { name: string; address: string; issuerName: string | null; issuerId: string | null; issuerAddress: string | null; footer: string | null };
  apartment: { number: string; familyName: string }; payerName: string;
  paymentDate: string; method: string; source: string; reference: string | null; total: number;
  items: { description: string; amount: number }[]; credit: number; replacesNumber: number | null;
}

/** Allocates the next number inside the caller's transaction (row lock on the counter). */
export async function issueReceipt(db: PoolClient, paymentId: number, replacesReceiptId: number | null = null): Promise<number> {
  const existing = await one(db, 'SELECT id FROM receipts WHERE payment_id=$1', [paymentId]);
  if (existing) return existing.id;
  const ctr = await one<{ value: number }>(db, `UPDATE counters SET value = value + 1 WHERE name='receipt' RETURNING value`);
  const p = await one(db, `SELECT p.*, a.number AS apt_number, a.family_name FROM payments p JOIN apartments a ON a.id=p.apartment_id WHERE p.id=$1`, [paymentId]);
  const b = await one(db, 'SELECT * FROM building WHERE id=1');
  const items = await q<{ description: string; amount: number }>(db, `SELECT c.description, a.amount FROM allocations a JOIN charges c ON c.id=a.charge_id
      WHERE a.payment_id=$1 AND a.reversed_at IS NULL ORDER BY c.due_date, c.id`, [paymentId]);
  const allocated = items.reduce((s, i) => s + Number(i.amount), 0);
  let payer = p.payer_name;
  if (!payer) {
    const r = await one(db, `SELECT full_name FROM residents WHERE apartment_id=$1 AND (occupancy_end IS NULL OR occupancy_end >= $2) ORDER BY id LIMIT 1`, [p.apartment_id, p.payment_date]);
    payer = r?.full_name || `משפחת ${p.family_name}`;
  }
  let replacesNumber: number | null = null;
  if (replacesReceiptId) replacesNumber = (await one(db, 'SELECT number FROM receipts WHERE id=$1', [replacesReceiptId]))?.number ?? null;
  const snap: ReceiptSnapshot = {
    number: ctr!.value, issuedAt: new Date().toISOString(), isDemo: isDemo(), approved: !!b.receipts_live,
    committee: { name: b.committee_name, address: `${b.street} ${b.house_number}${b.entrance ? ' כניסה ' + b.entrance : ''}, ${b.city}`, issuerName: b.issuer_name, issuerId: b.issuer_id, issuerAddress: b.issuer_address, footer: b.receipt_footer },
    apartment: { number: p.apt_number, familyName: p.family_name }, payerName: payer,
    paymentDate: p.payment_date, method: METHOD[p.method] || p.method, source: SOURCE[p.source] || p.source, reference: p.reference,
    total: Number(p.amount), items: items.map((i) => ({ description: i.description, amount: Number(i.amount) })), credit: Number(p.amount) - allocated, replacesNumber,
  };
  const r = await one<{ id: number }>(db, `INSERT INTO receipts (number, payment_id, snapshot, is_demo, replaces_receipt_id) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [snap.number, paymentId, JSON.stringify(snap), snap.isDemo, replacesReceiptId]);
  return r!.id;
}

export async function cancelReceiptForPayment(db: PoolClient, actor: Actor, paymentId: number, reason: string) {
  const r = await one(db, `UPDATE receipts SET canceled_at=now(), canceled_by=$2, cancel_reason=$3 WHERE payment_id=$1 AND canceled_at IS NULL RETURNING id, number`, [paymentId, adminId(actor), reason]);
  if (r) await audit(db, actor, 'receipt.cancel', 'receipt', r.id, { number: r.number, reason });
}

export async function receiptForAccess(db: Db, receiptId: number) {
  return one(db, `SELECT r.*, p.apartment_id, p.payment_date FROM receipts r JOIN payments p ON p.id=r.payment_id WHERE r.id=$1`, [receiptId]);
}

export async function receiptPdf(r: { snapshot: ReceiptSnapshot; canceled_at: string | null; cancel_reason: string | null; is_demo: boolean }): Promise<Buffer> {
  const s = r.snapshot;
  const doc = newDoc({ size: 'A4', margin: 40, info: { Title: `קבלה ${s.number}` } as any });
  const R = 555, L = 40;
  let y = 48;
  if (r.is_demo || s.isDemo) {
    doc.rect(L, y - 8, R - L, 26).fill('#fff3d9');
    rtl(doc, 'הדגמה בלבד – אינה קבלה תקפה. נתונים בדויים.', R - 10, y - 2, { bold: true, color: '#8d6014', size: 11 });
    y += 30;
  } else if (!s.approved) {
    doc.rect(L, y - 8, R - L, 26).fill('#f0f1f6');
    rtl(doc, 'נוסח הקבלה ממתין לאישור רואה חשבון לפני הנפקה רשמית.', R - 10, y - 2, { color: '#595e72', size: 10 });
    y += 30;
  }
  rtl(doc, s.committee.issuerName || s.committee.name, R, y, { bold: true, size: 16 }); y += 24;
  rtl(doc, s.committee.issuerAddress || s.committee.address, R, y, { size: 10, color: '#62677a' }); y += 15;
  if (s.committee.issuerId) { rtl(doc, `מספר מזהה: ${s.committee.issuerId}`, R, y, { size: 10, color: '#62677a' }); y += 15; }
  y += 12;
  rtl(doc, `קבלה מספר ${s.number}`, R, y, { bold: true, size: 20 });
  doc.font('he').fontSize(10).fillColor('#62677a').text(`${fmtDate(s.issuedAt.slice(0, 10))}`, L, y + 6, { lineBreak: false });
  y += 34;
  doc.moveTo(L, y).lineTo(R, y).strokeColor('#e3e4ee').stroke(); y += 12;
  const line = (label: string, value: string) => { rtl(doc, label, R, y, { size: 11, color: '#62677a' }); rtl(doc, value, R - 120, y, { size: 11 }); y += 20; };
  line('התקבל מאת:', s.payerName);
  line('דירה:', `${s.apartment.number} · משפחת ${s.apartment.familyName}`);
  line('תאריך תשלום:', fmtDate(s.paymentDate));
  line('אמצעי תשלום:', s.method);
  line('מקור הרישום:', s.source);
  if (s.reference) line('אסמכתה:', s.reference);
  if (s.replacesNumber) line('מחליפה את קבלה:', String(s.replacesNumber));
  y += 8;
  doc.rect(L, y, R - L, 22).fill('#eeedf7');
  rtl(doc, 'פירוט', R - 8, y + 5, { bold: true, size: 11 });
  rtl(doc, 'סכום', L + 90, y + 5, { bold: true, size: 11 });
  y += 30;
  const rowsList = [...s.items];
  if (s.credit > 0) rowsList.push({ description: 'יתרה לזכות הדירה', amount: s.credit });
  for (const it of rowsList) {
    rtl(doc, it.description, R - 8, y, { size: 11 });
    rtl(doc, fmtMoneyExact(it.amount), L + 90, y, { size: 11 });
    y += 20;
  }
  doc.moveTo(L, y).lineTo(R, y).strokeColor('#e3e4ee').stroke(); y += 10;
  rtl(doc, 'סה״כ התקבל', R - 8, y, { bold: true, size: 13 });
  rtl(doc, fmtMoneyExact(s.total), L + 90, y, { bold: true, size: 13 });
  y += 40;
  if (r.canceled_at) {
    doc.save(); doc.rect(L, y, R - L, 50).lineWidth(2).strokeColor('#953550').stroke(); doc.restore();
    rtl(doc, 'קבלה מבוטלת', R - 12, y + 8, { bold: true, size: 16, color: '#953550' });
    rtl(doc, `${fmtDateTime(r.canceled_at)} · ${r.cancel_reason || ''}`, R - 12, y + 30, { size: 10, color: '#953550' });
    y += 64;
  }
  if (s.committee.footer) rtl(doc, s.committee.footer, R, y, { size: 9, color: '#62677a' });
  rtl(doc, `הופק במערכת ועד הבית · מספר הקבלה נשמר בהדפסה חוזרת`, R, 790, { size: 8, color: '#9a9db0' });
  return toBuffer(doc);
}
