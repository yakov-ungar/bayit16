import type { Express } from 'express';
import { pool, q } from '../lib/db.js';
import { fmtDate, today, addMonths } from '../lib/clock.js';
import { planStatus, PlanStatus } from '../services/ledger.js';
import { page, html, money, tag, kpi, icon, empty, table, chargeDescription, Raw } from './html.js';

/** One apartment that owes money – either open charges whose due date passed, or an active payment plan. */
interface Debtor {
  apt: { id: number; number: string; family_name: string };
  loose: any[];            // open charges outside a plan whose due date arrived
  future: any[];           // open charges outside a plan, not due yet (shown for context, not counted as debt)
  plans: (PlanStatus & { created_on: string; notes: string | null; first_due: string })[];
  looseOverdue: number; looseToday: number;
  overdue: number;         // everything late right now (loose + plan installments)
  total: number;           // all money still owed: loose due + plan remaining
  state: 'late' | 'plan_ok' | 'plan_late' | 'plan_extra' | 'no_plan';
  oldest: string | null;
}

const KIND_GROUP: Record<string, string> = { dues: 'דמי ועד', special: 'חיובים מיוחדים', opening: 'חוב קודם (יתרת פתיחה)', other: 'חיובים אחרים' };
const STATE_TAG: Record<Debtor['state'], Raw> = {
  late: tag('בפיגור – אין הסדר', 'red'), no_plan: tag('לתשלום היום', 'amber'), plan_ok: tag('עומד בהסדר', 'green'), plan_late: tag('מפגר בתשלומי ההסדר', 'red'),
  plan_extra: tag('עומד בהסדר · יש חוב נוסף בפיגור', 'amber'),
};
const INST_LABEL: Record<string, string> = { paid: 'שולם ✓', overdue: 'לא שולם', due_today: 'היום', future: 'עתידי', partial: 'חלקי' };
const INST_TAG: Record<string, Raw> = { paid: tag('שולם', 'green'), overdue: tag('לא שולם', 'red'), due_today: tag('לתשלום היום', 'amber'), future: tag('עתידי', 'gray'), partial: tag('שולם חלקית', 'amber') };

async function loadDebtors(asOf: string) {
  const apts = await q(pool, 'SELECT id, number, family_name FROM apartments WHERE archived_at IS NULL ORDER BY length(number), number');
  const charges = await q(pool, `SELECT c.*, c.amount - COALESCE((SELECT sum(x.amount) FROM allocations x WHERE x.charge_id=c.id AND x.reversed_at IS NULL),0) AS open
      FROM charges c WHERE c.voided_at IS NULL AND c.posted_on <= $1
      AND NOT EXISTS (SELECT 1 FROM debt_plan_charges d JOIN debt_plans p ON p.id=d.plan_id WHERE d.charge_id=c.id AND p.canceled_at IS NULL)
      ORDER BY c.due_date, c.id`, [asOf]);
  const plansRaw = await q(pool, 'SELECT * FROM debt_plans WHERE canceled_at IS NULL ORDER BY id');
  const plans = await Promise.all(plansRaw.map(async (p) => ({ ...(await planStatus(pool, p, asOf)), created_on: p.created_on, notes: p.notes, first_due: p.first_due, apartment_id: p.apartment_id })));
  const debtors: Debtor[] = [];
  for (const apt of apts) {
    const open = charges.filter((c) => c.apartment_id === apt.id && Number(c.open) > 0).map((c) => ({ ...c, open: Number(c.open) }));
    const loose = open.filter((c) => c.due_date <= asOf);
    const future = open.filter((c) => c.due_date > asOf && c.kind !== 'dues');
    const ap = plans.filter((p) => p.apartment_id === apt.id && !p.completed);
    if (!loose.length && !ap.length) continue;
    const looseOverdue = loose.filter((c) => c.due_date < asOf).reduce((s, c) => s + c.open, 0);
    const looseToday = loose.filter((c) => c.due_date === asOf).reduce((s, c) => s + c.open, 0);
    const planOverdue = ap.reduce((s, p) => s + p.overdue, 0);
    const overdue = looseOverdue + planOverdue;
    const total = looseOverdue + looseToday + ap.reduce((s, p) => s + p.remainingPrincipal, 0);
    const state: Debtor['state'] = ap.length ? (planOverdue > 0 ? 'plan_late' : looseOverdue > 0 ? 'plan_extra' : 'plan_ok') : looseOverdue > 0 ? 'late' : 'no_plan';
    debtors.push({ apt, loose, future, plans: ap, looseOverdue, looseToday, overdue, total, state, oldest: loose[0]?.due_date ?? null });
  }
  const order = { plan_late: 0, late: 1, plan_extra: 2, no_plan: 3, plan_ok: 4 };
  debtors.sort((a, b) => order[a.state] - order[b.state] || b.overdue - a.overdue || b.total - a.total);
  const ended = await q(pool, `SELECT p.*, a.number, a.family_name FROM debt_plans p JOIN apartments a ON a.id=p.apartment_id ORDER BY p.id DESC`);
  const done = ended.filter((p) => p.canceled_at || plans.find((x) => x.id === p.id)?.completed);
  return { debtors, plans, done };
}

function nextInstallment(p: PlanStatus) { return p.schedule.find((i) => i.state !== 'paid') ?? null; }

function debtorCard(d: Debtor): Raw {
  const groups = new Map<string, { n: number; sum: number }>();
  for (const c of d.loose) { const g = groups.get(c.kind) ?? { n: 0, sum: 0 }; g.n++; g.sum += c.open; groups.set(c.kind, g); }
  return html`<article class="card debtor ${d.state}" id="apt-${d.apt.id}">
    <header class="debtor-head"><div><h2><a href="/admin/apartments/${d.apt.id}">דירה ${d.apt.number}</a> · משפחת ${d.apt.family_name}</h2>${STATE_TAG[d.state]}</div>
      <div class="debtor-total"><small>סה״כ חוב</small><b>${money(d.total)}</b></div></header>
    <div class="debtor-nums">
      <div class="${d.overdue ? 'bad' : 'good'}"><small>בפיגור עכשיו</small><b>${money(d.overdue)}</b></div>
      ${d.plans.length ? html`<div><small>שולם בהסדר</small><b>${money(d.plans.reduce((s, p) => s + p.paid, 0))}</b></div>
        <div><small>נותר בהסדר</small><b>${money(d.plans.reduce((s, p) => s + p.remainingPrincipal, 0))}</b></div>` : ''}
      ${d.oldest ? html`<div><small>החוב הוותיק ביותר</small><b>${fmtDate(d.oldest)}</b></div>` : ''}
    </div>
    ${d.plans.map((p) => {
      const pct = p.originalPrincipal ? Math.round((p.paid / p.originalPrincipal) * 100) : 0;
      const paidN = p.schedule.filter((i) => i.state === 'paid').length;
      const lateN = p.schedule.filter((i) => i.state === 'overdue').length;
      const nx = nextInstallment(p);
      return html`<section class="plan-box"><div class="plan-top"><b>${icon('calendar')} ${p.title}</b><small class="muted">${p.collectionMode === 'automatic' ? 'נגבה אוטומטית' : 'גבייה ידנית'} · נפתח ${fmtDate(p.created_on)}</small></div>
        <div class="bar" role="img" aria-label="שולמו ${pct}% מהחוב"><i style="width:${pct}%"></i></div>
        <p class="plan-line"><span>שולמו <b>${paidN}</b> מתוך <b>${p.installmentsCount}</b> תשלומים · ${money(p.paid)} מתוך ${money(p.originalPrincipal)} (${pct}%)</span>
          ${lateN ? html`<span class="tag red">${lateN === 1 ? 'תשלום אחד לא שולם' : `${lateN} תשלומים לא שולמו`}</span>` : ''}</p>
        <dl class="dl compact">${nx ? html`<dt>התשלום הבא</dt><dd>${fmtDate(nx.due_date)} · ${money(nx.amount)} ${INST_TAG[nx.state]}</dd>` : ''}
          ${p.finalPayment ? html`<dt>סיום ההסדר</dt><dd>${fmtDate(p.finalPayment.date)}</dd>` : ''}${p.notes ? html`<dt>הערות</dt><dd>${p.notes}</dd>` : ''}</dl>
        <details><summary>לוח התשלומים (${p.schedule.length})</summary><ol class="inst-grid">${p.schedule.map((i) => html`<li class="${i.state}"><span class="seq">${i.seq}</span><span class="d">${fmtDate(i.due_date)}</span><b>${money(i.amount)}</b><small>${INST_LABEL[i.state]}</small></li>`)}</ol></details></section>`;
    })}
    ${d.loose.length ? html`<section class="loose"><h3>${d.plans.length ? 'חוב נוסף מחוץ להסדר' : 'חיובים שלא שולמו'}</h3>
      <ul class="chips">${[...groups].map(([k, g]) => html`<li>${KIND_GROUP[k]}${k === 'dues' ? ` · ${g.n} ${g.n === 1 ? 'חודש' : 'חודשים'}` : g.n > 1 ? ` · ${g.n}` : ''}: <b>${money(g.sum)}</b></li>`)}</ul>
      <details><summary>פירוט החיובים (${d.loose.length})</summary><ul class="charge-list">${d.loose.map((c) => html`<li><span class="cl-main"><b>${chargeDescription(c)}</b><small class="muted">מועד ${fmtDate(c.due_date)}${c.notes ? ` · ${c.notes}` : ''}</small></span><span class="cl-amt"><b>${money(c.open)}</b>${c.open < c.amount ? html`<small class="muted">שולם חלקית מתוך ${money(c.amount)}</small>` : ''}</span></li>`)}</ul></details></section>` : ''}
    ${d.future.length ? html`<p class="muted small-note">${icon('history')} בנוסף, חיובים שמועדם טרם הגיע: ${d.future.map((c) => html`${chargeDescription(c)} ${money(c.open)} (${fmtDate(c.due_date)})`).reduce((a: any, b: any) => html`${a} · ${b}`)}</p>` : ''}
    <div class="actions"><a class="btn primary small" href="/admin/apartments/${d.apt.id}/pay">${icon('coins')}<span>רישום תשלום</span></a>
      ${!d.plans.length && d.loose.length ? html`<a class="btn small" href="/admin/apartments/${d.apt.id}/debt">${icon('calendar')}<span>פריסה לתשלומים</span></a>` : ''}
      <a class="btn ghost small" href="/admin/apartments/${d.apt.id}#plan">${icon('building')}<span>כרטיס הדירה</span></a></div>
  </article>`;
}

export function debtRoutes(app: Express) {
  app.get('/admin/debts', async (req, res, next) => {
    try {
      const asOf = today();
      const { debtors, plans, done } = await loadDebtors(asOf);
      const f = String(req.query.f || 'all');
      const F: [string, string, (d: Debtor) => boolean][] = [
        ['all', 'כל החייבים', () => true], ['late', 'בפיגור', (d) => d.overdue > 0], ['plan', 'בהסדר תשלומים', (d) => d.plans.length > 0],
        ['plan_late', 'מפגרים בהסדר', (d) => d.state === 'plan_late'], ['noplan', 'ללא הסדר', (d) => !d.plans.length]];
      const filter = F.find((x) => x[0] === f) ?? F[0];
      const shown = debtors.filter(filter[2]);
      const sum = (fn: (d: Debtor) => number) => debtors.reduce((s, d) => s + fn(d), 0);
      const active = plans.filter((p) => !p.completed);
      const horizon = addMonths(asOf, 1);
      const upcoming = active.flatMap((p) => p.schedule.filter((i) => i.state !== 'paid' && i.due_date >= asOf && i.due_date <= horizon).map((i) => ({ ...i, plan: p, d: debtors.find((d) => d.plans.includes(p as any)) })))
        .sort((a, b) => a.due_date.localeCompare(b.due_date));
      res.send(page(req, 'ניהול חובות', html`<div class="heading"><div><h1>ניהול חובות</h1><p>כל מי שחייב כסף לוועד: כמה, ממתי, מה כבר שולם, ואיפה עומד כל הסדר תשלומים.</p></div>
          <div class="actions"><a class="btn primary" href="/admin/debt">${icon('plus')}<span>רישום חוב</span></a></div></div>
        <div class="kpis">
          ${kpi('סה״כ חובות פתוחים', money(sum((d) => d.total)), `${debtors.length} דירות חייבות`, { icon: 'wallet', tone: 'featured' })}
          ${kpi('בפיגור עכשיו', money(sum((d) => d.overdue)), `${debtors.filter((d) => d.overdue > 0).length} דירות`, { icon: 'alert', tone: sum((d) => d.overdue) ? 'bad' : 'good' })}
          ${kpi('הסדרי תשלומים פעילים', String(active.length), `${debtors.filter((d) => d.state === 'plan_ok' || d.state === 'plan_extra').length} עומדים · ${debtors.filter((d) => d.state === 'plan_late').length} מפגרים`, { icon: 'calendar', tone: debtors.some((d) => d.state === 'plan_late') ? 'warn' : 'good' })}
          ${kpi('נגבה עד כה בהסדרים', money(active.reduce((s, p) => s + p.paid, 0)), html`נותר לגבות ${money(active.reduce((s, p) => s + p.remainingPrincipal, 0))}`, { icon: 'check', tone: 'good' })}
        </div>
        ${upcoming.length ? html`<div class="card"><h2>${icon('bell')} תשלומי הסדר בחודש הקרוב</h2><ul class="upcoming">${upcoming.map((u) => html`<li><span class="when">${fmtDate(u.due_date)}</span><span>${u.d ? html`<a href="#apt-${u.d.apt.id}">דירה ${u.d.apt.number} · ${u.d.apt.family_name}</a>` : ''} <small class="muted">${u.plan.title} · תשלום ${u.seq}/${u.plan.installmentsCount}</small></span><b>${money(u.amount)}</b></li>`)}</ul></div>` : ''}
        <nav class="filters" aria-label="סינון חייבים">${F.map(([k, l, fn]) => html`<a href="?f=${k}" class="${k === filter[0] ? 'active' : ''}">${l} (${debtors.filter(fn).length})</a>`)}</nav>
        ${shown.length ? html`<div class="debtors">${shown.map(debtorCard)}</div>` : empty(debtors.length ? 'אין חייבים בסינון זה' : 'אין חובות פתוחים – כל הדירות מעודכנות 🎉', 'check')}
        ${done.length ? html`<details class="card"><summary>הסדרים שהסתיימו או בוטלו (${done.length})</summary>${table(['דירה', 'הסדר', ['קרן', 'num'], 'נפתח', 'מצב'], done.map((p) => html`<tr><td><a href="/admin/apartments/${p.apartment_id}">דירה ${p.number}</a> · ${p.family_name}</td><td>${p.title}</td><td class="num">${money(p.original_principal)}</td><td>${fmtDate(p.created_on)}</td>
          <td>${p.canceled_at ? html`${tag('בוטל', 'gray')} <small class="muted">${fmtDate(p.canceled_on)}${p.cancel_reason ? ` · ${p.cancel_reason}` : ''}</small>` : tag('שולם במלואו', 'green')}</td></tr>`))}</details>` : ''}`));
    } catch (e) { next(e); }
  });
}
