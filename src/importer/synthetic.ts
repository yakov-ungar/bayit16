/**
 * Generates a fictional תשלומט-style report PDF with the same column geometry as the real layout.
 * Used by automated tests and demo mode – never contains real payer data.
 */
import { newDoc, visualMap, toBuffer } from '../lib/hebpdf.js';

export interface SynBankRow { date?: string; payer: string; bank: string; branch: string; account: string; endDate?: string; purpose?: string; amount: string; returned?: boolean; reason?: string }
export interface SynCreditRow { date: string; canceled?: boolean; payer: string; card4: string; expiry: string; amount: string; currency?: 'ש"ח' | 'דולר'; ils?: string; fee?: string; purpose?: string }
export interface SynSettlement { date: string; lines: { purpose: string; amount: string; currency: 'ש"ח' | 'דולר'; ils: string; withDate?: boolean }[]; net: string }
export interface SynReport {
  periodFrom: string; periodTo: string; bank: SynBankRow[]; credit: SynCreditRow[]; bankSubtotal?: string; creditSubtotal?: string; total?: string;
  settlement?: SynSettlement; rowsPerPage?: number; extraSectionTitle?: string;
}

const H = 842;
type Item = [right: number, y: number, text: string, size?: number];

function page(doc: PDFKit.PDFDocument, items: Item[]) {
  // Like the Access report: Hebrew glyphs are emitted in logical order, each at its visual position, and
  // numbers as whole left-to-right fragments – the page looks right and extraction yields logical text.
  for (const [right, y, text, size = 8] of items) {
    doc.font('he').fontSize(size);
    const top = H - y - size * 0.93;
    if (!/[\u0590-\u05FF]/.test(text)) { doc.text(text, right - doc.widthOfString(text), top, { lineBreak: false }); continue; }
    const { visual, pos, glyph } = visualMap(text);
    const left = right - doc.widthOfString(visual);
    const xs: number[] = [];
    let acc = 0;
    for (const ch of visual) { xs.push(acc); acc += doc.widthOfString(ch); }
    for (let i = 0; i < text.length; i++) {
      if (text[i] === ' ') continue;
      const m = /^\d[\d.,/:-]*\d|^\d/.exec(text.slice(i));
      if (m) {
        const run = m[0];
        const vx = Math.min(...Array.from(run, (_, k) => xs[pos[i + k]]));
        doc.text(run, left + vx, top, { lineBreak: false });
        i += run.length - 1;
        continue;
      }
      doc.text(glyph[i], left + xs[pos[i]], top, { lineBreak: false });
    }
  }
}

const BANK_HDR: Item[] = [[542, 624, 'תאריך'], [492, 624, 'שם המחויב'], [428, 624, 'בנק'], [405, 624, 'סניף'], [378, 624, "מס'חשבון"], [335, 624, 'ת.סיום'],
  [292, 624, 'שם החיוב'], [217, 624, 'סכום'], [182, 624, 'מטבע'], [143, 624, 'שקלי'], [113, 624, 'חזר'], [92, 636, 'סיבת'], [92, 624, 'החזרה']];
const CREDIT_HDR: Item[] = [[557, 455, 'ת.תשלום'], [516, 455, 'בוטל'], [494, 455, 'שם האיש'], [419, 456, 'כ.א.'], [442, 465, "עומד 4 ספ'"], [391, 455, 'תוקף'],
  [348, 456, 'סכום'], [311, 455, 'מטבע'], [273, 456, 'סך שקלי'], [222, 457, 'תשלום מתוך'], [177, 455, 'הוק'], [159, 455, 'עמלה'], [91, 455, 'עבור']];

export async function makeSyntheticReport(r: SynReport): Promise<Buffer> {
  const doc = newDoc({ size: 'A4', margin: 0 });
  const per = r.rowsPerPage ?? 99;
  let items: Item[] = [
    [543, 755, 'לכבוד'], [550, 737, 'ועד הבית (משפ\' בדוי)'], [550, 719, 'רחוב הדוגמה 1/1'], [551, 705, 'עיר לדוגמה'],
    [560, 688, 'להלן פירוט הפעולות שנעשו עבורך בין התאריכים:'], [307, 687, r.periodFrom], [244, 687, 'עד'], [213, 687, r.periodTo],
    [369, 665, 'יהודה המכבי 16ג'], [506, 643, 'פירוט גביות הו"ק בנקאיות (מס"ב)'], ...BANK_HDR,
  ];
  let y = 608;
  let onPage = 0;
  const newPage = (hdr: Item[]) => {
    page(doc, items); doc.addPage({ size: 'A4', margin: 0 });
    items = [[551, 800, 'דף המשך – דוח לדוגמה'], ...hdr.map(([x, yy, t]) => [x, yy - (hdr === BANK_HDR ? 624 : 455) + 760, t] as Item)];
    y = 744; onPage = 0;
  };
  for (const b of r.bank) {
    if (onPage >= per) newPage(BANK_HDR);
    if (b.date) items.push([542, y, b.date]);
    items.push([504, y, b.payer], [424, y, b.bank], [404, y, b.branch], [381, y, b.account]);
    if (b.endDate) items.push([335, y, b.endDate]);
    items.push([297, y, b.purpose ?? 'יהודה המכבי 16ג'], [219, y, b.amount], [182, y, 'ש"ח'], [151, y, `₪ ${b.amount}`]);
    if (b.returned) items.push([110, y, 'כן']);
    if (b.reason) items.push([92, y, b.reason]);
    y -= 14.5; onPage++;
  }
  items.push([158, y - 3, `₪ ${r.bankSubtotal ?? sum(r.bank.map((b) => b.amount))}`], [189, y - 3, 'סה"כ:']);
  y -= 60;
  if (r.extraSectionTitle) { items.push([520, y, r.extraSectionTitle]); y -= 20; }
  if (y < 200) { page(doc, items); doc.addPage({ size: 'A4', margin: 0 }); items = []; y = 780; }
  const cy = y; // credit title
  items.push([506, cy, 'פירוט גביות באשראי'], ...CREDIT_HDR.map(([x, yy, t]) => [x, yy - 492 + cy, t] as Item));
  y = cy - 52; onPage = 0;
  for (const c of r.credit) {
    if (onPage >= per) newPage(CREDIT_HDR);
    items.push([556, y, c.date]);
    if (c.canceled) items.push([512, y, 'כן']);
    items.push([503, y, c.payer], [423, y, c.card4], [394, y, c.expiry], [362, y, c.amount], [314, y, c.currency ?? 'ש"ח'], [281, y, c.ils ?? c.amount],
      [162, y, `₪ ${c.fee ?? '2.60'}`], [121, y, c.purpose ?? 'יהודה המכבי 16ג']);
    y -= 16.7; onPage++;
  }
  items.push([300, y - 2, 'סה"כ:'], [282, y - 2, `₪ ${r.creditSubtotal ?? sum(r.credit.map((c) => c.ils ?? c.amount))}`]);
  y -= 20;
  items.push([520, y, 'סה"כ נגבה:'], [458, y, `₪ ${r.total ?? sum([...r.bank.map((b) => b.amount), ...r.credit.map((c) => c.ils ?? c.amount)])}`]);
  if (r.settlement) {
    y -= 40;
    if (y < 140) { page(doc, items); doc.addPage({ size: 'A4', margin: 0 }); items = []; y = 760; }
    const s = r.settlement;
    items.push([453, y, 'תשלומט זיכוי'], [310, y, 'בין התאריכים'], [225, y, s.date], [162, y, 'עד'], [131, y, s.date]);
    y -= 21;
    items.push([505, y, 'ת.שידור'], [441, y, 'פרטי חשבון'], [334, y, 'ת.סיום'], [294, y, 'שם החיוב'], [215, y, 'סכום'], [180, y, 'מטבע'], [136, y, 'שקלי']);
    y -= 13;
    s.lines.forEach((l, i) => {
      if (i === 0 || l.withDate) items.push([522, y, s.date]);
      items.push([465, y, '17'], [434, y, '740'], [400, y, '00000'], [299, y, l.purpose], [218, y, l.amount], [181, y, l.currency], [143, y, `₪${l.ils.startsWith('-') ? '' : ' '}${l.ils}`]);
      y -= 14.5;
    });
    items.push([182, y - 2, 'סה"כ:'], [154, y - 2, `₪ ${s.net}`]);
  }
  items.push([253, 151, 'בכבוד רב,'], [257, 134, 'תשלומט']);
  page(doc, items);
  return toBuffer(doc);
}

function sum(xs: string[]) {
  const t = xs.reduce((a, s) => a + Math.round(Number(s.replace(/,/g, '')) * 100), 0);
  return (t / 100).toLocaleString('en-US', { minimumFractionDigits: 2 });
}

/** A fictional report mirroring the sample's controls (₪2,610 gross, ₪2,536.89 net). */
export const FICTIONAL_OCTOBER: SynReport = {
  periodFrom: '01/10/26', periodTo: '31/10/26',
  bank: [
    { date: '20/10/26', payer: 'דוגמני אברהם', bank: '09', branch: '001', account: '1111111', amount: '220.00' },
    { payer: 'בדויה שרה לאה', bank: '17', branch: '740', account: '22222222', endDate: '20/06/28', amount: '110.00' },
    { payer: 'כץ משה', bank: '17', branch: '740', account: '33333333', amount: '220.00' },
    { payer: 'פלוני יוסף', bank: '52', branch: '186', account: '044444', amount: '220.00' },
    { payer: 'אלמוני דוד', bank: '52', branch: '186', account: '055555', amount: '170.00' },
    { payer: 'ניסיוני יעקב', bank: '12', branch: '766', account: '066666', amount: '220.00' },
  ],
  credit: [
    { date: '09/10/26', payer: 'רוזן אסתר', card4: '1001', expiry: '0130', amount: '220.00' },
    { date: '09/10/26', payer: 'שטרן יהושע', card4: '1002', expiry: '0230', amount: '220.00' },
    { date: '09/10/26', payer: 'קליין מרים', card4: '1003', expiry: '0330', amount: '220.00' },
    { date: '09/10/26', payer: 'שפירא שלום', card4: '1004', expiry: '0430', amount: '220.00' },
    { date: '09/10/26', payer: 'ברגר רחל', card4: '1005', expiry: '0530', amount: '350.00', fee: '4.13' },
    { date: '09/10/26', payer: 'גולד בתיה רבקה', card4: '1006', expiry: '0630', amount: '220.00' },
  ],
  settlement: {
    date: '04/11/26', net: '2,536.89',
    lines: [
      { purpose: 'עמלת בנין', amount: '-4.00', currency: 'דולר', ils: '-14.00' },
      { purpose: 'יהודה המכבי 16ג', amount: '2,610.00', currency: 'ש"ח', ils: '2,610.00' },
      { purpose: 'עמלת דייר', amount: '-12.00', currency: 'דולר', ils: '-42.00' },
      { purpose: 'עמלת סליקה', amount: '-17.11', currency: 'ש"ח', ils: '-17.11' },
    ],
  },
};
