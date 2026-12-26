# ADR 0002 — Atomic single-winner award and idempotency

Status: accepted. Context: accepting a quote creates a binding trade.
Double-clicks, retries, and two browser tabs must never create two trades
or two winners; a network retry must never create a duplicate RFQ/quote.

Decision: acceptance runs in one `BEGIN IMMEDIATE` transaction that
re-checks RFQ status, deadlines, quote status/expiry and compliance,
then accepts one quote, rejects the rest, awards the RFQ, inserts the
trade, writes audit events and the award ledger journal — or rolls back
entirely. `UNIQUE(rfq_id)` and `UNIQUE(accepted_quote_id)` on trades are
the schema-level backstop. `binding_ack` is mandatory. Creation endpoints
take idempotency keys: same key + same payload replays the original
response; same key + different payload is a 409.

Alternatives: optimistic version checks only (rejected: still needs the
transaction for the multi-row award); distributed lock (rejected:
overkill for a single-writer store). Revisit when: the core moves to
Postgres with multiple writers — keep the transaction shape, add
`SELECT ... FOR UPDATE` on the RFQ row.
