import type { Express, Request } from 'express';
import { pool, q, one, tx } from '../lib/db.js';
import { fmtDate, fmtDateTime, today, monthStart, monthLabel, addMonths, isIsoDate, dueDateFor } from '../lib/clock.js';
import { parseShekels } from '../lib/money.js';
import { UserError } from '../lib/errors.js';
import { adminLogin, createSession, revokeSession } from '../services/auth.js';
import {
  apartmentStatus, openCharges, suggestAllocation, recordPayment, cancelPayment, allocate, reverseAllocation, applyCredit,
  createCharge, voidCharge, createDebtPlan, cancelDebtPlan, updateDebtPlanDetails, setTerms, recordDebt, KIND_LABEL, METHOD_LABEL, SOURCE_LABEL, paymentUnallocated, Method,
} from '../services/ledger.js';
import { monthSummary, monthlySeries, recordedBalance } from '../services/reports.js';
import { createApartment, updateApartment, archiveApartment, addResident, updateResident } from '../services/apartments.js';
import { addAlias, removeAlias, updateAlias } from '../services/imports.js';
import { createAssessment } from '../services/billing.js';
import { chargeDescription, page, html, raw, csrf, money, table, field, tag, options, empty, Raw, icon, kpi, actionsMenu, sectionNav, monthSelect, notFound, backLink } from './html.js';
import { action, setFlash, SESSION_COOKIE, cookieOpts } from './app.js';
import { requireAdmin, actorOf, intParam } from './guards.js';
import { planBlock } from './resident.js';
import { monthlyRoutes } from './monthly.js';
import { adminRoutes2 } from './admin2.js';
import { debtRoutes } from './debts.js';

export const shekels = (v: unknown, label = 'סכום') => {
  const a = parseShekels(v);
  if (a === null || a <= 0) throw new UserError(`${label} לא תקין`);
  return a;
};
export const reqDate = (v: unknown, label = 'תאריך') => { if (!isIsoDate(v)) throw new UserError(`${label} לא תקין`); return v as string; };
const toInput = (agorot: number) => (agorot / 100).toFixed(2);
const shekelsRound = (agorot: number) => `₪${Math.round(agorot / 100).toLocaleString('en-US')}`;
const METHODS: [string, string][] = Object.entries(METHOD_LABEL);

function statusTag(s: any) {
  if (s.overdue > 0) return tag(`בפיגור ${(s.overdue / 100).toLocaleString('en-US')}₪`, 'red');
  if (s.plan && !s.plan.completed) return tag('עומד בהסדר', 'green');
  return tag('מעודכן', 'green');
}

export function adminRoutes(app: Express) {
  // ------------------------------------------------------------ login
  app.get('/admin/login', (req, res) => {
    if (req.session?.userType === 'admin') return res.redirect(303, '/admin');
    res.send(page(req, 'כניסת מנהל', html`<div class="card"><h1>כניסת מנהל הוועד</h1>
      <form method="post" action="/admin/login" class="stack" autocomplete="off">${csrf(req)}
      ${field('דוא״ל', html`<input type="email" name="email" required autocomplete="username">`)}
      ${field('סיסמה', html`<span class="pw-wrap"><input type="password" name="password" id="admin-pw" required autocomplete="current-password"><button type="button" class="iconbtn pw-toggle" data-pw-toggle="admin-pw" aria-label="הצגת הסיסמה" aria-pressed="false">${icon('eye')}</button></span>`)}
      <button class="primary">כניסה</button></form></div>`, { bare: true, corner: { href: '/login', label: 'כניסת דיירים', icon: 'home' } }));
  });
  app.post('/admin/login', async (req, res, next) => {
    try {
      const id = await adminLogin(String(req.body.email || ''), String(req.body.password || ''), req.ip || 'unknown');
      if (!id) { setFlash(res, { err: 'פרטי הכניסה שגויים, או שבוצעו יותר מדי ניסיונות. נסו שוב בעוד מספר דקות.' }); return res.redirect(303, '/admin/login'); }
      const { token } = await createSession('admin', id);
      res.cookie(SESSION_COOKIE, token, cookieOpts());
      res.redirect(303, '/admin');
    } catch (e) { next(e); }
  });
  app.post('/admin/logout', async (req, res) => {
    await revokeSession(req.cookies?.[SESSION_COOKIE]);
    res.clearCookie(SESSION_COOKIE, cookieOpts());
    res.set('Clear-Site-Data', '"cache", "cookies", "storage"');
    res.redirect(303, '/admin/login');
  });

  app.use('/admin', requireAdmin);

  // ------------------------------------------------------------ dashboard
  app.get('/admin', async (req, res, next) => {
    try {
      const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? `${req.query.month}-01` : monthStart(today());
      const s = await monthSummary(pool, month);
      const months = Array.from({ length: 14 }, (_, i) => addMonths(monthStart(today()), -i));
      const tickets = (await one(pool, `SELECT count(*)::int n FROM tickets WHERE status IN ('new','in_progress')`))!.n;
      const staged = (await one(pool, `SELECT count(*)::int n FROM import_rows WHERE status IN ('staged','deferred')`))!.n;
      const failedMail = (await one(pool, `SELECT count(*)::int n FROM email_outbox WHERE status='failed'`))!.n;
      const series = await monthlySeries(pool, month, 6);
      const balance = await recordedBalance(pool, s.asOf);
      const maxV = Math.max(1, ...series.flatMap((m) => [m.gross, m.expenses]));
      const h = (v: number) => `${Math.max(1, Math.round((v / maxV) * 100))}%`;
      res.send(page(req, 'סקירה כללית', html`
        <div class="heading"><div><h1>סקירה כללית</h1><p>${monthLabel(month)} · נתונים נכון ל-${fmtDate(s.asOf)}</p></div>
        <form method="get" class="actions"><select name="month" aria-label="חודש">${options(months.map((m) => [m.slice(0, 7), monthLabel(m)]), month.slice(0, 7))}</select><button>הצגה</button></form></div>
        <div class="kpis">
          ${kpi('נגבה בחודש (ברוטו)', money(s.gross), `${s.paymentsCount} תשלומים${s.bySource.length ? ' · ' : ''}${s.bySource.map((b: any) => `${SOURCE_LABEL[b.source as keyof typeof SOURCE_LABEL]} ${(b.s / 100).toLocaleString('en-US')}₪`).join(' · ')}`, { icon: 'coins', tone: 'featured' })}
          ${kpi('הוצאות בחודש', money(s.expenses), html`<a href="/admin/expenses?from=${s.from}&to=${s.to}">לפירוט ההוצאות</a>`, { icon: 'wallet', tone: 'warn' })}
          ${kpi('יתרה בפיגור', money(s.overdueTotal), `${s.overdueCount} דירות בפיגור`, { icon: 'alert', tone: s.overdueTotal ? 'bad' : 'good' })}
          ${kpi('דירות מעודכנות', String(s.currentCount), `מתוכן ${s.planCurrent} עומדות בהסדר`, { icon: 'check', tone: 'good' })}
        </div>
        <div class="chart-row">
          <div class="card chart-card"><h2>${icon('chart')} גבייה מול הוצאות · 6 חודשים</h2>
            <div class="balance-summary">
              <div><h3>יתרה לפי הרישומים</h3><p>מצטבר עד ${fmtDate(s.asOf)}</p></div>
              <strong>${money(balance.remaining)}</strong>
              <p>נגבה ${money(balance.collected)} · הוצאות ${money(balance.spent)}</p>
            </div>
            <div class="chart2" style="--n:${series.length}" role="img" aria-label="גרף גבייה והוצאות לפי חודש, עם ההפרש בכל חודש">${series.map((m) => {
              const net = m.gross - m.expenses;
              const bar = (v: number, cls: string, name: string) => { const pct = Math.round((v / maxV) * 100); return html`<div class="bar ${cls} ${pct < 30 ? 'out' : ''}" style="--h:${Math.max(pct, v ? 2 : 1)}%" title="${name} ${shekelsRound(v)}">${v ? html`<span>${shekelsRound(v)}</span>` : ''}</div>`; };
              return html`<div class="ccol"><div class="diff ${net > 0 ? 'pos' : net < 0 ? 'neg' : 'zero'}" title="הפרש: נגבה פחות הוצאות"><span class="long">${net > 0 ? '+' : net < 0 ? '−' : ''}${shekelsRound(Math.abs(net))}</span><span class="short">${net > 0 ? '+' : net < 0 ? '−' : ''}${Math.round(Math.abs(net) / 100)}</span></div>
                <div class="bars">${bar(m.gross, 'inc', 'נגבה')}${bar(m.expenses, 'exp', 'הוצאות')}</div></div>`;
            })}</div>
            <div class="chart-labels" style="--n:${series.length}">${series.map((m) => html`<a href="/admin/monthly?month=${m.month.slice(0, 7)}">${monthLabel(m.month, false)}</a>`)}</div>
            <div class="legend"><span>נגבה (ברוטו)</span><span class="exp">הוצאות</span><span class="dif">הפרש = נגבה פחות הוצאות</span></div>
            <div class="sr-only"><table><caption>גבייה, הוצאות והפרש</caption>${series.map((m) => html`<tr><th>${monthLabel(m.month)}</th><td>${(m.gross / 100).toFixed(2)}</td><td>${(m.expenses / 100).toFixed(2)}</td><td>${((m.gross - m.expenses) / 100).toFixed(2)}</td></tr>`)}</table></div></div>
        </div>
        <div class="grid2">
          <div class="card"><h2>${icon('bell')} משימות פתוחות</h2>${(tickets || staged || failedMail) ? html`<div class="tasklist">
            ${staged ? html`<a class="task" href="/admin/imports">${icon('import')}<span><b>${staged} שורות דוח</b> ממתינות לבדיקה</span></a>` : ''}
            ${tickets ? html`<a class="task" href="/admin/tickets">${icon('message')}<span><b>${tickets} פניות</b> פתוחות</span></a>` : ''}
            ${failedMail ? html`<a class="task" href="/admin/reminders">${icon('alert')}<span><b>${failedMail} הודעות דוא״ל</b> נכשלו</span></a>` : ''}</div>` : empty('אין משימות פתוחות – הכל מטופל', 'check')}
            <div class="actions quick"><a class="btn primary" href="/admin/pay">${icon('coins')}<span>רישום תשלום</span></a><a class="btn" href="/admin/imports#upload">${icon('import')}<span>ייבוא דוח</span></a><a class="btn" href="/admin/expenses#new">${icon('wallet')}<span>הוצאה</span></a></div></div>
        </div>
        <div class="card"><div class="heading compact"><h2>מצב הדירות</h2><label class="search">${icon('search')}<input type="search" data-filter="#apt-status" placeholder="חיפוש דירה או משפחה" aria-label="חיפוש דירה"></label></div><div id="apt-status">${table(['דירה', 'משפחה', ['גבייה', 'opt'], 'דמי ועד החודש', ['שולם בחודש', 'num opt'], ['חיובים מיוחדים פתוחים', 'num opt'], ['יתרת הסדר', 'num opt'], ['בפיגור', 'num'], ['זכות', 'num opt'], 'מצב', 'פעולות'],
          s.apartments.map((a: any) => html`<tr><td><a href="/admin/apartments/${a.id}">${a.number}</a></td><td>${a.family_name}</td><td>${a.mode === 'automatic' ? 'אוטומטית' : 'ידנית'}</td>
          <td>${a.status.currentMonthDues ? (a.status.currentMonthDues.open === 0 ? tag('שולם', 'green') : money(a.status.currentMonthDues.open)) : '—'}</td>
          <td class="num">${money(a.paidMonth)}</td><td class="num">${money(a.special)}</td><td class="num">${a.status.plan ? money(a.status.plan.remainingPrincipal) : '—'}</td>
          <td class="num">${money(a.status.overdue)}</td><td class="num">${money(a.status.credit)}</td><td>${statusTag(a.status)}</td><td><a class="btn small" href="/admin/apartments/${a.id}?edit=details#apartment-details">עריכת דירה</a></td></tr>`), 'עדיין לא הוגדרו דירות')}</div></div>`));
    } catch (e) { next(e); }
  });

  // ------------------------------------------------------------ apartments
  app.get('/admin/apartments', async (req, res, next) => {
    try {
      const showArchived = req.query.archived === '1';
      const apts = await q(pool, `SELECT a.*, (SELECT count(*)::int FROM residents r WHERE r.apartment_id=a.id AND (r.occupancy_end IS NULL OR r.occupancy_end >= $1)) AS residents
          FROM apartments a WHERE ${showArchived ? 'a.archived_at IS NOT NULL' : 'a.archived_at IS NULL'} ORDER BY length(a.number), a.number`, [today()]);
      const b = await one(pool, 'SELECT * FROM building WHERE id=1');
      const stat = new Map<number, any>();
      for (const a of apts) stat.set(a.id, await apartmentStatus(pool, a.id));
      res.send(page(req, 'דירות ודיירים', html`<div class="heading"><div><h1>דירות ודיירים</h1><p>${apts.length} דירות ${showArchived ? 'בארכיון' : 'פעילות'} · <a href="?archived=${showArchived ? '0' : '1'}">${showArchived ? 'לדירות פעילות' : 'לארכיון'}</a></p></div>
          <div class="actions"><a class="btn primary" href="#add-apt">${icon('plus')}<span>הוספת דירה</span></a></div></div>
        <label class="search wide">${icon('search')}<input type="search" data-filter-cards="#apt-list" placeholder="חיפוש לפי מספר, משפחה או הערה" aria-label="חיפוש דירה"></label>
        ${apts.length ? html`<div class="apt-grid" id="apt-list">${apts.map((a) => { const st = stat.get(a.id); return html`<div class="apt-card static" data-search="${a.number} ${a.family_name} ${a.notes || ''}">
          <a class="apt-main" href="/admin/apartments/${a.id}"><span class="apt-num">${a.number}</span><span class="apt-info"><b>משפחת ${a.family_name}</b>
            <small>קומה ${a.floor || '—'} · ${a.residents} דיירים${a.notes ? ` · ${a.notes}` : ''}</small>
            <span>${st.overdue > 0 ? html`<span class="tag red">בפיגור ${money(st.overdue)}</span>` : st.plan && !st.plan.completed ? html`<span class="tag green">עומד בהסדר</span>` : html`<span class="tag green">מעודכן</span>`}${st.credit > 0 ? html` <span class="tag violet">זכות ${money(st.credit)}</span>` : ''}</span></span></a>
          ${showArchived ? '' : html`<div class="apt-actions"><a class="btn small" href="/admin/apartments/${a.id}?edit=details#apartment-details">עריכת דירה</a><a class="btn small primary" href="/admin/apartments/${a.id}/pay">${icon('coins')}<span>תשלום</span></a></div>`}</div>`; })}</div>` : empty('אין דירות', 'building')}
        <details class="card" id="add-apt" ${apts.length ? '' : raw('open')}><summary>${icon('plus')} הוספת דירה</summary><form method="post" action="/admin/apartments" class="stack">${csrf(req)}<div class="fields">
          ${field('מספר דירה', html`<input name="number" required maxlength="6">`)}${field('קומה', html`<input name="floor" maxlength="6">`)}${field('שם משפחה לתצוגה', html`<input name="familyName" required maxlength="60">`)}
          ${field('חודש תחילת חיוב', monthSelect('billingStart', today(), { required: true }))}
          ${field('דמי ועד חודשיים (₪)', html`<input name="fee" inputmode="decimal" value="${toInput(b.default_fee)}">`)}${field('יום תשלום בחודש', html`<input type="number" min="1" max="28" name="dueDay" value="${b.default_due_day}">`)}
          ${field('שיטת גבייה', html`<select name="mode">${options([['manual', 'ידנית – פתוח עד רישום'], ['automatic', 'הסדר אוטומטי (הו"ק/אשראי)']], b.default_mode)}</select>`)}</div>
          ${field('הערות', html`<input name="notes" maxlength="200">`)}<div class="actions"><button class="primary">הוספת דירה</button></div></form></details>`));
    } catch (e) { next(e); }
  });
  app.post('/admin/apartments', action(async (req) => {
    const id = await createApartment(actorOf(req), { number: String(req.body.number || ''), floor: req.body.floor, familyName: String(req.body.familyName || ''),
      billingStart: `${req.body.billingStart}-01`, fee: parseShekels(req.body.fee) ?? undefined, dueDay: Number(req.body.dueDay) || undefined, mode: req.body.mode === 'automatic' ? 'automatic' : 'manual', notes: req.body.notes });
    return `/admin/apartments/${id}`;
  }));

  app.get('/admin/apartments/:id', async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      const a = await one(pool, 'SELECT * FROM apartments WHERE id=$1', [id]);
      if (!a) return res.status(404).send(page(req, 'לא נמצא', notFound('הדירה לא נמצאה', 'ייתכן שהדירה הועברה לארכיון או שהקישור שגוי.', '/admin/apartments')));
      const st = await apartmentStatus(pool, id);
      const residents = await q(pool, 'SELECT * FROM residents WHERE apartment_id=$1 ORDER BY (occupancy_end IS NOT NULL), id', [id]);
      const terms = await q(pool, 'SELECT * FROM apartment_terms WHERE apartment_id=$1 ORDER BY effective_month DESC', [id]);
      const charges = await q(pool, `SELECT c.*, c.amount - COALESCE((SELECT sum(x.amount) FROM allocations x WHERE x.charge_id=c.id AND x.reversed_at IS NULL),0) AS open,
          (SELECT p.id FROM debt_plan_charges d JOIN debt_plans p ON p.id=d.plan_id WHERE d.charge_id=c.id AND p.canceled_at IS NULL LIMIT 1) AS plan_id
          FROM charges c WHERE c.apartment_id=$1 ORDER BY c.due_date DESC, c.id DESC`, [id]);
      const pays = await q(pool, `SELECT p.*, r.id AS receipt_id, r.number AS receipt_number, r.canceled_at AS receipt_canceled,
          (SELECT ir.batch_id FROM import_rows ir WHERE ir.payment_id=p.id AND ir.status IN ('linked','posted') LIMIT 1) AS import_batch,
          p.amount - COALESCE((SELECT sum(x.amount) FROM allocations x WHERE x.payment_id=p.id AND x.reversed_at IS NULL),0) AS free
          FROM payments p LEFT JOIN receipts r ON r.payment_id=p.id WHERE p.apartment_id=$1 ORDER BY p.payment_date DESC, p.id DESC`, [id]);
      const allocs = await q(pool, `SELECT x.*, c.description, c.kind, c.period FROM allocations x JOIN charges c ON c.id=x.charge_id JOIN payments p ON p.id=x.payment_id WHERE p.apartment_id=$1 ORDER BY x.id`, [id]);
      const aliases = await q(pool, 'SELECT * FROM payer_aliases WHERE apartment_id=$1 AND removed_at IS NULL ORDER BY alias', [id]);
      const openList = charges.filter((c) => !c.voided_at && c.open > 0);
      const plans = await q(pool, 'SELECT * FROM debt_plans WHERE apartment_id=$1 ORDER BY id DESC', [id]);
      const log = await q(pool, `SELECT * FROM audit_log WHERE (entity='apartment' AND entity_id=$1) OR (entity='payment' AND entity_id IN (SELECT id::text FROM payments WHERE apartment_id=$2)) ORDER BY id DESC LIMIT 40`, [String(id), id]);
      const t0 = terms[0];
      const editTerm = terms.find((term) => term.effective_month.slice(0, 7) === req.query.editTerms);
      const termFields = editTerm ?? t0;
      res.send(page(req, `דירה ${a.number}`, html`<a class="back" href="/admin/apartments">${icon('arrow')}<span>כל הדירות</span></a>
        <div class="heading"><div><h1>דירה ${a.number} · משפחת ${a.family_name} ${a.archived_at ? tag('בארכיון', 'gray') : ''}</h1><p>${statusTag(st)} · גבייה ${t0?.collection_mode === 'automatic' ? 'אוטומטית' : 'ידנית'} · ${t0 ? html`${money(t0.monthly_fee)} ב-${t0.due_day} לחודש` : ''}</p></div>
          <div class="actions"><a class="btn" href="?edit=details#apartment-details">${icon('settings')}<span>עריכת דירה</span></a><a class="btn primary" href="/admin/apartments/${id}/pay">${icon('coins')}<span>רישום תשלום</span></a><a class="btn" href="/admin/apartments/${id}/debt">${icon('calendar')}<span>רישום חוב / הסדר</span></a></div></div>
        <div class="kpis">
          ${kpi('יתרה בפיגור', money(st.overdue), 'כולל תשלומי הסדר שמועדם עבר', { icon: 'alert', tone: 'featured' })}
          ${kpi('לתשלום היום', money(st.dueToday), undefined, { icon: 'calendar', tone: st.dueToday ? 'warn' : 'good' })}
          ${kpi('עתידי (לא בפיגור)', money(st.upcoming + st.planFuture), 'חיובים והסדר שמועדם טרם הגיע', { icon: 'history' })}
          ${kpi('זכות לא משויכת', money(st.credit), st.credit > 0 ? html`<form method="post" action="/admin/apartments/${id}/apply-credit" class="inline">${csrf(req)}<button class="link">קיזוז מחיובים שמועדם הגיע</button></form>` : 'אין זכות פתוחה', { icon: 'wallet', tone: 'good' })}
        </div>
        ${sectionNav([['#charges', 'חיובים'], ['#payments', 'תשלומים'], ['#plan', 'הסדר חוב'], ['#residents', 'דיירים'], ['#terms', 'תנאי חיוב'], ['#settings', 'שמות משלם והגדרות'], ['#log', 'יומן']])}
        ${planBlock(st.plan)}
        <div class="card" id="charges"><h2>חיובים</h2>${table([['#', 'opt'], 'תיאור', ['סוג', 'opt'], 'מועד', ['סכום', 'num'], ['פתוח', 'num'], 'מצב', ''], charges.map((c) => html`<tr>
          <td>${c.id}</td><td>${chargeDescription(c)}${c.notes ? html`<br><small class="muted">${c.notes}</small>` : ''}</td><td>${KIND_LABEL[c.kind]}</td><td>${fmtDate(c.due_date)}</td><td class="num">${money(c.amount)}</td><td class="num">${c.voided_at ? '—' : money(c.open)}</td>
          <td>${c.voided_at ? tag(`בוטל: ${c.void_reason}`, 'gray') : c.open === 0 ? tag('שולם', 'green') : c.plan_id ? tag('בהסדר', 'violet') : c.due_date < today() ? tag('בפיגור', 'red') : c.due_date === today() ? tag('היום', 'amber') : tag('עתידי', 'gray')}</td>
          <td>${!c.voided_at && c.open === c.amount && !c.plan_id ? actionsMenu(html`<form method="post" action="/admin/charges/${c.id}/void" data-confirm="לבטל את החיוב? הוא יישאר בהיסטוריה כמבוטל.">${csrf(req)}<label class="field"><span class="label">סיבת ביטול</span><input name="reason" required maxlength="120"></label><button class="danger">ביטול החיוב</button></form>`) : ''}</td></tr>`), 'אין חיובים')}
          <details><summary>הוספת חיוב ליתרת פתיחה / חיוב אחר</summary><form method="post" action="/admin/apartments/${id}/charges" class="stack">${csrf(req)}<div class="fields">
            ${field('סוג', html`<select name="kind">${options([['opening', 'יתרת פתיחה (חוב היסטורי)'], ['other', 'חיוב אחר']])}</select>`)}${field('תיאור', html`<input name="description" required maxlength="120" value="חוב קודם (יתרת פתיחה)">`)}
            ${field('סכום (₪)', html`<input name="amount" required inputmode="decimal">`)}${field('מועד תשלום', html`<input type="date" name="dueDate" required value="${today()}">`)}</div>
            ${field('תיעוד / מקור הנתון', html`<input name="notes" maxlength="300" placeholder="לדוגמה: לפי דף חשבון הוועד הקודם מיום ...">`, 'חובה ליתרת פתיחה – כדי שיהיה ברור מאין הגיע החוב')}<div class="actions"><button class="primary">הוספה</button></div></form></details></div>

        <div class="card" id="payments"><h2>תשלומים</h2>${table([['#', 'opt'], 'תאריך', ['סכום', 'num'], 'מקור / אמצעי', 'שיוך', 'קבלה', ''], pays.map((p) => {
          const pa = allocs.filter((x) => x.payment_id === p.id);
          return html`<tr><td>${p.id}</td><td>${fmtDate(p.payment_date)}<br><small class="muted">נרשם ${fmtDate(p.posted_on)}</small></td><td class="num">${money(p.amount)}</td>
          <td>${SOURCE_LABEL[p.source as keyof typeof SOURCE_LABEL]} · ${METHOD_LABEL[p.method as keyof typeof METHOD_LABEL]}${p.payer_name ? html`<br><small>${p.payer_name}</small>` : ''}${p.import_batch ? html`<br><a href="/admin/imports/${p.import_batch}">מאושר מדוח #${p.import_batch}</a>` : ''}${p.replaces_payment_id ? html`<br><small>מחליף תשלום #${p.replaces_payment_id}</small>` : ''}
            ${p.status === 'canceled' ? html`<br>${tag('לא שולם', 'red')} <small>${p.cancel_reason} · ${fmtDate(p.canceled_on)}</small>` : ''}</td>
          <td><ul class="evidence">${pa.map((x) => html`<li>${chargeDescription(x)}: ${money(x.amount)}${x.reversed_at ? html` ${tag('בוטל', 'gray')} <small>${x.reverse_reason}</small>` : ''}${x.note ? html` <small>(${x.note})</small>` : ''}</li>`)}
            ${p.status === 'active' && p.free > 0 ? html`<li>${tag(`זכות ${(p.free / 100).toFixed(2)}₪`, 'violet')}${openList.length ? html` <form method="post" action="/admin/payments/${p.id}/allocate" class="inline">${csrf(req)}<select name="chargeId">${options(openList.map((c) => [String(c.id), `${chargeDescription(c)} (${(c.open / 100).toFixed(2)}₪)`]))}</select> <input name="amount" size="6" inputmode="decimal" value="${toInput(Math.min(p.free, openList[0].open))}"> <button>שיוך</button></form>` : ''}</li>` : ''}</ul></td>
          <td>${p.receipt_id ? html`<a href="/receipts/${p.receipt_id}.pdf" target="_blank" rel="noopener">${p.receipt_number}</a>${p.receipt_canceled ? html` ${tag('מבוטלת', 'red')}` : ''}` : ''}</td>
          <td>${p.status === 'active' ? actionsMenu(html`${pa.filter((x) => !x.reversed_at).map((x) => html`<form method="post" action="/admin/allocations/${x.id}/reverse" data-confirm="לבטל את השיוך? הסכום יחזור להיות זכות של הדירה.">${csrf(req)}<input type="hidden" name="reason" value="תיקון שיוך"><button class="ghost small">ביטול שיוך: ${chargeDescription(x)}</button></form>`)}<form method="post" action="/admin/payments/${p.id}/cancel" data-confirm="לסמן שהתשלום לא התקבל? השיוכים יבוטלו, הקבלה תסומן כמבוטלת, והחיובים יחזרו להיות פתוחים.">${csrf(req)}<p>הכסף לא הגיע? השיוכים יבוטלו והקבלה תסומן כמבוטלת (ולא תימחק).</p><label class="field"><span class="label">סיבה (חובה)</span><input name="reason" required maxlength="160"></label><button class="danger">סימון "לא שולם"</button></form>`)
            : html`<a class="btn small" href="/admin/apartments/${id}/pay?replaces=${p.id}&amount=${toInput(p.amount)}">רישום תשלום חלופי</a>`}</td></tr>`;
        }), 'עדיין לא נרשמו תשלומים')}</div>

        <div class="card" id="plan"><h2>הסדרי חוב</h2>${plans.length ? table([['#', 'opt'], 'הסדר', ['נוצר', 'opt'], ['קרן', 'num'], ['תשלום', 'num'], 'גבייה', 'מצב', ''], plans.map((p) => html`<tr><td>${p.id}</td><td>${p.title}${p.notes ? html`<br><small class="muted">${p.notes}</small>` : ''}${!p.canceled_at ? html`
            <details><summary class="btn small ghost">עריכת פרטי הסדר</summary>
              <form method="post" action="/admin/plans/${p.id}/details" class="stack">${csrf(req)}
                ${field('שם ההסדר', html`<input name="title" required maxlength="80" value="${p.title}">`)}
                ${field('הערות', html`<input name="notes" maxlength="200" value="${p.notes ?? ''}">`)}
                <div class="actions"><button class="primary">שמירה</button></div>
              </form>
            </details>` : ''}</td><td>${fmtDate(p.created_on)}</td><td class="num">${money(p.original_principal)}</td><td class="num">${money(p.installment_amount)} × ${p.installments_count}</td><td>${p.collection_mode === 'automatic' ? 'אוטומטית' : 'ידנית'}</td>
          <td>${p.canceled_at ? tag(`בוטל: ${p.cancel_reason}`, 'gray') : tag('פעיל', 'green')}</td><td>${!p.canceled_at ? actionsMenu(html`<form method="post" action="/admin/plans/${p.id}/cancel" data-confirm="לבטל את ההסדר? החיובים יחזרו להיחשב לפי מועדם המקורי.">${csrf(req)}<label class="field"><span class="label">סיבה</span><input name="reason" required></label><button class="danger">ביטול ההסדר</button></form>`) : ''}</td></tr>`)) : ''}
          ${openList.filter((c) => !c.plan_id).length ? html`<details><summary>${icon('plus')} יצירת הסדר חוב לחיובים קיימים</summary><form method="post" action="/admin/apartments/${id}/plans" class="stack">${csrf(req)}
            <p>ההסדר פורס מחדש חוב שכבר רשום – הקרן אינה נרשמת פעמיים. לחוב היסטורי שאינו רשום יש להוסיף קודם "יתרת פתיחה".</p>
            <fieldset style="border:0;padding:0"><legend>חיובים בהסדר</legend>${openList.filter((c) => !c.plan_id && c.kind !== 'dues' || (c.kind === 'dues' && c.due_date < today() && !c.plan_id)).map((c) => html`<label class="check"><input type="checkbox" name="chargeIds" value="${c.id}" ${c.kind === 'opening' ? raw('checked') : ''}> ${chargeDescription(c)} · ${money(c.open)} · ${fmtDate(c.due_date)}</label>`)}</fieldset>
            <div class="fields">${field('שם ההסדר', html`<input name="title" value="הסדר חוב" maxlength="80">`)}${field('תשלום חודשי (₪)', html`<input name="installment" required inputmode="decimal">`)}
            ${field('מועד תשלום ראשון', html`<input type="date" name="firstDue" required value="${today()}">`)}${field('גבייה', html`<select name="mode">${options([['automatic', 'יחד עם ההסדר האוטומטי'], ['manual', 'ידנית']], t0?.collection_mode)}</select>`)}</div>
            ${field('הערות', html`<input name="notes" maxlength="200">`)}<div class="actions"><button class="primary">יצירת הסדר</button></div></form></details>` : (!plans.length ? empty('אין חיובים פתוחים להסדר') : '')}</div>

        <div class="grid2">
          <div class="card" id="residents"><h2>דיירים</h2>${residents.map((r) => html`<details class="card sub"><summary>${r.full_name} ${r.occupancy_end && r.occupancy_end < today() ? tag('עזב/ה', 'gray') : tag('פעיל/ה', 'green')} ${!r.email ? tag('אין דוא״ל', 'amber') : ''} <span class="btn small ghost">עריכת דייר</span></summary>
            ${residentForm(req, `/admin/residents/${r.id}`, r)}</details>`)}
            ${residents.length ? '' : empty('אין דיירים רשומים')}
            <details><summary>הוספת דייר</summary>${residentForm(req, `/admin/apartments/${id}/residents`, null)}</details></div>
          <div class="card" id="terms"><h2>תנאי חיוב</h2>${table(['מחודש', ['דמי ועד', 'num'], 'יום תשלום', 'גבייה', 'פעולות'], terms.map((t) => html`<tr><td>${monthLabel(t.effective_month)}</td><td class="num">${money(t.monthly_fee)}</td><td>${t.due_day}</td><td>${t.collection_mode === 'automatic' ? 'אוטומטית' : 'ידנית'}</td><td><a class="btn small" href="?editTerms=${t.effective_month.slice(0, 7)}#term-form">עריכת תנאים</a></td></tr>`))}
            <details id="term-form" ${editTerm ? raw('open') : ''}><summary>${editTerm ? `עריכת תנאים · ${monthLabel(editTerm.effective_month)}` : 'שינוי תנאים מחודש מסוים'}</summary><form method="post" action="/admin/apartments/${id}/terms" class="stack">${csrf(req)}<div class="fields">
              ${editTerm ? html`<input type="hidden" name="month" value="${editTerm.effective_month.slice(0, 7)}">` : field('החל מחודש', monthSelect('month', addMonths(monthStart(today()), 1), { required: true }))}${field('דמי ועד (₪)', html`<input name="fee" required inputmode="decimal" value="${termFields ? toInput(termFields.monthly_fee) : ''}">`)}
              ${field('יום תשלום', html`<input type="number" name="dueDay" min="1" max="28" required value="${termFields?.due_day ?? 10}">`)}${field('גבייה', html`<select name="mode">${options([['manual', 'ידנית'], ['automatic', 'אוטומטית']], termFields?.collection_mode)}</select>`)}</div>
              <p class="muted">השינוי חל על חיובים שייווצרו מהחודש שנבחר. חיובים קיימים אינם משתנים.</p><button class="primary">שמירת תנאים</button></form></details>
</div></div>
        <details class="card" id="settings" ${['details', 'aliases'].includes(String(req.query.edit)) ? raw('open') : ''}><summary>${icon('settings')} שמות משלם, פרטי הדירה וארכיון</summary>
            <h3 id="payer-aliases">שמות משלם מאושרים</h3><p class="muted">שם שמופיע בדוחות הגבייה (קרוב משפחה, שם משפחה אחר) ושייך לדירה זו.</p>
            <ul>${aliases.map((al) => html`<li>${al.alias}${al.note ? html` <small class="muted">(${al.note})</small>` : ''} <form method="post" action="/admin/aliases/${al.id}/remove" class="inline">${csrf(req)}<button class="link">הסרה</button></form>
              <details><summary class="btn small ghost">עריכת שם משלם</summary>
                <form method="post" action="/admin/aliases/${al.id}/edit" class="stack">${csrf(req)}
                  ${field('שם משלם', html`<input name="alias" required maxlength="80" value="${al.alias}">`)}
                  ${field('הערה', html`<input name="note" maxlength="80" value="${al.note ?? ''}">`)}
                  <div class="actions"><button class="primary">שמירה</button></div>
                </form>
              </details></li>`)}</ul>
            <form method="post" action="/admin/apartments/${id}/aliases" class="actions">${csrf(req)}<input name="alias" required placeholder="שם כפי שמופיע בדוח" maxlength="80"><input name="note" placeholder="הערה" maxlength="80"><button>הוספה</button></form>
            <h3 id="apartment-details" style="margin-top:1rem">פרטי הדירה</h3><form method="post" action="/admin/apartments/${id}" class="stack">${csrf(req)}<div class="fields">${field('מספר', html`<input name="number" required value="${a.number}">`)}${field('קומה', html`<input name="floor" value="${a.floor || ''}">`)}${field('משפחה', html`<input name="familyName" required value="${a.family_name}">`)}</div>${field('הערות', html`<input name="notes" value="${a.notes || ''}">`)}<button>שמירה</button></form>
            ${!a.archived_at ? html`<form method="post" action="/admin/apartments/${id}/archive" class="actions" style="margin-top:.8rem" data-confirm="להעביר את הדירה לארכיון? החיוב החודשי והכניסה לדיירים ייפסקו. ההיסטוריה נשמרת.">${csrf(req)}<input name="reason" required placeholder="סיבה" maxlength="120"><button class="danger">העברה לארכיון</button></form>` : ''}</details>
        <details class="card" id="log"><summary>יומן פעולות לדירה</summary>${table(['מתי', 'פעולה', 'מי', 'פרטים'], log.map((l) => html`<tr><td>${fmtDateTime(l.at)}</td><td>${l.action}</td><td>${l.actor_type}${l.actor_id ? ` #${l.actor_id}` : ''}</td><td><small>${JSON.stringify(l.details).slice(0, 200)}</small></td></tr>`))}</details>`));
    } catch (e) { next(e); }
  });

  app.post('/admin/apartments/:id', action(async (req) => {
    await updateApartment(actorOf(req), intParam(req.params.id), { number: String(req.body.number || ''), floor: req.body.floor, familyName: String(req.body.familyName || ''), notes: req.body.notes });
  }));
  app.post('/admin/apartments/:id/archive', action(async (req) => { await archiveApartment(actorOf(req), intParam(req.params.id), String(req.body.reason || '')); return '/admin/apartments'; }));
  app.post('/admin/apartments/:id/terms', action(async (req) => {
    const fee = parseShekels(req.body.fee); if (fee === null || fee < 0) throw new UserError('סכום לא תקין');
    const dueDay = Number(req.body.dueDay); if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 28) throw new UserError('יום תשלום בין 1 ל-28');
    const apartmentId = intParam(req.params.id);
    const effectiveMonth = reqDate(`${req.body.month}-01`, 'חודש');
    await tx((c) => setTerms(c, actorOf(req), apartmentId, { effective_month: effectiveMonth, monthly_fee: fee, due_day: dueDay, collection_mode: req.body.mode === 'automatic' ? 'automatic' : 'manual' }));
    return `/admin/apartments/${apartmentId}#terms`;
  }));
  const resInput = (b: any) => ({ fullName: String(b.fullName || ''), email: b.email, phone: b.phone, receiveReminders: b.receiveReminders === 'on', occupancyStart: String(b.occupancyStart || ''),
    occupancyEnd: b.occupancyEnd || null, historyFrom: b.historyMode === 'all' ? null : b.historyMode === 'from_start' ? String(b.occupancyStart || '') : (b.historyFrom || null) });
  app.post('/admin/apartments/:id/residents', action(async (req) => { await addResident(actorOf(req), intParam(req.params.id), resInput(req.body)); }));
  app.post('/admin/residents/:rid', action(async (req) => { await updateResident(actorOf(req), intParam(req.params.rid), resInput(req.body)); }));
  app.post('/admin/apartments/:id/charges', action(async (req) => {
    const kind = req.body.kind === 'other' ? 'other' : 'opening';
    if (kind === 'opening' && !String(req.body.notes || '').trim()) throw new UserError('ליתרת פתיחה יש לתעד את מקור הנתון');
    await tx((c) => createCharge(c, actorOf(req), { apartmentId: intParam(req.params.id), kind, description: String(req.body.description || '').trim() || 'חיוב', amount: shekels(req.body.amount), dueDate: reqDate(req.body.dueDate), notes: req.body.notes || null }));
  }));
  app.post('/admin/charges/:cid/void', action(async (req) => { await tx((c) => voidCharge(c, actorOf(req), intParam(req.params.cid), String(req.body.reason || ''))); }));
  app.post('/admin/apartments/:id/apply-credit', action(async (req, res) => {
    const n = await tx((c) => applyCredit(c, actorOf(req), intParam(req.params.id)));
    setFlash(res, n ? { ok: `קוזזו ${(n / 100).toFixed(2)}₪ מהזכות` } : { err: 'אין חיובים פתוחים שמועדם הגיע לקיזוז' });
  }));
  app.post('/admin/payments/:pid/cancel', action(async (req, res) => {
    await tx((c) => cancelPayment(c, actorOf(req), intParam(req.params.pid), String(req.body.reason || '')));
    setFlash(res, { ok: 'התשלום סומן "לא שולם". הקבלה המקורית נשמרה ומסומנת כמבוטלת.' });
  }));
  app.post('/admin/payments/:pid/allocate', action(async (req) => {
    await tx(async (c) => {
      const p = await one(c, 'SELECT apartment_id FROM payments WHERE id=$1', [intParam(req.params.pid)]);
      if (!p) throw new UserError('התשלום לא נמצא');
      await c.query('SELECT id FROM apartments WHERE id=$1 FOR UPDATE', [p.apartment_id]);
      await allocate(c, actorOf(req), intParam(req.params.pid), intParam(req.body.chargeId), shekels(req.body.amount), 'שיוך ידני של זכות');
    });
  }));
  app.post('/admin/allocations/:aid/reverse', action(async (req) => { await tx((c) => reverseAllocation(c, actorOf(req), intParam(req.params.aid), String(req.body.reason || ''))); }));
  app.post('/admin/apartments/:id/plans', action(async (req) => {
    const ids = ([] as string[]).concat(req.body.chargeIds || []).map(Number);
    await tx((c) => createDebtPlan(c, actorOf(req), { apartmentId: intParam(req.params.id), chargeIds: ids, installmentAmount: shekels(req.body.installment, 'תשלום חודשי'), firstDue: reqDate(req.body.firstDue),
      collectionMode: req.body.mode === 'manual' ? 'manual' : 'automatic', title: req.body.title, notes: req.body.notes }));
  }));
  app.post('/admin/plans/:pid/details', action(async (req) => {
    const apartmentId = await tx((c) => updateDebtPlanDetails(c, actorOf(req), intParam(req.params.pid), String(req.body.title || ''), String(req.body.notes || '')));
    return `/admin/apartments/${apartmentId}#plan`;
  }));
  app.post('/admin/plans/:pid/cancel', action(async (req) => { await tx((c) => cancelDebtPlan(c, actorOf(req), intParam(req.params.pid), String(req.body.reason || ''))); }));
  app.post('/admin/apartments/:id/aliases', action(async (req) => { await addAlias(actorOf(req), intParam(req.params.id), String(req.body.alias || ''), req.body.note); }));
  app.post('/admin/aliases/:aid/edit', action(async (req) => {
    const apartmentId = await updateAlias(actorOf(req), intParam(req.params.aid), String(req.body.alias || ''), String(req.body.note || ''));
    return `/admin/apartments/${apartmentId}?edit=aliases#payer-aliases`;
  }));
  app.post('/admin/aliases/:aid/remove', action(async (req) => { await removeAlias(actorOf(req), intParam(req.params.aid)); }));

  // ------------------------------------------------------------ manual payment
  // Quick "record payment" entry point: pick an apartment (overdue first).
  const aptPicker = (title: string, sub: string, suffix: string) => async (req: Request, res: any, next: any) => {
    try {
      const apts = await q(pool, 'SELECT id, number, family_name FROM apartments WHERE archived_at IS NULL ORDER BY length(number), number');
      const rows = [];
      for (const a of apts) rows.push({ ...a, st: await apartmentStatus(pool, a.id) });
      rows.sort((x, y) => y.st.overdue - x.st.overdue);
      res.send(page(req, title, html`<div class="heading"><div><h1>${title}</h1><p>${sub}</p></div></div>
        <label class="search wide">${icon('search')}<input type="search" data-filter-cards="#apt-picker" placeholder="חיפוש לפי מספר דירה או משפחה" aria-label="חיפוש דירה" autofocus></label>
        <div class="apt-grid" id="apt-picker">${rows.map((a) => html`<a class="apt-card" href="/admin/apartments/${a.id}/${suffix}" data-search="${a.number} ${a.family_name}">
          <span class="apt-num">${a.number}</span><span class="apt-info"><b>משפחת ${a.family_name}</b>${a.st.overdue > 0 ? html`<span class="tag red">בפיגור ${money(a.st.overdue)}</span>` : a.st.plan && !a.st.plan.completed ? html`<span class="tag violet">בהסדר · יתרה ${money(a.st.plan.remainingPrincipal)}</span>` : html`<span class="tag green">מעודכן</span>`}</span>${icon('arrow', 'ico go')}</a>`)}</div>`));
    } catch (e) { next(e); }
  };
  // Quick entry points: pick an apartment (overdue first).
  app.get('/admin/pay', aptPicker('רישום תשלום', 'על איזו דירה התקבל הכסף? דירות עם חוב מוצגות ראשונות.', 'pay'));
  app.get('/admin/debt', aptPicker('רישום חוב', 'לאיזו דירה לרשום חוב? אחר כך תבחרו אם ישולם בבת אחת או בתשלומים.', 'debt'));

  // ------------------------------------------------------------ רישום חוב (debt + optional payment period)
  app.get('/admin/apartments/:id/debt', async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      const a = await one(pool, 'SELECT * FROM apartments WHERE id=$1 AND archived_at IS NULL', [id]);
      if (!a) return res.status(404).send(page(req, 'לא נמצא', notFound('הדירה לא נמצאה', 'ייתכן שהדירה הועברה לארכיון.', '/admin/debt')));
      const t0 = await one(pool, `SELECT due_day, collection_mode FROM apartment_terms WHERE apartment_id=$1 ORDER BY effective_month DESC LIMIT 1`, [id]);
      const open = (await openCharges(pool, id)).filter((c) => !c.plan_id && c.due_date <= today());
      const st = await apartmentStatus(pool, id);
      const nextMonth = addMonths(monthStart(today()), 1);
      const dueDay = t0?.due_day ?? 10;
      res.send(page(req, 'רישום חוב', html`${backLink(`/admin/apartments/${id}`, `דירה ${a.number} · משפחת ${a.family_name}`)}
        <div class="heading"><div><h1>רישום חוב</h1><p>כאן רושמים שהדירה חייבת כסף, ובאיזו תקופה החוב ישולם.</p></div></div>
        ${st.plan && !st.plan.completed ? html`<div class="info-banner">${icon('alert')}<span>לדירה כבר יש הסדר פעיל (יתרה ${money(st.plan.remainingPrincipal)}). אפשר להוסיף הסדר נוסף, או לבטל את הקיים בדף הדירה.</span></div>` : ''}
        <form method="post" action="/admin/apartments/${id}/debt" class="stack" id="debt-form" data-debt-form>${csrf(req)}
          <div class="card step"><h2><span class="stepnum">1</span>מה החוב?</h2>
            <div class="seg" role="radiogroup" aria-label="סוג החוב">
              <label><input type="radio" name="kind" value="opening" checked>${icon('history')}<span>חוב קודם<small>מלפני השימוש במערכת</small></span></label>
              <label><input type="radio" name="kind" value="other">${icon('tag')}<span>חוב אחר<small>נזק, השתתפות, הלוואה וכו׳</small></span></label></div>
            <div class="fields">${field('תיאור (יופיע לדייר ובקבלה)', html`<input name="description" required maxlength="120" value="חוב קודם">`)}
              ${field('סכום החוב', html`<div class="suffix-input"><input name="amount" id="debt-amount" inputmode="decimal" placeholder="0.00" autocomplete="off"><span>₪</span></div>`, open.length ? 'אפשר להשאיר ריק אם רק מסדירים חיובים קיימים (למטה)' : undefined)}
              ${field('מתי היה צריך לשלם', html`<input type="date" name="dueDate" required value="${today()}">`, 'בתשלומים – המועדים נקבעים בשלב 2')}</div>
            ${field('מקור / תיעוד', html`<input name="notes" maxlength="300" placeholder="למשל: לפי דף חשבון של הוועד הקודם מיום …">`, 'חובה לחוב קודם – כדי שיהיה ברור מאיפה הגיע הסכום')}
            ${open.length ? html`<details class="card sub"><summary>${icon('plus')} לכלול גם חיובים פתוחים קיימים של הדירה (${open.length} · ${money(open.reduce((x, c) => x + c.open, 0))})</summary>
              <p class="muted">רק בתשלומים. החיובים לא נרשמים פעמיים – הם פשוט נפרסים לפי ההסדר.</p><div class="option-cards">${open.map((c) => html`<label class="check option"><input type="checkbox" name="include" value="${c.id}" data-open="${(c.open / 100).toFixed(2)}"> ${chargeDescription(c)} · ${money(c.open)} · ${fmtDate(c.due_date)}</label>`)}</div></details>` : ''}</div>
          <div class="card step"><h2><span class="stepnum">2</span>איך החוב ישולם?</h2>
            <div class="seg" role="radiogroup" aria-label="אופן התשלום">
              <label><input type="radio" name="pay" value="once" data-pay>${icon('coins')}<span>בבת אחת<small>במועד שנקבע בשלב 1</small></span></label>
              <label><input type="radio" name="pay" value="plan" data-pay checked>${icon('calendar')}<span>בתשלומים<small>בחירת מספר תשלומים ותקופה</small></span></label></div>
            <div data-plan-fields>
              <div class="seg" role="radiogroup" aria-label="חישוב התשלומים" style="margin-top:.8rem">
                <label><input type="radio" name="by" value="count" checked>לפי מספר תשלומים</label><label><input type="radio" name="by" value="installment">לפי סכום חודשי</label></div>
              <div class="fields" style="margin-top:.8rem">
                <label class="field" data-by="count"><span class="label">מספר תשלומים</span><select name="count">${options(Array.from({ length: 36 }, (_, i) => [String(i + 1), `${i + 1} תשלומים`] as [string, string]), '10')}</select></label>
                <label class="field" data-by="installment" hidden><span class="label">תשלום חודשי</span><div class="suffix-input"><input name="installment" inputmode="decimal" placeholder="0.00"><span>₪</span></div></label>
                ${field('תשלום ראשון בחודש', monthSelect('firstMonth', nextMonth, { from: addMonths(monthStart(today()), -6), months: 36, label: 'חודש התשלום הראשון' }))}
                ${field('ביום', html`<select name="firstDay">${options(Array.from({ length: 28 }, (_, i) => [String(i + 1), `${i + 1} לחודש`] as [string, string]), String(dueDay))}</select>`)}
                ${field('גבייה', html`<select name="mode">${options([['manual', 'ידנית – ישראל רושם כל תשלום'], ['automatic', 'יחד עם הגבייה האוטומטית']], t0?.collection_mode ?? 'manual')}</select>`)}</div>
              <div class="plan-preview" id="plan-preview" aria-live="polite"></div></div></div>
          <div class="sticky-actions"><button class="primary big">${icon('check')}<span>רישום החוב</span></button><a class="btn" href="/admin/apartments/${id}">ביטול</a></div></form>`));
    } catch (e) { next(e); }
  });
  app.post('/admin/apartments/:id/debt', action(async (req, res) => {
    const id = intParam(req.params.id);
    const b = req.body;
    const amount = String(b.amount || '').trim() ? shekels(b.amount, 'סכום החוב') : null;
    const include = ([] as string[]).concat(b.include || []).map(Number).filter((x) => x > 0);
    const plan = b.pay === 'plan' ? {
      by: (b.by === 'installment' ? 'installment' : 'count') as 'count' | 'installment',
      count: Number(b.count), installment: b.by === 'installment' ? shekels(b.installment, 'תשלום חודשי') : undefined,
      firstDue: dueDateFor(`${String(b.firstMonth || '').slice(0, 7)}-01`, Math.min(28, Math.max(1, Number(b.firstDay) || 10))),
      collectionMode: (b.mode === 'automatic' ? 'automatic' : 'manual') as 'manual' | 'automatic',
    } : null;
    if (plan && !/^\d{4}-\d{2}$/.test(String(b.firstMonth))) throw new UserError('יש לבחור את חודש התשלום הראשון');
    const r = await tx((c) => recordDebt(c, actorOf(req), { apartmentId: id, description: String(b.description || ''), amount, dueDate: reqDate(b.dueDate, 'מועד החוב'),
      kind: b.kind === 'other' ? 'other' : 'opening', notes: b.notes || null, includeChargeIds: include, plan }));
    setFlash(res, { ok: r.planId ? 'החוב נרשם עם הסדר תשלומים. לוח התשלומים מופיע בדף הדירה ואצל הדייר.' : 'החוב נרשם.' });
    return `/admin/apartments/${id}${r.planId ? '#plan' : '#charges'}`;
  }, (req) => `/admin/apartments/${req.params.id}/debt`));

  // Same allocation rules as the server uses when nothing is typed: used for live auto-split.
  app.get('/admin/apartments/:id/suggest', async (req, res, next) => {
    try {
      const amount = parseShekels(req.query.amount) ?? 0;
      if (amount <= 0) return res.json({ allocations: [], credit: 0 });
      res.json(await suggestAllocation(pool, intParam(req.params.id), amount));
    } catch (e) { next(e); }
  });

  app.get('/admin/apartments/:id/pay', async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      const a = await one(pool, 'SELECT * FROM apartments WHERE id=$1 AND archived_at IS NULL', [id]);
      if (!a) return res.status(404).send(page(req, 'לא נמצא', notFound('הדירה לא נמצאה', 'ייתכן שהדירה הועברה לארכיון או שהקישור שגוי.', '/admin/apartments')));
      const amount = parseShekels(req.query.amount) ?? 0;
      const charges = await openCharges(pool, id);
      const st = await apartmentStatus(pool, id);
      const sug = amount > 0 ? await suggestAllocation(pool, id, amount) : { allocations: [], credit: 0 };
      const replaces = intParam(req.query.replaces);
      const t0 = await one(pool, `SELECT monthly_fee FROM apartment_terms WHERE apartment_id=$1 ORDER BY effective_month DESC LIMIT 1`, [id]);
      const openTotal = charges.reduce((x, c) => x + c.open, 0);
      const chips: [string, number][] = [];
      if (st.overdue + st.dueToday > 0) chips.push(['כל החוב שמועדו הגיע', st.overdue + st.dueToday]);
      if (t0?.monthly_fee) chips.push(['חודש אחד', t0.monthly_fee]);
      if (openTotal > 0 && openTotal !== st.overdue + st.dueToday) chips.push(['כל היתרה הפתוחה', openTotal]);
      res.send(page(req, 'רישום תשלום', html`<a class="back" href="/admin/apartments/${id}">${icon('arrow')}<span>דירה ${a.number} · משפחת ${a.family_name}</span></a>
        <div class="heading"><div><h1>רישום תשלום שהתקבל</h1><p>הכסף כבר התקבל – כאן רק רושמים ומפיקים קבלה.</p></div></div>
        ${replaces > 0 ? html`<div class="flash ok">${icon('history')}<span>זהו תשלום חלופי לתשלום #${replaces} שסומן "לא שולם".</span></div>` : ''}
        <form method="post" action="/admin/apartments/${id}/payments" class="stack" id="split" data-suggest-url="/admin/apartments/${id}/suggest">${csrf(req)}${replaces > 0 ? html`<input type="hidden" name="replaces" value="${replaces}">` : ''}
          <div class="card step"><h2><span class="stepnum">1</span>כמה התקבל?</h2>
            <div class="amount-row"><span class="currency">₪</span><input id="amount" name="amount" inputmode="decimal" required autocomplete="off" placeholder="0.00" value="${amount ? toInput(amount) : ''}" aria-label="סכום שהתקבל בשקלים" class="amount-input"></div>
            ${chips.length ? html`<div class="chips">${chips.map(([l, v]) => html`<button type="button" class="chip" data-set-amount="${toInput(v)}">${l} · ${money(v)}</button>`)}</div>` : ''}
            <div class="fields">${field('תאריך תשלום', html`<input type="date" name="paymentDate" required value="${today()}">`)}${field('אמצעי תשלום', html`<select name="method">${options(METHODS, 'bank_transfer')}</select>`)}</div>
            <details><summary>פרטים נוספים (לא חובה)</summary><div class="fields">${field('אסמכתה (מס׳ המחאה/העברה)', html`<input name="reference" maxlength="80">`)}${field('שם המשלם', html`<input name="payerName" maxlength="80">`)}${field('הערה', html`<input name="note" maxlength="200">`)}</div></details></div>
          <div class="card step"><h2><span class="stepnum">2</span>על מה התשלום?</h2>
            <p class="muted">המערכת מחלקת לבד: החוב הישן קודם, ובהסדר רק תשלומים שמועדם הגיע. חיוב מיוחד – רק אם תבחרו. מה שנשאר נשמר כזכות לדירה.</p>
            ${table(['חיוב', 'מועד', ['פתוח', 'num'], 'סכום לשיוך (₪)'], charges.map((c) => {
              const sg = sug.allocations.find((x) => x.chargeId === c.id);
              return html`<tr><td>${chargeDescription(c)} ${c.plan_id ? tag('בהסדר', 'violet') : ''} ${c.kind === 'special' ? tag('חיוב מיוחד', 'amber') : ''}</td><td>${fmtDate(c.due_date)}</td><td class="num">${money(c.open)}</td>
                <td><div class="alloc-cell"><input data-alloc name="alloc_${c.id}" inputmode="decimal" value="${sg ? toInput(sg.amount) : ''}" aria-label="סכום לשיוך ל${chargeDescription(c)}" placeholder="0"><button type="button" class="btn ghost small" data-fill="${toInput(c.open)}" aria-label="לשייך את כל ${chargeDescription(c)}">מלא</button></div></td></tr>`;
            }), 'אין חיובים פתוחים – כל הסכום יישמר כזכות (מקדמה)')}
            <div class="split-bar"><p id="split-sum" aria-live="polite"></p><button type="button" class="btn ghost small" data-auto-split>${icon('history')}<span>חלוקה אוטומטית מחדש</span></button></div></div>
          <div class="sticky-actions"><button class="primary big">${icon('check')}<span>רישום והפקת קבלה</span></button><a class="btn" href="/admin/apartments/${id}">ביטול</a></div></form>`));
    } catch (e) { next(e); }
  });
  app.post('/admin/apartments/:id/payments', action(async (req, res) => {
    const id = intParam(req.params.id);
    const amount = shekels(req.body.amount);
    const allocations: { chargeId: number; amount: number }[] = [];
    for (const [k, v] of Object.entries(req.body)) {
      if (!k.startsWith('alloc_') || !String(v).trim()) continue;
      const a = parseShekels(v); if (a === null || a < 0) throw new UserError('סכום שיוך לא תקין');
      if (a > 0) allocations.push({ chargeId: Number(k.slice(6)), amount: a });
    }
    const replaces = intParam(req.body.replaces);
    const r = await tx((c) => recordPayment(c, actorOf(req), { apartmentId: id, amount, paymentDate: reqDate(req.body.paymentDate), method: (METHOD_LABEL as any)[req.body.method] ? req.body.method as Method : 'other',
      source: 'manual', reference: req.body.reference || null, payerName: req.body.payerName || null, note: req.body.note || null, allocations, replacesPaymentId: replaces > 0 ? replaces : null }));
    setFlash(res, { ok: `התשלום נרשם והופקה קבלה.` });
    return `/admin/apartments/${id}#r${r?.receiptId}`;
  }, (req) => `/admin/apartments/${req.params.id}/pay?amount=${req.body.amount}`));

  // ------------------------------------------------------------ special assessments
  app.get('/admin/assessments', async (req, res, next) => {
    try {
      const list = await q(pool, `SELECT s.*, count(c.id)::int AS apts, COALESCE(sum(c.amount),0)::bigint AS billed,
          COALESCE(sum(c.amount - COALESCE((SELECT sum(x.amount) FROM allocations x WHERE x.charge_id=c.id AND x.reversed_at IS NULL),0)),0)::bigint AS open
          FROM special_assessments s LEFT JOIN charges c ON c.assessment_id=s.id AND c.voided_at IS NULL GROUP BY s.id ORDER BY s.id DESC`);
      const apts = await q(pool, 'SELECT id, number, family_name FROM apartments WHERE archived_at IS NULL ORDER BY length(number), number');
      res.send(page(req, 'חיובים מיוחדים', html`<div class="heading"><div><h1>חיובים מיוחדים</h1><p>תיקון מעלית, איטום גג, שיפוץ – חיוב שגובים מהדיירים. (תשלום לספק נרשם ב"הוצאות".) חיוב מיוחד נשאר פתוח עד שישולם.</p></div><div class="actions"><a class="btn primary" href="#new">${icon('plus')}<span>חיוב מיוחד חדש</span></a></div></div>
        ${list.length ? html`<div class="list">${list.map((x) => { const paid = Number(x.billed) - Number(x.open); const pct = Number(x.billed) ? Math.round((paid / Number(x.billed)) * 100) : 0; return html`<div class="list-item wrap"><span class="li-ico ${Number(x.open) === 0 ? 'green' : 'amber'}">${icon('tag')}</span>
          <span class="li-main"><b>${x.title} · ${money(x.amount)} לדירה</b><small>${x.purpose} · לתשלום עד ${fmtDate(x.due_date)} · ${x.apts} דירות</small></span>
          <span class="li-side"><span class="batch-progress"><small>נגבו ${money(paid)} מתוך ${money(x.billed)}</small><span class="bar"><i style="width:${pct}%"></i></span></span>${Number(x.open) === 0 ? tag('נגבה במלואו', 'green') : tag(`פתוח ${(Number(x.open) / 100).toLocaleString('en-US')}₪`, 'amber')}</span></div>`; })}</div>` : empty('עדיין לא נוצרו חיובים מיוחדים', 'tag')}
        <div class="card" id="new"><h2>${icon('plus')} חיוב מיוחד חדש</h2><form method="post" action="/admin/assessments" class="stack" data-confirm="ליצור את החיוב לכל הדירות שנבחרו?">${csrf(req)}<div class="fields">
          ${field('נושא', html`<input name="title" required maxlength="80" placeholder="למשל: תיקון מעלית">`, 'יופיע בקבלות ובחשבון הדייר')}${field('מטרה ופירוט', html`<input name="purpose" required maxlength="200" placeholder="למשל: החלפת מנוע דלת המעלית">`)}
          ${field('סכום לכל דירה', html`<div class="suffix-input"><input name="amount" required inputmode="decimal" placeholder="0.00"><span>₪</span></div>`)}${field('לתשלום עד', html`<input type="date" name="dueDate" required>`)}</div>
          <label class="toggle-row"><span><b>כל הדירות הפעילות (${apts.length})</b><small>כבו כדי לבחור דירות מסוימות</small></span><span class="switch"><input type="checkbox" name="all" value="1" checked data-all-toggle="#apt-toggles" aria-label="כל הדירות"><span></span></span></label>
          <div class="apt-toggles" id="apt-toggles">${apts.map((a) => html`<label class="check option"><input type="checkbox" name="apts" value="${a.id}"> ${a.number} · ${a.family_name}</label>`)}</div>
          <div class="actions"><button class="primary">${icon('check')}<span>יצירת החיוב</span></button></div></form></div>`));
    } catch (e) { next(e); }
  });
  app.post('/admin/assessments', action(async (req, res) => {
    const all = req.body.all === '1';
    const ids = all ? (await q(pool, 'SELECT id FROM apartments WHERE archived_at IS NULL')).map((a) => a.id) : ([] as string[]).concat(req.body.apts || []).map(Number);
    await createAssessment(actorOf(req), { title: String(req.body.title || ''), purpose: String(req.body.purpose || ''), amount: shekels(req.body.amount), dueDate: reqDate(req.body.dueDate), apartmentIds: ids });
    setFlash(res, { ok: 'החיוב המיוחד נוצר' });
  }));

  monthlyRoutes(app);
  adminRoutes2(app);
  debtRoutes(app);
}

function residentForm(req: Request, act: string, r: any): Raw {
  const mode = !r ? 'from_start' : !r.history_from ? 'all' : r.history_from === r.occupancy_start ? 'from_start' : 'custom';
  return html`<form method="post" action="${act}" class="stack">${csrf(req)}<div class="fields">
    ${field('שם מלא', html`<input name="fullName" required maxlength="80" value="${r?.full_name ?? ''}">`, 'כפי שהדייר יקליד בכניסה')}
    ${field('דוא״ל', html`<input type="email" name="email" maxlength="120" value="${r?.email ?? ''}">`, 'לקישורי כניסה ותזכורות')}
    ${field('טלפון נייד', html`<input name="phone" maxlength="20" value="${r?.phone ?? ''}" dir="ltr">`, 'לוואטסאפ')}
    ${field('תאריך כניסה לדירה', html`<input type="date" name="occupancyStart" required value="${r?.occupancy_start ?? today()}">`)}
    ${field('תאריך עזיבה', html`<input type="date" name="occupancyEnd" value="${r?.occupancy_end ?? ''}">`, 'הגישה נחסמת אחרי תאריך זה')}</div>
    <fieldset><legend>אילו נתוני עבר הדייר רואה?</legend>
      <label class="check"><input type="radio" name="historyMode" value="from_start" ${mode === 'from_start' ? raw('checked') : ''}> רק מתאריך הכניסה שלו</label>
      <label class="check"><input type="radio" name="historyMode" value="all" ${mode === 'all' ? raw('checked') : ''}> את כל היסטוריית הדירה</label>
      <label class="check"><input type="radio" name="historyMode" value="custom" ${mode === 'custom' ? raw('checked') : ''}> מתאריך: <input type="date" name="historyFrom" value="${r?.history_from ?? ''}" style="width:auto"></label>
      <small class="muted">חיובים פתוחים של הדירה מוצגים תמיד, כי הם חוב נוכחי של הדירה.</small></fieldset>
    <label class="check"><input type="checkbox" name="receiveReminders" ${!r || r.receive_reminders ? raw('checked') : ''}> לשלוח תזכורות תשלום בדוא״ל</label>
    <div class="actions"><button class="primary">${r ? 'שמירה' : 'הוספת דייר'}</button></div></form>`;
}
