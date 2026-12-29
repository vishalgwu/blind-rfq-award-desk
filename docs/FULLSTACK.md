# Full-stack architecture

The live site is one Cloudflare Worker (`src/worker.js`) doing two jobs:

- **Static front end** — `./web` served through the `ASSETS` binding.
- **JSON REST API** — `/api/*`, backed by Cloudflare D1 (SQLite) through
  the `DB` binding. Schema and seed live in `db/schema.sql`.

Everything runs on Cloudflare Workers + D1, with no server to operate.

```
browser ──► Worker (src/worker.js)
              ├─ /api/*  ──► D1 database "blind-rfq-award-desk" (SQLite)
              └─ other   ──► static assets (./web)
```

The Python core in `src/rfq_desk.py` is a reference model of the
core invariants (RFQ/quote/award/settlement/ledger/mark, catalog
validation, pipeline, draft CLI); the Worker implements the full
product against D1 (auth, owner, trust, risk, workspace, intake,
agents) so the public link is a real, stateful product:
trades persist across refreshes and visitors, and the server — not the
client — enforces blindness, single-winner award and settlement order.

## Roles and login

Buyers/dealers log in with email + password
(`POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`).
Passwords are verified with PBKDF2-HMAC-SHA256 against salted hashes
(`users` table, one account per participant); sessions are random
tokens stored only as SHA-256 hashes (`sessions` table), delivered as
an HttpOnly `rfq_session` cookie (Bearer token also accepted for API
clients), expiring after `SESSION_TTL_HOURS` (default 12) and revoked
on logout. The actor/role are derived from the session server-side;
`x-role`/`x-actor` headers cannot impersonate anyone unless the
test-only flag `AUTH_ALLOW_HEADER_ACTORS=1` is set (pinned `"0"` in
`wrangler.jsonc`; legacy test suites/sim/bench set it in-process).
Seeded logins are labelled Sample accounts providing one-click
evaluation access (credentials in README); the homepage also links
**Log in as Company Owner** to the owner site.
Market prices are public without login.

Server-side enforcement, regardless of what the client asks for:

- **Invited only:** every RFQ carries `invited_dealers` (JSON list of
  bidder participant ids chosen by the creator; omitted on create =
  all eligible verified participants). Uninvited bidders get no
  information at all — absent from list/bootstrap/inbox/notifications/
  activity, and detail/audit/quote return 404. Only the creator sees
  the invite list itself.
- **Dealer** sees invited RFQs plus RFQs they quoted on, **only their own
  quote**, and delivery **state only** — never city/street, never a
  rival's price, identity or terms, including through the audit trail
  (winning amounts are redacted for losing dealers). After award a
  bidder learns only their **own rank** among firm compliant bids by
  landed cost (rank 2 = cover/second; ties share a rank;
  indicative/withdrawn/non-compliant bids are unranked with their own
  reasons) — never who won or at what price.
- **Buyer/creator** sees their own RFQs with all quotes ranked by
  landed cost, full delivery address, their trades, ledger and audit.
  Quotes are **anonymised pre-award** (`label: "Quote 1"`, …; no
  `dealer_id`/`dealer_name`; audit actors anonymised to the label).
  An anonymised quote's `id` is an opaque alias
  (`quote-anon-<hash>`, keyed per RFQ (random DB-stored secret)), never the real id —
  seeded Sample ids encode the dealer. The same alias is used in
  audit/activity entity ids, price-alert notifications/webhooks and
  four-eyes approval views shown to creator/approver/losers, pre-
  and post-award. After award only the **winning** bidder's
  identity (and real quote id) is revealed, to the trade parties
  only; losing bidders stay anonymised/aliased. Own quotes and the
  owner (`/api/owner/*`) keep the real id at all times.
- **Market** sees cited public data and the settled-trade price mark.
  No RFQs, no quotes, no ledger, no audit.

### Buy side and sell side

Every RFQ has a `side`. The `buyer_id` column is the RFQ **creator**
(also returned as `creator_id`):

- **Buy RFQ** (`side:"buy"`, default): a buyer solicits quotes; only
  dealers may quote; the buyer awards one quote with a binding
  acknowledgement. Trade economics: creator pays the winning dealer.
- **Sell RFQ** (`side:"sell"`): any verified holder (buyer or dealer)
  offers a fleet; invited verified participants (dealer or buyer)
  may bid blind; the creator awards one bid with a binding
  acknowledgement. Economics mirror: the winning bidder pays the
  creator. Trades expose `payer_id`/`payee_id` so the direction is
  never ambiguous.
- The creator can never bid on their own RFQ, sees all bids ranked by
  landed cost (anonymised Quote N pre-award; winner only named
  post-award), and is the only actor who sees delivery/pickup
  city+street. Bidders see only their own bid and state only, on
  either side, plus their own rank after award. Exactly-one-winner, settlement chain, ledger and audit
  redaction work identically on both sides.

Intake submissions are cleared on reset.
Reset reseeds the Sample board: 26 labelled Sample requests (17 buy /
9 sell) with 88 blind quotes across 3 buyers + 5 dealers, incl. buy
`rfq-sample-1` (4× H100, Dealer B best compliant) and sell
`rfq-sample-sell-1` (Dealer A offers 8× A100 REFURBISHED; invited
Dealer B $92k, Dealer D $93.5k, Dealer C $95k live bids; Buyer 1's
$90k bid expired, non-compliant with reason `expired`).

## API contract

All money is integer cents; totals are derived server-side.
Errors are JSON `{error, code}` with a proper HTTP status
(400/401/403/404/409/422/503).

**Condition terminology.** Conditions are canonical terms, best to
worst: `NEW` > `REFURBISHED` > `USED` > `AS_IS`. The API and UI only
ever display these terms (`grade_minimum`/`grade` fields carry the
canonical value, mirrored as `condition_minimum`/`condition`).
Legacy letter grades are accepted on every input path — RFQ/quote
bodies, intake text/CSV/JSON/TOML, Python core — and mapped:
`A`=`NEW`, `B`=`REFURBISHED`, `C`=`USED`, `D`=`AS_IS` (lowercase and
`as-is` spellings also accepted). `AS_IS` is its own lane everywhere:
catalog condition axis, RFQ minimum, quote validation/compliance,
settled-mark lane, market history. An `AS_IS` quote complies only
with an `AS_IS` minimum. Storage is lazy-migrated: canonical
`condition_minimum`/`condition` columns are added additively at
bootstrap and backfilled from the legacy letters (NULLs only); the
legacy grade columns remain as a mirror (`AS_IS` mirrors to `C`, the
closest legacy lane, because pre-`AS_IS` databases CHECK grades to
`A`/`B`/`C` and a table rebuild is not safe to run lazily on D1;
fresh schemas widen the CHECK). Reads fall back to mapping the
legacy letter, so pre-migration rows display canonically. Market
observations group legacy spellings (`used`, `D`) into the canonical
lane; rental rows keep condition `n/a`. One labelled Sample
request/quote pair (`rfq-sample-25`) carries `AS_IS` so the lane is
visible on the board.

| Endpoint | Who | Notes |
|---|---|---|
| `GET /api/health` | anyone | anonymous `{ok, db, version, trading_halted, halt_reason}`; logged-in adds `{started_at, uptime_seconds, reconciliation}` (scoped to caller); never table counts (owner-only `/api/owner/health`); 503 if books don't reconcile |
| `GET /api/participants` | buyer/dealer (logged in) | blindness-safe directory `{participants, counts, self}` for invite/approver pickers: others are id+role+label only, name only for self/post-award counterparties, never joined/region — anonymous 401, Market 403; full named roster is owner-only |
| `GET /api/activity?limit=` | buyer/dealer | recent audit events, role-filtered; rival `quote_submitted` events and winning amounts never shown to non-parties |
| `GET /api/bootstrap` | any role | `{participants: [], rfqs:[detail…], market}` role-filtered; no participant roster (directory is the authenticated endpoint above) |
| `GET /api/rfqs?status=&side=&gpu=&limit=&offset=` | buyer/dealer | own + open + involved, blind-filtered details; `{rfqs, total, limit, offset}` (limit 1–100, default 50) |
| `POST /api/rfqs` | buyer (buy) / any verified (sell) | `{side?, gpu?, catalog_sku?, asset_type?, ram_gb_min?, nic_gbps?, cooling?, quote_deadline_at?, quantity, grade_minimum, warranty_min_months, max_lead_days, delivery_city, delivery_state?, delivery_country?, delivery_region?, delivery_street}` → 201. Delivery: `delivery_country` ISO2 (default `US`) + `delivery_region` text; US requires USPS `delivery_state`, non-US requires region and returns `delivery_state: null` (Frankfurt DE is Germany, never Delaware). Dealers/bidders see country + region/state only; city/street creator-only pre-award, all countries. `catalog_sku` (slug from `src/catalog.json`, bare/node/rack incl. AMD/Intel) derives gpu+asset_type; contradictions 422, never remapped. gpu-only stays backward compatible (asset_type defaults `node`). Config axes validated: ram 0–8192, nic ∈ 25/50/100/200/400/800/1600, cooling air/liquid_direct/liquid_rear_door/hybrid. `quote_deadline_at` defaults created+48h |
| `GET /api/dealer/inbox?limit=` | buyer/dealer | open RFQs the actor can still bid on, soonest quote deadline first: `{inbox:[{rfq, time_remaining_seconds, own_quote, can_bid}]}`. Blind: own quote only, no rival quotes/counts/prices, delivery state only |
| `POST /api/rfqs/:id/deadline` | RFQ creator | `{quote_deadline_at}` extension only (later than current, future, ≤30d), audited `rfq_deadline_extended`. Quotes after the deadline → 409 `quote_deadline_passed` |
| `GET /api/rfqs/:id` | buyer/dealer | `{rfq, quotes, trade, audit, my_result}` role-filtered; `my_result` is the caller's own post-award rank feedback (null pre-award / creator / non-bidder) |
| `GET /api/rfqs/:id/my-result` | bidder | `{my_result:{rfq_id, outcome:won\|lost, rank, of, label, tied, ranked, exclusion, quote_type, compliant, reasons[], ranked_bidder_count, total_bidder_count, basis:"landed_cost", awarded_at}}`; rank is among **firm compliant** bids by exact landed total, `of` = ranked count; indicative/withdrawn/non-compliant → `rank:null`, `ranked:false` + exclusion/reasons. Pre-award 409 `not_awarded`, creator 403 `not_a_bidder`, invited non-bidder 404 `no_quote`, uninvited/market 404/403. Award notifications carry the same rank fields |
| `POST /api/rfqs/:id/quotes` | invited dealer (buy) / invited non-creator participant (sell); uninvited 404 | `{unit_cents, shipping_cents, condition (legacy `grade` accepted), lead_days, warranty_months, expires_at?, quote_type?}` → 201; `quote_type` is `firm` (default, awardable) or `indicative` (labelled price indication, never awardable as-is; invalid value 422 `invalid_quote_type`). One live quote per bidder per RFQ (409); resubmitting after a withdraw reactivates the same row with `version` + 1. Quote view carries `quote_type`, `indicative`, `awardable`, `version`, `withdrawn_at`; `compliant` is terms-only (condition/lead/warranty/expiry). `Idempotency-Key` replay returns the original |
| `POST /api/rfqs/:id/quotes/:quoteId/withdraw` | quote owner only (others 404) | Pre-award only: live quote → `status: withdrawn` + `withdrawn_at`, audited `quote_withdrawn` (no price; rival-blind). Awarding a withdrawn quote → 409 `quote_not_live`; withdrawing after award → 409 `rfq_closed`. `Idempotency-Key` supported |
| `POST /api/rfqs/:id/quotes/:quoteId/convert-to-firm` | quote owner only (others 404) | Indicative → firm, `version` + 1, audited `quote_converted_to_firm`; already firm → 409 `already_firm`; after the quote deadline → 409 `quote_deadline_passed`. One-way: firm → indicative is withdraw + resubmit. `Idempotency-Key` supported |
| `POST /api/rfqs/:id/award` | RFQ creator | `{quote_id, binding_ack:true}` where `quote_id` is the opaque `quote-anon-<hash>` alias from the anonymised view (resolved server-side against that RFQ's quotes only; another RFQ's alias 404s) or the real id for own/winner/back-compat. Missing ack 400, indicative quote 422 `indicative_not_awardable`, withdrawn quote 409 `quote_not_live`, non-compliant/expired firm quote 422 with `reasons[]`, second award 409. Only live firm losers become `rejected`; indicative/withdrawn keep their status. `Idempotency-Key` supported |
| `POST /api/trades/:id/transition` | trade parties | `{to, inspection?}` along confirmed → payment_secured → shipped → delivered → inspection_passed → settled, with inspection_failed / disputed / cancelled branches; illegal jump 409 with `legal_next`. `inspection_passed` requires recorded pass evidence (422 `inspection_evidence_required`) or inline `inspection` evidence in the same request |
| `POST /api/trades/:id/inspection` · `GET …/inspection` | trade parties only | `{serials[], checklist{power_on,burn_in,memory_test,network}, result:pass\|fail, notes?}` → 201. Serials format-validated, unique within record and across trade; pass requires all checks true, fail requires ≥1 false; notes PII-redacted. Delivered trades only (409 earlier) |
| `GET /api/trades/:id/confirmation` | trade parties only | JSON trade confirmation: parties (payer/payee/creator/winner), asset (asset_type/catalog_sku/config), unit/total cents, `platform_fee{bps,fee_cents,charged_to}`, terms, status, audit refs. Settlement evidence record, ready for contract-provider integration |
| `GET/POST /api/trades/:id/documents` · `POST …/documents/:docId/sign` | trade parties only | Document vault (settlement evidence model): `{doc_type:contract\|insurance\|logistics\|other, title, content_hash\|content_text, storage_ref?}` — metadata + SHA-256 hash only, no file bytes stored. Sign records a contract-only e-sign intent acknowledgement (`{intent_ack:true}`), ready for e-signature-provider integration. See docs/TRUST.md |
| `GET/POST /api/trades/:id/logistics` | trade parties only | Carrier/tracking/ETA + insurance provider/policy/coverage/evidence document (insurance doc in same vault). Party-recorded, not verified with carrier/insurer. Also inline as `{to:"shipped", logistics:{…}}` |
| `POST /api/trades/:id/dispute/freeze` · `…/dispute/resolve` | parties freeze; operator/owner resolve only | While frozen every settlement transition 409 `dispute_frozen`, `legal_next:[]`. Resolve clears freeze only, moves no money |
| `GET/POST /api/trades/:id/serials` | trade parties only | Global serial registry: one active trade per serial across all trades (409 `duplicate_serial_global`, other trade never named). Inspection serials register automatically |
| `POST /api/participants/apply` | anyone (no account) | `{org_name, type:buyer\|dealer, region, contact_email}` → 201 pending participant. Pending/rejected fail auth 403 `not_verified`: cannot bid/award/create agents. Duplicate live application (or an email with a login) returns the identical generic 201 and stores nothing — anonymous callers cannot enumerate contact emails. Contact email operator-only, audit-redacted, never in directory |
| `GET /api/participants/applications` | operator (`x-admin-token`) | pending/rejected applications incl. contact email |
| `POST /api/participants/:id/approve` · `…/reject` | operator (`x-admin-token`) | KYB decision on a pending application; audited; double decision 409 |
| `GET /api/market` | anyone | `{observations, settledMark, sampleSettledMark}` — cited real data labelled; mark from settlement receipts only (see below), Sample receipts in their own mark, never in the real one |
| `GET /api/trades/:id/receipt` | trade parties only (market 403, non-party 404) | `{receipt, chain, trade}` — current head (`is_current`/`chain_status:"current"`) plus superseded history (each labelled `superseded` with `superseded_by_receipt_id`), and trade status/settled state, confirmation id and platform fee alongside; `receipt: null` before settlement. Rendered with the confirmation as the party-only receipt card in trade detail (copy/download JSON) |
| `POST /api/trades/:id/receipt/correction` | operator (`x-admin-token`) | `{unit_cents, quantity?, reason}` → 201 correction receipt superseding the head; original immutable. Operator-only by design; parties can never correct their own trade |
| `GET /api/market/history?gpu=` | anyone | chart series `[{date, sku, gpu, condition, mark_cents, n, source_type: real\|sample-settled, label}]` — cited node values grouped by date/SKU (median) plus settled-trade points, never mixed |
| `GET /api/audit?rfq_id=` | buyer/dealer | append-only audit for one RFQ (amounts redacted for losing dealers) |
| `GET /api/ledger/balances` | buyer/dealer | caller's own account balances only (+ escrow for trade parties) + reconciliation; rivals never see winning amounts |
| `POST /api/intake` | buyer/dealer | messy multi-format intake (phone note/email/CSV/PDF-text/screenshot-text/JSON/TOML): PII redaction before storage, injection scan, deterministic + gpt-4o LLM extraction (production; deterministic fallback), international delivery (country+region), foreign-currency flagging (never silently converted), OCR normalization (provisional, human-confirmed), price sanity, confidence/questions → draft/needs_review/rejected. See `docs/INTAKE_GUARDRAILS.md` |
| `POST /api/intake/image` | dealer only (buyer 403 `dealer_only`; agents need `intake:create` + dealer owner) | dealer screenshot/photo via AI vision, image never stored; `source_type:"image"` on `POST /api/intake` is 422 — use this endpoint. See `docs/INTAKE_GUARDRAILS.md` |
| `GET /api/intake` · `GET /api/intake/:id` | submitter only | own submissions; others 404 |
| `POST /api/intake/:id/confirm` | submitter only | creation of RFQ/quote via domain rules; never auto-awards; agent confirm only at confidence ≥ `CONFIDENCE_AUTO_THRESHOLD` (0.95), below → 403 `human_review_required`; human always allowed; 422 invalid, 409 double-confirm |
| `POST /api/agents` | human participant | create agent UID for a surface (`web\|cli\|api\|email\|phone\|mcp`) with narrow scopes; returns one-time token (hash stored). `award:bind`/`settlement:release` scopes rejected 422. See `docs/AGENT_IDENTITY.md` |
| `GET /api/agents` | agent owner | own agents, no token material |
| `POST /api/agents/:uid/revoke` | agent owner (human) | immediate revocation |
| `GET /api/agents/:uid/actions` | agent owner | immutable hash-chained action log for one agent |
| `GET /api/audit/verify` | buyer/dealer | recompute action-log hash chain → `{ok, broken_at}` verdict only; entry count/head hash withheld (other participants' activity oracle) |
| `GET /api/review-queue` | buyer/dealer | own `needs_review` intakes + agent actions pending human review |
| `POST /api/reset` | operator only | reseeds the Sample scenario; requires header `x-admin-token` matching the `ADMIN_TOKEN` Worker secret — unset secret = reset disabled (403); cited real observations, the agent registry and the immutable agent action log (plus agent owners' participant records/logins) are kept |

Quote view: `id, rfq_id, label, anonymised, identity_revealed, is_own,
unit_cents, shipping_cents, landed_unit_cents, landed_total_cents,
landed_remainder_cents, grade, condition, lead_days,
warranty_months, compliant, reasons[], status, quote_type, indicative,
awardable, version, withdrawn_at, price_collar, sample, created_at,
expires_at, expired`, plus `dealer_id, dealer_name` **only** when
identity is revealed (own quote, winning quote shown to a trade party
after award, or owner view); otherwise `id` is the opaque
`quote-anon-<hash>` alias, which the creator passes back as
`quote_id` to award / request four-eyes approval. Trade view adds `winner_id, winner_name`
for parties/owner. Audit rows carry `actor_id` (`"anonymous"` for a
hidden bidder), `actor_label` (e.g. `"Quote 2"`) and
`anonymised_actor`.
Landed total = `unit_cents * quantity + shipping_cents` (exact);
landed unit is that total divided by quantity, rounded to the
nearest cent, with `landed_remainder_cents` disclosing the residue.
Compliance: condition at or above the RFQ minimum
(NEW > REFURBISHED > USED > AS_IS), lead time
within the cap, warranty at or above the floor, and not expired
(`expires_at` in the past adds reason `expired` and blocks award).
Every error is `{error, code}` with a stable machine-readable code.

## Correctness mechanisms

- **Atomic single-winner award.** The trade row is inserted with
  `INSERT … SELECT … WHERE EXISTS (rfq still 'open')` inside one D1
  `batch()` (a transaction); quote accept/reject, RFQ status, ledger
  journal and audit rows in the same batch are all gated on that trade
  row existing. `UNIQUE(trades.rfq_id)` is the second line of defence.
  A simultaneous second award writes nothing and returns 409.
- **Settlement state machine.** Transitions use a conditional
  `UPDATE … WHERE status = <expected>`; only the request that still sees
  the old status proceeds. Steps cannot be skipped; inspection failure
  blocks settlement, and `inspection_passed` requires recorded evidence
  (serial manifest + checklist) — no evidence, no pass.
- **48-hour firm-quote deadline.** Every RFQ carries
  `quote_deadline_at` (default created+48h). Quotes after it are
  rejected 409; the creator may extend (audited, extension only);
  `GET /api/dealer/inbox` lists biddable RFQs soonest-deadline-first
  with own-quote status and blindness preserved.
- **Platform fee.** `PLATFORM_FEE_BPS` env (default 100 = 1%, 0–1000)
  of landed total, computed server-side on award, charged to the payer,
  journalled `platform_fee_receivable:<payer>` → `platform_fee_revenue`
  in the award batch, reversed on cancellation. Shown to trade parties
  on the confirmation; losing dealers never see fee or total (ledger
  scoping + audit redaction). Escrow total excludes the fee.
- **Catalog wiring.** RFQs pin the exact asset: `catalog_sku` slug
  (embedded list synced with `src/catalog.json`, test-enforced),
  `asset_type` bare/node/rack, config axes ram/nic/cooling. SKU derives
  gpu+asset_type; contradictions are 422, never silently remapped.
- **KYB onboarding.** Application → pending participant → operator
  approve/reject. Pending/rejected cannot trade (auth gate), are absent
  from the participant directory, and contact email is operator-only.
- **Double-entry ledger.** Award, payment-secured, settlement release
  and cancellation (refund or unwind) each write a balanced journal
  (`buyer_receivable:*`, `dealer_payable:*`, `escrow_cash`,
  `buyer_refund_payable:*`). `/api/health` reconciles in SQL: journals
  balance, escrow equals paid-but-unsettled trade totals, every trade
  has audit, every award has a trade.
- **Receipts + settled-only price mark.** Settling issues one
  immutable receipt per trade in the same batch as the ledger/audit
  writes (`receipts` table; UPDATE/DELETE abort via triggers;
  `content_hash` is SHA-256 over the canonical JSON payload, stored
  alongside so it can be recomputed). A correction is a new receipt
  superseding the chain head — never an edit — and the mark reads
  heads only. Trades settled before receipts existed are backfilled
  deterministically on cold start. Settling also inserts one
  anonymised observation (landed unit price, GPU, condition — no
  counterparty) for history/back-compat. The mark per lane
  (GPU + asset type + condition) is the **quantity-weighted median**
  (lower weighted quantile) of receipt unit prices over a rolling
  **90-day** window, published with `n`, `total_quantity`, `unit`
  (`usd_per_gpu` / `usd_per_node` / `usd_per_rack`), weighted
  Q1/Q3, `iqr_cents`, min/max and `range_cents`. Below n=3 receipts
  in a lane the value and dispersion are suppressed (n and unit
  still publish). Sample receipts never enter the real mark.
  Quotes and cited reference data never enter it. The
  `/api/market` shape is backward compatible: existing
  `settledMark`/`sampleSettledMark` fields keep their names and
  meaning; window/method/dispersion fields are additive.
- **Idempotency.** Quote submission and award accept an
  `Idempotency-Key`; replaying returns the stored response, reusing a
  key with a different payload conflicts (409).
- **Data labelling.** Seeded scenario rows are flagged `is_sample` and
  labelled "Sample" in the UI. `market_observations` rows with
  `kind='cited'` are real public figures from `docs/DATA_SOURCES.md`
  with source and date on every number, labelled "Real public data".

Tests: `npm test` (Worker suites), `npm run test:python`, `npm run test:evals`.

## Notifications outbox

In-app notifications are delivered on insert: `notifyStmt` writes
`channel='in_app'`, `status='sent'`, `sent_at` set, `attempts=0`;
read/unread is the user-facing state; the outbox is the email/SMS provider integration point.
Webhooks are the separate external path: `webhook_deliveries`
rows are POSTed to the participant's HTTPS URL on enqueue
(signed, 5s timeout, up to 5 attempts with backoff; retries fire
on the participant's next event or a manual retry; event-driven by design).
See `docs/WORKSPACE.md`. Award
notifications to losing dealers stay generic in every channel — no
winner identity, quote id, or price ever leaves in a payload.
`GET /api/notifications` is own-only and exposes
`display_status`/`delivery_label` so stored `sent` is never rendered
as external delivery.

Deployment and D1 setup: `docs/DEPLOYMENT.md`. Design boundaries and
production roadmap: README and `docs/SECURITY.md`.
