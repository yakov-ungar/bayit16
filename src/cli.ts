import { pool, one } from './lib/db.js';
import { migrate } from './lib/migrate.js';
import { hashPassword } from './lib/passwords.js';
import readline from 'node:readline/promises';

const cmd = process.argv[2];
async function main() {
  if (cmd === 'migrate') { await migrate(pool); console.log('migrations up to date'); }
  else if (cmd === 'create-admin') {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const email = (process.env.ADMIN_EMAIL || await rl.question('Admin email: ')).trim().toLowerCase();
    const name = (process.env.ADMIN_NAME || await rl.question('Display name [ישראל]: ')).trim() || 'ישראל';
    let pw = process.env.ADMIN_PASSWORD || '';
    if (!pw) pw = await rl.question('Password (min 12 chars; run on a private terminal): ');
    rl.close();
    if (pw.length < 12) throw new Error('Password must be at least 12 characters');
    await migrate(pool, () => {});
    const r = await one(pool, `INSERT INTO admins (email, name, password_hash) VALUES ($1,$2,$3)
       ON CONFLICT (email) DO UPDATE SET password_hash=EXCLUDED.password_hash, name=EXCLUDED.name, disabled_at=NULL RETURNING id`, [email, name, hashPassword(pw)]);
    console.log(`admin #${r.id} ready: ${email}`);
  } else if (cmd === 'seed-demo') {
    const { seedDemo } = await import('./services/demo.js');
    await migrate(pool, () => {});
    await seedDemo();
  } else if (cmd === 'demo-admin') {
    const { upsertDemoAdmin, DEMO_ADMIN } = await import('./services/demo.js');
    await migrate(pool, () => {});
    await upsertDemoAdmin();
    console.log(`demo admin ready: ${DEMO_ADMIN.email} / ${DEMO_ADMIN.password} (old demo-admin@example.test disabled)`);
  } else if (cmd === 'import-check') {
    const { checkPdfFile } = await import('./importer/check.js');
    await checkPdfFile(process.argv[3]);
  } else {
    console.log('usage: tsx src/cli.ts migrate | create-admin | seed-demo | demo-admin | import-check <file.pdf>');
    process.exitCode = 1;
  }
}
main().catch((e) => { console.error(e.message || e); process.exitCode = 1; }).finally(() => pool.end());
