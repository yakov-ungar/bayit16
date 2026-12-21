import type { Request } from 'express';
import { isDemo } from '../lib/config.js';
import { monthLabel } from '../lib/clock.js';
import { fmtMoney } from '../lib/money.js';

export class Raw { constructor(public s: string) {} toString() { return this.s; } }
export const raw = (s: string) => new Raw(s);
const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (v: unknown) => String(v).replace(/[&<>"']/g, (c) => ESC[c]);

function flat(v: unknown): string {
  if (v === null || v === undefined || v === false || v === true) return '';
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(flat).join('');
  return esc(v);
}
/** Auto-escaping template tag. */
export function html(strings: TemplateStringsArray, ...vals: unknown[]): Raw {
  let out = strings[0];
  for (let i = 0; i < vals.length; i++) out += flat(vals[i]) + strings[i + 1];
  return new Raw(out);
}

// ------------------------------------------------------------------ icons (inline SVG, stroke = currentColor)
const ICON_PATHS: Record<string, string> = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M10 21v-6h4v6"/>',
  building: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M9 7h1M14 7h1M9 11h1M14 11h1M9 15h1M14 15h1M10 21v-3h4v3"/>',
  import: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="m9 14 2 2 4-4"/>',
  tag: '<path d="M20 12 12 20l-8-8V4h8z"/><circle cx="8" cy="8" r="1.5"/>',
  receipt: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6M9 16h3"/>',
  wallet: '<rect x="3" y="6" width="18" height="14" rx="2"/><path d="M3 10h18M16 15h2"/><path d="M6 6V5a2 2 0 0 1 2-2h8"/>',
  bell: '<path d="M6 8a6 6 0 1 1 12 0c0 7 3 8 3 8H3s3-1 3-8"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  sheet: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18"/>',
  message: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>',
  vote: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="m8 12 3 3 5-6"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  settings: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  logout: '<path d="M9 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h3"/><path d="m14 7 5 5-5 5"/><path d="M19 12H9"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  more: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>',
  coins: '<circle cx="12" cy="12" r="9"/><path d="M15 9.5c-.5-1-1.6-1.5-3-1.5-1.7 0-3 .9-3 2.2 0 3 6 1.6 6 4.6 0 1.3-1.3 2.2-3 2.2-1.4 0-2.6-.6-3-1.6M12 6v2M12 16v2"/>',
  alert: '<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17h.01"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M2 20h20"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  download: '<path d="M12 4v11"/><path d="m7 10 5 5 5-5"/><path d="M5 20h14"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
  phone: '<path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  shield: '<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z"/><path d="m9 12 2 2 4-4"/>',
  install: '<rect x="6" y="2" width="12" height="20" rx="2"/><path d="M12 7v7"/><path d="m9 11 3 3 3-3"/><path d="M11 18h2"/>',
  arrow: '<path d="m10 6-6 6 6 6"/><path d="M4 12h16"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
};
export function icon(name: string, cls = 'ico'): Raw {
  return raw(`<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICON_PATHS[name] ?? ''}</svg>`);
}

export const money = (a: number | null | undefined) => html`<span class="money" dir="ltr">${fmtMoney(a ?? 0)}</span>`;
export const csrf = (req: Request) => html`<input type="hidden" name="_csrf" value="${(req as any).session?.csrf ?? (req as any).preCsrf ?? ''}">`;
export function tag(text: string, color: 'green' | 'amber' | 'red' | 'violet' | 'gray') { return html`<span class="tag ${color}">${text}</span>`; }

type NavItem = [href: string, label: string, icon: string];
const ADMIN_NAV: [string, NavItem[]][] = [
  ['ניהול שוטף', [['/admin', 'סקירה כללית', 'home'], ['/admin/monthly', 'ניהול חודשי', 'calendar'], ['/admin/apartments', 'דירות ודיירים', 'building'], ['/admin/debts', 'ניהול חובות', 'alert'], ['/admin/imports', 'התאמות וייבוא', 'import'],
    ['/admin/assessments', 'חיובים מיוחדים', 'tag'], ['/admin/receipts', 'קבלות', 'receipt'], ['/admin/expenses', 'הוצאות', 'wallet'],
    ['/admin/reminders', 'תזכורות', 'bell'], ['/admin/exports', 'דוחות Excel', 'sheet']]],
  ['קהילת הבניין', [['/admin/tickets', 'פניות ורעיונות', 'message'], ['/admin/polls', 'סקרים והצבעות', 'vote'], ['/admin/documents', 'מסמכים וקשר', 'folder']]],
  ['מערכת', [['/admin/settings', 'הגדרות', 'settings'], ['/admin/audit', 'יומן פעולות', 'history']]],
];
const RESIDENT_NAV: [string, NavItem[]][] = [['האזור שלי', [['/me', 'החשבון שלי', 'home'], ['/tickets', 'פניות ורעיונות', 'message'], ['/polls', 'סקרים והצבעות', 'vote'], ['/docs', 'מסמכים וקשר', 'folder']]]];
const ADMIN_TABS: NavItem[] = [['/admin', 'סקירה', 'home'], ['/admin/apartments', 'דירות', 'building'], ['/admin/imports', 'ייבוא', 'import'], ['/admin/tickets', 'פניות', 'message']];
const RESIDENT_TABS: NavItem[] = [['/me', 'החשבון', 'home'], ['/tickets', 'פניות', 'message'], ['/polls', 'הצבעות', 'vote'], ['/docs', 'מסמכים', 'folder']];

const isActive = (href: string, path: string) => href === path || (href !== '/admin' && path.startsWith(href + '/'));

function head(title: string): Raw {
  return html`<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex"><meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#4f4a9a" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#16172a" media="(prefers-color-scheme: dark)">
<meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default"><meta name="apple-mobile-web-app-title" content="בית 16">
<link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/static/icons/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/static/icons/apple-touch-icon.png">
<link rel="preload" href="/static/fonts/heebo-hebrew-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<title>${title} · בית 16</title><link rel="stylesheet" href="/static/app.css?v=16"></head>`;
}
const brand = html`<div class="brand"><span class="mark" aria-hidden="true">16</span><div><b>בית 16</b><small>יהודה המכבי 16 · כניסה ג׳</small></div></div>`;

export function page(req: Request, title: string, body: Raw, opts: { bare?: boolean; corner?: { href: string; label: string; icon: string } } = {}): string {
  const s = (req as any).session;
  const flash = (req as any).flash as { ok?: string; err?: string } | undefined;
  const flashHtml = html`${flash?.ok ? html`<div class="flash ok" role="status">${icon('check')}<span>${flash.ok}</span></div>` : ''}${flash?.err ? html`<div class="flash err" role="alert">${icon('alert')}<span>${flash.err}</span></div>` : ''}`;
  const demo = isDemo() ? html`<div class="demo-banner">מצב הדגמה · כל הנתונים בדויים · קבלות מסומנות "הדגמה"</div>` : '';
  const script = html`<script src="/static/app.js?v=6" defer></script>`;
  if (opts.bare || !s) {
    const corner = opts.corner ? html`<div class="bare-top"><a class="corner-switch" href="${opts.corner.href}">${icon(opts.corner.icon)}<span>${opts.corner.label}</span></a></div>` : '';
    return html`${head(title)}<body class="bare">${demo}${corner}<main id="main" class="auth">${brand}${flashHtml}${body}</main>${script}</body></html>`.s;
  }
  const admin = s.userType === 'admin';
  const nav = admin ? ADMIN_NAV : RESIDENT_NAV;
  const tabs = admin ? ADMIN_TABS : RESIDENT_TABS;
  const path = req.path;
  const logoutAction = admin ? '/admin/logout' : '/logout';
  const initial = String(s.name || '?').trim().charAt(0);
  return html`${head(title)}<body class="${admin ? 'is-admin' : 'is-resident'}" data-idle-minutes="${s.idleMinutes}"><a class="skip" href="#main">דילוג לתוכן</a>${demo}
<div class="shell">
  <aside class="sidebar" id="sidebar" aria-label="תפריט ראשי">
    <div class="sidebar-head">${brand}<button type="button" class="iconbtn only-mobile" data-nav-close aria-label="סגירת התפריט">${icon('close')}</button></div>
    <nav>${nav.map(([g, items]) => html`<div class="navgroup">${g}</div>${items.map(([href, label, ic]) => html`<a href="${href}" class="navlink ${isActive(href, path) ? 'active' : ''}" ${href === path ? raw('aria-current="page"') : ''}>${icon(ic)}<span>${label}</span></a>`)}`)}</nav>
    <div class="sidefoot"><span class="avatar" aria-hidden="true">${initial}</span><div><b>${s.name}</b><small>${admin ? 'מנהל הוועד' : 'דייר/ת'}</small></div></div>
    <button type="button" class="btn ghost install-btn" data-install hidden>${icon('install')}<span>התקנת האפליקציה</span></button>
  </aside>
  <div class="scrim" data-nav-close aria-hidden="true"></div>
  <div class="main-col">
    <header class="appbar">
      <button type="button" class="iconbtn menu-btn" data-nav-open aria-controls="sidebar" aria-expanded="false" aria-label="פתיחת התפריט">${icon('menu')}</button>
      <div class="appbar-title"><small>${admin ? 'ניהול ועד הבית' : 'אזור דיירים'}</small><b>${title}</b></div>
      ${admin ? html`<details class="menu quick-add"><summary class="btn primary small" aria-label="פעולה חדשה">${icon('plus')}<span>פעולה חדשה</span></summary><div class="menu-body">
        <a class="menu-item" href="/admin/pay">${icon('coins')}<span><b>רישום תשלום</b><small>כסף שהתקבל מדייר</small></span></a>
        <a class="menu-item" href="/admin/debt">${icon('calendar')}<span><b>רישום חוב</b><small>מי חייב, כמה, ובאיזו תקופה ישלם</small></span></a>
        <a class="menu-item" href="/admin/expenses#new">${icon('wallet')}<span><b>הוספת הוצאה</b><small>חשבון ספק עם חשבונית</small></span></a>
        <a class="menu-item" href="/admin/imports#upload">${icon('import')}<span><b>ייבוא דוח תשלומט</b><small>העלאת PDF לבדיקה</small></span></a>
        <a class="menu-item" href="/admin/assessments#new">${icon('tag')}<span><b>חיוב מיוחד</b><small>מעלית, גג, שיפוץ</small></span></a>
        <a class="menu-item" href="/admin/polls#new">${icon('vote')}<span><b>הצבעה חדשה</b><small>שאלה לכל הדירות</small></span></a>
        <a class="menu-item" href="/admin/apartments#add-apt">${icon('building')}<span><b>הוספת דירה</b></span></a></div></details>` : ''}
      <form id="logout-form" method="post" action="${logoutAction}">${csrf(req)}<button type="submit" class="btn ghost logout">${icon('logout')}<span>יציאה</span></button></form>
    </header>
    <main id="main" class="page">${flashHtml}${body}</main>
  </div>
</div>
<nav class="tabbar" aria-label="ניווט מהיר">${tabs.map(([href, label, ic]) => html`<a href="${href}" class="${isActive(href, path) ? 'active' : ''}" ${href === path ? raw('aria-current="page"') : ''}>${icon(ic)}<span>${label}</span></a>`)}${admin ? html`<button type="button" data-nav-open aria-controls="sidebar" aria-label="עוד">${icon('more')}<span>עוד</span></button>` : ''}</nav>
<div id="idle-warn" class="idle-warn" role="alert">לא זוהתה פעילות. היציאה תתבצע בעוד <b>60</b> שניות – געו במסך כדי להישאר.</div>
${script}</body></html>`.s;
}

export const empty = (text: string, ic = 'folder') => html`<div class="empty">${icon(ic, 'ico ico-lg')}<p>${text}</p></div>`;

/** Table that becomes labelled cards on small screens (each <td> gets data-label from its header). */
/** Header: 'label', or [label, flags] where flags may include 'num' (numeric) and 'opt' (hidden in phone card view). */
type Header = string | [string, string];
export function table(headers: Header[], rows: Raw[], emptyText = 'אין נתונים להצגה') {
  if (!rows.length) return empty(emptyText);
  const labels = headers.map((h) => (Array.isArray(h) ? h[0] : h));
  const opt = headers.map((h) => Array.isArray(h) && h[1].includes('opt'));
  const labelled = rows.map((r) => {
    let i = 0;
    return raw(r.s.replace(/<td(?=[\s>])/g, () => { const k = i++; const l = labels[k] ?? ''; return `<td${l ? ` data-label="${esc(l)}"` : ''}${opt[k] ? ' data-opt' : ''}`; }));
  });
  return html`<div class="tablewrap"><table class="rtable"><thead><tr>${headers.map((h) => Array.isArray(h) ? html`<th class="${h[1].includes('num') ? 'num' : ''}" scope="col">${h[0]}</th>` : html`<th scope="col">${h}</th>`)}</tr></thead><tbody>${labelled}</tbody></table></div>`;
}
export function field(label: string, input: Raw, hint?: string) { return html`<label class="field"><span class="label">${label}</span>${input}${hint ? html`<small>${hint}</small>` : ''}</label>`; }
export function options(list: [string, string][], selected?: string | null) {
  return list.map(([v, l]) => html`<option value="${v}" ${String(selected ?? '') === v ? raw('selected') : ''}>${l}</option>`);
}
/** KPI tile. */
export function kpi(label: string, value: Raw | string | number, sub?: Raw | string, o: { icon?: string; tone?: 'featured' | 'good' | 'warn' | 'bad' } = {}) {
  return html`<div class="card metric ${o.tone ?? ''}">${o.icon ? html`<span class="metric-ico">${icon(o.icon)}</span>` : ''}<span class="metric-label">${label}</span><strong>${value}</strong>${sub ? html`<span class="metric-sub">${sub}</span>` : ''}</div>`;
}
/** Compact "פעולות" disclosure menu for secondary / destructive actions. */
export function actionsMenu(content: Raw, label = 'פעולות') {
  return html`<details class="menu"><summary class="btn ghost small">${icon('more')}<span>${label}</span></summary><div class="menu-body">${content}</div></details>`;
}
/** Sticky in-page section links. */
export function sectionNav(items: [href: string, label: string][]) {
  return html`<nav class="section-nav" aria-label="קפיצה לאזור בדף">${items.map(([h, l]) => html`<a href="${h}">${l}</a>`)}</nav>`;
}

/** Render generated dues descriptions that were stored before month numbers were shown. */
export function chargeDescription(charge: { kind: string; period: string | null; description: string }): string {
  if (charge.kind !== 'dues' || !charge.period) return charge.description;
  const label = `דמי ועד ${monthLabel(charge.period)}`;
  return charge.description === label.replace(/ \(\d+\)/, '') ? label : charge.description;
}

/** Hebrew month picker (value "YYYY-MM"), replaces the browser's English <input type=month>. */
export function monthSelect(name: string, selected: string, o: { from?: string; months?: number; required?: boolean; label?: string } = {}) {
  const sel = selected.slice(0, 7);
  const [sy, sm] = (o.from ?? sel).slice(0, 7).split('-').map(Number);
  const startIdx = sy * 12 + (sm - 1) - (o.from ? 0 : 24);
  const count = o.months ?? 36;
  const opts: [string, string][] = [];
  for (let i = 0; i < count; i++) {
    const idx = startIdx + i; const y = Math.floor(idx / 12), m = (idx % 12) + 1;
    const value = `${y}-${String(m).padStart(2, '0')}`;
    opts.push([value, monthLabel(value)]);
  }
  if (!opts.some(([v]) => v === sel)) opts.push([sel, /^\d{4}-(0[1-9]|1[0-2])$/.test(sel) ? monthLabel(sel) : sel]);
  return html`<select name="${name}" ${o.required ? raw('required') : ''} ${o.label ? raw(`aria-label="${esc(o.label)}"`) : ''}>${options(opts, sel)}</select>`;
}

/** Styled upload field in Hebrew: drop zone, chosen file name and size, clear button (enhanced by app.js). */
export function fileInput(name: string, o: { accept?: string; required?: boolean; hint?: string; label?: string; compact?: boolean } = {}) {
  const id = `f-${name}-${Math.random().toString(36).slice(2, 8)}`;
  return html`<div class="dropzone ${o.compact ? 'compact' : ''}" data-dropzone>
    <input type="file" id="${id}" name="${name}" ${o.accept ? raw(`accept="${esc(o.accept)}"`) : ''} ${o.required ? raw('required') : ''} class="dz-input">
    <label for="${id}" class="dz-label">${icon('download', 'ico dz-ico')}<span class="dz-text"><b>${o.label ?? 'בחירת קובץ'}</b><small>${o.hint ?? 'או גררו את הקובץ לכאן'}</small></span></label>
    <div class="dz-file" hidden>${icon('receipt', 'ico')}<span class="dz-name"></span><small class="dz-size"></small><button type="button" class="iconbtn dz-clear" aria-label="הסרת הקובץ שנבחר">${icon('close')}</button></div>
  </div>`;
}

/** Friendly "not found / no access" page body. */
export function notFound(title = 'הדף לא נמצא', text = 'ייתכן שהקישור שגוי או שאין לכם הרשאה לצפות בו.', back = '/') {
  return html`<div class="card notfound">${icon('search', 'ico ico-lg')}<h1>${title}</h1><p>${text}</p><a class="btn primary" href="${back}">${icon('arrow')}<span>חזרה</span></a></div>`;
}

/** Back link shown above a page title. */
export const backLink = (href: string, label: string) => html`<a class="back" href="${href}">${icon('arrow')}<span>${label}</span></a>`;
