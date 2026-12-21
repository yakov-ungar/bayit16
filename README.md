# בית 16: building committee management

A Hebrew, right-to-left web app for the committee of יהודה המכבי 16, entrance ג׳, Ashdod. It covers:

- the apartment ledger, monthly dues, special assessments and debt plans
- automatic and manual collection, "not paid" reversals, receipts
- the תשלומט PDF import and reconciliation, expenses and Excel reports
- email reminders with a WhatsApp handoff
- kiosk-safe resident sign-in, polls, fault reports, ideas, documents and contacts

The app records and reconciles money that has already been paid. It has no checkout, does not debit bank accounts and never handles card details.

> Hebrew walkthrough for Israel: [`docs/מדריך-לישראל.md`](docs/מדריך-לישראל.md)

## Stack (and why)

| Part | Choice |
|---|---|
| Runtime | Node.js 22 + TypeScript, Express 4, server-rendered HTML. There is no front-end build step, and the small client script only handles kiosk idle logout and confirmations. |
| Database | PostgreSQL 16. Plain SQL migrations live in `migrations/`, and transactions, constraints and row locks protect every ledger action. |
| Money | Integer agorot (`BIGINT`) everywhere. |
| Dates | Business dates are `DATE` in **Asia/Jerusalem** (`src/lib/clock.ts`). Instants are `TIMESTAMPTZ`. Payment date, posting date, due date, collection period and settlement date are separate fields. |
| PDF import | `pdfjs-dist` gives layout-aware extraction with x/y coordinates. There is no OCR and no external service. |
| Receipts | `pdfkit` with the bundled DejaVu Sans font (license in `assets/fonts/`) and the Unicode bidi algorithm (`bidi-js`). |
| Excel | `exceljs`: real `.xlsx` files with RTL sheets, numeric money and date cells, and formula-injection protection. |
| Email | `nodemailer` SMTP adapter, plus a local test mailbox (`MAIL_MODE=devbox`) that is disabled in production. |
| Jobs | `src/worker.ts`. Each job is idempotent and catches up after downtime, and a Postgres advisory lock stops two workers from running a cycle at the same time. |
| Files | Private disk storage (`STORAGE_DIR`). The file type is detected from the content, and every download is authorized on the server. |

Running cost is one small VPS (about 1 vCPU and 1 GB of RAM) and an SMTP account. No paid gateway or WhatsApp API is needed.

## Quick start (development, fictional data)

```bash
cp .env.example .env          # then set DATABASE_URL; APP_MODE=demo for the demo dataset
npm install
npm run migrate
npm run seed:demo             # fictional building; demo admin: a0533185626@gmail.com / 12345678
npm run dev                   # http://localhost:3000
npm run worker:dev            # second terminal: dues, automatic collection, reminders, email
```

- **Test mailbox:** sign-in links and reminders appear at `/admin/dev-mailbox` when `MAIL_MODE=devbox`. Nothing leaves the machine.
- **Demo resident sign-in:** use the name `משה כץ`, the address `יהודה המכבי 16` and door `4`. Then open the link from the test mailbox in the same browser.
- **Demo mode:** `APP_MODE=demo` shows a banner on every page and stamps every receipt "הדגמה – אינה קבלה תקפה". You can pin "today" with `DEMO_TODAY`, which production ignores.

## Commands

| Command | Purpose |
|---|---|
| `npm run migrate` | Apply SQL migrations. The server and worker also run this on start. |
| `npm run seed:demo` | Load the fictional dataset into an **empty**, non-production database. |
| `npm run demo:admin` | Demo mode only: create or reset ישראל's demo admin (`a0533185626@gmail.com` / `12345678`, overridable with `DEMO_ADMIN_EMAIL` / `DEMO_ADMIN_PASSWORD`). It disables the old placeholder `demo-admin@example.test` account. |
| `npm run admin:create` | Create the first admin, or reset an admin password. Set `ADMIN_EMAIL`, `ADMIN_NAME` and `ADMIN_PASSWORD` (at least 12 characters), or answer the prompts on a private terminal. |
| `npm run dev` / `npm start` | Web server (dev with tsx / compiled). |
| `npm run worker:dev` / `npm run worker` | Background worker. `node dist/src/worker.js --once` runs a single cycle, for example from cron. |
| `npm test` | All tests. They need a Postgres database whose name contains `test`. The default is `postgres://postgres:postgres@localhost:5432/bayit16_test`; override it with `TEST_DATABASE_URL`. |
| `npm run build` | Compile to `dist/`. |
| `npm run import:check -- file.pdf` | Parse a provider report locally and print control totals only, never names. |
| `npm run backup` | Write a `pg_dump` and a storage tarball with checksums to `./backups/<timestamp>/`. |
| `npm run restore -- <folder> <db-url> <storage-dir>` | Restore into an **empty** database and storage directory. |
| `scripts/verify-restore.sh <db-url> <storage-dir>` | Check row counts, receipt numbering, allocation invariants and that every stored file exists. |

## Environment variables

See `.env.example`. These are safe examples. Real secrets go only in `.env` or the host's secret store, never in Git.

| Variable | Notes |
|---|---|
| `APP_MODE` | `production`, `development` or `demo`. Production refuses `devbox` mail and non-https `BASE_URL`, and ignores `DEMO_TODAY`. |
| `BASE_URL` | Public https URL, used in sign-in links. |
| `DATABASE_URL` | PostgreSQL connection string. |
| `STORAGE_DIR` | Private uploads (provider reports, invoices, ticket images, documents). Keep it outside the web root and back it up. |
| `MAIL_MODE`, `SMTP_URL`, `MAIL_FROM` | `SMTP_URL` is a secret. Use an app password. |
| `MAIL_MAX_PER_MINUTE` | Sending cap per worker cycle (default 20). Set it below your provider's limit; for example, Gmail allows about 500 messages a day on a personal account. |
| `TRUST_PROXY=1` | Set this behind a reverse proxy so rate limits see the real client IP. |
| `RESIDENT_IDLE_MINUTES` / `RESIDENT_MAX_MINUTES` | Kiosk session limits (defaults 5 / 30). |
| `ADMIN_IDLE_MINUTES` / `ADMIN_MAX_HOURS` | Admin session limits (defaults 30 / 12). |
| `LOGIN_LINK_MINUTES` | Lifetime of a sign-in link (default 15). |
| `MAX_UPLOAD_MB` | Upload limit (default 10). |

## Deployment (one building)

On a fresh Ubuntu 22.04+ or Debian 12 server whose domain already points at it (a DNS A record):

```bash
git clone https://github.com/yakov-ungar/bayit16 && cd bayit16
sudo bash scripts/server-setup.sh
```

The script:
1. Installs Docker.
2. Asks for the domain and the mode. **demo** uses fictional data and the test mailbox; **production** asks for SMTP details, with the input hidden.
3. Writes `.env` with a generated database password (permissions 600, never printed).
4. Allows ports 80 and 443 if ufw is already active. It never switches ufw on by itself.
5. Starts Postgres, web and worker. If nginx already serves ports 80/443 (other sites on the server), it adds an nginx site for this domain and a certbot certificate, leaving the other sites untouched. Otherwise it starts the bundled Caddy, which gets the certificate automatically.
6. Seeds the demo data or creates the admin.
7. Schedules a nightly backup (02:30) to `/var/backups/bayit16`, keeping 30. Copy those off the server, encrypted.

It is safe to re-run, and an existing `.env` is kept.

- **Update after a `git pull`:** `docker compose up -d --build`
- **Logs:** `docker compose logs -f web`
- **Restore:** `pg_restore` the `db.dump` into the `db` container and untar `storage.tgz` into the storage volume. Test this once a quarter.

You can also skip Docker: install Node 22 and Postgres 16, run `npm ci && npm run build`, then run `node dist/src/server.js` and `node dist/src/worker.js` under systemd behind any HTTPS proxy. In that case use `scripts/backup.sh`, `scripts/restore.sh` and `scripts/verify-restore.sh`, which were verified end to end on the demo data.

**Do not switch to production mode, connect real SMTP or load real residents until the project owner authorizes it.**

## Design, mobile and PWA

- **Mobile-first design**
  - Self-hosted Heebo font (OFL licence in `public/fonts/`).
  - Light and dark mode, following the device setting.
  - A slide-in menu plus a bottom tab bar on phones and tablets, and a fixed sidebar from 1024px up.
  - Space reserved for the phone's notch and home bar.
  - Inputs at 16px so iPhones don't zoom in, and buttons that lock while saving so nothing is submitted twice.
- **Tables become labelled cards** whenever their container is narrower than 860px, using a CSS container query with a viewport fallback. In `table()`, mark a column `'opt'` to hide it in card view.
- **Layout check:** `node scripts/check-responsive.cjs <baseUrl> <adminEmail> <password> [screenshotDir]` visits every admin page at 320px, iPhone 13, tablet and desktop. It fails if anything scrolls sideways. It needs Playwright (`npm i -D playwright`).
- **PWA**
  - `/manifest.webmanifest` declares RTL Hebrew, standalone display, shortcuts, and normal, maskable and Apple icons (`public/icons/`).
  - `/sw.js` is the service worker.
  - The sidebar shows an "התקנת האפליקציה" (install app) button when the browser offers installation.
- **The service worker caches only public design files** (CSS, JS, fonts, icons). Pages, receipts, files and exports always come from the network and are never stored on the device, because residents use shared computers. When offline, `public/offline.html` is shown.
- Logout also clears the site's storage (`Clear-Site-Data`), which removes the worker. It registers again on the next visit.
- Installing requires HTTPS; the sslip.io and nginx setup provides it.

## How the important rules are implemented

- **Ledger (`src/services/ledger.ts`)**
  - Charges, payments, allocations, debt plans, plan installments and receipts are separate tables.
  - Allocations are never deleted: a reversal records when, why and who.
  - Every write for an apartment takes a row lock on that apartment. Over-allocation is rejected in code and checked again by `verify-restore.sh`.
  - Balances can be computed **as of** any date, using the `posted_on`, `reversed_on`, `canceled_on` and `voided_on` dates.
- **Collection modes (`src/services/billing.ts`)**
  - Monthly dues are unique per apartment and month, even after they are voided.
  - For automatic collection, each month gets a payment with the external key `auto:<apartment>:<yyyy-mm>`. Its amount is that month's dues plus the plan installment scheduled that month, capped at the remaining principal.
  - That key is never reused, so a payment marked **לא שולם** (not paid) is never silently recreated. A genuine replacement is a new payment with `replaces_payment_id`, and its receipt points to the canceled one.
- **Debt plans**
  - A plan links existing charges, so the principal is never duplicated. Historical debt is entered first as a documented opening balance.
  - The last installment is capped at the remaining principal.
  - Only installments that are already due count as overdue.
  - The **Katz acceptance case** runs as an automated test (`test/ledger.test.ts`).
- **Receipts**
  - Numbers are sequential and allocated inside the payment's transaction, from a locked counter.
  - Each receipt stores an immutable JSON snapshot. A reprint keeps the same number, and cancellation keeps the receipt with its reason.
  - Until **"הנוסח והמספור אושרו"** (wording and numbering approved) is ticked in Settings, every receipt carries a "pending accountant approval" banner. The system does not claim certification.
- **Kiosk sign-in (`src/services/auth.ts`)**
  - The resident enters full name, building address and door number. The response is identical whether or not the details match, and a link is sent only to the email Israel registered.
  - Requests are rate-limited per IP and per resident.
  - Tokens are 256-bit random values stored as SHA-256 hashes. They are single-use and expire after 15 minutes.
  - The token travels in the URL fragment and is consumed only by a POST from a confirmation page, so email link scanners cannot use it up.
  - Sessions use a browser-session cookie with server-side idle and absolute expiry, and have an "יציאה" (sign out) button and an idle countdown.
  - Pages are sent with `Cache-Control: no-store`, a `pageshow` reload guard and `Clear-Site-Data` on logout, so Back cannot show financial pages after sign-out. The login form uses `autocomplete=off`.
- **Authorization**
  - Every resident query is scoped to the session's apartment on the server.
  - Files are authorized according to what they are attached to.
  - Invoices and raw provider reports are visible only to the admin.
- **Import (`src/importer/tashlumet.ts`, `src/services/imports.ts`)**: see the next section.
- **Reminders (`src/services/reminders.ts`)**
  - Reminders are scheduled once a day after the configured hour, Jerusalem time. Each apartment gets at most one per day (`UNIQUE`), the outbox deduplicates messages, and the repeat interval and maximum count are configurable.
  - The overdue amount is checked again right before sending, and the message is suppressed if it has been paid.
  - Future plan installments are excluded.
  - Failed sends retry with backoff, and every message is stored as a snapshot.
  - WhatsApp opens `wa.me` with the exact saved text. It is logged as "chat opened", never as "delivered".

## The תשלומט importer

- The parser is versioned: `PARSER_VERSION = 'tashlumet-access-v1'`.
- Fragments are grouped into lines by page and y position. Columns come from header anchors, and each value is assigned to a column by its x-centre, with type constraints for dates, digits, amounts, currency and flags.
- It handles:
  - a date printed once for a group, carried forward within its section only
  - blank optional cells
  - leading zeros
  - two-digit years (00–79 become 20xx)
  - `ש"ח` and `דולר` currencies, and signed amounts
  - two-line headers and repeated headers on later pages
- The addressee block and the building subject line are stored separately and are **never** used as an apartment.
- An end date for a standing order is not treated as a payment date.
- Account numbers are masked. Only the last four card digits are kept, and card expiry is dropped. Neither is used as proof of identity.
- Errors are reported with actionable states: not a PDF, scanned or textless, unrecognized layout, missing headers, unknown section, or subtotal, total or net mismatch.
- Matching works in two separate steps:
  1. **Payer to apartment:** a confirmed alias or an exact resident name gives a clear match. A partial name or surname is only a candidate.
  2. **Row to money:**
     - It first looks for an existing automatic or manual payment with the same amount and a nearby date. Linking to it adds no income and no receipt.
     - A payment previously marked "not paid" is offered only as an explicit replacement.
     - New money is proposed only against dues and plan installments that are already due. Special charges need an explicit description or a manual choice, and any surplus is held as credit.
- Bulk confirmation includes only clear rows. Canceled or returned rows, possible duplicates, rows in other currencies and rows with layout doubts are excluded.
- Duplicate and crash protection:
  - An exact re-upload is rejected by its SHA-256.
  - Overlapping reports raise a warning, and equal-looking rows across reports go to **collision review** rather than global de-duplication.
  - Each row posts in its own transaction under a stable external key (`import:<sha>:<row_key>`). A unique index stops one payment from being linked twice, and a row-level lock handles concurrent confirmations.
- Settlement lines are stored with signed amounts, both currencies and the ILS value. Only the ILS value is summed. Card-row fees are shown for information and are never deducted twice or taken off a resident's credit.

## Tests (current run: 20 passed, 1 skipped by design)

| File | What it covers |
|---|---|
| `test/ledger.test.ts` | The Katz case end to end (plan, automatic ₪200, ₪900 left / ₪0 overdue, reversal giving ₪1,000 / ₪200 overdue with the receipt canceled, no silent recreation, explicit replacement, catch-up after downtime, completion, month 11 collecting only ₪100). Also manual collection, partial payments, prepaid credit, special assessments, allocation guards, and concurrent receipt numbering. |
| `test/import.test.ts` | A fictional report generated with the sample's geometry and controls: ₪1,160, ₪1,450, ₪2,610, ₪73.11 in deductions, ₪2,536.89 net, 12 rows, grouped dates, end date, USD lines and masking. Also multi-page reports with repeated headers, canceled and returned rows, wrong totals, unknown sections, non-PDF and scanned files, linking to an existing automatic payment without new income or receipt, a ₪350 row never auto-assigned to the elevator charge, an explicit split that closes the assessment, aliases, concurrent confirmation, re-upload, overlap and collisions, a return that reverses the original and its receipt, an interrupted confirmation, and the "not paid" then report then explicit replacement path. |
| `test/http.test.ts` | Kiosk sign-in with identical acknowledgements, scanner-safe links, reused and expired links, CSRF, rate limits, two residents of one apartment, logout and Back, idle expiry, move-out, residents blocked from admin, cross-apartment receipt, ticket and file access, ticket with image through admin response to resident status, the idea path, a vote race, frozen poll options, document and expense CRUD, and Excel download. |
| `test/reminders-reports.test.ts` | Katz reminder eligibility, grace period, send hour, reruns, repeat and maximum count, failed email retry, suppression after payment, the exact WhatsApp text, template rendering, Excel totals across a month boundary, formula injection, and persistence after a restart. |

The **private sample** test is skipped unless you point it at the file:
`PRIVATE_SAMPLE_PDF=/secure/path/מזוכים.pdf npm test`. It asserts the control totals only. It was run locally against the supplied PDF and passed: 12 rows, ₪1,160 / ₪1,450 / ₪2,610, net ₪2,536.89, settlement on 04/11/2026, and the end date 20/06/2028 kept separate from the payment date.

## Private data handling

The real provider report contains real names and financial identifiers.

- It must not be committed or put in a public location. `.gitignore` excludes `*.pdf` (except fixtures), `storage/`, `backups/`, `private/` and `.env`.
- Automated tests and demo data use invented names only, with `example.test` emails.
- An uploaded report is stored privately, only the admin can open it, and every view is audited.

## Real-world inputs still needed (all configurable, all exercised with fictional data)

1. **Apartment roster and opening balances:** apartment numbers, families, residents with emails and phones, and the documented historical debts.
2. **Payer aliases:** who pays under another name (a relative, a different surname). Add them on the apartment page or from an import row.
3. **Receipt issuer details:** name, ID or business number, address and footer wording, plus an accountant's approval of the wording and numbering. Until then every receipt shows the "pending approval" banner.
4. **Email configuration:** the SMTP account, sender address and daily sending limit.
5. **More provider samples:** a report with a **return or cancellation** row, one with a **special charge description** (for example an elevator payment), a multi-page report, and any other report version. The parser handles these layouts in synthetic tests, but the exact cell values (for example how "בוטל" or "חזר" are printed) still need confirming against real files.
6. **The fee in the sample report:** the sample collects ₪220 and ₪170 per apartment, while the examples above use ₪100. Real tariffs per apartment need to be entered.

## Contreal read-only integration

Set `ASSISTANT_READ_TOKEN` in the deployment's protected `.env` to a dedicated random value (for example, generate it on the server with `openssl rand -hex 32`). Restart the web service with the updated environment. The routes are disabled without a token of at least 32 characters.

In Contreal, save the token to its Secrets Vault and configure these HTTPS GET requests with the header `Authorization: Bearer <token>`.

| Path | Result |
|---|---|
| `/api/debts?month=2026-12` | Apartments with all or part of the selected month's dues outstanding. Each item has `apartmentNumber`, `dueDate`, `dueAgorot`, `paidAgorot`, and `remainingAgorot`. |
| `/api/pending-invoices?month=2026-12` | Unpaid supplier commitments due in the selected month. Each item has `supplier`, `category`, `dueDate`, and `amountAgorot`. |

Omit `month` for the current month in Jerusalem. Both responses include `month`, `asOf`, `currency` (ILS), and an `items` array. Divide agorot by 100 to display shekels. This token authorizes only these reads. Rotate it by updating the deployment environment and Contreal's vault.
