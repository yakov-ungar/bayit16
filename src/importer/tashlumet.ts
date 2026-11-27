/**
 * Versioned parser for the תשלומט "פירוט פעולות" collections & settlement report (Microsoft Access PDF).
 * Layout-aware: lines by page/y, columns from header anchors, typed cell assignment by x-centre.
 * It never changes balances – it only returns staged rows, controls and discrepancies.
 */
import { Frag, extractFragments } from './pdfText.js';
import { parseShekels } from '../lib/money.js';
import { maskTail } from '../lib/text.js';

export const PARSER_VERSION = 'tashlumet-access-v1';

export class ImportFormatError extends Error {
  constructor(public code: 'empty' | 'scanned' | 'unrecognized' | 'not_pdf', message: string) { super(message); }
}

type ColType = 'date' | 'text' | 'digits' | 'amount' | 'currency' | 'flag';
interface ColSpec { key: string; anchors: string[]; type: ColType; pick?: 'right' | 'left'; required?: boolean }
interface Col extends ColSpec { left: number; right: number; center: number }

const SPECS: Record<'bank' | 'credit' | 'settlement', ColSpec[]> = {
  bank: [
    { key: 'date', anchors: ['תאריך'], type: 'date', required: true },
    { key: 'payer', anchors: ['שם המחויב'], type: 'text', required: true },
    { key: 'bank', anchors: ['בנק'], type: 'digits' },
    { key: 'branch', anchors: ['סניף'], type: 'digits' },
    { key: 'account', anchors: ['מס', 'חשבון', "מס'חשבון", "מס' חשבון"], type: 'digits' },
    { key: 'end_date', anchors: ['סיום', 'ת.סיום'], type: 'date' },
    { key: 'purpose', anchors: ['שם החיוב'], type: 'text' },
    { key: 'amount', anchors: ['סכום'], type: 'amount', required: true },
    { key: 'currency', anchors: ['מטבע'], type: 'currency' },
    { key: 'ils', anchors: ['שקלי'], type: 'amount' },
    { key: 'returned', anchors: ['חזר'], type: 'flag' },
    { key: 'return_reason', anchors: ['סיבת', 'החזרה'], type: 'text' },
  ],
  credit: [
    { key: 'date', anchors: ['תשלום', 'ת.תשלום'], pick: 'right', type: 'date', required: true },
    { key: 'canceled', anchors: ['בוטל'], type: 'flag', required: true },
    { key: 'payer', anchors: ['שם האיש'], type: 'text', required: true },
    { key: 'card4', anchors: ['כ.א.', 'כ.א', 'כ"א'], type: 'digits' },
    { key: 'expiry', anchors: ['תוקף'], type: 'digits' },
    { key: 'amount', anchors: ['סכום'], type: 'amount', required: true },
    { key: 'currency', anchors: ['מטבע'], type: 'currency' },
    { key: 'ils', anchors: ['סך שקלי'], type: 'amount' },
    { key: 'fee', anchors: ['עמלה'], type: 'amount' },
    { key: 'installment', anchors: ['מתוך', 'תשלום מתוך'], type: 'text' },
    { key: 'standing', anchors: ['הוק'], type: 'text' },
    { key: 'purpose', anchors: ['עבור'], type: 'text' },
  ],
  settlement: [
    { key: 'date', anchors: ['שידור', 'ת.שידור'], type: 'date' },
    { key: 'account', anchors: ['פרטי חשבון'], type: 'text' },
    { key: 'end_date', anchors: ['סיום', 'ת.סיום'], type: 'date' },
    { key: 'purpose', anchors: ['שם החיוב'], type: 'text', required: true },
    { key: 'amount', anchors: ['סכום'], type: 'amount', required: true },
    { key: 'currency', anchors: ['מטבע'], type: 'currency' },
    { key: 'ils', anchors: ['שקלי'], type: 'amount', required: true },
  ],
};

const RE = {
  date: /^\d{1,2}\/\d{1,2}\/(\d{2}|\d{4})$/,
  digits: /^\d+$/,
  amount: /^(₪\s*)?-?\s*[\d,]+\.\d{2}\s*-?$|^-?₪\s*-?[\d,]+\.\d{2}$|^\(\s*[\d,]+\.\d{2}\s*\)$/,
  currency: /^(ש|"|ח|ש"ח|ש ?" ?ח|דולר|\$|USD|ILS|אירו|€|יורו)$/,
  flag: /^(כן|בוטל|חזר|ב|ח|V|v|X|x|✓|✔|\*|1|-1|Y)$/,
};
const accepts = (t: ColType, s: string) => t === 'text' ? true : RE[t].test(s.trim());

export interface Line { page: number; y: number; frags: Frag[]; text: string }

/** Joins fragments right-to-left; adds a space when the visual gap is wider than ~1.5pt. */
export function joinRtl(frags: Frag[]): string {
  const f = [...frags].sort((a, b) => (b.x + b.w) - (a.x + a.w));
  let out = '';
  for (let i = 0; i < f.length; i++) {
    if (i > 0) { const gap = f[i - 1].x - (f[i].x + f[i].w); if (gap > 1.5) out += ' '; }
    out += f[i].str;
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function groupLines(frags: Frag[], tol = 3): Line[] {
  const lines: Line[] = [];
  const pages = [...new Set(frags.map((f) => f.page))].sort((a, b) => a - b);
  for (const p of pages) {
    const fs = frags.filter((f) => f.page === p).sort((a, b) => b.y - a.y);
    let cur: Line | null = null;
    for (const f of fs) {
      if (cur && Math.abs(cur.y - f.y) <= tol) cur.frags.push(f);
      else { cur = { page: p, y: f.y, frags: [f], text: '' }; lines.push(cur); }
    }
  }
  for (const l of lines) l.text = joinRtl(l.frags);
  return lines;
}

/** Finds column anchors among header lines. Returns null when required columns are missing. */
/** Header words/phrases: raw fragments plus fragments merged across small gaps (granularity differs between PDF writers). */
function headerTokens(frags: Frag[]): Frag[] {
  const out: Frag[] = [...frags];
  const byLine = groupLines(frags, 3);
  for (const l of byLine) {
    const sorted = [...l.frags].sort((a, b) => (b.x + b.w) - (a.x + a.w));
    for (const maxGap of [1.5, 3.5]) {
      let cur: Frag[] = [];
      const flush = () => { if (cur.length > 1) { const left = Math.min(...cur.map((f) => f.x)), right = Math.max(...cur.map((f) => f.x + f.w)); out.push({ page: cur[0].page, x: left, y: cur[0].y, w: right - left, str: joinRtl(cur) }); } cur = []; };
      for (const f of sorted) {
        if (cur.length && cur[cur.length - 1].x - (f.x + f.w) > maxGap) flush();
        cur.push(f);
      }
      flush();
    }
  }
  return out;
}

function buildColumns(spec: ColSpec[], headerFrags: Frag[]): { cols: Col[]; missing: string[] } {
  const cols: Col[] = [];
  const missing: string[] = [];
  const tokens = headerTokens(headerFrags);
  for (const s of spec) {
    let hits = tokens.filter((f) => s.anchors.includes(f.str.trim()));
    if (!hits.length) { if (s.required) missing.push(s.key); continue; }
    // cluster hits by x proximity (anchors of one column sit within ~45pt), choose right/left-most cluster
    hits = hits.sort((a, b) => b.x - a.x);
    const clusters: Frag[][] = [];
    for (const h of hits) {
      const c = clusters.find((cl) => cl.some((o) => Math.abs((o.x + o.w / 2) - (h.x + h.w / 2)) < 45));
      if (c) c.push(h); else clusters.push([h]);
    }
    const chosen = s.pick === 'left' ? clusters[clusters.length - 1] : clusters[0];
    const left = Math.min(...chosen.map((f) => f.x)), right = Math.max(...chosen.map((f) => f.x + f.w));
    cols.push({ ...s, left, right, center: (left + right) / 2 });
  }
  return { cols, missing };
}

function assignCells(cols: Col[], frags: Frag[]) {
  const byCol: Record<string, Frag[]> = {};
  const warnings: string[] = [];
  // pre-merge touching fragments (gap ≤ 1.5pt) so "16"+"ג" or ש+"+ח become one token
  const sorted = [...frags].sort((a, b) => (b.x + b.w) - (a.x + a.w));
  const tokens: Frag[][] = [];
  for (const f of sorted) {
    const last = tokens[tokens.length - 1];
    if (last) {
      const prev = last[last.length - 1];
      const amountish = (x: string) => /\d\.\d{2}/.test(x);
      if (prev.x - (f.x + f.w) <= 1.5 && amountish(prev.str) === amountish(f.str)) { last.push(f); continue; }
    }
    tokens.push([f]);
  }
  // join neighbouring pure-Hebrew words into one phrase (a multi-word name is one cell)
  // (never merge a value that sits on a flag column and looks like a flag – e.g. a cancellation mark)
  const heb = (t: Frag[]) => /^[\u0590-\u05FF'"׳״\s-]+$/.test(joinRtl(t));
  const nearestCol = (t: Frag[]) => {
    const c = (Math.min(...t.map((f) => f.x)) + Math.max(...t.map((f) => f.x + f.w))) / 2;
    return cols.reduce((best, col) => (Math.abs(col.center - c) < Math.abs(best.center - c) ? col : best), cols[0]);
  };
  const flaggy = (t: Frag[]) => { const n = nearestCol(t); return n.type === 'flag' && RE.flag.test(joinRtl(t)); };
  for (let i = tokens.length - 1; i > 0; i--) {
    const a = tokens[i - 1], b = tokens[i];
    const gap = Math.min(...a.map((f) => f.x)) - Math.max(...b.map((f) => f.x + f.w));
    if (gap <= 3.5 && heb(a) && heb(b) && !flaggy(a) && !flaggy(b)) { a.push(...b); tokens.splice(i, 1); }
  }
  for (const tok of tokens) {
    const str = joinRtl(tok);
    const left = Math.min(...tok.map((f) => f.x)), right = Math.max(...tok.map((f) => f.x + f.w));
    const c = (left + right) / 2;
    const cands = cols.filter((col) => accepts(col.type, str));
    const pool = cands.length ? cands : cols;
    let best = pool[0], bd = Infinity;
    for (const col of pool) { const d = Math.abs(col.center - c); if (d < bd) { bd = d; best = col; } }
    let nearest = cols[0], nd = Infinity;
    for (const col of cols) { const d = Math.abs(col.center - c); if (d < nd) { nd = d; nearest = col; } }
    if (nearest.type === 'flag' && nearest.key !== best.key) warnings.push(`ערך לא מזוהה "${str}" ליד עמודת ${nearest.key}`);
    (byCol[best.key] ||= []).push(...tok);
  }
  const cells: Record<string, string> = {};
  for (const [k, fs] of Object.entries(byCol)) cells[k] = joinRtl(fs);
  return { cells, warnings };
}

export function parseDate(s: string | undefined | null): string | null {
  const m = String(s || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (!m) return null;
  let y = Number(m[3]);
  if (m[3].length === 2) y += y < 80 ? 2000 : 1900; // two-digit years: 00–79 → 20xx
  const mo = Number(m[2]), d = Number(m[1]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
export function parseCurrency(s: string | undefined): string | null {
  const v = String(s || '').replace(/\s/g, '');
  if (!v) return null;
  if (/^ש"?ח$|^₪$|^ILS$/.test(v)) return 'ILS';
  if (/^דולר$|^\$$|^USD$/.test(v)) return 'USD';
  if (/^(אירו|יורו|€|EUR)$/.test(v)) return 'EUR';
  return v;
}
function amountOf(s: string | undefined): number | null {
  if (!s) return null;
  return parseShekels(s.replace(/₪/g, ''));
}
function dateRange(line: Line) {
  const ds = line.frags.filter((f) => RE.date.test(f.str.trim())).sort((a, b) => b.x - a.x).map((f) => parseDate(f.str));
  return ds.length >= 2 ? { from: ds[0]!, to: ds[1]! } : null; // RTL: rightmost date is "from"
}

export interface ParsedCollection {
  rowKey: string; section: 'bank' | 'credit'; page: number; y: number;
  payerName: string; paymentDate: string | null; dateInferred: boolean; endDate: string | null;
  amount: number | null; currency: string | null; amountIls: number | null; fee: number | null;
  purpose: string | null; accountMasked: string | null; isCanceled: boolean; isReturned: boolean; returnReason: string | null;
  cells: Record<string, string>; warnings: string[];
}
export interface SettlementLine { rowKey: string; date: string | null; description: string; kind: 'gross' | 'deduction' | 'other'; amount: number; currency: string; amountIls: number }
export interface Discrepancy { code: string; severity: 'error' | 'warning' | 'info'; message: string }
export interface ParsedReport {
  parserVersion: string; provider: 'tashlumet'; pages: number;
  addressee: string[]; subject: string | null; period: { from: string; to: string } | null;
  collections: ParsedCollection[];
  sections: Record<'bank' | 'credit', { printedSubtotal: number | null; computed: number; count: number; seen: boolean }>;
  grandTotal: { printed: number | null; computed: number };
  settlement: { period: { from: string; to: string } | null; lines: SettlementLine[]; gross: number; deductions: number; printedNet: number | null; computedNet: number } | null;
  cardFeesInfo: number;
  discrepancies: Discrepancy[];
}

const SUBTOTAL = /סה"?כ/;
function sectionOf(text: string): 'bank' | 'credit' | 'grand' | 'settlement' | 'unknown_section' | null {
  if (/תשלומט זיכוי/.test(text)) return 'settlement';
  if (/גביות הו"?'?ק בנקאיות|\(מס"?ב\)/.test(text)) return 'bank';
  if (/גביות באשראי/.test(text)) return 'credit';
  if (/סה"?כ נגבה/.test(text)) return 'grand';
  if (/^פירוט\s/.test(text) && !/פירוט הפעולות/.test(text)) return 'unknown_section';
  return null;
}

export function parseLines(lines: Line[], pages: number): ParsedReport {
  const rep: ParsedReport = {
    parserVersion: PARSER_VERSION, provider: 'tashlumet', pages, addressee: [], subject: null, period: null, collections: [],
    sections: { bank: { printedSubtotal: null, computed: 0, count: 0, seen: false }, credit: { printedSubtotal: null, computed: 0, count: 0, seen: false } },
    grandTotal: { printed: null, computed: 0 }, settlement: null, cardFeesInfo: 0, discrepancies: [],
  };
  const disc = (code: string, severity: Discrepancy['severity'], message: string) => rep.discrepancies.push({ code, severity, message });
  type State = 'preamble' | 'bank' | 'credit' | 'settlement' | 'none';
  let state: State = 'preamble' as State;
  let cols: Col[] | null = null;
  let headerDone = false;
  let lastDate: string | null = null;
  let lastPage = 1;
  let idx = 0;
  let preambleBeforePeriod = true;

  const startSection = (s: 'bank' | 'credit' | 'settlement', i: number) => {
    state = s; cols = null; headerDone = false; lastDate = null;
    if (s !== 'settlement') rep.sections[s].seen = true;
    // header band: following lines containing anchors, up to the first line that parses as data
    const spec = SPECS[s];
    const anchorSet = new Set(spec.flatMap((c) => c.anchors));
    const hdr: Frag[] = [];
    for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
      const l = lines[j];
      if (l.page !== lines[i].page) break;
      if (l.frags.some((f) => /[\d,]+\.\d{2}/.test(f.str))) break; // first data row – headers never carry amounts
      const hits = headerTokens(l.frags).filter((f) => anchorSet.has(f.str.trim())).length;
      if (hits === 0 && hdr.length) break;
      hdr.push(...l.frags); (l as any)._header = true; // header lines (incl. upper line of a two-line header)
    }
    const { cols: c, missing } = buildColumns(spec, hdr);
    if (missing.length) { disc('header_missing', 'error', `לא זוהו כותרות העמודות בסעיף ${s}: ${missing.join(', ')}`); cols = null; }
    else cols = c;
  };

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if ((l as any)._header) continue;
    if (l.page !== lastPage) { lastPage = l.page; }
    const sec = sectionOf(l.text);
    if (sec === 'bank' || sec === 'credit') { startSection(sec, i); continue; }
    if (sec === 'settlement') {
      rep.settlement = { period: dateRange(l), lines: [], gross: 0, deductions: 0, printedNet: null, computedNet: 0 };
      startSection('settlement', i); continue;
    }
    if (sec === 'grand') { rep.grandTotal.printed = amountOf(l.frags.find((f) => /[\d,]+\.\d{2}/.test(f.str))?.str); state = 'none'; continue; }
    if (sec === 'unknown_section') { disc('unknown_section', 'error', `סעיף לא מוכר בדוח: "${l.text}" (עמוד ${l.page})`); state = 'none'; continue; }

    if (state === 'preamble') {
      const range = /בין התאריכים/.test(l.text) ? dateRange(l) : null;
      if (range && !rep.period) { rep.period = range; preambleBeforePeriod = false; continue; }
      if (preambleBeforePeriod) rep.addressee.push(l.text); // report addressee – never an apartment
      else if (!rep.subject) rep.subject = l.text;
      continue;
    }
    if (state === 'none') continue;

    // Repeated header on a later page: rebuild columns from it.
    const spec = SPECS[state];
    const anchorSet = new Set(spec.flatMap((c) => c.anchors));
    const lineHasAmount = l.frags.some((f) => /[\d,]+\.\d{2}/.test(f.str));
    const anchorHits = lineHasAmount ? 0 : headerTokens(l.frags).filter((f) => anchorSet.has(f.str.trim())).length;
    if (anchorHits > 0 && anchorHits < 3 && !lineHasAmount && headerTokens(l.frags).every((f) => anchorSet.has(f.str.trim()) || l.frags.length > 1)) {
      if (l.frags.every((f) => !/\d/.test(f.str))) continue; // upper line of a repeated two-line header
    }
    if (anchorHits >= 3) {
      const band = lines.filter((o) => o.page === l.page && Math.abs(o.y - l.y) <= 14 && headerTokens(o.frags).some((f) => anchorSet.has(f.str.trim())));
      band.forEach((b) => ((b as any)._header = true));
      const { cols: c, missing } = buildColumns(spec, band.flatMap((b) => b.frags));
      if (!missing.length) cols = c;
      continue;
    }
    if (!cols) continue;
    const hasAmount = l.frags.some((f) => /[\d,]+\.\d{2}/.test(f.str));
    if (SUBTOTAL.test(l.text) && hasAmount) {
      const amt = amountOf(l.frags.filter((f) => /[\d,]+\.\d{2}/.test(f.str)).sort((a, b) => a.x - b.x)[0]?.str);
      if (state === 'settlement') rep.settlement!.printedNet = amt;
      else rep.sections[state].printedSubtotal = amt;
      state = 'none';
      continue;
    }
    if (!hasAmount) {
      if (l.text.length > 1) disc('unparsed_line', 'info', `שורה ללא סכום דולגה (עמוד ${l.page}): "${l.text.slice(0, 60)}"`);
      continue;
    }
    const { cells, warnings } = assignCells(cols, l.frags);
    idx++;
    const rowKey = `${state}:p${l.page}:y${Math.round(l.y)}:${idx}`;
    let date = parseDate(cells.date);
    let inferred = false;
    if (!date && lastDate) { date = lastDate; inferred = true; } // date printed once per group – carry within this section only
    if (date) lastDate = date;

    if (state === 'settlement') {
      const amount = Number(((amountOf(cells.amount) ?? 0) / 100).toFixed(2));
      const ils = amountOf(cells.ils) ?? 0;
      const desc = cells.purpose || '';
      const kind: SettlementLine['kind'] = ils < 0 || /עמלה|עמלת/.test(desc) ? 'deduction' : ils > 0 ? 'gross' : 'other';
      rep.settlement!.lines.push({ rowKey, date, description: desc, kind, amount, currency: parseCurrency(cells.currency) || 'ILS', amountIls: ils });
      continue;
    }
    const amount = amountOf(cells.amount);
    const ils = amountOf(cells.ils) ?? (parseCurrency(cells.currency) === 'ILS' ? amount : null);
    if (!cells.payer) warnings.push('חסר שם משלם');
    if (amount === null) warnings.push('סכום לא זוהה');
    if (inferred) warnings.push('התאריך הודפס פעם אחת לקבוצה והושלם מהשורה הקודמת');
    const cur = parseCurrency(cells.currency);
    if (cur && cur !== 'ILS') warnings.push(`מטבע ${cur} – נדרש אישור סכום בשקלים`);
    const sanitized: Record<string, string> = { ...cells };
    if (sanitized.account) sanitized.account = maskTail(sanitized.account, 3);
    if (sanitized.card4) sanitized.card4 = `****${sanitized.card4.slice(-4)}`;
    delete sanitized.expiry; // card expiry is not retained
    const fee = amountOf(cells.fee);
    if (fee) rep.cardFeesInfo += fee;
    const c: ParsedCollection = {
      rowKey, section: state, page: l.page, y: l.y, payerName: cells.payer || '', paymentDate: date, dateInferred: inferred,
      endDate: parseDate(cells.end_date), amount, currency: cur, amountIls: ils, fee,
      purpose: cells.purpose || null,
      accountMasked: state === 'bank' ? [cells.bank, cells.branch, maskTail(cells.account, 3)].filter(Boolean).join('-') : (cells.card4 ? `****${cells.card4.slice(-4)}` : null),
      isCanceled: !!(cells.canceled && cells.canceled.trim()), isReturned: !!(cells.returned && cells.returned.trim()),
      returnReason: cells.return_reason || null, cells: sanitized, warnings,
    };
    rep.collections.push(c);
    rep.sections[state].count++;
    rep.sections[state].computed += ils ?? 0;
  }

  // ---- controls
  for (const s of ['bank', 'credit'] as const) {
    const sec = rep.sections[s];
    if (!sec.seen) continue;
    if (sec.printedSubtotal === null) disc('subtotal_missing', 'warning', `לא נמצא סיכום ביניים לסעיף ${s === 'bank' ? 'הו"ק בנקאיות' : 'אשראי'}`);
    else if (sec.printedSubtotal !== sec.computed) disc('subtotal_mismatch', 'error', `סיכום סעיף ${s === 'bank' ? 'הו"ק' : 'אשראי'} בדוח ${sec.printedSubtotal / 100} ≠ סכום השורות ${sec.computed / 100}`);
  }
  rep.grandTotal.computed = rep.sections.bank.computed + rep.sections.credit.computed;
  if (rep.grandTotal.printed !== null && rep.grandTotal.printed !== rep.grandTotal.computed) disc('total_mismatch', 'error', `סה"כ נגבה בדוח ${rep.grandTotal.printed / 100} ≠ סכום השורות ${rep.grandTotal.computed / 100}`);
  if (rep.settlement) {
    const st = rep.settlement;
    st.gross = st.lines.filter((x) => x.kind === 'gross').reduce((a, b) => a + b.amountIls, 0);
    st.deductions = st.lines.filter((x) => x.kind === 'deduction').reduce((a, b) => a + b.amountIls, 0);
    st.computedNet = st.gross + st.deductions;
    if (st.printedNet !== null && st.printedNet !== st.computedNet) disc('net_mismatch', 'error', `נטו בדוח ${st.printedNet / 100} ≠ ברוטו פחות ניכויים ${st.computedNet / 100}`);
    if (rep.grandTotal.printed !== null && st.gross !== rep.grandTotal.printed) disc('settlement_gross_mismatch', 'warning', `ברוטו בזיכוי (${st.gross / 100}) שונה מסה"כ נגבה (${rep.grandTotal.printed / 100})`);
    const cardFeeDeduction = st.lines.filter((x) => /סליקה/.test(x.description)).reduce((a, b) => a + b.amountIls, 0);
    if (rep.cardFeesInfo && cardFeeDeduction && rep.cardFeesInfo !== -cardFeeDeduction)
      disc('card_fee_info', 'info', `עמלות בשורות האשראי (${rep.cardFeesInfo / 100}) מוצגות לידיעה בלבד; הניכוי בזיכוי (${-cardFeeDeduction / 100}) הוא הקובע ולא נספר פעמיים.`);
  }
  if (!rep.collections.length && !rep.settlement) throw new ImportFormatError('unrecognized', 'מבנה הדוח לא מוכר: לא נמצאו סעיפי גבייה או זיכוי. ייתכן שזו גרסת דוח אחרת – יש לפנות למפתח עם דוגמה.');
  return rep;
}

export async function parseTashlumetPdf(data: Uint8Array): Promise<ParsedReport> {
  if (Buffer.from(data.subarray(0, 5)).toString('latin1') !== '%PDF-') throw new ImportFormatError('not_pdf', 'הקובץ אינו PDF');
  const { pages, frags } = await extractFragments(data);
  if (!frags.length) throw new ImportFormatError('scanned', 'לא נמצא טקסט בקובץ. נראה שזה קובץ סרוק – יש להוריד מהמערכת של תשלומט את הדוח המקורי (PDF טקסטואלי).');
  const hebrew = frags.filter((f) => /[֐-׿]/.test(f.str)).length;
  if (hebrew < 5) throw new ImportFormatError('unrecognized', 'הקובץ אינו נראה כמו דוח תשלומט בעברית.');
  return parseLines(groupLines(frags), pages);
}
