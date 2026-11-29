import type { Express, Request } from 'express';
import { pool, q, one } from '../lib/db.js';
import { devToolsEnabled } from '../lib/config.js';
import { fmtDate, fmtDateTime, today, monthStart, monthEnd, isIsoDate } from '../lib/clock.js';
import { parseShekels, fmtMoneyExact } from '../lib/money.js';
import { UserError } from '../lib/errors.js';
import { waPhone, isEmail } from '../lib/text.js';
import { audit } from '../lib/audit.js';
import { uploadReport, decideRow, bulkConfirmClear, batchCounts, refreshProposals, Decision } from '../services/imports.js';
import { openCharges, apartmentStatus } from '../services/ledger.js';
import { getReminderSettings, saveReminderSettings, renderReminder, remindableOverdue, whatsappHandoff, scheduleReminders, sendDueEmails } from '../services/reminders.js';
import { retryNow } from '../services/mail.js';
import { createPoll, updatePoll, setPollStatus, pollResults, respondTicket, saveDocument, archiveDocument, saveContact, removeContact, saveExpense, archiveExpense, EXPENSE_CATEGORIES } from '../services/community.js';
import { buildWorkbook } from '../services/reports.js';
import { setTerms } from '../services/ledger.js';
import { loadFile } from '../services/files.js';
import { page, html, raw, csrf, money, table, field, tag, options, empty, Raw, kpi, icon } from './html.js';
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
      const rows: Raw[] = [];
      for (const b of batches) {
        const c = await batchCounts(pool, b.id);
        rows.push(html`<tr><td><a href="/admin/imports/${b.id}">#${b.id}</a></td><td>${fmtDateTime(b.created_at)}</td><td>${b.period_from ? `${fmtDate(b.period_from)}–${fmtDate(b.period_to)}` : '—'}</td>
          <td>${b.status === 'error' ? tag('לא נקרא', 'red') : b.status === 'completed' ? tag('הושלם', 'green') : tag('בבדיקה', 'amber')}</td><td class="num">${b.summary?.grossPrinted != null ? money(b.summary.grossPrinted) : '—'}</td>
          <td>${c.total} שורות · ${c.linked} קושרו · ${c.posted} נרשמו · ${c.skipped} דולגו · ${c.unresolved} פתוחות</td></tr>`);
      }
      res.send(page(req, 'התאמות וייבוא', html`<div class="heading"><div><h1>ייבוא דוח תשלומט</h1><p>העלאת דוח "פירוט פעולות" (PDF). השורות נבדקות כאן לפני שמשהו משתנה ביתרות.</p></div></div>
        <div class="card" id="upload"><form method="post" action="/admin/imports" enctype="multipart/form-data" class="actions"><input type="hidden" name="_csrf" value="${req.session!.csrf}">
          <label class="field">קובץ PDF מקורי<input type="file" name="report" accept="application/pdf" required></label><button class="primary">העלאה ובדיקה</button></form>
          <p class="muted">הקובץ נשמר באופן פרטי ונגיש רק למנהל. העלאה כפולה של אותו קובץ נחסמת.</p></div>
        ${table(['ייבוא', 'הועלה', 'תקופה', 'מצב', ['ברוטו בדוח', 'num'], 'שורות'], rows, 'עדיין לא יובאו דוחות')}`));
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
            <button class="${r.proposal?.action === 'link' ? 'primary' : ''}">קישור לתשלום שנבחר</button></form>` : html`<p class="muted">אין בדירה תשלום רשום באותו סכום.</p>`}</div>
          <div class="choice ${r.proposal?.action === 'new' || r.proposal?.action === 'replacement' ? 'recommended' : ''}"><h3>${icon('plus')} זה כסף חדש – לרשום תשלום ${r.proposal?.action === 'new' || r.proposal?.action === 'replacement' ? tag('מומלץ', 'green') : ''}</h3>
            <p class="muted">${st && st.plan ? 'הדירה בהסדר חוב. ' : ''}החלוקה המוצעת כבר ממולאת. חיוב מיוחד – רק אם בטוחים. מה שלא משויך נשמר כזכות.</p>
            <form method="post" action="/admin/import-rows/${r.id}" class="stack" id="split">${csrf(req)}<input type="hidden" name="action" value="new"><input type="hidden" name="apartmentId" value="${aptId}"><input type="hidden" id="amount" value="${(r.amount_ils / 100).toFixed(2)}">
              ${r.proposal?.canceledPaymentId ? html`<label class="check option"><input type="checkbox" name="replaces" value="${r.proposal.canceledPaymentId}" checked> זהו תשלום חלופי לתשלום #${r.proposal.canceledPaymentId} שסומן "לא שולם"</label>` : ''}
              ${table(['חיוב', 'מועד', ['פתוח', 'num'], 'סכום לשיוך (₪)'], charges.map((c) => html`<tr><td>${c.description} ${c.plan_id ? tag('בהסדר', 'violet') : ''}${c.kind === 'special' ? tag('חיוב מיוחד', 'amber') : ''}</td><td>${fmtDate(c.due_date)}</td><td class="num">${money(c.open)}</td>
                <td><div class="alloc-cell"><input data-alloc name="alloc_${c.id}" inputmode="decimal" placeholder="0" value="${sug.get(c.id) ? (sug.get(c.id)! / 100).toFixed(2) : ''}"><button type="button" class="btn ghost small" data-fill="${(c.open / 100).toFixed(2)}">מלא</button></div></td></tr>`), 'אין חיובים פתוחים – הכל יישמר כזכות')}
              <div class="split-bar"><p id="split-sum"></p></div>${field('הערה (לא חובה)', html`<input name="note" maxlength="200">`)}<button class="${r.proposal?.action === 'link' ? '' : 'primary'}">רישום תשלום והפקת קבלה</button></form></div>`}</div>` : ''}
        <details class="card"><summary>${icon('more')} לא עכשיו – דילוג או דחייה</summary><div class="actions"><form method="post" action="/admin/import-rows/${r.id}" class="actions">${csrf(req)}<input type="hidden" name="action" value="skip"><input name="note" required placeholder="סיבת דילוג (חובה)" maxlength="160"><button>דילוג על השורה</button></form>
          <form method="post" action="/admin/import-rows/${r.id}">${csrf(req)}<input type="hidden" name="action" value="defer"><button>דחייה לבדיקה מאוחרת</button></form></div></details>`));
    } catch (e) { next(e); }
  });
  app.post('/admin/import-rows/:rid', action(async (req, res) => {
    const rid = intParam(req.params.rid);
    const row = await one(pool, 'SELECT batch_id FROM import_rows WHERE id=$1', [rid]);
    const a = String(req.body.action);
    let d: Decision;
    if (a === 'link') d = { action: 'link', paymentId: intParam(req.body.paymentId) };
    else if (a === 'reverse') d = { action: 'reverse', paymentId: intParam(req.body.paymentId) };
    else if (a === 'skip') d = { action: 'skip', note: String(req.body.note || '') };
    else if (a === 'defer') d = { action: 'defer' };
    else if (a === 'new') {
      const allocations: { chargeId: number; amount: number }[] = [];
      for (const [k, v] of Object.entries(req.body)) if (k.startsWith('alloc_') && String(v).trim()) { const x = parseShekels(v); if (x === null || x < 0) throw new UserError('סכום שיוך לא תקין'); if (x) allocations.push({ chargeId: Number(k.slice(6)), amount: x }); }
      d = { action: 'new', apartmentId: intParam(req.body.apartmentId), allocations, replacesPaymentId: intParam(req.body.replaces) > 0 ? intParam(req.body.replaces) : null, note: req.body.note };
    } else throw new UserError('פעולה לא מוכרת');
    await decideRow(actorOf(req), rid, d);
    setFlash(res, { ok: 'השורה טופלה' });
    return `/admin/imports/${row?.batch_id}`;
  }));

  // ------------------------------------------------------------ receipts
  app.get('/admin/receipts', async (req, res, next) => {
    try {
      const list = await q(pool, `SELECT r.*, p.payment_date, p.apartment_id, (r.snapshot->>'total')::bigint AS total, r.snapshot->'apartment'->>'number' AS apt, r.snapshot->>'payerName' AS payer, rr.number AS replaces
          FROM receipts r JOIN payments p ON p.id=r.payment_id LEFT JOIN receipts rr ON rr.id=r.replaces_receipt_id ORDER BY r.number DESC LIMIT 300`);
      const b = await one(pool, 'SELECT receipts_live, issuer_name, issuer_id FROM building WHERE id=1');
      res.send(page(req, 'קבלות', html`<h1>קבלות</h1>
        ${!b.receipts_live ? html`<div class="flash err">נוסח הקבלה ומספור הקבלות עדיין לא אושרו מול רואה חשבון. הקבלות מסומנות בהתאם עד לאישור בהגדרות.</div>` : ''}
        ${table(['מספר', 'דירה', 'משלם', 'תאריך תשלום', ['סכום', 'num'], 'מצב', ''], list.map((r) => html`<tr><td>${r.number}</td><td><a href="/admin/apartments/${r.apartment_id}">${r.apt}</a></td><td>${r.payer}</td><td>${fmtDate(r.payment_date)}</td><td class="num">${money(r.total)}</td>
          <td>${r.canceled_at ? html`${tag('מבוטלת', 'red')} <small>${r.cancel_reason}</small>` : tag('תקפה', 'green')}${r.replaces ? html` <small>מחליפה ${r.replaces}</small>` : ''}${r.is_demo ? tag('הדגמה', 'amber') : ''}</td>
          <td><a href="/receipts/${r.id}.pdf" target="_blank" rel="noopener">PDF</a></td></tr>`), 'עדיין לא הופקו קבלות')}`));
    } catch (e) { next(e); }
  });

  // ------------------------------------------------------------ expenses
  app.get('/admin/expenses', async (req, res, next) => {
    try {
      const from = isIsoDate(req.query.from) ? req.query.from : monthStart(today()).slice(0, 4) + '-01-01';
      const to = isIsoDate(req.query.to) ? req.query.to : monthEnd(today());
      const list = await q(pool, 'SELECT * FROM expenses WHERE archived_at IS NULL AND expense_date BETWEEN $1 AND $2 ORDER BY expense_date DESC, id DESC', [from, to]);
      const edit = intParam(req.query.edit) > 0 ? await one(pool, 'SELECT * FROM expenses WHERE id=$1 AND archived_at IS NULL', [intParam(req.query.edit)]) : null;
      const total = list.reduce((s, e) => s + Number(e.amount), 0);
      res.send(page(req, 'הוצאות', html`<div class="heading"><div><h1>הוצאות</h1><p>תשלומים של הוועד לספקים. תשלום לספק המעליות הוא הוצאה – שונה מחיוב מיוחד שנגבה מהדיירים.</p></div>
        <form method="get" class="actions"><label class="field">מתאריך<input type="date" name="from" value="${from}"></label><label class="field">עד<input type="date" name="to" value="${to}"></label><button>סינון</button></form></div>
        <div class="card" id="new"><h2>${edit ? 'עריכת הוצאה' : 'הוספת הוצאה'}</h2><form method="post" action="/admin/expenses${edit ? `/${edit.id}` : ''}" enctype="multipart/form-data" class="stack"><input type="hidden" name="_csrf" value="${req.session!.csrf}"><div class="fields">
          ${field('תאריך', html`<input type="date" name="date" required value="${edit?.expense_date ?? today()}">`)}${field('ספק', html`<input name="supplier" required maxlength="80" value="${edit?.supplier ?? ''}">`)}
          ${field('קטגוריה', html`<select name="category">${options(EXPENSE_CATEGORIES.map((c) => [c, c]), edit?.category)}</select>`)}${field('סכום (₪)', html`<input name="amount" required inputmode="decimal" value="${edit ? (edit.amount / 100).toFixed(2) : ''}">`)}</div>
          ${field('תיאור', html`<input name="description" maxlength="200" value="${edit?.description ?? ''}">`)}${field(edit?.invoice_file_id ? 'החלפת חשבונית (לא חובה)' : 'חשבונית (PDF/תמונה)', html`<input type="file" name="invoice" accept="application/pdf,image/*">`)}
          <div class="actions"><button class="primary">${edit ? 'שמירה' : 'הוספה'}</button>${edit ? html`<a class="btn" href="/admin/expenses">ביטול</a>` : ''}</div></form></div>
        <div class="card"><h2>סה״כ בתקופה: ${money(total)}</h2>${table(['תאריך', 'ספק', 'קטגוריה', 'תיאור', ['סכום', 'num'], 'חשבונית', ''], list.map((e) => html`<tr><td>${fmtDate(e.expense_date)}</td><td>${e.supplier}</td><td>${e.category}</td><td>${e.description || ''}</td><td class="num">${money(e.amount)}</td>
          <td>${e.invoice_file_id ? html`<a href="/files/${e.invoice_file_id}" target="_blank" rel="noopener">צפייה</a>` : tag('חסרה', 'amber')}</td>
          <td class="actions"><a href="?edit=${e.id}">עריכה</a><form method="post" action="/admin/expenses/${e.id}/archive" class="inline" data-confirm="להסיר את ההוצאה מהרשימה? היא תישמר ביומן.">${csrf(req)}<input type="hidden" name="reason" value="הוסרה על ידי המנהל"><button class="link">הסרה</button></form></td></tr>`), 'אין הוצאות בתקופה')}</div>`));
    } catch (e) { next(e); }
  });
  const expenseInput = (req: Request) => ({ date: reqDate(req.body.date), supplier: String(req.body.supplier || ''), category: String(req.body.category || ''), description: req.body.description, amount: shekels(req.body.amount),
    invoice: req.file ? { buffer: req.file.buffer, originalName: req.file.originalname } : null });
  app.post('/admin/expenses', upload.single('invoice'), requireCsrf, action(async (req) => { await saveExpense(actorOf(req), expenseInput(req)); return '/admin/expenses'; }));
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
        eligible.push(html`<tr><td><a href="/admin/apartments/${a.id}">${a.number}</a> · ${a.family_name}</td><td class="num">${money(amount)}</td><td>${status.plan ? money(status.planFuture) : '—'}</td>
          <td>${residents.map((r) => html`<div>${r.full_name}: ${isEmail(r.email) ? (r.receive_reminders ? tag('דוא״ל', 'green') : tag('ביקש לא לקבל', 'gray')) : tag('אין דוא״ל', 'amber')}
            ${waPhone(r.phone) ? html`<form method="post" action="/admin/whatsapp" class="inline">${csrf(req)}<input type="hidden" name="residentId" value="${r.id}"><button class="link">וואטסאפ</button></form>` : tag(r.phone ? 'טלפון לא תקין' : 'אין טלפון', 'amber')}</div>`)}</td></tr>`);
      }
      const history = await q(pool, `SELECT o.*, r.full_name, rm.apartment_id, a.number FROM email_outbox o LEFT JOIN residents r ON r.id=o.resident_id LEFT JOIN reminders rm ON rm.id=o.reminder_id LEFT JOIN apartments a ON a.id=rm.apartment_id
          WHERE o.kind='reminder' ORDER BY o.id DESC LIMIT 60`);
      const failedLogin = (await one(pool, `SELECT count(*)::int n FROM email_outbox WHERE kind='login' AND status='failed'`))!.n;
      const OS: Record<string, [string, any]> = { queued: ['בתור', 'gray'], sending: ['בשליחה', 'amber'], sent: ['נשלח', 'green'], failed: ['נכשל', 'red'], suppressed: ['בוטל לפני שליחה', 'gray'] };
      res.send(page(req, 'תזכורות', html`<h1>תזכורות תשלום</h1>
        <div class="grid2"><div class="card"><h2>הגדרות</h2><form method="post" action="/admin/reminders/settings" class="stack">${csrf(req)}
          <label class="check"><input type="checkbox" name="enabled" ${s.enabled ? raw('checked') : ''}> שליחה אוטומטית בדוא״ל פעילה</label><div class="fields">
          ${field('ימי חסד אחרי מועד התשלום', html`<input type="number" name="graceDays" min="0" max="60" value="${s.graceDays}">`)}
          ${field('תזכורת ראשונה אחרי (ימים נוספים)', html`<input type="number" name="firstAfterDays" min="0" max="60" value="${s.firstAfterDays}">`)}
          ${field('חזרה כל (ימים)', html`<input type="number" name="repeatDays" min="0" max="90" value="${s.repeatDays}">`, '0 = תזכורת חד־פעמית')}
          ${field('מקסימום תזכורות לחוב', html`<input type="number" name="maxReminders" min="1" max="12" value="${s.maxReminders}">`)}
          ${field('שעת שליחה (שעון ישראל)', html`<input type="number" name="sendHour" min="6" max="21" value="${s.sendHour}">`)}</div>
          ${field('נושא', html`<input name="subject" required maxlength="160" value="${s.subject}">`)}${field('תוכן', html`<textarea name="body" required rows="9">${s.body}</textarea>`, 'משתנים: {שם} {דירה} {משפחה} {סכום} {פירוט} {תאריך} {ועד} {מנהל}')}
          <div class="actions"><button class="primary">שמירת הגדרות</button></div></form>
          <form method="post" action="/admin/reminders/run" class="actions" style="margin-top:.6rem">${csrf(req)}<button>הרצת תזכורות ושליחה עכשיו</button><small class="muted">פועל לפי ההגדרות; לא נשלחת תזכורת כפולה באותו יום.</small></form></div>
          <div class="card"><h2>תצוגה מקדימה</h2>${preview ? html`<p><b>${preview.subject}</b></p><pre class="mail">${preview.body}</pre>` : empty('אין כרגע דירות בפיגור לתצוגה')}</div></div>
        <div class="card"><h2>דירות שזכאיות לתזכורת היום</h2><p class="muted">רק חוב שמועדו עבר (כולל ימי חסד). תשלומי הסדר עתידיים וסכומים ששולמו אינם נכללים. "וואטסאפ" פותח שיחה עם הנוסח המדויק – השליחה עצמה בידיכם ואינה מאומתת.</p>
          ${table(['דירה', ['בפיגור', 'num'], 'הסדר עתידי (לא נכלל)', 'נמענים'], eligible, 'אין דירות בפיגור 🙂')}</div>
        ${failedLogin ? html`<div class="flash err">${failedLogin} הודעות כניסה לא נשלחו – בדקו את הגדרות הדוא״ל.</div>` : ''}
        <div class="card"><h2>היסטוריית שליחה</h2>${table(['נוצר', 'דירה', 'נמען', 'מצב', 'ניסיונות', ''], history.map((o) => html`<tr><td>${fmtDateTime(o.created_at)}</td><td>${o.number ?? ''}</td><td>${o.full_name ?? ''}<br><small dir="ltr">${o.to_email}</small></td>
          <td>${tag(OS[o.status][0], OS[o.status][1])}${o.last_error ? html`<br><small>${o.last_error}</small>` : ''}</td><td>${o.attempts}</td>
          <td class="actions"><details><summary>נוסח</summary><pre class="mail">${o.subject}\n\n${o.body_text}</pre></details>
            ${o.status === 'failed' ? html`<form method="post" action="/admin/outbox/${o.id}/retry" class="inline">${csrf(req)}<button class="link">ניסיון חוזר</button></form>` : ''}
            ${o.resident_id ? html`<form method="post" action="/admin/whatsapp" class="inline">${csrf(req)}<input type="hidden" name="residentId" value="${o.resident_id}"><input type="hidden" name="reminderId" value="${o.reminder_id}"><button class="link">וואטסאפ עם אותו נוסח</button></form>` : ''}</td></tr>`), 'עדיין לא נשלחו תזכורות')}</div>`));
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
      const list = await q(pool, `SELECT t.*, a.number, r.full_name FROM tickets t JOIN apartments a ON a.id=t.apartment_id JOIN residents r ON r.id=t.resident_id ORDER BY (t.status IN ('done','closed')), t.id DESC`);
      res.send(page(req, 'פניות ורעיונות', html`<h1>פניות ורעיונות</h1>${table(['#', 'סוג', 'נושא', 'דירה', 'פונה', 'נפתח', 'מצב'], list.map((t) => html`<tr><td><a href="/admin/tickets/${t.id}">${t.id}</a></td><td>${t.kind === 'fault' ? 'תקלה' : 'רעיון'}</td><td><a href="/admin/tickets/${t.id}">${t.title}</a></td><td>${t.number}</td><td>${t.full_name}</td><td>${fmtDateTime(t.created_at)}</td><td>${ticketStatus(t.status)}</td></tr>`), 'אין פניות')}`));
    } catch (e) { next(e); }
  });
  app.get('/admin/tickets/:id', async (req, res, next) => {
    try {
      const t = await one(pool, `SELECT t.*, a.number, r.full_name FROM tickets t JOIN apartments a ON a.id=t.apartment_id JOIN residents r ON r.id=t.resident_id WHERE t.id=$1`, [intParam(req.params.id)]);
      if (!t) return res.status(404).send(page(req, 'לא נמצא', html`<h1>הפנייה לא נמצאה</h1>`));
      const ev = await q(pool, 'SELECT * FROM ticket_events WHERE ticket_id=$1 ORDER BY id', [t.id]);
      res.send(page(req, `פנייה ${t.id}`, html`<h1>${t.title}</h1><p>${t.kind === 'fault' ? 'תקלה' : 'רעיון'} · דירה ${t.number} · ${t.full_name} · ${ticketStatus(t.status)}</p>
        <div class="card"><p style="white-space:pre-wrap;color:inherit">${t.description}</p>${t.image_file_id ? html`<img src="/files/${t.image_file_id}" alt="תמונה מצורפת" style="max-width:100%;max-height:420px">` : ''}</div>
        <div class="card"><h2>עדכונים</h2>${table(['מתי', 'מצב', 'תגובה (גלויה לדייר)'], ev.map((e) => html`<tr><td>${fmtDateTime(e.created_at)}</td><td>${e.status ? ticketStatus(e.status) : ''}</td><td style="white-space:pre-wrap">${e.response || ''}</td></tr>`))}
          <form method="post" action="/admin/tickets/${t.id}" class="stack">${csrf(req)}${field('מצב', html`<select name="status">${options([['new', 'חדש'], ['in_progress', 'בטיפול'], ['done', 'טופל'], ['closed', 'נסגר']], t.status)}</select>`)}
          ${field('תגובה לדייר', html`<textarea name="response" maxlength="3000"></textarea>`)}<button class="primary">שמירת עדכון</button></form></div><a class="btn" href="/admin/tickets">חזרה</a>`));
    } catch (e) { next(e); }
  });
  app.post('/admin/tickets/:id', action(async (req, res) => { await respondTicket(actorOf(req), intParam(req.params.id), String(req.body.status), String(req.body.response || '')); setFlash(res, { ok: 'העדכון נשמר' }); }));

  // ------------------------------------------------------------ polls
  app.get('/admin/polls', async (req, res, next) => {
    try {
      const list = await q(pool, `SELECT p.*, (SELECT count(*)::int FROM votes v WHERE v.poll_id=p.id) AS votes FROM polls p ORDER BY p.id DESC`);
      const aptCount = (await one(pool, 'SELECT count(*)::int n FROM apartments WHERE archived_at IS NULL'))!.n;
      res.send(page(req, 'סקרים והצבעות', html`<h1>סקרים והצבעות</h1>${table(['#', 'שאלה', 'עד', 'מצב', 'הצביעו'], list.map((p) => html`<tr><td>${p.id}</td><td><a href="/admin/polls/${p.id}">${p.question}</a></td><td>${fmtDateTime(p.deadline)}</td>
          <td>${p.status === 'open' ? tag('פתוח', 'green') : p.status === 'closed' ? tag('סגור', 'gray') : tag('טיוטה', 'amber')}</td><td>${p.votes}/${aptCount} דירות</td></tr>`), 'עדיין לא נוצרו סקרים')}
        <div class="card" id="new"><h2>יצירת הצבעה</h2>${pollForm(req, '/admin/polls', null, [])}</div>`));
    } catch (e) { next(e); }
  });
  app.post('/admin/polls', action(async (req) => {
    const id = await createPoll(actorOf(req), { question: String(req.body.question || ''), description: req.body.description, deadline: String(req.body.deadline || ''), options: ([] as string[]).concat(req.body.opt || []) });
    return `/admin/polls/${id}`;
  }));
  app.get('/admin/polls/:id', async (req, res, next) => {
    try {
      const p = await one(pool, 'SELECT * FROM polls WHERE id=$1', [intParam(req.params.id)]);
      if (!p) return res.status(404).send(page(req, 'לא נמצא', html`<h1>ההצבעה לא נמצאה</h1>`));
      const results = await pollResults(p.id);
      const voters = await q(pool, `SELECT a.number, r.full_name, o.label, v.created_at FROM votes v JOIN apartments a ON a.id=v.apartment_id JOIN residents r ON r.id=v.resident_id JOIN poll_options o ON o.id=v.option_id WHERE v.poll_id=$1 ORDER BY v.id`, [p.id]);
      res.send(page(req, 'הצבעה', html`<h1>${p.question}</h1><p>${p.status === 'open' ? tag('פתוח', 'green') : p.status === 'closed' ? tag('סגור', 'gray') : tag('טיוטה', 'amber')} · עד ${fmtDateTime(p.deadline)}</p>
        <div class="actions">${p.status !== 'open' ? html`<form method="post" action="/admin/polls/${p.id}/status">${csrf(req)}<input type="hidden" name="status" value="open"><button class="primary">פתיחה להצבעה</button></form>` : ''}
          ${p.status === 'open' ? html`<form method="post" action="/admin/polls/${p.id}/status" data-confirm="לסגור את ההצבעה?">${csrf(req)}<input type="hidden" name="status" value="closed"><button>סגירת ההצבעה</button></form>` : ''}</div>
        <div class="grid2"><div class="card"><h2>תוצאות</h2>${table(['אפשרות', ['קולות', 'num']], results.map((r) => html`<tr><td>${r.label}</td><td class="num">${r.votes}</td></tr>`))}
          <details><summary>מי הצביע (${voters.length})</summary>${table(['דירה', 'בשם', 'בחירה', 'מתי'], voters.map((v) => html`<tr><td>${v.number}</td><td>${v.full_name}</td><td>${v.label}</td><td>${fmtDateTime(v.created_at)}</td></tr>`))}</details></div>
          <div class="card"><h2>עריכה</h2>${voters.length ? html`<p class="muted">כבר נספרו קולות: נוסח השאלה והאפשרויות נעול כדי לשמור על משמעות ההצבעה. אפשר לשנות מועד סיום ותיאור.</p>` : ''}${pollForm(req, `/admin/polls/${p.id}`, p, results)}</div></div>`));
    } catch (e) { next(e); }
  });
  app.post('/admin/polls/:id', action(async (req) => {
    const ids = ([] as string[]).concat(req.body.optId || []);
    const labels = ([] as string[]).concat(req.body.opt || []);
    await updatePoll(actorOf(req), intParam(req.params.id), { question: String(req.body.question || ''), description: req.body.description, deadline: String(req.body.deadline || ''),
      options: labels.map((l, i) => ({ id: Number(ids[i]) || undefined, label: l })) });
  }));
  app.post('/admin/polls/:id/status', action(async (req) => { await setPollStatus(actorOf(req), intParam(req.params.id), req.body.status === 'open' ? 'open' : 'closed'); }));

  // ------------------------------------------------------------ documents & contacts
  app.get('/admin/documents', async (req, res, next) => {
    try {
      const docs = await q(pool, 'SELECT d.*, f.original_name FROM documents d LEFT JOIN files f ON f.id=d.file_id WHERE d.archived_at IS NULL ORDER BY d.category, d.title');
      const contacts = await q(pool, 'SELECT * FROM contacts WHERE archived_at IS NULL ORDER BY emergency DESC, sort, name');
      const csrfField = html`<input type="hidden" name="_csrf" value="${req.session!.csrf}">`;
      res.send(page(req, 'מסמכים וקשר', html`<h1>מסמכים וקשר</h1>
        <div class="card"><h2>מסמכים</h2>${table(['מסמך', 'קטגוריה', 'קובץ', 'עדכון / החלפה', ''], docs.map((d) => html`<tr><td>${d.title}</td><td>${d.category}</td><td>${d.file_id ? html`<a href="/files/${d.file_id}" target="_blank" rel="noopener">${d.original_name}</a>` : ''}</td>
          <td><form method="post" action="/admin/documents/${d.id}" enctype="multipart/form-data" class="actions">${csrfField}<input name="title" value="${d.title}" required><input name="category" value="${d.category}"><input type="file" name="file" accept="application/pdf,image/*" aria-label="קובץ חלופי"><button>שמירה</button></form></td>
          <td><form method="post" action="/admin/documents/${d.id}/archive" data-confirm="להסיר את המסמך מהספרייה?">${csrf(req)}<button class="link">הסרה</button></form></td></tr>`), 'עדיין לא הועלו מסמכים. מומלץ להתחיל בתקנון הבניין.')}
          <h3>הוספת מסמך</h3><form method="post" action="/admin/documents" enctype="multipart/form-data" class="stack">${csrfField}<div class="fields">${field('שם המסמך', html`<input name="title" required maxlength="100">`)}${field('קטגוריה', html`<input name="category" value="תקנון וטפסים" maxlength="40">`)}${field('קובץ (PDF/תמונה)', html`<input type="file" name="file" required accept="application/pdf,image/*">`)}</div>${field('תיאור', html`<input name="description" maxlength="200">`)}<button class="primary">העלאה</button></form></div>
        <div class="card"><h2>אנשי קשר</h2>${table(['שם', 'תפקיד', 'טלפון', 'חירום', ''], contacts.map((c) => html`<tr><td colspan="4"><form method="post" action="/admin/contacts/${c.id}" class="actions">${csrf(req)}<input name="name" value="${c.name}" required aria-label="שם"><input name="role" value="${c.role}" required aria-label="תפקיד"><input name="phone" value="${c.phone || ''}" dir="ltr" aria-label="טלפון"><label class="check"><input type="checkbox" name="emergency" ${c.emergency ? raw('checked') : ''}> חירום</label><input name="notes" value="${c.notes || ''}" aria-label="הערות" placeholder="הערות"><button>שמירה</button></form></td>
          <td><form method="post" action="/admin/contacts/${c.id}/remove" data-confirm="להסיר את איש הקשר?">${csrf(req)}<button class="link">הסרה</button></form></td></tr>`), 'אין אנשי קשר')}
          <h3>הוספת איש קשר</h3><form method="post" action="/admin/contacts" class="actions">${csrf(req)}<input name="name" required placeholder="שם"><input name="role" required placeholder="תפקיד (שירות מעליות, אינסטלטור, עירייה…)"><input name="phone" placeholder="טלפון" dir="ltr"><label class="check"><input type="checkbox" name="emergency"> חירום</label><button class="primary">הוספה</button></form></div>`));
    } catch (e) { next(e); }
  });
  app.post('/admin/documents', upload.single('file'), requireCsrf, action(async (req) => { await saveDocument(actorOf(req), { title: String(req.body.title || ''), category: String(req.body.category || ''), description: req.body.description, file: req.file ? { buffer: req.file.buffer, originalName: req.file.originalname } : null }); return '/admin/documents'; }));
  app.post('/admin/documents/:id', upload.single('file'), requireCsrf, action(async (req) => { await saveDocument(actorOf(req), { id: intParam(req.params.id), title: String(req.body.title || ''), category: String(req.body.category || ''), file: req.file ? { buffer: req.file.buffer, originalName: req.file.originalname } : null }); return '/admin/documents'; }));
  app.post('/admin/documents/:id/archive', action(async (req) => { await archiveDocument(actorOf(req), intParam(req.params.id)); }));
  const contactInput = (b: any) => ({ name: String(b.name || ''), role: String(b.role || ''), phone: b.phone, notes: b.notes, emergency: b.emergency === 'on' });
  app.post('/admin/contacts', action(async (req) => { await saveContact(actorOf(req), contactInput(req.body)); }));
  app.post('/admin/contacts/:id', action(async (req) => { await saveContact(actorOf(req), { id: intParam(req.params.id), ...contactInput(req.body) }); }));
  app.post('/admin/contacts/:id/remove', action(async (req) => { await removeContact(actorOf(req), intParam(req.params.id)); }));

  // ------------------------------------------------------------ settings
  app.get('/admin/settings', async (req, res, next) => {
    try {
      const b = await one(pool, 'SELECT * FROM building WHERE id=1');
      res.send(page(req, 'הגדרות', html`<h1>הגדרות</h1><form method="post" action="/admin/settings" class="stack">${csrf(req)}
        <div class="card"><h2>הבניין והוועד</h2><div class="fields">${field('רחוב', html`<input name="street" required value="${b.street}">`)}${field('מספר בית', html`<input name="house_number" required value="${b.house_number}">`)}
          ${field('כניסה', html`<input name="entrance" value="${b.entrance}">`)}${field('עיר', html`<input name="city" required value="${b.city}">`)}${field('שם הוועד', html`<input name="committee_name" required value="${b.committee_name}">`)}
          ${field('שם מנהל הוועד', html`<input name="admin_name" required value="${b.admin_name}">`)}${field('טלפון לבירורים', html`<input name="admin_phone" value="${b.admin_phone || ''}" dir="ltr">`)}</div></div>
        <div class="card"><h2>פרטי מנפיק הקבלות</h2><p class="muted">יש לאשר מול רואה חשבון את הנוסח, פרטי המנפיק ושיטת המספור לפני הנפקה רשמית. המערכת אינה מוסמכת ואינה מצהירה על אישור.</p><div class="fields">
          ${field('שם המנפיק', html`<input name="issuer_name" value="${b.issuer_name || ''}">`)}${field('מספר מזהה (ת.ז./עוסק)', html`<input name="issuer_id" value="${b.issuer_id || ''}">`)}${field('כתובת המנפיק', html`<input name="issuer_address" value="${b.issuer_address || ''}">`)}</div>
          ${field('נוסח תחתית הקבלה', html`<input name="receipt_footer" value="${b.receipt_footer || ''}" maxlength="300">`)}
          <label class="check"><input type="checkbox" name="receipts_live" ${b.receipts_live ? raw('checked') : ''}> הנוסח והמספור אושרו (מסיר את הסימון "ממתין לאישור")</label></div>
        <div class="card"><h2>ברירות מחדל לדירות חדשות</h2><div class="fields">${field('דמי ועד (₪)', html`<input name="default_fee" required inputmode="decimal" value="${(b.default_fee / 100).toFixed(2)}">`)}
          ${field('יום תשלום', html`<input type="number" name="default_due_day" min="1" max="28" value="${b.default_due_day}">`)}${field('שיטת גבייה', html`<select name="default_mode">${options([['manual', 'ידנית'], ['automatic', 'אוטומטית']], b.default_mode)}</select>`)}</div>
          <label class="check"><input type="checkbox" name="apply_all"> להחיל את דמי הוועד ויום התשלום על כל הדירות הפעילות החל מחודש:</label><input type="month" name="apply_month" value="${today().slice(0, 7)}" style="max-width:220px">
          <small class="muted">שיטת הגבייה של כל דירה נשמרת. חיובים שכבר נוצרו אינם משתנים.</small></div>
        <div class="actions"><button class="primary">שמירת הגדרות</button></div></form>`));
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

  // ------------------------------------------------------------ exports, audit, dev mailbox
  app.get('/admin/exports', (req, res) => {
    const y = today().slice(0, 4);
    res.send(page(req, 'דוחות Excel', html`<h1>דוחות Excel</h1><div class="card"><form method="get" action="/admin/exports.xlsx" class="actions">
      <label class="field">מתאריך<input type="date" name="from" required value="${y}-01-01"></label><label class="field">עד תאריך<input type="date" name="to" required value="${monthEnd(today())}"></label><button class="primary">הורדת קובץ Excel</button></form>
      <p class="muted">גיליונות: סיכום והגדרות (ברוטו מול נטו), מצב דירות, חיובים, תשלומים, שיוכים, תשלומי הסדר, קבלות וביטולים, הוצאות, התאמת סליקה. סכומים ותאריכים נשמרים כמספרים ותאריכים אמיתיים.</p></div>`));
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
      const list = await q(pool, 'SELECT * FROM audit_log ORDER BY id DESC LIMIT 300');
      res.send(page(req, 'יומן פעולות', html`<h1>יומן פעולות</h1>${table(['מתי', 'מי', 'פעולה', 'ישות', 'פרטים'], list.map((l) => html`<tr><td>${fmtDateTime(l.at)}</td><td>${l.actor_type}${l.actor_id ? ` #${l.actor_id}` : ''}</td><td>${l.action}</td><td>${l.entity} ${l.entity_id ?? ''}</td><td><small>${JSON.stringify(l.details).slice(0, 240)}</small></td></tr>`))}`));
    } catch (e) { next(e); }
  });
  app.get('/admin/dev-mailbox', async (req, res, next) => {
    try {
      if (!devToolsEnabled()) return res.status(404).send('not found');
      const list = await q(pool, 'SELECT * FROM dev_mailbox ORDER BY id DESC LIMIT 50');
      res.send(page(req, 'תיבת דואר לבדיקות', html`<h1>תיבת דואר לבדיקות</h1><p>זמין רק בסביבת פיתוח/הדגמה. שום הודעה לא נשלחת החוצה.</p>
        ${list.length ? list.map((m) => html`<div class="card"><p><b>${m.subject}</b> · אל <span dir="ltr">${m.to_email}</span> · ${fmtDateTime(m.created_at)}</p><pre class="mail">${m.body_text}</pre></div>`) : empty('אין הודעות')}`));
    } catch (e) { next(e); }
  });
}

function pollForm(req: Request, act: string, p: any, opts: { id: number; label: string }[]): Raw {
  const rows = [...opts.map((o) => ({ id: String(o.id), label: o.label })), { id: '', label: '' }, { id: '', label: '' }].slice(0, Math.max(opts.length + 2, 3));
  const dl = p ? new Date(p.deadline) : new Date(Date.now() + 7 * 86400000);
  const local = new Date(dl.getTime() - dl.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  return html`<form method="post" action="${act}" class="stack">${csrf(req)}${field('שאלת ההצבעה', html`<input name="question" required maxlength="200" value="${p?.question ?? ''}">`)}
    ${field('הסבר', html`<input name="description" maxlength="400" value="${p?.description ?? ''}">`)}${field('מועד סיום', html`<input type="datetime-local" name="deadline" required value="${local}">`, 'לפי שעון המחשב')}
    <fieldset><legend>אפשרויות</legend>${rows.map((o) => html`<input type="hidden" name="optId" value="${o.id}"><input name="opt" value="${o.label}" maxlength="120" placeholder="אפשרות" style="margin-bottom:.4rem">`)}</fieldset>
    <button class="primary">${p ? 'שמירה' : 'יצירת הצבעה (טיוטה)'}</button></form>`;
}
