# ADR 0002 — Atomic single-winner award and idempotency

Status: accepted. Context: accepting a quote creates a binding trade.
Double-clicks, retries, and two browser tabs must never create two
trades or two winners; a network retry must never duplicate a
quote or award.

Decision: the trade row is inserted with `INSERT … SELECT … WHERE
EXISTS (rfq still 'open')` inside one D1 `batch()` transaction;
quote accept/reject, RFQ status, ledger journal and audit rows in
the same batch are gated on that trade row existing, so a losing
award writes nothing and returns 409. `UNIQUE(trades.rfq_id)` is the
schema backstop. `binding_ack` from the creator is mandatory, and
only a human can give it — agents and API keys cannot bind.
Quote submission and award accept idempotency keys: same key + same
payload replays the original response; same key + different payload
is a 409. (The Python reference core implements the same semantics
with `BEGIN IMMEDIATE`.)

Alternatives: optimistic version checks only (rejected: still needs
the transaction for the multi-row award); distributed lock (rejected:
overkill for a single-writer store). Revisit when: the store moves
to Postgres with multiple writers — keep the transaction shape.
