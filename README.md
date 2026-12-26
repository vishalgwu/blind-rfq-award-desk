# Blind RFQ Award Desk

Market infrastructure for AI hardware: a verified buyer posts one request
for quote, verified dealers answer with blind firm quotes, and the buyer
awards exactly one — creating a binding trade both sides can track to
settlement, with every state change on the record.

## Live demo

**Demo link:** https://blind-rfq-award-desk.vishalfulsundar2024.workers.dev/

The demo opens with **no login**. Pick a role on the home page:

- **Buyer** — compare blind quotes on landed cost, award exactly one.
- **Dealer** — see the RFQ (delivery state only) and only your own quote.
- **Market view** — cited public hardware reference data, rental list-price
  medians, and the settled-trade price mark.

Suggested 60-second path (also on the home page): Buyer → notice the
cheapest quote is flagged non-compliant → tick the binding
acknowledgement → accept Dealer B → try a second award (blocked) →
advance settlement to Settled → Market view to see the mark appear,
separated from cited real data. Then switch to Dealer and confirm no
rival price, rank, or buyer street address is visible.

## Situation

GPU hardware trades in opaque, bilateral channels. A price arrives in a
voice note, an inventory list gets forwarded until three brokers offer the
same machines, and two quotes for "the same" server can differ by $40k
because configuration, condition, warranty, location, and delivery terms
were never made comparable. There is no shared reference price, so buyers
cannot tell a firm price from an opinion and lenders mark collateral off
appraisals instead of trades.

## Task

Build the smallest venue that fixes the comparison and the record:
structured RFQs, blind firm quotes normalised to a comparable landed cost,
an atomic single-winner award, a legal settlement path, an append-only
audit trail, and a price mark derived only from settled trades — plus a
shareable, no-login web demo seeded with cited public market data.

## Action

- **Backend-first, correctness before polish.** Python standard library +
  SQLite, so the whole system runs anywhere with no installs. Domain rules
  live in `src/rfq_desk.py`; `src/app.py` is a thin HTTP layer.
- **Static web demo** (`web/index.html`, single file, vanilla JS) mirrors
  the same invariants in the browser: role-choice home, blind dealer view,
  landed-cost ranking with non-compliant quotes flagged, binding
  single-winner award (a second award is blocked), legal settlement
  steps, audit timeline, settled-only mark, reset. Deployable free on any
  static host; only `web/` is published.
- **Money is integer cents**, totals derived server-side. A $213,000 node
  quoted for four nodes stores `21300000` cents and totals `85200000`.
- **Blind by construction.** Dealer queries return only that dealer's
  quote; delivery city/street never leave the buyer pre-award.
- **Atomic award.** Acceptance runs in one immediate transaction with a
  binding acknowledgement: one quote accepted, the rest rejected, one
  trade created, audit events written — or nothing happens. Unique
  constraints make a second trade for the same RFQ impossible.
- **Idempotency keys** on RFQ creation and quote submission; replaying a
  request returns the original, reusing a key with a different payload
  conflicts.
- **Settlement state machine:** confirmed → payment secured → shipped →
  delivered → inspection passed/failed → settled, with dispute and
  cancellation paths. Illegal jumps are rejected; inspection failure
  blocks settlement.
- **Honest price mark:** median of settled trades only, observation count
  and confidence shown, firm quotes never mixed in, counterparties never
  exposed. A quote is an opinion; a settled trade is a receipt.
- **Double-entry settlement ledger.** Award, payment-secured, settlement
  and cancel-refund each write balanced journals (buyer receivable, dealer
  payable, escrow cash). `reconcile()` proves in SQL that journals
  balance and escrow equals paid-but-unsettled trade totals.
- **Data pipeline with a validation gate.** `src/pipeline.py` ingests
  cited public market data, rejects stale/wrong-unit/duplicate records
  atomically, loads idempotently, and reports cross-source disagreement
  instead of averaging it away.
- **Agent-safe internal tool.** `src/rfq_cli.py` turns messy RFQ text
  into a validated draft, never invents missing fields (it asks), and
  requires a human binding acknowledgement to submit. Software drafts
  and validates; a human binds.
- **Operable.** `/health` runs reconciliation, `/metrics` shows state
  counts, stuck trades and audit gaps, every request logs one structured
  JSON line, and `docs/RUNBOOK.md` covers alerts and rollback.
- **Real vs demo data, always labelled.** The Market view shows cited
  public reference values, asking prices, and rental list-price medians
  with source and date (`docs/DATA_SOURCES.md`). The buyer/dealer scenario
  is seeded demo data and is labelled as such everywhere it appears.

## Result

A working end-to-end award desk with 21 tests covering blind bidding,
delivery privacy, non-compliant cheapest quotes, config
minimum-vs-exact and hardware-catalog validation, idempotent replay,
threaded concurrent double-award (exactly one trade), expired-quote and
cancelled-RFQ rejection, illegal settlement transitions, ledger/escrow
reconciliation including cancel-after-payment refunds, pipeline
validation and idempotent rerun, CLI no-invention behaviour, and a
settled-only price mark — plus a no-login web demo of the same flow.
`docs/REQUIREMENTS_COVERAGE.md` maps each responsibility of the target
role to its evidence in this repo, gaps included.

```bash
python3 src/app.py --demo          # walkthrough, seeded data
python3 -m unittest discover -s tests -v   # 21 tests
python3 src/pipeline.py            # cited market data: validate/load/reconcile
python3 src/rfq_cli.py draft "need 4x H100 nodes used, 12mo warranty, delivery TX within 45 days"
python3 src/app.py                 # API on http://127.0.0.1:8000 (/health /metrics)
python3 -m http.server -d web 8765 # web demo on http://127.0.0.1:8765
```

## Docs

- `docs/WORKFLOW.md` — step-by-step work division and status.
- `docs/ARCHITECTURE.md` — components, data model, state machines, API,
  invariants, privacy, deployment, production gaps.
- `docs/DATA_SOURCES.md` — every real number, its source and date, and
  what was deliberately excluded.
- `docs/DEPLOYMENT.md` — verified free hosting options, chosen route,
  exact steps, rollback.
- `docs/REQUIREMENTS_COVERAGE.md` — role responsibilities mapped to
  evidence in this repo, with honest gaps.
- `docs/RUNBOOK.md` — signals, first checks, incidents, rollback,
  on-call checklist.
- `docs/adr/` — decision records: blind quotes, atomic award, settled-only
  mark.

API identity is a seeded-organisation stub (`X-Org-Id: buyer-1`,
`dealer-a`, `ops-1`); every authorisation rule beneath it is enforced.
Production gaps, deliberately cut: real KYB, payments/escrow, shipping
integration, contracts, notifications, and a full hardware catalog.
