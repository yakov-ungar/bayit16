import type { PoolClient } from 'pg';
import { Db, q, one } from '../lib/db.js';
import { Actor, audit, adminId } from '../lib/audit.js';
import { isDemo } from '../lib/config.js';
import { fmtDate, fmtDateTime } from '../lib/clock.js';
import { fmtMoneyExact } from '../lib/money.js';
import { newDoc, rtl, toBuffer, pdfText } from '../lib/hebpdf.js';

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

const C = { brand: '#4f4a9a', brandDark: '#3b3780', soft: '#eeedf8', ink: '#1f2137', muted: '#62667c', faint: '#9a9db0', line: '#e4e5ef', zebra: '#f8f8fc', red: '#a12e4c', redSoft: '#fde6ec', amber: '#8a5a0b', amberSoft: '#fff2d6', green: '#12704c' };

/** Left-to-right text (numbers, money) placed by its right or left edge. */
function ltr(doc: PDFKit.PDFDocument, text: string, x: number, y: number, o: { size?: number; bold?: boolean; color?: string; align?: 'left' | 'right' } = {}) {
  doc.font(o.bold ? 'he-bold' : 'he').fontSize(o.size ?? 11).fillColor(o.color ?? C.ink);
  const w = doc.widthOfString(text);
  doc.text(text, o.align === 'right' ? x - w : x, y, { lineBreak: false });
  return w;
}

export async function receiptPdf(r: { snapshot: ReceiptSnapshot; canceled_at: string | null; cancel_reason: string | null; is_demo: boolean }): Promise<Buffer> {
  const s = r.snapshot;
  const doc = newDoc({ size: 'A4', margin: 0, info: { Title: `קבלה ${s.number}`, Author: s.committee.issuerName || s.committee.name } as any });
  const W = 595.28, M = 44, R = W - M, L = M;
  const demo = r.is_demo || s.isDemo;

  // ---- header band
  const grad = doc.linearGradient(0, 0, W, 150); grad.stop(0, C.brandDark).stop(1, '#5b54b0');
  doc.rect(0, 0, W, 150).fill(grad);
  doc.circle(W - 30, -20, 90).fillOpacity(0.07).fill('#ffffff'); doc.circle(60, 170, 120).fill('#ffffff'); doc.fillOpacity(1);
  // logo mark
  doc.roundedRect(R - 46, 38, 46, 46, 12).fill('#ffffff');
  ltr(doc, '16', R - 23 - 9, 51, { size: 18, bold: true, color: C.brand });
  const maxW = R - 60 - (L + 180); // keep clear of the "קבלה" title on the left
  const fit = (text: string, size: number, min: number, bold: boolean) => {
    doc.font(bold ? 'he-bold' : 'he');
    let sz = size; while (sz > min && doc.fontSize(sz).widthOfString(pdfText(text)) > maxW) sz -= 0.5;
    return sz;
  };
  const issuer = s.committee.issuerName || s.committee.name, addr = s.committee.issuerAddress || s.committee.address;
  rtl(doc, issuer, R - 60, 42, { size: fit(issuer, 16, 10, true), bold: true, color: '#ffffff' });
  rtl(doc, addr, R - 60, 66, { size: fit(addr, 10, 8, false), color: '#e6e3ff' });
  if (s.committee.issuerId) rtl(doc, `מספר מזהה: ${s.committee.issuerId}`, R - 60, 82, { size: 10, color: '#e6e3ff' });
  // title + number pill (left side)
  rtl(doc, 'קבלה', L + 150, 38, { size: 30, bold: true, color: '#ffffff' });
  doc.roundedRect(L, 84, 150, 30, 15).fill('#ffffff');
  const numW = ltr(doc, String(s.number), 0, -100, { size: 13, bold: true });
  ltr(doc, String(s.number), L + 18, 92, { size: 13, bold: true, color: C.brand });
  rtl(doc, 'מספר', L + 150 - 16, 93, { size: 11, color: C.muted });
  void numW;

  let y = 170;
  // ---- status ribbon
  const ribbon = (text: string, bg: string, fg: string) => { doc.roundedRect(L, y, R - L, 30, 8).fill(bg); rtl(doc, text, R - 14, y + 9, { size: 10.5, bold: true, color: fg }); y += 42; };
  if (r.canceled_at) ribbon(`קבלה מבוטלת · ${r.cancel_reason || ''}`, C.redSoft, C.red);
  if (demo) ribbon('הדגמה בלבד – אינה קבלה תקפה. כל הנתונים בדויים.', C.amberSoft, C.amber);
  else if (!s.approved) ribbon('נוסח הקבלה ממתין לאישור רואה חשבון לפני הנפקה רשמית.', '#f0f1f5', C.muted);

  // ---- two info boxes
  const gap = 14, bw = (R - L - gap) / 2, bh = 112;
  const box = (x: number, title: string) => { doc.roundedRect(x, y, bw, bh, 12).fill(C.zebra); doc.roundedRect(x, y, bw, bh, 12).lineWidth(0.8).strokeColor(C.line).stroke(); rtl(doc, title, x + bw - 16, y + 14, { size: 9.5, bold: true, color: C.faint }); };
  const xr = R - bw, xl = L;
  box(xr, 'התקבל מאת');
  rtl(doc, s.payerName, R - 16, y + 34, { size: 15, bold: true });
  rtl(doc, `דירה ${s.apartment.number} · משפחת ${s.apartment.familyName}`, R - 16, y + 58, { size: 11, color: C.muted });
  rtl(doc, s.committee.name, R - 16, y + 80, { size: 9.5, color: C.faint });
  box(xl, 'פרטי התשלום');
  const kv: [string, string][] = [['תאריך תשלום', fmtDate(s.paymentDate)], ['אמצעי תשלום', s.method], ['מקור הרישום', s.source]];
  if (s.reference) kv.push(['אסמכתה', s.reference]);
  kv.slice(0, 4).forEach(([k, v], i) => {
    const yy = y + 34 + i * 18;
    rtl(doc, k, xl + bw - 16, yy, { size: 10, color: C.muted });
    if (/[֐-׿]/.test(v)) rtl(doc, v, xl + bw - 110, yy, { size: 10, bold: true }); else ltr(doc, v, xl + bw - 110, yy, { size: 10, bold: true, align: 'right' });
  });
  y += bh + 22;

  // ---- items table
  rtl(doc, 'פירוט התשלום', R, y, { size: 12, bold: true }); y += 22;
  doc.roundedRect(L, y, R - L, 28, 8).fill(C.soft);
  rtl(doc, 'תיאור', R - 14, y + 8, { size: 10, bold: true, color: C.brand });
  rtl(doc, 'סכום', L + 74, y + 8, { size: 10, bold: true, color: C.brand });
  y += 34;
  const rowsList = [...s.items];
  if (s.credit > 0) rowsList.push({ description: 'יתרה לזכות הדירה (תקוזז מחיובים הבאים)', amount: s.credit });
  rowsList.forEach((it, i) => {
    if (i % 2 === 1) doc.rect(L, y - 6, R - L, 26).fill(C.zebra);
    rtl(doc, it.description, R - 14, y, { size: 11 });
    ltr(doc, fmtMoneyExact(it.amount), L + 14, y, { size: 11 });
    y += 26;
  });
  doc.moveTo(L, y).lineTo(R, y).lineWidth(0.8).strokeColor(C.line).stroke();
  y += 16;

  // ---- total
  const tw = 250;
  doc.roundedRect(L, y, tw, 52, 12).fill(r.canceled_at ? C.faint : C.brand);
  rtl(doc, 'סה״כ התקבל', L + tw - 16, y + 18, { size: 11, color: '#e6e3ff' });
  ltr(doc, fmtMoneyExact(s.total), L + 16, y + 14, { size: 20, bold: true, color: '#ffffff' });
  if (s.replacesNumber) rtl(doc, `קבלה זו מחליפה את קבלה מספר ${s.replacesNumber}`, R, y + 8, { size: 10, color: C.muted });
  rtl(doc, `הופקה ${fmtDate(s.issuedAt.slice(0, 10))}`, R, y + (s.replacesNumber ? 26 : 18), { size: 10, color: C.muted });
  y += 80;

  // ---- signature
  doc.moveTo(R - 190, y + 26).lineTo(R, y + 26).lineWidth(0.8).strokeColor(C.faint).stroke();
  rtl(doc, 'חתימת הוועד', R, y + 32, { size: 9.5, color: C.faint });
  if (s.committee.footer) rtl(doc, s.committee.footer, R, y + 56, { size: 9.5, color: C.muted });

  // ---- diagonal marks
  const stamp = (text: string, color: string, opacity: number) => {
    doc.save(); doc.rotate(-28, { origin: [W / 2, 470] }); doc.fillOpacity(opacity);
    rtl(doc, text, W / 2 + 150, 440, { size: 72, bold: true, color }); doc.restore(); doc.fillOpacity(1);
  };
  if (r.canceled_at) stamp('מבוטלת', C.red, 0.14);
  else if (demo) stamp('הדגמה', C.amber, 0.08);

  // ---- footer
  doc.rect(0, 800, W, 42).fill(C.zebra);
  rtl(doc, 'מסמך ממוחשב · מספר הקבלה נשמר גם בהדפסה חוזרת', R, 816, { size: 8.5, color: C.faint });
  ltr(doc, `#${s.number}`, L, 816, { size: 8.5, color: C.faint });
  return toBuffer(doc);
}
