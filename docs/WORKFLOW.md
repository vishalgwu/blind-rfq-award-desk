# Workflow — build phases and status

Goal: a company-grade product for the AI-hardware trading problem —
blind RFQ marketplace (buy and sell), binding award, settlement,
ledger, settled-trade price intelligence — as a full-stack application
(frontend, backend API, database, cloud deployment) on free services,
with real cited market data where it can be sourced and clearly
labelled Sample data everywhere else. Product spec and roadmap:
`docs/PRODUCT.md`.

## Ground rules (apply to every phase)

1. **No hallucinated facts.** Every real-world number must come from a
   source actually fetched, recorded in `docs/DATA_SOURCES.md` with
   URL and access date. Anything unverifiable is excluded or labelled
   Sample.
2. **Real vs Sample is always labelled** in database, API and UI:
   "Real public data" vs "Sample". Seeded quotes/trades are scenario
   data, never presented as real market activity.
3. **Money is integer cents** in all logic; dollars are display-only;
   totals are derived server-side.
4. **Server decides.** Blindness, compliance, award atomicity and
   settlement legality are enforced in the API/database, never only
   in the browser.
5. **Free only.** No paid tier, no credit card, no trial that
   converts. Stop and report if any step asks for a card.
6. **Docs match code.** If a doc and the code disagree, fix one in
   the same change. Designed/in-progress surfaces are labelled as
   such; nothing unbuilt is described as shipped.
7. **Human binds.** Software and agents may draft, extract and
   validate; only a human binding acknowledgement creates a trade.
   No automated surface has an award command.

## Phase 0 — Python correctness core ✅

| # | Step | Output | Done-check |
|---|---|---|---|
| 0.1 | Domain core: RFQ, blind quotes, compliance, atomic award, settlement, audit, settled-only mark | `src/rfq_desk.py`, `src/schema.sql` | invariant tests pass |
| 0.2 | Thin HTTP API + seeded walkthrough | `src/app.py` | `python3 src/app.py --demo` end to end |
| 0.3 | Private GitHub repo + local PC copy | repo `blind-rfq-award-desk` | private notes excluded from repo |

## Phase 1 — Verify reality before building on it ✅

| # | Step | Output | Done-check |
|---|---|---|---|
| 1.1 | Verify public GPU price data from fetched sources | verified table + exclusions in `docs/DATA_SOURCES.md` | each price seen on a fetched page, URL + date |
| 1.2 | Verify free deployment options from official docs | comparison in `docs/DEPLOYMENT.md` | each limit seen on an official page |
| 1.3 | Research the market problem and product surfaces | private product spec (not shipped) | verified vs inferred separated, sources cited |

## Phase 2 — Depth: ledger, pipeline, tooling, operability ✅

| # | Step | Output | Done-check |
|---|---|---|---|
| 2.1 | Explicit SQL schema as single source; analytical SQL (median mark, balances, reconciliation, metrics) | `src/schema.sql` | core + pipeline load it; tests pass |
| 2.2 | Double-entry settlement ledger + escrow reconciliation | `ledger_entries`, `reconcile()` | journals balance; cancel-refund reconciles |
| 2.3 | Market-data pipeline: validate → idempotent load → disagreement report | `src/pipeline.py`, `src/market_seed.json` | rerun inserts 0; bad batch refused atomically |
| 2.4 | Concurrency proof: threaded double-award, exactly one trade | `tests/test_hardening.py` | 22 Python tests pass (current suite) |
| 2.5 | Internal tool: messy text → validated draft, human binds | `src/rfq_cli.py` | no invented fields; submit needs human ack; model adapter is a labelled stub |
| 2.6 | Monitoring: health, metrics, structured logs, runbook | `src/app.py`, `docs/RUNBOOK.md` | health runs reconciliation |
| 2.7 | Cited hardware catalog + form-factor/memory validation | `ASSET_CATALOG` in core | validator rejects catalog contradictions |

## Phase 3 — Full-stack product (Worker + D1) ✅ code, deploy pending

| # | Step | Output | Done-check | Status |
|---|---|---|---|---|
| 3.1 | Worker API on D1: roles, buy/sell RFQs, blind quotes, atomic award, settlement, ledger, audit redaction, mark, history, participants, activity, confirmation, reset, health | `src/worker.js`, `db/schema.sql`, `wrangler.jsonc` | 157 Node tests (all files) vs real schema pass (current suite) | ✅ 2026-12-26 |
| 3.2 | Enterprise console UI: sidebar nav, dashboard, RFQs, market, activity, participants, settings; award modal; settlement stepper | `web/index.html` | JS check + headless render tests; all flows call `/api/*` | ✅ 2026-12-26 |
| 3.3 | One-time free D1 setup (create database, paste ID, load schema) | live database | `/api/health` ok with seed counts | ⏳ Owner step, steps in `docs/FULLSTACK.md` |
| 3.4 | Push + redeploy; verify public link end to end (award, refresh, persistence, blindness from dealer seat) | live product link | fresh fetch logged-out; trade persists | ⏳ After 3.3 |
| 3.5 | Sync repo copy to PC folder; verify private notes still excluded | PC copy | file list matches repo | ⏳ With 3.4 |

Until 3.3/3.4 land, the public link serves the previous static build
and `/api/*` is not live there. Docs state this wherever the link is
mentioned.

## Phase 4 — Intake and guardrails ✅ code, deploy pending (with Phase 3)

Real RFQs arrive as phone notes, emails, spreadsheets, screenshots
and PDFs. Multi-format intake in front of the same validation gate the CLI
uses, plus agent UID/immutable log, 0.95/0.90 HITL thresholds,
feedback/versioned policy, hardcoded PDF reader, latency pass and
50+50 scale simulation (critical/high findings: 0):

| # | Step | Done-check |
|---|---|---|
| 4.1 | Accept pasted text / CSV / extracted document text; extract structured RFQ/quote fields | messy samples produce drafts with per-field confidence |
| 4.2 | Guardrails: PII detection + redaction before storage, prompt-injection screening, schema + catalog validation, price-sanity vs cited data, duplicate detection | PII never stored raw; injection flagged; invalid fields rejected with reasons |
| 4.3 | Human review: missing fields listed as questions, never invented; optional model adapter behind the same gate, key via platform secrets only | no draft can bind; deterministic path works with no key |
| 4.4 | Contract doc `docs/INTAKE_GUARDRAILS.md` + tests | docs match code; guardrail tests green |

## Phase 5 — Product depth (week roadmap)

Day-by-day plan with acceptance criteria in `docs/PRODUCT.md`.
Order is the cut line; each day ends deployable.

| Day | Build |
|---|---|
| 1 | Deploy full-stack live; rich Sample seed across SKUs/sides |
| 2 | Intake + guardrails surface (Phase 4) |
| 3 | Catalog: bare/node/rack + AMD/Intel + config axes + verification terms |
| 4 | Intelligence board + fleet valuation/collateral (CSV in/out) |
| 5 | Trades center + dealer inbox + quote deadlines/withdraw |
| 6 | Service inquiries (finance/offtake/colocation/ITAD) + own-vs-offtake calculator |
| 7 | API docs page, guided walkthrough, pricing + trust pages, hardening, final verification |

Explicit cut list: real payments/escrow banking, real KYB vendor,
e-signature, shipping integrations, derivatives/regulated exchange
surface, multi-currency, partial fills, negotiation chat, public
sign-up, native mobile apps.

## Phase 6 — Handoff

| # | Step | Owner | Done-check |
|---|---|---|---|
| 6.1 | Final verification: full test suites, live-link walkthrough (60s + 5min scripts in `docs/PRODUCT.md`), wording and data-honesty scan | Agent | all green, scan clean |
| 6.2 | Approve push + PC sync | Vishal | approval recorded |
| 6.3 | Send product link with a short explanation | Vishal | link opens, product state persists |

## Assumptions recorded

- Sample scenario stays recognisable: buy RFQ 4 × H100 nodes, Dealer A
  $205k non-compliant, Dealer B $213k best compliant, Dealer C $218k,
  award total $852,000 (85,200,000 cents); sell listing 8 × A100
  REFURBISHED with live bids $92k/$95k and one expired $90k bid.
- Sample accounts with role switching are the review surface; real
  auth/KYB is a production gap, documented, not disguised.
- No account creation or credential entry by an agent: the one-time
  free Cloudflare D1 step is the owner's, with exact steps provided.
- If a free tier ever requires a card, stop and report; the product
  must remain zero-cost to run.
