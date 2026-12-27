# Product — Blind RFQ Award Desk

Market infrastructure for AI hardware: a blind RFQ marketplace for GPU
servers plus price intelligence derived from settled trades. This document
is the product spec: what exists today, what is designed next, and the
order it gets built in. Implementation status is labelled on every
surface — **Live in code**, **In progress**, or **Designed** — and nothing
designed is described as shipped.

## The problem

AI hardware — GPU cards, 8-GPU HGX nodes, NVL72 racks — is a very large
asset class traded in opaque, bilateral channels: phone calls, voice
notes, forwarded spreadsheets, broker colour, screenshots of PDFs. The
same server gets quoted $200k by one dealer and $240k by another because
configuration, condition, warranty, location and delivery terms were
never made comparable. Three failures follow:

1. **No comparable price.** A buyer cannot tell a firm price from an
   opinion, and cannot rank quotes that bundle shipping, lead time and
   warranty differently.
2. **No trusted record.** Awards happen over chat; who agreed to what,
   at which total, under which terms, lives in inboxes.
3. **No reference mark.** Lenders, insurers and operators mark GPU
   fleets and collateral off appraisals and asking prices, not executed
   trades — so financing terms track counterparty credit instead of
   collateral value.

Meanwhile the supply side is growing: each GPU generation pushes the
previous fleet into a secondary market that still clears this way.

## Customers

| Segment | Who | Job the product does |
|---|---|---|
| Buyers | AI labs, enterprises, neoclouds, data-center operators | Source hardware at a defensible, comparable price with a binding record |
| Sellers / supply | Dealers, brokers, resellers, liquidators, operators rotating fleets | Reach verified demand blind, without broadcasting inventory or prices |
| Capital | Lenders, lessors, insurers, funds, diligence teams | Mark fleets and collateral against settled trades, with observation counts |

Access model (designed): institutional participants only, verified
before they can trade (KYB — know-your-business checks on the
organisation, its principals and its bank details). Consumers are out
of scope by design.

## Product pillars

1. **The record** — every RFQ, quote, award, settlement step and ledger
   journal is written once, append-only, and auditable.
2. **Execution** — blind firm quotes, one atomic binding award, a legal
   settlement path with inspection gating release.
3. **Price discovery** — a mark computed only from settled trades,
   shown with observation count and confidence, never mixed with asks
   or reference values.
4. **Verified supply** — only verified participants can quote or award;
   blindness and address privacy are enforced server-side, not in the UI.

## What exists today (Live in code)

Full-stack application: one Cloudflare Worker serving the console UI
(`web/index.html`) and a JSON API (`/api/*`, `src/worker.js`) backed by
Cloudflare D1 (`db/schema.sql`). A Python reference core
(`src/rfq_desk.py`, `src/app.py`) models a subset of the invariants
(RFQ/quote/award/settlement/ledger/mark, catalog validation,
pipeline, draft CLI), is not deployed, and does not implement
auth, invited-only visibility, rank feedback, intake, agents,
owner, trust, risk controls or workspace; it is covered by its
own test suite. State persists
server-side; compliance, ranking, award atomicity and settlement
legality are decided by the server.

- **Buy-side RFQs** — structured request (GPU, quantity, condition minimum
  NEW/REFURBISHED/USED/AS_IS (legacy A/B/C/D mapped),
  A/B/C, warranty floor, lead-time cap, delivery address) soliciting
  blind firm quotes from verified dealers.
- **Sell-side RFQs / listings** — a verified holder offers a fleet;
  every other verified participant bids blind; the creator awards one
  bid. Economics mirror the buy side (winner pays creator;
  `payer_id`/`payee_id` on every trade).
- **Blind quoting** — bidders see only their own quote and the delivery
  state; never city/street, never a rival price, identity or terms —
  including through the audit/activity feed, where winning amounts
  and identities are redacted for non-parties. Quotes are anonymised
  to the creator pre-award ("Quote 1", …); only the winner is named
  after award, to the trade parties, and losers stay anonymous.
- **Rank feedback** — after award each bidder learns only their own
  rank among firm compliant bids by landed cost (rank 2 = cover;
  ties share a rank). Indicative, withdrawn and non-compliant bids
  are unranked with their own reasons. No rival price or identity.
- **Landed-cost ranking + compliance** — quotes normalised to landed
  unit/total cost in integer cents; condition, lead time, warranty and
  quote expiry checked server-side; non-compliant quotes carry reasons
  and cannot win, however cheap the headline.
- **Atomic single-winner award** — binding acknowledgement required;
  trade insert gated on the RFQ still being open inside one database
  transaction, unique constraint as backstop; second award returns 409.
- **Settlement state machine** — confirmed → payment secured → shipped
  → delivered → inspection passed → settled, with inspection-failed,
  disputed and cancelled branches; illegal jumps rejected with the
  legal next steps.
- **Double-entry ledger** — award, payment, settlement and cancellation
  each write balanced journals; health endpoint reconciles journals,
  escrow and audit in SQL.
- **Settled-only price mark + market history** — settling emits one
  anonymised observation; the mark is the median with `n` and
  confidence; cited public reference data is stored and shown
  separately, labelled, with source and date.
- **Participants directory, activity feed, filters/pagination,
  trade confirmation document (JSON), idempotency keys** on quote
  submission and award.
- **Console UI** — sidebar navigation (Dashboard, RFQs, Market,
  Activity, Participants, Settings), role switcher, award confirmation
  modal, settlement stepper, API/database status.
- **Data pipeline + internal CLI (Python)** — cited market data through
  a validation gate; messy RFQ text → validated draft that never
  invents fields, human acknowledgement required to submit.

Deployment status, honestly: the Worker + D1 code is complete and
tested locally (157 Node tests across worker/auth/owner/red-team/
catalog/receipts/quote-types/trust/risk/workspace against the real
schema, 22 Python core tests, 52/52 intake evals, 56 cited
observations seeded). The public link still serves the previous static build until
the one-time free D1 database creation in `docs/FULLSTACK.md` is done
and the new build is pushed. Until then `/api/*` on the public link is
not the product described above.

## Live in code: messy-data intake with guardrails

Real RFQs arrive as phone notes, emails, spreadsheets, screenshots
and PDFs. Intake accepts pasted text / CSV / JSON / TOML / extracted
document text and PDFs via a hardcoded server-side reader, extracts
structured RFQ or quote fields deterministically (optional
language-model adapter behind the same gate), and passes every
submission through guardrails before anything is stored — PII/secret
redaction, prompt-injection screening, schema + hardware-catalog
validation, price-sanity checks against cited market data, and
confidence-threshold routing (>=0.95 agent-confirmable, 0.90-0.95 and
below human review) listing missing fields as questions instead of
inventing them. No model or agent output can bind a trade. Contract:
`docs/INTAKE_GUARDRAILS.md`; agent identity, immutable action log,
feedback and versioned policy: `docs/AGENT_IDENTITY.md`,
`docs/FEEDBACK_POLICY.md`.

## Designed next (spec only)

### 1. Intelligence board

A price board by SKU × condition (NEW / REFURBISHED / USED / AS_IS), the
surface capital customers open first.

- Table: SKU, asset type, condition, mark, observation count `n`,
  confidence, last settled date, 30/90-day change where history exists.
- History chart per SKU from settled observations; cited public
  reference values plotted as a separate, labelled series — never
  blended into the mark.
- Methodology panel on the page: settled trades only, median,
  anonymised, minimum-`n` rules, what is excluded and why.
- Acceptance: settling a trade updates exactly its SKU/condition mark
  and `n`; no counterparty appears in any intelligence response;
  SKUs with `n=0` show "no settled trades yet", not a borrowed number.

### 2. Fleet valuation and collateral view

For operators, lenders and insurers holding GPU fleets.

- Input: fleet lines (SKU, asset type, quantity, condition, age
  months, location state) via form or CSV upload; CSV export of the
  valuation.
- Output: per-line mark × quantity, portfolio total, weighted age,
  concentration by SKU, and a collateral panel: advance-rate slider
  (labelled illustrative) → maximum advance, haircut, and the mark
  sensitivity if the largest SKU falls 10/25%.
- Every line shows the mark's `n` and confidence; lines with no mark
  are listed as unmarked, never silently valued at ask.
- Acceptance: totals reconcile exactly to line items in cents; CSV
  round-trips; unmarked lines excluded from totals and counted.

### 3. Full catalog: bare / node / rack, NVIDIA + AMD + Intel

- Asset types: bare card, node (4/8 GPUs), rack (72-GPU NVL72-class).
- Catalog: NVIDIA Ampere/Hopper/Blackwell (A100, H100, H200, B200,
  B300, GB200/GB300 rack), AMD Instinct (MI300X, MI325X, MI355X),
  Intel Gaudi 2/3 — each with cited memory/interconnect/power specs.
- Configuration axes on RFQs and listings: system memory, NIC speed,
  storage, cooling (air/liquid), CPU class; capacity axes are
  minimums unless pinned exact; compliance checks every axis.
- Verification expectations as first-class terms: unit photos,
  burn-in report, proof of life, serial manifest.
- Acceptance: create RFQs for a bare card and a rack; a quote
  contradicting catalog facts (wrong memory, wrong GPU count) is
  rejected with a reason; exact-pinned axis mismatch is non-compliant.

### 4. Trades center

- All trades in one table: side, asset, quantity, counterparty
  (parties only), total, settlement status, age in current state.
- Filters by status/side/SKU; stuck-trade highlighting past SLA.
- Trade detail: terms, settlement timeline, ledger journals with
  balances, audit trail, documents checklist (confirmation, inspection
  report, shipping record) with the JSON confirmation exportable.
- Acceptance: filter counts reconcile with the API; ledger for a
  settled trade nets to zero; illegal transition from the UI surfaces
  the server error, never a silent no-op.

### 5. Service inquiries

Tracked inquiry flows beside the marketplace, each creating a record
with an owner and a status instead of an email thread:

- **Finance** — GPU-backed lending/leasing priced off the intelligence
  mark; inputs: fleet, desired advance, term.
- **Offtake** — compute-capacity commitments; inputs: GPU-hours,
  duration, delivery window; own-vs-offtake calculator with cited
  rental medians as defaults.
- **Colocation** — racks, power (kW), cooling, region.
- **ITAD** — decommissioning, data destruction, remarketing of retired
  fleets; feeds sell-side listings.
- Acceptance: each inquiry persists, appears in an operations queue
  with status transitions, and carries the same audit treatment as an
  RFQ. No inquiry can create a binding trade.

### 6. Dealer inbox and quote deadlines

- RFQs carry a quote deadline (default 3 days, 7 for racks); countdown
  in the UI; expired RFQs reject new quotes; quotes carry their own
  expiry (already enforced server-side).
- Dealer inbox: invited/open RFQs matched to the dealer's catalog,
  own quote status, win/loss outcomes (amounts redacted when not a
  party), withdraw-quote before award.
- Acceptance: quote after deadline → 409 with reason; withdrawn quote
  cannot win; inbox never exposes rival activity.

### 7. API documentation page and developer surface

- In-app API docs: every endpoint, auth headers, idempotency rules,
  error codes, worked examples (create RFQ → quote → award → settle).
- Request-file format (TOML/JSON) mirroring the web form, with
  dry-run validation: software and agents may draft and validate;
  only a human binding acknowledgement creates a trade. There is no
  award command in any automated surface.
- Acceptance: examples in the docs run verbatim against the API;
  dry-run writes nothing; docs generated/checked against the route
  table so they cannot drift silently.

### 8. Guided walkthrough (tour script)

Two scripts, also the acceptance test for "a first-time reviewer can
drive this unaided":

**60 seconds** — Dashboard (markets at a glance) → open the sample buy
RFQ → cheapest quote is flagged non-compliant (90-day lead, no
warranty) → accept the best compliant quote, tick the binding
acknowledgement → second award is blocked by the server → advance
settlement to Settled → Market: the settled mark appears with `n=1`,
separate from cited data → switch to a dealer role: no rival price,
no buyer street address.

**5 minutes** — the 60-second path, plus: create a buy RFQ from the
form; switch to sell side and award a bid on the sample listing;
submit a blind quote as a dealer; open the trades center and read the
ledger journals for the settled trade; intelligence board methodology;
fleet valuation with the sample fleet and the advance-rate slider;
participants directory and what verified means; activity feed showing
redaction from a losing dealer's seat; reset and confirm state
reseeds. Every step names the invariant it proves.

### 9. Pricing and fee model (page content)

- Platform fee on **executed** trades only — no listing fee, no quote
  fee, no fee on expired or cancelled-before-payment trades.
- Tiered by trade size: illustratively 2.0% under $250k, 1.5% to $1M,
  1.0% to $5M, 0.75% above — labelled illustrative until real volume
  sets the tiers; fee shown in the award confirmation before binding,
  split buyer/seller or charged to one side by agreement, recorded as
  its own ledger journal at settlement.
- Intelligence subscriptions scoped per desk (board access, fleet
  monitoring, API) — designed, not priced.
- Acceptance: fee computed server-side in cents, visible pre-award,
  reconciles in the ledger; cancelled-after-payment refunds the fee
  with the escrow.

### 10. Trust and KYB explanation (page content)

- Who can trade: verified organisations only; verification covers
  legal entity, principals, sanctions/PEP screening, bank account
  ownership, and (for dealers) inventory provenance expectations.
- What blindness protects: dealers never see rival quotes or buyer
  address pre-award; sellers never broadcast inventory publicly;
  intelligence outputs are anonymised with minimum observation counts.
- What binding means: accepting a firm quote creates a trade at the
  landed total; settlement releases only after delivery and
  inspection; every step is on the audit record.
- Honest boundary, stated on the page: this build models KYB status,
  escrow and contracts as workflow + ledger; it does not move real
  money or verify real organisations. Production requires a KYB
  vendor, payment/escrow banking, contracts/e-signature, shipping and
  inspection integrations behind the same state machines.

## Roadmap — one week, day by day

Order is the cut line: each day ends deployable, and later days never
block earlier value.

| Day | Build | Acceptance criteria |
|---|---|---|
| 1 | Deploy full-stack live (D1 setup, push, verify health + persistence); rich sample seed across SKUs/sides | Public link serves Worker+D1; refresh persists; reset reseeds; health reconciliation green |
| 2 | Intake + guardrails surface (multi-format in, PII redaction, validation, human review) | Paste email/CSV/phone note → structured draft with questions for missing fields; PII never stored raw; injection attempts flagged; no draft can bind |
| 3 | Catalog: bare/node/rack + AMD/Intel + config axes + verification terms | Rack and bare-card RFQs round-trip; catalog-contradicting quotes rejected; exact-axis compliance tested |
| 4 | Intelligence board + fleet valuation/collateral (CSV in/out) | Settled trade moves its SKU mark; fleet totals reconcile in cents; unmarked lines excluded and counted |
| 5 | Trades center + dealer inbox + quote deadlines/withdraw | Status filters reconcile; deadline expiry enforced; inbox blindness tested |
| 6 | Service inquiries (finance/offtake/colocation/ITAD) + own-vs-offtake calculator | Inquiries persist with status queue; calculator defaults cited; no inquiry binds a trade |
| 7 | API docs page, walkthrough tour, pricing + trust pages, hardening pass, final verification | Tour completable unaided in 5 minutes; docs examples run verbatim; full test suite green; wording/data-honesty scan clean |

Cut list (explicitly not this week): real payments/escrow banking,
real KYB vendor, e-signature, shipping integrations, derivatives or
any regulated exchange surface, multi-currency, partial fills,
negotiation chat, public sign-up, native mobile apps.

## Data honesty rules (apply to every surface)

1. Cited public data is labelled "Real public data" with source and
   date on the number (`docs/DATA_SOURCES.md`); asks, appraisals and
   rental medians are never presented as executed-trade marks.
2. Seeded scenario rows are flagged in the database and labelled
   "Sample" in the UI.
3. The settled mark counts settled trades only, shows `n` and
   confidence, and is never blended with cited data.
4. Money is integer cents end to end; totals are derived server-side.
5. Anything not built is labelled designed/in-progress in these docs
   and absent from the product surface — no dead buttons, no invented
   numbers, no claimed users or volume.
