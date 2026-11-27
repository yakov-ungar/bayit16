import PDFDocument from 'pdfkit';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import bidiFactory from 'bidi-js';

const bidi = bidiFactory();
const here = path.dirname(fileURLToPath(import.meta.url));
export const FONT_REGULAR = path.resolve(here, '../../assets/fonts/DejaVuSans.ttf');
export const FONT_BOLD = path.resolve(here, '../../assets/fonts/DejaVuSans-Bold.ttf');
// When compiled to dist/src/lib the relative path differs by one level.
function font(p: string) { return p.includes(`${path.sep}dist${path.sep}`) ? p.replace(`${path.sep}dist${path.sep}`, path.sep) : p; }

/** Logical → visual order for one line (PDF draws glyphs left-to-right). */
export function visual(text: string, mirror = true): string {
  const levels = bidi.getEmbeddingLevels(text, 'rtl');
  const chars = Array.from(text);
  if (chars.length !== text.length) return text; // astral chars – leave as is
  if (mirror) bidi.getMirroredCharactersMap(text, levels).forEach((rep, i) => { chars[i] = rep; });
  for (const [s, e] of bidi.getReorderSegments(text, levels)) {
    const seg = chars.slice(s, e + 1).reverse();
    chars.splice(s, e - s + 1, ...seg);
  }
  return chars.join('');
}

/** For each logical index, its position in the visual string (and the mirrored char to draw). */
export function visualMap(text: string): { visual: string; pos: number[]; glyph: string[] } {
  const levels = bidi.getEmbeddingLevels(text, 'rtl');
  const n = text.length;
  const idx = Array.from({ length: n }, (_, i) => i);
  const glyph = Array.from(text);
  bidi.getMirroredCharactersMap(text, levels).forEach((rep, i) => { glyph[i] = rep; });
  for (const [s, e] of bidi.getReorderSegments(text, levels)) {
    const seg = idx.slice(s, e + 1).reverse();
    idx.splice(s, e - s + 1, ...seg);
  }
  const pos = new Array(n);
  idx.forEach((logical, visualPos) => { pos[logical] = visualPos; });
  return { visual: idx.map((i) => glyph[i]).join(''), pos, glyph };
}

export function newDoc(opts: PDFKit.PDFDocumentOptions = {}) {
  const doc = new PDFDocument({ size: 'A4', margin: 40, ...opts });
  doc.registerFont('he', font(FONT_REGULAR));
  doc.registerFont('he-bold', font(FONT_BOLD));
  doc.font('he');
  return doc;
}

/**
 * pdfkit/fontkit lays out a single Hebrew "word" right-to-left by reversing its glyphs, and drops spaces
 * at direction changes. So: compute the correct visual order with the Unicode bidi algorithm, join with
 * non-breaking spaces (one run), and hand fontkit the reverse so its own reversal yields the visual order.
 */
export function pdfText(text: string): string {
  if (!/[\u0590-\u05FF]/.test(text)) return text;
  const swap: Record<string, string> = { '(': ')', ')': '(', '[': ']', ']': '[' }; // fontkit mirrors brackets in RTL runs
  return Array.from(visual(text, false)).reverse().map((c) => swap[c] ?? c).join('').replace(/ /g, '\u00A0');
}

/** Draw RTL text whose right edge is at x. */
export function rtl(doc: PDFKit.PDFDocument, text: string, rightX: number, y: number, o: { size?: number; bold?: boolean; color?: string } = {}) {
  doc.font(o.bold ? 'he-bold' : 'he').fontSize(o.size ?? 11).fillColor(o.color ?? '#24263c');
  const v = pdfText(text);
  const w = doc.widthOfString(v);
  doc.text(v, rightX - w, y, { lineBreak: false });
  return w;
}

export function toBuffer(doc: PDFKit.PDFDocument): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
}
