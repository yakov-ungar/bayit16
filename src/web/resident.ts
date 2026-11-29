import type { Express } from 'express';
import { pool, q, one } from '../lib/db.js';
import { config } from '../lib/config.js';
import { fmtDate, fmtDateTime, today } from '../lib/clock.js';
import { requestLoginLink, consumeLoginToken, createSession, revokeSession } from '../services/auth.js';
import { apartmentStatus, KIND_LABEL, METHOD_LABEL, SOURCE_LABEL } from '../services/ledger.js';
import { createTicket, vote, pollResults } from '../services/community.js';
import { page, html, raw, csrf, money, table, field, tag, empty, Raw, kpi } from './html.js';
import { action, upload, requireCsrf, SESSION_COOKIE, cookieOpts, setFlash } from './app.js';
import { requireResident, intParam } from './guards.js';
import { residentMaySeeDate } from './shared.js';

const STATUS_HE: Record<string, [string, 'gray' | 'amber' | 'green' | 'violet']> = { new: ['חדש', 'violet'], in_progress: ['בטיפול', 'amber'], done: ['טופל', 'green'], closed: ['נסגר', 'gray'] };
export const ticketStatus = (s: string) => tag(STATUS_HE[s]?.[0] ?? s, STATUS_HE[s]?.[1] ?? 'gray');

export function planBlock(p: any): Raw {
  if (!p) return html``;
  const pct = p.originalPrincipal ? Math.round((p.paid / p.originalPrincipal) * 100) : 0;
  return html`<div class="card"><h2>הסדר חוב ${p.completed ? tag('הושלם', 'green') : p.overdue > 0 ? tag('יש תשלום הסדר שלא שולם', 'red') : tag('עומד בהסדר', 'green')}</h2>
  <dl class="dl"><dt>קרן מקורית</dt><dd>${money(p.originalPrincipal)}</dd><dt>יתרת קרן</dt><dd>${money(p.remainingPrincipal)}</dd>
  <dt>תשלום חודשי</dt><dd>${money(p.installmentAmount)} × ${p.installmentsCount}</dd>
  ${p.finalPayment ? html`<dt>תשלום אחרון</dt><dd>${fmtDate(p.finalPayment.date)} · ${money(p.finalPayment.amount)}</dd>` : ''}
  <dt>בפיגור בהסדר</dt><dd>${money(p.overdue)}</dd><dt>תשלומי הסדר עתידיים</dt><dd>${money(p.future)} <small class="muted">(אינם חוב בפיגור)</small></dd></dl>
  <div class="bar" role="img" aria-label="שולמו ${pct}% מהקרן" style="margin-top:.8rem"><i style="width:${pct}%"></i></div><p>שולמו ${pct}% מהקרן</p>
  <details><summary>לוח תשלומים</summary>${table(['#', 'מועד', ['סכום', 'num'], 'מצב'], p.schedule.map((i: any) => html`<tr><td>${i.seq}</td><td>${fmtDate(i.due_date)}</td><td class="num">${money(i.amount)}</td><td>${({ paid: tag('שולם', 'green'), overdue: tag('בפיגור', 'red'), due_today: tag('לתשלום היום', 'amber'), future: tag('עתידי', 'gray'), partial: tag('שולם חלקית', 'amber') } as any)[i.state]}</td></tr>`))}</details></div>`;
}

export function residentRoutes(app: Express) {
  app.get('/', (req, res) => res.redirect(303, req.session?.userType === 'admin' ? '/admin' : req.session ? '/me' : '/login'));

  app.get('/login', async (req, res) => {
    if (req.session) return res.redirect(303, '/');
    const b = await one(pool, 'SELECT street, house_number, city FROM building WHERE id=1');
    res.send(page(req, 'כניסת דיירים', html`<div class="card"><h1>כניסת דיירים</h1>
      <p>מלאו את הפרטים. אם הם תואמים לרישום אצל הוועד, יישלח קישור כניסה חד־פעמי לכתובת הדוא״ל הרשומה שלכם.</p>
      <form method="post" action="/login" class="stack" autocomplete="off">${csrf(req)}
        ${field('שם מלא', html`<input name="fullName" required maxlength="80" autocomplete="off" autocapitalize="off" spellcheck="false">`, 'כפי שנמסר לוועד הבית')}
        ${field('כתובת הבניין', html`<input name="address" required maxlength="80" autocomplete="off" placeholder="לדוגמה: ${b.street} ${b.house_number}">`)}
        ${field('מספר דירה', html`<input name="door" required maxlength="6" inputmode="numeric" autocomplete="off">`)}
        <button class="primary" type="submit">שליחת קישור כניסה לדוא״ל</button></form>
      <p class="muted" style="margin-top:1rem">במחשב משותף: בסיום יש ללחוץ על "יציאה". המערכת מתנתקת לבד אחרי ${config.residentIdleMinutes} דקות ללא פעילות.</p>
      <p><a href="/admin/login">כניסת מנהל</a></p></div>`, { bare: true }));
  });

  app.post('/login', async (req, res, next) => {
    try {
      await requestLoginLink({ fullName: String(req.body.fullName || ''), address: String(req.body.address || ''), door: String(req.body.door || ''), ip: req.ip || 'unknown' });
      // identical acknowledgement whether or not the details matched
      res.send(page(req, 'בדקו את הדוא״ל', html`<div class="card"><h1>בדקו את הדוא״ל</h1>
        <p>אם הפרטים תואמים לרישום אצל הוועד, נשלח קישור כניסה לכתובת הדוא״ל הרשומה. הקישור תקף ל-${config.loginLinkMinutes} דקות ולשימוש אחד.</p>
        <p>לא הגיע מייל? בדקו בתיקיית הספאם, או פנו לישראל כדי לעדכן את כתובת הדוא״ל.</p><p><a class="btn" href="/login">חזרה</a></p></div>`, { bare: true }));
    } catch (e) { next(e); }
  });

  app.get('/auth/confirm', (req, res) => {
    // GET never consumes the token (email link scanners only issue GETs).
    res.send(page(req, 'אישור כניסה', html`<div class="card"><h1>כניסה לחשבון הדירה</h1>
      <form id="confirm-form" method="post" action="/auth/confirm" class="stack">${csrf(req)}<input type="hidden" name="token" id="login-token">
      <p>לחצו כדי להיכנס. הקישור תקף לשימוש אחד בלבד.</p><button class="primary" type="submit">כניסה לחשבון</button></form>
      <div id="no-token" style="display:none"><p>הקישור חסר או לא שלם. בקשו קישור חדש.</p><a class="btn" href="/login">לבקשת קישור חדש</a></div>
      <noscript><p>יש לאפשר JavaScript בדפדפן כדי להשלים את הכניסה.</p></noscript></div>`, { bare: true }));
  });

  app.post('/auth/confirm', async (req, res, next) => {
    try {
      const residentId = await consumeLoginToken(String(req.body.token || ''));
      if (!residentId) {
        res.status(400).send(page(req, 'הקישור אינו תקף', html`<div class="card"><h1>הקישור אינו תקף</h1><p>הקישור כבר נוצל, פג תוקפו, או שאינו שלם. אפשר לבקש קישור חדש.</p><a class="btn primary" href="/login">לבקשת קישור חדש</a></div>`, { bare: true }));
        return;
      }
      const { token } = await createSession('resident', residentId);
      res.cookie(SESSION_COOKIE, token, cookieOpts()); // session cookie: no Max-Age, gone when the browser closes
      res.redirect(303, '/me');
    } catch (e) { next(e); }
  });

  app.post('/logout', async (req, res) => {
    await revokeSession(req.cookies?.[SESSION_COOKIE]);
    res.clearCookie(SESSION_COOKIE, cookieOpts());
    res.set('Clear-Site-Data', '"cache", "cookies", "storage"');
    res.redirect(303, '/login');
  });

  app.get('/me', requireResident, async (req, res, next) => {
    try {
      const s = req.session!;
      const apt = await one(pool, 'SELECT * FROM apartments WHERE id=$1', [s.apartmentId]);
      const resident = await one(pool, 'SELECT history_from FROM residents WHERE id=$1', [s.userId]);
      const from = resident.history_from || '1900-01-01';
      const st = await apartmentStatus(pool, s.apartmentId!);
      const open = await q(pool, `SELECT c.*, c.amount - COALESCE((SELECT sum(a.amount) FROM allocations a WHERE a.charge_id=c.id AND a.reversed_at IS NULL),0) AS open,
          EXISTS (SELECT 1 FROM debt_plan_charges d JOIN debt_plans p ON p.id=d.plan_id WHERE d.charge_id=c.id AND p.canceled_at IS NULL) AS in_plan
          FROM charges c WHERE c.apartment_id=$1 AND c.voided_at IS NULL ORDER BY c.due_date DESC, c.id DESC`, [s.apartmentId]);
      const openRows = open.filter((c) => c.open > 0);
      const pays = await q(pool, `SELECT p.*, r.id AS receipt_id, r.number AS receipt_number, r.canceled_at AS receipt_canceled FROM payments p LEFT JOIN receipts r ON r.payment_id=p.id
          WHERE p.apartment_id=$1 AND p.payment_date >= $2 ORDER BY p.payment_date DESC, p.id DESC LIMIT 60`, [s.apartmentId, from]);
      const state = st.overdue > 0 ? tag('יש יתרה בפיגור', 'red') : st.plan && !st.plan.completed ? tag('עומד בהסדר', 'green') : tag('החשבון מעודכן', 'green');
      res.send(page(req, 'החשבון שלי', html`
        <div class="card hero"><div class="actions"><span class="avatar" aria-hidden="true">${String(s.name).charAt(0)}</span><div><h1>שלום ${s.name}</h1><p>דירה ${apt.number} · משפחת ${apt.family_name}</p></div></div><div>${state}</div></div>
        <div class="kpis">
          ${kpi('יתרה בפיגור', money(st.overdue), st.overdue ? 'חיובים שמועד התשלום שלהם עבר' : 'אין חוב בפיגור', { icon: st.overdue ? 'alert' : 'check', tone: 'featured' })}
          ${kpi('דמי ועד החודש', st.currentMonthDues ? (st.currentMonthDues.open === 0 ? 'שולם ✓' : money(st.currentMonthDues.open)) : '—', st.currentMonthDues ? `מועד: ${fmtDate(st.currentMonthDues.due_date)}` : undefined, { icon: 'calendar', tone: st.currentMonthDues && st.currentMonthDues.open === 0 ? 'good' : 'warn' })}
          ${kpi('לתשלום היום', money(st.dueToday), undefined, { icon: 'coins' })}
          ${kpi('זכות לטובת הדירה', money(st.credit), st.credit ? 'תקוזז מחיובים הבאים' : undefined, { icon: 'wallet', tone: 'good' })}
        </div>
        ${planBlock(st.plan)}
        <div class="card"><h2>חיובים פתוחים</h2>${table(['תיאור', 'סוג', 'מועד', ['פתוח', 'num'], 'מצב'], openRows.map((c) => html`<tr><td>${c.description}</td><td>${KIND_LABEL[c.kind]}</td><td>${fmtDate(c.due_date)}</td><td class="num">${money(c.open)}</td>
          <td>${c.in_plan ? tag('בהסדר', 'violet') : c.due_date < today() ? tag('בפיגור', 'red') : c.due_date === today() ? tag('היום', 'amber') : tag('עתידי', 'gray')}</td></tr>`), 'אין חיובים פתוחים 🙂')}</div>
        <div class="card"><h2>תשלומים וקבלות</h2>${table(['תאריך', ['סכום', 'num'], 'אמצעי', 'מקור', 'קבלה'], pays.map((p) => html`<tr><td>${fmtDate(p.payment_date)}</td><td class="num">${money(p.amount)}</td><td>${METHOD_LABEL[p.method as keyof typeof METHOD_LABEL]}</td>
          <td>${SOURCE_LABEL[p.source as keyof typeof SOURCE_LABEL]}${p.status === 'canceled' ? html` ${tag('לא שולם', 'red')}` : ''}</td>
          <td>${p.receipt_id ? html`<a href="/receipts/${p.receipt_id}.pdf" target="_blank" rel="noopener">קבלה ${p.receipt_number}</a> · <a href="/receipts/${p.receipt_id}.pdf?download=1">הורדה</a>${p.receipt_canceled ? html` ${tag('מבוטלת', 'red')}` : ''}` : ''}</td></tr>`), 'אין תשלומים להצגה')}
          ${resident.history_from ? html`<p class="muted">מוצגים תשלומים מ-${fmtDate(resident.history_from)} ואילך, לפי החלטת הוועד.</p>` : ''}</div>`));
    } catch (e) { next(e); }
  });

  // ---- tickets
  app.get('/tickets', requireResident, async (req, res, next) => {
    try {
      const s = req.session!;
      const list = await q(pool, 'SELECT * FROM tickets WHERE apartment_id=$1 ORDER BY id DESC', [s.apartmentId]);
      res.send(page(req, 'פניות ורעיונות', html`<div class="heading"><div><h1>פניות ורעיונות</h1><p>דיווח על תקלה או הצעת רעיון לוועד. רק בני הדירה והוועד רואים את הפנייה.</p></div></div>
        <div class="grid2"><div class="card"><h2>דיווח על תקלה</h2>
          <form method="post" action="/tickets" enctype="multipart/form-data" class="stack"><input type="hidden" name="_csrf" value="${s.csrf}"><input type="hidden" name="kind" value="fault">
          ${field('נושא', html`<input name="title" required maxlength="120">`)}${field('תיאור', html`<textarea name="description" required maxlength="3000"></textarea>`)}
          ${field('תמונה (לא חובה)', html`<input type="file" name="image" accept="image/jpeg,image/png,image/webp">`, `עד ${Math.round(config.maxUploadBytes / 1048576)}MB`)}
          <button class="primary">שליחת דיווח</button></form></div>
        <div class="card"><h2>יש לכם רעיון?</h2><form method="post" action="/tickets" enctype="multipart/form-data" class="stack"><input type="hidden" name="_csrf" value="${s.csrf}"><input type="hidden" name="kind" value="idea">
          ${field('נושא', html`<input name="title" required maxlength="120">`)}${field('הרעיון', html`<textarea name="description" required maxlength="3000"></textarea>`)}<button class="primary">שליחת רעיון</button></form></div></div>
        <div class="card"><h2>הפניות של הדירה</h2>${table(['#', 'סוג', 'נושא', 'נפתח', 'מצב', ''], list.map((t) => html`<tr><td>${t.id}</td><td>${t.kind === 'fault' ? 'תקלה' : 'רעיון'}</td><td>${t.title}</td><td>${fmtDateTime(t.created_at)}</td><td>${ticketStatus(t.status)}</td><td><a href="/tickets/${t.id}">פרטים</a></td></tr>`), 'עדיין לא נשלחו פניות')}</div>`));
    } catch (e) { next(e); }
  });
  app.post('/tickets', requireResident, upload.single('image'), requireCsrf, action(async (req) => {
    const s = req.session!;
    const id = await createTicket(s.userId, s.apartmentId!, { kind: req.body.kind === 'idea' ? 'idea' : 'fault', title: String(req.body.title || ''), description: String(req.body.description || ''), image: req.file ? { buffer: req.file.buffer, originalName: req.file.originalname } : null });
    return `/tickets/${id}`;
  }, () => '/tickets'));
  app.get('/tickets/:id', requireResident, async (req, res, next) => {
    try {
      const s = req.session!;
      const t = await one(pool, 'SELECT * FROM tickets WHERE id=$1 AND apartment_id=$2', [intParam(req.params.id), s.apartmentId]);
      if (!t) return res.status(404).send(page(req, 'לא נמצא', html`<h1>הפנייה לא נמצאה</h1>`));
      const ev = await q(pool, 'SELECT * FROM ticket_events WHERE ticket_id=$1 ORDER BY id', [t.id]);
      res.send(page(req, `פנייה ${t.id}`, html`<h1>${t.title}</h1><p>${t.kind === 'fault' ? 'תקלה' : 'רעיון'} · ${ticketStatus(t.status)} · נפתחה ${fmtDateTime(t.created_at)}</p>
        <div class="card"><p style="white-space:pre-wrap;color:inherit">${t.description}</p>${t.image_file_id ? html`<img src="/files/${t.image_file_id}" alt="תמונה מצורפת" style="max-width:100%;max-height:420px;border-radius:10px">` : ''}</div>
        <div class="card"><h2>עדכונים</h2>${table(['מתי', 'מצב', 'תגובת הוועד'], ev.map((e) => html`<tr><td>${fmtDateTime(e.created_at)}</td><td>${e.status ? ticketStatus(e.status) : ''}</td><td style="white-space:pre-wrap">${e.response || ''}</td></tr>`))}</div><a class="btn" href="/tickets">חזרה לפניות</a>`));
    } catch (e) { next(e); }
  });

  // ---- polls
  app.get('/polls', requireResident, async (req, res, next) => {
    try {
      const s = req.session!;
      const polls = await q(pool, `SELECT p.*, v.option_id AS my_option FROM polls p LEFT JOIN votes v ON v.poll_id=p.id AND v.apartment_id=$1 WHERE p.status<>'draft' ORDER BY p.id DESC`, [s.apartmentId]);
      const blocks: Raw[] = [];
      for (const p of polls) {
        const results = await pollResults(p.id);
        const open = p.status === 'open' && new Date(p.deadline) > new Date();
        const total = results.reduce((a, r) => a + r.votes, 0);
        blocks.push(html`<div class="card"><h2>${p.question}</h2>${p.description ? html`<p>${p.description}</p>` : ''}<p>${open ? tag('פתוח להצבעה', 'green') : tag('ההצבעה נסגרה', 'gray')} · עד ${fmtDateTime(p.deadline)}</p>
          ${open && !p.my_option ? html`<form method="post" action="/polls/${p.id}/vote" class="stack">${csrf(req)}<fieldset style="border:0;padding:0"><legend class="muted">כל דירה מצביעה פעם אחת</legend>
            ${results.map((o) => html`<label class="check"><input type="radio" name="option" value="${o.id}" required> ${o.label}</label>`)}</fieldset><button class="primary">הצבעה</button></form>`
          : html`${p.my_option ? html`<p>${tag('הדירה הצביעה', 'violet')} ${results.find((r) => r.id === p.my_option)?.label}</p>` : ''}
            ${table(['אפשרות', ['קולות', 'num']], results.map((r) => html`<tr><td>${r.label}</td><td class="num">${r.votes} ${total ? `(${Math.round((r.votes / total) * 100)}%)` : ''}</td></tr>`))}`}</div>`);
      }
      res.send(page(req, 'סקרים והצבעות', html`<h1>סקרים והצבעות</h1>${blocks.length ? blocks : empty('אין כרגע סקרים')}`));
    } catch (e) { next(e); }
  });
  app.post('/polls/:id/vote', requireResident, action(async (req, res) => {
    const s = req.session!;
    await vote(s.userId, s.apartmentId!, intParam(req.params.id), intParam(req.body.option));
    setFlash(res, { ok: 'ההצבעה נקלטה. תודה!' });
    return '/polls';
  }, () => '/polls'));

  // ---- documents & contacts
  app.get('/docs', requireResident, async (req, res, next) => {
    try {
      const docs = await q(pool, 'SELECT d.*, f.original_name FROM documents d LEFT JOIN files f ON f.id=d.file_id WHERE d.archived_at IS NULL ORDER BY d.category, d.title');
      const contacts = await q(pool, 'SELECT * FROM contacts WHERE archived_at IS NULL ORDER BY emergency DESC, sort, name');
      res.send(page(req, 'מסמכים וקשר', html`<h1>מסמכים וקשר</h1>
        <div class="card"><h2>אנשי קשר וחירום</h2>${table(['שם', 'תפקיד', 'טלפון', 'הערות'], contacts.map((c) => html`<tr><td>${c.name} ${c.emergency ? tag('חירום', 'red') : ''}</td><td>${c.role}</td><td>${c.phone ? html`<a href="tel:${c.phone}" dir="ltr">${c.phone}</a>` : ''}</td><td>${c.notes || ''}</td></tr>`), 'עדיין לא הוזנו אנשי קשר')}</div>
        <div class="card"><h2>מסמכי הבניין</h2>${table(['מסמך', 'קטגוריה', 'עודכן', ''], docs.map((d) => html`<tr><td>${d.title}${d.description ? html`<br><small class="muted">${d.description}</small>` : ''}</td><td>${d.category}</td><td>${fmtDate(new Date(d.updated_at).toISOString().slice(0, 10))}</td>
          <td>${d.file_id ? html`<a href="/files/${d.file_id}" target="_blank" rel="noopener">צפייה</a> · <a href="/files/${d.file_id}?download=1">הורדה</a>` : ''}</td></tr>`), 'עדיין לא הועלו מסמכים')}</div>`));
    } catch (e) { next(e); }
  });
}

export { residentMaySeeDate };
