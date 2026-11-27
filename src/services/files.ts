import fs from 'node:fs';
import path from 'node:path';
import { Db, one } from '../lib/db.js';
import { config } from '../lib/config.js';
import { randomToken, sha256 } from '../lib/passwords.js';
import { UserError } from '../lib/errors.js';

export type Purpose = 'ticket' | 'document' | 'expense' | 'import';
const ALLOWED: Record<Purpose, string[]> = {
  ticket: ['image/jpeg', 'image/png', 'image/webp'],
  document: ['application/pdf', 'image/jpeg', 'image/png'],
  expense: ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'],
  import: ['application/pdf'],
};

/** Detect type from content (magic bytes), never from the client-supplied name or header. */
export function sniffMime(b: Buffer): string | null {
  if (b.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

export async function storeFile(db: Db, f: { buffer: Buffer; originalName: string; mime?: string; purpose: Purpose; adminId?: number | null; residentId?: number | null }) {
  if (!f.buffer?.length) throw new UserError('הקובץ ריק');
  if (f.buffer.length > config.maxUploadBytes) throw new UserError(`הקובץ גדול מדי (מקסימום ${Math.round(config.maxUploadBytes / 1048576)}MB)`);
  const mime = sniffMime(f.buffer);
  if (!mime || !ALLOWED[f.purpose].includes(mime)) throw new UserError(f.purpose === 'ticket' ? 'ניתן לצרף תמונה בלבד (JPG, PNG, WEBP)' : 'סוג קובץ לא נתמך (PDF או תמונה)');
  const now = new Date();
  const key = path.join(String(now.getUTCFullYear()), String(now.getUTCMonth() + 1).padStart(2, '0'), `${randomToken(18)}.bin`);
  const full = path.join(config.storageDir, key);
  fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
  fs.writeFileSync(full, f.buffer, { mode: 0o600 });
  const safeName = path.basename(f.originalName || 'file').replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0, 120) || 'file';
  const r = await one<{ id: number }>(db, `INSERT INTO files (storage_key, original_name, mime, size_bytes, sha256, purpose, uploaded_by_admin, uploaded_by_resident)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [key, safeName, mime, f.buffer.length, sha256(f.buffer), f.purpose, f.adminId ?? null, f.residentId ?? null]);
  return r!.id;
}

export async function loadFile(db: Db, id: number) {
  const f = await one(db, 'SELECT * FROM files WHERE id=$1', [id]);
  if (!f) return null;
  const full = path.join(config.storageDir, f.storage_key);
  if (!full.startsWith(config.storageDir) || !fs.existsSync(full)) return null;
  return { meta: f, buffer: fs.readFileSync(full) };
}
