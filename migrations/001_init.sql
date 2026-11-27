-- בית 16 – initial schema. Money is stored as integer agorot (BIGINT). Business dates are DATE
-- values in Asia/Jerusalem; instants are TIMESTAMPTZ.

CREATE TABLE building (
  id                 INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  name               TEXT NOT NULL DEFAULT 'בית 16',
  street             TEXT NOT NULL DEFAULT 'יהודה המכבי',
  house_number       TEXT NOT NULL DEFAULT '16',
  entrance           TEXT NOT NULL DEFAULT 'ג',
  city               TEXT NOT NULL DEFAULT 'אשדוד',
  committee_name     TEXT NOT NULL DEFAULT 'ועד הבית יהודה המכבי 16 כניסה ג׳',
  admin_name         TEXT NOT NULL DEFAULT 'ישראל',
  admin_phone        TEXT,
  issuer_name        TEXT,                 -- name printed as the receipt issuer
  issuer_id          TEXT,                 -- תעודת זהות / מספר עוסק – to be confirmed with an accountant
  issuer_address     TEXT,
  receipt_footer     TEXT,                 -- accountant-approved wording
  receipts_live      BOOLEAN NOT NULL DEFAULT FALSE, -- false = receipts carry a "not yet approved" banner
  default_fee        BIGINT NOT NULL DEFAULT 10000 CHECK (default_fee >= 0),
  default_due_day    INT NOT NULL DEFAULT 10 CHECK (default_due_day BETWEEN 1 AND 28),
  default_mode       TEXT NOT NULL DEFAULT 'manual' CHECK (default_mode IN ('manual','automatic')),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO building (id) VALUES (1);

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value JSONB NOT NULL
);

CREATE TABLE counters (
  name  TEXT PRIMARY KEY,
  value BIGINT NOT NULL
);
INSERT INTO counters (name, value) VALUES ('receipt', 1000);

CREATE TABLE admins (
  id             SERIAL PRIMARY KEY,
  email          TEXT NOT NULL UNIQUE,
  name           TEXT NOT NULL,
  password_hash  TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  disabled_at    TIMESTAMPTZ
);

CREATE TABLE apartments (
  id             SERIAL PRIMARY KEY,
  number         TEXT NOT NULL,
  floor          TEXT,
  family_name    TEXT NOT NULL,
  billing_start  DATE NOT NULL,            -- first month (day 1) for which monthly dues are generated
  notes          TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  archived_at    TIMESTAMPTZ
);
CREATE UNIQUE INDEX apartments_number_active ON apartments (number) WHERE archived_at IS NULL;

-- Effective-dated billing terms. Terms for month M = row with the latest effective_month <= M.
CREATE TABLE apartment_terms (
  id               SERIAL PRIMARY KEY,
  apartment_id     INT NOT NULL REFERENCES apartments(id),
  effective_month  DATE NOT NULL CHECK (EXTRACT(DAY FROM effective_month) = 1),
  monthly_fee      BIGINT NOT NULL CHECK (monthly_fee >= 0),
  due_day          INT NOT NULL CHECK (due_day BETWEEN 1 AND 28),
  collection_mode  TEXT NOT NULL CHECK (collection_mode IN ('manual','automatic')),
  created_by       INT REFERENCES admins(id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (apartment_id, effective_month)
);

CREATE TABLE residents (
  id                 SERIAL PRIMARY KEY,
  apartment_id       INT NOT NULL REFERENCES apartments(id),
  full_name          TEXT NOT NULL,
  email              TEXT,
  phone              TEXT,
  receive_reminders  BOOLEAN NOT NULL DEFAULT TRUE,
  occupancy_start    DATE NOT NULL,
  occupancy_end      DATE,                 -- access ends after this date
  history_from       DATE,                 -- NULL = may see the apartment's full history
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX residents_apartment ON residents (apartment_id);

CREATE TABLE special_assessments (
  id          SERIAL PRIMARY KEY,
  title       TEXT NOT NULL,
  purpose     TEXT NOT NULL,
  amount      BIGINT NOT NULL CHECK (amount > 0),
  due_date    DATE NOT NULL,
  created_by  INT REFERENCES admins(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE charges (
  id             SERIAL PRIMARY KEY,
  apartment_id   INT NOT NULL REFERENCES apartments(id),
  kind           TEXT NOT NULL CHECK (kind IN ('dues','special','opening','other')),
  period         DATE,                     -- for dues: first day of the month
  description    TEXT NOT NULL,
  amount         BIGINT NOT NULL CHECK (amount > 0),
  due_date       DATE NOT NULL,
  posted_on      DATE NOT NULL,
  assessment_id  INT REFERENCES special_assessments(id),
  notes          TEXT,                     -- e.g. documentation for an opening balance
  created_by     INT REFERENCES admins(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  voided_at      TIMESTAMPTZ,
  voided_on      DATE,
  voided_by      INT REFERENCES admins(id),
  void_reason    TEXT,
  CHECK (kind <> 'dues' OR period IS NOT NULL)
);
-- Monthly dues are generated once per apartment and month, even if later voided.
CREATE UNIQUE INDEX charges_dues_once ON charges (apartment_id, period) WHERE kind = 'dues';
CREATE UNIQUE INDEX charges_assessment_once ON charges (assessment_id, apartment_id) WHERE assessment_id IS NOT NULL;
CREATE INDEX charges_apartment ON charges (apartment_id);

CREATE TABLE debt_plans (
  id                  SERIAL PRIMARY KEY,
  apartment_id        INT NOT NULL REFERENCES apartments(id),
  title               TEXT NOT NULL,
  original_principal  BIGINT NOT NULL CHECK (original_principal > 0),
  installment_amount  BIGINT NOT NULL CHECK (installment_amount > 0),
  installments_count  INT NOT NULL CHECK (installments_count > 0),
  first_due           DATE NOT NULL,
  collection_mode     TEXT NOT NULL CHECK (collection_mode IN ('manual','automatic')),
  notes               TEXT,
  created_by          INT REFERENCES admins(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_on          DATE NOT NULL,
  canceled_at         TIMESTAMPTZ,
  canceled_on         DATE,
  cancel_reason       TEXT
);
CREATE TABLE debt_plan_charges (
  plan_id    INT NOT NULL REFERENCES debt_plans(id),
  charge_id  INT NOT NULL REFERENCES charges(id),
  PRIMARY KEY (plan_id, charge_id)
);
CREATE TABLE debt_plan_installments (
  id        SERIAL PRIMARY KEY,
  plan_id   INT NOT NULL REFERENCES debt_plans(id),
  seq       INT NOT NULL,
  due_date  DATE NOT NULL,
  amount    BIGINT NOT NULL CHECK (amount > 0),
  UNIQUE (plan_id, seq)
);

CREATE TABLE files (
  id             SERIAL PRIMARY KEY,
  storage_key    TEXT NOT NULL UNIQUE,
  original_name  TEXT NOT NULL,
  mime           TEXT NOT NULL,
  size_bytes     INT NOT NULL,
  sha256         TEXT NOT NULL,
  purpose        TEXT NOT NULL CHECK (purpose IN ('ticket','document','expense','import')),
  uploaded_by_admin     INT REFERENCES admins(id),
  uploaded_by_resident  INT REFERENCES residents(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE import_batches (
  id              SERIAL PRIMARY KEY,
  provider        TEXT NOT NULL,
  parser_version  TEXT NOT NULL,
  file_id         INT NOT NULL REFERENCES files(id),
  file_sha256     TEXT NOT NULL UNIQUE,
  status          TEXT NOT NULL CHECK (status IN ('staged','error','completed')),
  period_from     DATE,
  period_to       DATE,
  summary         JSONB NOT NULL DEFAULT '{}',
  discrepancies   JSONB NOT NULL DEFAULT '[]',
  error           TEXT,
  uploaded_by     INT REFERENCES admins(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at    TIMESTAMPTZ
);

CREATE TABLE payer_aliases (
  id            SERIAL PRIMARY KEY,
  apartment_id  INT NOT NULL REFERENCES apartments(id),
  alias         TEXT NOT NULL,
  alias_norm    TEXT NOT NULL,
  note          TEXT,
  confirmed_by  INT REFERENCES admins(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  removed_at    TIMESTAMPTZ
);
CREATE UNIQUE INDEX payer_aliases_active ON payer_aliases (alias_norm) WHERE removed_at IS NULL;

CREATE TABLE payments (
  id                  SERIAL PRIMARY KEY,
  apartment_id        INT NOT NULL REFERENCES apartments(id),
  amount              BIGINT NOT NULL CHECK (amount > 0),
  payment_date        DATE NOT NULL,
  posted_on           DATE NOT NULL,
  method              TEXT NOT NULL CHECK (method IN ('standing_order','credit_card','bank_transfer','cash','check','other')),
  source              TEXT NOT NULL CHECK (source IN ('automatic','manual','import')),
  external_key        TEXT UNIQUE,         -- e.g. auto:<apartment>:<yyyy-mm>; never reused, even after cancellation
  payer_name          TEXT,
  reference           TEXT,
  note                TEXT,
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','canceled')),
  canceled_at         TIMESTAMPTZ,
  canceled_on         DATE,
  canceled_by         INT REFERENCES admins(id),
  cancel_reason       TEXT,
  replaces_payment_id INT REFERENCES payments(id),
  created_by          INT REFERENCES admins(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX payments_apartment ON payments (apartment_id);

CREATE TABLE allocations (
  id             SERIAL PRIMARY KEY,
  payment_id     INT NOT NULL REFERENCES payments(id),
  charge_id      INT NOT NULL REFERENCES charges(id),
  amount         BIGINT NOT NULL CHECK (amount > 0),
  posted_on      DATE NOT NULL,
  note           TEXT,
  created_by     INT REFERENCES admins(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  reversed_at    TIMESTAMPTZ,
  reversed_on    DATE,
  reversed_by    INT REFERENCES admins(id),
  reverse_reason TEXT
);
CREATE INDEX allocations_payment ON allocations (payment_id);
CREATE INDEX allocations_charge ON allocations (charge_id);

CREATE TABLE receipts (
  id                   SERIAL PRIMARY KEY,
  number               BIGINT NOT NULL UNIQUE,
  payment_id           INT NOT NULL UNIQUE REFERENCES payments(id),
  issued_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  snapshot             JSONB NOT NULL,
  is_demo              BOOLEAN NOT NULL DEFAULT FALSE,
  replaces_receipt_id  INT REFERENCES receipts(id),
  canceled_at          TIMESTAMPTZ,
  canceled_by          INT REFERENCES admins(id),
  cancel_reason        TEXT
);

CREATE TABLE import_rows (
  id                 SERIAL PRIMARY KEY,
  batch_id           INT NOT NULL REFERENCES import_batches(id),
  row_key            TEXT NOT NULL,          -- stable provenance: section/page/line
  section            TEXT NOT NULL CHECK (section IN ('bank','credit')),
  page               INT NOT NULL,
  line_y             NUMERIC NOT NULL,
  payer_name         TEXT,
  payer_norm         TEXT,
  payment_date       DATE,
  date_inferred      BOOLEAN NOT NULL DEFAULT FALSE,
  end_date           DATE,
  amount             BIGINT,
  currency           TEXT,
  amount_ils         BIGINT,
  fee                BIGINT,
  purpose            TEXT,
  account_masked     TEXT,
  is_canceled        BOOLEAN NOT NULL DEFAULT FALSE,
  is_returned        BOOLEAN NOT NULL DEFAULT FALSE,
  return_reason      TEXT,
  cells              JSONB NOT NULL,          -- sanitized cell text (identifiers masked)
  warnings           JSONB NOT NULL DEFAULT '[]',
  status             TEXT NOT NULL DEFAULT 'staged'
                     CHECK (status IN ('staged','deferred','linked','posted','reversed','skipped')),
  apartment_id       INT REFERENCES apartments(id),
  match_kind         TEXT,                     -- clear / ambiguous / unmatched
  match_evidence     JSONB NOT NULL DEFAULT '[]',
  proposal           JSONB NOT NULL DEFAULT '{}',
  collision_row_ids  INT[] NOT NULL DEFAULT '{}',
  payment_id         INT REFERENCES payments(id),
  decision_note      TEXT,
  decided_by         INT REFERENCES admins(id),
  decided_at         TIMESTAMPTZ,
  UNIQUE (batch_id, row_key)
);
-- One report row confirms at most one payment, and a payment is confirmed by at most one row.
CREATE UNIQUE INDEX import_rows_payment_once ON import_rows (payment_id) WHERE payment_id IS NOT NULL AND status IN ('linked','posted');

CREATE TABLE import_settlement_lines (
  id           SERIAL PRIMARY KEY,
  batch_id     INT NOT NULL REFERENCES import_batches(id),
  row_key      TEXT NOT NULL,
  line_date    DATE,
  description  TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('gross','deduction','other')),
  amount       NUMERIC(14,2) NOT NULL,    -- signed, in original currency
  currency     TEXT NOT NULL,
  amount_ils   BIGINT NOT NULL,           -- signed agorot
  UNIQUE (batch_id, row_key)
);

CREATE TABLE expenses (
  id            SERIAL PRIMARY KEY,
  expense_date  DATE NOT NULL,
  supplier      TEXT NOT NULL,
  category      TEXT NOT NULL,
  description   TEXT,
  amount        BIGINT NOT NULL CHECK (amount > 0),
  invoice_file_id INT REFERENCES files(id),
  created_by    INT REFERENCES admins(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  archived_at   TIMESTAMPTZ
);

CREATE TABLE reminders (
  id              SERIAL PRIMARY KEY,
  apartment_id    INT NOT NULL REFERENCES apartments(id),
  scheduled_for   DATE NOT NULL,
  overdue_amount  BIGINT NOT NULL,
  subject         TEXT NOT NULL,
  body            TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (apartment_id, scheduled_for)
);

CREATE TABLE email_outbox (
  id               SERIAL PRIMARY KEY,
  kind             TEXT NOT NULL CHECK (kind IN ('login','reminder','other')),
  to_email         TEXT NOT NULL,
  subject          TEXT NOT NULL,
  body_text        TEXT NOT NULL,
  resident_id      INT REFERENCES residents(id),
  reminder_id      INT REFERENCES reminders(id),
  dedupe_key       TEXT UNIQUE,
  status           TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','sent','failed','suppressed')),
  attempts         INT NOT NULL DEFAULT 0,
  next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error       TEXT,
  sent_at          TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX email_outbox_due ON email_outbox (status, next_attempt_at);

CREATE TABLE whatsapp_handoffs (
  id           SERIAL PRIMARY KEY,
  reminder_id  INT REFERENCES reminders(id),
  resident_id  INT NOT NULL REFERENCES residents(id),
  phone        TEXT NOT NULL,
  message      TEXT NOT NULL,
  opened_by    INT REFERENCES admins(id),
  opened_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE dev_mailbox (
  id          SERIAL PRIMARY KEY,
  to_email    TEXT NOT NULL,
  subject     TEXT NOT NULL,
  body_text   TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE login_tokens (
  id           SERIAL PRIMARY KEY,
  token_hash   TEXT NOT NULL UNIQUE,
  resident_id  INT NOT NULL REFERENCES residents(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at   TIMESTAMPTZ NOT NULL,
  used_at      TIMESTAMPTZ
);

CREATE TABLE sessions (
  id            SERIAL PRIMARY KEY,
  token_hash    TEXT NOT NULL UNIQUE,
  user_type     TEXT NOT NULL CHECK (user_type IN ('admin','resident')),
  user_id       INT NOT NULL,
  csrf_token    TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  revoked_at    TIMESTAMPTZ
);

CREATE TABLE rate_events (
  id      BIGSERIAL PRIMARY KEY,
  bucket  TEXT NOT NULL,
  at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX rate_events_bucket ON rate_events (bucket, at);

CREATE TABLE polls (
  id           SERIAL PRIMARY KEY,
  question     TEXT NOT NULL,
  description  TEXT,
  deadline     TIMESTAMPTZ NOT NULL,
  status       TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','open','closed')),
  created_by   INT REFERENCES admins(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE poll_options (
  id       SERIAL PRIMARY KEY,
  poll_id  INT NOT NULL REFERENCES polls(id),
  label    TEXT NOT NULL,
  sort     INT NOT NULL DEFAULT 0
);
CREATE TABLE votes (
  id            SERIAL PRIMARY KEY,
  poll_id       INT NOT NULL REFERENCES polls(id),
  option_id     INT NOT NULL REFERENCES poll_options(id),
  apartment_id  INT NOT NULL REFERENCES apartments(id),
  resident_id   INT NOT NULL REFERENCES residents(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (poll_id, apartment_id)
);

CREATE TABLE tickets (
  id            SERIAL PRIMARY KEY,
  apartment_id  INT NOT NULL REFERENCES apartments(id),
  resident_id   INT NOT NULL REFERENCES residents(id),
  kind          TEXT NOT NULL CHECK (kind IN ('fault','idea')),
  title         TEXT NOT NULL,
  description   TEXT NOT NULL,
  image_file_id INT REFERENCES files(id),
  status        TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','in_progress','done','closed')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE ticket_events (
  id          SERIAL PRIMARY KEY,
  ticket_id   INT NOT NULL REFERENCES tickets(id),
  status      TEXT,
  response    TEXT,
  admin_id    INT REFERENCES admins(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE documents (
  id          SERIAL PRIMARY KEY,
  title       TEXT NOT NULL,
  category    TEXT NOT NULL DEFAULT 'כללי',
  description TEXT,
  file_id     INT REFERENCES files(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  archived_at TIMESTAMPTZ
);

CREATE TABLE contacts (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  role        TEXT NOT NULL,
  phone       TEXT,
  email       TEXT,
  notes       TEXT,
  emergency   BOOLEAN NOT NULL DEFAULT FALSE,
  sort        INT NOT NULL DEFAULT 0,
  archived_at TIMESTAMPTZ
);

CREATE TABLE audit_log (
  id          BIGSERIAL PRIMARY KEY,
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_type  TEXT NOT NULL CHECK (actor_type IN ('admin','resident','system')),
  actor_id    INT,
  action      TEXT NOT NULL,
  entity      TEXT NOT NULL,
  entity_id   TEXT,
  details     JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_entity ON audit_log (entity, entity_id);

CREATE TABLE job_runs (
  job          TEXT PRIMARY KEY,
  last_run_at  TIMESTAMPTZ NOT NULL,
  last_result  JSONB NOT NULL DEFAULT '{}'
);
