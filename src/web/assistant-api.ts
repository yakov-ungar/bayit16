import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { isIsoDate, monthStart, today } from '../lib/clock.js';
import { config } from '../lib/config.js';
import { monthlyRecords } from '../services/monthly.js';

export function assistantApi() {
  const router = Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const expected = config.assistantReadToken;
    if (!expected || expected.length < 32) return res.status(404).json({ error: 'integration_disabled' });

    const provided = /^Bearer ([^\s]+)$/i.exec(req.get('authorization') ?? '')?.[1] ?? '';
    const suppliedToken = Buffer.from(provided);
    const expectedToken = Buffer.from(expected);
    if (suppliedToken.length !== expectedToken.length || !timingSafeEqual(suppliedToken, expectedToken)) {
      res.set('WWW-Authenticate', 'Bearer');
      return res.status(401).json({ error: 'unauthorized' });
    }
    if (req.method !== 'GET') {
      res.set('Allow', 'GET');
      return res.status(405).json({ error: 'method_not_allowed' });
    }
    next();
  });

  router.get(['/debts', '/pending-invoices'], async (req, res) => {
    const month = req.query.month === undefined ? monthStart(today()) : typeof req.query.month === 'string' ? `${req.query.month}-01` : '';
    if (!isIsoDate(month)) return res.status(400).json({ error: 'invalid_month', format: 'YYYY-MM' });

    try {
      const records = await monthlyRecords(month);
      const items = req.path === '/debts'
        ? records.dues.filter((row) => row.amount !== null && row.paid < row.amount).map((row) => ({
          apartmentNumber: row.number,
          dueDate: row.due_date,
          dueAgorot: row.amount,
          paidAgorot: row.paid,
          remainingAgorot: row.amount - row.paid,
        }))
        : records.commitments.map((row) => ({
          supplier: row.supplier,
          category: row.category,
          dueDate: row.due_date,
          amountAgorot: row.amount,
        }));
      return res.json({ month: month.slice(0, 7), asOf: records.asOf, currency: 'ILS', items });
    } catch (error) {
      console.error('Assistant API read failed', error);
      return res.status(500).json({ error: 'internal_error' });
    }
  });

  router.use((_req, res) => res.status(404).json({ error: 'not_found' }));
  return router;
}
