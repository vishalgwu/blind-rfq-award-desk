# Workflow — step-by-step work division

Goal: a completed, shareable MVP of the Blind RFQ Award Desk with a public
link anyone can open with **no login**, real public market data where it can
be cited, clearly labelled demo data everywhere else, deployed on a free
service at zero cost.

## Ground rules (apply to every step)

1. **No hallucinated facts.** Every real-world number in the product or docs
   must come from a source actually fetched, recorded in
   `docs/DATA_SOURCES.md` with URL and access date. Anything unverifiable is
   excluded or labelled demo.
2. **Real vs demo is always labelled** in the UI: "Real public data" vs
   "Demo". Demo quotes/trades are seeded scenario data, never presented as
   real market activity.
3. **Money is integer cents** in all logic (Python core and web app);
   dollars are display-only.
4. **No login, no credentials, no payment.** The deployed link must open
   directly. Roles are chosen on the home page, not authenticated.
5. **Free only.** No paid tier, no credit card, no trial that converts.
6. **Docs must match code.** If a doc and the code disagree, fix one of them
   in the same change.

## Phase 0 — Baseline (done before this workflow)

| # | Step | Owner | Output | Done-check |
|---|------|-------|--------|------------|
| 0.1 | Python core: RFQ, blind quotes, atomic award, settlement, audit, settled-only mark | Agent | `src/rfq_desk.py` | 10 invariant tests pass |
| 0.2 | Thin HTTP API + seeded demo | Agent | `src/app.py` | `python3 src/app.py --demo` runs end to end |
| 0.3 | Private GitHub repo + PC copy | Vishal + Agent | repo `blind-rfq-award-desk` @ main | README verified on GitHub; private notes not in repo |

## Phase 1 — Verify reality before building on it

| # | Step | Owner | Input | Output | Done-check | Status |
|---|------|-------|-------|--------|------------|--------|
| 1.1 | Re-read all project files; note doc/code drift | Agent | repo files | drift list in Phase 4 fixes | every file read | ✅ Done 2026-12-26 |
| 1.2 | Verify public GPU hardware price data from fetched sources | Agent | public index/appraisal/listing pages | verified table + exclusions | each price seen on a fetched page, URL + date recorded | ✅ Done 2026-12-26 |
| 1.3 | Verify free deployment options from official docs/pricing | Agent | GitHub Pages, Cloudflare Pages, Netlify, Vercel, Render, HF Spaces | comparison with limits | each limit seen on an official page | ✅ Done 2026-12-26 |
| 1.4 | Decide data set to ship | Agent | 1.2 output | `docs/DATA_SOURCES.md` | only citable data ships; exclusions listed | ✅ Done 2026-12-26 |

## Phase 2 — No-login web app

| # | Step | Owner | Input | Output | Done-check | Status |
|---|------|-------|-------|--------|------------|--------|
| 2.1 | Static single-file web app, role-choice home (Buyer / Dealer / Market) | Agent | core invariants | `web/index.html` | opens with no login, mobile-safe | ✅ Done 2026-12-26 |
| 2.2 | Buyer view: landed-cost ranking, non-compliant flagged, binding ack, single-winner award, second award blocked | Agent | demo scenario | buyer flow | cheapest non-compliant quote cannot win; second award errors | ✅ Verified in Node logic checks |
| 2.3 | Dealer view: own quote only, delivery state only, submit-quote form | Agent | demo scenario | dealer flow | no rival price/rank visible anywhere in dealer view | ✅ Done 2026-12-26 |
| 2.4 | Settlement stepper with legal transitions only | Agent | state machine | trade card | skipping a step is rejected | ✅ Verified in Node logic checks |
| 2.5 | Market view: real public data with sources + settled-only demo mark (n, confidence) | Agent | Phase 1 data | market flow | quotes never enter the mark; n=0 shows "no data" | ✅ Done 2026-12-26 |
| 2.6 | Audit timeline + reset demo | Agent | — | timeline card | every action appends an event; reset restores seed | ✅ Done 2026-12-26 |
| 2.7 | Serve locally and fetch; JS syntax + logic checks | Agent | `web/index.html` | verification log | HTTP 200 locally; logic assertions pass | ✅ Done 2026-12-26 |

## Phase 3 — Deployment (free, no login for visitors)

| # | Step | Owner | Input | Output | Done-check | Status |
|---|------|-------|-------|--------|------------|--------|
| 3.1 | Choose host from verified comparison | Agent | 1.3 output | decision in `docs/DEPLOYMENT.md` | free, no card, private-repo-safe, no visitor login | ✅ Done 2026-12-26 — Cloudflare Pages chosen (see DEPLOYMENT.md) |
| 3.2 | Pre-build host config (publish dir = `web/`) | Agent | chosen host | `netlify.toml` / `vercel.json` / `render.yaml` as applicable | config committed in repo root | ✅ Done 2026-12-26 — netlify.toml, vercel.json, render.yaml, web/_headers |
| 3.3 | Deploy | Vishal (one sign-in/click if the host requires an account) or Agent (if an already-available route exists) | config + repo | public URL | URL fetched and returns the app | ⏳ Blocked on Vishal one-time free Cloudflare account + repo connect (private repo + zero signup + durable URL is not available free; see DEPLOYMENT.md) |
| 3.4 | Put live URL in README; re-verify from a fresh fetch | Agent | public URL | README live-demo section | link works logged-out | ⏳ |

## Phase 4 — Docs that match the code

| # | Step | Owner | Output | Done-check | Status |
|---|------|-------|--------|------------|--------|
| 4.1 | Full architecture: diagram, components, data model, state machines, API, invariants, privacy, deployment, production gaps | Agent | `docs/ARCHITECTURE.md` | every claim checked against code | ✅ Done 2026-12-26 |
| 4.2 | Data sources with URL, access date, what each number is/isn't, exclusions | Agent | `docs/DATA_SOURCES.md` | no uncited real number anywhere | ✅ Done 2026-12-26 |
| 4.3 | Deployment comparison, chosen route, exact steps, rollback | Agent | `docs/DEPLOYMENT.md` | steps executable as written | ✅ Done 2026-12-26 — Cloudflare Pages chosen (see DEPLOYMENT.md) |
| 4.4 | README: STAR, live-demo section, role choice, real-vs-demo honesty | Agent | `README.md` | a first-time reader can run demo + tests + open link | ✅ Done 2026-12-26 |
| 4.5 | Final verification: tests, demo, web logic, wording scan | Agent | verification log | all green, scan clean | ✅ Done 2026-12-26 — 10/10 tests, demo OK, web logic checks pass, local serve HTTP 200, wording scan clean |

## Phase 6 — Depth: ledger, pipeline, tooling, operability

| # | Step | Output | Done-check | Status |
|---|------|--------|------------|--------|
| 6.1 | Explicit SQL schema as single source; analytical SQL in code (median mark, balances, reconciliation, metrics) | `src/schema.sql` | core + pipeline load it; tests pass | ✅ Done 2026-12-26 |
| 6.2 | Double-entry settlement ledger + escrow reconciliation | `ledger_entries`, `reconcile()` | journals balance; cancel-refund reconciles; tests pass | ✅ Done 2026-12-26 |
| 6.3 | Market-data pipeline: validate → idempotent load → disagreement report | `src/pipeline.py`, `src/market_seed.json` | rerun inserts 0; bad batch refused atomically | ✅ Done 2026-12-26 |
| 6.4 | Concurrency proof: threaded double-award, exactly one trade | `tests/test_hardening.py` | 21 tests pass | ✅ Done 2026-12-26 |
| 6.5 | Internal tool: messy text → validated draft, human binds | `src/rfq_cli.py` | no invented fields; submit needs human ack | ✅ Done 2026-12-26 (LLM adapter is a labelled stub) |
| 6.6 | Monitoring: /health, /metrics, structured logs, runbook | `src/app.py`, `docs/RUNBOOK.md` | health runs reconciliation | ✅ Done 2026-12-26 |
| 6.7 | Cited hardware catalog + form-factor/memory validation; Market-view chart, hardware table, 60-second guided demo, key metrics | `ASSET_CATALOG`, `web/index.html` | JS check + Node assertions + local serve 200 | ✅ Done 2026-12-26 |
| 6.8 | Requirements coverage map + ADRs; docs re-checked against code | `docs/REQUIREMENTS_COVERAGE.md`, `docs/adr/` | every claim points at a file/test | ✅ Done 2026-12-26 |

## Phase 5 — Handoff

| # | Step | Owner | Output | Done-check |
|---|------|-------|--------|------------|
| 5.1 | Review report; approve push to GitHub + sync to PC folder | Vishal | approval | — |
| 5.2 | Push, sync PC copy, verify repo contents | Main agent | updated repo + PC folder | private notes still excluded |
| 5.3 | Send the live link with a 3-line explanation | Vishal | message sent | link opens with no login |

## Assumptions recorded (no mid-run questions)

- A static web app is the deployable surface; the Python core remains the
  correctness engine and test target in the repo. The web app mirrors the
  same invariants in-browser with seeded demo state; it is not multi-user.
- Demo scenario stays: 4 × H100 SXM5 nodes, Dealer A $205k non-compliant,
  Dealer B $213k best compliant, Dealer C $218k, award total $852,000
  (85,200,000 cents).
- If every free host requires a new account, the deliverable is everything
  pre-built plus the single shortest sign-up/import action for Vishal.
  No account will be created and no credential entered by an agent.
