# Blind RFQ Award Desk

**Market infrastructure for AI hardware.** A blind RFQ marketplace for
GPU servers — verified buyers and sellers, firm quotes no rival can
see, one atomic binding award, settlement tracked to inspection — plus
price intelligence computed only from settled trades.

GPU hardware trades today in opaque bilateral channels: phone calls,
forwarded spreadsheets, broker colour. The same server is quoted $200k
and $240k because configuration, condition, warranty, location and
delivery were never made comparable. There is no shared reference
price, awards live in inboxes, and lenders mark GPU collateral off
appraisals instead of trades. This product is the venue that fixes the
comparison and the record.

**Live link:** https://blind-rfq-award-desk.vishalfulsundar2024.workers.dev/

> Deployment status: the full-stack build below (Worker + D1) is
> complete and tested in this repo; the public link serves it once the
> one-time free D1 setup in `docs/FULLSTACK.md` is done and pushed.
> Until then the link shows the previous static build.

## The product

- **Buy-side RFQs.** A verified buyer posts a structured request —
  GPU, quantity, grade minimum (A new / B refurbished / C used),
  warranty floor, lead-time cap, delivery address. Verified dealers
  answer with **blind firm quotes**: no dealer sees a rival's price,
  terms or rank, and the delivery city/street never leaves the buyer
  before award.
- **Sell-side listings.** A verified holder offers a fleet; every
  other verified participant bids blind; the creator awards one bid.
  Economics mirror the buy side, with payer/payee explicit on the
  trade.
- **Comparable landed cost.** Quotes are normalised server-side to
  landed unit and total cost in integer cents (shipping included) and
  checked against the RFQ terms. The cheapest headline quote in the
  seeded scenario — $205,000/node, 90-day lead, no warranty — is
  flagged non-compliant and cannot win. The best compliant quote,
  $213,000/node for four nodes, awards at $852,000
  (85,200,000 cents).
- **One binding award, atomically.** Acceptance requires a binding
  acknowledgement and happens exactly once: trade creation is gated on
  the RFQ still being open inside a single database transaction, with
  a unique constraint as backstop. A second award — double-click,
  retry, or a simultaneous request — writes nothing and returns 409.
- **Settlement with inspection gating.** Confirmed → payment secured
  → shipped → delivered → inspection passed → settled, with
  inspection-failed, disputed and cancelled branches. Illegal jumps
  are rejected with the legal next steps.
- **Double-entry ledger.** Award, payment, settlement and
  cancellation each write balanced journals (receivable, payable,
  escrow). The health endpoint reconciles journals, escrow and audit
  in SQL and fails closed if the books diverge.
- **Price intelligence from settled trades only.** Settling emits one
  anonymised observation; the mark is the median, shown with
  observation count and confidence. Quotes never enter it.
  Counterparties never appear in market-facing output. A quote is an
  opinion; a settled trade is a receipt.
- **Cited real market data, kept separate.** Public reference values,
  asking prices and rental medians with source and date on every
  number (`docs/DATA_SOURCES.md`), labelled "Real public data" and
  never blended into the settled mark. Seeded scenario data is
  labelled "Sample" everywhere it appears.
- **Messy-data intake with guardrails.** Phone notes, emails, CSV /
  Excel extracts, JSON, TOML and PDFs (hardcoded server-side PDF
  reader) are extracted deterministically — optional language-model
  adapter behind the same gate — with PII/secret redaction before
  storage, prompt-injection screening, catalog validation, price
  sanity against cited data, and confidence-threshold routing:
  >=0.95 agent-confirmable, below that human review; missing fields
  become questions, never inventions. See `docs/INTAKE_GUARDRAILS.md`.
- **Agent identity + immutable action log.** Every agent gets a UID
  and scoped token per surface; every action is hash-chained
  append-only (`GET /api/audit/verify`). Agents can draft and quote;
  binding an award and releasing settlement are human-only.
- **Feedback + versioned policy.** Corrections are captured per field,
  confidence calibration is measured, corrections export as eval
  cases, and policies (thresholds, price sanity, export control, PII)
  are versioned — every decision records the policy version that
  judged it.

Console surfaces: Dashboard, RFQs (list / create / detail with blind
quotes, award confirmation, settlement stepper, audit), Market
(cited data, settled mark, history), Activity (role-filtered,
redacted), Participants (verified directory), Settings. Roles —
Buyer, Dealer, Market — are switched in the top bar; the server
enforces what each role can see and do on every request.

## Architecture

```
browser ──► Cloudflare Worker (src/worker.js)
              ├─ /api/*  ──► Cloudflare D1 (SQLite, db/schema.sql)
              └─ other   ──► console UI (web/index.html, single file)

Python reference core (src/rfq_desk.py + src/app.py + SQLite)
  same invariants, deeper validation, pipeline + CLI + operability
```

- **Worker + D1** is the deployed product: state persists across
  visitors and refreshes; blindness, compliance, award atomicity and
  settlement legality are enforced server-side, not in the browser.
  Free tier, no card. Contract and setup: `docs/FULLSTACK.md`.
- **Python core** is the reference implementation: standard library +
  SQLite, zero installs, hardware-catalog validation, config-axis
  compliance, data pipeline, internal draft CLI, metrics and runbook
  surface. It is the correctness proof the Worker mirrors.
- **Money is integer cents** everywhere; totals are derived
  server-side, never accepted from the client.
- **Idempotency keys** on quote submission and award: replay returns
  the original response; key reuse with a different payload conflicts.
- **Append-only audit** written in the same transaction as each state
  change, redacted per role on read.

Design records: `docs/adr/` (blind quotes and privacy, atomic award
and idempotency, settled-only price mark). Full architecture:
`docs/ARCHITECTURE.md`. Product spec and roadmap: `docs/PRODUCT.md`.

## Quickstart

Python core (no installs, runs anywhere):

```bash
python3 src/app.py --demo            # seeded walkthrough, end to end
python3 -m unittest discover -s tests -v        # 21 core tests
node --test tests/test_worker.mjs tests/test_redteam.mjs tests/test_catalog.mjs  # 87 Worker/red-team/catalog tests
python3 src/pipeline.py              # cited market data: validate/load/reconcile
python3 src/rfq_cli.py draft "need 4x H100 nodes used, 12mo warranty, delivery TX within 45 days"
python3 src/app.py                   # core API on http://127.0.0.1:8000 (/health /metrics)
```

Full-stack product (Worker + D1, free): follow the one-time setup in
`docs/FULLSTACK.md` — create the D1 database, put its ID in
`wrangler.jsonc`, load `db/schema.sql`, deploy. Verify with
`GET /api/health` (`ok: true`, counts 4 participants / 2 RFQs /
6 quotes / 12 cited observations), then award the sample RFQ and
refresh: the trade persists because it lives in D1.

## API summary

Same-origin JSON under `/api/*`; identity via `x-role` / `x-actor`
headers against seeded verified participants (sample accounts — see
honest limits). Errors are `{error, code}` with proper HTTP status.
Full contract in `docs/FULLSTACK.md`.

| Endpoint | Purpose |
|---|---|
| `GET /api/health` | liveness + counts + ledger reconciliation (503 if books break) |
| `GET /api/bootstrap` | role-filtered participants, RFQs, market |
| `GET /api/rfqs?status=&side=&gpu=` | RFQ list, blind-filtered, paginated |
| `POST /api/rfqs` | create buy or sell RFQ |
| `GET /api/rfqs/:id` | RFQ + quotes + trade + audit, role-filtered |
| `POST /api/rfqs/:id/quotes` | submit blind firm quote (idempotency-key aware) |
| `POST /api/rfqs/:id/award` | atomic binding award (`binding_ack` required) |
| `POST /api/trades/:id/transition` | advance settlement along legal steps |
| `GET /api/trades/:id/confirmation` | trade confirmation document (parties only) |
| `GET /api/market` · `GET /api/market/history` | cited data, settled mark, chart series |
| `GET /api/participants` · `GET /api/activity` | verified directory; redacted activity feed |
| `GET /api/ledger/balances` · `GET /api/audit?rfq_id=` | ledger + reconciliation; audit trail |
| `POST /api/intake` · `POST /api/intake/pdf` · `POST /api/intake/:id/confirm` | messy-data intake, guardrails, human confirm |
| `GET /api/dealer/inbox` · `POST /api/rfqs/:id/deadline` | dealer inbox, 48h firm-quote deadline |
| `POST /api/trades/:id/inspection` | serial manifest + checklist evidence gate |
| `POST /api/participants/apply` · `…/:id/approve` | KYB application + operator decision |
| `POST /api/agents` · `GET /api/agents/:uid/actions` · `GET /api/audit/verify` | agent UIDs, immutable action log |
| `POST /api/feedback` · `GET /api/policies` · `GET /api/review-queue` | feedback loop, versioned policy, human review |
| `POST /api/reset` | reseed the Sample scenario (operator token; cited data kept) |

## Data honesty

- Every real-world number was seen on a fetched source page, recorded
  with URL and access date in `docs/DATA_SOURCES.md`. Reference
  values, asking prices and rental medians are labelled as what they
  are — none is presented as an executed-trade mark. Figures that
  could not be verified are listed as exclusions and not used.
- Seeded buyers, dealers, quotes and trades are Sample data, flagged
  in the database and labelled in the UI.
- The settled mark starts at `n=0` and counts settled Sample trades
  only until real volume exists. No users, volume or revenue are
  claimed.

## Honest limits

Sample accounts with role switching stand in for real authentication
and KYB vendor verification; anyone with the link can pick a role or
reset the scenario — deliberate for a reviewable product, stated here
rather than hidden. Escrow is a ledger model, not banking; contracts,
shipping and inspection are state transitions, not integrations.
Production needs real auth/KYB, payment and escrow rails,
contracts/e-signature, and shipping/inspection integrations behind
the same state machines. `docs/PRODUCT.md` carries the prioritised
roadmap (intelligence board, fleet valuation, full bare/node/rack
catalog, trades center, service inquiries) and the explicit cut list.

## Docs

- `docs/PRODUCT.md` — product spec, designed surfaces, week roadmap.
- `docs/FULLSTACK.md` — Worker + D1 architecture, API contract, setup.
- `docs/ARCHITECTURE.md` — components, data model, invariants,
  failure modes.
- `docs/WORKFLOW.md` — build phases, ground rules, status.
- `docs/DATA_SOURCES.md` — every real number, source, date, exclusions.
- `docs/DEPLOYMENT.md` — verified free hosting options and rollback.
- `docs/REQUIREMENTS_COVERAGE.md` — role responsibilities mapped to
  evidence in this repo, gaps included.
- `docs/RUNBOOK.md` — signals, first checks, incidents, rollback.
- `docs/adr/` — architecture decision records.
