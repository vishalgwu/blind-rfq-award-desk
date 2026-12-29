# Architecture — Blind RFQ Award Desk

One deployed product, plus a Python reference model of the core invariants:

1. **Deployed product** — one Cloudflare Worker (`src/worker.js`)
   serving the console UI (`web/index.html`) and a JSON API (`/api/*`)
   backed by Cloudflare D1 (`db/schema.sql`). State persists
   server-side; the server enforces blindness, compliance, award
   atomicity and settlement legality. Contract: `docs/FULLSTACK.md`.
2. **Python reference core** (`src/rfq_desk.py` + `src/app.py`) —
   standard library + SQLite, zero installs. It models the core
   invariants (RFQ/quote/award/settlement/ledger/mark,
   hardware-catalog and config-axis validation, data pipeline,
   internal draft CLI, metrics/runbook surface) with 26 tests. The
   deployed, authoritative product surface is the Worker above
   (login/auth, invited-only visibility, rank feedback, intake,
   agents, owner, trust, risk controls, workspace); where the two
   differ the Worker wins. `src/app.py` is a localhost-only
   reference server (`X-Org-Id` header identity for local use);
   production identity is Worker session auth, and no `src/*.py`
   file ships in either deployed Worker.

Product spec: `docs/PRODUCT.md`. Workflow: `docs/WORKFLOW.md`.
Intake: `docs/INTAKE_GUARDRAILS.md`. This document describes what
is in code today.

## System diagram

```mermaid
flowchart LR
  subgraph Client["Sites (web/index.html · owner/index.html)"]
    Roles["Dropdown login<br/>Buyer 1-3 / Dealer A-E · Owner"]
    Views["Home · Requests · Prices · Research<br/>Activity · Workspace · People"]
    Roles --> Views
  end
  subgraph Worker["Cloudflare Workers (src/worker.js, SITE=main|owner)"]
    API["/api/* JSON API<br/>session enforcement"]
    Assets["Static assets (./web · ./owner)"]
  end
  DB[("D1 / SQLite<br/>participants, rfqs, quotes, trades,<br/>ledger, audit, idempotency, observations")]
  subgraph Core["Python reference core (repo)"]
    Desk["src/rfq_desk.py domain rules"]
    Pipe["src/pipeline.py cited-data pipeline"]
    CLI["src/rfq_cli.py draft tool"]
    Desk --> Pipe
  end
  Views -->|"fetch /api/*"| API --> DB
  Views -.-> Assets
  Desk -. "core invariants, tested" .-> API
```

## Components

| Component | File | Responsibility |
|---|---|---|
| Sites | `web/index.html`, `owner/index.html` | Buyer/dealer site and separate owner dashboard, one file each, no build step. No domain decisions client-side beyond display |
| Worker API | `src/worker.js` | `/api/*` REST API on D1: role enforcement, buy/sell RFQs, blind quotes, landed-cost ranking, compliance, atomic award, settlement, ledger, audit redaction, settled mark, market history, participants, activity, trade confirmation, reset, health reconciliation |
| D1 schema + seed | `db/schema.sql` | Tables, CHECK/UNIQUE constraints, seeded Sample scenario (26 RFQs, 88 quotes, 8 participants, 6 seeded v1 policies) and 56 cited market observations; the Worker also seeds 5 Sample agents, 8 Sample feedback entries and 5 hash-chain entries for the owner Agents & feedback section; safe to run twice. `src/schema_sql.js` is generated from it (`node scripts/generate_schema_sql.mjs`; `--check` fails if stale) — never edit the generated file by hand |
| Deploy config | `wrangler.jsonc`, `wrangler.owner.jsonc` | Worker names, assets bindings (`./web`, `./owner`), D1 binding `DB`; database ID filled at one-time setup. These are the only deploy configs |
| Domain core | `src/rfq_desk.py` | Reference rules: KYB gating, RFQ + hardware-catalog validation, config-axis compliance, blind quotes, atomic award, settlement machine, double-entry ledger, reconciliation, metrics, audit, SQL settled-only mark, idempotency |
| Core schema | `src/schema.sql` | Single source loaded by core and pipeline; constraints as second line of defence |
| Core HTTP API | `src/app.py` | Localhost (`127.0.0.1`) reference JSON layer (`X-Org-Id` header identity for local use; production identity is Worker session auth); `/health` (reconciliation), `/metrics`, `/ledger/balances`; structured JSON log per request; `--demo` walkthrough |
| Data pipeline | `src/pipeline.py` + `src/market_seed.json` | Cited public market data: validate (schema/range/unit/staleness/duplicates) → idempotent load → cross-source reconciliation flagging disagreement |
| Internal tool | `src/rfq_cli.py` | Messy text → validated RFQ draft; never invents fields (asks questions); dry-run default; human binding acknowledgement to submit; no award command; optional model adapter interface (deterministic no-network adapter by default; the deployed Worker runs gpt-4o extraction behind the same validation gate) |
| Tests | `tests/test_*.mjs`, `tests/test_*.py`, `evals/` | `npm test` runs the real Worker + real `db/schema.sql` against an in-memory D1-shaped fake; `npm run test:python`; `npm run test:evals`. Python tests cover invariants, threaded concurrency, ledger, pipeline, CLI, catalog |

## Roles and privacy (enforced server-side)

Identity comes from the login session (email/password, salted PBKDF2
hashes, hashed session tokens; seeded Sample accounts provide
one-click evaluation access — see `docs/SECURITY.md`). Client role headers cannot
impersonate anyone. Regardless of what the client requests:

- **Creator** (buyer on a buy RFQ, holder on a sell listing) sees all
  quotes ranked by landed cost, full delivery/pickup address, trades,
  ledger and audit for their RFQs — but quotes are anonymised
  pre-award ("Quote 1", …; no dealer id/name in quote, audit,
  activity, notification, watchlist-alert or exposure-error
  payloads). Only the winner is named after award, to trade parties
  only; losers stay anonymised. Owner views see all identities.
  Only the creator can award, with a binding acknowledgement. The
  creator can never bid on their own RFQ.
- **Bidder/dealer** sees only RFQs they are invited to (plus those they quoted on), **only
  their own quote**, and delivery **state only** — never city/street,
  never a rival price, identity or terms. After award they learn
  only their own rank among firm compliant bids (cover = second;
  indicative/withdrawn/non-compliant unranked). The activity/audit
  feed applies the same redaction: rival quote events hidden,
  winning amounts and identities redacted for non-parties.
- **Market** sees cited public data and the settled-trade mark. No
  RFQs, quotes, ledger or audit.

## Data model

Worker/D1 (`db/schema.sql`) and Python core (`src/schema.sql`) share
the shape; the core adds organisations/KYB status and config JSON.

- `participants` / `organizations` — id, name, role/type, verified
  (KYB) status, joined date. Only verified participants can trade.
- `rfqs` — creator, `side` (buy/sell), GPU, quantity 1–1000, condition
  minimum NEW/REFURBISHED/USED/AS_IS (legacy A/B/C/D accepted and
  mapped; canonical `condition_minimum` column authoritative, legacy
  grade column a mirror), warranty floor, max lead days, delivery state
  (public), city/street (private, creator-only), status
  (open/awarded/cancelled), sample flag. Core adds asset type
  (bare/node/rack), GPU slug, config axes with exact pinning, quote
  and delivery deadlines.
- `quotes` — one live quote per bidder per RFQ; unit + shipping in
  **integer cents**; condition, lead days, warranty months, `expires_at`,
  status (submitted/accepted/rejected/withdrawn in core), sample flag.
- `trades` — `UNIQUE(rfq_id)` makes a second trade per RFQ impossible
  at the schema level; winner, payer/payee, landed unit + total cents
  derived server-side, quantity, settlement status.
- `ledger_entries` — double-entry journals: award (Dr receivable /
  Cr payable), payment secured (Dr escrow / Cr receivable), settled
  (Dr payable / Cr escrow), cancel-after-payment (obligation + refund
  journals). Every journal balances; reconciliation proves journals
  balance, escrow equals paid-but-unsettled totals, every trade has
  audit, every award has a trade.
- `audit_events` — append-only; written in the same transaction as
  the change it records; redacted per role on read.
- `idempotency_keys` — key + request hash + stored response. Replay
  returns the original; same key, different payload → 409.
- `market_observations` — cited public data (`kind='cited'`, source
  URL + dates, labelled Real public data) and anonymised settled
  observations, stored separately and never blended.

## Landed cost and compliance

- `landed_total_cents = unit_cents × quantity + shipping_cents` (exact)
- `landed_unit_cents` is that total divided by quantity, rounded to
  the nearest cent, with `landed_remainder_cents` disclosing residue
- Non-compliant reasons (any one disqualifies the quote from winning):
  condition below minimum, lead time over maximum, warranty below floor,
  quote expired. Core adds: quantity below requested, missing config
  axis, exact-axis mismatch, capacity axis below minimum, catalog
  contradictions (form factor / memory).
- Ranking: compliant first, then landed unit cost. The cheapest
  headline can rank last — by design.

## State machines

RFQ: `open → awarded` (via award) or `open → cancelled`. Award
requires binding acknowledgement, verified creator, RFQ open, quote
submitted, unexpired and compliant.

Award atomicity (Worker): the trade row is inserted with
`INSERT … SELECT … WHERE EXISTS (rfq still 'open')` inside one D1
`batch()` transaction; quote accept/reject, RFQ status, ledger journal
and audit rows in the same batch are gated on that trade row existing.
A simultaneous second award writes nothing and returns 409.
`UNIQUE(trades.rfq_id)` is the backstop. Core equivalent:
`BEGIN IMMEDIATE` transaction with the same all-or-nothing semantics,
proven under threaded concurrency in tests.

Settlement:

```
confirmed ──► payment_secured ──► shipped ──► delivered ──► inspection_passed ──► settled
    │               │                 │            │                │
    └─► cancelled   ├─► cancelled     └─► disputed ├─► inspection_failed ─► disputed/cancelled
                    └─► disputed                   └─► disputed
disputed ──► cancelled | settled        settled, cancelled = terminal
```

Transitions use a conditional update on the expected current status;
illegal jumps return 409 with `legal_next`. Inspection failure cannot
reach `settled` directly.

## Price mark and market data

Quantity-weighted median of settlement **receipts** only, per lane
(GPU + asset type + condition) over 90 days, with `n`, unit and
dispersion; value suppressed below n=3. Sample receipts publish
only in separate labelled Sample lanes (`sampleSettledMark`),
never in the real mark.
`GET /api/market/history` returns cited series and settled points as
separate `source_type` values for charting. Cited data enters through
the pipeline validation gate (core) / seeded observations (Worker)
with source and date on every number — see `docs/DATA_SOURCES.md`.
Asks, appraisals and rental medians are never presented as marks.

## API

Worker contract is specified in `docs/FULLSTACK.md` (endpoints, role
rules, error codes, quote view fields). Core API:

```
POST /rfqs                          create RFQ (Idempotency-Key supported)
GET  /rfqs/{id}                     dealer view hides city/street
POST /rfqs/{id}/quotes              submit blind firm quote
GET  /rfqs/{id}/quotes              buyer: all, ranked; dealer: own only
POST /rfqs/{id}/accept-quote        {quote_id, binding_ack: true}
POST /rfqs/{id}/cancel
POST /trades/{id}/transition        {to_status, note}
GET  /trades/{id}/timeline          audit events
GET  /pricing/mark?gpu_slug=h100-sxm5&asset_type=node&grade=USED
GET  /health                        liveness + reconciliation (503 if broken)
GET  /metrics                       counts by state, stuck trades, audit gaps
GET  /ledger/balances               account balances + reconciliation
```

Errors are JSON `{error, code}` (Worker) / `{error}` with HTTP status
(core): 400 missing acknowledgement, 401/403 unverified or wrong
role, 404 unknown, 409 state conflicts (double award, expired quote,
illegal transition, idempotency conflict), 422 validation, 503
database not configured / books do not reconcile.

## Invariants (enforced in code, covered by tests)

1. Integer cents only; totals derived server-side.
2. Unverified participants cannot create, quote, award or settle.
3. Blindness and address privacy enforced in queries, including the
   audit/activity feed — not hidden in the UI.
4. Exactly one accepted quote and one trade per RFQ, under
   concurrency (conditional insert / immediate transaction + unique
   constraints).
5. Expired, non-compliant, or cancelled-RFQ quotes cannot win;
   binding acknowledgement is mandatory; no automated surface can
   award.
6. Settlement follows the legal transition table; every change is
   audited in the same transaction; ledger journals always balance.
7. Price mark = median settled trades with `n` and confidence;
   quotes and cited data never mixed in; no counterparty exposure.
8. Idempotent quote submission and award; replay is safe, key reuse
   with a different payload conflicts.
9. Sample vs cited-real data labelled in database, API and UI.

## Failure modes

| Failure | Detection | Behaviour / recovery |
|---|---|---|
| Two awards race (double-click, two tabs, retry) | 409 to the loser; one trade row | Conditional insert / immediate transaction serialises; unique constraint backstop; loser sees awarded state |
| Client retries quote/award after timeout | Idempotency-Key replay | Original response returned; same key + different payload = 409, original stands |
| Quote expires / RFQ cancelled before award | 422/409 on award | No trade, no journal; creator opens a new RFQ |
| Inspection fails | Settlement blocked from `inspection_failed` | Dispute path; cancel writes escrow refund journals; never force-settle |
| Cancel after payment secured | Ledger refund journals | Escrow returns to zero for the trade; reconciliation stays green |
| Ledger/audit divergence (bug or manual DB edit) | `/api/health` 503, reconciliation check false | Freeze awards, snapshot DB, investigate from audit timeline |
| Database not configured | `/api/*` 503 `db_not_configured` | Static shell still loads; check the D1 binding (`docs/DEPLOYMENT.md`) |
| Bad external market data (stale, wrong unit, duplicate) | Pipeline validation, non-zero exit | Whole batch refused atomically; fix at source, rerun (idempotent) |
| Sources disagree on a price | Reconciliation disagreement flag (>10%) | Report both with dates/definitions; never silently average |
| Crash mid-award | Transaction rollback | Award is all-or-nothing across quotes, RFQ, trade, audit, ledger |
| Stuck settlement | Metrics stuck list (>14 days non-terminal, core) | Runbook escalation: timeline → counterparty → dispute |

## Security / deployment

Security model and production roadmap: `docs/SECURITY.md`.
Deployment and rollback: `docs/DEPLOYMENT.md`; owner site
(16 sections): `docs/OWNER.md`; incidents: `docs/RUNBOOK.md`.

Production roadmap, in priority order: private credentials/OIDC
and a KYB-vendor check behind the KYB queue (Sample accounts provide
one-click evaluation access today); escrow-provider, contract/
e-signature, carrier and inspection integrations behind the
settlement evidence model; email/SMS delivery behind the
notification outbox (signed webhooks already deliver); hosted
alerting, backups and distributed rate limiting.
