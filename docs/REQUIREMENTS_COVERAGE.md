# Requirements coverage — evidence, not adjectives

Role source: the Member of Technical Staff posting on the company's
Y Combinator jobs page (published 2026-10-23), re-fetched and verified
2026-12-26. The role: build and operate the services, data
systems and tools behind pricing, trading and settlement; correctness and
auditability fundamental; ship to production in the first weeks.

Every row below points at a file, function, test, or demo step a reviewer
can open and run. Stubs are labelled stubs. Gaps are stated plainly.

## What you'll do

| # | Responsibility | Demonstrated where | Evidence | Honest gap / next step |
|---|---|---|---|---|
| 1 | Design, build and operate backend services in Python | `src/rfq_desk.py` (domain core), `src/app.py` (HTTP API) | `python3 src/app.py --demo` end to end; 21 tests pass | Stdlib HTTP server, single process. Next: framework + Postgres behind the same domain seam |
| 2 | Own data pipelines and validation keeping records consistent | `src/pipeline.py`, `src/market_seed.json`, `market_observations` table | Ingest → validate (schema/range/unit/staleness/duplicate) → idempotent load → cross-source reconciliation report flagging >10% disagreement; tests `PipelineTest` | Seed file is a curated snapshot of cited sources, not a live scraper/API feed. Next: scheduled fetchers per source with the same validation gate |
| 3 | Deliver through schema design, implementation, testing, deployment, monitoring | `src/schema.sql`, `tests/` (21 tests), deploy configs + `docs/DEPLOYMENT.md`, `/health` + `/metrics` + `docs/RUNBOOK.md` | Schema is the single source the code loads; tests cover invariants, concurrency, ledger, pipeline, CLI; health endpoint runs reconciliation | Live deployment pending a one-time free-host account step (documented). Monitoring is endpoint + structured logs, not a hosted alerting stack |
| 4 | Internal tools, including language-model API applications | `src/rfq_cli.py` | Messy text → validated structured draft; never invents fields (asks questions); dry-run default; idempotency key; human `--binding-ack` required to submit; no award command exists; `LLMAdapter` interface with a clearly labelled no-key stub adapter | LLM enrichment itself is a stub — no live model call is claimed. Next: wire a real adapter behind the same validation + human-bind gate |
| 5 | Code review and on-call for systems you own | `docs/RUNBOOK.md`, structured JSON request logs, `/metrics` (stuck trades, audit gaps, reconciliation) | Runbook: alerts, first checks, rollback, on-call checklist | No real rotation exists for a demo system; this is the operating surface, not proof of production on-call |

## What they're looking for

| Quality | Evidence in this repo |
|---|---|
| Reason about data, concurrency, failure modes before implementation | `BEGIN IMMEDIATE` award transaction + unique constraints; threaded double-award test (`test_concurrent_double_award_exactly_one_trade`); failure-mode table in `docs/ARCHITECTURE.md`; ADRs in `docs/adr/` |
| Exacting correctness for money and records | Integer cents everywhere; totals derived server-side; double-entry ledger (`ledger_entries`) with balanced journals; escrow reconciliation (`reconcile()`); append-only audit in the same transaction |
| Simplest sound design, know when to revisit | Stdlib + SQLite + static web app, zero installs, zero cost; each ADR names alternatives and revisit triggers; production gaps listed in priority order |
| Clear technical writing | README (STAR), ARCHITECTURE, WORKFLOW, DATA_SOURCES, DEPLOYMENT, RUNBOOK, 3 ADRs — claims checked against code |
| Ownership idea-to-production | RFQ → blind quotes → award → settlement → ledger → price mark → pipeline → web demo → deploy configs, one system, runnable end to end |

## Requirements

| Requirement | Coverage |
|---|---|
| 1+ years professional SWE | Not provable from a repo; the repo is evidence of the engineering, the CV carries the years |
| Production Python and SQL, systems delivered to real users | Python: core/API/pipeline/CLI. SQL: explicit `src/schema.sql`; analytical SQL executed in code — SQL median price mark, ledger balances, reconciliation checks, metrics counts, pipeline reconciliation. "Real users" is the honest gap: this is a complete system awaiting its first production deployment |
| Git and code review | Private repo, reviewed commits, docs explain reasoning per change |

## Nice to have

| Item | Coverage |
|---|---|
| Payments / marketplaces / trading / financial data | This is a trading system: blind RFQ marketplace, binding award, settlement state machine, double-entry escrow ledger, settled-trade price mark, cited market-data pipeline |
| TypeScript + modern web framework | Partial: vanilla JS single-file web app (deliberate zero-build choice for free static hosting). No TypeScript — stated, not dressed up |
| LLM APIs / agent frameworks | Agent-safe design implemented (draft/validate vs human bind, idempotency, binding_ack); adapter interface present, live model call is a labelled stub |
| Semiconductors / GPUs / networking / data-center hardware | Cited hardware catalog in code + Market view: HBM generations, NVLink generations/bandwidth, SXM form factors, HGX 4/8-GPU nodes vs 72-GPU NVL72 rack, TDP/rack power and liquid cooling; validator rejects form-factor/memory claims that contradict the catalog (sources in `docs/DATA_SOURCES.md`) |

## Coverage summary

- What you'll do: 5/5 addressed with runnable evidence; deployment and
  live-LLM are the two items with an explicit external/stub boundary.
- Looking for: 5/5 evidenced in code, tests, and writing.
- Requirements: Python + SQL + Git evidenced; production users and years
  of experience cannot be manufactured by a project and are not claimed.
- Nice to have: trading/financial-data and hardware strong; agent design
  strong with stubbed model call; TypeScript honestly absent by design.
