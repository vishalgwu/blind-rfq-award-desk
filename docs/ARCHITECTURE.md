# Architecture — Blind RFQ Award Desk

One deployed product, plus a Python reference model of a subset:

1. **Deployed product** — one Cloudflare Worker (`src/worker.js`)
   serving the console UI (`web/index.html`) and a JSON API (`/api/*`)
   backed by Cloudflare D1 (`db/schema.sql`). State persists
   server-side; the server enforces blindness, compliance, award
   atomicity and settlement legality. Contract: `docs/FULLSTACK.md`.
2. **Python reference core** (`src/rfq_desk.py` + `src/app.py`) —
   standard library + SQLite, zero installs. A subset model:
   RFQ/quote/award/settlement/ledger/mark, hardware-catalog and
   config-axis validation, data pipeline, internal draft CLI,
   metrics/runbook surface; 22 tests. It is not deployed and does
   not implement login/auth, invited-only visibility, rank
   feedback, intake, agents, owner, trust, risk controls or
   workspace — the Worker above is the authoritative surface, and
   where the two differ the Worker wins. `src/app.py` is a
   localhost-only reference server with zero real authentication
   (identity is just an `X-Org-Id` header): never deploy it or
   expose it on a network. No `src/*.py` file is part of either
   deployed Worker.

Product spec and roadmap: `docs/PRODUCT.md`. Intake/guardrails are a
parallel in-progress track (see `docs/PRODUCT.md`); this document
describes what is in code today.

## System diagram

```mermaid
flowchart LR
  subgraph Client["Console UI (web/index.html)"]
    Roles["Role switcher<br/>Buyer / Dealer A-C / Market"]
    Views["Dashboard · RFQs · Market<br/>Activity · Participants · Settings"]
    Roles --> Views
  end
  subgraph Worker["Cloudflare Worker (src/worker.js)"]
    API["/api/* JSON API<br/>x-role / x-actor enforcement"]
    Assets["Static assets (./web)"]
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
  Desk -. "subset invariants, tested" .-> API
```

## Components

| Component | File | Responsibility |
|---|---|---|
| Console UI | `web/index.html` | Single-file enterprise console: sidebar nav, role switcher, dashboard KPIs/chart, RFQ list/create/detail, blind quote table, award confirmation modal, settlement stepper, market board, activity, participants, settings. No domain decisions client-side beyond display |
| Worker API | `src/worker.js` | `/api/*` REST API on D1: role enforcement, buy/sell RFQs, blind quotes, landed-cost ranking, compliance, atomic award, settlement, ledger, audit redaction, settled mark, market history, participants, activity, trade confirmation, reset, health reconciliation |
| D1 schema + seed | `db/schema.sql` | Tables, CHECK/UNIQUE constraints, seeded Sample scenario (26 RFQs, 88 quotes, 8 participants) and 56 cited market observations; safe to run twice. `src/schema_sql.js` is generated from it (`node scripts/generate_schema_sql.mjs`; `--check` fails if stale) — never edit the generated file by hand |
| Deploy config | `wrangler.jsonc`, `wrangler.owner.jsonc` | Worker names, assets bindings (`./web`, `./owner`), D1 binding `DB`; database ID filled at one-time setup. These are the only deploy configs — the former Netlify/Vercel/Render static-host files were removed as stale |
| Domain core | `src/rfq_desk.py` | Reference rules: KYB gating, RFQ + hardware-catalog validation, config-axis compliance, blind quotes, atomic award, settlement machine, double-entry ledger, reconciliation, metrics, audit, SQL settled-only mark, idempotency |
| Core schema | `src/schema.sql` | Single source loaded by core and pipeline; constraints as second line of defence |
| Core HTTP API | `src/app.py` | Reference only, not deployed: localhost (`127.0.0.1`) thin JSON layer with zero real auth (`X-Org-Id` identity stub — never expose on a network); `/health` (reconciliation), `/metrics`, `/ledger/balances`; structured JSON log per request; `--demo` walkthrough |
| Data pipeline | `src/pipeline.py` + `src/market_seed.json` | Cited public market data: validate (schema/range/unit/staleness/duplicates) → idempotent load → cross-source reconciliation flagging disagreement |
| Internal tool | `src/rfq_cli.py` | Messy text → validated RFQ draft; never invents fields (asks questions); dry-run default; human binding acknowledgement to submit; no award command; optional model adapter interface (shipped adapter is a labelled no-key stub) |
| Tests | 157 Node tests across `tests/test_*.mjs` (worker, auth, owner, red-team, catalog, receipts, quote types, trust, risk, workspace); 22 Python tests (`tests/test_rfq_desk.py` + `tests/test_hardening.py`); 52 intake evals | Node tests run the real Worker + real `db/schema.sql` against an in-memory D1-shaped fake: `node --test tests/test_worker.mjs tests/test_auth.mjs tests/test_owner.mjs tests/test_redteam.mjs tests/test_catalog.mjs tests/test_receipts.mjs tests/test_quote_types.mjs tests/test_trust.mjs tests/test_risk.mjs tests/test_workspace.mjs`. Python tests cover invariants, threaded concurrency, ledger, pipeline, CLI, catalog |

## Roles and privacy (enforced server-side)

Identity is `x-role` + `x-actor` against seeded verified participants
(sample accounts; see honest limits). Regardless of what the client
requests:

- **Creator** (buyer on a buy RFQ, holder on a sell listing) sees all
  quotes ranked by landed cost, full delivery/pickup address, trades,
  ledger and audit for their RFQs — but quotes are anonymised
  pre-award ("Quote 1", …; no dealer id/name in quote, audit,
  activity, notification, watchlist-alert or exposure-error
  payloads). Only the winner is named after award, to trade parties
  only; losers stay anonymised. Owner views see all identities.
  Only the creator can award, with a binding acknowledgement. The
  creator can never bid on their own RFQ.
- **Bidder/dealer** sees open RFQs plus those they quoted on, **only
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

- `landed_unit_cents = unit_cents + floor(shipping_cents / quantity)`
- `landed_total_cents = landed_unit_cents × rfq.quantity`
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

Median of **settled** trades only, with observation count `n` and
confidence (`no data` n=0, `low` n<3, `normal` otherwise).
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
| Database not yet provisioned | `/api/*` 503 `db_not_configured` | Static shell still loads and shows API-offline banner; run one-time D1 setup (`docs/FULLSTACK.md`) |
| Bad external market data (stale, wrong unit, duplicate) | Pipeline validation, non-zero exit | Whole batch refused atomically; fix at source, rerun (idempotent) |
| Sources disagree on a price | Reconciliation disagreement flag (>10%) | Report both with dates/definitions; never silently average |
| Crash mid-award | Transaction rollback | Award is all-or-nothing across quotes, RFQ, trade, audit, ledger |
| Stuck settlement | Metrics stuck list (>14 days non-terminal, core) | Runbook escalation: timeline → counterparty → dispute |

## Security / privacy posture

- Role enforcement is server-side on every endpoint; blindness and
  address privacy hold even for a hand-crafted API client.
- Sample accounts, no passwords: anyone with the link can pick a role
  or reset the Sample scenario. Deliberate for a reviewable product;
  production requires real auth (sessions/OIDC), KYB vendor checks
  and per-organisation authorisation. This is a documented boundary,
  not a production auth design.
- No secrets in the repo: the D1 database ID is an identifier, filled
  in at setup; any future model/API keys belong in platform secrets,
  never in files.
- Only `web/` is published as static assets; source, tests and docs
  are not part of the deployed site. Security headers in
  `web/_headers` where the host supports them.

## Deployment architecture

One Cloudflare Worker on the free plan: static assets + API + D1
(SQLite). No servers to operate, no card. One-time D1 creation and
schema load are documented step-by-step in `docs/FULLSTACK.md`;
pushing to the connected repo redeploys. Rollback = redeploy the
previous commit (Cloudflare Deployments → Rollback, or revert);
database state is reseeded by `POST /api/reset` for the Sample
scenario, and schema is rerunnable. Alternatives evaluated in
`docs/DEPLOYMENT.md`.

Current status: code complete and tested locally; public link serves
the full-stack build once the one-time D1 setup is done and pushed.

## Production gaps (deliberately cut, in priority order)

1. Real authentication + KYB vendor integration (replaces sample
   accounts).
2. Payments/escrow banking, contracts/e-signature, shipping and
   inspection integrations behind the settlement states.
3. Notifications/activity delivery beyond the in-app feed
   (intake/guardrails, agent identity, feedback/policy shipped).
4. Full catalog in the Worker (bare/node/rack, AMD/Intel, config
   axes — core already validates a subset), intelligence board,
   fleet valuation, trades center, service inquiries
   (`docs/PRODUCT.md` roadmap).
5. Rate limiting, hosted alerting, backups, multi-region — health
   endpoint, structured logs and runbook exist; hosted stack does not.
6. Price-index hardening: observation thresholds, outlier handling,
   age/condition splits — only with real settled volume behind it.
