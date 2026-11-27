import { pool, q, one, tx } from '../lib/db.js';
import { config } from '../lib/config.js';
import { randomToken, sha256, verifyPassword } from '../lib/passwords.js';
import { nameKey, normAddress, isEmail } from '../lib/text.js';
import { today } from '../lib/clock.js';
import { audit } from '../lib/audit.js';
import { enqueue } from './mail.js';

export interface Session { id: number; userType: 'admin' | 'resident'; userId: number; csrf: string; apartmentId?: number; name: string; expiresAt: Date; idleMinutes: number }

/** Sliding-window rate limit stored in Postgres (works across processes). */
export async function rateLimited(bucket: string, max: number, windowMinutes: number): Promise<boolean> {
  const r = await one<{ n: number }>(pool, `SELECT count(*)::int n FROM rate_events WHERE bucket=$1 AND at > now() - ($2 || ' minutes')::interval`, [bucket, String(windowMinutes)]);
  await q(pool, 'INSERT INTO rate_events (bucket) VALUES ($1)', [bucket]);
  return r!.n >= max;
}

export async function buildingAddressMatches(input: string): Promise<boolean> {
  const b = await one(pool, 'SELECT street, house_number, city FROM building WHERE id=1');
  const n = normAddress(input);
  const street = normAddress(b.street), num = normAddress(b.house_number);
  return n.includes(street + num) || (n.includes(street) && n.includes(num));
}

/**
 * Kiosk sign-in request. Always resolves the same way for the caller; a link is queued only when
 * full name + building address + door number match an active resident with a registered email.
 */
export async function requestLoginLink(input: { fullName: string; address: string; door: string; ip: string }) {
  const limitedIp = await rateLimited(`login-ip:${input.ip}`, 10, 15);
  const key = nameKey(input.fullName);
  const door = String(input.door || '').trim();
  if (limitedIp || !key || !door) return;
  if (!(await buildingAddressMatches(input.address))) return;
  const d = today();
  const candidates = await q(pool, `SELECT r.*, a.number FROM residents r JOIN apartments a ON a.id=r.apartment_id
      WHERE a.archived_at IS NULL AND a.number=$1 AND r.occupancy_start <= $2 AND (r.occupancy_end IS NULL OR r.occupancy_end >= $2)`, [door, d]);
  const res = candidates.find((r) => nameKey(r.full_name) === key);
  if (!res || !isEmail(res.email)) return;
  if (await rateLimited(`login-resident:${res.id}`, 3, 60)) return;
  const token = randomToken(32);
  await tx(async (c) => {
    await q(c, `INSERT INTO login_tokens (token_hash, resident_id, expires_at) VALUES ($1,$2, now() + ($3 || ' minutes')::interval)`, [sha256(token), res.id, String(config.loginLinkMinutes)]);
    const link = `${config.baseUrl}/auth/confirm#${token}`;
    await enqueue(c, {
      kind: 'login', to: res.email, residentId: res.id, subject: 'קישור כניסה לאתר ועד הבית',
      text: `שלום ${res.full_name},\n\nהתבקשה כניסה לאתר ועד הבית (דירה ${res.number}).\nלכניסה יש לפתוח את הקישור וללחוץ על "כניסה לחשבון":\n${link}\n\nהקישור תקף ל-${config.loginLinkMinutes} דקות ולשימוש אחד בלבד.\nאם לא ביקשתם להיכנס – אפשר להתעלם מהודעה זו.\n\nועד הבית`,
    });
    await audit(c, { type: 'resident', id: res.id }, 'login.link_requested', 'resident', res.id, {});
  });
}

/** Consumes a link token exactly once (the confirmation step is a POST, so link scanners don't burn it). */
export async function consumeLoginToken(token: string): Promise<number | null> {
  if (!token || token.length < 20) return null;
  const r = await one(pool, `UPDATE login_tokens t SET used_at=now() FROM residents r JOIN apartments a ON a.id=r.apartment_id
      WHERE t.token_hash=$1 AND t.used_at IS NULL AND t.expires_at > now() AND r.id=t.resident_id
      AND a.archived_at IS NULL AND (r.occupancy_end IS NULL OR r.occupancy_end >= $2) RETURNING t.resident_id`, [sha256(token), today()]);
  return r?.resident_id ?? null;
}

export async function createSession(userType: 'admin' | 'resident', userId: number): Promise<{ token: string }> {
  const token = randomToken(32);
  const maxMin = userType === 'admin' ? config.adminMaxHours * 60 : config.residentMaxMinutes;
  await q(pool, `INSERT INTO sessions (token_hash, user_type, user_id, csrf_token, expires_at) VALUES ($1,$2,$3,$4, now() + ($5 || ' minutes')::interval)`,
    [sha256(token), userType, userId, randomToken(24), String(maxMin)]);
  await audit(pool, { type: userType, id: userId }, 'session.start', userType, userId, {});
  return { token };
}

export async function loadSession(token: string | undefined): Promise<Session | null> {
  if (!token) return null;
  const s = await one(pool, `SELECT * FROM sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at > now()`, [sha256(token)]);
  if (!s) return null;
  const idle = s.user_type === 'admin' ? config.adminIdleMinutes : config.residentIdleMinutes;
  if (Date.now() - new Date(s.last_seen_at).getTime() > idle * 60000) {
    await q(pool, 'UPDATE sessions SET revoked_at=now() WHERE id=$1', [s.id]);
    return null;
  }
  let name = '', apartmentId: number | undefined;
  if (s.user_type === 'admin') {
    const a = await one(pool, 'SELECT name FROM admins WHERE id=$1 AND disabled_at IS NULL', [s.user_id]);
    if (!a) return null;
    name = a.name;
  } else {
    // Access is re-checked on every request: moving out or archiving revokes it immediately.
    const r = await one(pool, `SELECT r.full_name, r.apartment_id FROM residents r JOIN apartments a ON a.id=r.apartment_id
        WHERE r.id=$1 AND a.archived_at IS NULL AND r.occupancy_start <= $2 AND (r.occupancy_end IS NULL OR r.occupancy_end >= $2)`, [s.user_id, today()]);
    if (!r) { await q(pool, 'UPDATE sessions SET revoked_at=now() WHERE id=$1', [s.id]); return null; }
    name = r.full_name; apartmentId = r.apartment_id;
  }
  await q(pool, 'UPDATE sessions SET last_seen_at=now() WHERE id=$1', [s.id]);
  return { id: s.id, userType: s.user_type, userId: s.user_id, csrf: s.csrf_token, apartmentId, name, expiresAt: s.expires_at, idleMinutes: idle };
}

export async function revokeSession(token: string | undefined) {
  if (!token) return;
  await q(pool, 'UPDATE sessions SET revoked_at=now() WHERE token_hash=$1 AND revoked_at IS NULL', [sha256(token)]);
}
export async function revokeResidentSessions(residentId: number) {
  await q(pool, `UPDATE sessions SET revoked_at=now() WHERE user_type='resident' AND user_id=$1 AND revoked_at IS NULL`, [residentId]);
}

export async function adminLogin(email: string, password: string, ip: string): Promise<number | null> {
  if (await rateLimited(`admin-ip:${ip}`, 10, 15)) return null;
  if (await rateLimited(`admin-email:${String(email).toLowerCase()}`, 8, 15)) return null;
  const a = await one(pool, 'SELECT * FROM admins WHERE email=$1 AND disabled_at IS NULL', [String(email || '').trim().toLowerCase()]);
  if (!a) { verifyPassword(password || 'x', 'scrypt$AAAAAAAAAAAAAAAAAAAAAA==$' + 'A'.repeat(86) + '=='); return null; } // equalise timing
  return verifyPassword(password || '', a.password_hash) ? a.id : null;
}
