# Architecture — Blind RFQ Award Desk

Two surfaces, one set of invariants:

1. **Python core** (`src/rfq_desk.py` + `src/app.py`) — the correctness
   engine. Standard library + SQLite, no installs, invariant tests in
   `tests/test_rfq_desk.py` and `tests/test_hardening.py` (21 total).
2. **Static web app** (`web/index.html`) — the shareable, no-login demo.
   Single self-contained file, vanilla JS, in-browser seeded state,
   deployable free on any static host. It mirrors the core invariants
   visibly; it is a single-visitor demo, not a multi-user system.

## System diagram

```mermaid
flowchart LR
  subgraph Visitor["Visitor (no login)"]
    Role["Role choice<br/>Buyer / Dealer / Market"]
  end
  subgraph Web["web/index.html (static, free host)"]
    UI["Role views"]
    Logic["In-browser domain logic<br/>integer cents, compliance,<br/>single-winner award, settlement"]
    Real["Real public data<br/>(cited, dated)"]
    Demo["Seeded demo scenario<br/>(labelled)"]
    UI --> Logic
    Logic --> Demo
    UI --> Real
  end
  subgraph Core["Python core (repo)"]
    API["src/app.py<br/>thin HTTP API, X-Org-Id stub"]
    Desk["src/rfq_desk.py<br/>domain rules"]
    DB[("SQLite<br/>orgs, rfqs, quotes,<br/>trades, audit, idempotency")]
    API --> Desk --> DB
  end
  Role --> UI
  Logic -. "same invariants, tested" .-> Desk
```

## Components

| Component | File | Responsibility |
|---|---|---|
| Domain core | `src/rfq_desk.py` | All rules: KYB gating, RFQ + hardware-catalog validation, blind quotes, landed-cost normalisation, compliance, atomic award, settlement state machine, double-entry ledger, reconciliation, metrics, audit, SQL settled-only mark, idempotency |
| Schema | `src/schema.sql` | Single source of truth loaded by the core and pipeline; CHECK/UNIQUE constraints as second line of defence |
| HTTP API | `src/app.py` | Thin JSON layer; `X-Org-Id` identity stub; `/health` (runs reconciliation), `/metrics`, `/ledger/balances`; one structured JSON log line per request; `--demo` walkthrough |
| Data pipeline | `src/pipeline.py` + `src/market_seed.json` | Cited public market data: validate (schema/range/unit/staleness/duplicates) → idempotent load → cross-source reconciliation that flags disagreement |
| Internal tool | `src/rfq_cli.py` | Messy text → validated RFQ draft; never invents fields; dry-run default; human binding-ack to submit; optional LLM adapter interface (shipped adapter is a labelled no-key stub) |
| Web demo | `web/index.html` | Role-choice home, buyer/dealer/market views, same invariants in JS, real cited data + labelled demo scenario, reset |
| Tests | `tests/test_rfq_desk.py`, `tests/test_hardening.py` | 21 tests: invariants, threaded concurrency, ledger/escrow, pipeline, CLI, catalog |
| Deploy config | `netlify.toml`, `vercel.json`, `render.yaml`, `web/_headers` | Publish only `web/` on a free static host |

## Data model (SQLite, core)

- `organizations` — `id`, `name`, `type` (buyer/dealer/ops), `kyb_status`
  (verified/pending/rejected). Only verified organisations can trade.
- `rfqs` — buyer, direction (BUY), asset type (bare/node/rack), GPU slug
  (catalog: `a100-80gb`, `h100-sxm5`, `h200-sxm5`, `b200-sxm6`,
  `b300-sxm6`), GPUs per node, quantity 1–1000, grade minimum (A new/sealed,
  B refurbished, C used) + exact-grade flag, config JSON with `exact_axes`
  (capacity fields are minimums unless pinned exact), delivery state
  (public), city/street (private columns, stripped for non-buyers),
  delivery deadline, max lead days, quote deadline, warranty floor,
  status (open/awarded/cancelled), version.
- `quotes` — one quote per dealer per RFQ (`UNIQUE(rfq_id, dealer_org_id)`),
  unit price in **integer cents**, shipping cents, quantity offered, grade
  offered, lead days, warranty months, config JSON, status
  (submitted/accepted/rejected), expiry.
- `trades` — `UNIQUE(rfq_id)` and `UNIQUE(accepted_quote_id)` make a second
  trade for one RFQ impossible at the schema level; landed unit price and
  total in cents (derived server-side), quantity, settlement status,
  version, settled timestamp.
- `audit_events` — append-only: entity, actor, event type, old/new status,
  payload JSON, timestamp. Written in the same transaction as the change.
- `idempotency_keys` — `PRIMARY KEY(org_id, key, endpoint)` with SHA-256
  request hash and stored response. Replay returns the original; reusing a
  key with a different payload is a 409 conflict.
- `ledger_entries` — double-entry settlement ledger. Award journal:
  Dr `buyer_receivable:<buyer>` / Cr `dealer_payable:<dealer>`.
  Payment secured: Dr `escrow_cash` / Cr buyer receivable. Settled:
  Dr dealer payable / Cr `escrow_cash`. Cancel-after-payment writes
  obligation + refund journals. Every journal balances; `reconcile()`
  checks journals, escrow vs open trades, audit presence, award/trade
  consistency — all in SQL.
- `market_observations` — pipeline-loaded cited public data (reference
  values, median asks, rental medians) with source URL, observed/accessed
  dates, unit, and a UNIQUE key making reloads idempotent.

## Landed cost and compliance

For each quote the core (and the web app, identically) computes:

- `landed_unit_cents = unit_price_cents + shipping_cents // quantity_offered`
- `landed_total_cents = landed_unit_cents × rfq.quantity`
- Non-compliant reasons, any of which disqualifies the quote from winning:
  grade below minimum (or not exact when pinned), lead time over maximum,
  warranty below floor, quantity below requested, missing config axis,
  exact axis mismatch, capacity axis below minimum.
- Buyer ranking: compliant quotes first, then by landed unit cost. The
  cheapest headline can rank last — by design.

## State machines

RFQ: `open → awarded` (via accept) or `open → cancelled` (owner only).
Award requires: binding acknowledgement, verified owning buyer, RFQ open,
quote deadline not passed, quote submitted and unexpired, quote compliant.
Acceptance runs in one `BEGIN IMMEDIATE` transaction: winning quote
accepted, all other submitted quotes rejected, RFQ awarded, one trade
created, audit events written — or nothing happens.

Settlement (`SETTLEMENT_TRANSITIONS` in code):

```
confirmed ──► payment_secured ──► shipped ──► delivered ──► inspection_passed ──► settled
    │               │                 │            │                │
    └─► cancelled   ├─► cancelled     └─► disputed ├─► inspection_failed ─► disputed/cancelled
                    └─► disputed                   └─► disputed
disputed ──► cancelled | settled        settled, cancelled = terminal
```

Illegal jumps are rejected (409). Inspection failure cannot reach
`settled` directly. Only trade parties or ops can advance settlement.

## Price mark

Median of **settled** trades only, filtered by GPU slug, asset type, and
accepted-quote grade. Returns `mark_cents`, observation count `n`,
confidence (`no_data` n=0, `low` n<3, `normal` otherwise), and `as_of`.
Firm quotes never enter the mark; counterparties are never returned.
The web Market view shows the same rule on demo data (n=0 until the demo
trade settles), alongside cited real public reference data — see
`docs/DATA_SOURCES.md`. Real reference values and the demo mark are never
mixed.

## API (core)

```
POST /rfqs                          create RFQ (Idempotency-Key supported)
GET  /rfqs/{id}                     dealer view hides city/street
POST /rfqs/{id}/quotes              submit blind firm quote
GET  /rfqs/{id}/quotes              buyer: all, ranked; dealer: own only
POST /rfqs/{id}/accept-quote        {quote_id, binding_ack: true}
POST /rfqs/{id}/cancel
POST /trades/{id}/transition        {to_status, note}
GET  /trades/{id}/timeline          audit events
GET  /pricing/mark?gpu_slug=h100-sxm5&asset_type=node&grade=C
GET  /health                        liveness + reconciliation (503 if broken)
GET  /metrics                       counts by state, stuck trades, audit gaps
GET  /ledger/balances               account balances + reconciliation
```

Errors are `DeskError(status, message)` → HTTP status + `{"error": ...}`:
403 unverified/wrong type/not owner, 404 unknown, 409 state conflicts
(double award, expired quote, illegal transition, idempotency conflict),
422 validation.

## Invariants (enforced in core, mirrored in web, covered by tests)

1. Integer cents only; totals derived server-side, never client-supplied.
2. Unverified organisations cannot create, quote, accept, or settle.
3. Blind bidding and buyer address privacy enforced in queries/logic,
   not just hidden in the UI. Dealers see delivery state, never city/street,
   and only their own quote — no rival price, rank, or identity in ranking.
4. Exactly one accepted quote and one trade per RFQ, under concurrency
   (immediate transaction + unique constraints).
5. Expired quotes, cancelled/awarded RFQs, and non-compliant quotes
   cannot win; binding acknowledgement is mandatory.
6. Settlement follows the legal transition table; every change is audited
   in the same transaction.
7. Price mark = median settled trades with n and confidence; quotes are
   never silently mixed in; no counterparty exposure.
8. Idempotent RFQ creation and quote submission.

Tests (21): the 10 invariant tests above (unverified dealer, blind
bidding + privacy, non-compliant cheapest, config minimum-vs-exact,
idempotency, atomic winner + cents math, expired quote, settlement
machine, settled-only mark) plus hardening tests: threaded concurrent
double-award yields exactly one trade, cancelled-RFQ award rejected,
quote retry safety, ledger balance/escrow lifecycle, cancel-after-payment
refund reconciliation, metrics snapshot, form-factor/memory catalog
validation, pipeline load + idempotent rerun, atomic rejection of bad
records, disagreement flagging, CLI extraction/no-invention/human-ack.

## Failure modes

| Failure | Detection | Behaviour / recovery |
|---|---|---|
| Two accepts race (double-click, two tabs, retry) | 409 to the loser; one trade row | `BEGIN IMMEDIATE` serialises; unique constraints backstop; loser sees awarded state |
| Client retries create/quote after timeout | Idempotency-Key replay | Original response returned; same key + different payload = 409, original stands |
| Quote expires / RFQ cancelled before award | 409 on accept | No trade, no ledger journal; buyer re-opens a new RFQ |
| Inspection fails | Settlement blocked from `inspection_failed` | Dispute path; cancel writes escrow refund journals; never force-settle |
| Cancel after payment secured | Ledger refund journals | Escrow returns to zero for the trade; reconciliation stays green |
| Ledger/audit divergence (bug or manual DB edit) | `/health` 503, `reconcile()` check false | Freeze awards, snapshot DB, investigate from audit timeline; append-only history makes the divergence explainable |
| Bad external market data (stale, wrong unit, duplicate) | Pipeline validation, non-zero exit | Whole batch refused atomically; fix at source, rerun (idempotent) |
| Sources disagree on a price | Reconciliation DISAGREEMENT flag (>10%) | Report both with dates/definitions; never silently average |
| Process crash mid-award | Transaction rollback | Award is all-or-nothing: quotes, RFQ, trade, audit, ledger commit together or not at all |
| Stuck settlement | `/metrics` stuck list (>14 days non-terminal) | Runbook escalation: timeline → counterparty → dispute |

## Security / privacy posture

- Web demo: no login, no cookies, no tracking, no network calls, no
  personal data. State lives in the visitor's tab and resets on demand.
  Security headers in `web/_headers` where the host supports them.
- Core demo: identity is a seeded stub (`X-Org-Id`); every authorisation
  rule beneath it is real. This is a deliberate, documented cut — not a
  production auth design.
- Only `web/` is published by the deploy configs; source, tests, and docs
  are not part of the deployed site.

## Deployment architecture

Static hosting of `web/` only (see `docs/DEPLOYMENT.md` for the verified
free options and chosen route). No backend, database, or secrets are
deployed; the Python core runs locally/in the repo for correctness proof.
Rollback = redeploy the previous commit or delete the site; there is no
server state to migrate.

## Production gaps (deliberately cut, in priority order)

1. Real authentication + KYB vendor integration (replaces `X-Org-Id` stub).
2. Payments/escrow, contracts/e-signature, shipping and inspection
   integrations behind the settlement states.
3. Multi-user persistence for the web surface (the core API is the seam).
4. Full hardware catalog, sell-side RFQs, partial fills, negotiation.
5. Notifications, rate limiting, hosted alerting, backups (endpoint +
   structured logs + runbook exist; the hosted stack does not).
6. Price-index hardening: observation thresholds, outlier handling,
   age/condition splits — only with real settled-trade volume behind it.
