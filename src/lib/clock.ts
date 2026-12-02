import { config, devToolsEnabled } from './config.js';

export const TZ = 'Asia/Jerusalem';
let override: string | null = null;

/** Tests and demo mode can pin "today". Never honoured in production. */
export function setToday(d: string | null) { override = d; }

const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const hourFmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false });

/** Today's business date in Asia/Jerusalem, 'YYYY-MM-DD'. */
export function today(now: Date = new Date()): string {
  if (devToolsEnabled()) {
    if (override) return override;
    if (config.demoToday) return config.demoToday;
  }
  return fmt.format(now);
}
export function jerusalemHour(now: Date = new Date()): number {
  return Number(hourFmt.format(now)) % 24;
}

const p2 = (n: number) => String(n).padStart(2, '0');
function parts(d: string) { const [y, m, dd] = d.split('-').map(Number); return { y, m, d: dd }; }
export function iso(y: number, m: number, d: number) { return `${y}-${p2(m)}-${p2(d)}`; }
export function daysInMonth(y: number, m: number) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
export function addDays(d: string, n: number): string {
  const { y, m, d: dd } = parts(d);
  const t = new Date(Date.UTC(y, m - 1, dd + n));
  return iso(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}
export function monthStart(d: string): string { const { y, m } = parts(d); return iso(y, m, 1); }
export function monthEnd(d: string): string { const { y, m } = parts(d); return iso(y, m, daysInMonth(y, m)); }
export function addMonths(d: string, n: number): string {
  const { y, m, d: dd } = parts(d);
  const idx = y * 12 + (m - 1) + n;
  const ny = Math.floor(idx / 12), nm = (idx % 12) + 1;
  return iso(ny, nm, Math.min(dd, daysInMonth(ny, nm)));
}
/** Due date for a month and configured due day (clamped to month length). */
export function dueDateFor(month: string, dueDay: number): string {
  const { y, m } = parts(month);
  return iso(y, m, Math.min(dueDay, daysInMonth(y, m)));
}
export function monthsBetween(fromMonth: string, toMonth: string): string[] {
  const out: string[] = [];
  let cur = monthStart(fromMonth);
  const end = monthStart(toMonth);
  while (cur <= end) { out.push(cur); cur = addMonths(cur, 1); }
  return out;
}
export function diffDays(a: string, b: string): number {
  const pa = parts(a), pb = parts(b);
  return Math.round((Date.UTC(pa.y, pa.m - 1, pa.d) - Date.UTC(pb.y, pb.m - 1, pb.d)) / 86400000);
}
export function isIsoDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const { y, m, d } = parts(s);
  return m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);
}
const HEB_MONTHS = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];
export function monthLabel(d: string, includeYear = true): string {
  const { y, m } = parts(d);
  const label = `${HEB_MONTHS[m - 1]} (${m})`;
  return includeYear ? `${label} ${y}` : label;
}
export function fmtDate(d: string | null | undefined): string {
  if (!d) return '';
  const { y, m, d: dd } = parts(String(d).slice(0, 10));
  return `${p2(dd)}/${p2(m)}/${y}`;
}
export function fmtDateTime(t: Date | string | null | undefined): string {
  if (!t) return '';
  return new Intl.DateTimeFormat('he-IL', { timeZone: TZ, dateStyle: 'short', timeStyle: 'short' }).format(new Date(t));
}

const partsFmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** Instant → Israel wall-clock {date:'YYYY-MM-DD', time:'HH:MM'}. */
export function toJerusalem(t: Date | string): { date: string; time: string } {
  const p = Object.fromEntries(partsFmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
/** Israel wall-clock date + time → instant (handles daylight saving time). */
export function fromJerusalem(date: string, time: string): Date {
  const [y, m, d] = date.split('-').map(Number); const [hh, mm] = time.split(':').map(Number);
  let guess = Date.UTC(y, m - 1, d, hh, mm);
  for (let i = 0; i < 2; i++) {
    const j = toJerusalem(new Date(guess));
    const [jy, jm, jd] = j.date.split('-').map(Number); const [jh, jmin] = j.time.split(':').map(Number);
    guess += Date.UTC(y, m - 1, d, hh, mm) - Date.UTC(jy, jm - 1, jd, jh, jmin);
  }
  return new Date(guess);
}
