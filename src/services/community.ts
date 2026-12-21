import { pool, q, one, tx } from '../lib/db.js';
import { Actor, audit, adminId } from '../lib/audit.js';
import { UserError } from '../lib/errors.js';
import { storeFile } from './files.js';

// ------------------------------------------------------------------ polls
export async function createPoll(actor: Actor, p: { question: string; description?: string; deadline: string; options: string[] }) {
  const opts = p.options.map((o) => o.trim()).filter(Boolean);
  if (!p.question.trim()) throw new UserError('יש לכתוב שאלה');
  if (opts.length < 2) throw new UserError('יש להזין לפחות שתי אפשרויות');
  if (!p.deadline || isNaN(Date.parse(p.deadline))) throw new UserError('מועד סיום לא תקין');
  return tx(async (c) => {
    const r = await one<{ id: number }>(c, 'INSERT INTO polls (question, description, deadline, created_by) VALUES ($1,$2,$3,$4) RETURNING id', [p.question.trim(), p.description ?? null, p.deadline, adminId(actor)]);
    for (const [i, o] of opts.entries()) await q(c, 'INSERT INTO poll_options (poll_id, label, sort) VALUES ($1,$2,$3)', [r!.id, o, i]);
    await audit(c, actor, 'poll.create', 'poll', r!.id, { question: p.question });
    return r!.id;
  });
}
export async function updatePoll(actor: Actor, id: number, p: { question: string; description?: string; deadline: string; options: { id?: number; label: string }[] }) {
  return tx(async (c) => {
    const poll = await one(c, 'SELECT * FROM polls WHERE id=$1 FOR UPDATE', [id]);
    if (!poll) throw new UserError('ההצבעה לא נמצאה', 404);
    const votes = (await one(c, 'SELECT count(*)::int n FROM votes WHERE poll_id=$1', [id]))!.n;
    const existing = await q(c, 'SELECT * FROM poll_options WHERE poll_id=$1', [id]);
    if (votes > 0) {
      // once votes exist the meaning of options is frozen: no edits, no removals, only the deadline/description
      for (const o of p.options) {
        const ex = existing.find((e) => e.id === o.id);
        if (!ex && o.label.trim()) throw new UserError('לא ניתן להוסיף אפשרויות אחרי שהתחילה ההצבעה');
        if (ex && ex.label !== o.label.trim()) throw new UserError('לא ניתן לשנות נוסח אפשרות אחרי שנספרו קולות');
      }
      if (p.question.trim() !== poll.question) throw new UserError('לא ניתן לשנות את השאלה אחרי שנספרו קולות');
    } else {
      await q(c, 'UPDATE polls SET question=$2 WHERE id=$1', [id, p.question.trim()]);
      for (const ex of existing) if (!p.options.some((o) => o.id === ex.id && o.label.trim())) await q(c, 'DELETE FROM poll_options WHERE id=$1', [ex.id]);
      for (const [i, o] of p.options.entries()) {
        if (!o.label.trim()) continue;
        if (o.id) await q(c, 'UPDATE poll_options SET label=$2, sort=$3 WHERE id=$1 AND poll_id=$4', [o.id, o.label.trim(), i, id]);
        else await q(c, 'INSERT INTO poll_options (poll_id, label, sort) VALUES ($1,$2,$3)', [id, o.label.trim(), i]);
      }
    }
    await q(c, 'UPDATE polls SET description=$2, deadline=$3 WHERE id=$1', [id, p.description ?? null, p.deadline]);
    await audit(c, actor, 'poll.update', 'poll', id, {});
  });
}
export async function setPollStatus(actor: Actor, id: number, status: 'open' | 'closed') {
  const r = await one(pool, 'UPDATE polls SET status=$2 WHERE id=$1 RETURNING id', [id, status]);
  if (!r) throw new UserError('ההצבעה לא נמצאה', 404);
  await audit(pool, actor, `poll.${status}`, 'poll', id, {});
}
/** One vote per apartment per poll, enforced by UNIQUE(poll_id, apartment_id). */
export async function vote(residentId: number, apartmentId: number, pollId: number, optionId: number) {
  const poll = await one(pool, 'SELECT * FROM polls WHERE id=$1', [pollId]);
  if (!poll || poll.status !== 'open' || new Date(poll.deadline) < new Date()) throw new UserError('ההצבעה סגורה');
  const opt = await one(pool, 'SELECT id FROM poll_options WHERE id=$1 AND poll_id=$2', [optionId, pollId]);
  if (!opt) throw new UserError('אפשרות לא תקינה');
  const r = await one(pool, 'INSERT INTO votes (poll_id, option_id, apartment_id, resident_id) VALUES ($1,$2,$3,$4) ON CONFLICT (poll_id, apartment_id) DO NOTHING RETURNING id',
    [pollId, optionId, apartmentId, residentId]);
  if (!r) throw new UserError('הדירה שלכם כבר הצביעה בסקר זה. כל דירה מצביעה פעם אחת.', 409);
  await audit(pool, { type: 'resident', id: residentId }, 'poll.vote', 'poll', pollId, { apartmentId });
}
export async function pollResults(pollId: number) {
  return q(pool, `SELECT o.id, o.label, count(v.id)::int AS votes FROM poll_options o LEFT JOIN votes v ON v.option_id=o.id WHERE o.poll_id=$1 GROUP BY o.id ORDER BY o.sort, o.id`, [pollId]);
}

// ------------------------------------------------------------------ tickets (faults & ideas)
export async function createTicket(residentId: number, apartmentId: number, t: { kind: 'fault' | 'idea'; title: string; description: string; image?: { buffer: Buffer; originalName: string } | null }) {
  if (!t.title.trim() || !t.description.trim()) throw new UserError('יש למלא נושא ותיאור');
  if (t.kind === 'idea' && t.image) throw new UserError('לרעיון אין צורך בתמונה');
  return tx(async (c) => {
    const fileId = t.image ? await storeFile(c, { buffer: t.image.buffer, originalName: t.image.originalName, purpose: 'ticket', residentId }) : null;
    const r = await one<{ id: number }>(c, 'INSERT INTO tickets (apartment_id, resident_id, kind, title, description, image_file_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [apartmentId, residentId, t.kind, t.title.trim(), t.description.trim(), fileId]);
    await q(c, `INSERT INTO ticket_events (ticket_id, status) VALUES ($1,'new')`, [r!.id]);
    await audit(c, { type: 'resident', id: residentId }, 'ticket.create', 'ticket', r!.id, { kind: t.kind });
    return r!.id;
  });
}
export async function respondTicket(actor: Actor, ticketId: number, status: string, response: string) {
  if (!['new', 'in_progress', 'done', 'closed'].includes(status)) throw new UserError('סטטוס לא תקין');
  return tx(async (c) => {
    const t = await one(c, 'SELECT * FROM tickets WHERE id=$1 FOR UPDATE', [ticketId]);
    if (!t) throw new UserError('הפנייה לא נמצאה', 404);
    await q(c, 'UPDATE tickets SET status=$2, updated_at=now() WHERE id=$1', [ticketId, status]);
    await q(c, 'INSERT INTO ticket_events (ticket_id, status, response, admin_id) VALUES ($1,$2,$3,$4)', [ticketId, status === t.status ? null : status, response?.trim() || null, adminId(actor)]);
    await audit(c, actor, 'ticket.respond', 'ticket', ticketId, { status });
  });
}

// ------------------------------------------------------------------ documents & contacts
export async function saveDocument(actor: Actor, d: { id?: number; title: string; category: string; description?: string; file?: { buffer: Buffer; originalName: string } | null }) {
  if (!d.title.trim()) throw new UserError('יש לתת שם למסמך');
  return tx(async (c) => {
    const fileId = d.file ? await storeFile(c, { buffer: d.file.buffer, originalName: d.file.originalName, purpose: 'document', adminId: adminId(actor) }) : null;
    if (d.id) {
      const r = await one(c, `UPDATE documents SET title=$2, category=$3, description=CASE WHEN $6 THEN $4 ELSE description END, file_id=COALESCE($5, file_id), updated_at=now() WHERE id=$1 AND archived_at IS NULL RETURNING id`, [d.id, d.title.trim(), d.category || 'כללי', d.description || null, fileId, d.description !== undefined]);
      if (!r) throw new UserError('המסמך לא נמצא', 404);
      await audit(c, actor, fileId ? 'document.replace' : 'document.update', 'document', d.id, {});
      return d.id;
    }
    if (!fileId) throw new UserError('יש לצרף קובץ');
    const r = await one<{ id: number }>(c, 'INSERT INTO documents (title, category, description, file_id) VALUES ($1,$2,$3,$4) RETURNING id', [d.title.trim(), d.category || 'כללי', d.description ?? null, fileId]);
    await audit(c, actor, 'document.create', 'document', r!.id, {});
    return r!.id;
  });
}
export async function archiveDocument(actor: Actor, id: number) {
  await q(pool, 'UPDATE documents SET archived_at=now() WHERE id=$1', [id]);
  await audit(pool, actor, 'document.archive', 'document', id, {});
}
export async function saveContact(actor: Actor, c: { id?: number; name: string; role: string; phone?: string; email?: string; notes?: string; emergency?: boolean; sort?: number }) {
  if (!c.name.trim() || !c.role.trim()) throw new UserError('יש למלא שם ותפקיד');
  if (c.id) await q(pool, 'UPDATE contacts SET name=$2, role=$3, phone=$4, email=$5, notes=$6, emergency=$7, sort=$8 WHERE id=$1', [c.id, c.name.trim(), c.role.trim(), c.phone || null, c.email || null, c.notes || null, !!c.emergency, c.sort ?? 0]);
  else c.id = (await one(pool, 'INSERT INTO contacts (name, role, phone, email, notes, emergency, sort) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [c.name.trim(), c.role.trim(), c.phone || null, c.email || null, c.notes || null, !!c.emergency, c.sort ?? 0])).id;
  await audit(pool, actor, 'contact.save', 'contact', c.id!, {});
  return c.id!;
}
export async function removeContact(actor: Actor, id: number) {
  await q(pool, 'UPDATE contacts SET archived_at=now() WHERE id=$1', [id]);
  await audit(pool, actor, 'contact.remove', 'contact', id, {});
}

// ------------------------------------------------------------------ expenses
export const EXPENSE_CATEGORIES = ['חשמל', 'שירות מעליות', 'בדיקת מעלית שבת', 'ניקיון', 'גינון', 'תיקונים', 'ביטוח', 'מים', 'עמלות בנק וסליקה', 'אחר'];
export async function saveExpense(actor: Actor, e: { id?: number; commitmentId?: number; date: string; supplier: string; category: string; description?: string; amount: number; invoice?: { buffer: Buffer; originalName: string } | null }) {
  if (!e.supplier.trim()) throw new UserError('יש לציין ספק');
  if (!EXPENSE_CATEGORIES.includes(e.category)) throw new UserError('קטגוריה לא תקינה');
  if (!(e.amount > 0)) throw new UserError('סכום לא תקין');
  return tx(async (c) => {
    if (e.commitmentId) {
      const commitment = await one(c, 'SELECT id FROM expense_commitments WHERE id=$1 AND canceled_at IS NULL FOR UPDATE', [e.commitmentId]);
      if (!commitment || await one(c, 'SELECT id FROM expenses WHERE commitment_id=$1 AND archived_at IS NULL', [e.commitmentId])) {
        throw new UserError('ההתחייבות כבר שולמה או בוטלה');
      }
    }
    const fileId = e.invoice ? await storeFile(c, { buffer: e.invoice.buffer, originalName: e.invoice.originalName, purpose: 'expense', adminId: adminId(actor) }) : null;
    if (e.id) {
      const r = await one(c, `UPDATE expenses SET expense_date=$2, supplier=$3, category=$4, description=$5, amount=$6, invoice_file_id=COALESCE($7, invoice_file_id), updated_at=now()
          WHERE id=$1 AND archived_at IS NULL RETURNING id`, [e.id, e.date, e.supplier.trim(), e.category, e.description ?? null, e.amount, fileId]);
      if (!r) throw new UserError('ההוצאה לא נמצאה', 404);
      await audit(c, actor, 'expense.update', 'expense', e.id, { amount: e.amount, date: e.date });
      return e.id;
    }
    const r = await one<{ id: number }>(c, 'INSERT INTO expenses (expense_date, supplier, category, description, amount, invoice_file_id, created_by, commitment_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [e.date, e.supplier.trim(), e.category, e.description ?? null, e.amount, fileId, adminId(actor), e.commitmentId ?? null]);
    await audit(c, actor, 'expense.create', 'expense', r!.id, { amount: e.amount, date: e.date, commitmentId: e.commitmentId });
    return r!.id;
  });
}
export async function archiveExpense(actor: Actor, id: number, reason: string) {
  if (!reason?.trim()) throw new UserError('יש לציין סיבה');
  await q(pool, 'UPDATE expenses SET archived_at=now() WHERE id=$1', [id]);
  await audit(pool, actor, 'expense.archive', 'expense', id, { reason });
}
