import type { Express } from 'express';
import { fmtDate, isIsoDate, monthLabel, monthStart, today } from '../lib/clock.js';
import { EXPENSE_CATEGORIES } from '../services/community.js';
import { cancelCommitment, monthlyRecords, saveCommitment } from '../services/monthly.js';
import { reqDate, shekels } from './admin.js';
import { action } from './app.js';
import { actorOf, intParam } from './guards.js';
import { csrf, field, html, kpi, money, monthSelect, options, page, table, tag } from './html.js';

export function monthlyRoutes(app: Express) {
  app.get('/admin/monthly', async (req, res, next) => {
    try {
      const requested = `${req.query.month ?? ''}-01`;
      const month = isIsoDate(requested) ? requested : monthStart(today());
      const key = month.slice(0, 7);
      const url = `/admin/monthly?month=${key}`;
      const { dues, expenses, commitments, asOf, end } = await monthlyRecords(month);
      const edit = commitments.find((item) => item.id === intParam(req.query.edit));
      const paid = dues.filter((r) => r.amount !== null && r.paid >= r.amount).length;
      const owing = dues.filter((r) => r.amount !== null && r.paid < r.amount).length;
      const total = (rows: { amount: number }[]) => rows.reduce((sum, row) => sum + row.amount, 0);
      res.send(page(req, 'ניהול חודשי', html`
        <div class="heading"><div><h1>ניהול חודשי</h1><p>${monthLabel(month)} · גבייה נכון ל־${fmtDate(asOf)}</p></div>
          <form method="get" class="actions">${monthSelect('month', month, { label: 'חודש', required: true })}<button>הצגה</button></form>
        </div>
        <div class="kpis">
          ${kpi('דירות ששילמו', paid, undefined, { icon: 'check' })}
          ${kpi('דירות עם יתרה לתשלום', owing, undefined, { icon: 'coins' })}
          ${kpi('הוצאות ששולמו', money(total(expenses)), undefined, { icon: 'wallet' })}
          ${kpi('התחייבויות פתוחות', money(total(commitments)), undefined, { icon: 'calendar' })}
        </div>
        <section class="card"><h2>דמי ועד לחודש</h2>
          ${table(['דירה', 'משפחה', 'לתשלום עד', ['חיוב', 'num'], ['שולם', 'num'], ['נותר', 'num'], 'סטטוס'], dues.map((r) => {
            const remaining = r.amount === null ? null : Math.max(0, r.amount - r.paid);
            const status = remaining === null ? tag('אין חיוב רשום', 'gray') : remaining === 0 ? tag('שולם', 'green')
              : r.paid > 0 ? tag('שולם חלקית', 'amber') : tag('טרם שולם', 'red');
            return html`<tr><td><a href="/admin/apartments/${r.id}">${r.number}</a></td><td>${r.family_name}</td><td>${fmtDate(r.due_date) || '—'}</td>
              <td class="num">${remaining === null ? '—' : money(r.amount)}</td><td class="num">${remaining === null ? '—' : money(r.paid)}</td>
              <td class="num">${remaining === null ? '—' : money(remaining)}</td><td>${status}</td></tr>`;
          }), 'אין דירות לחודש שנבחר')}
        </section>
        <section class="card"><div class="heading compact"><h2>הוצאות ששולמו</h2><a class="btn small" href="/admin/expenses?from=${month}&to=${end}#new">רישום הוצאה</a></div>
          ${table(['תאריך תשלום', 'ספק', 'קטגוריה', 'תיאור', ['סכום', 'num'], 'פעולות'], expenses.map((e) => html`<tr>
            <td>${fmtDate(e.expense_date)}</td><td>${e.supplier}</td><td>${e.category}</td><td>${e.description}</td><td class="num">${money(e.amount)}</td>
            <td><a class="btn small" href="/admin/expenses?edit=${e.id}&from=${month}&to=${end}#new">עריכת הוצאה</a></td></tr>`), 'אין הוצאות ששולמו בחודש שנבחר')}
        </section>
        <section class="card" id="commitments"><div class="heading compact"><h2>התחייבויות שטרם שולמו</h2><a class="btn small" href="#commitment-form">הוספת התחייבות</a></div>
          ${table(['מועד צפוי', 'ספק', 'קטגוריה', 'תיאור', ['סכום', 'num'], 'פעולות'], commitments.map((c) => html`<tr>
            <td>${fmtDate(c.due_date)}</td><td>${c.supplier}</td><td>${c.category}</td><td>${c.description}</td><td class="num">${money(c.amount)}</td>
            <td><div class="actions"><a class="btn small" href="/admin/expenses?commitment=${c.id}&from=${month}&to=${end}#new">רישום תשלום לספק</a>
              <a class="btn small" href="${url}&edit=${c.id}#commitment-form">עריכה</a>
              <form method="post" action="/admin/monthly/commitments/${c.id}/cancel" data-confirm="לבטל את ההתחייבות?">
                ${csrf(req)}<input type="hidden" name="month" value="${key}"><button class="btn small ghost">ביטול התחייבות</button>
              </form></div></td></tr>`), 'אין התחייבויות פתוחות לחודש שנבחר')}
        </section>
        <section class="card" id="commitment-form"><h2>${edit ? 'עריכת התחייבות' : 'הוספת התחייבות'}</h2>
          <form class="stack" method="post" action="/admin/monthly/commitments${edit ? `/${edit.id}` : ''}">
            ${csrf(req)}<div class="fields">
              ${field('מועד תשלום צפוי', html`<input name="date" type="date" required value="${edit?.due_date ?? (today().startsWith(key) ? today() : month)}">`)}
              ${field('ספק', html`<input name="supplier" required maxlength="80" value="${edit?.supplier ?? ''}">`)}
              ${field('קטגוריה', html`<select name="category">${options(EXPENSE_CATEGORIES.map((c) => [c, c]), edit?.category)}</select>`)}
              ${field('סכום צפוי (₪)', html`<input name="amount" required inputmode="decimal" value="${edit ? (edit.amount / 100).toFixed(2) : ''}">`)}
            </div>
            ${field('תיאור (לא חובה)', html`<input name="description" maxlength="200" value="${edit?.description ?? ''}">`)}
            <div class="actions"><button class="primary">שמירה</button>${edit ? html`<a class="btn" href="${url}#commitments">ביטול עריכה</a>` : ''}</div>
          </form>
        </section>`));
    } catch (error) { next(error); }
  });

  app.post(['/admin/monthly/commitments', '/admin/monthly/commitments/:id'], action(async (req) => {
    const date = reqDate(req.body.date);
    await saveCommitment(actorOf(req), {
      id: req.params.id === undefined ? undefined : intParam(req.params.id),
      date, supplier: String(req.body.supplier || ''), category: String(req.body.category || ''),
      description: String(req.body.description || ''), amount: shekels(req.body.amount),
    });
    return `/admin/monthly?month=${date.slice(0, 7)}#commitments`;
  }));

  app.post('/admin/monthly/commitments/:id/cancel', action(async (req) => {
    const month = reqDate(`${req.body.month}-01`).slice(0, 7);
    await cancelCommitment(actorOf(req), intParam(req.params.id));
    return `/admin/monthly?month=${month}#commitments`;
  }));
}
