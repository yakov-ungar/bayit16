/** CLI: parse a provider PDF locally and print controls only (no payer names) – for private verification. */
import fs from 'node:fs';
import { parseTashlumetPdf } from './tashlumet.js';
import { fmtMoneyExact } from '../lib/money.js';

export async function checkPdfFile(file: string) {
  if (!file) throw new Error('usage: npm run import:check -- <file.pdf>');
  const r = await parseTashlumetPdf(new Uint8Array(fs.readFileSync(file)));
  const m = (v: number | null | undefined) => (v === null || v === undefined ? '—' : fmtMoneyExact(v));
  console.log(`parser ${r.parserVersion} · pages ${r.pages} · period ${r.period?.from} → ${r.period?.to}`);
  console.log(`candidate collections: ${r.collections.length} (bank ${r.sections.bank.count}, credit ${r.sections.credit.count})`);
  console.log(`bank subtotal printed ${m(r.sections.bank.printedSubtotal)} / computed ${m(r.sections.bank.computed)}`);
  console.log(`credit subtotal printed ${m(r.sections.credit.printedSubtotal)} / computed ${m(r.sections.credit.computed)}`);
  console.log(`gross printed ${m(r.grandTotal.printed)} / computed ${m(r.grandTotal.computed)}`);
  if (r.settlement) console.log(`settlement ${r.settlement.period?.from}: gross ${m(r.settlement.gross)} deductions ${m(r.settlement.deductions)} net printed ${m(r.settlement.printedNet)} / computed ${m(r.settlement.computedNet)}`);
  console.log('row amounts:', r.collections.map((c) => `${c.section}:${(c.amountIls ?? 0) / 100}${c.dateInferred ? '*' : ''}${c.isCanceled ? '(בוטל)' : ''}${c.isReturned ? '(החזרה)' : ''}`).join(' '));
  for (const d of r.discrepancies) console.log(`[${d.severity}] ${d.message}`);
}
