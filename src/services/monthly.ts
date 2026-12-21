import { adminId, audit, type Actor } from '../lib/audit.js';
import { pool, q, one, tx } from '../lib/db.js';
import { monthEnd, today } from '../lib/clock.js';
import { UserError } from '../lib/errors.js';
import { EXPENSE_CATEGORIES } from './community.js';

export async function monthlyRecords(month: string) {
  const end = monthEnd(month);
  const asOf = today();
  const expenseCutoff = end < asOf ? end : asOf;
  const [dues, expenses, commitments] = await Promise.all([
    q(pool, `SELECT a.id, a.number, a.family_name, c.amount, c.due_date,
        COALESCE((SELECT sum(x.amount)::bigint FROM allocations x JOIN payments p ON p.id=x.payment_id
          WHERE x.charge_id=c.id AND x.posted_on <= $2 AND (x.reversed_on IS NULL OR x.reversed_on > $2)
            AND p.payment_date <= $2 AND (p.canceled_on IS NULL OR p.canceled_on > $2)), 0)::bigint AS paid
      FROM apartments a
      LEFT JOIN charges c ON c.apartment_id=a.id AND c.kind='dues' AND c.period=$1
        AND c.posted_on <= $2 AND (c.voided_on IS NULL OR c.voided_on > $2)
      WHERE c.id IS NOT NULL OR (a.billing_start <= $1 AND (a.archived_at IS NULL OR (a.archived_at AT TIME ZONE 'Asia/Jerusalem')::date >= $1))
      ORDER BY length(a.number), a.number`, [month, asOf]),
    q(pool, 'SELECT * FROM expenses WHERE archived_at IS NULL AND expense_date BETWEEN $1 AND $2 ORDER BY expense_date, id', [month, expenseCutoff]),
    q(pool, `SELECT c.* FROM expense_commitments c WHERE c.canceled_at IS NULL AND c.due_date BETWEEN $1 AND $2
      AND NOT EXISTS (SELECT 1 FROM expenses e WHERE e.commitment_id=c.id AND e.archived_at IS NULL)
      ORDER BY c.due_date, c.id`, [month, end]),
  ]);
  return { dues, expenses, commitments, asOf, end };
}

export async function saveCommitment(actor: Actor, input: { id?: number; date: string; supplier: string; category: string; description: string; amount: number }) {
  const supplier = input.supplier.trim(), description = input.description.trim();
  if (!supplier || supplier.length > 80 || description.length > 200) throw new UserError('פרטי הספק או התיאור אינם תקינים');
  if (!EXPENSE_CATEGORIES.includes(input.category) || input.amount <= 0) throw new UserError('סכום או קטגוריה אינם תקינים');
  await tx(async (c) => {
    let id = input.id;
    const fields = [input.date, supplier, input.category, description || null, input.amount];
    if (id) {
      const record = await one(c, 'SELECT id FROM expense_commitments WHERE id=$1 AND canceled_at IS NULL FOR UPDATE', [id]);
      if (!record || await one(c, 'SELECT id FROM expenses WHERE commitment_id=$1 AND archived_at IS NULL', [id])) {
        throw new UserError('ההתחייבות כבר שולמה או בוטלה');
      }
      await q(c, 'UPDATE expense_commitments SET due_date=$1, supplier=$2, category=$3, description=$4, amount=$5 WHERE id=$6', [...fields, id]);
    } else {
      id = (await one<{ id: number }>(c, `INSERT INTO expense_commitments (due_date, supplier, category, description, amount, created_by)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [...fields, adminId(actor)]))!.id;
    }
    await audit(c, actor, input.id ? 'commitment.update' : 'commitment.create', 'commitment', id, { date: input.date, amount: input.amount });
  });
}

export async function cancelCommitment(actor: Actor, id: number) {
  await tx(async (c) => {
    const record = await one(c, 'SELECT id FROM expense_commitments WHERE id=$1 AND canceled_at IS NULL FOR UPDATE', [id]);
    if (!record || await one(c, 'SELECT id FROM expenses WHERE commitment_id=$1 AND archived_at IS NULL', [id])) {
      throw new UserError('ההתחייבות כבר שולמה או בוטלה');
    }
    await q(c, 'UPDATE expense_commitments SET canceled_at=now() WHERE id=$1', [id]);
    await audit(c, actor, 'commitment.cancel', 'commitment', id, {});
  });
}
