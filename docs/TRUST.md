# Trust layer: documents, dispute freeze, logistics, serials

This is the **settlement evidence model**: the records, hashes and
state transitions a legal, logistics, or insurance integration
plugs into.

- **Document vault** — `trade_documents` stores metadata plus a
  SHA-256 `content_hash` only. No file bytes are uploaded, stored, or
  fetched; `storage_ref` is an opaque reference a party records.
  Callers may send `content_hash` directly, or `content_text`, which is
  hashed server-side and discarded. Types: `contract`, `insurance`,
  `logistics`, `other`. Visibility is always `parties_only` for
  participants; the owner/ops surface may view.
- **E-sign intent record** — signing a contract records who
  acknowledged intent, when, and a hash of that acknowledgement
  (`trade_document_signatures`), ready for e-signature-provider
  integration (identity proofing and signing ceremony sit with the
  provider). Status moves `unsigned` → `partially_signed_stub` →
  `fully_signed_stub` when both parties have acknowledged.
- **Dispute freeze** — either trade party (or the owner) may freeze a
  non-terminal trade with a reason. While `dispute_frozen = 1`, every
  settlement transition is rejected with 409 `dispute_frozen` and
  `legal_next` is empty. Evidence (documents, logistics, inspection
  records) may still be added. Only the owner session
  (`POST /api/owner/trades/:id/dispute/resolve`) or an operator with
  the admin token (`POST /api/trades/:id/dispute/resolve` +
  `x-admin-token`) can clear the freeze. Resolving moves no money and
  does not change settlement status; the parties then resume the
  normal state machine. This is separate from the `disputed`
  settlement status, which still only exits via cancellation/refund.
- **Logistics / insurance evidence** — trades carry `carrier`,
  `tracking_number`, `eta_at`, plus `insurance_provider`,
  `insurance_policy_ref`, `insurance_coverage_cents`, and
  `insurance_evidence_document_id` (must point at an `insurance`
  document in the same trade's vault). Coverage is party-recorded
  evidence metadata, ready for insurer verification; carrier
  tracking polling plugs into the same record. Logistics may also be sent inline with
  the `shipped` transition as `{to: "shipped", logistics: {...}}`.
- **Serial registry** — `serial_registry` is global: one active trade
  per serial (normalised upper-case), across all trades. Inspection
  serials are registered in the same transaction as the inspection;
  parties may also pre-register via `POST /api/trades/:id/serials`.
  A serial active on another trade is rejected with 409
  `duplicate_serial_global`, without naming the other trade or its
  parties. The owner may release a serial with a reason
  (`POST /api/owner/serials/:serial/release`); released serials may be
  re-registered. Pre-registry inspection serials are backfilled on
  first boot after upgrade (first trade wins).

## API

| Route | Who | Notes |
| --- | --- | --- |
| `GET/POST /api/trades/:id/documents` | trade parties | list / add hash metadata |
| `POST /api/trades/:id/documents/:docId/sign` | trade parties | contract only, `{intent_ack: true}` |
| `GET/POST /api/trades/:id/logistics` | trade parties | carrier/tracking/ETA + insurance fields |
| `POST /api/trades/:id/dispute/freeze` | trade parties | `{reason}` |
| `POST /api/trades/:id/dispute/resolve` | operator admin token | parties get 403 |
| `GET/POST /api/trades/:id/serials` | trade parties | list / register serials |
| `GET /api/owner/trust` | owner | frozen trades, documents, serials, counts |
| `GET /api/owner/trades/:id/documents` | owner | vault + signatures |
| `POST /api/owner/trades/:id/dispute/freeze` · `…/resolve` | owner | resolve clears freeze only |
| `POST /api/owner/serials/:serial/release` | owner | `{reason}` required |

Agents cannot write any of these (mapped to the human-only
`settlement:release` scope, which agents may not hold). Scoped API
keys likewise cannot e-sign (`api_key_cannot_sign`) or freeze a
dispute (`api_key_cannot_freeze`); both are human-only, while a
write key may still create RFQs and submit quotes.

Tests: `node --test tests/test_trust.mjs`.
