import fs from 'node:fs';
import path from 'node:path';

// Minimal .env loader (no dependency). Real environment variables win.
const envFile = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
}

const env = process.env;
export type AppMode = 'production' | 'development' | 'demo' | 'test';

export const config = {
  assistantReadToken: env.ASSISTANT_READ_TOKEN || '',
  mode: (env.APP_MODE || 'development') as AppMode,
  port: Number(env.PORT || 3000),
  databaseUrl: env.DATABASE_URL || 'postgres://localhost:5432/bayit16',
  baseUrl: (env.BASE_URL || 'http://localhost:3000').replace(/\/$/, ''),
  storageDir: path.resolve(env.STORAGE_DIR || './storage'),
  maxUploadBytes: Number(env.MAX_UPLOAD_MB || 10) * 1024 * 1024,
  mailMode: (env.MAIL_MODE || 'devbox') as 'smtp' | 'devbox',
  smtpUrl: env.SMTP_URL || '',
  mailFrom: env.MAIL_FROM || 'ועד בית 16 <no-reply@example.invalid>',
  mailMaxPerMinute: Number(env.MAIL_MAX_PER_MINUTE || 20),
  demoToday: env.DEMO_TODAY || '',
  trustProxy: env.TRUST_PROXY === '1',
  residentIdleMinutes: Number(env.RESIDENT_IDLE_MINUTES || 5),
  residentMaxMinutes: Number(env.RESIDENT_MAX_MINUTES || 30),
  adminIdleMinutes: Number(env.ADMIN_IDLE_MINUTES || 30),
  adminMaxHours: Number(env.ADMIN_MAX_HOURS || 12),
  loginLinkMinutes: Number(env.LOGIN_LINK_MINUTES || 15),
};

export const isProd = () => config.mode === 'production';
export const isDemo = () => config.mode === 'demo';
/** Dev mailbox and clock override are never available in production. */
export const devToolsEnabled = () => config.mode !== 'production';
