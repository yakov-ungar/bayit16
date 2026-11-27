import type { Request, Response, NextFunction } from 'express';
import type { Actor } from '../lib/audit.js';

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (req.session?.userType === 'admin') return next();
  if (req.method === 'GET') return res.redirect(303, '/admin/login');
  res.status(403).send('forbidden');
}
export function requireResident(req: Request, res: Response, next: NextFunction) {
  if (req.session?.userType === 'resident') return next();
  if (req.session?.userType === 'admin') return res.redirect(303, '/admin');
  return res.redirect(303, '/login');
}
export const actorOf = (req: Request): Actor => ({ type: req.session!.userType, id: req.session!.userId });
export const intParam = (v: unknown) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : -1; };
