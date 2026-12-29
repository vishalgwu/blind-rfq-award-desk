# Product — Blind RFQ Award Desk

Market infrastructure for AI hardware: a blind RFQ marketplace for GPU
servers plus price intelligence derived from settled trades. This document
is the product spec: what exists today and the rules every surface
follows. Design boundaries and the production roadmap are in the
README and `docs/SECURITY.md`.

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

Access model: institutional participants only, approved before
they can trade. KYB onboarding is an apply-and-approve flow: a
company applies with organisation name, type, region and contact
email, the owner approves or rejects it from the KYB queue, and
approved companies receive a one-time temporary password to rotate.
A company-registry / KYB-vendor check (principals, bank details,
sanctions) plugs into that queue for production. Consumers are
out of scope by design. Labelled Sample companies provide one-click
evaluation access to every role.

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
(`src/rfq_desk.py`, `src/app.py`) models the core invariants
(RFQ/quote/award/settlement/ledger/mark, catalog validation,
pipeline, draft CLI) with its own 26 tests; the deployed Worker
carries the full surface (auth, invited-only visibility, rank
feedback, intake, agents, owner, trust, risk controls, workspace). State persists
server-side; compliance, ranking, award atomicity and settlement
legality are decided by the server.

- **Buy-side RFQs** — structured request (GPU, quantity, condition
  minimum NEW/REFURBISHED/USED/AS_IS with legacy A/B/C/D mapped,
  warranty floor, lead-time cap, delivery address, invited dealers)
  soliciting blind firm quotes from verified dealers.
- **Sell-side RFQs / listings** — a verified holder offers a fleet;
  invited verified participants bid blind; the creator awards one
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
- **Console UI** — Home, Requests, New request, Upload file, Prices,
  Research, Activity, Watchlists & fleet, People, Settings; dropdown
  login per company, award confirmation, settlement stepper.
- **Owner control room** — separate site, 16 sections (overview,
  requests, quotes, trades, trust & disputes, risk controls, prices
  & receipts, people & KYB, ledger & fees, intake review, agents &
  feedback, audit, notifications, workspace, policies, system),
  with KYB/intake/dispute/serial/risk/policy control powers and no
  trading power.
- **Agents, feedback, policies** — per-agent UID with scoped tokens,
  hash-chained action log, owner Agents & feedback section with
  calibration/drift, HITL queue directed to the owner, chain
  verification, and versioned policy publishing (six seeded v1
  policies); seeded with 5 Sample agents, 8 Sample feedback
  entries and 5 hash-chain entries.
- **Trust, risk, workspace** — settlement evidence model (document
  vault, e-sign intent, logistics/insurance evidence, dispute
  freeze, serial registry), price collar / exposure limits / kill
  switch / four-eyes approvals, and watchlists, templates, API
  keys, signed webhook delivery and the fleet register.
- **Data pipeline + internal CLI (Python)** — cited market data through
  a validation gate; messy RFQ text → validated draft that never
  invents fields, human acknowledgement required to submit.

Deployment: live on Cloudflare Workers + D1 (buyer/dealer site and
separate owner dashboard, one shared database; `docs/DEPLOYMENT.md`,
`docs/OWNER.md`). Login is real email/password with server sessions;
seeded Sample accounts provide one-click evaluation access, and the
homepage links **Log in as Company Owner** to the owner site.

## Live in code: messy-data intake with guardrails

Real RFQs arrive as phone notes, emails, spreadsheets, screenshots
and PDFs. Intake accepts pasted text / CSV / JSON / TOML / extracted
document text, PDFs via a hardcoded server-side reader, and dealer
screenshots/photos via gpt-4o vision (image never stored), extracts
structured RFQ or quote fields deterministically plus gpt-4o LLM
extraction in production behind the same gate, and passes every
submission through guardrails before anything is stored — PII/secret
redaction, prompt-injection screening, schema + hardware-catalog
validation, price-sanity checks against cited market data, and
confidence-threshold routing (>=0.95 agent-confirmable, 0.90-0.95 and
below human review) listing missing fields as questions instead of
inventing them. No model or agent output can bind a trade. Contract:
`docs/INTAKE_GUARDRAILS.md`; agent identity, immutable action log,
feedback and versioned policy: `docs/AGENT_IDENTITY.md`,
`docs/FEEDBACK_POLICY.md`.

## Data labelling rules (apply to every surface)

1. Cited public data is labelled "Real public data" with source and
   date on the number (`docs/DATA_SOURCES.md`); asks, appraisals and
   rental medians are never presented as executed-trade marks.
2. Seeded scenario rows are flagged in the database and labelled
   "Sample" in the UI.
3. The settled mark counts settlement receipts only, shows `n` and
   dispersion, is suppressed below n=3, and is never blended with
   cited data. Sample receipts publish only in separate labelled
   Sample lanes (`sampleSettledMark`), never in the real mark.
4. Money is integer cents end to end; totals are derived server-side.
5. Roadmap items are labelled as roadmap in these docs; the product
   surface shows only working features — no dead buttons, no
   invented numbers, and no claimed liquidity, users, or volume.
