# Agent identity, immutable action log, confidence thresholds

Every automated surface that touches this platform — web assistant, CLI,
API integration, email parser, phone-note transcriber, MCP tool — acts
under its **own agent UID**, owned by a verified participant, with narrow
scopes. No anonymous automation, no shared credentials, and no agent can
ever do the two things that move money: bind an award or release
settlement. Those remain human-only, by construction.

## Agent registry

`POST /api/agents` (human participant) creates an agent:

```json
{ "name": "Intake agent", "surface": "cli",
  "scopes": ["read", "intake:create", "intake:confirm"] }
```

- `surface` ∈ `web | cli | api | email | phone | mcp` — where the agent
  runs, recorded for audit and incident response.
- `scopes` ⊆ `read`, `intake:create`, `intake:confirm`, `rfq:create`,
  `quote:create`, `feedback:create`. `intake:create` also covers
  `POST /api/intake/image`, but only for dealer-owned agents
  (buyer-owned agents get 403 `dealer_only`, like buyer humans).
  Requesting `award:bind` or `settlement:release` is
  rejected 422 `forbidden_scope`: those scopes cannot exist.
- The response returns `agent_uid` (UUID) and a one-time `agent_token`.
  Only the token's SHA-256 hash is stored; it cannot be shown again.
- `GET /api/agents` lists the caller's own agents (never token hashes).
- `POST /api/agents/:uid/revoke` revokes immediately; revoked agents get
  403 `agent_revoked` on every call.

Agent calls authenticate with headers instead of role/actor:

```
x-agent-uid: <uuid>
x-agent-token: <one-time token>
```

The server validates the token hash, active status, and that the owner
participant is KYB-verified, then acts **on behalf of the owner** with
the owner's role — blindness, privacy and domain rules apply unchanged.
Scope is checked per endpoint (`scope_denied` 403). Award attempts return
403 `agent_cannot_bind`; settlement transitions return 403
`agent_cannot_release` — even with a valid token and the owner's identity.

## Immutable action log

Every agent-authenticated request — reads included, allowed,
denied, failed, or routed to review — is appended to
`agent_actions`, as are identifiable credential failures (bad,
missing or revoked token, unverified owner: `agent:auth` entries,
payload = method+path only, never the presented token) and agent
create/revoke (`agent:create` / `agent:revoke`, committed in the
same transaction as the registry change). Handlers record rich
entries for intake/RFQ/quote/feedback writes; a router wrapper
records a generic route entry for everything else, so no
authenticated request goes unrecorded. Writes must log or fail
(500); reads log best-effort (always attempted, a log failure does
not break the read). Requests rejected before authentication
(rate limit, CSRF, wrong site) and unknown agent UIDs never
authenticated as an identifiable agent and are not in the chain:

| Field | Meaning |
|---|---|
| `agent_uid` | which agent acted (the UID is inside every entry) |
| `owner_id` | participant the agent acts for |
| `action` | e.g. `intake:create`, `rfq:create`, `award:bind` |
| `entity_type` / `entity_id` | what it touched |
| `payload_hash` | SHA-256 of the canonical payload (never raw PII) |
| `confidence` | extraction confidence where applicable |
| `threshold_decision` | `auto` \| `human_review` \| `rejected` |
| `outcome` | `created`, `confirmed`, `scope_denied`, … |
| `prev_hash` / `entry_hash` | hash chain: `entry_hash = SHA256(prev_hash + canonical(entry))` |

Immutability is enforced three ways:

1. **No update/delete routes** exist for the log.
2. **Database triggers** `RAISE(ABORT, 'agent_actions is immutable')` on
   any `UPDATE`/`DELETE` (SQLite/D1).
3. **Hash chain verification**: `GET /api/audit/verify` recomputes every
   entry from `GENESIS` and returns `{ok, broken_at}` only (entry
   count/head hash are withheld — they would leak other
   participants' agent activity timing).
   Even an attacker who drops the triggers and edits history is exposed
   at the exact entry where the chain breaks.

`GET /api/agents/:uid/actions` returns the owner's view of one agent's
history. Resetting the sample scenario does not touch agents or
the log — the registry, the chain, and the participant records
(and logins) of agent owners survive an operator reseed, while
sessions and workspace credentials are wiped; the chain still
verifies afterwards and surviving agents keep working.

## Confidence thresholds (human in the loop)

Extraction confidence routes work, configured by environment:

| Variable | Default | Meaning |
|---|---|---|
| `CONFIDENCE_AUTO_THRESHOLD` | `0.95` | at/above: agent may confirm |
| `CONFIDENCE_REVIEW_FLOOR` | `0.90` | below auto: human review queue |

- **≥ 0.95 — auto.** Intake lands as `draft`; an agent with
  `intake:confirm` scope may confirm it into an RFQ/quote.
- **0.90–0.95 — human review.** Intake lands `needs_review`; agent
  confirm is refused 403 `human_review_required`.
- **< 0.90 — human review mandatory.** Same refusal; the extraction is
  evidence for a human, never a decision.

Intake responses carry `threshold: {auto, floor, decision,
agent_confirm_allowed}`. `GET /api/review-queue` returns the
participant's own `needs_review` intakes plus agent actions pending
human review, and the owner dashboard's **Agents & feedback**
section presents the company-wide human-in-the-loop queue directed
to the owner (registry, feedback/calibration, chain verification;
seeded with 5 labelled Sample agents, 8 Sample feedback entries and
5 hash-chain entries). A human
participant can always confirm after review — the threshold gates
automation, not people. Binding acknowledgement for award is separate
and always human, at any confidence.
