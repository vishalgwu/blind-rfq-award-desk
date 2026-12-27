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
   endpoint and *approved* by an operator creating a new policy
   version. Nothing auto-tunes.
4. **PII rules apply to feedback too.** Notes and corrected-field string
   values pass through the same redactor as intake before storage.

## Seeded policies (v1, active)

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

Auth: existing `x-role` / `x-actor` participant headers, or agent
`x-agent-uid` / `x-agent-token` (feedback POST requires the
`intake:create` scope for agents). Market role is forbidden everywhere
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
  0.95–1.00; predicted confidence vs `correct` verdict rate. This is
  the evidence for whether the 0.95 auto threshold is honest.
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

### `POST /api/policies` (operator only)

Requires `x-admin-token` matching `env.ADMIN_TOKEN` (unset secret =
disabled, 403) and a human participant — agents can never change
policy. Body `{name, rule, status?: "active" | "draft"}`. Rule shape is
validated per policy name (422 on invalid). Creates version
`max+1`; `active` supersedes the previous active version, `draft`
changes nothing live. There is deliberately **no update or delete
endpoint**.

## Frontend contract (for the web UI track)

- **Intake review screen:** render `guardrails.policy.decisions` as a
  policy panel (policy name, version, decision pill, reason) next to
  the existing guardrail panel; surface `export_control_review:<CC>`
  in review flags. Show the active threshold from
  `guardrails.threshold` (`auto` / `floor` / `decision`).
- **Feedback affordance:** on intake review, RFQ/quote/trade detail,
  add Correct / Corrected / Wrong / Policy violation actions.
  "Corrected" posts the edited field map as `corrected_fields`; note
  field is optional free text (tell users PII is redacted).
- **Policy view (Settings):** list active policies from
  `GET /api/policies` with rule JSON pretty-printed and version;
  history toggle uses `include_history=1`. No edit UI — policy changes
  are operator/API actions; display only.
- **Learning dashboard:** `GET /api/feedback/stats` drives correction
  rate by field/kind/source, calibration bucket chart (predicted vs
  correct rate, diagonal = perfect calibration), drift table, and the
  threshold recommendation card with its reason. Eval export button
  downloads `GET /api/feedback/eval-export` JSON.
- Errors are the standard `{error, code}` shape; codes here include
  `invalid_entity_type`, `invalid_verdict`, `missing_corrections`,
  `invalid_policy_name`, `invalid_policy_rule`, `admin_required`.

## Honest limits

- Feedback/stats are actor-scoped sample-account data; there is no
  cross-participant aggregate or operator-wide view yet.
- Calibration is only as good as feedback volume; buckets with small n
  are shown with their n, never smoothed into a claim.
- Export-control destination detection is explicit-field + name scan;
  it routes to human review, it is not a sanctions-screening service.
- The learning loop improves evals and informs threshold policy; it
  does not retrain or fine-tune any model.
