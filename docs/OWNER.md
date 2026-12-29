# Owner Dashboard — the company control room

A **second, separate website** for the company owner/controller. The
buyer/dealer site stays simple: each company logs in and sees only its
own requests, quotes, notifications, and activity. This site is where
the owner sees what is actually going on inside the company and
controls it.

Same Worker code, same D1 database, different static assets
(`owner/`) and a different `workers.dev` name. Nothing about the
buyer/dealer site changes.

## What the owner gets, and why

A marketplace owner who cannot see inside the venue cannot run it:
stuck settlements, unapproved companies, fee/escrow drift, colluding
dealers, stale price marks, and a growing notification backlog are
all invisible from a participant account. The dashboard therefore
shows, in simple English, across **16 sections**:

| Page | What it answers |
|---|---|
| **Overview** | Open requests, blind quotes, trades, GMV, settled GMV, platform fees, escrow held, companies, KYB waiting, deadlines passed, settlement pipeline, recent activity |
| **Requests** | Every buy/sell request, creator, invited dealers, quote count, terms, full delivery, deadline |
| **Quotes** | Every blind quote with landed total and compliance — dealers cannot see each other, the owner can, to police collusion |
| **Trades** | Binding awards and settlement stage (confirmed → payment secured → shipped → delivered → inspected → settled) |
| **Trust & disputes** | Document vault and e-sign intent records (settlement evidence model), dispute freezes, logistics/insurance evidence, serial registry; owner can freeze/resolve a dispute and release a serial |
| **Risk controls** | Trading halt switch, price-collar/exposure config, per-participant exposure limits, pending four-eyes award approvals (owner can approve/reject), collar-flagged quotes |
| **Prices & receipts** | Settled-trade marks per lane (suppressed below n=3, Sample kept apart), settlement receipts, plus all 56 cited public observations with source + date |
| **People & KYB** | Every company, contact, activity counts, last login; **Approve/Reject** pending applications from the KYB queue |
| **Ledger & fees** | Double-entry balances, reconciliation checks, recent journal entries |
| **Intake review** | Messy-file submissions after PII redaction, extracted fields, confidence, status; owner can edit extracted fields and approve/reject |
| **Agents & feedback** | Agent registry (5 labelled Sample agents), feedback and calibration/drift (8 labelled Sample feedback entries), human-in-the-loop queue directed to the owner, and hash-chain verification (5 seeded hash-chain entries) |
| **Audit** | Append-only audit trail — who did what, when; cannot be edited |
| **Notifications** | Outbox backlog by channel/status and recent notices; in-app delivery plus signed webhook deliveries, with the outbox as the email/SMS provider integration point |
| **Workspace** | Participant watchlists, templates, API-key metadata (never hashes/secrets), signed webhook deliveries (attempts/outcomes), and the fleet register with cited-median values |
| **Policies** | Six seeded v1 guardrail policies, versioned, with inline publish-new-version form, plus the feedback & calibration loop: recent redacted participant corrections, confidence-band correction rates, drift, and the threshold recommendation |
| **System** | Health, table counts, active sessions, safety config (secret values never shown) |

### Safe actions only

The owner's write powers here are the control-room ones: **KYB
approve/reject**, **intake approve/reject and field edit**, **four-eyes approval decisions**, **trading
halt/resume**, **per-participant exposure limits**, **dispute
freeze/resolve**, **serial release**, and **publishing a new
policy version** from the Policies page. The owner cannot bid,
award, move settlement, or extend deadlines from this dashboard:

- Trading belongs to the parties; an owner who could award would
  destroy dealer trust in blindness.
- Policy publish is versioned, never an in-place edit: the new
  version supersedes the previous active one in one atomic batch
  and the publish (rule included) is written to the audit log.
  Rule JSON is strictly validated per policy, and the hard
  guardrails cannot be weakened (`pii_redaction.mandatory` must
  stay `true`, `agent_cannot_bind.agent_can_bind` must stay
  `false`). The operator `ADMIN_TOKEN` API (`POST /api/policies`)
  remains as the second path. The Sample owner account provides
  one-click evaluation access; production replaces it with a
  private credential. Policy publishing is audited and reversible
  by publishing again, and cannot weaken the hard guardrails or
  trade.
- Owner sessions are rejected (`403 owner_dashboard_only`) on every
  participant endpoint, and buyer/dealer sessions get
  `403 owner_required` on every `/api/owner/*` endpoint. No session
  gets `401`. Header impersonation (`x-role`/`x-actor`) never
  qualifies, even with the test-only flag on.

## Owner account

The owner is **not a participant**: credentials and sessions live in
their own tables (`owner_users`, `owner_sessions`), so no participant
query can ever return the owner, and the owner can never be invited
to a request.

Seeded **Sample** account for one-click evaluation access —
also reached from the buyer/dealer homepage via **Log in as
Company Owner** (password stored only as a salted PBKDF2 hash,
prefilled on the owner login page):

| Email | Password |
|---|---|
| `owner@awarddesk.example` | `Owner-Sample-2026!` |

Production onboarding replaces this with a private credential
(OIDC/SSO + MFA on the roadmap), exactly as Sample buyer/dealer
accounts give way to private per-company credentials through the
KYB queue.

## API

All endpoints require an owner session (cookie or Bearer token from
`POST /api/auth/login`):

```
GET  /api/owner/overview        KPIs, pipeline, recent activity
GET  /api/owner/rfqs            all requests (?limit=1-500)
GET  /api/owner/quotes          all quotes with landed totals
GET  /api/owner/trades          all trades + settlement stage
GET  /api/owner/participants    companies + KYB + activity counts
POST /api/owner/participants/:id/approve
POST /api/owner/participants/:id/reject
GET  /api/owner/market          per-lane marks + cited observations
GET  /api/owner/ledger          balances + reconciliation + entries
GET  /api/owner/audit           append-only audit trail
GET  /api/owner/notifications   outbox counts + recent
GET  /api/owner/workspace       watchlists/templates/keys/webhooks/fleet
GET  /api/owner/policies        all policy versions
POST /api/owner/policies        publish new version (supersede + audit)
GET  /api/owner/feedback        recent redacted feedback + calibration/drift
GET  /api/owner/agents-feedback registry + feedback/calibration + HITL queue
POST /api/owner/agents-feedback/verify-chain  hash-chain verification
GET  /api/owner/intake          intake queue (?status=needs_review)
POST /api/owner/intake/:id/approve|reject
POST /api/owner/intake/:id/edit
GET  /api/owner/trust           documents/disputes/serials evidence
GET  /api/owner/trades/:id/receipt     one trade's receipt chain (current + superseded)
GET  /api/owner/trades/:id/documents
POST /api/owner/trades/:id/dispute/freeze|resolve
POST /api/owner/serials/:id/release
GET  /api/owner/risk            halt state, config, exposure, approvals
POST /api/owner/risk/halt       halt/resume trading
POST /api/owner/participants/:id/exposure-limit
GET  /api/owner/award-approvals four-eyes queue (real quote ids)
POST /api/owner/award-approvals/:id/approve|reject
GET  /api/owner/health          counts + reconciliation + config flags
```

Money is integer cents everywhere, as on the main site.

## Deploy the second site (one time)

The main site deploys from `wrangler.jsonc`. The owner site deploys
from `wrangler.owner.jsonc`: Worker name `blind-rfq-owner`, assets
`./owner`, same D1 database (`blind-rfq-award-desk`), so both sites
read/write one company record live.

### Option A — Cloudflare dashboard (no terminal)

1. Push this repo to GitHub (the owner files must be on `main`).
2. Cloudflare dashboard → **Workers & Pages** → **Create** →
   **Workers** → **Import a repository** (or "Connect to Git").
3. Select the same GitHub repo (`blind-rfq-award-desk`).
4. Set the Worker name to **`blind-rfq-owner`**.
5. Build command: leave empty. Deploy command:
   `npx wrangler deploy --config wrangler.owner.jsonc`
6. Deploy.
7. Open the new `https://blind-rfq-owner.<your-subdomain>.workers.dev/`
   URL, enable the production `workers.dev` domain if prompted
   (Worker → Settings → Domains & Routes), and log in with the
   Sample owner account above.
8. Confirm Overview numbers match the buyer/dealer site (same
   database).

No SQL paste is needed: the Worker auto-creates the owner tables and
Sample owner account on first API request, including on the existing
production database. No secrets are required for the owner site.

### Option B — Wrangler CLI

```bash
npx wrangler login
npx wrangler deploy --config wrangler.owner.jsonc
```

### After deploying

- Production onboarding replaces the Sample owner credential with
  a private one (OIDC/SSO + MFA roadmap).
- The two Workers share one D1 database. Owner pages are
  read-heavy; keep `limit` parameters modest.
- Custom domains are optional; `workers.dev` serves both sites
  today.
