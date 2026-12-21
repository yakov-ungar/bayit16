import type { Express, Request } from 'express';
import { pool, q, one } from '../lib/db.js';
import { config, devToolsEnabled } from '../lib/config.js';
import { fmtDate, fmtDateTime, today, monthLabel, monthStart, monthEnd, isIsoDate, toJerusalem, fromJerusalem } from '../lib/clock.js';
import { parseShekels, fmtMoneyExact } from '../lib/money.js';
import { UserError } from '../lib/errors.js';
import { waPhone, isEmail } from '../lib/text.js';
import { audit } from '../lib/audit.js';
import { uploadReport, decideRow, bulkConfirmClear, batchCounts, refreshProposals, Decision } from '../services/imports.js';
import { openCharges, apartmentStatus } from '../services/ledger.js';
import { getReminderSettings, saveReminderSettings, renderReminder, remindableOverdue, whatsappHandoff, scheduleReminders, sendDueEmails } from '../services/reminders.js';
import { rateLimited } from '../services/auth.js';
import { retryNow, sendTestEmail } from '../services/mail.js';
import { createPoll, updatePoll, setPollStatus, pollResults, respondTicket, saveDocument, archiveDocument, saveContact, removeContact, saveExpense, archiveExpense, EXPENSE_CATEGORIES } from '../services/community.js';
import { buildWorkbook } from '../services/reports.js';
import { setTerms } from '../services/ledger.js';
import { loadFile } from '../services/files.js';
import { chargeDescription, page, html, raw, csrf, money, table, field, tag, options, empty, Raw, kpi, icon, fileInput, notFound, backLink, actionsMenu, monthSelect } from './html.js';
import { action, setFlash, upload, requireCsrf } from './app.js';
import { actorOf, intParam } from './guards.js';
import { ticketStatus } from './resident.js';
import { shekels, reqDate } from './admin.js';

const ROW_STATUS: Record<string, [string, 'gray' | 'amber' | 'green' | 'violet' | 'red']> = {
  staged: ['ממתין', 'amber'], deferred: ['נדחה לבדיקה', 'gray'], linked: ['קושר לתשלום קיים', 'green'], posted: ['נרשם תשלום חדש', 'green'], reversed: ['בוטל תשלום מקורי', 'red'], skipped: ['דולג', 'gray'],
};
/** One plain sentence: what the system recommends for a report row. */
function headline(r: any): { text: string; tone: 'green' | 'amber' | 'red' | 'violet' | 'gray' } {
  const p = r.proposal || {};
  if (!['staged', 'deferred'].includes(r.status)) {
    const m: Record<string, string> = { linked: `קושר לתשלום קיים #${r.payment_id}`, posted: `נרשם תשלום חדש #${r.payment_id}`, reversed: `בוטל התשלום המקורי #${r.payment_id}`, skipped: `דולג${r.decision_note ? ': ' + r.decision_note : ''}` };
    return { text: m[r.status] ?? r.status, tone: 'gray' };
  }
  if (r.collision_row_ids?.length) return { text: 'ייתכן שזו כפילות של דוח קודם – לבדוק לפני רישום', tone: 'amber' };
  if (p.action === 'reverse') return { text: 'החזרה/ביטול בדוח – לבחור איזה תשלום לבטל', tone: 'red' };
  if (p.action === 'skip') return { text: 'עסקה מבוטלת בדוח – כנראה לדלג', tone: 'gray' };
  if (!r.apartment_id) return { text: r.match_kind === 'unmatched' ? 'לא זוהתה דירה – לבחור דירה' : 'יש כמה דירות אפשריות – לבחור דירה', tone: 'amber' };
  if (p.action === 'link') return { text: `לקשר לתשלום שכבר נרשם (#${p.paymentId}) – בלי הכנסה או קבלה נוספת`, tone: p.clear ? 'green' : 'amber' };
  if (p.action === 'replacement') return { text: 'התשלום סומן "לא שולם" אבל הדוח מראה שהגיע – לרשום תשלום חלופי?', tone: 'amber' };
  if (p.action === 'new' && p.clear) return { text: 'לרשום תשלום חדש לדמי הוועד', tone: 'green' };
  if (p.action === 'new') return { text: p.credit > 0 ? `לרשום תשלום חדש – להחליט על ${(p.credit / 100).toLocaleString('en-US')}₪ שלא שויכו` : 'לרשום תשלום חדש – לבדוק את החלוקה', tone: 'amber' };
  return { text: 'דורש בדיקה', tone: 'amber' };
}
const pollDeadline = (b: any) => (isIsoDate(b.deadline_date) && /^\d{2}:\d{2}$/.test(String(b.deadline_time)) ? fromJerusalem(b.deadline_date, b.deadline_time).toISOString() : String(b.deadline || ''));
const AUDIT_HE: Record<string, string> = {
  'payment.create': 'רישום תשלום', 'payment.cancel': 'סימון "לא שולם"', 'allocation.create': 'שיוך תשלום לחיוב', 'allocation.reverse': 'ביטול שיוך',
  'charge.create': 'יצירת חיוב', 'charge.void': 'ביטול חיוב', 'receipt.cancel': 'ביטול קבלה', 'plan.create': 'יצירת הסדר חוב', 'plan.cancel': 'ביטול הסדר חוב',
  'terms.set': 'שינוי תנאי חיוב', 'apartment.create': 'הוספת דירה', 'apartment.update': 'עדכון פרטי דירה', 'apartment.archive': 'העברת דירה לארכיון',
  'resident.create': 'הוספת דייר', 'resident.update': 'עדכון דייר', 'alias.add': 'אישור שם משלם', 'alias.update': 'עריכת שם משלם', 'plan.update_details': 'עריכת פרטי הסדר', 'alias.remove': 'הסרת שם משלם',
  'import.upload': 'העלאת דוח', 'import.row.link': 'קישור שורת דוח', 'import.row.new': 'רישום שורת דוח', 'import.row.reverse': 'החזרה מדוח', 'import.row.skip': 'דילוג על שורת דוח', 'import.row.defer': 'דחיית שורת דוח', 'import.view_original': 'צפייה בדוח המקורי',
  'assessment.create': 'חיוב מיוחד', 'expense.create': 'הוספת הוצאה', 'expense.update': 'עדכון הוצאה', 'expense.archive': 'הסרת הוצאה',
  'reminders.settings': 'הגדרות תזכורות', 'whatsapp.open': 'פתיחת וואטסאפ', 'ticket.create': 'פנייה חדשה', 'ticket.respond': 'תגובה לפנייה',
  'poll.create': 'יצירת הצבעה', 'poll.update': 'עדכון הצבעה', 'poll.open': 'פתיחת הצבעה', 'poll.closed': 'סגירת הצבעה', 'poll.vote': 'הצבעה',
  'document.create': 'הוספת מסמך', 'document.update': 'עדכון מסמך', 'document.replace': 'החלפת קובץ מסמך', 'document.archive': 'הסרת מסמך',
  'contact.save': 'שמירת איש קשר', 'contact.remove': 'הסרת איש קשר', 'settings.update': 'עדכון הגדרות', 'export.xlsx': 'הורדת Excel',
  'session.start': 'כניסה למערכת', 'login.link_requested': 'בקשת קישור כניסה',
};
const rowTag = (s: string) => tag(ROW_STATUS[s]?.[0] ?? s, ROW_STATUS[s]?.[1] ?? 'gray');
const sevTag = (s: string) => (s === 'error' ? tag('שגיאה', 'red') : s === 'warning' ? tag('אזהרה', 'amber') : tag('מידע', 'gray'));

function filterRows(rows: any[], f: string) {
  switch (f) {
    case 'clear': return rows.filter((r) => r.status === 'staged' && r.proposal?.clear);
    case 'existing': return rows.filter((r) => r.proposal?.action === 'link' || r.status === 'linked');
    case 'ambiguous': return rows.filter((r) => r.status === 'staged' && !r.proposal?.clear && r.match_kind !== 'unmatched' && !r.is_canceled && !r.is_returned);
    case 'returns': return rows.filter((r) => r.is_canceled || r.is_returned);
    case 'unmatched': return rows.filter((r) => r.match_kind === 'unmatched' && ['staged', 'deferred'].includes(r.status));
    case 'done': return rows.filter((r) => !['staged', 'deferred'].includes(r.status));
    default: return rows;
  }
}

export function adminRoutes2(app: Express) {
  // ------------------------------------------------------------ imports
  app.get('/admin/imports', async (req, res, next) => {
    try {
      const batches = await q(pool, 'SELECT b.*, a.name AS uploader FROM import_batches b LEFT JOIN admins a ON a.id=b.uploaded_by ORDER BY b.id DESC LIMIT 50');
      const items: Raw[] = [];
      for (const b of batches) {
        const c = await batchCounts(pool, b.id);
        const done = c.total - c.unresolved, pct = c.total ? Math.round((done / c.total) * 100) : 0;
        items.push(html`<a class="list-item wrap" href="/admin/imports/${b.id}"><span class="li-ico ${b.status === 'error' ? 'red' : b.status === 'completed' ? 'green' : 'amber'}">${icon(b.status === 'error' ? 'alert' : b.status === 'completed' ? 'check' : 'import')}</span>
          <span class="li-main"><b>ייבוא #${b.id} · ${b.period_from ? `${fmtDate(b.period_from)} – ${fmtDate(b.period_to)}` : 'ללא תקופה'}</b><small>הועלה ${fmtDateTime(b.created_at)}${b.uploader ? ` · ${b.uploader}` : ''}${b.summary?.grossPrinted != null ? ` · ברוטו ${(b.summary.grossPrinted / 100).toLocaleString('en-US')}₪` : ''}</small></span>
          <span class="li-side">${b.status === 'error' ? tag('הקובץ לא נקרא', 'red') : html`<span class="batch-progress"><small>${done}/${c.total} שורות טופלו</small><span class="bar"><i style="width:${pct}%"></i></span></span>`}${b.status === 'completed' ? tag('הושלם', 'green') : ''}</span></a>`);
      }
      res.send(page(req, 'התאמות וייבוא', html`<div class="heading"><div><h1>ייבוא דוח תשלומט</h1><p>מעלים את דוח "פירוט פעולות" (PDF). שום יתרה לא משתנה עד שמאשרים כל שורה.</p></div></div>
        <div class="card" id="upload"><h2>${icon('import')} העלאת דוח חדש</h2>
          <form method="post" action="/admin/imports" enctype="multipart/form-data" class="stack"><input type="hidden" name="_csrf" value="${req.session!.csrf}">
            ${fileInput('report', { accept: 'application/pdf', required: true, label: 'בחירת דוח PDF מתשלומט', hint: 'או גררו את הקובץ לכאן · PDF מקורי בלבד' })}
            <div class="actions"><button class="primary">${icon('check')}<span>העלאה ובדיקה</span></button><small class="muted">${icon('shield')} הקובץ נשמר באופן פרטי, רק למנהל. אותו קובץ לא ייקלט פעמיים.</small></div></form></div>
        <div class="card"><h2>${icon('history')} דוחות שהועלו</h2>${items.length ? html`<div class="list">${items}</div>` : empty('עדיין לא הועלו דוחות', 'import')}</div>`));
    } catch (e) { next(e); }
  });
  app.post('/admin/imports', upload.single('report'), requireCsrf, action(async (req) => {
    if (!req.file) throw new UserError('לא נבחר קובץ');
    const id = await uploadReport(actorOf(req), { buffer: req.file.buffer, originalName: req.file.originalname });
    return `/admin/imports/${id}`;
  }, () => '/admin/imports'));

  app.get('/admin/imports/:id', async (req, res, next) => {
    try {
      const b = await one(pool, 'SELECT * FROM import_batches WHERE id=$1', [intParam(req.params.id)]);
      if (!b) return res.status(404).send(page(req, 'לא נמצא', html`<h1>הייבוא לא נמצא</h1>`));
      const f = String(req.query.f || 'all');
      await refreshProposals(pool, b.id); // always show matches based on everything learned so far
      const all = await q(pool, `SELECT r.*, a.number AS apt_number FROM import_rows r LEFT JOIN apartments a ON a.id=r.apartment_id WHERE r.batch_id=$1 ORDER BY r.id`, [b.id]);
      const rows = filterRows(all, f);
      const settle = await q(pool, 'SELECT * FROM import_settlement_lines WHERE batch_id=$1 ORDER BY id', [b.id]);
      const c = await batchCounts(pool, b.id);
      const s = b.summary || {};
      const clearCount = filterRows(all, 'clear').length;
      const F: [string, string][] = [['all', 'הכל'], ['clear', 'התאמות ברורות'], ['existing', 'רישום קיים'], ['ambiguous', 'דורש החלטה'], ['returns', 'החזרות/ביטולים'], ['unmatched', 'לא מזוהה'], ['done', 'טופלו']];
      res.send(page(req, `ייבוא #${b.id}`, html`<div class="heading"><div><h1>ייבוא #${b.id} · תשלומט</h1>
          <p>${s.period ? html`תקופת גבייה ${fmtDate(s.period.from)}–${fmtDate(s.period.to)}` : ''} ${s.settlement?.period ? html` · זיכוי בתאריך ${fmtDate(s.settlement.period.from)}` : ''} · מפענח ${b.parser_version} · <a href="/admin/imports/${b.id}/file" target="_blank" rel="noopener">הקובץ המקורי</a></p></div>
          ${clearCount ? html`<form method="post" action="/admin/imports/${b.id}/bulk" data-confirm="לאשר ${clearCount} התאמות ברורות? שורות מבוטלות, מוחזרות, כפולות או לא ודאיות לא ייכללו.">${csrf(req)}<button class="primary">אישור ${clearCount} התאמות ברורות</button></form>` : ''}</div>
        ${b.status === 'error' ? html`<div class="flash err">${b.error}</div>` : ''}
        ${(b.discrepancies || []).length ? html`<div class="card"><h2>בדיקות ופערים</h2><ul>${b.discrepancies.map((d: any) => html`<li>${sevTag(d.severity)} ${d.message}</li>`)}</ul></div>` : ''}
        ${b.status !== 'error' ? html`<div class="kpis">
          ${kpi('סה״כ נגבה (ברוטו)', money(s.grossPrinted), html`${s.candidates} גביות · הו״ק ${money(s.bank?.printedSubtotal)} · אשראי ${money(s.credit?.printedSubtotal)}`, { icon: 'coins', tone: 'featured' })}
          ${kpi('זיכוי נטו מתשלומט', s.settlement ? money(s.settlement.netPrinted ?? s.settlement.netComputed) : '—', s.settlement ? html`ברוטו ${money(s.settlement.gross)} · ניכויים ${money(s.settlement.deductions)} · ${s.settlement.netComputed === s.settlement.netPrinted ? '✓ החישוב תואם' : '✗ החישוב לא תואם'}` : 'אין סעיף זיכוי', { icon: 'wallet', tone: s.settlement && s.settlement.netComputed !== s.settlement.netPrinted ? 'bad' : 'good' })}
          ${kpi('שורות שטופלו', `${c.total - c.unresolved}/${c.total}`, `${c.linked} קושרו · ${c.posted} נרשמו · ${c.reversed} החזרות · ${c.skipped} דולגו`, { icon: 'check', tone: c.unresolved ? 'warn' : 'good' })}
          ${kpi('עמלות בשורות האשראי', money(s.cardFeesInfo), 'לידיעה בלבד – לא מקטין את זיכוי הדייר', { icon: 'receipt' })}</div>` : ''}
        ${settle.length ? html`<details class="card"><summary>התאמת זיכוי (${settle.length} שורות)</summary>${table(['תאריך', 'תיאור', 'סוג', ['סכום מקורי', 'num'], 'מטבע', ['בש״ח', 'num']], settle.map((l) => html`<tr><td>${fmtDate(l.line_date)}</td><td>${l.description}</td><td>${l.kind === 'gross' ? 'ברוטו' : l.kind === 'deduction' ? 'ניכוי' : 'אחר'}</td><td class="num">${l.amount.toFixed(2)}</td><td>${l.currency}</td><td class="num">${money(l.amount_ils)}</td></tr>`))}
          <p class="muted">סכום בדולר מוצג לצד השווי בשקלים; רק השווי בשקלים נכנס לחישוב, כך שאין ספירה כפולה.</p></details>` : ''}
        <nav class="filters" aria-label="סינון שורות">${F.map(([k, l]) => html`<a href="?f=${k}" class="${k === f ? 'active' : ''}">${l} (${filterRows(all, k).length})</a>`)}</nav>
        ${table(['משלם', 'תאריך', ['סכום', 'num'], 'מה לעשות', ''], rows.map((r) => { const h = headline(r); return html`<tr class="${['staged', 'deferred'].includes(r.status) ? '' : 'done'}">
          <td><b>${r.payer_name || '—'}</b><br>${r.apt_number ? tag(`דירה ${r.apt_number}`, r.match_kind === 'clear' ? 'green' : 'amber') : tag(r.match_kind === 'unmatched' ? 'לא מזוהה' : 'לא ודאי', r.match_kind === 'unmatched' ? 'red' : 'amber')}
            <small class="muted"> · ${r.section === 'bank' ? 'הו״ק' : 'אשראי'}${r.account_masked ? html` <span dir="ltr">${r.account_masked}</span>` : ''}</small></td>
          <td>${fmtDate(r.payment_date)}${r.date_inferred ? html`<br><small class="muted">תאריך קבוצתי</small>` : ''}${r.end_date ? html`<br><small class="muted">סיום הו״ק ${fmtDate(r.end_date)}</small>` : ''}</td>
          <td class="num"><b>${money(r.amount_ils)}</b></td>
          <td><span class="reco ${h.tone}">${h.text}</span>${r.is_canceled ? html` ${tag('מבוטל בדוח', 'red')}` : ''}${r.is_returned ? html` ${tag('החזרה', 'red')}` : ''}
            <details class="why"><summary>למה?</summary><ul class="evidence">${(r.proposal?.reasons || []).map((x: string) => html`<li>${x}</li>`)}${(r.warnings || []).filter((w: string) => !w.startsWith('ערך לא מזוהה')).map((w: string) => html`<li>${w}</li>`)}<li class="muted">מקור: ${r.row_key}</li></ul></details></td>
          <td>${['staged', 'deferred'].includes(r.status) ? html`<a class="btn small ${h.tone === 'green' ? 'primary' : ''}" href="/admin/import-rows/${r.id}">${r.status === 'deferred' ? 'נדחה · לטפל' : 'טיפול'}</a>` : rowTag(r.status)}</td></tr>`; }), 'אין שורות בסינון זה')}`));
    } catch (e) { next(e); }
  });
  app.get('/admin/imports/:id/file', async (req, res, next) => {
    try {
      const b = await one(pool, 'SELECT file_id FROM import_batches WHERE id=$1', [intParam(req.params.id)]);
      const f = b && (await loadFile(pool, b.file_id));
      if (!f) return res.status(404).send('not found');
      await audit(pool, actorOf(req), 'import.view_original', 'import', req.params.id, {});
      res.set('Content-Type', 'application/pdf').set('Content-Disposition', 'inline').send(f.buffer);
    } catch (e) { next(e); }
  });
  app.post('/admin/imports/:id/bulk', action(async (req, res) => {
    const r = await bulkConfirmClear(actorOf(req), intParam(req.params.id));
    setFlash(res, r.failed.length ? { err: `אושרו ${r.ok}. ${r.failed.length} שורות לא אושרו: ${r.failed.map((f) => f.error).join('; ')}` } : { ok: `אושרו ${r.ok} התאמות ברורות` });
  }));

  app.get('/admin/import-rows/:rid', async (req, res, next) => {
    try {
      const r = await one(pool, 'SELECT * FROM import_rows WHERE id=$1', [intParam(req.params.rid)]);
      if (!r) return res.status(404).send(page(req, 'לא נמצא', html`<h1>השורה לא נמצאה</h1>`));
      const apts = await q(pool, 'SELECT id, number, family_name FROM apartments WHERE archived_at IS NULL ORDER BY length(number), number');
      const aptId = intParam(req.query.apt) > 0 ? intParam(req.query.apt) : r.apartment_id;
      const charges = aptId ? await openCharges(pool, aptId) : [];
      const pays = aptId ? await q(pool, `SELECT p.* FROM payments p WHERE p.apartment_id=$1 AND p.payment_date BETWEEN $2::date - 60 AND $2::date + 60 ORDER BY abs(p.payment_date - $2::date) LIMIT 15`, [aptId, r.payment_date || today()]) : [];
      const sug = new Map<number, number>((r.proposal?.allocations || []).filter(() => aptId === r.apartment_id).map((a: any) => [a.chargeId, a.amount]));
      const st = aptId ? await apartmentStatus(pool, aptId) : null;
      const h = headline(r);
      const aptRow = aptId ? apts.find((x) => x.id === aptId) : null;
      const knownName = r.match_kind === 'clear' && r.apartment_id === aptId;
      const rememberBox = aptRow && r.payer_name && !knownName ? html`<label class="check option remember"><input type="checkbox" name="remember" checked> לזכור ש״${r.payer_name}״ משלם/ת עבור דירה ${aptRow.number} – בדוחות הבאים זה יזוהה לבד</label>` : '';
      const samePays = pays.filter((p) => p.status === 'active' && p.amount === r.amount_ils);
      res.send(page(req, 'טיפול בשורת דוח', html`<a class="back" href="/admin/imports/${r.batch_id}">${icon('arrow')}<span>חזרה לייבוא #${r.batch_id}</span></a>
        <div class="heading"><div><h1>${r.payer_name || 'משלם לא ידוע'} · ${money(r.amount_ils)}</h1><p>${fmtDate(r.payment_date)} · ${r.section === 'bank' ? 'הוראת קבע' : 'אשראי'}${r.purpose ? ` · "${r.purpose}"` : ''}</p></div></div>
        <div class="reco-banner ${h.tone}">${icon(h.tone === 'green' ? 'check' : 'alert')}<div><b>המלצת המערכת</b><p>${h.text}</p>
          <details class="why"><summary>למה?</summary><ul class="evidence">${(r.proposal?.reasons || []).map((x: string) => html`<li>${x}</li>`)}${(r.warnings || []).map((x: string) => html`<li>${x}</li>`)}
          ${r.end_date ? html`<li>תאריך סיום הוראת קבע: ${fmtDate(r.end_date)} (אינו תאריך תשלום)</li>` : ''}${r.date_inferred ? html`<li>התאריך הודפס פעם אחת לקבוצה והושלם מהשורה הקודמת</li>` : ''}
          ${r.is_returned ? html`<li>החזרה: ${r.return_reason || 'כן'}</li>` : ''}<li class="muted">מקור בדוח: ${r.row_key}</li></ul></details></div></div>
        <div class="card step"><h2><span class="stepnum">1</span>לאיזו דירה שייך התשלום?</h2>
          <form method="get" class="actions"><select name="apt" aria-label="דירה"><option value="">בחירת דירה…</option>${options(apts.map((a) => [String(a.id), `${a.number} · ${a.family_name}`]), aptId ? String(aptId) : '')}</select><button>${aptId ? 'החלפה' : 'בחירה'}</button></form>
          ${(r.proposal?.candidates || []).length ? html`<div class="chips">${r.proposal.candidates.map((c: any) => html`<a class="chip" href="?apt=${c.apartmentId}">דירה ${c.number} · ${c.why}</a>`)}</div>` : ''}
          ${aptId ? html`<details><summary>לזכור את "${r.payer_name}" כמשלם של הדירה הזו</summary><form method="post" action="/admin/apartments/${aptId}/aliases" class="actions">${csrf(req)}<input type="hidden" name="alias" value="${r.payer_name}"><input name="note" placeholder="קרבה, למשל: סבתא (לא חובה)" maxlength="80"><button>אישור שם משלם</button></form><p class="muted">בפעם הבאה השורות שלו יזוהו לבד.</p></details>` : ''}</div>
        ${aptId ? html`<div class="card step"><h2><span class="stepnum">2</span>מה לעשות עם הכסף?</h2>
          ${r.is_canceled || r.is_returned ? html`<p>בחרו את התשלום שהוחזר או בוטל. השיוכים שלו יבוטלו והקבלה תסומן כמבוטלת (ולא תימחק).</p>
            <form method="post" action="/admin/import-rows/${r.id}" class="stack">${csrf(req)}<input type="hidden" name="action" value="reverse">
            ${pays.filter((p) => p.status === 'active').length ? pays.filter((p) => p.status === 'active').map((p) => html`<label class="check option"><input type="radio" name="paymentId" value="${p.id}" required> <b>${money(p.amount)}</b> · ${fmtDate(p.payment_date)} · ${p.source === 'automatic' ? 'אוטומטי' : p.source === 'manual' ? 'ידני' : 'ייבוא'} · #${p.id}</label>`) : empty('אין תשלום פעיל לבטל בדירה הזו')}
            <button class="danger">ביטול התשלום שנבחר</button></form>` : html`
          <div class="choice ${r.proposal?.action === 'link' ? 'recommended' : ''}"><h3>${icon('check')} התשלום כבר רשום אצלי ${r.proposal?.action === 'link' ? tag('מומלץ', 'green') : ''}</h3><p class="muted">קישור בלבד – לא נוספת הכנסה ולא קבלה.</p>
            ${samePays.length ? html`<form method="post" action="/admin/import-rows/${r.id}" class="stack">${csrf(req)}<input type="hidden" name="action" value="link">
            ${samePays.map((p) => html`<label class="check option"><input type="radio" name="paymentId" value="${p.id}" required ${r.proposal?.paymentId === p.id ? raw('checked') : ''}> <b>${money(p.amount)}</b> · ${fmtDate(p.payment_date)} · ${p.source === 'automatic' ? 'אוטומטי' : p.source === 'manual' ? 'ידני' : 'ייבוא'} · #${p.id}</label>`)}
            ${rememberBox}<button class="${r.proposal?.action === 'link' ? 'primary' : ''}">קישור לתשלום שנבחר</button></form>` : html`<p class="muted">אין בדירה תשלום רשום באותו סכום.</p>`}</div>
          <div class="choice ${r.proposal?.action === 'new' || r.proposal?.action === 'replacement' ? 'recommended' : ''}"><h3>${icon('plus')} זה כסף חדש – לרשום תשלום ${r.proposal?.action === 'new' || r.proposal?.action === 'replacement' ? tag('מומלץ', 'green') : ''}</h3>
            <p class="muted">${st && st.plan ? 'הדירה בהסדר חוב. ' : ''}החלוקה המוצעת כבר ממולאת. חיוב מיוחד – רק אם בטוחים. מה שלא משויך נשמר כזכות.</p>
            <form method="post" action="/admin/import-rows/${r.id}" class="stack" id="split">${csrf(req)}<input type="hidden" name="action" value="new"><input type="hidden" name="apartmentId" value="${aptId}"><input type="hidden" id="amount" value="${(r.amount_ils / 100).toFixed(2)}">
              ${r.proposal?.canceledPaymentId ? html`<label class="check option"><input type="checkbox" name="replaces" value="${r.proposal.canceledPaymentId}" checked> זהו תשלום חלופי לתשלום #${r.proposal.canceledPaymentId} שסומן "לא שולם"</label>` : ''}
              ${table(['חיוב', 'מועד', ['פתוח', 'num'], 'סכום לשיוך (₪)'], charges.map((c) => html`<tr><td>${chargeDescription(c)} ${c.plan_id ? tag('בהסדר', 'violet') : ''}${c.kind === 'special' ? tag('חיוב מיוחד', 'amber') : ''}</td><td>${fmtDate(c.due_date)}</td><td class="num">${money(c.open)}</td>
                <td><div class="alloc-cell"><input data-alloc name="alloc_${c.id}" inputmode="decimal" placeholder="0" value="${sug.get(c.id) ? (sug.get(c.id)! / 100).toFixed(2) : ''}"><button type="button" class="btn ghost small" data-fill="${(c.open / 100).toFixed(2)}">מלא</button></div></td></tr>`), 'אין חיובים פתוחים – הכל יישמר כזכות')}
              <div class="split-bar"><p id="split-sum"></p></div>${field('הערה (לא חובה)', html`<input name="note" maxlength="200">`)}${rememberBox}<button class="${r.proposal?.action === 'link' ? '' : 'primary'}">רישום תשלום והפקת קבלה</button></form></div>`}</div>` : ''}
        <details class="card"><summary>${icon('more')} לא עכשיו – דילוג או דחייה</summary><div class="actions"><form method="post" action="/admin/import-rows/${r.id}" class="actions">${csrf(req)}<input type="hidden" name="action" value="skip"><input name="note" required placeholder="סיבת דילוג (חובה)" maxlength="160"><button>דילוג על השורה</button></form>
          <form method="post" action="/admin/import-rows/${r.id}">${csrf(req)}<input type="hidden" name="action" value="defer"><button>דחייה לבדיקה מאוחרת</button></form></div></details>`));
    } catch (e) { next(e); }
  });
  app.post('/admin/import-rows/:rid', action(async (req, res) => {
    const rid = intParam(req.params.rid);
    const row = await one(pool, 'SELECT batch_id FROM import_rows WHERE id=$1', [rid]);
    const a = String(req.body.action);
    let d: Decision;
    const remember = req.body.remember === 'on';
    if (a === 'link') d = { action: 'link', paymentId: intParam(req.body.paymentId), remember };
    else if (a === 'reverse') d = { action: 'reverse', paymentId: intParam(req.body.paymentId) };
    else if (a === 'skip') d = { action: 'skip', note: String(req.body.note || '') };
    else if (a === 'defer') d = { action: 'defer' };
    else if (a === 'new') {
      const allocations: { chargeId: number; amount: number }[] = [];
      for (const [k, v] of Object.entries(req.body)) if (k.startsWith('alloc_') && String(v).trim()) { const x = parseShekels(v); if (x === null || x < 0) throw new UserError('סכום שיוך לא תקין'); if (x) allocations.push({ chargeId: Number(k.slice(6)), amount: x }); }
      d = { action: 'new', apartmentId: intParam(req.body.apartmentId), allocations, replacesPaymentId: intParam(req.body.replaces) > 0 ? intParam(req.body.replaces) : null, note: req.body.note, remember };
    } else throw new UserError('פעולה לא מוכרת');
    await decideRow(actorOf(req), rid, d);
    await refreshProposals(pool); // rows of the same payer – in this report and in any other open report – now match
    setFlash(res, { ok: remember ? 'השורה טופלה, והשם נשמר לדירה – בפעם הבאה יזוהה לבד' : 'השורה טופלה' });
    return `/admin/imports/${row?.batch_id}`;
  }));

  // ------------------------------------------------------------ receipts
  app.get('/admin/receipts', async (req, res, next) => {
    try {
      const qs = String(req.query.q || '').trim().slice(0, 60);
      const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : '';
      const st = ['valid', 'canceled'].includes(String(req.query.status)) ? String(req.query.status) : '';
      const pg = Math.max(1, Number(req.query.page) || 1), per = 30;
      const where: string[] = [], params: unknown[] = [];
      if (qs) { params.push(`%${qs}%`); where.push(`(r.number::text ILIKE $${params.length} OR r.snapshot->>'payerName' ILIKE $${params.length} OR r.snapshot->'apartment'->>'number' = $${params.length + 1})`); params.push(qs); }
      if (month) { params.push(`${month}-01`); where.push(`date_trunc('month', p.payment_date)::date = $${params.length}`); }
      if (st === 'valid') where.push('r.canceled_at IS NULL'); if (st === 'canceled') where.push('r.canceled_at IS NOT NULL');
      const W = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const total = (await one(pool, `SELECT count(*)::int n FROM receipts r JOIN payments p ON p.id=r.payment_id ${W}`, params))!.n;
      const list = await q(pool, `SELECT r.*, p.payment_date, p.apartment_id, (r.snapshot->>'total')::bigint AS total, r.snapshot->'apartment'->>'number' AS apt, r.snapshot->>'payerName' AS payer, rr.number AS replaces
          FROM receipts r JOIN payments p ON p.id=r.payment_id LEFT JOIN receipts rr ON rr.id=r.replaces_receipt_id ${W} ORDER BY r.number DESC LIMIT ${per} OFFSET ${(pg - 1) * per}`, params);
      const b = await one(pool, 'SELECT receipts_live FROM building WHERE id=1');
      const pages = Math.max(1, Math.ceil(total / per));
      const link = (n: number) => `?${new URLSearchParams({ ...(qs ? { q: qs } : {}), ...(month ? { month } : {}), ...(st ? { status: st } : {}), page: String(n) })}`;
      res.send(page(req, 'קבלות', html`<div class="heading"><div><h1>קבלות</h1><p>${total} קבלות${qs || month || st ? ' בסינון הנוכחי' : ''}. מספר קבלה נשמר גם בהדפסה חוזרת.</p></div></div>
        ${!b.receipts_live ? html`<div class="info-banner">${icon('alert')}<span>נוסח הקבלה ומספורה ממתינים לאישור רואה חשבון, ולכן הקבלות מסומנות בהתאם. <a href="/admin/settings#issuer">לפרטי המנפיק</a></span></div>` : ''}
        <div class="card"><form method="get" class="toolbar"><label class="search">${icon('search')}<input type="search" name="q" value="${qs}" placeholder="מספר קבלה, משלם או מספר דירה" aria-label="חיפוש קבלה"></label>
          <select name="month" aria-label="חודש"><option value="">כל החודשים</option>${options(Array.from({ length: 18 }, (_, i) => { const d = new Date(Date.UTC(Number(today().slice(0, 4)), Number(today().slice(5, 7)) - 1 - i, 1)); const v = d.toISOString().slice(0, 7); return [v, monthLabel(v)] as [string, string]; }), month)}</select>
          <select name="status" aria-label="מצב"><option value="">כל הקבלות</option>${options([['valid', 'תקפות'], ['canceled', 'מבוטלות']], st)}</select><button>${icon('search')}<span>סינון</span></button>${qs || month || st ? html`<a class="btn ghost" href="/admin/receipts">ניקוי</a>` : ''}</form>
        ${table(['מספר', 'דירה', 'משלם', 'תאריך תשלום', ['סכום', 'num'], 'מצב', ''], list.map((r) => html`<tr><td><b>${r.number}</b></td><td><a href="/admin/apartments/${r.apartment_id}">${r.apt}</a></td><td>${r.payer}</td><td>${fmtDate(r.payment_date)}</td><td class="num">${money(r.total)}</td>
          <td>${r.canceled_at ? html`${tag('מבוטלת', 'red')} <small>${r.cancel_reason}</small>` : tag('תקפה', 'green')}${r.replaces ? html` <small>מחליפה ${r.replaces}</small>` : ''}${r.is_demo ? html` ${tag('הדגמה', 'amber')}` : ''}</td>
          <td><a class="btn small" href="/receipts/${r.id}.pdf" target="_blank" rel="noopener">${icon('receipt')}<span>פתיחה</span></a></td></tr>`), qs || month || st ? 'אין קבלות שמתאימות לסינון' : 'עדיין לא הופקו קבלות')}
        ${pages > 1 ? html`<nav class="pager" aria-label="עמודים">${pg > 1 ? html`<a class="btn small" href="${link(pg - 1)}">הקודם</a>` : ''}<span class="muted">עמוד ${pg} מתוך ${pages}</span>${pg < pages ? html`<a class="btn small" href="${link(pg + 1)}">הבא</a>` : ''}</nav>` : ''}</div>`));
    } catch (e) { next(e); }
  });
  // ------------------------------------------------------------ expenses
  app.get('/admin/expenses', async (req, res, next) => {
    try {
      const from = isIsoDate(req.query.from) ? req.query.from : monthStart(today()).slice(0, 4) + '-01-01';
      const to = isIsoDate(req.query.to) ? req.query.to : monthEnd(today());
      const list = await q(pool, 'SELECT * FROM expenses WHERE archived_at IS NULL AND expense_date BETWEEN $1 AND $2 ORDER BY expense_date DESC, id DESC', [from, to]);
      const edit = intParam(req.query.edit) > 0 ? await one(pool, 'SELECT * FROM expenses WHERE id=$1 AND archived_at IS NULL', [intParam(req.query.edit)]) : null;
      const commitmentId = intParam(req.query.commitment);
      const commitment = !edit && commitmentId > 0 ? await one(pool, `SELECT c.* FROM expense_commitments c
        WHERE c.id=$1 AND c.canceled_at IS NULL AND NOT EXISTS
          (SELECT 1 FROM expenses e WHERE e.commitment_id=c.id AND e.archived_at IS NULL)`, [commitmentId]) : null;
      if (!edit && commitmentId > 0 && !commitment) throw new UserError('ההתחייבות כבר שולמה או בוטלה', 404);
      const draft = edit ?? commitment;
      const total = list.reduce((s, e) => s + Number(e.amount), 0);
      const byCat = new Map<string, number>(); for (const e of list) byCat.set(e.category, (byCat.get(e.category) || 0) + Number(e.amount));
      const y = today().slice(0, 4), m0 = monthStart(today()), pm = monthStart(new Date(Date.UTC(Number(y), Number(today().slice(5, 7)) - 2, 1)).toISOString().slice(0, 10));
      const presets: [string, string, string][] = [['החודש', m0, monthEnd(m0)], ['החודש הקודם', pm, monthEnd(pm)], ['השנה', `${y}-01-01`, `${y}-12-31`], ['השנה שעברה', `${Number(y) - 1}-01-01`, `${Number(y) - 1}-12-31`]];
      res.send(page(req, 'הוצאות', html`<div class="heading"><div><h1>הוצאות</h1><p>תשלומים של הוועד לספקים. תשלום לחברת המעליות הוא הוצאה – לא חיוב לדיירים.</p></div><div class="actions"><a class="btn primary" href="#new">${icon('plus')}<span>הוספת הוצאה</span></a></div></div>
        <div class="card"><form method="get" class="toolbar" id="exp-range"><label class="field"><span class="label">מתאריך</span><input type="date" name="from" value="${from}"></label><label class="field"><span class="label">עד תאריך</span><input type="date" name="to" value="${to}"></label><button>הצגה</button></form>
          <div class="chips">${presets.map(([l, f, t]) => html`<button type="button" class="chip" data-from="${f}" data-to="${t}" data-form="#exp-range" data-submit>${l}</button>`)}</div>
          <div class="kpis">${kpi('סה״כ בתקופה', money(total), `${list.length} הוצאות`, { icon: 'wallet', tone: 'featured' })}${[...byCat.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([c, v]) => kpi(c, money(v), `${Math.round((v / Math.max(1, total)) * 100)}% מהתקופה`, { icon: 'tag' }))}</div>
          ${table(['תאריך', 'ספק', 'קטגוריה', ['תיאור', 'opt'], ['סכום', 'num'], 'חשבונית', ''], list.map((e) => html`<tr><td>${fmtDate(e.expense_date)}</td><td><b>${e.supplier}</b></td><td>${e.category}</td><td>${e.description || ''}</td><td class="num">${money(e.amount)}</td>
            <td>${e.invoice_file_id ? html`<a class="btn small ghost" href="/files/${e.invoice_file_id}" target="_blank" rel="noopener">${icon('receipt')}<span>צפייה</span></a>` : tag('חסרה חשבונית', 'amber')}</td>
            <td><div class="actions"><a class="btn small" href="?edit=${e.id}&from=${from}&to=${to}#new">${icon('settings')}<span>עריכת הוצאה</span></a>${actionsMenu(html`<form method="post" action="/admin/expenses/${e.id}/archive" data-confirm="להסיר את ההוצאה מהרשימה? היא תישמר ביומן הפעולות.">${csrf(req)}<label class="field"><span class="label">סיבה</span><input name="reason" required value="נרשמה בטעות"></label><button class="danger">הסרת ההוצאה</button></form>`)}</div></td></tr>`), 'אין הוצאות בתקופה הזו')}</div>
        <div class="card" id="new"><h2>${icon(edit ? 'settings' : 'plus')} ${edit ? 'עריכת הוצאה' : commitment ? 'רישום תשלום לספק' : 'הוספת הוצאה'}</h2><form method="post" action="/admin/expenses${edit ? `/${edit.id}` : ''}" enctype="multipart/form-data" class="stack"><input type="hidden" name="_csrf" value="${req.session!.csrf}">${commitment ? html`<input type="hidden" name="commitmentId" value="${commitment.id}">` : ''}<div class="fields">
          ${field('תאריך', html`<input type="date" name="date" required value="${edit?.expense_date ?? today()}">`)}${field('ספק', html`<input name="supplier" required maxlength="80" value="${draft?.supplier ?? ''}" placeholder="למשל: חברת החשמל">`)}
          ${field('קטגוריה', html`<select name="category">${options(EXPENSE_CATEGORIES.map((c) => [c, c]), draft?.category)}</select>`)}${field('סכום (₪)', html`<input name="amount" required inputmode="decimal" value="${draft ? (draft.amount / 100).toFixed(2) : ''}" placeholder="0.00">`)}</div>
          ${field('תיאור (לא חובה)', html`<input name="description" maxlength="200" value="${draft?.description ?? ''}">`)}
          ${fileInput('invoice', { accept: 'application/pdf,image/*', label: edit?.invoice_file_id ? 'החלפת החשבונית (לא חובה)' : 'צירוף חשבונית', hint: 'PDF או צילום · עד 10MB' })}
          <div class="actions"><button class="primary">${icon('check')}<span>${edit ? 'שמירת השינויים' : 'הוספת ההוצאה'}</span></button>${edit ? html`<a class="btn" href="/admin/expenses">ביטול</a>` : ''}</div></form></div>`));
    } catch (e) { next(e); }
  });
  const expenseInput = (req: Request) => ({ date: reqDate(req.body.date), supplier: String(req.body.supplier || ''), category: String(req.body.category || ''), description: req.body.description, amount: shekels(req.body.amount),
    invoice: req.file ? { buffer: req.file.buffer, originalName: req.file.originalname } : null });
  app.post('/admin/expenses', upload.single('invoice'), requireCsrf, action(async (req) => { const input = expenseInput(req);
    const commitmentId = intParam(req.body.commitmentId);
    if (commitmentId > 0 && input.date > today()) throw new UserError('תאריך תשלום בפועל אינו יכול להיות בעתיד');
    await saveExpense(actorOf(req), { ...input, commitmentId: commitmentId > 0 ? commitmentId : undefined });
    return commitmentId > 0 ? `/admin/monthly?month=${input.date.slice(0, 7)}` : '/admin/expenses'; }));
  app.post('/admin/expenses/:id', upload.single('invoice'), requireCsrf, action(async (req) => { await saveExpense(actorOf(req), { id: intParam(req.params.id), ...expenseInput(req) }); return '/admin/expenses'; }));
  app.post('/admin/expenses/:id/archive', action(async (req) => { await archiveExpense(actorOf(req), intParam(req.params.id), String(req.body.reason || '')); }));

  // ------------------------------------------------------------ reminders
  app.get('/admin/reminders', async (req, res, next) => {
    try {
      const s = await getReminderSettings();
      const apts = await q(pool, 'SELECT id, number, family_name FROM apartments WHERE archived_at IS NULL ORDER BY length(number), number');
      const eligible: Raw[] = [];
      let preview: { subject: string; body: string } | null = null;
      for (const a of apts) {
        const { amount, status } = await remindableOverdue(pool, a.id, today(), s.graceDays);
        if (amount <= 0) continue;
        const residents = await q(pool, `SELECT * FROM residents WHERE apartment_id=$1 AND occupancy_start <= $2 AND (occupancy_end IS NULL OR occupancy_end >= $2) ORDER BY id`, [a.id, today()]);
        if (!preview && residents[0]) preview = await renderReminder(pool, a.id, residents[0].full_name, amount, today());
        eligible.push(html`<div class="list-item wrap"><span class="li-ico red">${icon('bell')}</span><span class="li-main"><b><a href="/admin/apartments/${a.id}">דירה ${a.number}</a> · משפחת ${a.family_name}</b><small>בפיגור ${(amount / 100).toLocaleString('en-US')}₪${status.plan ? ` · תשלומי הסדר עתידיים (לא נכללים): ${(status.planFuture / 100).toLocaleString('en-US')}₪` : ''}</small></span>
          <span class="li-side">${residents.length ? residents.map((r) => html`<span class="recipient">${r.full_name} ${isEmail(r.email) ? (r.receive_reminders ? tag('דוא״ל', 'green') : tag('ביקש לא לקבל', 'gray')) : tag('אין דוא״ל', 'amber')}
            ${waPhone(r.phone) ? html`<form method="post" action="/admin/whatsapp" class="inline">${csrf(req)}<input type="hidden" name="residentId" value="${r.id}"><button class="btn small ghost">${icon('phone')}<span>וואטסאפ</span></button></form>` : tag(r.phone ? 'טלפון לא תקין' : 'אין טלפון', 'amber')}</span>`) : tag('אין דיירים פעילים', 'amber')}</span></div>`);
      }
      const history = await q(pool, `SELECT o.*, r.full_name, rm.apartment_id, a.number FROM email_outbox o LEFT JOIN residents r ON r.id=o.resident_id LEFT JOIN reminders rm ON rm.id=o.reminder_id LEFT JOIN apartments a ON a.id=rm.apartment_id
          WHERE o.kind='reminder' ORDER BY o.id DESC LIMIT 60`);
      const failedLogin = (await one(pool, `SELECT count(*)::int n FROM email_outbox WHERE kind='login' AND status='failed'`))!.n;
      const OS: Record<string, [string, any]> = { queued: ['בתור', 'gray'], sending: ['בשליחה', 'amber'], sent: ['נשלח', 'green'], failed: ['נכשל', 'red'], suppressed: ['בוטל לפני שליחה', 'gray'] };
      const VARS: [string, string][] = [['{שם}', 'שם הדייר'], ['{דירה}', 'מספר דירה'], ['{משפחה}', 'משפחה'], ['{סכום}', 'סכום בפיגור'], ['{פירוט}', 'פירוט החוב'], ['{תאריך}', 'תאריך'], ['{ועד}', 'שם הוועד'], ['{מנהל}', 'איש קשר']];
      const hours = Array.from({ length: 16 }, (_, i) => i + 6).map((h) => [String(h), `${String(h).padStart(2, '0')}:00`] as [string, string]);
      res.send(page(req, 'תזכורות', html`<div class="heading"><div><h1>תזכורות תשלום</h1><p>תזכורות בדוא״ל נשלחות לבד לפי ההגדרות. וואטסאפ – בלחיצה, עם אותו נוסח.</p></div>
          <form method="post" action="/admin/reminders/run" class="actions">${csrf(req)}<button>${icon('bell')}<span>להריץ עכשיו</span></button></form></div>
        ${failedLogin ? html`<div class="info-banner">${icon('alert')}<span>${failedLogin} הודעות כניסה לא נשלחו – כדאי לבדוק את הגדרות הדוא״ל.</span></div>` : ''}
        <div class="card"><h2>${icon('alert')} מי יקבל תזכורת היום</h2><p class="muted">רק חוב שמועדו עבר (כולל ימי חסד). תשלומי הסדר עתידיים וסכומים ששולמו לא נכללים. בוואטסאפ השליחה עצמה בידיכם ואינה מאומתת.</p>
          ${eligible.length ? html`<div class="list">${eligible}</div>` : empty('אין דירות בפיגור – אין למי לשלוח 🙂', 'check')}</div>
        <div class="grid2"><div class="card"><h2>${icon('settings')} הגדרות</h2><form method="post" action="/admin/reminders/settings" class="stack">${csrf(req)}
          <label class="toggle-row"><span><b>שליחה אוטומטית בדוא״ל</b><small>${s.enabled ? 'פעילה' : 'כבויה – לא יישלחו תזכורות'}</small></span><span class="switch"><input type="checkbox" name="enabled" ${s.enabled ? raw('checked') : ''} aria-label="שליחה אוטומטית"><span></span></span></label>
          <div class="fields">
          ${field('ימי חסד אחרי מועד התשלום', html`<div class="suffix-input"><input type="number" name="graceDays" min="0" max="60" value="${s.graceDays}"><span>ימים</span></div>`)}
          ${field('תזכורת ראשונה אחרי עוד', html`<div class="suffix-input"><input type="number" name="firstAfterDays" min="0" max="60" value="${s.firstAfterDays}"><span>ימים</span></div>`)}
          ${field('לחזור על התזכורת כל', html`<div class="suffix-input"><input type="number" name="repeatDays" min="0" max="90" value="${s.repeatDays}"><span>ימים</span></div>`, '0 = תזכורת אחת בלבד')}
          ${field('לכל היותר', html`<div class="suffix-input"><input type="number" name="maxReminders" min="1" max="12" value="${s.maxReminders}"><span>תזכורות לחוב</span></div>`)}
          ${field('שעת שליחה', html`<select name="sendHour">${options(hours, String(s.sendHour))}</select>`, 'לפי שעון ישראל')}</div>
          ${field('נושא ההודעה', html`<input name="subject" id="tpl-subject" required maxlength="160" value="${s.subject}">`)}
          <label class="field"><span class="label">תוכן ההודעה</span><textarea name="body" id="tpl-body" required rows="10">${s.body}</textarea><small>לחיצה על שדה מוסיפה אותו במקום הסמן:</small>
            <span class="var-chips">${VARS.map(([v, l]) => html`<button type="button" class="chip" data-insert="${v}" data-target="tpl-body">${l}</button>`)}</span></label>
          <div class="actions"><button class="primary">${icon('check')}<span>שמירת הגדרות</span></button></div></form></div>
          <div class="card"><h2>${icon('message')} תצוגה מקדימה</h2>${preview ? html`<p><b>${preview.subject}</b></p><pre class="mail">${preview.body}</pre><p class="muted">כך ייראה הנוסח לדייר הראשון ברשימה. התצוגה מתעדכנת אחרי שמירה.</p>` : empty('אין כרגע דירות בפיגור להצגת דוגמה', 'message')}</div></div>
        <div class="card"><h2>${icon('history')} היסטוריית שליחה</h2>${table(['נוצר', 'דירה', 'נמען', 'מצב', ['ניסיונות', 'opt'], ''], history.map((o) => html`<tr><td>${fmtDateTime(o.created_at)}</td><td>${o.number ?? ''}</td><td>${o.full_name ?? ''}<br><small class="ltr nowrap">${o.to_email}</small></td>
          <td>${tag(OS[o.status][0], OS[o.status][1])}${o.last_error ? html`<br><small>${o.last_error}</small>` : ''}</td><td>${o.attempts}</td>
          <td><div class="actions"><details><summary class="btn small ghost">נוסח</summary><pre class="mail">${o.subject}\n\n${o.body_text}</pre></details>
            ${o.status === 'failed' ? html`<form method="post" action="/admin/outbox/${o.id}/retry" class="inline">${csrf(req)}<button class="btn small">ניסיון חוזר</button></form>` : ''}
            ${o.resident_id ? html`<form method="post" action="/admin/whatsapp" class="inline">${csrf(req)}<input type="hidden" name="residentId" value="${o.resident_id}"><input type="hidden" name="reminderId" value="${o.reminder_id}"><button class="btn small ghost">${icon('phone')}<span>וואטסאפ עם אותו נוסח</span></button></form>` : ''}</div></td></tr>`), 'עדיין לא נשלחו תזכורות')}</div>`));
    } catch (e) { next(e); }
  });
  app.post('/admin/reminders/settings', action(async (req, res) => {
    const n = (k: string) => Number(req.body[k]);
    await saveReminderSettings(actorOf(req), { enabled: req.body.enabled === 'on', graceDays: n('graceDays'), firstAfterDays: n('firstAfterDays'), repeatDays: n('repeatDays'), maxReminders: n('maxReminders'), sendHour: n('sendHour'), subject: String(req.body.subject || ''), body: String(req.body.body || '') });
    setFlash(res, { ok: 'ההגדרות נשמרו' });
  }));
  app.post('/admin/reminders/run', action(async (req, res) => {
    const r = await scheduleReminders();
    const m = await sendDueEmails().catch((e) => ({ sent: 0, failed: 0, suppressed: 0, error: e.message }));
    setFlash(res, { ok: `תזכורות חדשות: ${r.queued}${(r as any).skipped ? ` (${(r as any).skipped === 'disabled' ? 'השליחה האוטומטית כבויה' : 'לפני שעת השליחה'})` : ''} · נשלחו ${m.sent} · נכשלו ${m.failed}` });
  }));
  app.post('/admin/outbox/:id/retry', action(async (req) => { await retryNow(intParam(req.params.id)); await sendDueEmails().catch(() => null); }));
  app.post('/admin/whatsapp', action(async (req, res) => {
    const r = await whatsappHandoff(actorOf(req), intParam(req.body.residentId), intParam(req.body.reminderId) > 0 ? intParam(req.body.reminderId) : null);
    res.redirect(303, r.url);
  }));

  // ------------------------------------------------------------ tickets
  app.get('/admin/tickets', async (req, res, next) => {
    try {
      const f = ['open', 'done', 'all'].includes(String(req.query.f)) ? String(req.query.f) : 'open';
      const all = await q(pool, `SELECT t.*, a.number, r.full_name, (SELECT count(*)::int FROM ticket_events e WHERE e.ticket_id=t.id AND e.response IS NOT NULL) AS replies FROM tickets t JOIN apartments a ON a.id=t.apartment_id JOIN residents r ON r.id=t.resident_id ORDER BY (t.status IN ('done','closed')), t.id DESC`);
      const isOpen = (t: any) => ['new', 'in_progress'].includes(t.status);
      const list = all.filter((t) => f === 'all' || (f === 'open' ? isOpen(t) : !isOpen(t)));
      const F: [string, string, number][] = [['open', 'פתוחות', all.filter(isOpen).length], ['done', 'טופלו / נסגרו', all.filter((t) => !isOpen(t)).length], ['all', 'הכל', all.length]];
      res.send(page(req, 'פניות ורעיונות', html`<div class="heading"><div><h1>פניות ורעיונות</h1><p>תקלות שדיווחו הדיירים ורעיונות לבניין. התגובה שלכם מוצגת לדייר.</p></div></div>
        <nav class="filters" aria-label="סינון">${F.map(([k, l, n]) => html`<a href="?f=${k}" class="${k === f ? 'active' : ''}">${l} (${n})</a>`)}</nav>
        ${list.length ? html`<div class="list">${list.map((t) => html`<a class="list-item" href="/admin/tickets/${t.id}"><span class="li-ico ${t.kind === 'fault' ? (t.status === 'new' ? 'red' : 'amber') : 'green'}">${icon(t.kind === 'fault' ? 'alert' : 'message')}</span>
          <span class="li-main"><b>${t.title}</b><small>${t.kind === 'fault' ? 'תקלה' : 'רעיון'} · דירה ${t.number} · ${t.full_name} · ${fmtDateTime(t.created_at)}${t.image_file_id ? ' · עם תמונה' : ''}</small></span>
          <span class="li-side">${ticketStatus(t.status)}${icon('arrow', 'ico go')}</span></a>`)}</div>` : empty(f === 'open' ? 'אין פניות פתוחות – הכל מטופל' : 'אין פניות להצגה', 'check')}`));
    } catch (e) { next(e); }
  });
  app.get('/admin/tickets/:id', async (req, res, next) => {
    try {
      const t = await one(pool, `SELECT t.*, a.number, a.id AS apt_id, r.full_name, r.phone FROM tickets t JOIN apartments a ON a.id=t.apartment_id JOIN residents r ON r.id=t.resident_id WHERE t.id=$1`, [intParam(req.params.id)]);
      if (!t) return res.status(404).send(page(req, 'לא נמצא', notFound('הפנייה לא נמצאה', 'ייתכן שהקישור שגוי.', '/admin/tickets')));
      const ev = await q(pool, 'SELECT * FROM ticket_events WHERE ticket_id=$1 ORDER BY id', [t.id]);
      res.send(page(req, `פנייה ${t.id}`, html`${backLink('/admin/tickets', 'כל הפניות')}
        <div class="heading"><div><h1>${t.title}</h1><p>${t.kind === 'fault' ? 'תקלה' : 'רעיון'} · <a href="/admin/apartments/${t.apt_id}">דירה ${t.number}</a> · ${t.full_name} · ${ticketStatus(t.status)}</p></div><div class="actions"><a class="btn" href="#ticket-update">${icon('settings')}<span>עדכון פנייה</span></a></div></div>
        <div class="grid2"><div class="card"><h2>${icon('message')} הפנייה</h2><p style="white-space:pre-wrap;color:inherit">${t.description}</p>${t.image_file_id ? html`<a href="/files/${t.image_file_id}" target="_blank" rel="noopener"><img src="/files/${t.image_file_id}" alt="תמונה שצירף הדייר" style="max-height:360px;border-radius:12px;border:1px solid var(--line)"></a>` : ''}</div>
          <div class="card"><h2>${icon('history')} מה קרה עד עכשיו</h2><ol class="timeline">${ev.map((e) => html`<li><span class="when">${fmtDateTime(e.created_at)}</span> ${e.status ? ticketStatus(e.status) : ''}${e.response ? html`<div class="msg">${e.response}</div>` : ''}</li>`)}</ol></div></div>
        <div class="card" id="ticket-update"><h2>${icon('check')} עדכון לדייר</h2><form method="post" action="/admin/tickets/${t.id}" class="stack">${csrf(req)}
          <div class="seg" role="radiogroup" aria-label="מצב">${([['new', 'חדש'], ['in_progress', 'בטיפול'], ['done', 'טופל'], ['closed', 'נסגר']] as [string, string][]).map(([v, l]) => html`<label><input type="radio" name="status" value="${v}" ${t.status === v ? raw('checked') : ''}>${l}</label>`)}</div>
          ${field('תגובה לדייר (לא חובה)', html`<textarea name="response" maxlength="3000" placeholder="למשל: החשמלאי יגיע מחר בבוקר"></textarea>`, 'הדייר רואה את התגובה בפנייה שלו')}<div class="actions"><button class="primary">${icon('check')}<span>שמירת עדכון</span></button></div></form></div>`));
    } catch (e) { next(e); }
  });
  app.post('/admin/tickets/:id', action(async (req, res) => { await respondTicket(actorOf(req), intParam(req.params.id), String(req.body.status), String(req.body.response || '')); setFlash(res, { ok: 'העדכון נשמר' }); }));

  // ------------------------------------------------------------ polls
  app.get('/admin/polls', async (req, res, next) => {
    try {
      const list = await q(pool, `SELECT p.*, (SELECT count(*)::int FROM votes v WHERE v.poll_id=p.id) AS votes FROM polls p ORDER BY p.id DESC`);
      const aptCount = (await one(pool, 'SELECT count(*)::int n FROM apartments WHERE archived_at IS NULL'))!.n;
      res.send(page(req, 'סקרים והצבעות', html`<div class="heading"><div><h1>סקרים והצבעות</h1><p>כל דירה מצביעה פעם אחת. אחרי שהתחילו להצביע – נוסח השאלה והאפשרויות נעול.</p></div><div class="actions"><a class="btn primary" href="#new">${icon('plus')}<span>הצבעה חדשה</span></a></div></div>
        ${list.length ? html`<div class="list">${list.map((p) => { const pct = aptCount ? Math.round((p.votes / aptCount) * 100) : 0; return html`<a class="list-item wrap" href="/admin/polls/${p.id}#edit-poll"><span class="li-ico ${p.status === 'open' ? 'green' : p.status === 'draft' ? 'amber' : ''}">${icon('vote')}</span>
          <span class="li-main"><b>${p.question}</b><small>עד ${fmtDateTime(p.deadline)}</small></span><span class="li-side"><span class="batch-progress"><small>${p.votes}/${aptCount} דירות הצביעו</small><span class="bar"><i style="width:${pct}%"></i></span></span>${p.status === 'open' ? tag('פתוח', 'green') : p.status === 'closed' ? tag('סגור', 'gray') : tag('טיוטה', 'amber')}<span class="btn small ghost">עריכת הצבעה</span></span></a>`; })}</div>` : empty('עדיין לא נוצרו הצבעות', 'vote')}
        <div class="card" id="new"><h2>${icon('plus')} הצבעה חדשה</h2>${pollForm(req, '/admin/polls', null, [])}</div>`));
    } catch (e) { next(e); }
  });
  app.post('/admin/polls', action(async (req) => {
    const id = await createPoll(actorOf(req), { question: String(req.body.question || ''), description: req.body.description, deadline: pollDeadline(req.body), options: ([] as string[]).concat(req.body.opt || []) });
    return `/admin/polls/${id}`;
  }));
  app.get('/admin/polls/:id', async (req, res, next) => {
    try {
      const p = await one(pool, 'SELECT * FROM polls WHERE id=$1', [intParam(req.params.id)]);
      if (!p) return res.status(404).send(page(req, 'לא נמצא', notFound('ההצבעה לא נמצאה', 'ייתכן שהקישור שגוי.', '/admin/polls')));
      const results = await pollResults(p.id);
      const voters = await q(pool, `SELECT a.number, r.full_name, o.label, v.created_at FROM votes v JOIN apartments a ON a.id=v.apartment_id JOIN residents r ON r.id=v.resident_id JOIN poll_options o ON o.id=v.option_id WHERE v.poll_id=$1 ORDER BY v.id`, [p.id]);
      const aptCount = (await one(pool, 'SELECT count(*)::int n FROM apartments WHERE archived_at IS NULL'))!.n;
      const total = results.reduce((a, r) => a + r.votes, 0), top = Math.max(0, ...results.map((r) => r.votes));
      res.send(page(req, 'הצבעה', html`${backLink('/admin/polls', 'כל ההצבעות')}
        <div class="heading"><div><h1>${p.question}</h1><p>${p.status === 'open' ? tag('פתוח להצבעה', 'green') : p.status === 'closed' ? tag('סגור', 'gray') : tag('טיוטה – עוד לא פורסם לדיירים', 'amber')} · עד ${fmtDateTime(p.deadline)}</p></div>
          <div class="actions"><a class="btn" href="#edit-poll">${icon('settings')}<span>עריכת הצבעה</span></a>${p.status !== 'open' ? html`<form method="post" action="/admin/polls/${p.id}/status">${csrf(req)}<input type="hidden" name="status" value="open"><button class="primary">${icon('vote')}<span>${p.status === 'draft' ? 'פרסום לדיירים' : 'פתיחה מחדש'}</span></button></form>` : ''}
          ${p.status === 'open' ? html`<form method="post" action="/admin/polls/${p.id}/status" data-confirm="לסגור את ההצבעה? הדיירים לא יוכלו להצביע יותר.">${csrf(req)}<input type="hidden" name="status" value="closed"><button>סגירת ההצבעה</button></form>` : ''}</div></div>
        <div class="grid2"><div class="card"><h2>${icon('chart')} תוצאות · ${total}/${aptCount} דירות הצביעו</h2><div class="results">${results.map((r) => { const pct = total ? Math.round((r.votes / total) * 100) : 0; return html`<div class="result-row ${r.votes && r.votes === top ? 'lead' : ''}"><div class="rr-head">${r.label}<span>${r.votes} קולות · ${pct}%</span></div><div class="bar"><i style="width:${pct}%"></i></div></div>`; })}</div>
          <details><summary>מי הצביע (${voters.length})</summary>${voters.length ? table(['דירה', 'בשם', 'בחירה', 'מתי'], voters.map((v) => html`<tr><td>${v.number}</td><td>${v.full_name}</td><td>${v.label}</td><td>${fmtDateTime(v.created_at)}</td></tr>`)) : empty('עדיין אף דירה לא הצביעה', 'vote')}</details></div>
          <div class="card" id="edit-poll"><h2>${icon('settings')} עריכת הצבעה</h2>${voters.length ? html`<div class="info-banner">${icon('shield')}<span>כבר נספרו קולות, ולכן השאלה והאפשרויות נעולות. אפשר לשנות מועד סיום והסבר.</span></div>` : ''}${pollForm(req, `/admin/polls/${p.id}`, p, results)}</div></div>`));
    } catch (e) { next(e); }
  });
  app.post('/admin/polls/:id', action(async (req) => {
    const ids = ([] as string[]).concat(req.body.optId || []);
    const labels = ([] as string[]).concat(req.body.opt || []);
    await updatePoll(actorOf(req), intParam(req.params.id), { question: String(req.body.question || ''), description: req.body.description, deadline: pollDeadline(req.body),
      options: labels.map((l, i) => ({ id: Number(ids[i]) || undefined, label: l })) });
  }));
  app.post('/admin/polls/:id/status', action(async (req) => { await setPollStatus(actorOf(req), intParam(req.params.id), req.body.status === 'open' ? 'open' : 'closed'); }));

  // ------------------------------------------------------------ documents & contacts
  app.get('/admin/documents', async (req, res, next) => {
    try {
      const docs = await q(pool, 'SELECT d.*, f.original_name, f.size_bytes FROM documents d LEFT JOIN files f ON f.id=d.file_id WHERE d.archived_at IS NULL ORDER BY d.category, d.title');
      const contacts = await q(pool, 'SELECT * FROM contacts WHERE archived_at IS NULL ORDER BY emergency DESC, sort, name');
      const csrfField = html`<input type="hidden" name="_csrf" value="${req.session!.csrf}">`;
      const contactFields = (c: any) => html`<div class="fields">${field('שם', html`<input name="name" value="${c?.name ?? ''}" required maxlength="80">`)}${field('תפקיד', html`<input name="role" value="${c?.role ?? ''}" required maxlength="80" placeholder="שירות מעליות, אינסטלטור, עירייה…">`)}
        ${field('טלפון', html`<input name="phone" value="${c?.phone ?? ''}" dir="ltr" maxlength="20" inputmode="tel">`)}${field('הערות', html`<input name="notes" value="${c?.notes ?? ''}" maxlength="200">`)}</div>
        <label class="toggle-row"><span><b>איש קשר לחירום</b><small>מוצג ראשון אצל הדיירים</small></span><span class="switch"><input type="checkbox" name="emergency" ${c?.emergency ? raw('checked') : ''} aria-label="חירום"><span></span></span></label>`;
      res.send(page(req, 'מסמכים וקשר', html`<div class="heading"><div><h1>מסמכים וקשר</h1><p>מה שהדיירים רואים בלשונית "מסמכים": תקנון, טפסים ואנשי קשר לחירום.</p></div></div>
        <div><div class="card"><h2>${icon('folder')} מסמכים (${docs.length})</h2>
          ${docs.length ? html`<div class="list">${docs.map((d) => html`<div class="list-item wrap"><span class="li-ico">${icon('receipt')}</span><span class="li-main"><b>${d.title}</b><small>${d.category}${d.description ? ` · ${d.description}` : ''}${d.original_name ? ` · ${d.original_name}` : ''} · עודכן ${fmtDate(new Date(d.updated_at).toISOString().slice(0, 10))}</small></span>
            <span class="li-side">${d.file_id ? html`<a class="btn small ghost" href="/files/${d.file_id}" target="_blank" rel="noopener">צפייה</a>` : ''}${actionsMenu(html`<form method="post" action="/admin/documents/${d.id}/archive" data-confirm="להסיר את המסמך מהספרייה של הדיירים?">${csrf(req)}<button class="danger">הסרת המסמך</button></form>`)}</span>
            <details class="edit"><summary class="btn small ghost">${icon('settings')}<span>עריכה / החלפת קובץ</span></summary><form method="post" action="/admin/documents/${d.id}" enctype="multipart/form-data" class="stack">${csrfField}<div class="fields">${field('שם המסמך', html`<input name="title" value="${d.title}" required>`)}${field('קטגוריה', html`<input name="category" value="${d.category}">`)}</div>${field('תיאור (לא חובה)', html`<input name="description" maxlength="200" value="${d.description ?? ''}">`)}${fileInput('file', { accept: 'application/pdf,image/*', label: 'החלפת הקובץ (לא חובה)', compact: true })}<div class="actions"><button class="primary">שמירה</button></div></form></details></div>`)}</div>` : empty('עדיין לא הועלו מסמכים. מומלץ להתחיל בתקנון הבניין.', 'folder')}
          <details class="card sub" ${docs.length ? '' : raw('open')}><summary>${icon('plus')} הוספת מסמך</summary><form method="post" action="/admin/documents" enctype="multipart/form-data" class="stack">${csrfField}<div class="fields">${field('שם המסמך', html`<input name="title" required maxlength="100" placeholder="למשל: תקנון הבניין">`)}${field('קטגוריה', html`<input name="category" value="תקנון וטפסים" maxlength="40">`)}</div>
            ${field('תיאור (לא חובה)', html`<input name="description" maxlength="200">`)}${fileInput('file', { accept: 'application/pdf,image/*', required: true, label: 'בחירת קובץ', hint: 'PDF או תמונה · עד 10MB' })}<div class="actions"><button class="primary">${icon('check')}<span>העלאה</span></button></div></form></details></div>
        <div class="card"><h2>${icon('phone')} אנשי קשר (${contacts.length})</h2>
          ${contacts.length ? html`<div class="list">${contacts.map((c) => html`<div class="list-item wrap"><span class="li-ico ${c.emergency ? 'red' : ''}">${icon(c.emergency ? 'alert' : 'user')}</span><span class="li-main"><b>${c.name}</b><small>${c.role}${c.notes ? ` · ${c.notes}` : ''}</small></span>
            <span class="li-side">${c.phone ? html`<a class="btn small ghost contact-call" href="tel:${c.phone}">${icon('phone')}<span dir="ltr">${c.phone}</span></a>` : ''}${c.emergency ? tag('חירום', 'red') : ''}${actionsMenu(html`<form method="post" action="/admin/contacts/${c.id}/remove" data-confirm="להסיר את איש הקשר?">${csrf(req)}<button class="danger">הסרת איש הקשר</button></form>`)}</span>
            <details class="edit"><summary class="btn small ghost">${icon('settings')}<span>עריכה</span></summary><form method="post" action="/admin/contacts/${c.id}" class="stack">${csrf(req)}${contactFields(c)}<div class="actions"><button class="primary">שמירה</button></div></form></details></div>`)}</div>` : empty('עדיין לא הוזנו אנשי קשר', 'phone')}
          <details class="card sub" ${contacts.length ? '' : raw('open')}><summary>${icon('plus')} הוספת איש קשר</summary><form method="post" action="/admin/contacts" class="stack">${csrf(req)}${contactFields(null)}<div class="actions"><button class="primary">${icon('check')}<span>הוספה</span></button></div></form></details></div></div>`));
    } catch (e) { next(e); }
  });
  app.post('/admin/documents', upload.single('file'), requireCsrf, action(async (req) => { await saveDocument(actorOf(req), { title: String(req.body.title || ''), category: String(req.body.category || ''), description: req.body.description, file: req.file ? { buffer: req.file.buffer, originalName: req.file.originalname } : null }); return '/admin/documents'; }));
  app.post('/admin/documents/:id', upload.single('file'), requireCsrf, action(async (req) => { await saveDocument(actorOf(req), { id: intParam(req.params.id), title: String(req.body.title || ''), category: String(req.body.category || ''), description: typeof req.body.description === 'string' ? req.body.description.trim() : undefined, file: req.file ? { buffer: req.file.buffer, originalName: req.file.originalname } : null }); return '/admin/documents'; }));
  app.post('/admin/documents/:id/archive', action(async (req) => { await archiveDocument(actorOf(req), intParam(req.params.id)); }));
  const contactInput = (b: any) => ({ name: String(b.name || ''), role: String(b.role || ''), phone: b.phone, notes: b.notes, emergency: b.emergency === 'on' });
  app.post('/admin/contacts', action(async (req) => { await saveContact(actorOf(req), contactInput(req.body)); }));
  app.post('/admin/contacts/:id', action(async (req) => { await saveContact(actorOf(req), { id: intParam(req.params.id), ...contactInput(req.body) }); }));
  app.post('/admin/contacts/:id/remove', action(async (req) => { await removeContact(actorOf(req), intParam(req.params.id)); }));

  // ------------------------------------------------------------ settings
  app.get('/admin/settings', async (req, res, next) => {
    try {
      const b = await one(pool, 'SELECT * FROM building WHERE id=1');
      res.send(page(req, 'הגדרות', html`<div class="heading"><div><h1>הגדרות</h1><p>פרטי הבניין, פרטי הקבלות וברירות המחדל לדירות חדשות.</p></div></div>
        <form method="post" action="/admin/settings" class="stack">${csrf(req)}
        <div class="card"><h2>${icon('building')} הבניין והוועד</h2><div class="fields">${field('רחוב', html`<input name="street" required value="${b.street}">`)}${field('מספר בית', html`<input name="house_number" required value="${b.house_number}">`)}
          ${field('כניסה', html`<input name="entrance" value="${b.entrance}">`)}${field('עיר', html`<input name="city" required value="${b.city}">`)}</div>
          <div class="fields">${field('שם הוועד', html`<input name="committee_name" required value="${b.committee_name}">`, 'מופיע בקבלות ובתזכורות')}${field('שם מנהל הוועד', html`<input name="admin_name" required value="${b.admin_name}">`)}${field('טלפון לבירורים', html`<input name="admin_phone" value="${b.admin_phone || ''}" dir="ltr" inputmode="tel">`, 'מופיע בתזכורות')}</div></div>
        <div class="card" id="issuer"><h2>${icon('receipt')} פרטי מנפיק הקבלות</h2><p class="muted">את הנוסח, פרטי המנפיק ושיטת המספור יש לאשר מול רואה חשבון לפני הנפקה רשמית. המערכת אינה מוסמכת ואינה מצהירה על אישור.</p><div class="fields">
          ${field('שם המנפיק', html`<input name="issuer_name" value="${b.issuer_name || ''}">`)}${field('מספר מזהה (ת.ז. / עוסק)', html`<input name="issuer_id" value="${b.issuer_id || ''}" dir="ltr" inputmode="numeric">`)}${field('כתובת המנפיק', html`<input name="issuer_address" value="${b.issuer_address || ''}">`)}</div>
          ${field('נוסח בתחתית הקבלה', html`<input name="receipt_footer" value="${b.receipt_footer || ''}" maxlength="300">`)}
          <label class="toggle-row"><span><b>הנוסח והמספור אושרו על ידי רואה חשבון</b><small>${b.receipts_live ? 'הקבלות מונפקות ללא סימון "ממתין לאישור"' : 'כרגע כל קבלה מסומנת "ממתין לאישור"'}</small></span><span class="switch"><input type="checkbox" name="receipts_live" ${b.receipts_live ? raw('checked') : ''} aria-label="הנוסח אושר"><span></span></span></label></div>
        <div class="card"><h2>${icon('coins')} ברירות מחדל לדירות חדשות</h2><div class="fields">${field('דמי ועד חודשיים', html`<div class="suffix-input"><input name="default_fee" required inputmode="decimal" value="${(b.default_fee / 100).toFixed(2)}"><span>₪</span></div>`)}
          ${field('יום תשלום בחודש', html`<select name="default_due_day">${options(Array.from({ length: 28 }, (_, i) => [String(i + 1), `${i + 1} לחודש`]), String(b.default_due_day))}</select>`)}${field('שיטת גבייה', html`<select name="default_mode">${options([['manual', 'ידנית – פתוח עד רישום'], ['automatic', 'אוטומטית (הו״ק / אשראי)']], b.default_mode)}</select>`)}</div>
          <label class="toggle-row"><span><b>להחיל את דמי הוועד ויום התשלום גם על כל הדירות הקיימות</b><small>שיטת הגבייה של כל דירה נשמרת. חיובים שכבר נוצרו אינם משתנים.</small></span><span class="switch"><input type="checkbox" name="apply_all" aria-label="להחיל על כל הדירות"><span></span></span></label>
          ${field('החל מחודש', monthSelect('apply_month', today(), { label: 'החל מחודש' }))}</div>
        <div class="save-bar"><button class="primary big">${icon('check')}<span>שמירת הגדרות</span></button></div></form>
        <div class="card" id="test-email"><h2>דוא״ל בדיקה</h2>
          <form method="post" action="/admin/settings/test-email" class="stack">${csrf(req)}
            ${field('כתובת דוא״ל לבדיקה', html`<input type="email" name="email" dir="ltr" maxlength="254" required>`)}
            <div class="actions"><button class="primary">שליחת דוא״ל בדיקה</button></div>
          </form>
          ${config.mailMode === 'devbox' ? html`<p><a href="/admin/dev-mailbox">פתיחת תיבת הדואר המקומית</a></p>` : ''}
        </div>`));
    } catch (e) { next(e); }
  });
  app.post('/admin/settings', action(async (req, res) => {
    const b = req.body;
    const fee = parseShekels(b.default_fee); if (fee === null || fee < 0) throw new UserError('דמי ועד לא תקינים');
    const dd = Number(b.default_due_day); if (!(dd >= 1 && dd <= 28)) throw new UserError('יום תשלום בין 1 ל-28');
    for (const k of ['street', 'house_number', 'city', 'committee_name', 'admin_name']) if (!String(b[k] || '').trim()) throw new UserError('יש למלא את כל שדות החובה');
    await q(pool, `UPDATE building SET street=$1, house_number=$2, entrance=$3, city=$4, committee_name=$5, admin_name=$6, admin_phone=$7, issuer_name=$8, issuer_id=$9, issuer_address=$10, receipt_footer=$11,
        receipts_live=$12, default_fee=$13, default_due_day=$14, default_mode=$15, updated_at=now() WHERE id=1`,
      [b.street.trim(), b.house_number.trim(), b.entrance || '', b.city.trim(), b.committee_name.trim(), b.admin_name.trim(), b.admin_phone || null, b.issuer_name || null, b.issuer_id || null, b.issuer_address || null, b.receipt_footer || null,
        b.receipts_live === 'on', fee, dd, b.default_mode === 'automatic' ? 'automatic' : 'manual']);
    await audit(pool, actorOf(req), 'settings.update', 'settings', 'building', { ...b, _csrf: undefined });
    if (b.apply_all === 'on') {
      if (!/^\d{4}-\d{2}$/.test(b.apply_month)) throw new UserError('חודש לא תקין');
      const apts = await q(pool, 'SELECT id FROM apartments WHERE archived_at IS NULL');
      for (const a of apts) {
        const cur = await one(pool, `SELECT collection_mode FROM apartment_terms WHERE apartment_id=$1 AND effective_month <= $2 ORDER BY effective_month DESC LIMIT 1`, [a.id, `${b.apply_month}-01`]);
        await setTerms(pool, actorOf(req), a.id, { effective_month: `${b.apply_month}-01`, monthly_fee: fee, due_day: dd, collection_mode: cur?.collection_mode ?? 'manual' });
      }
    }
    setFlash(res, { ok: 'ההגדרות נשמרו' });
  }));

  app.post('/admin/settings/test-email', requireCsrf, action(async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
    if (email.length > 254 || !isEmail(email) || /[,;:"()\\\[\]]/.test(email)) {
      throw new UserError('יש להזין כתובת דוא״ל אחת תקינה');
    }
    if (await rateLimited(`test-email:${actorOf(req).id}`, 5, 10)) {
      throw new UserError('בוצעו יותר מדי ניסיונות שליחה. נסו שוב בעוד כמה דקות.');
    }
    try {
      await sendTestEmail(email);
    } catch {
      throw new UserError('שליחת דוא״ל הבדיקה נכשלה. בדקו את הגדרות הדוא״ל ונסו שוב.');
    }
    setFlash(res, { ok: config.mailMode === 'devbox' ? 'הודעת הבדיקה נשמרה בתיבת הדואר המקומית' : 'שרת הדוא״ל קיבל את הודעת הבדיקה לשליחה' });
  }, () => '/admin/settings#test-email'));

  // ------------------------------------------------------------ exports, audit, dev mailbox
  app.get('/admin/exports', (req, res) => {
    const y = today().slice(0, 4), m0 = monthStart(today());
    const pm = monthStart(new Date(Date.UTC(Number(y), Number(today().slice(5, 7)) - 2, 1)).toISOString().slice(0, 10));
    const presets: [string, string, string][] = [['החודש', m0, monthEnd(m0)], ['החודש הקודם', pm, monthEnd(pm)], ['מתחילת השנה', `${y}-01-01`, monthEnd(today())], ['השנה שעברה', `${Number(y) - 1}-01-01`, `${Number(y) - 1}-12-31`]];
    const sheets = ['סיכום (ברוטו מול נטו)', 'מצב דירות', 'חיובים', 'תשלומים', 'שיוכים', 'תשלומי הסדר', 'קבלות וביטולים', 'הוצאות', 'התאמת סליקה'];
    res.send(page(req, 'דוחות Excel', html`<div class="heading"><div><h1>דוחות Excel</h1><p>קובץ אחד עם כל הנתונים לתקופה – לשמירה, לרואה החשבון או לאסיפת דיירים.</p></div></div>
      <div class="card"><h2>${icon('calendar')} בחירת תקופה</h2><div class="chips">${presets.map(([l, f, t]) => html`<button type="button" class="chip" data-from="${f}" data-to="${t}" data-form="#export-form">${l}</button>`)}</div>
        <form method="get" action="/admin/exports.xlsx" class="stack" id="export-form"><div class="fields"><label class="field"><span class="label">מתאריך</span><input type="date" name="from" required value="${y}-01-01"></label><label class="field"><span class="label">עד תאריך</span><input type="date" name="to" required value="${monthEnd(today())}"></label></div>
        <div class="actions"><button class="primary big">${icon('download')}<span>הורדת קובץ Excel</span></button></div></form></div>
      <div class="card"><h2>${icon('sheet')} מה יש בקובץ</h2><div class="sheet-tags">${sheets.map((x) => html`<span class="tag violet">${x}</span>`)}</div>
        <p class="muted" style="margin-top:.8rem">סכומים ותאריכים נשמרים כמספרים ותאריכים אמיתיים, כך שאפשר לסכם ולמיין ב-Excel. "ברוטו" = כל מה שנזקף לזכות הדירות; "נטו" = מה שהועבר בפועל מחברת הגבייה אחרי עמלות.</p></div>`));
  });
  app.get('/admin/exports.xlsx', async (req, res, next) => {
    try {
      const from = reqDate(req.query.from, 'מתאריך'), to = reqDate(req.query.to, 'עד תאריך');
      if (from > to) throw new UserError('טווח תאריכים הפוך');
      const buf = await buildWorkbook(from, to);
      await audit(pool, actorOf(req), 'export.xlsx', 'export', null, { from, to });
      res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.set('Content-Disposition', `attachment; filename="bayit16-${from}-${to}.xlsx"`);
      res.send(buf);
    } catch (e) { next(e); }
  });
  app.get('/admin/audit', async (req, res, next) => {
    try {
      const list = await q(pool, `SELECT l.*, a.name AS admin_name, r.full_name AS resident_name FROM audit_log l LEFT JOIN admins a ON l.actor_type='admin' AND a.id=l.actor_id LEFT JOIN residents r ON l.actor_type='resident' AND r.id=l.actor_id ORDER BY l.id DESC LIMIT 300`);
      res.send(page(req, 'יומן פעולות', html`<div class="heading"><div><h1>יומן פעולות</h1><p>כל שינוי במערכת נרשם כאן: מי, מתי ומה. שום רישום כספי לא נמחק.</p></div></div>
        <div class="card"><label class="search wide">${icon('search')}<input type="search" data-filter="#audit-list" placeholder="חיפוש בפעולות" aria-label="חיפוש ביומן"></label>
        <div id="audit-list">${table(['מתי', 'מי', 'פעולה', ['פרטים', 'opt']], list.map((l) => html`<tr><td class="nowrap">${fmtDateTime(l.at)}</td><td>${l.actor_type === 'system' ? html`<span class="muted">המערכת</span>` : l.admin_name || l.resident_name || `${l.actor_type} #${l.actor_id}`}</td>
          <td><b>${AUDIT_HE[l.action] ?? l.action}</b><br><small class="muted">${l.entity} ${l.entity_id ?? ''}</small></td><td><details class="why"><summary>פרטים</summary><small class="ltr">${JSON.stringify(l.details).slice(0, 400)}</small></details></td></tr>`), 'היומן ריק')}</div></div>`));
    } catch (e) { next(e); }
  });
  app.get('/admin/dev-mailbox', async (req, res, next) => {
    try {
      if (!devToolsEnabled()) return res.status(404).send(page(req, 'לא נמצא', notFound()));
      const list = await q(pool, 'SELECT * FROM dev_mailbox ORDER BY id DESC LIMIT 50');
      res.send(page(req, 'תיבת דואר לבדיקות', html`<div class="heading"><div><h1>תיבת דואר לבדיקות</h1><p>במצב הדגמה שום הודעה לא נשלחת החוצה – כל המיילים (קישורי כניסה ותזכורות) מגיעים לכאן.</p></div></div>
        ${list.length ? html`<div class="list">${list.map((m) => { const link = /https?:\/\/\S+#\S+/.exec(m.body_text)?.[0]; return html`<div class="card"><h2>${icon(link ? 'user' : 'bell')} ${m.subject}</h2><p class="muted">אל <span class="ltr">${m.to_email}</span> · ${fmtDateTime(m.created_at)}</p>${link ? html`<p><a class="btn primary" href="${link}" target="_blank" rel="noopener">${icon('arrow')}<span>פתיחת קישור הכניסה (בחלון חדש)</span></a></p>` : ''}<details><summary>תוכן ההודעה</summary><pre class="mail">${m.body_text}</pre></details></div>`; })}</div>` : empty('אין הודעות עדיין', 'message')}`));
    } catch (e) { next(e); }
  });
}

function pollForm(req: Request, act: string, p: any, opts: { id: number; label: string }[]): Raw {
  const rows = [...opts.map((o) => ({ id: String(o.id), label: o.label })), { id: '', label: '' }, { id: '', label: '' }].slice(0, Math.max(opts.length + 2, 3));
  const dl = toJerusalem(p ? p.deadline : new Date(Date.now() + 7 * 86400000));
  const times = Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`);
  if (!times.includes(dl.time)) times.push(dl.time);
  return html`<form method="post" action="${act}" class="stack">${csrf(req)}${field('שאלת ההצבעה', html`<input name="question" required maxlength="200" value="${p?.question ?? ''}" placeholder="למשל: האם להחליף את דלת הכניסה?">`)}
    ${field('הסבר לדיירים (לא חובה)', html`<input name="description" maxlength="400" value="${p?.description ?? ''}">`)}
    <div class="fields">${field('ההצבעה נסגרת בתאריך', html`<input type="date" name="deadline_date" required value="${dl.date}">`)}${field('בשעה', html`<select name="deadline_time">${options(times.sort().map((t) => [t, t]), dl.time)}</select>`, 'שעון ישראל')}</div>
    <fieldset><legend>אפשרויות</legend>${rows.map((o, i) => html`<input type="hidden" name="optId" value="${o.id}"><input name="opt" value="${o.label}" maxlength="120" placeholder="אפשרות ${i + 1}${i > 1 ? ' (לא חובה)' : ''}" aria-label="אפשרות ${i + 1}">`)}</fieldset>
    <div class="actions"><button class="primary">${icon('check')}<span>${p ? 'שמירת השינויים' : 'יצירת טיוטה'}</span></button>${p ? '' : html`<small class="muted">ההצבעה תפורסם לדיירים רק אחרי "פרסום לדיירים".</small>`}</div></form>`;
}
