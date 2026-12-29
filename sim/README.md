# Scale simulation (Sample data)

A deterministic 50-buyer × 50-seller market simulation against the
real Worker API (`src/worker.js`) on an in-memory fake D1
(`node:sqlite`), the same harness pattern as `tests/test_worker.mjs`.

Everything simulated is invented **Sample** data: participants,
documents, quotes and trades. Reference prices only anchor quote
dispersion around the cited public values seeded in `db/schema.sql`
(see `docs/DATA_SOURCES.md`); simulated quotes are never market data.

## Run

```bash
node sim/run_simulation.mjs              # seed 20261226, writes report
node sim/run_simulation.mjs --seed 42    # different market
node sim/run_simulation.mjs --no-report  # stdout summary only
```

Report: `docs/private/SIMULATION_REPORT.md` (headline numbers,
extraction accuracy by channel, edge cases, harness latency,
failures with repro, ranked product fixes).

## What it does

- **Participants** (`generate_market.mjs`): 50 buyers + 50
  sellers/dealers across Hong Kong, Singapore, Tokyo, Frankfurt,
  London, Virginia, Texas and Mumbai; neocloud / enterprise / fund /
  university / miner-exit / lender; KYB verified/unverified mix.
  Unverified participants must be blocked (403) on intake and RFQ
  creation. An onboarding API does exist (`POST
  /api/participants/apply` + operator approve/reject), but the
  harness still inserts its 100 participants directly into the fake
  D1, like the schema seed does — bulk fixture setup with a
  verified/unverified mix, not 100 application round-trips.
- **Messy intake**: each verified participant submits one primary
  document through an assigned channel — Excel-CSV inventory,
  PDF-extracted text, JSON payload, email, phone note, simulated
  screenshot OCR text (`image_text`, with character damage — the
  product's real screenshot path is dealer-only AI vision via
  `POST /api/intake/image`, which the simulation does not exercise),
  TOML, WhatsApp shorthand,
  Hinglish and Cantonese-English mix notes — via `POST /api/intake`.
  Extraction is scored field-by-field against generator ground
  truth; a human confirmer then confirms with ground-truth
  corrections (the human-in-the-loop path).
- **Blind quoting**: 3–6 bidders per RFQ, prices dispersed around
  cited references, a realistic minority non-compliant (lead time,
  warranty, grade, expiry). Some quotes arrive via intake+confirm.
- **Blindness probes**: dealer/bidder detail, activity and list
  views are string-searched for rival unit/landed prices and the
  creator's street address. Violations must be zero.
- **Award + settlement**: ~55% of RFQs awarded (buy: lowest landed;
  sell: highest bid), second-award and non-compliant-award attempts
  must be blocked, idempotent award replay checked, settlement
  driven through settled / disputed / cancelled / in-progress paths,
  illegal jumps must 409.
- **Edge cases**: Hong Kong delivery, sanctioned-destination cues
  (must flag, never auto-approve), HKD/EUR/SGD/CNY currency mentions
  (must flag, never silently convert), per-GPU vs per-node price
  traps, duplicates, prompt injection + PII/secrets, out-of-catalog
  AMD/Intel, huge/tiny quantity and price, binary garbage,
  oversized payload, CSV delimiter variants, multi-row inventory,
  ghost RFQ quote, market-role and cross-actor access.
- **Final checks**: ledger reconciliation via `/api/health`,
  settled-trade mark `n` vs settled trades, per-endpoint harness
  latency (in-process only — not production latency).

## Determinism

Seeded RNG (mulberry32) and fixed participant ids: same seed =>
same market, same documents, same outcomes. Only wall-clock
latency and generated entity ids vary. Note the Worker itself is
under active development; re-running after product changes is the
point — failures in the report are findings with repro steps, not
simulation errors, unless the harness itself is at fault.

## Honest limits

- Fake D1 in-process proves API/domain correctness, not Cloudflare
  D1 contention or deployed behaviour.
- Human confirm uses ground truth; real confirmers err.
- Quote dispersion is invented; it says nothing about real
  liquidity or prices.
- The simulation feeds extracted text (including simulated OCR
  damage) and never exercises the binary paths: in the product,
  PDF parsing is a server-side reader, Excel extraction is
  client-side, and dealer screenshots/photos are read by
  server-side AI vision (image never stored).
