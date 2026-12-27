-- Blind RFQ Award Desk schema (SQLite dialect; portable to Postgres with
-- type substitutions). Money is always integer cents. State machines are
-- enforced in application code inside transactions; uniqueness and CHECK
-- constraints below are the second line of defence.

CREATE TABLE IF NOT EXISTS organizations (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    type       TEXT NOT NULL CHECK (type IN ('buyer','dealer','ops')),
    kyb_status TEXT NOT NULL CHECK (kyb_status IN ('verified','pending','rejected'))
);

CREATE TABLE IF NOT EXISTS rfqs (
    id                      TEXT PRIMARY KEY,
    buyer_org_id            TEXT NOT NULL REFERENCES organizations(id),
    direction               TEXT NOT NULL DEFAULT 'BUY',
    asset_type              TEXT NOT NULL CHECK (asset_type IN ('bare','node','rack')),
    gpu_slug                TEXT NOT NULL,
    gpu_count_per_node      INTEGER NOT NULL CHECK (gpu_count_per_node > 0),
    quantity                INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 1000),
    grade_minimum           TEXT NOT NULL CHECK (grade_minimum IN ('A','B','C','D','NEW','REFURBISHED','USED','AS_IS')),  -- legacy grade mirror (A=NEW, B=REFURBISHED, C=USED, AS_IS mirrors to 'C' pre-migration)
    condition_minimum       TEXT CHECK (condition_minimum IS NULL OR condition_minimum IN ('NEW','REFURBISHED','USED','AS_IS')),  -- canonical condition minimum; authoritative when set
    grade_is_exact          INTEGER NOT NULL DEFAULT 0,
    config_json             TEXT NOT NULL DEFAULT '{}',
    exact_axes_json         TEXT NOT NULL DEFAULT '[]',
    delivery_state          TEXT NOT NULL,
    delivery_city_private   TEXT,  -- never exposed to dealers pre-award
    delivery_street_private TEXT,  -- never exposed to dealers pre-award
    delivery_deadline       TEXT,
    max_lead_time_days      INTEGER,
    quote_deadline_at       TEXT NOT NULL,
    warranty_min_months     INTEGER NOT NULL DEFAULT 0,
    status                  TEXT NOT NULL DEFAULT 'open'
                            CHECK (status IN ('open','awarded','cancelled','expired')),
    version                 INTEGER NOT NULL DEFAULT 1,
    created_at              TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quotes (
    id                TEXT PRIMARY KEY,
    rfq_id            TEXT NOT NULL REFERENCES rfqs(id),
    dealer_org_id     TEXT NOT NULL REFERENCES organizations(id),
    unit_price_cents  INTEGER NOT NULL CHECK (unit_price_cents > 0),
    shipping_cents    INTEGER NOT NULL DEFAULT 0 CHECK (shipping_cents >= 0),
    quantity_offered  INTEGER NOT NULL CHECK (quantity_offered > 0),
    grade_offered     TEXT NOT NULL CHECK (grade_offered IN ('A','B','C','D','NEW','REFURBISHED','USED','AS_IS')),  -- legacy grade mirror, see rfqs.grade_minimum
    condition         TEXT CHECK (condition IS NULL OR condition IN ('NEW','REFURBISHED','USED','AS_IS')),  -- canonical condition offered; authoritative when set
    lead_time_days    INTEGER NOT NULL CHECK (lead_time_days >= 0),
    warranty_months   INTEGER NOT NULL CHECK (warranty_months >= 0),
    config_json       TEXT NOT NULL DEFAULT '{}',
    status            TEXT NOT NULL DEFAULT 'submitted'
                      CHECK (status IN ('submitted','accepted','rejected','expired')),
    expires_at        TEXT NOT NULL,
    created_at        TEXT NOT NULL,
    UNIQUE (rfq_id, dealer_org_id)  -- one quote per dealer per RFQ
);

CREATE TABLE IF NOT EXISTS trades (
    id                TEXT PRIMARY KEY,
    rfq_id            TEXT NOT NULL UNIQUE REFERENCES rfqs(id),  -- one trade per RFQ
    accepted_quote_id TEXT NOT NULL UNIQUE REFERENCES quotes(id),
    buyer_org_id      TEXT NOT NULL REFERENCES organizations(id),
    dealer_org_id     TEXT NOT NULL REFERENCES organizations(id),
    unit_price_cents  INTEGER NOT NULL CHECK (unit_price_cents > 0),
    quantity          INTEGER NOT NULL CHECK (quantity > 0),
    total_price_cents INTEGER NOT NULL CHECK (total_price_cents > 0),
    status            TEXT NOT NULL DEFAULT 'confirmed',
    version           INTEGER NOT NULL DEFAULT 1,
    created_at        TEXT NOT NULL,
    settled_at        TEXT
);

-- Double-entry settlement ledger. Every journal_id group must balance:
-- SUM(debit_cents) = SUM(credit_cents). Enforced in code + reconciliation.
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

-- Append-only audit trail: one row per state change, written in the same
-- transaction as the change it records.
CREATE TABLE IF NOT EXISTS audit_events (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    entity_type  TEXT NOT NULL,
    entity_id    TEXT NOT NULL,
    actor_org_id TEXT,
    event_type   TEXT NOT NULL,
    old_status   TEXT,
    new_status   TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_events(entity_type, entity_id);

CREATE TABLE IF NOT EXISTS idempotency_keys (
    org_id        TEXT NOT NULL,
    key           TEXT NOT NULL,
    endpoint      TEXT NOT NULL,
    request_hash  TEXT NOT NULL,
    response_json TEXT NOT NULL,
    PRIMARY KEY (org_id, key, endpoint)
);

-- External market observations loaded by src/pipeline.py. Idempotent load:
-- the UNIQUE constraint makes a rerun a no-op for identical rows.
CREATE TABLE IF NOT EXISTS market_observations (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    source        TEXT NOT NULL,
    source_url    TEXT NOT NULL,
    metric        TEXT NOT NULL,  -- reference_value | median_ask | rental_median
    gpu_slug      TEXT NOT NULL,
    configuration TEXT NOT NULL,
    condition     TEXT NOT NULL,  -- NEW | REFURBISHED | USED | AS_IS | n/a (rental)
    value_cents   INTEGER,        -- point value, integer cents
    value_low_cents  INTEGER,     -- range low when source gives a range
    value_high_cents INTEGER,     -- range high when source gives a range
    unit          TEXT NOT NULL,  -- usd_per_node | usd_per_gpu_hour
    observed_date TEXT NOT NULL,  -- date the figure describes, ISO
    accessed_date TEXT NOT NULL,  -- date we fetched the source, ISO
    note          TEXT NOT NULL DEFAULT '',
    UNIQUE (source, metric, gpu_slug, configuration, condition, observed_date, unit)
);
CREATE INDEX IF NOT EXISTS idx_market_gpu ON market_observations(gpu_slug, condition);
