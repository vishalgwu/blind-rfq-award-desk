# Blind RFQ Award Desk

Market infrastructure for AI hardware: a verified buyer posts one request
for quote, verified dealers answer with blind firm quotes, and the buyer
awards exactly one — creating a binding trade both sides can track to
settlement, with every state change on the record.

## Live demo

**Demo link:** _to be added on deployment — see `docs/DEPLOYMENT.md`._

The demo opens with **no login**. Pick a role on the home page:

- **Buyer** — compare blind quotes on landed cost, award exactly one.
- **Dealer** — see the RFQ (delivery state only) and only your own quote.
- **Market view** — cited public hardware reference data, rental list-price
  medians, and the settled-trade price mark.

Suggested 2-minute path: Buyer → tick the binding acknowledgement →
accept Dealer B → advance settlement to Settled → Market view to see the
mark appear. Then switch to Dealer and confirm no rival price is visible.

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
- **Real vs demo data, always labelled.** The Market view shows cited
  public reference values, asking prices, and rental list-price medians
  with source and date (`docs/DATA_SOURCES.md`). The buyer/dealer scenario
  is seeded demo data and is labelled as such everywhere it appears.

## Result

A working end-to-end award desk with invariant tests covering blind
bidding, delivery privacy, non-compliant cheapest quotes, config
minimum-vs-exact validation, idempotent replay, double-award rejection,
expired-quote rejection, illegal settlement transitions, and a
settled-only price mark — and a no-login web demo of the same flow.

```bash
python3 src/app.py --demo          # walkthrough, seeded data
python3 -m unittest discover -s tests -v
python3 src/app.py                 # API on http://127.0.0.1:8000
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

API identity is a seeded-organisation stub (`X-Org-Id: buyer-1`,
`dealer-a`, `ops-1`); every authorisation rule beneath it is enforced.
Production gaps, deliberately cut: real KYB, payments/escrow, shipping
integration, contracts, notifications, and a full hardware catalog.
