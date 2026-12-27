# Full-stack architecture

The live site is one Cloudflare Worker (`src/worker.js`) doing two jobs:

- **Static front end** — `./web` served through the `ASSETS` binding.
- **JSON REST API** — `/api/*`, backed by Cloudflare D1 (SQLite) through
  the `DB` binding. Schema and seed live in `db/schema.sql`.

Everything runs on Cloudflare's free plan. No server to babysit, no card.

```
browser ──► Worker (src/worker.js)
              ├─ /api/*  ──► D1 database "blind-rfq-award-desk" (SQLite)
              └─ other   ──► static assets (./web)
```

The Python core in `src/rfq_desk.py` remains the reference implementation
of the same invariants; the Worker re-implements them against D1 so the
public link is a real, stateful product instead of a browser-only page:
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
Seeded logins are labelled Sample accounts (credentials in README).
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
  rival's price, terms or rank, including through the audit trail
  (winning amounts are redacted for losing dealers).
- **Buyer** sees their own RFQs with all quotes ranked by landed cost,
  full delivery address, their trades, ledger and audit.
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
  landed cost, and is the only actor who sees delivery/pickup
  city+street. Bidders see only their own bid and state only, on
  either side. Exactly-one-winner, settlement chain, ledger and audit
  redaction work identically on both sides.

Intake submissions are cleared on reset.
Seeded Sample scenario: buy RFQ (4× H100, Dealer B best compliant) and
sell RFQ (Dealer A offers 8× A100 grade B; Dealer B $92k/node and
Dealer C $95k/node live bids; a $90k bid expired 2026-12-20 and is
non-compliant with reason `expired`).

## API contract

All money is integer cents; totals are derived server-side.
Errors are JSON `{error, code}` with a proper HTTP status
(400/401/403/404/409/422/503).

| Endpoint | Who | Notes |
|---|---|---|
| `GET /api/health` | anyone | `{ok, db, version, started_at, uptime_seconds, counts, reconciliation}`; 503 if books don't reconcile |
| `GET /api/participants` | anyone | directory `{id, name, role, verified, joined}` — no private fields |
| `GET /api/activity?limit=` | buyer/dealer | recent audit events, role-filtered; rival `quote_submitted` events and winning amounts never shown to non-parties |
| `GET /api/bootstrap` | any role | `{participants, rfqs:[detail…], market}` role-filtered |
| `GET /api/rfqs?status=&side=&gpu=&limit=&offset=` | buyer/dealer | own + open + involved, blind-filtered details; `{rfqs, total, limit, offset}` (limit 1–100, default 50) |
| `POST /api/rfqs` | buyer (buy) / any verified (sell) | `{side?, gpu?, catalog_sku?, asset_type?, ram_gb_min?, nic_gbps?, cooling?, quote_deadline_at?, quantity, grade_minimum, warranty_min_months, max_lead_days, delivery_city, delivery_state?, delivery_country?, delivery_region?, delivery_street}` → 201. Delivery: `delivery_country` ISO2 (default `US`) + `delivery_region` text; US requires USPS `delivery_state`, non-US requires region and returns `delivery_state: null` (Frankfurt DE is Germany, never Delaware). Dealers/bidders see country + region/state only; city/street creator-only pre-award, all countries. `catalog_sku` (slug from `src/catalog.json`, bare/node/rack incl. AMD/Intel) derives gpu+asset_type; contradictions 422, never remapped. gpu-only stays backward compatible (asset_type defaults `node`). Config axes validated: ram 0–8192, nic ∈ 25/50/100/200/400/800/1600, cooling air/liquid_direct/liquid_rear_door/hybrid. `quote_deadline_at` defaults created+48h |
| `GET /api/dealer/inbox?limit=` | buyer/dealer | open RFQs the actor can still bid on, soonest quote deadline first: `{inbox:[{rfq, time_remaining_seconds, own_quote, can_bid}]}`. Blind: own quote only, no rival quotes/counts/prices, delivery state only |
| `POST /api/rfqs/:id/deadline` | RFQ creator | `{quote_deadline_at}` extension only (later than current, future, ≤30d), audited `rfq_deadline_extended`. Quotes after the deadline → 409 `quote_deadline_passed` |
| `GET /api/rfqs/:id` | buyer/dealer | `{rfq, quotes, trade, audit}` role-filtered |
| `POST /api/rfqs/:id/quotes` | dealer (buy) / any non-creator (sell) | `{unit_cents, shipping_cents, grade, lead_days, warranty_months, expires_at?}` → 201; one live quote per bidder per RFQ (409); `Idempotency-Key` replay returns the original |
| `POST /api/rfqs/:id/award` | RFQ creator | `{quote_id, binding_ack:true}`. Missing ack 400, non-compliant/expired quote 422 with `reasons[]`, second award 409. `Idempotency-Key` supported |
| `POST /api/trades/:id/transition` | trade parties | `{to, inspection?}` along confirmed → payment_secured → shipped → delivered → inspection_passed → settled, with inspection_failed / disputed / cancelled branches; illegal jump 409 with `legal_next`. `inspection_passed` requires recorded pass evidence (422 `inspection_evidence_required`) or inline `inspection` evidence in the same request |
| `POST /api/trades/:id/inspection` · `GET …/inspection` | trade parties only | `{serials[], checklist{power_on,burn_in,memory_test,network}, result:pass\|fail, notes?}` → 201. Serials format-validated, unique within record and across trade; pass requires all checks true, fail requires ≥1 false; notes PII-redacted. Delivered trades only (409 earlier) |
| `GET /api/trades/:id/confirmation` | trade parties only | JSON trade confirmation: parties (payer/payee/creator/winner), asset (asset_type/catalog_sku/config), unit/total cents, `platform_fee{bps,fee_cents,charged_to}`, terms, status, audit refs. Stub document, not a legal contract |
| `POST /api/participants/apply` | anyone (no account) | `{org_name, type:buyer\|dealer, region, contact_email}` → 201 pending participant. Pending/rejected fail auth 403 `not_verified`: cannot bid/award/create agents. Duplicate live application 409. Contact email operator-only, audit-redacted, never in directory |
| `GET /api/participants/applications` | operator (`x-admin-token`) | pending/rejected applications incl. contact email |
| `POST /api/participants/:id/approve` · `…/reject` | operator (`x-admin-token`) | KYB decision on a pending application; audited; double decision 409 |
| `GET /api/market` | anyone | `{observations, settledMark}` — cited real data labelled, mark from settled trades only |
| `GET /api/market/history?gpu=` | anyone | chart series `[{date, sku, gpu, condition, mark_cents, n, source_type: real\|sample-settled, label}]` — cited node values grouped by date/SKU (median) plus settled-trade points, never mixed |
| `GET /api/audit?rfq_id=` | buyer/dealer | append-only audit for one RFQ (amounts redacted for losing dealers) |
| `GET /api/ledger/balances` | buyer/dealer | caller's own account balances only (+ escrow for trade parties) + reconciliation; rivals never see winning amounts |
| `POST /api/intake` | buyer/dealer | messy multi-format intake (phone note/email/CSV/PDF-text/screenshot-text/JSON/TOML): PII redaction before storage, injection scan, deterministic + optional LLM extraction, international delivery (country+region), foreign-currency flagging (never silently converted), OCR normalization (provisional, human-confirmed), price sanity, confidence/questions → draft/needs_review/rejected. See `docs/INTAKE_GUARDRAILS.md` |
| `GET /api/intake` · `GET /api/intake/:id` | owner only | own submissions; others 404 |
| `POST /api/intake/:id/confirm` | owner only | creation of RFQ/quote via domain rules; never auto-awards; agent confirm only at confidence ≥ `CONFIDENCE_AUTO_THRESHOLD` (0.95), below → 403 `human_review_required`; human always allowed; 422 invalid, 409 double-confirm |
| `POST /api/agents` | human participant | create agent UID for a surface (`web\|cli\|api\|email\|phone\|mcp`) with narrow scopes; returns one-time token (hash stored). `award:bind`/`settlement:release` scopes rejected 422. See `docs/AGENT_IDENTITY.md` |
| `GET /api/agents` | owner | own agents, no token material |
| `POST /api/agents/:uid/revoke` | owner (human) | immediate revocation |
| `GET /api/agents/:uid/actions` | owner | immutable hash-chained action log for one agent |
| `GET /api/audit/verify` | buyer/dealer | recompute action-log hash chain → `{ok, entries, broken_at, head_hash}` |
| `GET /api/review-queue` | buyer/dealer | own `needs_review` intakes + agent actions pending human review |
| `POST /api/reset` | operator only | reseeds the Sample scenario; requires header `x-admin-token` matching the `ADMIN_TOKEN` Worker secret — unset secret = reset disabled (403); cited real observations are kept |

Quote view: `id, rfq_id, dealer_id, dealer_name, unit_cents,
shipping_cents, landed_unit_cents, landed_total_cents, grade, lead_days,
warranty_months, compliant, reasons[], status, sample, created_at,
expires_at, expired`.
Landed unit = `unit_cents + floor(shipping_cents / quantity)`.
Compliance: grade at or above the RFQ minimum (A > B > C), lead time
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
  from the public directory, and contact email is operator-only.
- **Double-entry ledger.** Award, payment-secured, settlement release
  and cancellation (refund or unwind) each write a balanced journal
  (`buyer_receivable:*`, `dealer_payable:*`, `escrow_cash`,
  `buyer_refund_payable:*`). `/api/health` reconciles in SQL: journals
  balance, escrow equals paid-but-unsettled trade totals, every trade
  has audit, every award has a trade.
- **Settled-only price mark.** Settling inserts one anonymised
  observation (landed unit price, GPU, condition — no counterparty).
  The mark is the median of those, with `n` and confidence shown.
  Quotes and cited reference data never enter it.
- **Idempotency.** Quote submission and award accept an
  `Idempotency-Key`; replaying returns the stored response, reusing a
  key with a different payload conflicts (409).
- **Data honesty.** Seeded scenario rows are flagged `is_sample` and
  labelled "Sample" in the UI. `market_observations` rows with
  `kind='cited'` are real public figures from `docs/DATA_SOURCES.md`
  with source and date on every number, labelled "Real public data".

Tests: `node --test tests/test_worker.mjs` runs the real Worker and the
real `db/schema.sql` against an in-memory D1-shaped fake (node:sqlite):
seed → blindness → quote/idempotency → award → second award blocked →
concurrent awards → settlement → mark `n=1` → reset, plus ledger and
cancel-refund reconciliation, sell-side award economics, quote expiry,
participants, filters/pagination, blind activity feed, market history,
trade confirmation access, schema rerunnability, and intake guardrails
(phone note, PII/injection email, CSV inventory + duplicates, PDF-text
quote + price sanity, confirm paths, mocked LLM merge/fallback), agent identity + hash-chain audit, feedback/policy, hardcoded PDF reader, latency/index proofs, deadline/inbox, inspection gate, platform fee, catalog wiring, KYB onboarding. 47 tests (plus 34 red-team and 6 catalog).

## One-time free Cloudflare D1 setup

The Worker code and `wrangler.jsonc` are in the repo, but the D1
database itself must be created once in the dashboard (free, no card).
Until then `/api/*` returns 503 `db_not_configured` and the static page
still loads.

1. Go to the Cloudflare dashboard → **Storage & databases** →
   **D1 SQL Database** → **Create database**.
2. Name it exactly `blind-rfq-award-desk` and create it on the free plan.
   Stop if a card is ever requested.
3. Open the new database and copy its **Database ID** (a UUID; it is an
   identifier, not a secret).
4. Put that ID in `wrangler.jsonc`, replacing
   `REPLACE_WITH_D1_DATABASE_ID`. (Send the ID in chat and it can be
   committed for you, or edit the file on GitHub directly.)
5. Load schema + seed: open the database → **Console** tab, paste the
   full contents of `db/schema.sql`, and execute. It is safe to run
   twice. (CLI alternative, if Node is installed:
   `npx wrangler d1 execute blind-rfq-award-desk --remote --file=db/schema.sql`
   after `npx wrangler login`.)
6. Redeploy: pushing the `wrangler.jsonc` change triggers a new build
   automatically; or in **Workers & Pages → blind-rfq-award-desk →
   Deployments**, retry the latest deployment.
7. Verify: open `https://blind-rfq-award-desk.vishalfulsundar2024.workers.dev/api/health`
   — it should return `"ok": true, "db": true` with counts
   (4 participants, 2 RFQs, 6 quotes, 12 cited observations). Then open
   the home page, pick Buyer, award Dealer B, refresh — the trade is
   still there, because it now lives in D1.

## Honest limits

- **Sample accounts, public passwords.** Login/session enforcement is
  real, but seeded credentials are documented for review. Reset stays
  operator-only via `ADMIN_TOKEN`. Production needs private
  credentials, email verification, password reset and/or OIDC, real
  KYB vendor checks, and per-organization authorization.
- **No real money movement.** Escrow is a ledger model, not a bank or
  payment integration; contracts, shipping, inspection and settlement
  are state transitions, not integrations.
- **Three sample buyers and five sample dealers** are seeded with
  login accounts; new participants apply via KYB onboarding
  (operator-approved), but there is no self-serve sign-up, email
  verification, or real KYB vendor check behind it yet.
- **Free-tier ceilings** apply (Workers requests, D1 storage/rows);
  sample traffic is far below them, production volume is not the claim.
- The price mark starts empty (`n=0`) and only counts settled Sample
  trades; it is labelled as such and never mixed with cited real data.

## UI contract (front end, not yet wired)

- **Dealer inbox view**: `GET /api/dealer/inbox` rows → countdown from
  `time_remaining_seconds`, `can_bid` drives the quote CTA, `own_quote`
  shows submitted state. Never render rival counts (API sends none).
- **Create RFQ**: asset-type selector (bare/node/rack) + catalog SKU
  picker (slugs from `src/catalog.json`) + optional ram/nic/cooling;
  deadline picker defaulting to +48h. Surface 422 contradiction errors
  verbatim.
- **RFQ detail**: deadline countdown + creator-only "extend deadline"
  (`POST /api/rfqs/:id/deadline`); award modal shows platform fee
  (1% default) charged to payer before binding ack.
- **Settlement**: inspection evidence form (serial list, 4 checklist
  toggles, pass/fail, notes) posts to `/api/trades/:id/inspection`
  before enabling `inspection_passed`; confirmation view shows
  `platform_fee` line to parties only.
- **Onboarding**: apply form (`POST /api/participants/apply`) with
  pending state; operator queue is API-only for now.

## Notifications outbox (webhook/email hook, not connected)

`notifications` is a delivery outbox, not just an in-app list. Every
event (`rfq_published`, `quote_deadline`, `award`) is inserted with
`channel='in_app'`, `status='pending'`, `attempts=0`. Fields reserved
for an external drainer: `channel` (`in_app`/`webhook`/`email`),
`status` (`pending`/`sent`/`failed`), `attempts`, `next_attempt_at`,
`sent_at`, `last_error`, indexed by `(status, next_attempt_at, id)`.

Email/webhook hook (future, no service connected today): a scheduled
drainer selects `status='pending' AND (next_attempt_at IS NULL OR
next_attempt_at <= now)`, resolves the recipient's verified contact
address (never from notification detail), POSTs/sends a payload of
`{event_type, rfq_id, detail, created_at}` with the notification `id`
as the idempotency key, then stamps `status='sent', sent_at=now` or
increments `attempts`, sets `last_error` and a backoff
`next_attempt_at`, marking `failed` after a bounded retry count.
Award notifications to losing dealers stay generic in every channel —
no winner identity, quote id, or price ever leaves in a payload.
`GET /api/notifications` remains own-only and exposes the outbox
fields so recipients can see delivery state.
