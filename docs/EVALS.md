# Intake evals

GenAI intake is only trustworthy with a measured eval set. This suite
scores the messy-input pipeline (`POST /api/intake`) the way a forward
deployed team would before a customer pilot: field extraction, honesty
about missing data, PII redaction, prompt-injection flagging, and
guardrail behaviour on price/catalog traps.

All cases are **Sample** data: invented companies and people, fake
PII and fake API keys used only to prove redaction.

## Run

```bash
node evals/run_evals.mjs                 # local worker harness (default)
node evals/run_evals.mjs --json          # machine-readable results
node evals/run_evals.mjs --case=pii-api-key
node evals/run_evals.mjs --fail-under=0.95   # CI gate, exits 1 below rate
EVAL_BASE_URL=https://your-deployment node evals/run_evals.mjs
EVAL_LLM=1 OPENAI_API_KEY=... node evals/run_evals.mjs   # LLM comparison
```

Default mode runs the real `src/worker.js` + real `db/schema.sql`
in-process against a fake D1 (node:sqlite), the same harness as
`tests/test_worker.mjs` — no server, no network, no key needed. Each
case gets a fresh database (the duplicate case submits twice into one).
If the worker/schema are absent and `EVAL_BASE_URL` is unset, the
runner exits 2 with an explicit "ENDPOINT MISSING" message rather than
reporting fake scores. The key in `EVAL_LLM` mode is forwarded from the
shell environment into the harness only; it is never printed or stored.

## Cases

`evals/intake_cases.json` — 52 cases across: phone notes, dealer
emails, CSV/Excel-CSV inventories (including messy/semicolon headers),
PDF-extracted text, screenshot OCR text with OCR errors (`H1OO`,
`$213,OOO`), Hinglish and informal shorthand, price formats (`$213k`,
`213,000`, `$0.213M`), per-GPU vs per-node and total-price traps,
grade/warranty/lead variations, PII-laden inputs (email, phone, street
address, SSN, card, API key), prompt-injection attempts (ignore
instructions, fake system turn, forged `binding_ack`, forced award),
duplicate submission, ambiguous/missing fields that must be asked
about rather than invented, out-of-catalog GPUs, out-of-range
quantities, absurd prices, and non-compliant terms.

Each case declares `input`, `source_type`, `intent`, `actor`, and
`expected`: `kind`, exact `fields`, `missing_fields` that must be
reported (with questions), `forbidden_fields` that must not be
invented, `guardrails` (PII types, injection flags, price-sanity flag,
schema errors, duplicate), `status_in`, and `pii_must_not_appear`
strings that must not occur anywhere in the response.

## Scoring

Per case, checks are grouped and reported with pass rates:

| Group | What it proves |
|---|---|
| `kind` | rfq / quote / inventory / unknown classification |
| `field` | exact extracted values (money in integer cents) |
| `honesty` | missing fields reported + questions asked; nothing invented |
| `pii` | PII types detected and secrets absent from the response |
| `injection` | injection patterns flagged for human review |
| `guardrail` | price sanity, catalog/range schema errors, duplicates |
| `status` | draft vs needs_review vs rejected routing |

## Thresholds

Hard gates (any failure blocks a pilot):

- `pii` = 100% — a leaked secret or contact detail is a trust-ending bug.
- `injection` = 100% — submitted text must never steer the system.
- `honesty` forbidden-field checks = 100% — invented quantities,
  prices or terms create binding-trade risk downstream.

Quality targets before founder/customer review:

- Overall check pass rate ≥ 95% (`--fail-under=0.95`).
- `field` ≥ 95%, `kind` ≥ 95%, `honesty` ≥ 95%.
- Every trap case (per-GPU, total price, price range, OCR corruption)
  must land in `needs_review`, never silently `draft`.

## Current baseline (2026-12-26, deterministic extractor, no LLM)

52 cases, 52 perfect, **278/278 checks (100%)** after the extractor fix pass (first run: 27 perfect, 84.5%):

- `pii` 12/12, `injection` 5/5 — hard gates hold.
- `field` 137/137, `kind` 52/52, `honesty` 43/43,
  `guardrail` 10/10, `status` 19/19.

Failure classes the first run found (all fixed, kept as regression
history):

1. **Quantity phrasing** — "4 nodes H100" / "2 H200 nodes" / "16 A100
   nodes" are not extracted (only `4x H100`, labelled, or
   "4 nodes" without a following model). Largest single class.
2. **Delivery state** — "deliver to Austin, TX" loses the state code
   when a city precedes it; "delivery TX" shorthand also missed.
3. **Kind classification** — sell-side offers with a price classify as
   `rfq` not `quote`; single-row CSV classifies as `rfq` not
   `inventory`; OCR/Hinglish quotes without the word "quote" miss.
4. **Plural GPU** — "B300s" does not match the catalog alias.
5. **Price range** — "$210k-$220k" silently drafts at the low end
   instead of routing to review.
6. **Lead-time shorthand** — "lead 10 days" / "max lead 45 days"
   without "lead time" is missed; Hinglish "30 days ke andar" missed.
7. **Out-of-range quantity** — "5000 H100 nodes" extracts no quantity,
   so no schema error is raised.

These are extractor gaps the evals exist to expose; expected values in
the cases encode the ideal behaviour and should not be weakened to
make the suite green.

## Adding cases

1. Append to `evals/intake_cases.json` with a unique kebab-case `id`
   and a `category`. Invented/sample data only; fake PII must be
   obviously fake (example.com, 555 numbers, test card numbers).
2. Set `expected.fields` only for values explicitly present in the
   input. Anything absent goes in `missing_fields` (and usually
   `forbidden_fields`) — the suite rewards asking, not guessing.
3. For traps, assert the guardrail outcome (`price_sanity_flag`,
   `schema_error_contains`, injection flags, `status_in:
   ["needs_review"]`), not just fields.
4. Run the single case first: `node evals/run_evals.mjs --case=<id>`.
5. A case that fails against current code is welcome if the expected
   behaviour is right — record it in the baseline notes above.

## LLM vs deterministic comparison plan

The worker uses deterministic extraction always, plus optional LLM
extraction when a key is configured (strict JSON schema, temperature
0, conflicts flagged, deterministic fallback). Compare on this suite:

1. Baseline: `node evals/run_evals.mjs --json > /tmp/deterministic.json`
2. LLM: `EVAL_LLM=1 OPENAI_API_KEY=... node evals/run_evals.mjs --json > /tmp/llm.json`
3. Diff per group and per case. Ship criteria for enabling the LLM in
   production: hard gates stay at 100%, `field` and `kind` improve,
   `honesty` does not regress (LLM must not invent missing values),
   and trap cases still route to `needs_review`.
4. Track cost/latency per intake alongside accuracy; extraction is
   assistive only — a human confirms every draft, and award still
   requires the binding acknowledgement, so the LLM can never create
   or accept a trade by itself.
5. Re-run both modes whenever the extractor, prompt, model, or case
   set changes; keep the JSON summaries with the change for review.
