# Risk controls

Four server-enforced controls guard the binding moment. Defaults are
wide so the Sample flow never trips them; every limit is env-tunable
and invalid env values fall back to the default.

| Control | Env | Default |
|---|---|---|
| Price collar (high) | `PRICE_COLLAR_HIGH_MULTIPLIER` | `3` |
| Price collar (low) | `PRICE_COLLAR_LOW_MULTIPLIER` | `0.2` |
| Exposure limit per participant | `PARTICIPANT_EXPOSURE_LIMIT_CENTS` | `5000000000` ($50M) |
| Four-eyes threshold | `FOUR_EYES_AWARD_THRESHOLD_CENTS` | `1000000000` ($10M) |

## Price collar (fat-finger guard)

A quote's landed unit price is compared with the median of cited
public observations for the same GPU and unit (`usd_per_node`,
`usd_per_gpu` for bare cards, `usd_per_rack`). Range-only cited rows
contribute their midpoint; Sample and settled rows never enter the
reference. Above `3x` or below `0.2x` the median (mirrors the
`price_sanity` policy) the quote is rejected with
`422 price_collar_confirmation_required` unless resent with
`price_collar_ack: true`. The flag, ratio and reference are stored on
the quote (`collar_status`, `collar_ratio`,
`collar_reference_cents`, `collar_confirmed`) and shown in the quote
ladder. Award re-checks against the current cited median and needs
the awarder's own `price_collar_ack`. A lane with no cited rows is
`no_reference` and never blocks — the collar does not invent prices.

## Credit / exposure limits

Open exposure for a participant is the sum of awarded-but-unsettled
trade totals where they are payer or payee (settled and cancelled
trades free the limit). An award that would push either party over
their limit is rejected with `409 exposure_limit_exceeded`. The
caller's own figures are named in full; a counterparty breach is
reported anonymised (`anonymous_counterparty`, no exposure/limit
figures) so the error cannot unmask or fingerprint a bidder
pre-award. The owner risk view still shows every participant. The limit is
the env/default value, or a per-participant override the owner sets
(`POST /api/owner/participants/:id/exposure-limit`, `null` clears it;
stored in `participant_exposure_limits`, audited). The check is
repeated inside the atomic award INSERT, so concurrent awards cannot
both slip past it. Participants see their own headroom at
`GET /api/risk/me`.

## Kill switch (trading halt)

The owner can halt trading from the owner dashboard (Risk controls)
or `POST /api/owner/risk/halt` with `{halted: true, reason}`. While
halted, new RFQs, quotes and awards (including intake-confirmed ones)
return `503 trading_halted`; reads, market data and settlement of
existing trades continue. State lives in the `risk_controls`
singleton, is disclosed on `GET /api/health` and
`GET /api/risk/status`, and every halt/resume is written to the audit
log (`trading_halted` / `trading_resumed`, actor `owner-1`).

## Four-eyes large awards

An award whose landed total is above the threshold cannot bind until
a second approver confirms. The first award attempt creates a pending
approval and returns `409 four_eyes_approval_required` with it;
nothing binds and the RFQ stays open. The creator may also
pre-request via `POST /api/rfqs/:id/award-approvals`.

- `approver_id` in the award/request body designates a verified
  participant — never the creator, never the winning bidder, and
  never any invited/actual bidder on the RFQ (a rival approver
  would learn the award is above threshold and could undercut it
  pre-award). Only that participant (or the owner) can decide.
  Participant approval views withhold creator/approver ids and the
  total (`requested_by_you` / `approver_is_you` / threshold only);
  the full row is owner-only, so blindness is preserved.
  Approval views carry `quote_id` only, never dealer identity, and
  every ineligible approver gets the same generic
  `invalid_approver` error (no probing oracle for the anonymised
  winner).
- Without `approver_id`, the approval goes to the owner queue
  (owner dashboard → Risk controls, or
  `POST /api/owner/award-approvals/:id/approve|reject`).
- Participants list/decide theirs at `GET /api/award-approvals` and
  `POST /api/award-approvals/:id/approve|reject`. Agents can never
  approve.
- Approvals expire after 72 hours, are single-use (consumed by the
  award that uses them, inside the same atomic batch), and every
  request/decision/consumption is audited.

## Owner surface

`GET /api/owner/risk` returns halt state, config, per-participant
exposure/headroom, pending approvals and collar-flagged quotes; the
owner dashboard renders it as the Risk controls section with halt /
resume, approval decisions and per-participant limit setting. The
owner still cannot bid, quote or award.

## Schema

`risk_controls`, `participant_exposure_limits`, `award_approvals`
(single pending/approved row per RFQ+quote via partial unique
indexes), collar columns on `quotes`, and exposure indexes on
`trades(buyer_id, status)` / `trades(dealer_id, status)`. Existing
databases migrate automatically in `ensureCoreSchema`; empty
databases bootstrap from the regenerated `src/schema_sql.js`.
