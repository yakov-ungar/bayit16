/** Normalise Hebrew/English names for matching: strip quotes, punctuation, niqqud, extra spaces. */
export function normName(s: string | null | undefined): string {
  return String(s || '')
    .normalize('NFKC')
    .replace(/[֑-ׇ]/g, '')
    .replace(/["'׳״`.,()\-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}
/** Same set of words regardless of order ("כהן משה" == "משה כהן"). */
export function nameKey(s: string | null | undefined): string {
  return normName(s).split(' ').filter(Boolean).sort().join(' ');
}
export function normAddress(s: string | null | undefined): string {
  return normName(s).replace(/\b(רחוב|רח|שדרות|שד)\b/g, ' ').replace(/\s+/g, '');
}
export function maskTail(s: string | null | undefined, keep = 3): string {
  const v = String(s || '').replace(/\s/g, '');
  if (!v) return '';
  return '•'.repeat(Math.max(0, Math.min(4, v.length - keep))) + v.slice(-keep);
}
/** Israeli phone → wa.me international digits, or null if invalid. */
export function waPhone(phone: string | null | undefined): string | null {
  const d = String(phone || '').replace(/[^\d+]/g, '');
  let digits = d.replace(/^\+/, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0')) digits = '972' + digits.slice(1);
  if (!/^972(5\d{8}|[2-9]\d{7})$/.test(digits)) return null;
  return digits;
}
export function isEmail(s: string | null | undefined): boolean {
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(String(s || ''));
}
/** Fill {placeholders} in a Hebrew template. Unknown keys stay visible. */
export function renderTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{([^{}]+)\}/g, (m, k) => (k in vars ? vars[k] : m));
}
