import type { Request } from 'express';
import { isDemo } from '../lib/config.js';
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

export const money = (a: number | null | undefined) => html`<span dir="ltr">${fmtMoney(a ?? 0)}</span>`;
export const csrf = (req: Request) => html`<input type="hidden" name="_csrf" value="${(req as any).session?.csrf ?? (req as any).preCsrf ?? ''}">`;
export function tag(text: string, color: 'green' | 'amber' | 'red' | 'violet' | 'gray') { return html`<span class="tag ${color}">${text}</span>`; }

const ADMIN_NAV: [string, [string, string][]][] = [
  ['ניהול שוטף', [['/admin', 'סקירה כללית'], ['/admin/apartments', 'דירות ודיירים'], ['/admin/imports', 'התאמות וייבוא'], ['/admin/assessments', 'חיובים מיוחדים'],
    ['/admin/receipts', 'קבלות'], ['/admin/expenses', 'הוצאות'], ['/admin/reminders', 'תזכורות'], ['/admin/exports', 'דוחות Excel']]],
  ['קהילת הבניין', [['/admin/tickets', 'פניות ורעיונות'], ['/admin/polls', 'סקרים והצבעות'], ['/admin/documents', 'מסמכים וקשר']]],
  ['מערכת', [['/admin/settings', 'הגדרות'], ['/admin/audit', 'יומן פעולות']]],
];
const RESIDENT_NAV: [string, [string, string][]][] = [['האזור שלי', [['/me', 'החשבון שלי'], ['/tickets', 'פניות ורעיונות'], ['/polls', 'סקרים והצבעות'], ['/docs', 'מסמכים וקשר']]]];

export function page(req: Request, title: string, body: Raw, opts: { bare?: boolean } = {}): string {
  const s = (req as any).session;
  const flash = (req as any).flash as { ok?: string; err?: string } | undefined;
  const flashHtml = html`${flash?.ok ? html`<div class="flash ok" role="status">${flash.ok}</div>` : ''}${flash?.err ? html`<div class="flash err" role="alert">${flash.err}</div>` : ''}`;
  const head = html`<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${title} · בית 16</title><link rel="stylesheet" href="/static/app.css"></head>`;
  const demo = isDemo() ? html`<div class="demo-banner">מצב הדגמה – כל הנתונים בדויים. קבלות מסומנות "הדגמה".</div>` : '';
  if (opts.bare || !s) {
    return html`${head}<body>${demo}<main id="main" class="center">${flashHtml}${body}</main><script src="/static/app.js"></script></body></html>`.s;
  }
  const nav = s.userType === 'admin' ? ADMIN_NAV : RESIDENT_NAV;
  const path = req.path;
  const logoutAction = s.userType === 'admin' ? '/admin/logout' : '/logout';
  return html`${head}<body data-idle-minutes="${s.idleMinutes}"><a class="skip" href="#main">דילוג לתוכן</a>${demo}
<div class="layout"><aside><div class="brand"><span class="mark">16</span><div><b>בית 16</b><small>יהודה המכבי 16 ג׳</small></div></div>
<nav aria-label="ניווט ראשי">${nav.map(([g, items]) => html`<div class="navgroup">${g}</div>${items.map(([href, label]) => html`<a href="${href}" class="${(href === path || (href !== '/admin' && path.startsWith(href + '/'))) ? 'active' : ''}" ${href === path ? raw('aria-current="page"') : ''}>${label}</a>`)}`)}</nav>
<div class="sidefoot">${s.userType === 'admin' ? 'מנהל: ' : 'מחובר/ת: '}<b>${s.name}</b></div></aside>
<div class="work"><header class="top"><div class="muted">${s.userType === 'admin' ? 'ניהול ועד הבית' : 'אזור דיירים'} · ${title}</div>
<form id="logout-form" method="post" action="${logoutAction}" class="inline">${csrf(req)}<button type="submit" class="primary">יציאה</button></form></header>
<main id="main" class="page">${flashHtml}${body}</main></div></div>
<div id="idle-warn" class="idle-warn" role="alert">לא זוהתה פעילות. היציאה תתבצע בעוד <b>60</b> שניות – הזיזו את העכבר כדי להישאר.</div>
<script src="/static/app.js"></script></body></html>`.s;
}

export const empty = (text: string) => html`<div class="empty">${text}</div>`;
export function table(headers: (string | [string, 'num'])[], rows: Raw[], emptyText = 'אין נתונים להצגה') {
  if (!rows.length) return empty(emptyText);
  return html`<div class="tablewrap"><table><thead><tr>${headers.map((h) => Array.isArray(h) ? html`<th class="num" scope="col">${h[0]}</th>` : html`<th scope="col">${h}</th>`)}</tr></thead><tbody>${rows}</tbody></table></div>`;
}
export function field(label: string, input: Raw, hint?: string) { return html`<label class="field">${label}${input}${hint ? html`<small>${hint}</small>` : ''}</label>`; }
export function options(list: [string, string][], selected?: string | null) {
  return list.map(([v, l]) => html`<option value="${v}" ${String(selected ?? '') === v ? raw('selected') : ''}>${l}</option>`);
}
