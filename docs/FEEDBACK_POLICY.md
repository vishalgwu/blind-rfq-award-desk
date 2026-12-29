# Feedback loop + policy engine

How the platform learns from human corrections without ever silently
changing its own rules, and how every automated decision is tied to a
versioned policy. Companion docs: `docs/INTAKE_GUARDRAILS.md` (intake
pipeline), `docs/AGENT_IDENTITY.md` (agent UIDs, immutable action log,
confidence thresholds), `docs/EVALS.md` (eval cases + scoring).

## Principles

1. **Policies are data, versioned, never edited in place.** A change is
   a new version row; the previous active version becomes `superseded`
   and is retained for audit. Any past decision can be replayed against
   the exact policy versions that produced it.
2. **Evaluation is pure.** `evaluatePolicies(policies, context)` in
   `src/worker.js` has no I/O: same policies + same context = same
   decisions. It is exercised through the API in tests.
3. **Feedback is captured, redacted, and measured — not auto-applied.**
   Corrections become statistics, calibration data, drift signals and
   new eval cases. Threshold changes are *recommended* by the stats
   endpoint and *approved* by the owner publishing a new policy
   version from the dashboard (operator API as second path).
   Nothing auto-tunes.
4. **PII rules apply to feedback too.** Notes and corrected-field string
   values pass through the same redactor as intake before storage.

## Seeded policies (six v1 policies, active)

| Policy | Rule | Effect |
| --- | --- | --- |
| `confidence_threshold` | `{"auto":0.95,"review_floor":0.90}` | Extraction confidence ≥ auto: auto-eligible. Below auto: human review. Below floor: human review mandatory, agent cannot confirm. Active policy overrides the `CONFIDENCE_*` env fallback. |
| `price_sanity` | `{"min_ratio":0.2,"max_ratio":3}` | Unit price outside 0.2×–3× the cited reference median → human review (verify, not auto-reject). |
| `export_control_review` | `{"destinations":["HK","CN","RU","BY","IR","KP","SY","CU","MM"],"action":"human_review"}` | Destination on the list (explicit `destination_country`, extracted `delivery_country`, or named in the submission text) → human review + `export_control_review:<CC>` flag. Review, not a block: export licensing is an operator decision. |
| `pii_redaction` | `{"mandatory":true}` | Unredacted content reaching storage is a `block` decision. Intake redacts before storage, so this is a tripwire. |
| `agent_cannot_bind` | `{"agent_can_bind":false}` | Agent attempting `award:bind` / `settlement:release` → `block`. Human-only, always. |
| `mark_suppression` | `{"min_n":3}` | Settled-trade mark with n < 3 → `suppress`, so a single settled trade cannot republish the winner's price. |

Decision values: `allow`, `human_review` (with `mandatory: true` below
the review floor), `block`, `suppress`. Each decision carries
`{policy, version, decision, reason}`.

## Where decisions are recorded

- **Intake create:** active policies are evaluated against
  `{confidence, price_flag, destination, pii_redacted, actor_is_agent,
  action}`. The response includes
  `guardrails.policy = {versions: {name: version, …}, decisions: […]}`
  and a `policy_decisions` row is written in the same batch as the
  intake row. Any `human_review`/`block` decision forces
  `status = "needs_review"` (rejected stays rejected).
- **Intake confirm:** re-evaluated at confirm time; the response
  includes `policy_versions`, and a second `policy_decisions` row is
  written. Agent confirm uses the active policy's auto threshold.
- **Feedback:** each row stamps `policy_version` as
  `confidence_threshold@v<n>` active at capture time, plus the agent
  UID when submitted by an agent.

## API

Auth: participant login session, or agent
`x-agent-uid` / `x-agent-token` (feedback POST requires the
grantable `feedback:create` scope for agents; agents without it get
403 `scope_denied`). Market role is forbidden everywhere
here. Feedback and stats are **own-only** (actor-scoped).

### `POST /api/feedback` → 201

```json
{
  "entity_type": "intake | extraction | quote | rfq | trade | agent_action",
  "entity_id": "intake-…",
  "verdict": "correct | corrected | wrong | policy_violation",
  "corrected_fields": { "quantity": 6 },
  "note": "free text, PII-redacted before storage",
  "policy_tags": ["confidence_threshold"],
  "confidence": 0.92
}
```

- `corrected` requires non-empty `corrected_fields` (422 otherwise).
- Intake/extraction entities must belong to the caller (404 otherwise);
  confidence/kind/source_type are captured from the intake row when not
  supplied. Quote/RFQ/trade must exist; agent_action must be the
  caller's own.
- Response: `{feedback: {id, actor_id, agent_uid, entity_type,
  entity_id, verdict, corrected_fields, note, policy_tags, confidence,
  kind, source_type, policy_version, created_at}}`.

### `GET /api/feedback?limit=50` → `{feedback: [...]}` (own, newest first)

### `GET /api/feedback/stats`

```json
{
  "total": 4,
  "by_verdict": {"corrected": 1, "correct": 2, "wrong": 1},
  "correction_rate_by_field": {"quantity": {"corrected": 1, "total": 4, "correction_rate": 0.25}},
  "correction_rate_by_kind": {"quote": {"n": 3, "corrected_or_wrong": 1, "correction_rate": 0.333}},
  "correction_rate_by_source_type": {"email": {"n": 3, "corrected_or_wrong": 1, "correction_rate": 0.333}},
  "calibration": [
    {"bucket": "0.95-1.00", "lo": 0.95, "hi": 1, "n": 2, "correct": 2, "correct_rate": 1}
  ],
  "drift": [
    {"day": "2026-12-26", "intakes": 3, "avg_confidence": 0.91,
     "feedback": 4, "correction_rate": 0.5}
  ],
  "threshold_recommendation": {"action": "keep", "current_auto": 0.95,
    "reason": "insufficient calibration data to recommend a change"},
  "note": "Recommendation only. …"
}
```

- **Calibration buckets:** 0–0.50, 0.50–0.80, 0.80–0.90, 0.90–0.95,
  0.95–1.00; predicted confidence vs `correct` verdict rate and
  corrected/wrong `correction_rate` per band. This is the evidence
  for whether the 0.95 auto threshold is well calibrated.
- **Drift:** per-day own intake count + average extraction confidence,
  joined with feedback correction rate — watch for extractor or market
  drift after model/policy changes.
- **Threshold recommendation:** raise auto to 0.98 if the top bucket
  (n ≥ 5) is correct < 95% of the time; consider lowering to 0.90 if
  the 0.90–0.95 bucket (n ≥ 10) is correct ≥ 98%. Recommendation only.

### `GET /api/feedback/eval-export`

Corrected/wrong intake feedback exported in `evals/intake_cases.json`
format (`{version, note, cases: [{id, category, source_type, intent,
actor, input, expected: {kind, fields, missing_fields, guardrails}}]}`).
`input` is the **redacted** intake text; `expected.fields` is the
extraction with human corrections winning. Review before committing
exported cases to the eval suite — that review is the learning loop's
human gate.

### `GET /api/policies` · `GET /api/policies?include_history=1`

Active policies (or all versions with history):
`{policies: [{id, name, rule, version, status, created_by, created_at}]}`.

### `POST /api/policies` (operator) · `POST /api/owner/policies` (owner)

Two human paths to the same versioned publish core; agents and API
keys can never change policy. The operator path requires
`x-admin-token` matching `env.ADMIN_TOKEN` (unset secret = disabled,
403) plus a human participant session. The owner path requires an
owner session and is what the dashboard's inline publish form uses;
its publish is audit-logged (`policy_published`, rule included) in
the same atomic batch. Body `{name, rule, status?: "active" |
"draft"}` — no other fields. Rule shape is strictly validated per
policy name (422 on invalid): unknown keys, stringly numbers,
duplicate export destinations and out-of-range thresholds are
rejected, and the hard guardrails cannot be weakened
(`pii_redaction.mandatory` must stay `true`;
`agent_cannot_bind.agent_can_bind` must stay `false`). Creates
version `max+1`; `active` supersedes the previous active version in
the same batch and decisions immediately use the new version,
`draft` changes nothing live. Concurrent publishers race on
`UNIQUE(name, version)`; the loser gets 409 and rolls back. There
is deliberately **no update or delete endpoint**.

### `GET /api/owner/feedback?limit=50&offset=0` (owner only)

Whole-company feedback loop for the owner Policies page, alongside
the Agents & feedback section (agent registry, HITL queue directed
to the owner, calibration/drift, hash-chain verification; seeded
with 5 Sample agents, 8 Sample feedback entries and 5 hash-chain
entries): recent
feedback entries (newest first, with actor name/role and agent UID;
stored redacted and re-redacted on the way out) plus the same
calibration/drift/recommendation computation as
`GET /api/feedback/stats`, but over every participant's feedback
and intakes. Buyer/dealer sessions get 403 `owner_required`, no
session 401. Participant feedback/stats stay own-only.

## Design boundaries

- Participant feedback/stats are actor-scoped by design; the
  cross-participant aggregate is owner-only
  (`GET /api/owner/feedback`, Agents & feedback section).
- Calibration is reported with its evidence: buckets with small n
  are shown with their n, never smoothed into a claim.
- Export-control destination detection is explicit-field + name scan
  routing to human review; a sanctions-screening provider plugs
  into that review queue for production.
- The learning loop improves evals and informs threshold policy
  under human approval; model retraining/fine-tuning is a separate,
  deliberate step, never a silent side effect.
