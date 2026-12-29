-- Blind RFQ Award Desk — D1 (SQLite) schema + seed.
-- Run once against the D1 database (dashboard console or wrangler, see
-- docs/FULLSTACK.md). Safe to re-run: tables use IF NOT EXISTS and seed
-- rows use INSERT OR IGNORE. Money is always integer cents.
-- Sample scenario rows are flagged is_sample = 1 and labelled "Sample"
-- in the UI; market_observations kind='cited' rows are real public data
-- with source + date on every number (docs/DATA_SOURCES.md).

CREATE TABLE IF NOT EXISTS participants (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    role       TEXT NOT NULL CHECK (role IN ('buyer','dealer')),
    kyb_status TEXT NOT NULL CHECK (kyb_status IN ('verified','pending','rejected')),
    region     TEXT CHECK (region IS NULL OR length(region) BETWEEN 2 AND 60),
    joined_at  TEXT NOT NULL DEFAULT '2026-12-26T00:00:00.000Z'
);

-- KYB onboarding applications: pending participants created via
-- POST /api/participants/apply. Contact email is operator-visible only,
-- never in the public directory, and redacted in audit.
CREATE TABLE IF NOT EXISTS participant_applications (
    participant_id TEXT PRIMARY KEY REFERENCES participants(id),
    region         TEXT NOT NULL,
    contact_email  TEXT NOT NULL,
    applied_at     TEXT NOT NULL,
    decided_at     TEXT,
    decision_token TEXT
);
CREATE INDEX IF NOT EXISTS idx_applications_email
  ON participant_applications(contact_email);


-- Login accounts: one user per participant company. Passwords are
-- PBKDF2-HMAC-SHA256 hashes with per-user salts (never plaintext).
-- Seeded accounts below are labelled Sample accounts for review;
-- production needs email verification, password reset and/or OIDC.
CREATE TABLE IF NOT EXISTS users (
    id             TEXT PRIMARY KEY,
    email          TEXT NOT NULL UNIQUE,
    participant_id TEXT NOT NULL UNIQUE REFERENCES participants(id),
    password_hash  TEXT NOT NULL,
    password_salt  TEXT NOT NULL,
    iterations     INTEGER NOT NULL CHECK (iterations >= 10000),
    is_sample      INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL DEFAULT '2026-12-26T00:00:00.000Z',
    last_login_at  TEXT
);
-- Server sessions: only the SHA-256 hash of the bearer/cookie token
-- is stored, so a database leak does not leak usable sessions.
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    last_seen_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, expires_at);

-- Company owner/controller account: deliberately NOT a participant.
-- The owner can never be invited, bid, or award; owner credentials and
-- sessions live in their own tables so no participant query can ever
-- return the owner. Seeded account is a labelled Sample account for
-- review (docs/OWNER.md); production needs a private credential/OIDC.
CREATE TABLE IF NOT EXISTS owner_users (
    id            TEXT PRIMARY KEY,
    email         TEXT NOT NULL UNIQUE,
    display_name  TEXT NOT NULL DEFAULT 'Company Owner',
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    iterations    INTEGER NOT NULL CHECK (iterations >= 10000),
    is_sample     INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT '2026-12-26T00:00:00.000Z',
    last_login_at TEXT
);
CREATE TABLE IF NOT EXISTS owner_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL REFERENCES owner_users(id),
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    last_seen_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_owner_sessions_user
  ON owner_sessions(user_id, expires_at);
INSERT OR IGNORE INTO owner_users
  (id, email, display_name, password_hash, password_salt, iterations,
   is_sample) VALUES
  ('user-owner-1', 'owner@awarddesk.example', 'Company Owner',
   '2406eb69ff1ee624a7e259b6079a3d6d71cc9c0c577ba5056f9b6664f5f3defc',
   '9c41f7a2b8d34e6f90a1c5d27b3e8f04', 100000, 1);

-- Database-only secrets and markers, written by the Worker at runtime
-- and never seeded here or exposed through the API: the random
-- 'quote_alias' key that keys anonymised quote aliases, and the
-- 'core_schema_version' migration marker. Definition matches the
-- CREATE TABLE in src/worker.js (loadAliasSecret), which also creates
-- it on databases that predate this table.
CREATE TABLE IF NOT EXISTS system_secrets (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rfqs (
    id                  TEXT PRIMARY KEY,
    buyer_id            TEXT NOT NULL REFERENCES participants(id),  -- RFQ creator (buyer on buy side, fleet holder on sell side)
    side                TEXT NOT NULL DEFAULT 'buy' CHECK (side IN ('buy','sell')),
    invited_dealers     TEXT NOT NULL DEFAULT '[]',  -- JSON array of invited bidder participant ids; uninvited bidders get no information about the RFQ at all
    gpu                 TEXT NOT NULL CHECK (gpu IN ('A100','H100','H200','B200','B300','MI300X','MI325X','MI355X','GAUDI3')),
    quantity            INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 1000),
    grade_minimum       TEXT NOT NULL CHECK (grade_minimum IN ('A','B','C','D','NEW','REFURBISHED','USED','AS_IS')),  -- legacy grade mirror (A=NEW, B=REFURBISHED, C=USED, AS_IS mirrors to 'C' on pre-AS_IS databases)
    condition_minimum   TEXT CHECK (condition_minimum IS NULL OR condition_minimum IN ('NEW','REFURBISHED','USED','AS_IS')),  -- canonical condition minimum; authoritative when set
    warranty_min_months INTEGER NOT NULL DEFAULT 0 CHECK (warranty_min_months BETWEEN 0 AND 120),
    max_lead_days       INTEGER NOT NULL CHECK (max_lead_days BETWEEN 0 AND 730),
    delivery_city       TEXT NOT NULL CHECK (length(delivery_city) <= 100),  -- creator-only; never sent to dealers/bidders
    delivery_state      TEXT NOT NULL CHECK (length(delivery_state) = 2),  -- USPS code for US delivery; mirrors delivery_country for non-US (API never presents it as a state)
    delivery_country    TEXT NOT NULL DEFAULT 'US' CHECK (length(delivery_country) = 2),  -- ISO 3166-1 alpha-2; dealers see country + region only
    delivery_region     TEXT CHECK (delivery_region IS NULL OR length(delivery_region) <= 100),  -- state/province/territory text; required for non-US (Worker-enforced)
    delivery_street     TEXT NOT NULL CHECK (length(delivery_street) <= 200),  -- creator-only; never sent to dealers/bidders
    status              TEXT NOT NULL DEFAULT 'open'
                        CHECK (status IN ('open','awarded','cancelled','expired')),
    is_sample           INTEGER NOT NULL DEFAULT 0,
    created_at          TEXT NOT NULL,
    quote_deadline_at   TEXT,  -- firm quotes due by; default created+48h
    asset_type          TEXT NOT NULL DEFAULT 'node'
                        CHECK (asset_type IN ('bare','node','rack')),
    catalog_sku         TEXT,  -- slug from src/catalog.json, validated in Worker
    ram_gb_min          INTEGER CHECK (ram_gb_min IS NULL OR ram_gb_min BETWEEN 0 AND 8192),
    nic_gbps            INTEGER CHECK (nic_gbps IS NULL OR nic_gbps IN (25,50,100,200,400,800,1600)),
    cooling             TEXT CHECK (cooling IS NULL OR cooling IN
                          ('air','liquid_direct','liquid_rear_door','hybrid'))
);
CREATE INDEX IF NOT EXISTS idx_rfqs_open_deadline
  ON rfqs(status, quote_deadline_at);

CREATE TABLE IF NOT EXISTS quotes (
    id             TEXT PRIMARY KEY,
    rfq_id         TEXT NOT NULL REFERENCES rfqs(id),
    dealer_id      TEXT NOT NULL REFERENCES participants(id),
    unit_cents     INTEGER NOT NULL CHECK (unit_cents BETWEEN 1 AND 1000000000000),
    shipping_cents INTEGER NOT NULL DEFAULT 0 CHECK (shipping_cents BETWEEN 0 AND 1000000000000),
    grade          TEXT NOT NULL CHECK (grade IN ('A','B','C','D','NEW','REFURBISHED','USED','AS_IS')),  -- legacy grade mirror, see rfqs.grade_minimum
    condition      TEXT CHECK (condition IS NULL OR condition IN ('NEW','REFURBISHED','USED','AS_IS')),  -- canonical condition offered; authoritative when set
    lead_days      INTEGER NOT NULL CHECK (lead_days BETWEEN 0 AND 730),
    warranty_months INTEGER NOT NULL CHECK (warranty_months BETWEEN 0 AND 120),
    status         TEXT NOT NULL DEFAULT 'submitted'
                   CHECK (status IN ('submitted','accepted','rejected',
                                     'expired','withdrawn')),
    is_sample      INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL,
    expires_at     TEXT,  -- optional; past expiry = non-compliant 'expired'
    -- firm = awardable/binding on acceptance (default). indicative =
    -- labelled price indication only: never awardable until the bidder
    -- converts it to firm. version bumps on withdraw->resubmit and on
    -- indicative->firm conversion. withdrawn_at set while withdrawn.
    quote_type     TEXT NOT NULL DEFAULT 'firm'
                   CHECK (quote_type IN ('firm','indicative')),
    version        INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
    withdrawn_at   TEXT,
    collar_status  TEXT CHECK (collar_status IS NULL OR collar_status IN
                     ('within','above','below','no_reference')),
    collar_reference_cents INTEGER,  -- cited median at submission
    collar_ratio   REAL,             -- landed unit / cited median
    collar_confirmed INTEGER NOT NULL DEFAULT 0,
    UNIQUE (rfq_id, dealer_id)  -- one quote row per bidder per RFQ
);
CREATE INDEX IF NOT EXISTS idx_quotes_rfq ON quotes(rfq_id);

CREATE TABLE IF NOT EXISTS trades (
    id           TEXT PRIMARY KEY,
    rfq_id       TEXT NOT NULL UNIQUE REFERENCES rfqs(id),   -- one trade per RFQ
    quote_id     TEXT NOT NULL UNIQUE REFERENCES quotes(id),
    buyer_id     TEXT NOT NULL REFERENCES participants(id),
    dealer_id    TEXT NOT NULL REFERENCES participants(id),
    unit_cents   INTEGER NOT NULL CHECK (unit_cents > 0),    -- landed, per node
    quantity     INTEGER NOT NULL CHECK (quantity > 0),
    total_cents  INTEGER NOT NULL CHECK (total_cents > 0),   -- server-derived
    status       TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN (
                   'confirmed','payment_secured','shipped','delivered',
                   'inspection_passed','inspection_failed','disputed',
                   'settled','cancelled')),
    created_at   TEXT NOT NULL,
    settled_at   TEXT,
    platform_fee_bps   INTEGER NOT NULL DEFAULT 0 CHECK (platform_fee_bps BETWEEN 0 AND 1000),
    platform_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (platform_fee_cents >= 0),
    -- Dispute freeze: while 1, every settlement transition is blocked
    -- for the parties; only an operator/owner resolve clears it.
    dispute_frozen     INTEGER NOT NULL DEFAULT 0 CHECK (dispute_frozen IN (0,1)),
    dispute_reason     TEXT,
    dispute_frozen_at  TEXT,
    dispute_frozen_by  TEXT,
    dispute_resolved_at TEXT,
    dispute_resolved_by TEXT,
    dispute_resolution_note TEXT,
    -- Logistics + insurance evidence (parties/owner only via the API).
    carrier            TEXT,
    tracking_number    TEXT,
    eta_at             TEXT,
    logistics_updated_at TEXT,
    logistics_updated_by TEXT,
    insurance_provider TEXT,
    insurance_policy_ref TEXT,
    insurance_coverage_cents INTEGER CHECK (insurance_coverage_cents IS NULL
                                     OR insurance_coverage_cents >= 0),
    insurance_evidence_document_id TEXT,
    -- Payment/escrow evidence recorded by the payer when entering
    -- payment_secured. Required for non-Sample trades; party-recorded
    -- metadata, never verified with a bank/escrow provider.
    payment_reference TEXT,
    payment_evidence_document_id TEXT,
    payment_evidence_at TEXT,
    payment_evidence_by TEXT
);

-- Inspection evidence: serial manifest + checklist recorded by a trade
-- party before inspection_passed. Notes are PII-redacted before storage.
CREATE TABLE IF NOT EXISTS trade_inspections (
    id             TEXT PRIMARY KEY,
    trade_id       TEXT NOT NULL REFERENCES trades(id),
    inspector_id   TEXT NOT NULL REFERENCES participants(id),
    serials_json   TEXT NOT NULL DEFAULT '[]',
    checklist_json TEXT NOT NULL DEFAULT '{}',
    result         TEXT NOT NULL CHECK (result IN ('pass','fail')),
    notes_redacted TEXT NOT NULL DEFAULT '',
    created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inspections_trade
  ON trade_inspections(trade_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_trades_buyer_status
  ON trades(buyer_id, status);
CREATE INDEX IF NOT EXISTS idx_trades_dealer_status
  ON trades(dealer_id, status);

-- Risk controls (docs/RISK_CONTROLS.md). Singleton kill switch: when
-- trading_halted = 1 the Worker rejects new RFQs, quotes and awards
-- (reads and settlement of existing trades continue). Owner toggles
-- it; every toggle is written to audit_events.
CREATE TABLE IF NOT EXISTS risk_controls (
    id             TEXT PRIMARY KEY CHECK (id = 'global'),
    trading_halted INTEGER NOT NULL DEFAULT 0
                   CHECK (trading_halted IN (0,1)),
    halt_reason    TEXT NOT NULL DEFAULT '',
    updated_by     TEXT,
    updated_at     TEXT
);
INSERT OR IGNORE INTO risk_controls (id, trading_halted) VALUES ('global', 0);

-- Optional per-participant exposure override (owner-set). No row =
-- env/default limit applies to that participant.
CREATE TABLE IF NOT EXISTS participant_exposure_limits (
    participant_id TEXT PRIMARY KEY REFERENCES participants(id),
    exposure_limit_cents INTEGER NOT NULL
      CHECK (exposure_limit_cents > 0),
    updated_by TEXT,
    updated_at TEXT
);

-- Four-eyes approval for large awards: an award whose landed total is
-- above the configured threshold needs one approved row here before
-- the trade can bind. The approver is a designated verified
-- participant (never the RFQ creator or the winning bidder) or, when
-- approver_id IS NULL, the company owner. Approval is single-use:
-- awarding consumes it (status 'consumed', trade_id stamped).
CREATE TABLE IF NOT EXISTS award_approvals (
    id              TEXT PRIMARY KEY,
    rfq_id          TEXT NOT NULL REFERENCES rfqs(id),
    quote_id        TEXT NOT NULL REFERENCES quotes(id),
    requested_by    TEXT NOT NULL REFERENCES participants(id),
    approver_id     TEXT REFERENCES participants(id),  -- NULL = owner queue
    total_cents     INTEGER NOT NULL CHECK (total_cents > 0),
    threshold_cents INTEGER NOT NULL CHECK (threshold_cents > 0),
    status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN
                      ('pending','approved','rejected','expired','consumed')),
    decided_by      TEXT,  -- participant id or 'owner-1'
    decided_at      TEXT,
    trade_id        TEXT REFERENCES trades(id),
    created_at      TEXT NOT NULL,
    expires_at      TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_award_approvals_pending
  ON award_approvals(rfq_id, quote_id) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS idx_award_approvals_approved
  ON award_approvals(rfq_id, quote_id) WHERE status = 'approved';
CREATE INDEX IF NOT EXISTS idx_award_approvals_approver
  ON award_approvals(approver_id, status);
CREATE INDEX IF NOT EXISTS idx_award_approvals_rfq
  ON award_approvals(rfq_id, status);

-- Settlement receipts: one immutable receipt per settled trade, issued in
-- the same batch that flips the trade to 'settled'. content_hash is the
-- SHA-256 of the canonical JSON payload (payload_json, hash excluded).
-- A correction never edits a receipt: it is a new receipt_kind='correction'
-- row superseding the current head (linear chain, one successor each);
-- the settled mark reads the chain head per trade. UPDATE/DELETE abort.
CREATE TABLE IF NOT EXISTS receipts (
    id                    TEXT PRIMARY KEY,
    trade_id              TEXT NOT NULL REFERENCES trades(id),
    receipt_kind          TEXT NOT NULL DEFAULT 'settlement'
                          CHECK (receipt_kind IN ('settlement','correction')),
    supersedes_receipt_id TEXT REFERENCES receipts(id),
    correction_reason     TEXT,
    gpu                   TEXT NOT NULL,
    asset_type            TEXT NOT NULL DEFAULT 'node'
                          CHECK (asset_type IN ('bare','node','rack')),
    condition             TEXT NOT NULL,
    configuration         TEXT NOT NULL,
    unit_cents            INTEGER NOT NULL CHECK (unit_cents > 0),
    quantity              INTEGER NOT NULL CHECK (quantity > 0),
    total_cents           INTEGER NOT NULL CHECK (total_cents > 0),
    unit                  TEXT NOT NULL,
    is_sample             INTEGER NOT NULL DEFAULT 0,
    settled_at            TEXT NOT NULL,
    issued_at             TEXT NOT NULL,
    payload_json          TEXT NOT NULL,
    content_hash          TEXT NOT NULL UNIQUE,
    CHECK ((receipt_kind = 'settlement' AND supersedes_receipt_id IS NULL)
        OR (receipt_kind = 'correction'
            AND supersedes_receipt_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_receipts_one_settlement_per_trade
  ON receipts(trade_id) WHERE receipt_kind = 'settlement';
CREATE UNIQUE INDEX IF NOT EXISTS idx_receipts_one_successor
  ON receipts(supersedes_receipt_id) WHERE supersedes_receipt_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_receipts_lane_settled
  ON receipts(is_sample, gpu, asset_type, condition, settled_at);
CREATE TRIGGER IF NOT EXISTS receipts_no_update
BEFORE UPDATE ON receipts
BEGIN SELECT RAISE(ABORT, 'receipts are immutable'); END;
CREATE TRIGGER IF NOT EXISTS receipts_no_delete
BEFORE DELETE ON receipts
BEGIN SELECT RAISE(ABORT, 'receipts are immutable'); END;
-- Contract/document vault (stub): metadata + SHA-256 hash only. No file
-- bytes are stored or fetched here; storage_ref is an opaque external
-- reference recorded by a party. Parties-only via the API (owner/ops
-- may view). E-sign below is an audit stub, not a legal signature.
CREATE TABLE IF NOT EXISTS trade_documents (
    id           TEXT PRIMARY KEY,
    trade_id     TEXT NOT NULL REFERENCES trades(id),
    doc_type     TEXT NOT NULL CHECK (doc_type IN
                   ('contract','insurance','logistics','other')),
    title        TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
    content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
    storage_ref  TEXT,
    uploaded_by  TEXT NOT NULL REFERENCES participants(id),
    visibility   TEXT NOT NULL DEFAULT 'parties_only'
                 CHECK (visibility = 'parties_only'),
    esign_status TEXT NOT NULL DEFAULT 'unsigned' CHECK (esign_status IN
                   ('unsigned','partially_signed_stub',
                    'fully_signed_stub')),
    created_at   TEXT NOT NULL,
    UNIQUE (trade_id, doc_type, content_hash)
);
CREATE INDEX IF NOT EXISTS idx_trade_documents_trade
  ON trade_documents(trade_id, created_at, id);

-- E-sign audit stub: records who acknowledged intent, when, and a hash
-- of that acknowledgement. It is NOT a qualified/legal e-signature and
-- no identity proofing or signing ceremony is performed.
CREATE TABLE IF NOT EXISTS trade_document_signatures (
    id          TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES trade_documents(id),
    trade_id    TEXT NOT NULL REFERENCES trades(id),
    signer_id   TEXT NOT NULL REFERENCES participants(id),
    signer_role TEXT NOT NULL CHECK (signer_role IN ('payer','payee')),
    intent_ack  INTEGER NOT NULL DEFAULT 1 CHECK (intent_ack = 1),
    audit_hash  TEXT NOT NULL CHECK (length(audit_hash) = 64),
    stub_notice TEXT NOT NULL,
    signed_at   TEXT NOT NULL,
    UNIQUE (document_id, signer_id)
);
CREATE INDEX IF NOT EXISTS idx_doc_signatures_doc
  ON trade_document_signatures(document_id, signed_at, id);

-- Global serial registry: one active trade per serial, across all
-- trades (normalised upper-case). Released rows may be re-registered;
-- release is an owner/ops action with an audit event.
CREATE TABLE IF NOT EXISTS serial_registry (
    serial_normalized TEXT PRIMARY KEY,
    serial            TEXT NOT NULL,
    trade_id          TEXT NOT NULL REFERENCES trades(id),
    inspection_id     TEXT REFERENCES trade_inspections(id),
    registered_by     TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active','released')),
    release_reason    TEXT,
    released_by       TEXT,
    released_at       TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_serial_registry_trade
  ON serial_registry(trade_id, status);

-- Double-entry settlement ledger. Every journal_id group must balance:
-- SUM(debit_cents) = SUM(credit_cents). Checked by /api/health.
CREATE TABLE IF NOT EXISTS ledger_entries (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    journal_id   TEXT NOT NULL,
    trade_id     TEXT NOT NULL REFERENCES trades(id),
    account      TEXT NOT NULL,
    debit_cents  INTEGER NOT NULL DEFAULT 0 CHECK (debit_cents >= 0),
    credit_cents INTEGER NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
    memo         TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL,
    CHECK (debit_cents = 0 OR credit_cents = 0)
);
CREATE INDEX IF NOT EXISTS idx_ledger_trade ON ledger_entries(trade_id);
CREATE INDEX IF NOT EXISTS idx_ledger_journal ON ledger_entries(journal_id);

-- Append-only audit trail: one row per state change.
CREATE TABLE IF NOT EXISTS audit_events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    rfq_id      TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id   TEXT NOT NULL,
    actor_id    TEXT,
    event       TEXT NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_rfq ON audit_events(rfq_id);

CREATE TABLE IF NOT EXISTS idempotency_keys (
    actor_id      TEXT NOT NULL,
    key           TEXT NOT NULL,
    endpoint      TEXT NOT NULL,
    request_hash  TEXT NOT NULL,
    status_code   INTEGER NOT NULL,
    response_json TEXT NOT NULL,
    PRIMARY KEY (actor_id, key, endpoint)
);

-- kind='cited'   : real public reference/ask/rental figures, source+date.
-- kind='settled' : anonymised landed unit price from a settled Sample
--                  trade; the price mark is the median of these only.
CREATE TABLE IF NOT EXISTS market_observations (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    kind             TEXT NOT NULL CHECK (kind IN ('cited','settled')),
    source           TEXT NOT NULL,
    source_url       TEXT NOT NULL DEFAULT '',
    metric           TEXT NOT NULL,
    gpu              TEXT NOT NULL,
    configuration    TEXT NOT NULL,
    condition        TEXT NOT NULL,
    value_cents      INTEGER,
    value_low_cents  INTEGER,
    value_high_cents INTEGER,
    unit             TEXT NOT NULL,
    observed_date    TEXT NOT NULL,
    accessed_date    TEXT NOT NULL,
    note             TEXT NOT NULL DEFAULT '',
    is_sample        INTEGER NOT NULL DEFAULT 0,
    asset_type       TEXT NOT NULL DEFAULT 'node'
                     CHECK (asset_type IN ('bare','node','rack'))
);
-- Cited rows dedupe on identity; settled rows are one per trade and must
-- never collide (same GPU/condition/day settles many times).
CREATE TABLE IF NOT EXISTS notifications (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    recipient_id TEXT NOT NULL REFERENCES participants(id),
    event_type   TEXT NOT NULL CHECK (event_type IN
                   ('rfq_published','quote_deadline','award','watchlist_alert',
                   'price_alert')),
    rfq_id       TEXT,
    detail_json  TEXT NOT NULL DEFAULT '{}',
    created_at   TEXT NOT NULL,
    read_at      TEXT,
    -- Webhook/email-ready outbox: a drainer (none connected yet) polls
    -- status='pending', delivers via channel, stamps sent_at or
    -- last_error + next_attempt_at with attempts incremented.
    channel      TEXT NOT NULL DEFAULT 'in_app'
                 CHECK (channel IN ('in_app','webhook','email')),
    status       TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending','sent','failed')),
    attempts     INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    sent_at      TEXT,
    last_error   TEXT
);
CREATE INDEX IF NOT EXISTS idx_notifications_recipient
  ON notifications(recipient_id, id);
CREATE INDEX IF NOT EXISTS idx_notifications_outbox
  ON notifications(status, next_attempt_at, id);
-- One invite notification per recipient + RFQ. Deadline reminders and
-- other event types may legitimately repeat, so the unique guard is
-- scoped to rfq_published only. Preserve a read stamp from any
-- duplicate before deleting it, then enforce the guard going forward.
UPDATE notifications SET read_at = COALESCE(read_at,
  (SELECT MAX(n2.read_at) FROM notifications n2
   WHERE n2.recipient_id = notifications.recipient_id
     AND n2.event_type = 'rfq_published'
     AND n2.rfq_id = notifications.rfq_id))
WHERE event_type = 'rfq_published' AND rfq_id IS NOT NULL;
DELETE FROM notifications WHERE event_type = 'rfq_published'
  AND rfq_id IS NOT NULL AND id NOT IN
  (SELECT MIN(id) FROM notifications
   WHERE event_type = 'rfq_published' AND rfq_id IS NOT NULL
   GROUP BY recipient_id, rfq_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_invite_unique
  ON notifications(recipient_id, rfq_id)
  WHERE event_type = 'rfq_published' AND rfq_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_observations_cited_unique
  ON market_observations (source, metric, gpu, configuration, condition,
    observed_date, unit) WHERE kind = 'cited';

-- ------------------------------------------------------------ seed: people
INSERT OR IGNORE INTO participants (id, name, role, kyb_status, region, joined_at) VALUES
  ('buyer-1',  'Northwind AI', 'buyer',  'verified', 'US-TX', '2026-11-02T00:00:00.000Z'),
  ('buyer-2',  'Helios Compute', 'buyer', 'verified', 'US-VA', '2026-11-03T00:00:00.000Z'),
  ('buyer-3',  'Vertex Labs',    'buyer', 'verified', 'US-CA', '2026-11-04T00:00:00.000Z'),
  ('dealer-a', 'Apex Silicon',     'dealer', 'verified', 'US-TX', '2026-11-05T00:00:00.000Z'),
  ('dealer-b', 'Meridian Hardware',     'dealer', 'verified', 'US-WA', '2026-11-09T00:00:00.000Z'),
  ('dealer-c', 'Cobalt Systems',     'dealer', 'verified', 'HK', '2026-11-16T00:00:00.000Z'),
  ('dealer-d', 'Ironpeak Trading',     'dealer', 'verified', 'SG', '2026-11-20T00:00:00.000Z'),
  ('dealer-e', 'Solstice Compute',     'dealer', 'verified', 'DE', '2026-11-24T00:00:00.000Z');

-- Seed: Sample login accounts (passwords documented in README/login
-- screen for review only; hashes below, never plaintext in the DB).
INSERT OR IGNORE INTO users
  (id, email, participant_id, password_hash, password_salt, iterations, is_sample) VALUES
  ('user-buyer-1', 'buyer1@northwind.example', 'buyer-1', '003120293672f0cdf8f5b69cf6c626915377af23dd17f98fed94024b05f0ad55', '85e9397d76824159f5fa3694a66e12ab', 100000, 1),
  ('user-buyer-2', 'buyer2@helios.example', 'buyer-2', '40a6c058d57bb5a186a87cc7d1d33121d4e127bab5538398dc2b2f930e0fd9a1', '486ff2e98b9ee4982a3c1a00fbb553dc', 100000, 1),
  ('user-buyer-3', 'buyer3@vertex.example', 'buyer-3', '0625a8636acb1af93c4fd7cfacc5e76273fb37d37c49c99bfe0d441b4c424e65', '68ba7dfa3655ba30ccab92f103694f4d', 100000, 1),
  ('user-dealer-a', 'dealera@dealer-a.example', 'dealer-a', 'b8c2f7de8dbedd5d3560b866af3f31cac2a19a18b99ac5e0ce40495408d6c6c6', '5ef0f96c6d2fd6e50aa11e411d470f5d', 100000, 1),
  ('user-dealer-b', 'dealerb@dealer-b.example', 'dealer-b', 'ff84822dbb8c24d99b5611b94ef9366c3468d555f46aad4a2cbc5c111d474c96', 'f10e33102755c7ddd5ae6653df0b7fb0', 100000, 1),
  ('user-dealer-c', 'dealerc@dealer-c.example', 'dealer-c', '209388ce957ca1d812b0d2161d91c63e9836a80babbf18af7597d6cc6e343384', 'fc32705cb8838fbe7d29e97392a07c2f', 100000, 1),
  ('user-dealer-d', 'dealerd@dealer-d.example', 'dealer-d', '75941cc0be485182bd172187894a966d7019db025d73eeeb5382e472aac643d6', '876befd46b51510e34af14dca4033943', 100000, 1),
  ('user-dealer-e', 'dealere@dealer-e.example', 'dealer-e', '2e28488b995441d601b71ec6280b766831edc65402ecc860cfcae68e3b37ce47', '72532be063e5d91972b030980a14db84', 100000, 1);


-- ------------------------------------------- seed: Sample scenario (labelled)
-- Buyer wants 4 x 8-GPU H100 nodes, USED or better, 12-month
-- warranty floor, delivery within 45 days to Austin, TX (street private).
INSERT OR IGNORE INTO rfqs (id, buyer_id, gpu, quantity, grade_minimum,
  warranty_min_months, max_lead_days, delivery_city, delivery_state,
  delivery_street, status, is_sample, created_at, quote_deadline_at,
  asset_type, catalog_sku) VALUES
  ('rfq-sample-1', 'buyer-1', 'H100', 4, 'C', 12, 45,
   'Austin', 'TX', '1200 Sample Industrial Pkwy', 'open', 1,
   '2026-12-26T00:00:00.000Z',
   strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'),
   'node', 'h100-sxm5-node-8');

-- Dealer A: cheapest headline ($205k) but 90-day lead, no warranty -> non-compliant.
-- Dealer B: $213k, 30-day lead, 12-month warranty -> best compliant landed cost.
-- Dealer C: $218k, compliant.
INSERT OR IGNORE INTO quotes (id, rfq_id, dealer_id, unit_cents,
  shipping_cents, grade, lead_days, warranty_months, status, is_sample,
  created_at) VALUES
  ('quote-sample-a', 'rfq-sample-1', 'dealer-a', 20500000, 0, 'C', 90, 0,
   'submitted', 1, '2026-12-26T00:00:00.000Z'),
  ('quote-sample-b', 'rfq-sample-1', 'dealer-b', 21300000, 0, 'C', 30, 12,
   'submitted', 1, '2026-12-26T00:00:00.000Z'),
  ('quote-sample-c', 'rfq-sample-1', 'dealer-c', 21800000, 0, 'B', 40, 12,
   'submitted', 1, '2026-12-26T00:00:00.000Z');

INSERT OR IGNORE INTO audit_events (rfq_id, entity_type, entity_id, actor_id,
  event, detail_json, created_at) VALUES
  ('rfq-sample-1', 'rfq', 'rfq-sample-1', 'system', 'scenario_seeded',
   '{"sample":true}', '2026-12-26T00:00:00.000Z');

-- Sell-side Sample: Dealer A offers a fleet of 8 x A100 nodes (REFURBISHED);
-- verified participants bid blind to buy it. Dealer B $92k/node and
-- Dealer C $95k/node are live compliant bids; Northwind's $90k bid was
-- placed after the request opened and expired 2026-12-27, so that one
-- bid is non-compliant ('expired') while the request stays open.
INSERT OR IGNORE INTO rfqs (id, buyer_id, side, gpu, quantity, grade_minimum,
  warranty_min_months, max_lead_days, delivery_city, delivery_state,
  delivery_street, status, is_sample, created_at, quote_deadline_at,
  asset_type, catalog_sku) VALUES
  ('rfq-sample-sell-1', 'dealer-a', 'sell', 'A100', 8, 'B', 6, 30,
   'Dallas', 'TX', '4400 Sample Fleet Way', 'open', 1,
   '2026-12-26T01:00:00.000Z',
   strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'),
   'node', 'a100-80gb-node-8');

INSERT OR IGNORE INTO quotes (id, rfq_id, dealer_id, unit_cents,
  shipping_cents, grade, lead_days, warranty_months, status, is_sample,
  created_at, expires_at) VALUES
  ('quote-sample-sell-b', 'rfq-sample-sell-1', 'dealer-b', 9200000, 0, 'B',
   14, 6, 'submitted', 1, '2026-12-26T01:00:00.000Z', NULL),
  ('quote-sample-sell-c', 'rfq-sample-sell-1', 'dealer-c', 9500000, 0, 'B',
   21, 12, 'submitted', 1, '2026-12-26T01:00:00.000Z', NULL),
  ('quote-sample-sell-buyer', 'rfq-sample-sell-1', 'buyer-1', 9000000, 0, 'B',
   10, 6, 'submitted', 1, '2026-12-26T01:30:00.000Z',
   '2026-12-27T01:30:00.000Z');

INSERT OR IGNORE INTO audit_events (rfq_id, entity_type, entity_id, actor_id,
  event, detail_json, created_at) VALUES
  ('rfq-sample-sell-1', 'rfq', 'rfq-sample-sell-1', 'system',
   'scenario_seeded', '{"sample":true,"side":"sell"}',
   '2026-12-26T01:00:00.000Z');

-- Expanded Sample board: 24 more labelled Sample requests (rfq-sample-3..26)
-- so every role sees a full market. These are NOT real online RFQs; quote
-- prices are anchored near the cited observations seeded below (FastGPU /
-- American Compute node medians and ranges; MI300X/Gaudi3 nodes estimated
-- from cited rental/appraisal levels). Ownership and invite lists are
-- redistributed across 3 buyers + 5 dealers by the multi-party block
-- below, so every view holds different data.
INSERT OR IGNORE INTO rfqs (id, buyer_id, side, gpu, quantity, grade_minimum,
  warranty_min_months, max_lead_days, delivery_city, delivery_state,
  delivery_country, delivery_region, delivery_street, status, is_sample,
  created_at, quote_deadline_at, asset_type, catalog_sku) VALUES
  ('rfq-sample-3', 'buyer-1', 'buy', 'H100', 2, 'C', 12, 45, 'Austin', 'TX', 'US', NULL, '103 Sample Market Way', 'open', 1, '2026-12-26T02:00:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'h100-sxm5-node-8'),
  ('rfq-sample-4', 'buyer-1', 'buy', 'H200', 4, 'B', 12, 60, 'Ashburn', 'VA', 'US', NULL, '104 Sample Market Way', 'open', 1, '2026-12-26T02:01:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'h200-sxm5-node-8'),
  ('rfq-sample-5', 'dealer-a', 'sell', 'B200', 8, 'A', 24, 90, 'Hong Kong', 'HK', 'HK', 'Hong Kong', '105 Sample Market Way', 'open', 1, '2026-12-26T02:02:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'b200-sxm6-node-8'),
  ('rfq-sample-6', 'buyer-1', 'buy', 'B300', 1, 'A', 24, 90, 'Singapore', 'SG', 'SG', 'Singapore', '106 Sample Market Way', 'open', 1, '2026-12-26T02:03:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'b300-sxm6-node-8'),
  ('rfq-sample-7', 'buyer-1', 'buy', 'A100', 16, 'C', 6, 30, 'Frankfurt', 'DE', 'DE', 'Hesse', '107 Sample Market Way', 'open', 1, '2026-12-26T02:04:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'a100-80gb-node-8'),
  ('rfq-sample-8', 'dealer-b', 'sell', 'MI300X', 4, 'B', 12, 45, 'Mumbai', 'IN', 'IN', 'Maharashtra', '108 Sample Market Way', 'open', 1, '2026-12-26T02:05:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'mi300x-node-8'),
  ('rfq-sample-9', 'buyer-1', 'buy', 'GAUDI3', 8, 'B', 12, 45, 'Dallas', 'TX', 'US', NULL, '109 Sample Market Way', 'open', 1, '2026-12-26T02:06:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'gaudi-3-node-8'),
  ('rfq-sample-10', 'buyer-1', 'buy', 'H100', 6, 'B', 12, 30, 'Phoenix', 'AZ', 'US', NULL, '110 Sample Market Way', 'open', 1, '2026-12-26T02:07:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'h100-sxm5-node-8'),
  ('rfq-sample-11', 'dealer-c', 'sell', 'B200', 2, 'A', 24, 60, 'Hong Kong', 'HK', 'HK', 'Hong Kong', '111 Sample Market Way', 'open', 1, '2026-12-26T02:08:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'b200-sxm6-node-8'),
  ('rfq-sample-12', 'buyer-1', 'buy', 'H200', 4, 'C', 6, 45, 'Singapore', 'SG', 'SG', 'Singapore', '112 Sample Market Way', 'open', 1, '2026-12-26T02:09:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'h200-sxm5-node-8'),
  ('rfq-sample-13', 'buyer-1', 'buy', 'A100', 12, 'C', 6, 30, 'Berlin', 'DE', 'DE', 'Berlin', '113 Sample Market Way', 'open', 1, '2026-12-26T02:10:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'a100-80gb-node-8'),
  ('rfq-sample-14', 'dealer-a', 'sell', 'B300', 1, 'A', 24, 90, 'Bengaluru', 'IN', 'IN', 'Karnataka', '114 Sample Market Way', 'open', 1, '2026-12-26T02:11:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'b300-sxm6-node-8'),
  ('rfq-sample-15', 'buyer-1', 'buy', 'MI300X', 4, 'B', 12, 45, 'Chicago', 'IL', 'US', NULL, '115 Sample Market Way', 'open', 1, '2026-12-26T02:12:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'mi300x-node-8'),
  ('rfq-sample-16', 'buyer-1', 'buy', 'H100', 8, 'C', 12, 30, 'Denver', 'CO', 'US', NULL, '116 Sample Market Way', 'open', 1, '2026-12-26T02:13:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'h100-sxm5-node-8'),
  ('rfq-sample-17', 'dealer-b', 'sell', 'GAUDI3', 6, 'B', 6, 45, 'Hong Kong', 'HK', 'HK', 'Hong Kong', '117 Sample Market Way', 'open', 1, '2026-12-26T02:14:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'gaudi-3-node-8'),
  ('rfq-sample-18', 'buyer-1', 'buy', 'B200', 2, 'A', 24, 60, 'Singapore', 'SG', 'SG', 'Singapore', '118 Sample Market Way', 'open', 1, '2026-12-26T02:15:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'b200-sxm6-node-8'),
  ('rfq-sample-19', 'buyer-1', 'buy', 'H200', 4, 'B', 12, 45, 'Munich', 'DE', 'DE', 'Bavaria', '119 Sample Market Way', 'open', 1, '2026-12-26T02:16:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'h200-sxm5-node-8'),
  ('rfq-sample-20', 'dealer-c', 'sell', 'A100', 10, 'C', 6, 30, 'Hyderabad', 'IN', 'IN', 'Telangana', '120 Sample Market Way', 'open', 1, '2026-12-26T02:17:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'a100-80gb-node-8'),
  ('rfq-sample-21', 'buyer-1', 'buy', 'B300', 1, 'A', 24, 120, 'Ashburn', 'VA', 'US', NULL, '121 Sample Market Way', 'open', 1, '2026-12-26T02:18:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'rack', 'gb300-nvl72-rack'),
  ('rfq-sample-22', 'buyer-1', 'buy', 'H100', 4, 'B', 12, 45, 'Austin', 'TX', 'US', NULL, '122 Sample Market Way', 'open', 1, '2026-12-26T02:19:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'h100-sxm5-node-8'),
  ('rfq-sample-23', 'dealer-a', 'sell', 'MI300X', 8, 'B', 12, 45, 'Singapore', 'SG', 'SG', 'Singapore', '123 Sample Market Way', 'open', 1, '2026-12-26T02:20:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'mi300x-node-8'),
  ('rfq-sample-24', 'buyer-1', 'buy', 'B200', 2, 'A', 24, 60, 'Frankfurt', 'DE', 'DE', 'Hesse', '124 Sample Market Way', 'open', 1, '2026-12-26T02:21:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'b200-sxm6-node-8'),
  ('rfq-sample-25', 'buyer-1', 'buy', 'GAUDI3', 6, 'C', 6, 30, 'Mumbai', 'IN', 'IN', 'Maharashtra', '125 Sample Market Way', 'open', 1, '2026-12-26T02:22:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'gaudi-3-node-8'),
  ('rfq-sample-26', 'dealer-b', 'sell', 'H200', 4, 'B', 12, 45, 'Seattle', 'WA', 'US', NULL, '126 Sample Market Way', 'open', 1, '2026-12-26T02:23:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'h200-sxm5-node-8');

INSERT OR IGNORE INTO quotes (id, rfq_id, dealer_id, unit_cents,
  shipping_cents, grade, lead_days, warranty_months, status, is_sample,
  created_at, expires_at) VALUES
  ('quote-sample-3-a', 'rfq-sample-3', 'dealer-a', 19200000, 0, 'C', 75, 12, 'submitted', 1, '2026-12-26T03:00:00.000Z', NULL),
  ('quote-sample-3-b', 'rfq-sample-3', 'dealer-b', 20000000, 250000, 'C', 37, 12, 'submitted', 1, '2026-12-26T03:00:00.000Z', NULL),
  ('quote-sample-3-c', 'rfq-sample-3', 'dealer-c', 20700000, 500000, 'A', 44, 18, 'submitted', 1, '2026-12-26T03:00:00.000Z', NULL),
  ('quote-sample-4-a', 'rfq-sample-4', 'dealer-a', 33900000, 0, 'B', 45, 0, 'submitted', 1, '2026-12-26T03:01:00.000Z', NULL),
  ('quote-sample-4-b', 'rfq-sample-4', 'dealer-b', 35200000, 250000, 'B', 52, 12, 'submitted', 1, '2026-12-26T03:01:00.000Z', NULL),
  ('quote-sample-4-c', 'rfq-sample-4', 'dealer-c', 36500000, 500000, 'A', 59, 18, 'submitted', 1, '2026-12-26T03:01:00.000Z', NULL),
  ('quote-sample-5-b', 'rfq-sample-5', 'dealer-b', 45100000, 0, 'A', 120, 24, 'submitted', 1, '2026-12-26T03:02:00.000Z', NULL),
  ('quote-sample-5-c', 'rfq-sample-5', 'dealer-c', 47000000, 250000, 'A', 82, 24, 'submitted', 1, '2026-12-26T03:02:00.000Z', NULL),
  ('quote-sample-6-a', 'rfq-sample-6', 'dealer-a', 50900000, 0, 'A', 75, 0, 'submitted', 1, '2026-12-26T03:03:00.000Z', NULL),
  ('quote-sample-6-b', 'rfq-sample-6', 'dealer-b', 53000000, 250000, 'A', 82, 24, 'submitted', 1, '2026-12-26T03:03:00.000Z', NULL),
  ('quote-sample-7-a', 'rfq-sample-7', 'dealer-a', 8500000, 0, 'C', 60, 6, 'submitted', 1, '2026-12-26T03:04:00.000Z', NULL),
  ('quote-sample-7-b', 'rfq-sample-7', 'dealer-b', 8900000, 250000, 'C', 22, 6, 'submitted', 1, '2026-12-26T03:04:00.000Z', NULL),
  ('quote-sample-7-c', 'rfq-sample-7', 'dealer-c', 9200000, 500000, 'A', 29, 12, 'submitted', 1, '2026-12-26T03:04:00.000Z', NULL),
  ('quote-sample-8-a', 'rfq-sample-8', 'dealer-a', 15000000, 0, 'B', 30, 0, 'submitted', 1, '2026-12-26T03:05:00.000Z', NULL),
  ('quote-sample-8-c', 'rfq-sample-8', 'dealer-c', 15700000, 250000, 'B', 37, 12, 'submitted', 1, '2026-12-26T03:05:00.000Z', NULL),
  ('quote-sample-9-a', 'rfq-sample-9', 'dealer-a', 8900000, 0, 'B', 75, 12, 'submitted', 1, '2026-12-26T03:06:00.000Z', NULL),
  ('quote-sample-9-b', 'rfq-sample-9', 'dealer-b', 9300000, 250000, 'B', 37, 12, 'submitted', 1, '2026-12-26T03:06:00.000Z', NULL),
  ('quote-sample-9-c', 'rfq-sample-9', 'dealer-c', 9600000, 500000, 'A', 44, 18, 'submitted', 1, '2026-12-26T03:06:00.000Z', NULL),
  ('quote-sample-10-a', 'rfq-sample-10', 'dealer-a', 20400000, 0, 'B', 15, 0, 'submitted', 1, '2026-12-26T03:07:00.000Z', NULL),
  ('quote-sample-10-b', 'rfq-sample-10', 'dealer-b', 21200000, 250000, 'B', 22, 12, 'submitted', 1, '2026-12-26T03:07:00.000Z', NULL),
  ('quote-sample-11-a', 'rfq-sample-11', 'dealer-a', 46100000, 0, 'A', 90, 24, 'submitted', 1, '2026-12-26T03:08:00.000Z', NULL),
  ('quote-sample-11-b', 'rfq-sample-11', 'dealer-b', 48000000, 250000, 'A', 52, 24, 'submitted', 1, '2026-12-26T03:08:00.000Z', NULL),
  ('quote-sample-12-a', 'rfq-sample-12', 'dealer-a', 32500000, 0, 'C', 30, 0, 'submitted', 1, '2026-12-26T03:09:00.000Z', NULL),
  ('quote-sample-12-b', 'rfq-sample-12', 'dealer-b', 33800000, 250000, 'C', 37, 6, 'submitted', 1, '2026-12-26T03:09:00.000Z', NULL),
  ('quote-sample-12-c', 'rfq-sample-12', 'dealer-c', 35000000, 500000, 'A', 44, 12, 'submitted', 1, '2026-12-26T03:09:00.000Z', NULL),
  ('quote-sample-13-a', 'rfq-sample-13', 'dealer-a', 7000000, 0, 'C', 60, 6, 'submitted', 1, '2026-12-26T03:10:00.000Z', NULL),
  ('quote-sample-13-b', 'rfq-sample-13', 'dealer-b', 7300000, 250000, 'C', 22, 6, 'submitted', 1, '2026-12-26T03:10:00.000Z', NULL),
  ('quote-sample-13-c', 'rfq-sample-13', 'dealer-c', 7500000, 500000, 'A', 29, 12, 'submitted', 1, '2026-12-26T03:10:00.000Z', NULL),
  ('quote-sample-14-b', 'rfq-sample-14', 'dealer-b', 51900000, 0, 'A', 75, 0, 'submitted', 1, '2026-12-26T03:11:00.000Z', NULL),
  ('quote-sample-14-c', 'rfq-sample-14', 'dealer-c', 54000000, 250000, 'A', 82, 24, 'submitted', 1, '2026-12-26T03:11:00.000Z', NULL),
  ('quote-sample-15-a', 'rfq-sample-15', 'dealer-a', 14400000, 0, 'B', 75, 12, 'submitted', 1, '2026-12-26T03:12:00.000Z', NULL),
  ('quote-sample-15-b', 'rfq-sample-15', 'dealer-b', 14900000, 250000, 'B', 37, 12, 'submitted', 1, '2026-12-26T03:12:00.000Z', NULL),
  ('quote-sample-15-c', 'rfq-sample-15', 'dealer-c', 15500000, 500000, 'A', 44, 18, 'submitted', 1, '2026-12-26T03:12:00.000Z', NULL),
  ('quote-sample-16-a', 'rfq-sample-16', 'dealer-a', 18600000, 0, 'C', 15, 0, 'submitted', 1, '2026-12-26T03:13:00.000Z', NULL),
  ('quote-sample-16-b', 'rfq-sample-16', 'dealer-b', 19400000, 250000, 'C', 22, 12, 'submitted', 1, '2026-12-26T03:13:00.000Z', NULL),
  ('quote-sample-16-c', 'rfq-sample-16', 'dealer-c', 20100000, 500000, 'A', 29, 18, 'submitted', 1, '2026-12-26T03:13:00.000Z', NULL),
  ('quote-sample-17-a', 'rfq-sample-17', 'dealer-a', 8300000, 0, 'B', 75, 6, 'submitted', 1, '2026-12-26T03:14:00.000Z', NULL),
  ('quote-sample-17-c', 'rfq-sample-17', 'dealer-c', 8700000, 250000, 'B', 37, 6, 'submitted', 1, '2026-12-26T03:14:00.000Z', NULL),
  ('quote-sample-18-a', 'rfq-sample-18', 'dealer-a', 43800000, 0, 'A', 45, 0, 'submitted', 1, '2026-12-26T03:15:00.000Z', NULL),
  ('quote-sample-18-b', 'rfq-sample-18', 'dealer-b', 45700000, 250000, 'A', 52, 24, 'submitted', 1, '2026-12-26T03:15:00.000Z', NULL),
  ('quote-sample-19-a', 'rfq-sample-19', 'dealer-a', 34000000, 0, 'B', 75, 12, 'submitted', 1, '2026-12-26T03:16:00.000Z', NULL),
  ('quote-sample-19-b', 'rfq-sample-19', 'dealer-b', 35500000, 250000, 'B', 37, 12, 'submitted', 1, '2026-12-26T03:16:00.000Z', NULL),
  ('quote-sample-19-c', 'rfq-sample-19', 'dealer-c', 36700000, 500000, 'A', 44, 18, 'submitted', 1, '2026-12-26T03:16:00.000Z', NULL),
  ('quote-sample-20-a', 'rfq-sample-20', 'dealer-a', 9200000, 0, 'C', 15, 0, 'submitted', 1, '2026-12-26T03:17:00.000Z', NULL),
  ('quote-sample-20-b', 'rfq-sample-20', 'dealer-b', 9600000, 250000, 'C', 22, 6, 'submitted', 1, '2026-12-26T03:17:00.000Z', NULL),
  ('quote-sample-21-a', 'rfq-sample-21', 'dealer-a', 805100000, 2500000, 'A', 150, 24, 'submitted', 1, '2026-12-26T03:18:00.000Z', NULL),
  ('quote-sample-21-b', 'rfq-sample-21', 'dealer-b', 838300000, 2500000, 'A', 112, 24, 'submitted', 1, '2026-12-26T03:18:00.000Z', NULL),
  ('quote-sample-21-c', 'rfq-sample-21', 'dealer-c', 867400000, 2500000, 'A', 119, 30, 'submitted', 1, '2026-12-26T03:18:00.000Z', NULL),
  ('quote-sample-22-a', 'rfq-sample-22', 'dealer-a', 19900000, 0, 'B', 30, 0, 'submitted', 1, '2026-12-26T03:19:00.000Z', NULL),
  ('quote-sample-22-b', 'rfq-sample-22', 'dealer-b', 20700000, 250000, 'B', 37, 12, 'submitted', 1, '2026-12-26T03:19:00.000Z', NULL),
  ('quote-sample-23-b', 'rfq-sample-23', 'dealer-b', 15700000, 0, 'B', 75, 12, 'submitted', 1, '2026-12-26T03:20:00.000Z', NULL),
  ('quote-sample-23-c', 'rfq-sample-23', 'dealer-c', 16400000, 250000, 'B', 37, 12, 'submitted', 1, '2026-12-26T03:20:00.000Z', NULL),
  ('quote-sample-24-a', 'rfq-sample-24', 'dealer-a', 45400000, 0, 'A', 45, 0, 'submitted', 1, '2026-12-26T03:21:00.000Z', NULL),
  ('quote-sample-24-b', 'rfq-sample-24', 'dealer-b', 47300000, 250000, 'A', 52, 24, 'submitted', 1, '2026-12-26T03:21:00.000Z', NULL),
  ('quote-sample-24-c', 'rfq-sample-24', 'dealer-c', 48900000, 500000, 'A', 59, 30, 'submitted', 1, '2026-12-26T03:21:00.000Z', NULL),
  ('quote-sample-25-a', 'rfq-sample-25', 'dealer-a', 9500000, 0, 'C', 60, 6, 'submitted', 1, '2026-12-26T03:22:00.000Z', NULL),
  ('quote-sample-25-b', 'rfq-sample-25', 'dealer-b', 9900000, 250000, 'C', 22, 6, 'submitted', 1, '2026-12-26T03:22:00.000Z', NULL),
  ('quote-sample-25-c', 'rfq-sample-25', 'dealer-c', 10200000, 500000, 'A', 29, 12, 'submitted', 1, '2026-12-26T03:22:00.000Z', NULL),
  ('quote-sample-26-a', 'rfq-sample-26', 'dealer-a', 33200000, 0, 'B', 30, 0, 'submitted', 1, '2026-12-26T03:23:00.000Z', NULL),
  ('quote-sample-26-c', 'rfq-sample-26', 'dealer-c', 34500000, 250000, 'B', 37, 12, 'submitted', 1, '2026-12-26T03:23:00.000Z', NULL);

-- Multi-party Sample distribution: 3 buyers + 5 dealers, each with
-- different requests/quotes/notifications/activity. invited_dealers is
-- the JSON invite list: only invited bidders ever see a request.
INSERT OR IGNORE INTO participants (id, name, role, kyb_status, joined_at) VALUES
  ('buyer-2','Helios Compute','buyer','verified','2026-11-03T00:00:00.000Z'),
  ('buyer-3','Vertex Labs','buyer','verified','2026-11-04T00:00:00.000Z'),
  ('dealer-d','Dealer D','dealer','verified','2026-11-20T00:00:00.000Z'),
  ('dealer-e','Dealer E','dealer','verified','2026-11-24T00:00:00.000Z');
UPDATE participants SET name = CASE id WHEN 'buyer-2' THEN 'Helios Compute' WHEN 'buyer-3' THEN 'Vertex Labs' ELSE name END WHERE id IN ('buyer-2','buyer-3') AND name LIKE 'Sample Buyer%';
UPDATE rfqs SET buyer_id = CASE id WHEN 'rfq-sample-1' THEN 'buyer-1' WHEN 'rfq-sample-sell-1' THEN 'dealer-a' WHEN 'rfq-sample-3' THEN 'buyer-2' WHEN 'rfq-sample-4' THEN 'buyer-3' WHEN 'rfq-sample-5' THEN 'dealer-d' WHEN 'rfq-sample-6' THEN 'buyer-1' WHEN 'rfq-sample-7' THEN 'buyer-2' WHEN 'rfq-sample-8' THEN 'dealer-b' WHEN 'rfq-sample-9' THEN 'buyer-3' WHEN 'rfq-sample-10' THEN 'buyer-1' WHEN 'rfq-sample-11' THEN 'dealer-c' WHEN 'rfq-sample-12' THEN 'buyer-2' WHEN 'rfq-sample-13' THEN 'buyer-3' WHEN 'rfq-sample-14' THEN 'dealer-e' WHEN 'rfq-sample-15' THEN 'buyer-1' WHEN 'rfq-sample-16' THEN 'buyer-2' WHEN 'rfq-sample-17' THEN 'dealer-d' WHEN 'rfq-sample-18' THEN 'buyer-3' WHEN 'rfq-sample-19' THEN 'buyer-1' WHEN 'rfq-sample-20' THEN 'dealer-c' WHEN 'rfq-sample-21' THEN 'buyer-2' WHEN 'rfq-sample-22' THEN 'buyer-3' WHEN 'rfq-sample-23' THEN 'dealer-a' WHEN 'rfq-sample-24' THEN 'buyer-1' WHEN 'rfq-sample-25' THEN 'buyer-2' WHEN 'rfq-sample-26' THEN 'dealer-e' ELSE buyer_id END,
  invited_dealers = CASE id WHEN 'rfq-sample-1' THEN '["dealer-a", "dealer-b", "dealer-c"]' WHEN 'rfq-sample-sell-1' THEN '["dealer-b", "dealer-c", "dealer-d", "buyer-1", "buyer-2"]' WHEN 'rfq-sample-3' THEN '["dealer-a", "dealer-b", "dealer-c", "dealer-d"]' WHEN 'rfq-sample-4' THEN '["dealer-a", "dealer-b", "dealer-c", "dealer-e"]' WHEN 'rfq-sample-5' THEN '["dealer-b", "dealer-c", "dealer-e", "buyer-2", "buyer-3"]' WHEN 'rfq-sample-6' THEN '["dealer-a", "dealer-b", "dealer-e"]' WHEN 'rfq-sample-7' THEN '["dealer-a", "dealer-b", "dealer-c"]' WHEN 'rfq-sample-8' THEN '["dealer-a", "dealer-c", "dealer-d", "buyer-1"]' WHEN 'rfq-sample-9' THEN '["dealer-a", "dealer-b", "dealer-c", "dealer-d", "dealer-e"]' WHEN 'rfq-sample-10' THEN '["dealer-a", "dealer-b", "dealer-d"]' WHEN 'rfq-sample-11' THEN '["dealer-a", "dealer-b", "dealer-e", "buyer-3"]' WHEN 'rfq-sample-12' THEN '["dealer-a", "dealer-b", "dealer-c", "dealer-e"]' WHEN 'rfq-sample-13' THEN '["dealer-a", "dealer-b", "dealer-c"]' WHEN 'rfq-sample-14' THEN '["dealer-a", "dealer-b", "dealer-c", "buyer-1"]' WHEN 'rfq-sample-15' THEN '["dealer-a", "dealer-b", "dealer-c", "dealer-d"]' WHEN 'rfq-sample-16' THEN '["dealer-a", "dealer-b", "dealer-c", "dealer-d", "dealer-e"]' WHEN 'rfq-sample-17' THEN '["dealer-a", "dealer-c", "dealer-e", "buyer-2"]' WHEN 'rfq-sample-18' THEN '["dealer-a", "dealer-b"]' WHEN 'rfq-sample-19' THEN '["dealer-a", "dealer-b", "dealer-c", "dealer-e"]' WHEN 'rfq-sample-20' THEN '["dealer-a", "dealer-b", "dealer-d", "buyer-1"]' WHEN 'rfq-sample-21' THEN '["dealer-a", "dealer-b", "dealer-c"]' WHEN 'rfq-sample-22' THEN '["dealer-a", "dealer-b", "dealer-e"]' WHEN 'rfq-sample-23' THEN '["dealer-b", "dealer-c", "dealer-d", "buyer-3"]' WHEN 'rfq-sample-24' THEN '["dealer-a", "dealer-b", "dealer-c", "dealer-d"]' WHEN 'rfq-sample-25' THEN '["dealer-a", "dealer-b", "dealer-c", "dealer-e"]' WHEN 'rfq-sample-26' THEN '["dealer-a", "dealer-b", "dealer-c", "buyer-2"]' ELSE invited_dealers END
WHERE is_sample = 1 AND status = 'open' AND id IN ('rfq-sample-1','rfq-sample-sell-1','rfq-sample-3','rfq-sample-4','rfq-sample-5','rfq-sample-6','rfq-sample-7','rfq-sample-8','rfq-sample-9','rfq-sample-10','rfq-sample-11','rfq-sample-12','rfq-sample-13','rfq-sample-14','rfq-sample-15','rfq-sample-16','rfq-sample-17','rfq-sample-18','rfq-sample-19','rfq-sample-20','rfq-sample-21','rfq-sample-22','rfq-sample-23','rfq-sample-24','rfq-sample-25','rfq-sample-26')
  AND NOT EXISTS (SELECT 1 FROM trades t WHERE t.rfq_id = rfqs.id);
INSERT OR IGNORE INTO quotes (id, rfq_id, dealer_id, unit_cents,
  shipping_cents, grade, lead_days, warranty_months, status, is_sample,
  created_at, expires_at)
WITH v(id, rfq_id, dealer_id, unit_cents, shipping_cents, grade,
  lead_days, warranty_months, status, is_sample, created_at,
  expires_at) AS (VALUES
  ('quote-sample-sell-d','rfq-sample-sell-1','dealer-d',9350000,0,'B',18,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-3-d','rfq-sample-3','dealer-d',20400000,250000,'C',40,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-4-e','rfq-sample-4','dealer-e',35800000,250000,'B',55,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-5-e','rfq-sample-5','dealer-e',46500000,250000,'A',85,24,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-6-e','rfq-sample-6','dealer-e',53800000,250000,'A',85,24,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-8-d','rfq-sample-8','dealer-d',15400000,250000,'B',40,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-9-d','rfq-sample-9','dealer-d',9450000,250000,'B',40,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-10-d','rfq-sample-10','dealer-d',20800000,250000,'B',25,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-11-e','rfq-sample-11','dealer-e',47200000,250000,'A',55,24,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-12-e','rfq-sample-12','dealer-e',34400000,250000,'C',40,6,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-14-a','rfq-sample-14','dealer-a',52500000,0,'A',80,0,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-15-d','rfq-sample-15','dealer-d',15200000,250000,'B',40,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-16-d','rfq-sample-16','dealer-d',19800000,250000,'C',25,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-16-e','rfq-sample-16','dealer-e',20400000,500000,'B',28,18,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-17-e','rfq-sample-17','dealer-e',8550000,250000,'B',40,6,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-19-e','rfq-sample-19','dealer-e',36100000,250000,'B',40,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-20-d','rfq-sample-20','dealer-d',9400000,250000,'C',25,6,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-22-e','rfq-sample-22','dealer-e',21100000,250000,'B',40,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-23-d','rfq-sample-23','dealer-d',16100000,250000,'B',40,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-24-d','rfq-sample-24','dealer-d',48100000,250000,'A',55,24,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-25-e','rfq-sample-25','dealer-e',10050000,250000,'C',25,6,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),
  ('quote-sample-26-b','rfq-sample-26','dealer-b',33900000,250000,'B',40,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL))
SELECT * FROM v
WHERE EXISTS (SELECT 1 FROM rfqs r WHERE r.id = v.rfq_id
  AND r.status = 'open');
INSERT INTO audit_events (rfq_id, entity_type, entity_id, actor_id,
  event, detail_json, created_at)
SELECT r.id, 'rfq', r.id, r.buyer_id, 'rfq_created',
  json_object('gpu', r.gpu, 'quantity', r.quantity, 'side', r.side,
    'sample', json('true')), r.created_at FROM rfqs r
WHERE r.is_sample = 1 AND NOT EXISTS (SELECT 1 FROM audit_events a
  WHERE a.rfq_id = r.id AND a.event = 'rfq_created');
INSERT INTO audit_events (rfq_id, entity_type, entity_id, actor_id,
  event, detail_json, created_at)
SELECT q.rfq_id, 'quote', q.id, q.dealer_id, 'quote_submitted',
  json_object('sample', json('true')),
  q.created_at FROM quotes q
WHERE q.is_sample = 1 AND NOT EXISTS (SELECT 1 FROM audit_events a
  WHERE a.entity_type = 'quote' AND a.entity_id = q.id
    AND a.event = 'quote_submitted');
INSERT INTO notifications (recipient_id, event_type, rfq_id,
  detail_json, created_at, channel, status)
SELECT je.value, 'rfq_published', r.id,
  json_object('side', r.side, 'gpu', r.gpu, 'quantity', r.quantity,
    'quote_deadline_at', r.quote_deadline_at, 'sample', json('true')),
  r.created_at, 'in_app', 'pending'
FROM rfqs r, json_each(r.invited_dealers) je
WHERE r.is_sample = 1 AND je.value != r.buyer_id
  AND NOT EXISTS (SELECT 1 FROM notifications n
    WHERE n.recipient_id = je.value AND n.rfq_id = r.id
      AND n.event_type = 'rfq_published');
INSERT INTO notifications (recipient_id, event_type, rfq_id,
  detail_json, created_at, channel, status)
SELECT je.value, 'quote_deadline', r.id,
  json_object('side', r.side, 'gpu', r.gpu,
    'due_at', r.quote_deadline_at, 'sample', json('true')),
  r.created_at, 'in_app', 'pending'
FROM rfqs r, json_each(r.invited_dealers) je
WHERE r.is_sample = 1 AND je.value != r.buyer_id
  AND NOT EXISTS (SELECT 1 FROM notifications n
    WHERE n.recipient_id = je.value AND n.rfq_id = r.id
      AND n.event_type = 'quote_deadline');

-- Canonical condition backfill (lazy terminology migration): fill the
-- canonical condition columns from the legacy grade letters. Only NULL
-- values are touched, so AS_IS rows are never overwritten. On a
-- database created before the canonical columns existed, let the
-- Worker bootstrap add the columns first (additive ALTER TABLE in
-- ensureCoreSchema), then this block is safe to re-run.
UPDATE rfqs SET condition_minimum = CASE grade_minimum
  WHEN 'A' THEN 'NEW' WHEN 'B' THEN 'REFURBISHED'
  WHEN 'D' THEN 'AS_IS' ELSE 'USED' END
  WHERE condition_minimum IS NULL;
UPDATE quotes SET condition = CASE grade
  WHEN 'A' THEN 'NEW' WHEN 'B' THEN 'REFURBISHED'
  WHEN 'D' THEN 'AS_IS' ELSE 'USED' END
  WHERE condition IS NULL;
-- Sample AS_IS lane: one labelled Sample request/quote pair carries
-- AS_IS so the lane is visible on the board (mirrors the Worker
-- SAMPLE_DISTRIBUTION_SQL top-up for already-bootstrapped databases).
UPDATE rfqs SET condition_minimum = 'AS_IS'
  WHERE id = 'rfq-sample-25' AND is_sample = 1 AND status = 'open';
UPDATE quotes SET condition = 'AS_IS'
  WHERE id = 'quote-sample-25-a' AND is_sample = 1
    AND status = 'submitted';

-- ------------------------------- seed: cited real market data (labelled real)
-- Generated from src/market_seed.json, which is derived only from values
-- cited in docs/DATA_SOURCES.md (accessed 2026-12-26). Reference values,
-- median asks and rental list-price medians — not executed trades.
INSERT OR IGNORE INTO market_observations (kind, source, source_url,
  metric, gpu, configuration, condition, value_cents, value_low_cents,
  value_high_cents, unit, observed_date, accessed_date, note) VALUES
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals/a100', 'reference_value', 'A100', 'HGX 8x80GB node', 'used', 9520000, NULL, NULL, 'usd_per_node', '2026-08-31', '2026-12-26', 'Oct 2026 Rack Report, data through Aug 2026; appraisal/reference, not a live quote'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals/h100', 'reference_value', 'H100', 'HGX 8x80GB node', 'used', 19500000, NULL, NULL, 'usd_per_node', '2026-08-31', '2026-12-26', 'Oct 2026 Rack Report, data through Aug 2026'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals/h200', 'reference_value', 'H200', 'HGX 8x141GB node', 'used', 34850000, NULL, NULL, 'usd_per_node', '2026-08-31', '2026-12-26', 'Limited sample per source'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals/b200', 'reference_value', 'B200', 'HGX 8-GPU node', 'new', NULL, 36000000, 47000000, 'usd_per_node', '2026-08-31', '2026-12-26', 'Indicative range, not a point price'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals/b300', 'reference_value', 'B300', 'HGX 8-GPU node', 'new', NULL, 40000000, 52000000, 'usd_per_node', '2026-08-31', '2026-12-26', 'Volume $400k-$450k / single-unit $490k-$520k per source; stored as full range'),
  ('cited', 'FastGPU', 'https://fastgpu.co/gpu-server-prices/h100-sxm', 'median_ask', 'H100', '8-GPU server', 'new', 21500000, 18300000, 29900000, 'usd_per_node', '2026-12-26', '2026-12-26', 'Median seller asking price; asks are not transaction prices; tax/shipping extra'),
  ('cited', 'FastGPU', 'https://fastgpu.co/gpu-server-prices/h100-sxm', 'median_ask', 'H100', '8-GPU server', 'used', 19600000, 16300000, 21500000, 'usd_per_node', '2026-12-26', '2026-12-26', 'Median seller asking price; asks are not transaction prices; tax/shipping extra'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/price-index', 'rental_median', 'A100', 'A100 80GB SXM4', 'n/a', 224, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price median, 16 providers; not a hardware value'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/price-index', 'rental_median', 'H100', 'H100 SXM5', 'n/a', 448, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price median, 24 providers; not a hardware value'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/price-index', 'rental_median', 'H200', 'H200 SXM5', 'n/a', 540, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price median, 19 providers; not a hardware value'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/price-index', 'rental_median', 'B200', 'B200', 'n/a', 929, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price median, 13 providers; not a hardware value'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/price-index', 'rental_median', 'B300', 'B300', 'n/a', 1055, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price median, 14 providers; not a hardware value');
-- Cited top-up 2026-12-26: FastGPU asks, gpucompare rental medians,
-- American Compute bare-card/rack appraisals (docs/DATA_SOURCES.md).
INSERT OR IGNORE INTO market_observations (kind, source, source_url,
  metric, gpu, configuration, condition, value_cents, value_low_cents,
  value_high_cents, unit, observed_date, accessed_date, note) VALUES
  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'median_ask', 'B300', '8-GPU server', 'new', 53500000, 47500000, 61300000, 'usd_per_node', '2026-12-23', '2026-12-26', 'Median public asking price, 11 listings read 2026-12-23; asks are not transaction prices'),
  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'median_ask', 'B200', '8-GPU server', 'new', 47500000, 44400000, 50000000, 'usd_per_node', '2026-12-23', '2026-12-26', 'Median public asking price, 11 listings read 2026-12-23; asks are not transaction prices'),
  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'median_ask', 'H200', '8-GPU server', 'new', 35100000, 33200000, 36200000, 'usd_per_node', '2026-12-23', '2026-12-26', 'Median public asking price, 5 listings read 2026-12-23; asks are not transaction prices'),
  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'median_ask', 'RTX PRO 6000', '8-GPU server', 'new', 17640000, 12400000, 19080000, 'usd_per_node', '2026-12-23', '2026-12-26', 'Median public asking price, 7 listings read 2026-12-23; asks are not transaction prices'),
  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'median_ask', 'A100', '8-GPU server 80GB', 'used', 6875000, 6750000, 7000000, 'usd_per_node', '2026-12-23', '2026-12-26', 'Median public asking price, 2 listings read 2026-12-23; asks are not transaction prices'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'MI300X', 'AMD Instinct MI300X 192GB', 'n/a', 365, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 6 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'L40S', 'NVIDIA L40S 48GB', 'n/a', 167, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 19 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'RTX 4090', 'NVIDIA RTX 4090 24GB', 'n/a', 69, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 3 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'RTX 5090', 'NVIDIA RTX 5090 32GB', 'n/a', 115, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 3 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'GH200', 'NVIDIA GH200 96GB', 'n/a', 252, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 5 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'A100', 'NVIDIA A100 80GB PCIe', 'n/a', 478, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 3 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'RTX PRO 6000', 'NVIDIA RTX PRO 6000 Blackwell 96GB', 'n/a', 450, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 7 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'A40', 'NVIDIA A40 48GB', 'n/a', 186, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 3 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'L4', 'NVIDIA L4 24GB', 'n/a', 102, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 8 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'T4', 'NVIDIA T4 16GB', 'n/a', 105, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 3 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'H100', 'H100 NVL bare card', 'used', NULL, 2100000, 2300000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'H100', 'H100 PCIe bare card', 'used', NULL, 1600000, 2400000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'H100', 'H100 SXM bare card', 'used', NULL, 1000000, 1400000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'L40S', 'L40S PCIe bare card', 'used', NULL, 550000, 680000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'L4', 'L4 PCIe bare card', 'used', NULL, 210000, 240000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'A100', 'A100 SXM4 80GB bare card', 'used', NULL, 470000, 540000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'A100', 'A100 PCIe 40GB bare card', 'used', NULL, 420000, 500000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'MI210', 'AMD Instinct MI210 64GB bare card', 'used', NULL, 400000, 430000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'A40', 'A40 PCIe bare card', 'used', NULL, 370000, 390000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'B300', 'GB300 NVL72 rack', 'new', NULL, 800000000, 860000000, 'usd_per_rack', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'RTX PRO 6000', 'RTX PRO 6000 8-GPU server', 'new', NULL, 10000000, 15000000, 'usd_per_node', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote');

-- Cited top-up 2026-12-27: 18 more observations (56 total):
-- gpucompare rental medians, American Compute used bare-card
-- appraisals, FastGPU lowest 8-GPU-machine rents (docs/DATA_SOURCES.md).
INSERT OR IGNORE INTO market_observations (kind, source, source_url,
  metric, gpu, configuration, condition, value_cents, value_low_cents,
  value_high_cents, unit, observed_date, accessed_date, note, is_sample,
  asset_type) VALUES
  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'RTX A6000', 'NVIDIA RTX A6000 48GB', 'n/a', 57, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Rental list-price market median, 5 providers, checked 2026-12-27 02:25 UTC; not a hardware value', 0, 'bare'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'RTX 4000 Ada', 'NVIDIA RTX 4000 Ada 20GB', 'n/a', 76, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Rental list-price market median, 3 providers, checked 2026-12-27 02:25 UTC; not a hardware value', 0, 'bare'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'RTX 6000 Ada', 'NVIDIA RTX 6000 Ada 48GB', 'n/a', 81, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Rental list-price market median, 5 providers, checked 2026-12-27 02:25 UTC; not a hardware value', 0, 'bare'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'L40', 'NVIDIA L40 48GB', 'n/a', 95, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Rental list-price market median, 5 providers, checked 2026-12-27 02:25 UTC; not a hardware value', 0, 'bare'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'A10', 'NVIDIA A10 24GB', 'n/a', 142, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Rental list-price market median, 5 providers, checked 2026-12-27 02:25 UTC; not a hardware value', 0, 'bare'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'A100', 'NVIDIA A100 40GB SXM4', 'n/a', 301, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Rental list-price market median, 6 providers, checked 2026-12-27 02:25 UTC; not a hardware value', 0, 'bare'),
  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'H100', 'NVIDIA H100 NVL 94GB', 'n/a', 328, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Rental list-price market median, 3 providers, checked 2026-12-27 02:25 UTC; not a hardware value', 0, 'bare'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'L40', 'L40 PCIe bare card', 'used', NULL, 300000, 430000, 'usd_per_gpu', '2026-12-27', '2026-12-27', 'Latest appraisal/ballpark figure on source page accessed 2026-12-27; not a live quote', 0, 'bare'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'A10', 'A10 PCIe bare card', 'used', NULL, 140000, 190000, 'usd_per_gpu', '2026-12-27', '2026-12-27', 'Latest appraisal/ballpark figure on source page accessed 2026-12-27; not a live quote', 0, 'bare'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'A30', 'A30 PCIe bare card', 'used', NULL, 170000, 190000, 'usd_per_gpu', '2026-12-27', '2026-12-27', 'Latest appraisal/ballpark figure on source page accessed 2026-12-27; not a live quote', 0, 'bare'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'MI100', 'AMD Instinct MI100 32GB bare card', 'used', NULL, 99000, 120000, 'usd_per_gpu', '2026-12-27', '2026-12-27', 'Latest appraisal/ballpark figure on source page accessed 2026-12-27; not a live quote', 0, 'bare'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'A100', 'A100 SXM4 40GB bare card', 'used', NULL, 170000, 200000, 'usd_per_gpu', '2026-12-27', '2026-12-27', 'Latest appraisal/ballpark figure on source page accessed 2026-12-27; not a live quote', 0, 'bare'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'T4', 'Tesla T4 bare card', 'used', NULL, 51000, 58000, 'usd_per_gpu', '2026-12-27', '2026-12-27', 'Latest appraisal/ballpark figure on source page accessed 2026-12-27; not a live quote', 0, 'bare'),
  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'V100', 'Tesla V100 PCIe 32GB bare card', 'used', NULL, 76000, 83000, 'usd_per_gpu', '2026-12-27', '2026-12-27', 'Latest appraisal/ballpark figure on source page accessed 2026-12-27; not a live quote', 0, 'bare'),
  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'rental_low', 'B300', 'B300 in 8-GPU machine', 'n/a', 715, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Lowest live rent per GPU-hour at a cloud renting eight in one machine, as of 2026-12-27; rental list price, not a hardware value', 0, 'bare'),
  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'rental_low', 'B200', 'B200 in 8-GPU machine', 'n/a', 587, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Lowest live rent per GPU-hour at a cloud renting eight in one machine, as of 2026-12-27; rental list price, not a hardware value', 0, 'bare'),
  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'rental_low', 'H200', 'H200 in 8-GPU machine', 'n/a', 314, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Lowest live rent per GPU-hour at a cloud renting eight in one machine, as of 2026-12-27; rental list price, not a hardware value', 0, 'bare'),
  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'rental_low', 'H100', 'H100 SXM in 8-GPU machine', 'n/a', 245, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Lowest live rent per GPU-hour at a cloud renting eight in one machine, as of 2026-12-27; rental list price, not a hardware value', 0, 'bare');

-- Multi-format intake: messy submissions (phone notes, email, CSV/Excel
-- exports, PDF/screenshot extracted text) scanned through PII redaction,
-- prompt-injection guardrails and deterministic (+ optional LLM)
-- extraction. ONLY redacted content is stored. A human confirms before
-- anything becomes an RFQ/quote; intake never auto-awards.
CREATE TABLE IF NOT EXISTS intake_submissions (
    id                    TEXT PRIMARY KEY,
    actor_id              TEXT NOT NULL REFERENCES participants(id),
    source_type           TEXT NOT NULL CHECK (source_type IN (
                            'text','phone_note','email','csv','excel_csv',
                            'pdf_text','image_text','image','json','toml')),
    filename              TEXT,
    content_hash          TEXT NOT NULL,  -- SHA-256 of redacted content
    redacted_content      TEXT NOT NULL,  -- PII-masked; raw never stored
    status                TEXT NOT NULL CHECK (status IN (
                            'draft','needs_review','rejected','confirming','confirmed')),
    extraction_json       TEXT NOT NULL DEFAULT '{}',
    guardrails_json       TEXT NOT NULL DEFAULT '{}',
    confirmed_entity_type TEXT,
    confirmed_entity_id   TEXT,
    created_at            TEXT NOT NULL,
    confirmed_at          TEXT,
    confirm_claimed_at    TEXT,
    confirm_claim_token   TEXT
);
CREATE INDEX IF NOT EXISTS idx_intake_actor ON intake_submissions(actor_id);
CREATE INDEX IF NOT EXISTS idx_intake_hash ON intake_submissions(actor_id, content_hash);
-- One confirmed entity per intake, enforced in the database as well as
-- by the atomic draft/needs_review -> confirming claim in the Worker.
CREATE UNIQUE INDEX IF NOT EXISTS idx_intake_confirmed_entity
  ON intake_submissions(confirmed_entity_id)
  WHERE confirmed_entity_id IS NOT NULL;

-- Agent identity: every automated surface (web/cli/api/email/phone/mcp)
-- acts under its own UID, owned by a verified participant, with narrow
-- scopes. Agents can NEVER bind an award or release settlement — those
-- remain human-only. Only the SHA-256 hash of the agent token is stored.
CREATE TABLE IF NOT EXISTS agents (
    agent_uid            TEXT PRIMARY KEY,
    owner_participant_id TEXT NOT NULL REFERENCES participants(id),
    name                 TEXT NOT NULL,
    surface              TEXT NOT NULL CHECK (surface IN
                           ('web','cli','api','email','phone','mcp')),
    scopes_json          TEXT NOT NULL DEFAULT '["read","intake:create"]',
    token_hash           TEXT NOT NULL,  -- SHA-256 hex; raw shown once
    status               TEXT NOT NULL DEFAULT 'active'
                         CHECK (status IN ('active','revoked')),
    created_at           TEXT NOT NULL,
    last_seen_at         TEXT,
    revoked_at           TEXT,
    is_sample            INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_agents_owner ON agents(owner_participant_id);

-- Immutable agent action log: append-only, hash-chained. Each entry
-- commits to the previous entry_hash, so tampering with history breaks
-- verification (GET /api/audit/verify). Triggers block UPDATE/DELETE.
CREATE TABLE IF NOT EXISTS agent_actions (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_uid          TEXT NOT NULL REFERENCES agents(agent_uid),
    owner_id           TEXT NOT NULL REFERENCES participants(id),
    action             TEXT NOT NULL,
    entity_type        TEXT,
    entity_id          TEXT,
    payload_hash       TEXT NOT NULL,  -- SHA-256 of canonical payload
    confidence         REAL,
    threshold_decision TEXT NOT NULL CHECK (threshold_decision IN
                         ('auto','human_review','rejected')),
    outcome            TEXT NOT NULL DEFAULT 'ok',
    prev_hash          TEXT NOT NULL,
    entry_hash         TEXT NOT NULL UNIQUE,
    created_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_actions_agent
  ON agent_actions(agent_uid, id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_actions_prev_hash
  ON agent_actions(prev_hash);
CREATE TRIGGER IF NOT EXISTS agent_actions_no_update
BEFORE UPDATE ON agent_actions
BEGIN SELECT RAISE(ABORT, 'agent_actions is immutable'); END;
CREATE TRIGGER IF NOT EXISTS agent_actions_no_delete
BEFORE DELETE ON agent_actions
BEGIN SELECT RAISE(ABORT, 'agent_actions is immutable'); END;

-- ------------------------------------------------------------- latency
-- Hardcoded-query indexes: every hot WHERE / JOIN / ORDER BY in
-- src/worker.js has a covering index below, so list/detail/activity/
-- market reads are index seeks, not table scans (verified with
-- EXPLAIN QUERY PLAN in tests + bench/bench_api.mjs). After bulk loads
-- on a real D1 database run ANALYZE once so the planner has statistics.
CREATE INDEX IF NOT EXISTS idx_participants_role
  ON participants(role, id);
CREATE INDEX IF NOT EXISTS idx_rfqs_status_created
  ON rfqs(status, created_at, id);
CREATE INDEX IF NOT EXISTS idx_rfqs_side_status_created
  ON rfqs(side, status, created_at, id);
CREATE INDEX IF NOT EXISTS idx_rfqs_gpu_status_created
  ON rfqs(gpu, status, created_at, id);
CREATE INDEX IF NOT EXISTS idx_rfqs_creator_created
  ON rfqs(buyer_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_quotes_rfq_created
  ON quotes(rfq_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_quotes_dealer_rfq
  ON quotes(dealer_id, rfq_id);
CREATE INDEX IF NOT EXISTS idx_quotes_rfq_status
  ON quotes(rfq_id, status);
CREATE INDEX IF NOT EXISTS idx_trades_status
  ON trades(status);
-- idx_trades_buyer_status / idx_trades_dealer_status are defined once,
-- next to the trades table above.
CREATE INDEX IF NOT EXISTS idx_ledger_account
  ON ledger_entries(account);
CREATE INDEX IF NOT EXISTS idx_audit_rfq_id
  ON audit_events(rfq_id, id);
CREATE INDEX IF NOT EXISTS idx_audit_created_id
  ON audit_events(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_rfq_created_id
  ON audit_events(rfq_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_audit_actor_id
  ON audit_events(actor_id, id);
CREATE INDEX IF NOT EXISTS idx_audit_entity
  ON audit_events(entity_type, entity_id, id);
CREATE INDEX IF NOT EXISTS idx_observations_kind_gpu
  ON market_observations(kind, gpu, unit, observed_date);
CREATE INDEX IF NOT EXISTS idx_observations_kind_date
  ON market_observations(kind, observed_date);
CREATE INDEX IF NOT EXISTS idx_intake_actor_created
  ON intake_submissions(actor_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_intake_actor_status_created
  ON intake_submissions(actor_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_actions_owner_decision
  ON agent_actions(owner_id, threshold_decision, id DESC);

-- Feedback loop + policy engine. Policies are versioned and never edited
-- in place: a new version supersedes the old active row, which is
-- retained for audit. Every intake/agent decision records the policy
-- versions applied (policy_decisions + guardrails.policy in the API).
CREATE TABLE IF NOT EXISTS policies (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    rule_json  TEXT NOT NULL,
    version    INTEGER NOT NULL CHECK (version >= 1),
    status     TEXT NOT NULL DEFAULT 'active'
               CHECK (status IN ('active','draft','superseded')),
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (name, version)
);
CREATE INDEX IF NOT EXISTS idx_policies_name ON policies(name, status);

CREATE TABLE IF NOT EXISTS policy_decisions (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    entity_type          TEXT NOT NULL,
    entity_id            TEXT NOT NULL,
    actor_id             TEXT,
    agent_uid            TEXT,
    policy_versions_json TEXT NOT NULL DEFAULT '{}',
    decision_json        TEXT NOT NULL DEFAULT '[]',
    created_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_policy_decisions_entity
  ON policy_decisions(entity_type, entity_id);

-- Human/agent feedback on extractions and entities. Notes and corrected
-- fields are PII-redacted before storage, same as intake. Corrections
-- feed stats, calibration, drift and eval-case export (learning loop);
-- nothing here auto-changes a policy — humans approve new versions.
CREATE TABLE IF NOT EXISTS feedback (
    id                    INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_id              TEXT NOT NULL REFERENCES participants(id),
    agent_uid             TEXT,
    entity_type           TEXT NOT NULL CHECK (entity_type IN
                            ('intake','extraction','quote','rfq','trade',
                             'agent_action')),
    entity_id             TEXT NOT NULL,
    verdict               TEXT NOT NULL CHECK (verdict IN
                            ('correct','corrected','wrong',
                             'policy_violation')),
    corrected_fields_json TEXT NOT NULL DEFAULT '{}',
    note_redacted         TEXT NOT NULL DEFAULT '',
    policy_tags_json      TEXT NOT NULL DEFAULT '[]',
    confidence            REAL,
    kind                  TEXT,
    source_type           TEXT,
    policy_version        TEXT,
    created_at            TEXT NOT NULL,
    is_sample             INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_feedback_actor ON feedback(actor_id, id);
CREATE INDEX IF NOT EXISTS idx_feedback_entity
  ON feedback(entity_type, entity_id);

INSERT OR IGNORE INTO policies (id, name, rule_json, version, status,
  created_by, created_at) VALUES
  ('pol-confidence-threshold-v1', 'confidence_threshold',
   '{"auto":0.95,"review_floor":0.90}', 1, 'active', 'system',
   '2026-12-26T00:00:00.000Z'),
  ('pol-price-sanity-v1', 'price_sanity',
   '{"min_ratio":0.2,"max_ratio":3}', 1, 'active', 'system',
   '2026-12-26T00:00:00.000Z'),
  ('pol-export-control-review-v1', 'export_control_review',
   '{"destinations":["HK","CN","RU","BY","IR","KP","SY","CU","MM"],"action":"human_review"}',
   1, 'active', 'system', '2026-12-26T00:00:00.000Z'),
  ('pol-pii-redaction-v1', 'pii_redaction',
   '{"mandatory":true}', 1, 'active', 'system',
   '2026-12-26T00:00:00.000Z'),
  ('pol-agent-cannot-bind-v1', 'agent_cannot_bind',
   '{"agent_can_bind":false}', 1, 'active', 'system',
   '2026-12-26T00:00:00.000Z'),
  ('pol-mark-suppression-v1', 'mark_suppression',
   '{"min_n":3}', 1, 'active', 'system', '2026-12-26T00:00:00.000Z');

-- Watchlists, RFQ templates, participant API keys, signed webhooks and
-- the fleet register. Secrets (API keys, webhook secrets) are stored
-- only as SHA-256 hashes and shown once at creation. Webhook delivery
-- is an outbox: rows are signed (HMAC) and left pending; no external
-- send happens in this service.
CREATE TABLE IF NOT EXISTS watchlists (
    id              TEXT PRIMARY KEY,
    participant_id  TEXT NOT NULL REFERENCES participants(id),
    name            TEXT NOT NULL DEFAULT '',
    gpu             TEXT NOT NULL CHECK (gpu IN
                    ('A100','H100','H200','B200','B300','MI300X',
                     'MI325X','MI355X','GAUDI3')),
    condition       TEXT NOT NULL CHECK (condition IN
                    ('new','refurbished','used','as_is')),
    grade           TEXT NOT NULL CHECK (grade IN ('A','B','C','D')),
    side            TEXT NOT NULL DEFAULT 'any'
                    CHECK (side IN ('any','buy','sell')),
    asset_type      TEXT CHECK (asset_type IS NULL OR asset_type IN
                    ('bare','node','rack')),
    max_price_cents INTEGER NOT NULL CHECK (max_price_cents BETWEEN 1
                    AND 1000000000000),
    status          TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active','paused')),
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_watchlists_participant
  ON watchlists(participant_id, status);
CREATE INDEX IF NOT EXISTS idx_watchlists_gpu
  ON watchlists(gpu, status);

CREATE TABLE IF NOT EXISTS rfq_templates (
    id             TEXT PRIMARY KEY,
    participant_id TEXT NOT NULL REFERENCES participants(id),
    name           TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    payload_json   TEXT NOT NULL DEFAULT '{}',
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    UNIQUE (participant_id, name)
);
CREATE INDEX IF NOT EXISTS idx_rfq_templates_participant
  ON rfq_templates(participant_id, name);

CREATE TABLE IF NOT EXISTS api_keys (
    id             TEXT PRIMARY KEY,
    participant_id TEXT NOT NULL REFERENCES participants(id),
    name           TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    key_prefix     TEXT NOT NULL,
    key_hash       TEXT NOT NULL UNIQUE,
    scopes_json    TEXT NOT NULL DEFAULT '["read"]',
    status         TEXT NOT NULL DEFAULT 'active'
                   CHECK (status IN ('active','revoked')),
    created_at     TEXT NOT NULL,
    last_used_at   TEXT,
    expires_at     TEXT,
    revoked_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_api_keys_participant
  ON api_keys(participant_id, status);

CREATE TABLE IF NOT EXISTS webhooks (
    id               TEXT PRIMARY KEY,
    participant_id   TEXT NOT NULL REFERENCES participants(id),
    name             TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    url              TEXT NOT NULL CHECK (length(url) BETWEEN 8 AND 500),
    secret_hash      TEXT NOT NULL,
    event_types_json TEXT NOT NULL DEFAULT '[]',
    status           TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active','disabled')),
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    revoked_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_webhooks_participant
  ON webhooks(participant_id, status);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id              TEXT PRIMARY KEY,
    webhook_id      TEXT NOT NULL REFERENCES webhooks(id),
    participant_id  TEXT NOT NULL REFERENCES participants(id),
    event_type      TEXT NOT NULL,
    rfq_id          TEXT,
    payload_json    TEXT NOT NULL DEFAULT '{}',
    signature       TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','sent','failed')),
    attempts        INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    sent_at         TEXT,
    last_error      TEXT,
    last_attempt_at TEXT,
    last_status_code INTEGER,
    created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_outbox
  ON webhook_deliveries(status, next_attempt_at, created_at);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_participant
  ON webhook_deliveries(participant_id, created_at);

CREATE TABLE IF NOT EXISTS fleet_assets (
    id               TEXT PRIMARY KEY,
    participant_id   TEXT NOT NULL REFERENCES participants(id),
    serial           TEXT NOT NULL CHECK (length(serial) BETWEEN 1 AND 80),
    gpu              TEXT NOT NULL CHECK (gpu IN
                     ('A100','H100','H200','B200','B300','MI300X',
                      'MI325X','MI355X','GAUDI3')),
    condition        TEXT NOT NULL CHECK (condition IN
                     ('new','refurbished','used','as_is')),
    grade            TEXT NOT NULL CHECK (grade IN ('A','B','C','D')),
    asset_type       TEXT NOT NULL DEFAULT 'node'
                     CHECK (asset_type IN ('bare','node','rack')),
    catalog_sku      TEXT,
    location_city    TEXT NOT NULL CHECK (length(location_city) <= 100),
    location_state   TEXT,
    location_country TEXT NOT NULL DEFAULT 'US'
                     CHECK (length(location_country) = 2),
    location_region  TEXT CHECK (location_region IS NULL OR
                     length(location_region) <= 100),
    status           TEXT NOT NULL DEFAULT 'in_service'
                     CHECK (status IN ('in_service','storage','listed',
                      'maintenance','retired','sold')),
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    UNIQUE (participant_id, serial)
);
CREATE INDEX IF NOT EXISTS idx_fleet_participant
  ON fleet_assets(participant_id, status);

-- P2 sample timeline/region repair (idempotent; Sample rows only, so
-- re-running this file on an existing database never rewrites a real
-- quote, participant, or audit row). A Sample quote cannot predate its
-- request, and the seeded expired sell bid expires after it was placed.
UPDATE quotes SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ',
  (SELECT r.created_at FROM rfqs r WHERE r.id = quotes.rfq_id),
  '+30 minutes')
WHERE is_sample = 1 AND created_at <
  (SELECT r.created_at FROM rfqs r WHERE r.id = quotes.rfq_id);
UPDATE quotes SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ',
  created_at, '+24 hours')
WHERE is_sample = 1 AND expires_at IS NOT NULL
  AND expires_at <= created_at;
UPDATE audit_events SET created_at =
  (SELECT q.created_at FROM quotes q WHERE q.id = audit_events.entity_id)
WHERE entity_type = 'quote' AND event = 'quote_submitted'
  AND entity_id LIKE 'quote-sample-%'
  AND EXISTS (SELECT 1 FROM quotes q JOIN rfqs r ON r.id = q.rfq_id
    WHERE q.id = audit_events.entity_id AND q.is_sample = 1
      AND audit_events.created_at < r.created_at);
UPDATE participants SET region = CASE id
  WHEN 'buyer-1' THEN 'US-TX' WHEN 'buyer-2' THEN 'US-VA'
  WHEN 'buyer-3' THEN 'US-CA' WHEN 'dealer-a' THEN 'US-TX'
  WHEN 'dealer-b' THEN 'US-WA' WHEN 'dealer-c' THEN 'HK'
  WHEN 'dealer-d' THEN 'SG' WHEN 'dealer-e' THEN 'DE' ELSE region END
WHERE id IN ('buyer-1','buyer-2','buyer-3','dealer-a','dealer-b',
  'dealer-c','dealer-d','dealer-e')
  AND (region IS NULL OR region = '');
UPDATE participants SET region =
  (SELECT a.region FROM participant_applications a
   WHERE a.participant_id = participants.id)
WHERE (region IS NULL OR region = '')
  AND EXISTS (SELECT 1 FROM participant_applications a
    WHERE a.participant_id = participants.id AND a.region <> '');
