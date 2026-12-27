# Security

Blind RFQ Award Desk is market infrastructure for AI hardware: verified
buyers and dealers trade GPU servers through blind firm quotes, exactly
one binding award, tracked settlement, a double-entry ledger, and a
price mark derived from settled trades only. That makes confidentiality
(blind quotes, delivery location), integrity (single winner, money,
ledger, audit), and identity (who may trade) the core security
properties — ahead of availability.

This document states plainly what is enforced today, what is
deliberately review-mode only, and what must change before real money
moves. Nothing here should be read as claiming production readiness
that the code does not have.

## Current deployment mode: review mode (read this first)

The deployed product has **real login with Sample accounts**.
Buyers/dealers authenticate with email + password (PBKDF2-HMAC-SHA256
salted hashes); the server derives the actor from the session cookie /
Bearer token (hashed at rest, expiry + logout revocation enforced).
Client `x-role`/`x-actor` headers cannot impersonate anyone
(`AUTH_ALLOW_HEADER_ACTORS` is pinned `"0"` in production config; it
exists only for in-process test suites). The remaining review-mode
boundary: seeded Sample credentials are public/documented, so anyone
can log in as a Sample company; never put real prices or data in
those accounts. `POST /api/reset` is additionally operator-only,
requiring `x-admin-token` matching
the `ADMIN_TOKEN` Worker secret (unset = disabled), so the market
and audit trail cannot be wiped by link holders.

That is a deliberate, documented boundary for a reviewable product
with sample data: authentication is real, Sample credentials are
public. No real funds, real counterparty data, or real personal data
may be put into Sample accounts. The section "Before real money" below lists the
exact changes required to leave review mode.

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
  `tests/test_owner.mjs` ("leak: anon/market surface …"). Residual: sequential audit/notification ids let a
  participant count hidden events between their own; serial-registry
  duplicate checks confirm a guessed serial exists on some active
  trade (anti-counterfeit by design, no party/trade named).
- **KYB gate (modeled).** Only participants with
  `kyb_status = 'verified'` can act as buyer/dealer; others get 403
  `not_verified`. The status is currently seeded data, not a vendor
  check — see roadmap.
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
- **Intake guardrails.** Multi-format intake (phone notes, email,
  CSV/Excel exports, PDF/screenshot extracted text) is treated as
  untrusted data:
  - PII and secrets (email, phone, SSN, Luhn-checked card numbers,
    street addresses, API-key/token patterns) are detected and
    redacted **before** storage or logging; only redacted content is
    stored (`intake_submissions.redacted_content`), and audit rows
    record PII types/counts, never values.
  - Prompt-injection patterns (ignore-instructions, fake system
    turns, exfiltrate-to-URL, force-award, forged `binding_ack`) are
    flagged and route the submission to `needs_review`.
  - Extraction is deterministic-first with per-field confidence,
    catalog pinning (A100/H100/H200/B200/B300), range validation,
    price-sanity checks against cited market data, and duplicate
    detection by content hash. Missing fields become questions;
    values are never invented.
  - Optional LLM extraction runs only if a server-side API key is
    configured, sends **redacted** text only, uses a strict JSON
    schema at temperature 0 with a timeout, and falls back to the
    deterministic result on any error. Conflicts between the two are
    flagged for review, not silently resolved.
  - Intake never auto-awards and never auto-submits: a human confirms
    the extracted fields, and award still requires the binding
    acknowledgement through the normal path.
- **Input limits.** Intake content is capped (200k chars by default),
  source types/intents are allow-listed, filenames are sanitized,
  binary content is detected and rejected, and all SQL is
  parameterized. Errors return stable `{error, code}` JSON without
  stack traces or internals.
- **Data honesty.** Sample rows are flagged `is_sample` and labelled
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

## Before real money: required changes

Review mode must not handle real trades. In priority order:

1. **Real authentication.** OIDC (or equivalent) with per-user
   accounts bound to organizations; server-side sessions or signed
   tokens with expiry and revocation; MFA for award/settlement
   actions. Remove header-trusted identity; keep reset operator-gated
   (`ADMIN_TOKEN`) or remove it outside non-production.
2. **Authorization (RBAC + object-level).** Roles per organization
   (trader, approver, ops, auditor, read-only), maker-checker for
   award and payment release above thresholds, and object-level
   checks on every endpoint (the current party/creator checks are
   the seed of this).
3. **Real KYB/AML and export control.** Vendor identity/business
   verification, sanctions/PEP screening, beneficial-ownership
   checks, jurisdiction and end-use screening for controlled GPUs,
   periodic re-verification, and a documented appeals path. Seeded
   `kyb_status` is not a control.
4. **Payments and escrow.** Licensed payment/escrow partner; the
   ledger model here is accounting, not custody. No card/bank data
   touches this system (PCI scope stays with the processor).
5. **Encryption and key management.** TLS everywhere (platform
   default), encryption at rest (platform default), field-level
   encryption for delivery addresses and any retained PII, managed
   keys with rotation, and secrets in a managed store with access
   logging.
6. **Audit immutability.** Append-only audit exported to WORM/object-
   lock storage with hash chaining, so neither application bugs nor
   a compromised operator can rewrite history. Reconciliation
   failures must page a human, not just fail health checks.
7. **Abuse controls.** Rate limiting and bot controls per account/IP,
   request-size limits at the edge, anomaly alerts (quote probing,
   award races, intake flooding), and cost caps on LLM calls.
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
reporters who wish to be named. There is no bug-bounty program at
this stage; please do not submit automated scanner output without a
demonstrated impact.

## Honest limits today

- Public Sample credentials (above); production needs private
  credentials, email verification, password reset and/or OIDC.
- KYB status is seeded, not verified against any registry or vendor.
- Escrow is a ledger model; no real payments, contracts, e-signature,
  shipping, or inspection integrations exist.
- PII redaction is pattern-based and will miss novel formats;
  it reduces exposure, it does not guarantee removal.
- Audit rows are append-only by application convention, not by
  storage enforcement; anyone with database write access could alter
  them. WORM export is on the roadmap, not in place.
- Rate limiting is basic: per-IP in-memory fixed windows in the
  Worker (intake/PDF tighter than other writes, HTTP 429
  `rate_limited`, env-tunable caps). Per-isolate only, not a
  distributed quota; platform rate-limit rules remain the hard
  ceiling before wide sharing.
