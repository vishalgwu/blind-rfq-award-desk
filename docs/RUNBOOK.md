# Runbook — Blind RFQ Award Desk

Deployed system: two Cloudflare Workers (buyer/dealer + owner) over
one D1 database. Deployment/rollback: `docs/DEPLOYMENT.md`.
Owner controls: `docs/OWNER.md`. Security posture: `docs/SECURITY.md`.

## Signals

| Signal | Where | Healthy | Act when |
|---|---|---|---|
| Liveness + integrity | `GET /api/health` | 200, `ok: true`, `db: true`, reconciliation ok | 503 or any check false |
| Owner overview | Owner dashboard → Overview / System | pipeline moving, no stale KYB queue | stuck settlements, growing notification backlog |
| Ledger | Owner → Ledger & fees | journals balanced, escrow = paid-but-unsettled | reconciliation false |
| Audit chain | `GET /api/audit/verify` (logged in) | `ok: true` | chain broken — treat as integrity incident |
| Trading halt | `GET /api/risk/status` | `halted: false` unless deliberately halted | halted with no known reason |

## First checks (in order)

1. `curl /api/health` — if 503, read which check failed;
   `db_not_configured` means the D1 binding, not the code.
2. Owner dashboard → System + Ledger: counts, reconciliation, escrow.
3. Owner → Activity: last audit events for the RFQ/trade in question.
4. Cloudflare dashboard → Worker → Logs for 5xx / CPU-limit errors.
5. Market-data disagreement: check source dates and definitions
   (appraisal vs ask vs rental) in `docs/DATA_SOURCES.md` before
   believing either number. Never average a disagreement away.

## Common incidents

- **Double-award attempt (409):** expected behaviour. Confirm exactly
  one trade exists for the RFQ (owner → Trades); two would be a
  correctness incident — halt trading, snapshot, investigate.
- **Idempotency conflict (409):** a client reused a key with a
  different payload. The original response stands; use a new key.
- **Inspection failed / dispute freeze:** settlement is blocked by
  design. Owner resolves the freeze (`docs/TRUST.md`); never force a
  transition in the database.
- **Stuck settlement:** owner → Trades + Activity for the last
  transition; escalate to the counterparty, then dispute.
- **Suspected leak or abuse:** halt trading first (owner → Risk
  controls; reads and settlement continue), preserve audit/logs,
  then follow `docs/SECURITY.md` incident response.

## Rollback

Code/assets: Cloudflare → Worker → Deployments → previous version,
or revert on `main` and let the Git build redeploy (both Workers).
Data: deploys never wipe D1; schema changes are additive. Sample
reseed is operator-only (`POST /api/reset` with `ADMIN_TOKEN`).
Export before any destructive migration:
`npx wrangler d1 export blind-rfq-award-desk --remote --output=backup.sql`.

## Checklist

- [ ] `/api/health` green, reconciliation all-true
- [ ] Owner Overview: no stuck settlement, KYB queue current
- [ ] Audit chain verifies; no unexplained trading halt
- [ ] Worker logs: no new 5xx pattern
- [ ] Any manual state change has an audit-visible reason
