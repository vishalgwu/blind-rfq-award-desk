# Engineering coverage — evidence map

Every capability below points at a file, function, test or product
surface a reviewer can open and run. Product spec: `docs/PRODUCT.md`.
Design boundaries and the production roadmap: README and
`docs/SECURITY.md`. No real liquidity, users, contracts, or banking
are claimed; Sample data is labelled, and cited prices carry source
and date.

## System capabilities

| # | Capability | Demonstrated where | Evidence | Design boundary / roadmap |
|---|---|---|---|---|
| 1 | Backend services in Python and JavaScript | `src/rfq_desk.py` (domain core), `src/app.py` (reference HTTP API); deployed API in `src/worker.js` (Worker + D1) | `python3 src/app.py --demo` end to end; `npm test` (332 Node tests against the real `db/schema.sql`), `npm run test:python` (26 tests), `npm run test:evals` (54/54); 56 cited observations | The Python core is a stdlib reference model of the core invariants; the deployed surface is the Worker. Framework + Postgres behind the same domain seam is the scaling path if volume demands |
| 2 | Data pipelines and validation | `src/pipeline.py`, `src/market_seed.json`, `market_observations`; intake/guardrails (`docs/INTAKE_GUARDRAILS.md`) | Ingest → validate (schema/range/unit/staleness/duplicate) → idempotent load → cross-source reconciliation flagging >10% disagreement; `PipelineTest` | Cited seed is a curated, dated snapshot with source on every figure. Messy multi-format intake (text/CSV/JSON/TOML/PDF, dealer screenshot/photo via gpt-4o vision, PII redaction, injection screening, 0.95/0.90 HITL) shipped; intake evals pass 54/54 |
| 3 | Schema design, testing, deployment, monitoring | `src/schema.sql` + `db/schema.sql`, `tests/`, `wrangler.jsonc` + `docs/FULLSTACK.md` + `docs/DEPLOYMENT.md`, `/api/health` reconciliation, owner dashboard (16 sections), `docs/RUNBOOK.md` | Schemas are the single source the code loads; tests cover invariants, concurrency, ledger, pipeline, CLI, buy/sell award, blindness, expiry; health fails closed if books diverge | Deployed live: two Workers + one D1 (`docs/DEPLOYMENT.md`). Monitoring is health/reconciliation + owner dashboard + Worker logs; hosted alerting is the roadmap step |
| 4 | Internal tools and language-model applications | `src/rfq_cli.py`; intake/guardrails; agent identity/feedback/policy (`docs/AGENT_IDENTITY.md`, `docs/FEEDBACK_POLICY.md`) | Messy text → validated structured draft; never invents fields (asks questions); dry-run default; idempotency key; human `--binding-ack` required to submit; no award command exists | gpt-4o extraction (text + dealer screenshot/photo vision) runs in production behind the same validation gate, with deterministic fallback. Extraction may draft, validation gates, only a human binds. Owner Agents & feedback: registry, calibration, HITL queue to the owner, chain verification, policy publishing |
| 5 | Operations and incident readiness | `docs/RUNBOOK.md`; health/reconciliation, owner Audit/System sections, structured Worker error logs; Python reference `/metrics` (stuck trades, audit gaps, reconciliation) | Runbook: signals, first checks, incidents, rollback, checklist; failure-mode table in `docs/ARCHITECTURE.md` | Operating surface is live (halt switch, dispute freeze, four-eyes queue, chain verification); hosted alerting and a formal rotation are production-roadmap items |

## Design decisions

| Decision | Evidence in this repo |
|---|---|
| Reason about data, concurrency, failure modes before implementation | Conditional-insert award in one D1 transaction + `UNIQUE(trades.rfq_id)`; core `BEGIN IMMEDIATE` + threaded double-award test; settlement conditional updates; failure-mode table in `docs/ARCHITECTURE.md` |
| Exacting correctness for money and records | Integer cents everywhere; totals derived server-side; double-entry ledger with balanced journals; escrow reconciliation in SQL; append-only audit in the same transaction; role-redacted reads; immutable settlement receipts |
| Simplest sound design, know when to revisit | Stdlib + SQLite reference core, single-file frontends with no build step, Worker + D1 deployment; production roadmap in priority order (`docs/SECURITY.md`) |
| Clear technical writing | README plus `docs/` (product, architecture, workflow, full-stack API, security, deployment, runbook, data sources) — claims checked against code, roadmap labelled as roadmap |
| Ownership idea-to-production | Problem research → product spec → buy/sell marketplace → settlement evidence model → ledger → price intelligence → pipeline → owner control room → cloud deployment, one system, runnable end to end |

## Coverage summary

- **Trading core:** blind buy/sell RFQ marketplace (26 Sample
  requests, 88 blind quotes, 3 buyers, 5 dealers), binding atomic
  award, rank-only loser feedback, settlement state machine,
  double-entry ledger, settled-trade price mark + history, cited
  market-data pipeline (56 observations).
- **Trust and risk:** settlement evidence model ready for
  escrow-provider integration, dispute freeze, serial registry,
  price collar, exposure limits, kill switch, four-eyes approvals,
  KYB queue with one-time temporary passwords.
- **AI and agents:** gpt-4o intake extraction and dealer
  screenshot/photo vision with deterministic fallback, PII/injection
  guardrails, 54/54 evals, agent UID + scoped tokens, hash-chained
  log, feedback/calibration, HITL queue to the owner, six seeded v1
  policies with versioned publishing; 5 Sample agents, 8 Sample
  feedback entries and 5 hash-chain entries seed the owner view.
- **Verification:** 332 Node tests, 26 Python tests, 54/54 intake
  evals, schema check, CI on push; both sites live with one-click
  Sample evaluation access (Buyer 1–3, Dealer A–E, Company Owner).
