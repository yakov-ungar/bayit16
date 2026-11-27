import { createApp } from './web/app.js';
import { config, isProd } from './lib/config.js';
import { pool } from './lib/db.js';
import { migrate } from './lib/migrate.js';

if (isProd() && config.mailMode !== 'smtp') { console.error('Production requires MAIL_MODE=smtp'); process.exit(1); }
if (isProd() && !config.baseUrl.startsWith('https://')) { console.error('Production requires an https BASE_URL'); process.exit(1); }
await migrate(pool, (m) => console.log(m));
const server = createApp().listen(config.port, () => console.log(`בית 16 listening on :${config.port} (${config.mode})`));
const stop = () => server.close(() => pool.end().then(() => process.exit(0)));
process.on('SIGTERM', stop); process.on('SIGINT', stop);
