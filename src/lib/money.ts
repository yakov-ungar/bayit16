/** Money is integer agorot everywhere. */
export function parseShekels(input: unknown): number | null {
  if (input === null || input === undefined) return null;
  let s = String(input).trim().replace(/[₪\s,]/g, '').replace(/ש"?ח/g, '');
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (s.endsWith('-')) { neg = !neg; s = s.slice(0, -1); }
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  const v = Number(whole) * 100 + Number((frac + '00').slice(0, 2));
  return neg ? -v : v;
}
export function fmtMoney(agorot: number | null | undefined): string {
  if (agorot === null || agorot === undefined || Number.isNaN(agorot)) return '';
  const neg = agorot < 0;
  const abs = Math.abs(agorot);
  const s = (abs / 100).toLocaleString('en-US', { minimumFractionDigits: abs % 100 ? 2 : 0, maximumFractionDigits: 2 });
  return `${neg ? '-' : ''}₪${s}`;
}
export function fmtMoneyExact(agorot: number): string {
  const neg = agorot < 0; const abs = Math.abs(agorot);
  return `${neg ? '-' : ''}₪${(abs / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
export const toShekels = (agorot: number) => Math.round(agorot) / 100;
