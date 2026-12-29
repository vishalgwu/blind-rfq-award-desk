# Security

Blind RFQ Award Desk is market infrastructure for AI hardware: verified
buyers and dealers trade GPU servers through blind firm quotes, exactly
one binding award, tracked settlement, a double-entry ledger, and a
price mark derived from settled trades only. That makes confidentiality
(blind quotes, delivery location), integrity (single winner, money,
ledger, audit), and identity (who may trade) the core security
properties — ahead of availability.

This document states what is enforced today, the deliberate
evaluation-access boundary, and the production roadmap for handling
real money. No real liquidity, users, contracts, or banking are
claimed.

## Current deployment mode: one-click evaluation access

The deployed product has **real login with Sample accounts**.
Buyers/dealers and the owner authenticate with email + password
(PBKDF2-HMAC-SHA256 salted hashes); the server derives the actor
from the session cookie / Bearer token (hashed at rest, expiry +
logout revocation enforced). Client `x-role`/`x-actor` headers
cannot impersonate anyone (`AUTH_ALLOW_HEADER_ACTORS` is pinned
`"0"` in production config; it exists only for in-process test
suites). Seeded Sample credentials are public, prefilled, and
labelled by design, so every role — Buyer 1–3, Dealer A–E, and
Company Owner via the homepage link — is immediately explorable;
real prices, funds, counterparty data, or personal data belong in
private production accounts, not Sample accounts. `POST /api/reset`
is operator-only, requiring `x-admin-token` matching the
`ADMIN_TOKEN` Worker secret (unset = disabled), so the market and
audit trail cannot be wiped by link holders.

Authentication is real; Sample credentials are the evaluation
boundary. Production onboarding (KYB queue → private credentials)
and the roadmap below take the same system to real-money operation.

## What the server enforces today

All rules below are enforced server-side in `src/worker.js` (Cloudflare
Worker + D1) regardless of what the client sends, and covered by
`tests/test_worker.mjs`:

- **Blindness.** A dealer/bidder sees only their own quote on an RFQ —
  never a rival's price, identity, or terms (own rank only, after
  award, among firm compliant bids; indicative/withdrawn/
  non-compliant unranked) — and only the delivery
  **state**, never city or street (`rfqView`, quote filtering in the
  RFQ detail/list handlers). The RFQ creator sees all quotes on their
  own RFQ and full delivery, but anonymised pre-award ("Quote 1", …;
  no dealer id/name in quote, audit, activity or notification
  payloads, watchlist price alerts, webhook deliveries and
  exposure-limit errors included; anonymised quote ids are opaque
  `quote-anon-<hash>` aliases (seeded ids encode the dealer) in
  quote/audit/activity/notification/approval views for
  creator/approver/losers pre- and post-award, resolved server-side
  only against that RFQ's quotes on award; own/winner/owner keep
  the real id; four-eyes approver validation
  returns one generic error so approver ids cannot be probed to
  unmask a quote); only the winner is named after award, to trade
  parties only, and losers stay anonymised. Owner views are exempt.
  The market role sees cited public data
  and the settled-trade mark only; it cannot view RFQs, quotes, audit,
  activity, ledger, intake, or trade confirmations (403).
- **Audit redaction.** Winning amounts and bidder/winner identity are
  stripped from audit detail for anyone who is not a party to the
  trade (`auditView`), and bidder actors are anonymised to their
  quote label, so the audit trail cannot be used to learn who bid or
  a rival's winning price. Activity feeds hide rival
  quote lifecycle events; notifications never carry bidder identity
  to anyone but that bidder. Trust/risk audit fields (evidence
  hashes, serials, collar, approver, exposure figures) stay
  parties-only / creator-only as before — anonymisation is layered
  on top, not instead.
- **No aggregate/oracle leaks (red-team cross-verify, 2026-12-26).**
  Escrow balances and reconciliation amounts are scoped to the
  caller's own trades (a global escrow total would reveal rival
  winning totals by subtraction); `/api/health` publishes no global
  table counts and `/api/audit/verify` no global entry count/head
  (activity oracles); trade-lifecycle audit events (settlement,
  dispute, documents, logistics, serials) and trade ids are hidden
  from non-parties in detail/audit/activity/bootstrap; non-party
  trade, uninvited RFQ award/deadline, non-approver approval, and
  feedback on unseen entities all return the same 404 as a
  nonexistent id; award payloads anonymise counterparty exposure;
  agents are default-denied on unmapped writes and API keys cannot
  change policy. Fresh dealer-side re-audit (2026-12-26) also closed
  two audit-event-existence leaks: four-eyes `award_approval_*` rows
  are creator/approver-only (the event alone told a rival bidder the
  creator picked an above-threshold quote), and `intake_confirmed`
  rows are quote-lifecycle events (creator/quoting dealer only), so
  rival bidders cannot learn a quote arrived via intake. Fresh owner/market/anon re-audit (2026-12-26) also
  closed: duplicate KYB application / login-email probing returns an
  identical generic 201 storing nothing (no contact-email oracle),
  malformed session cookies are 401 not 500, and schema-bootstrap
  failures return a generic 503 (raw DB errors stay in server logs).
  Fresh buyer-side re-audit (2026-12-26) also closed: quote aliases
  are keyed with a random DB-stored secret (`system_secrets`, never
  exposed via API), so the public algorithm plus a guessed/seeded
  quote id cannot recompute an alias and unmask Quote 1/2/3; and
  feedback on a rival quote resolves by opaque alias only — a
  guessed real (dealer-encoding) id returns the same 404 as a fake.
  Regression tests: `tests/test_redteam.mjs` ("RT leak: …") and
  `tests/test_owner.mjs` ("leak: anon/market surface …"). Design tradeoffs, stated plainly: sequential audit/notification
  ids let a participant count hidden events between their own;
  serial-registry duplicate checks confirm a guessed serial exists
  on some active trade (anti-counterfeit by design, no party/trade
  named).
- **KYB gate.** Only participants with `kyb_status = 'verified'`
  can act as buyer/dealer; others get 403 `not_verified`.
  Onboarding is apply-and-approve through the owner KYB queue
  (approved companies receive a one-time temporary password); a
  registry/vendor check plugs into that queue — see roadmap.
- **Exactly one winner.** Award is an atomic conditional insert
  (`INSERT … SELECT … WHERE rfq still 'open'`) in one D1 batch with
  accept/reject/status/ledger/audit gated on the trade row existing,
  plus `UNIQUE(trades.rfq_id)`. A simultaneous second award changes
  nothing and returns 409. Non-compliant quotes (condition, lead time,
  warranty, expiry) cannot win (422 with reasons). Award requires
  `binding_ack: true` from the RFQ creator only.
- **Idempotency.** Quote submission and award accept an
  `Idempotency-Key`; replaying the same key+payload returns the
  original response, reusing a key with a different payload is 409.
  One live quote per bidder per RFQ is a database `UNIQUE` constraint.
- **Money integrity.** Integer cents everywhere; landed totals are
  derived server-side, never accepted from the client. Every award,
  payment-secured, settled, and cancel event writes balanced
  double-entry ledger journals; `/api/health` runs reconciliation
  (journals balance, escrow equals paid-but-unsettled totals, every
  trade has audit) and returns 503 if the books do not reconcile.
- **Settlement state machine.** Only legal transitions are accepted
  (confirmed → payment_secured → shipped → delivered →
  inspection_passed/failed → settled, with disputed/cancelled
  branches), only by trade parties, with conditional updates so a
  concurrent transition cannot skip a step.
- **Intake guardrails.** Multi-format intake is untrusted data:
  PII/secret redaction before storage, prompt-injection flags forcing
  human review, deterministic-first extraction (gpt-4o LLM in production on
  redacted text only, strict schema, fallback on error), missing
  fields asked as questions and never invented, and no auto-award —
  a human confirms, and award still needs the binding
  acknowledgement. Full contract: `docs/INTAKE_GUARDRAILS.md`.
- **Input limits.** Intake content is capped (200k chars by default),
  source types/intents are allow-listed, filenames are sanitized,
  binary content is detected and rejected, and all SQL is
  parameterized. Errors return stable `{error, code}` JSON without
  stack traces or internals.
- **Data labelling.** Sample rows are flagged `is_sample` and labelled
  "Sample"; cited market observations carry source and date. The
  settled price mark counts settled trades only, with observation
  count and confidence, and never names a counterparty.

## Secrets

- No secrets in the repository. The D1 database ID in
  `wrangler.jsonc` is an identifier, not a credential.
- Model/API keys (e.g. `OPENAI_API_KEY`) must be set as platform
  secrets (`wrangler secret put` / dashboard secret bindings), never
  committed, never sent to the client, never logged. `.env.example`
  lists names only. Local `.env` files are gitignored and must stay
  that way.
- If a key is ever pasted into intake content, chat, or a commit,
  treat it as compromised: revoke and rotate it. Intake redaction
  masks known key patterns in stored content, but redaction is a
  safety net, not a credential vault.

## Production roadmap: from evaluation access to real money

In priority order:

1. **Private identity.** OIDC (or equivalent) with per-user
   accounts bound to organizations, building on today's real
   email/password session auth (header impersonation already pinned
   off); MFA for award/settlement actions; email verification and
   password reset; reset stays operator-gated (`ADMIN_TOKEN`).
2. **Authorization (RBAC + object-level).** Roles per organization
   (trader, approver, ops, auditor, read-only), maker-checker for
   award and payment release above thresholds, and object-level
   checks on every endpoint (the current party/creator checks are
   the seed of this).
3. **KYB/AML and export control vendor.** Vendor identity/business
   verification, sanctions/PEP screening, beneficial-ownership
   checks, jurisdiction and end-use screening for controlled GPUs,
   periodic re-verification, and a documented appeals path, plugged
   into the existing KYB queue and export-control review routing.
4. **Payments and escrow provider.** Licensed payment/escrow
   partner integrated behind the settlement evidence model and
   double-entry ledger (accounting today, custody with the
   provider). No card/bank data touches this system (PCI scope
   stays with the processor).
5. **Encryption and key management.** TLS everywhere (platform
   default), encryption at rest (platform default), field-level
   encryption for delivery addresses and any retained PII, managed
   keys with rotation, and secrets in a managed store with access
   logging.
6. **Audit immutability at rest.** The agent action log is already
   hash-chained and trigger-protected; export the append-only audit
   to WORM/object-lock storage so neither application bugs nor a
   compromised operator can rewrite history. Reconciliation
   failures page a human, not just fail health checks.
7. **Abuse controls at scale.** Today's per-IP/per-account rate
   limits move to a distributed edge quota with bot controls,
   anomaly alerts (quote probing, award races, intake flooding),
   and cost caps on LLM calls.
8. **Backups and DR.** Point-in-time database backups with tested
   restores, documented RPO/RTO, and a rehearsed rollback for bad
   deploys (previous Worker version + schema migration discipline).
9. **Privacy lifecycle.** Retention schedule per data class, PII
   deletion/export workflows, data-processing agreements with every
   subprocessor (including any LLM provider — confirm zero-retention
   terms before sending even redacted content), and regional data
   residency decisions.
10. **Assurance.** Dependency and secret scanning in CI, SAST,
    periodic penetration testing, and a SOC 2 Type I → II path
    (policies, access reviews, change management, vendor management)
    before institutional counterparties are onboarded.

## Incident response (outline)

- **Detect:** health/reconciliation alerts, error-rate and latency
  alerts, audit-anomaly alerts (award conflicts, redaction spikes,
  injection flags), platform status.
- **Triage:** severity by money/privacy impact; freeze awards and
  settlement transitions first if integrity is in doubt (feature
  flag / read-only mode), preserve logs and database snapshots
  before remediation.
- **Contain:** revoke sessions/keys, disable compromised accounts,
  block abusive sources at the edge, pause LLM intake if it is the
  vector.
- **Eradicate/recover:** patch, rotate secrets, restore from backup
  if data integrity is lost, re-run reconciliation and blindness
  tests before reopening trading.
- **Notify:** affected counterparties and regulators per applicable
  law and contracts; a public status note that says what happened,
  what data was affected, and what changed — without speculating.
- **Learn:** blameless postmortem within five business days, action
  items tracked to closure, threat model updated.

## Responsible disclosure

If you find a vulnerability, please report it privately to the
maintainer (repository owner) with reproduction steps and impact.
Do not access other participants' data, attempt to extract rival
quotes, or disrupt the service while testing. We will acknowledge
reports, fix confirmed issues in priority order, and credit
reporters who wish to be named. Please include a demonstrated
impact with any scanner output.

## Design boundaries today

- **Evaluation access:** public, prefilled Sample credentials
  (above); production onboarding issues private credentials through
  the KYB queue, with email verification, password reset and/or
  OIDC on the roadmap.
- **KYB:** apply-and-approve queue with one-time temporary
  passwords; registry/vendor verification plugs into that queue.
- **Settlement evidence model:** ledger, document vault, e-sign
  intent, logistics/insurance evidence and inspection records are
  ready for escrow-provider, e-signature, carrier and inspection
  integration; none of those providers is connected today.
- **PII redaction:** pattern-based, layered with human review; it
  reduces exposure for structured identifiers and novel formats
  route to review.
- **Audit storage:** agent actions are hash-chained and
  trigger-protected in D1; audit rows are append-only by
  application convention, with WORM/object-lock export on the
  roadmap for storage-level enforcement.
- **Rate limiting:** per-IP/per-account in-memory fixed windows in
  the Worker (intake/PDF tighter than other writes, HTTP 429
  `rate_limited`, env-tunable caps), per-isolate; a distributed
  edge quota is the scaling step.
