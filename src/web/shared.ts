import type { Express, Request, Response } from 'express';
import { pool, one } from '../lib/db.js';
import { loadFile } from '../services/files.js';
import { receiptForAccess, receiptPdf } from '../services/receipts.js';
import { intParam } from './guards.js';
import { page, html } from './html.js';

const notFound = (req: Request, res: Response) => res.status(404).send(page(req, 'לא נמצא', html`<h1>הקובץ לא נמצא</h1><p>ייתכן שאין לכם הרשאה לצפות בו.</p>`));

/** Server-side authorization for every stored file, by what it is attached to. */
async function canAccessFile(req: Request, fileId: number): Promise<boolean> {
  const s = req.session;
  if (!s) return false;
  const f = await one(pool, 'SELECT purpose FROM files WHERE id=$1', [fileId]);
  if (!f) return false;
  if (s.userType === 'admin') return true; // includes raw provider reports – admin only
  if (f.purpose === 'document') return !!(await one(pool, 'SELECT 1 FROM documents WHERE file_id=$1 AND archived_at IS NULL', [fileId]));
  if (f.purpose === 'ticket') return !!(await one(pool, 'SELECT 1 FROM tickets WHERE image_file_id=$1 AND apartment_id=$2', [fileId, s.apartmentId]));
  return false; // expenses and imports are never visible to residents
}

export async function residentMaySeeDate(residentId: number, date: string) {
  const r = await one(pool, 'SELECT history_from FROM residents WHERE id=$1', [residentId]);
  return !r?.history_from || date >= r.history_from;
}

export function sharedRoutes(app: Express) {
  app.get('/files/:id', async (req, res, next) => {
    try {
      const id = intParam(req.params.id);
      if (!(await canAccessFile(req, id))) return notFound(req, res);
      const f = await loadFile(pool, id);
      if (!f) return notFound(req, res);
      res.set('Content-Type', f.meta.mime);
      res.set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(f.meta.original_name)}`);
      res.send(f.buffer);
    } catch (e) { next(e); }
  });

  app.get('/receipts/:id.pdf', async (req, res, next) => {
    try {
      const s = req.session;
      const r = await receiptForAccess(pool, intParam(req.params.id));
      if (!s || !r) return notFound(req, res);
      if (s.userType === 'resident' && (r.apartment_id !== s.apartmentId || !(await residentMaySeeDate(s.userId, r.payment_date)))) return notFound(req, res);
      const pdf = await receiptPdf(r);
      res.set('Content-Type', 'application/pdf');
      res.set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="receipt-${r.number}.pdf"`);
      res.send(pdf);
    } catch (e) { next(e); }
  });
}
