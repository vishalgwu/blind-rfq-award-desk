# Requirements coverage — evidence, not adjectives

Role source: the Member of Technical Staff posting on the company's
Y Combinator jobs page (published 2026-10-23), re-fetched and verified
2026-12-26. The role: build and operate the services, data systems
and tools behind pricing, trading and settlement; correctness and
auditability fundamental; ship to production in the first weeks.

Every row points at a file, function, test or product surface a
reviewer can open and run. Stubs and in-progress work are labelled.
Gaps are stated plainly. Product spec: `docs/PRODUCT.md`.

## What you'll do

| # | Responsibility | Demonstrated where | Evidence | Honest gap / next step |
|---|---|---|---|---|
| 1 | Design, build and operate backend services in Python | `src/rfq_desk.py` (domain core), `src/app.py` (HTTP API); deployed API in `src/worker.js` (Worker + D1) | `python3 src/app.py --demo` end to end; `npm test` (Node suites against the real `db/schema.sql`), `npm run test:python`, `npm run test:evals`; 56 cited observations | Python core is stdlib HTTP, single process — a subset reference model (no auth/owner/trust/risk/workspace/intake/agents), not deployed. Deployed surface is the Worker; next: framework + Postgres behind the same domain seam if volume demands |
| 2 | Own data pipelines and validation keeping records consistent | `src/pipeline.py`, `src/market_seed.json`, `market_observations`; intake/guardrails shipped (see INTAKE_GUARDRAILS.md) | Ingest → validate (schema/range/unit/staleness/duplicate) → idempotent load → cross-source reconciliation flagging >10% disagreement; `PipelineTest` | Cited seed is a curated snapshot, not a live feed. Messy multi-format intake (text/CSV/JSON/TOML/PDF, PII redaction, injection screening, 0.95/0.90 HITL) shipped; contract in `docs/INTAKE_GUARDRAILS.md`; intake evals pass |
| 3 | Deliver through schema design, implementation, testing, deployment, monitoring | `src/schema.sql` + `db/schema.sql`, `tests/`, `wrangler.jsonc` + `docs/FULLSTACK.md` + `docs/DEPLOYMENT.md`, `/api/health` reconciliation (Worker) + `/metrics` (Python reference core only — the deployed Worker has no `/metrics` route) + `docs/RUNBOOK.md` | Schemas are the single source the code loads; tests cover invariants, concurrency, ledger, pipeline, CLI, buy/sell award, blindness, expiry; health fails closed if books diverge | Deployed live: two Workers + D1 on free tiers (`docs/DEPLOYMENT.md`). Monitoring is health/reconciliation + owner dashboard + Worker error logs, not a hosted alerting stack; `/metrics` exists only on the undeployed Python core |
| 4 | Internal tools, including language-model API applications | `src/rfq_cli.py`; intake/guardrails track | Messy text → validated structured draft; never invents fields (asks questions); dry-run default; idempotency key; human `--binding-ack` required to submit; no award command exists; model adapter interface with a labelled no-key stub | Optional LLM extraction is wired behind the same gate and activates only with a platform secret; deterministic fallback otherwise. Extraction may draft, validation gates, only a human binds |
| 5 | Code review and on-call for systems you own | `docs/RUNBOOK.md`; structured JSON per-request logs + `/metrics` (stuck trades, audit gaps, reconciliation) on the Python reference core only — the deployed Worker emits structured JSON error logs (no per-request access log, no `/metrics`) and exposes health/reconciliation + the owner dashboard | Runbook: signals, first checks, incidents, rollback, on-call checklist; failure-mode table in `docs/ARCHITECTURE.md` | No real rotation exists for this system yet; this is the operating surface, not proof of production on-call |

## What they're looking for

| Quality | Evidence in this repo |
|---|---|
| Reason about data, concurrency, failure modes before implementation | Conditional-insert award in one D1 transaction + `UNIQUE(trades.rfq_id)`; core `BEGIN IMMEDIATE` + threaded double-award test; settlement conditional updates; failure-mode table in `docs/ARCHITECTURE.md` |
| Exacting correctness for money and records | Integer cents everywhere; totals derived server-side; double-entry ledger with balanced journals; escrow reconciliation in SQL; append-only audit in the same transaction; role-redacted reads |
| Simplest sound design, know when to revisit | Stdlib + SQLite reference core, single-file console, Worker + D1 free tier — zero installs, zero cost; production gaps in priority order |
| Clear technical writing | README plus `docs/` (product, architecture, workflow, full-stack API, security, deployment, runbook, data sources) — claims checked against code, designed vs shipped labelled |
| Ownership idea-to-production | Problem research → product spec → buy/sell marketplace → settlement → ledger → price intelligence → pipeline → console → cloud deployment path, one system, runnable end to end |

## Requirements

| Requirement | Coverage |
|---|---|
| 1+ years professional SWE | Not provable from a repo; the repo is evidence of the engineering, the CV carries the years |
| Production Python and SQL, systems delivered to real users | Python: core/API/pipeline/CLI. SQL: explicit schemas; analytical SQL in code — median price mark, ledger balances, reconciliation, metrics, pipeline reconciliation, market history. "Real users" is the honest gap: complete full-stack system deployed live, no claimed users or volume |
| Git and code review | GitHub repo, reviewed commits, docs explain reasoning per change |

## Nice to have

| Item | Coverage |
|---|---|
| Payments / marketplaces / trading / financial data | This is a trading system: blind buy/sell RFQ marketplace, binding award, settlement state machine, double-entry escrow ledger, settled-trade price mark + history, cited market-data pipeline |
| TypeScript + modern web framework | Partial, stated plainly: vanilla JS console + Worker API (deliberate zero-build choice for free hosting and auditability). No TypeScript |
| LLM APIs / agent frameworks | Agent-safe design implemented (draft/validate vs human bind, idempotency, binding acknowledgement, no award command); intake/guardrails with PII redaction and injection screening shipped; optional live model call wired behind the gate, activates only with a platform secret, deterministic fallback otherwise |
| Semiconductors / GPUs / networking / data-center hardware | Cited hardware catalog in core + Market view: HBM generations, NVLink generations/bandwidth, SXM form factors, HGX nodes vs 72-GPU rack, TDP/liquid cooling; validator rejects form-factor/memory claims contradicting the catalog (sources in `docs/DATA_SOURCES.md`). Bare/node/rack + AMD/Intel catalog in `src/catalog.json` (`docs/CATALOG.md`) |

## Coverage summary

- What you'll do: 5/5 addressed with runnable evidence; the explicit
  boundaries are Sample accounts, modelled escrow/KYB, and the
  key-gated optional LLM call.
- Looking for: 5/5 evidenced in code, tests and writing.
- Requirements: Python + SQL + Git evidenced; production users and
  years of experience cannot be manufactured by a project and are not
  claimed.
- Nice to have: trading/financial-data and hardware strong; agent
  intake shipped and evals pass; live model path key-gated with deterministic fallback;
  TypeScript honestly absent by design.
