# Runbook — Blind RFQ Award Desk

## Signals

| Signal | Where | Healthy | Alert when |
|---|---|---|---|
| Liveness + integrity | `GET /health` | 200, `ok: true`, all reconciliation checks true | 503 or any check false |
| Operational snapshot | `GET /metrics` | counts by state, `audit_gap_trades: 0`, `reconciliation_ok: true` | stuck trades non-empty, audit gaps > 0 |
| Ledger | `GET /ledger/balances` | every journal balanced; escrow equals paid-but-unsettled trade totals | `reconciliation.ok: false` |
| Request log | stderr, one JSON line per request | status mostly 2xx, ms small | 5xx present, or 409 rate spikes (double-award attempts / replay conflicts) |
| Pipeline | `python3 src/pipeline.py` exit code + report | exit 0, `flagged: []` or flags explained | non-zero exit (validation refused a batch) or new DISAGREEMENT flag |

## First checks (in order)

1. `curl /health` — if 503, read which reconciliation check failed.
2. `curl /metrics` — stuck trades (non-terminal, older than 14 days by
   default), audit gaps, state counts.
3. `curl /ledger/balances` — compare `escrow_cents` vs
   `expected_escrow_cents`; a mismatch means a settlement transition and
   its journal diverged — treat as a money incident, freeze awards.
4. Grep the JSON log for the trade/RFQ id; every state change also has an
   audit event (`GET /trades/{id}/timeline`).
5. Pipeline flags: open the two sources, check dates and definitions
   (reference value vs ask vs rental) before believing either number.
   Never average a disagreement away.

## Common incidents

- **Double-award attempt (409 on accept):** expected behaviour, not an
  outage. Confirm exactly one trade exists for the RFQ; if two exist,
  that is a correctness incident — snapshot the DB, stop writes.
- **Idempotency conflict (409):** a client reused a key with a different
  payload. The original response stands; the client must use a new key.
- **Inspection failed:** settlement is blocked by design. Path is
  dispute → cancelled (escrow refund journals) or dispute → settled by
  ops decision. Never force the transition in the DB.
- **Stuck settlement:** check audit timeline for the last transition and
  owner (buyer/dealer/ops); escalate to the counterparty, then dispute.
- **Bad market data batch:** pipeline refuses the whole batch atomically.
  Fix the record at the source; do not hand-edit the table.

## Rollback

- Web demo: redeploy the previous commit on the static host, or delete
  the site. No server state exists to migrate.
- Core: stop the process, restore the SQLite file from backup, restart.
  Ledger/audit are append-only, so a restore point is always explainable.
- Schema changes ship as additive migrations only; never rewrite
  `ledger_entries` or `audit_events` history.

## On-call checklist

- [ ] `/health` green and reconciliation all-true
- [ ] `/metrics`: no stuck trades, no audit gaps
- [ ] Pipeline last run exit 0; disagreement flags reviewed
- [ ] Log scan: no 5xx in the last window
- [ ] Backups: SQLite file copied; restore tested at least once
- [ ] Any manual state change has an audit-visible reason
