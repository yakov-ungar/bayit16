// Visits every main page at phone/tablet/desktop widths and fails if anything scrolls sideways.
// Usage: node scripts/check-responsive.cjs [baseUrl] [adminEmail] [adminPassword] [screenshotDir]
const { chromium, devices } = require('playwright');
const [base = 'http://localhost:3000', email = 'a0533185626@gmail.com', pw = '12345678', shots = ''] = process.argv.slice(2);
const ADMIN = ['/admin', '/admin/debts', '/admin/debt', '/admin/apartments/3/debt', '/admin/apartments', '/admin/apartments/4', '/admin/apartments/3/pay?amount=250', '/admin/imports', '/admin/imports/1', '/admin/import-rows/1',
  '/admin/assessments', '/admin/receipts', '/admin/expenses', '/admin/reminders', '/admin/exports', '/admin/tickets', '/admin/tickets/1', '/admin/polls', '/admin/polls/1',
  '/admin/documents', '/admin/settings', '/admin/audit', '/admin/dev-mailbox'];
const PUBLIC = ['/login', '/admin/login'];
const SIZES = [['iphone-se', { viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 }], ['iphone-13', devices['iPhone 13']],
  ['tablet', { viewport: { width: 768, height: 1024 } }], ['desktop', { viewport: { width: 1366, height: 900 } }]];
(async () => {
  const b = await chromium.launch();
  let bad = 0;
  for (const [name, opts] of SIZES) {
    const ctx = await b.newContext({ ...opts, locale: 'he-IL' });
    const p = await ctx.newPage();
    const errors = [];
    p.on('pageerror', (e) => errors.push(String(e)));
    p.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    for (const u of PUBLIC) await check(p, u);
    await p.goto(base + '/admin/login');
    await p.fill('input[name=email]', email); await p.fill('input[name=password]', pw);
    await Promise.all([p.waitForNavigation(), p.click('button.primary')]);
    for (const u of ADMIN) await check(p, u);
    if (errors.length) { console.log(`  ${name}: console errors`, errors.slice(0, 5)); bad++; }
    await ctx.close();
    async function check(page, u) {
      const r = await page.goto(base + u);
      const o = await page.evaluate(() => {
        const w = document.documentElement.clientWidth;
        const off = [...document.querySelectorAll('body *')].filter((el) => { const r = el.getBoundingClientRect(); return r.width && (r.right > w + 1 || r.left < -1) && getComputedStyle(el).position !== 'fixed' && !el.closest('.section-nav,.filters,.sidebar,.sr-only,thead,.menu-body,.skip'); })
          .slice(0, 3).map((el) => `${el.tagName.toLowerCase()}.${el.className}`.slice(0, 60));
        return { scroll: document.documentElement.scrollWidth - w, off };
      });
      const ok = r.status() < 400 && o.scroll <= 0 && !o.off.length;
      if (!ok) { bad++; console.log(`  ✗ ${name} ${u} status=${r.status()} overflow=${o.scroll}px`, o.off); }
      if (shots && ['iphone-13', 'desktop'].includes(name) && ['/admin', '/admin/apartments/4', '/admin/imports/1', '/login', '/admin/apartments/3/pay?amount=250', '/admin/reminders'].includes(u))
        await page.screenshot({ path: `${shots}/${name}-${u.replace(/[^a-z0-9]+/gi, '_')}.png`, fullPage: true });
    }
    console.log(`${name}: checked ${PUBLIC.length + ADMIN.length} pages`);
  }
  await b.close();
  console.log(bad ? `FAILED (${bad})` : 'ALL PAGES FIT – no horizontal scrolling');
  process.exit(bad ? 1 : 0);
})();
