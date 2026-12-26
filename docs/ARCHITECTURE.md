# Architecture

## Data model

- `organizations` — buyer/dealer/ops, `kyb_status` gates trading.
- `rfqs` — direction, asset type (bare/node/rack), GPU slug, quantity,
  grade minimum (+ exact flag), config JSON with `exact_axes` (capacity
  fields are minimums unless pinned exact), delivery state public,
  city/street private, deadlines, warranty floor, status, version.
- `quotes` — one active quote per dealer per RFQ (unique constraint),
  unit price in cents, shipping, grade/lead/warranty offered, expiry.
- `trades` — unique per RFQ and per accepted quote; landed unit/total in
  cents; settlement status; settled timestamp.
- `audit_events` — append-only; actor, entity, old/new status, payload.
- `idempotency_keys` — unique (org, key, endpoint) with request hash.

## API

```
POST /rfqs                          create RFQ (Idempotency-Key supported)
GET  /rfqs/{id}                     dealer view hides city/street
POST /rfqs/{id}/quotes              submit blind firm quote
GET  /rfqs/{id}/quotes              buyer: all, ranked; dealer: own only
POST /rfqs/{id}/accept-quote        {quote_id, binding_ack: true}
POST /rfqs/{id}/cancel
POST /trades/{id}/transition        {to_status, note}
GET  /trades/{id}/timeline          audit events
GET  /pricing/mark?gpu_slug=h100-sxm5&asset_type=node&grade=C
GET  /health
```

## Invariants

1. Integer cents only; totals derived server-side.
2. Unverified organisations cannot create, quote, accept, or settle.
3. Blind bids and buyer address privacy enforced in queries, not the UI.
4. Exactly one accepted quote and one trade per RFQ, under concurrency.
5. Expired quotes, cancelled RFQs, and non-compliant quotes cannot win.
6. Settlement transitions follow the legal table; every change audited
   in the same transaction.
7. Price mark = median settled trades, with n and confidence; quotes are
   never silently mixed in.
