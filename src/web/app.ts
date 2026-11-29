import express, { Request, Response, NextFunction } from 'express';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config, isProd } from '../lib/config.js';
import { UserError } from '../lib/errors.js';
import { randomToken } from '../lib/passwords.js';
import { loadSession, Session } from '../services/auth.js';
import { page, html } from './html.js';
import { residentRoutes } from './resident.js';
import { adminRoutes } from './admin.js';
import { sharedRoutes } from './shared.js';

declare global {
  namespace Express { interface Request { session?: Session | null; flash?: { ok?: string; err?: string }; preCsrf?: string } }
}

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = [path.resolve(here, '../../public'), path.resolve(here, '../../../public')].find((p) => fs.existsSync(p)) ?? path.resolve(process.cwd(), 'public');

export const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadBytes, files: 1, fields: 40 } });

export const SESSION_COOKIE = 'b16_sid';
const cookieOpts = () => ({ httpOnly: true, sameSite: 'lax' as const, secure: isProd(), path: '/' });

export function setFlash(res: Response, f: { ok?: string; err?: string }) {
  res.cookie('b16_flash', Buffer.from(JSON.stringify(f)).toString('base64url'), { ...cookieOpts(), maxAge: 60000 });
}
/** POST helper: runs fn, turns UserError into a visible message and redirects back. */
export function action(fn: (req: Request, res: Response) => Promise<string | void>, back?: (req: Request) => string) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const to = await fn(req, res);
      if (!res.headersSent) res.redirect(303, to || back?.(req) || req.get('referer') || '/');
    } catch (e) {
      if (e instanceof UserError) {
        setFlash(res, { err: e.message });
        res.redirect(303, back?.(req) || req.get('referer') || '/');
      } else next(e);
    }
  };
}

function csrfOk(req: Request) {
  const sent = (req.body && req.body._csrf) || req.get('x-csrf-token');
  if (req.session) return sent && sent === req.session.csrf;
  return sent && sent === req.cookies?.b16_pcsrf;
}
/** CSRF check for multipart routes (body parsed by multer first). */
export function requireCsrf(req: Request, res: Response, next: NextFunction) {
  if (!csrfOk(req)) return res.status(403).send(page(req, 'שגיאה', html`<h1>הבקשה נדחתה</h1><p>תוקף הטופס פג. נא לרענן את הדף ולנסות שוב.</p>`));
  next();
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; manifest-src 'self'; worker-src 'self'; font-src 'self'; form-action 'self' https://wa.me",
      'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    });
    if (isProd()) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });
  app.use('/static', express.static(publicDir, { maxAge: '1h', index: false }));
  // PWA: manifest + service worker at the root scope. The worker caches public assets only (see public/sw.js).
  app.get('/manifest.webmanifest', (_req, res) => { res.type('application/manifest+json').set('Cache-Control', 'public, max-age=3600').sendFile(path.join(publicDir, 'manifest.webmanifest')); });
  app.get('/sw.js', (_req, res) => { res.type('application/javascript').set({ 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }).sendFile(path.join(publicDir, 'sw.js')); });
  app.get('/favicon.ico', (_req, res) => res.redirect(301, '/static/icons/favicon.svg'));
  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  app.use(cookieParser());
  app.use(express.urlencoded({ extended: false, limit: '300kb' }));
  app.use(async (req, res, next) => {
    // Dynamic pages are never cached: after logout "Back" cannot show financial pages on a kiosk.
    res.set({ 'Cache-Control': 'no-store, max-age=0', Pragma: 'no-cache', Expires: '0' });
    try {
      req.session = await loadSession(req.cookies?.[SESSION_COOKIE]);
      if (!req.session && req.cookies?.[SESSION_COOKIE]) res.clearCookie(SESSION_COOKIE, cookieOpts());
      if (req.cookies?.b16_flash) {
        try { req.flash = JSON.parse(Buffer.from(req.cookies.b16_flash, 'base64url').toString('utf8')); } catch { /* ignore */ }
        res.clearCookie('b16_flash', cookieOpts());
      }
      if (!req.session) {
        req.preCsrf = req.cookies?.b16_pcsrf || randomToken(18);
        if (!req.cookies?.b16_pcsrf) res.cookie('b16_pcsrf', req.preCsrf, { ...cookieOpts(), sameSite: 'strict' });
      }
      next();
    } catch (e) { next(e); }
  });
  app.use((req, res, next) => {
    if (req.method === 'POST' && !req.is('multipart/form-data') && !csrfOk(req)) {
      return res.status(403).send(page(req, 'שגיאה', html`<h1>הבקשה נדחתה</h1><p>תוקף הטופס פג או שהגעתם מקישור חיצוני. נא לרענן את הדף ולנסות שוב.</p><p><a href="/">לדף הראשי</a></p>`));
    }
    next();
  });

  sharedRoutes(app);
  residentRoutes(app);
  adminRoutes(app);

  app.use((req, res) => res.status(404).send(page(req, 'לא נמצא', html`<h1>הדף לא נמצא</h1><p>ייתכן שהקישור שגוי או שאין לכם הרשאה לצפות בו.</p><p><a href="/">חזרה</a></p>`)));
  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    if (err?.code === 'LIMIT_FILE_SIZE') { setFlash(res, { err: `הקובץ גדול מדי (מקסימום ${Math.round(config.maxUploadBytes / 1048576)}MB)` }); return res.redirect(303, req.get('referer') || '/'); }
    if (err instanceof UserError) return res.status(err.status).send(page(req, 'שגיאה', html`<h1>לא ניתן להשלים את הפעולה</h1><p>${err.message}</p><p><a href="/">חזרה לדף הראשי</a></p>`));
    console.error(err);
    res.status(500).send(page(req, 'שגיאה', html`<h1>אירעה שגיאה</h1><p>הפעולה לא הושלמה ולא נשמרו שינויים חלקיים. נא לנסות שוב. אם הבעיה חוזרת יש לפנות למנהל המערכת.</p><p><a href="/">לדף הראשי</a></p>`));
  });
  return app;
}

export { cookieOpts };
