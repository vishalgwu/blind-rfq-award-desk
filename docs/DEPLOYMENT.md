# Deployment — live full-stack product on Cloudflare Workers + D1 (free)

The product is **one Cloudflare Worker** (`src/worker.js`) that serves the
front end (`web/`, via the `ASSETS` binding) and the JSON API (`/api/*`)
backed by **Cloudflare D1** (SQLite, `DB` binding). It is not a static
site: RFQs, blind quotes, awards, settlement, intake, agents, feedback
and the audit chain all persist in D1 and survive refresh/redeploy.

Live URL (already connected to the private GitHub repo, branch `main`):
`https://blind-rfq-award-desk.vishalfulsundar2024.workers.dev/`

Until the one-time D1 setup below is finished, that URL serves the front
end but `/api/*` returns `503 db_not_configured`. After setup it is the
full live product. **Free plan only — if any step asks for a card, stop;
no step in this document needs one.**

## Configuration contract (audited against `src/worker.js`)

`wrangler.jsonc` (repo root) is the single source of deploy config:

| Setting | Value | Why |
|---|---|---|
| `name` | `blind-rfq-award-desk` | matches the connected Worker + workers.dev subdomain |
| `main` | `src/worker.js` | Worker entry; routes `/api/*`, else `env.ASSETS` |
| `compatibility_date` | `2026-12-01` | pinned; bump deliberately, not casually |
| `assets` | `./web`, binding `ASSETS` | front end; `web/_headers` honoured |
| `d1_databases` | binding `DB`, name `blind-rfq-award-desk`, `database_id` placeholder | **the one value still to fill in (step 2)** |
| `vars` | `OPENAI_MODEL`, `INTAKE_MAX_CHARS`, `INTAKE_LLM_TIMEOUT_MS`, `CONFIDENCE_AUTO_THRESHOLD` (0.95), `CONFIDENCE_REVIEW_FLOOR` (0.90) | every non-secret `env.*` read in the Worker; values equal code defaults |

Secrets — **never in git, never in `wrangler.jsonc`, never pasted in chat**:

| Secret | Required? | Effect |
|---|---|---|
| `ADMIN_TOKEN` | Recommended | Enables operator-only `POST /api/reset` (header `x-admin-token`). Unset = reset disabled (403), which is the safe default. Set a long random value only if reseeding the Sample scenario is wanted. |
| `OPENAI_API_KEY` | Optional | Enables LLM-assisted intake extraction (strict JSON schema, redacted text only, deterministic fallback on any error). Unset = fully deterministic extraction; product works without it. |

Set either secret in the dashboard (**Workers & Pages → blind-rfq-award-desk
→ Settings → Variables and Secrets → Add → Secret**) or by CLI:
`npx wrangler secret put ADMIN_TOKEN`.

## One-time setup (owner steps)

Prerequisite: current code pushed to the private GitHub repo
`blind-rfq-award-desk`, branch `main`, and the existing Cloudflare Worker
connected to that repo (already done; pushes to `main` redeploy).

### 1. Create the D1 database (free)

Dashboard route:

1. Cloudflare dashboard → **Storage & databases → D1 SQL Database →
   Create database**.
2. Name exactly `blind-rfq-award-desk`. Choose the Free plan; stop if a
   card is requested.
3. Open the database and copy its **Database ID** (a UUID; an identifier,
   not a secret — safe to paste into `wrangler.jsonc` and chat).

CLI alternative (after `npx wrangler login`):
`npx wrangler d1 create blind-rfq-award-desk` — it prints the
`database_id`.

### 2. Put the Database ID in `wrangler.jsonc`

Replace `"REPLACE_WITH_D1_DATABASE_ID"` with the real ID and push to
`main`. That push triggers the Cloudflare build/deploy (settings below).

### 3. Create tables + seed (run `db/schema.sql` once)

Dashboard route: D1 → `blind-rfq-award-desk` → **Console** → paste the
full contents of `db/schema.sql` → **Execute**.

CLI route (preferred, no paste size issues):

```bash
npx wrangler login
npx wrangler d1 execute blind-rfq-award-desk --remote --file=db/schema.sql
```

The schema is rerunnable: `CREATE … IF NOT EXISTS` + `INSERT OR IGNORE`
throughout, verified by applying it twice to a fresh SQLite database
(also enforced in CI). One caveat: the two seeded `audit_events` rows
have no unique key, so each extra schema run adds two duplicate
`scenario_seeded` audit rows. Harmless, but run it once; if re-run,
expect `audit_events` to grow by 2 per run and nothing else to change.

Seed state after one run: **8 participants** (3 buyers + 5 dealers,
KYB verified, plus the separate owner account), **26 Sample RFQs**,
**88 Sample quotes**, **56 cited market observations**,
**6 active policies**, 28 audit events, 0 trades/intake/agents/feedback.

### 4. (Optional) Set secrets

`ADMIN_TOKEN` and/or `OPENAI_API_KEY` as above. Neither blocks launch.

### 5. Verify live (next section), then share the link.

## Cloudflare Git build settings

The connected Worker builds from the repo root with Wrangler; there is
no framework and no compile step:

| Setting | Value |
|---|---|
| Repository / branch | private `blind-rfq-award-desk` / `main` |
| Root directory | `/` (repo root — `wrangler.jsonc` lives there) |
| Build command | *(empty — nothing to build)* |
| Deploy command | `npx wrangler deploy` (Cloudflare's default for Workers Git builds) |
| Production domain | `blind-rfq-award-desk.vishalfulsundar2024.workers.dev` (enabled) |

Every push to `main` redeploys Worker + assets. D1 data is untouched by
deploys. GitHub Actions (`.github/workflows/ci.yml`) runs tests/evals on
push but does not deploy; it is a quality gate, not the deploy path.

Local equivalent: `npx wrangler dev` (local D1) or
`npx wrangler deploy` after `npx wrangler login`.

## Post-deploy verification (copy-paste)

```bash
BASE=https://blind-rfq-award-desk.vishalfulsundar2024.workers.dev
BUYER=(-H 'x-role: buyer' -H 'x-actor: buyer-1')
DEALER=(-H 'x-role: dealer' -H 'x-actor: dealer-a')

# 1. Health: expect {"ok":true,"db":true,...} (503 db_not_configured = D1 step missing)
curl -s $BASE/api/health

# 2. Bootstrap as buyer: expect seeded RFQs incl. rfq-sample-1
curl -s "${BUYER[@]}" $BASE/api/bootstrap

# 3. Blindness: dealer view of the buy RFQ must show state (TX) only,
#    no street, no rival prices
curl -s "${DEALER[@]}" $BASE/api/rfqs/rfq-sample-1

# 4. Messy intake: expect extraction + guardrails, PII redacted,
#    threshold decision present; nothing auto-created
curl -s "${BUYER[@]}" -H 'content-type: application/json' \
  -X POST $BASE/api/intake -d '{
    "source_type":"phone_note","intent":"auto",
    "content_text":"need 4 nodes H100 used, 12mo warranty, deliver Austin TX within 45 days, call me 512-555-0142"}'

# 5. Award flow (mutates the Sample RFQ — do this once, or reset after
#    with ADMIN_TOKEN): Dealer B is the best compliant quote ($213k).
#    Expect 201 + trade total 85200000 cents; repeating it must 409.
curl -s "${BUYER[@]}" -H 'content-type: application/json' \
  -H 'idempotency-key: verify-award-1' \
  -X POST $BASE/api/rfqs/rfq-sample-1/award \
  -d '{"quote_id":"quote-sample-b","binding_ack":true}'
curl -s "${BUYER[@]}" -H 'content-type: application/json' \
  -X POST $BASE/api/rfqs/rfq-sample-1/award \
  -d '{"quote_id":"quote-sample-c","binding_ack":true}'

# 6. Audit chain + market: expect {"ok":true,...} and cited observations
#    with the settled mark suppressed below n=3
curl -s "${BUYER[@]}" $BASE/api/audit/verify
curl -s $BASE/api/market

# 7. Persistence: reload the site in a browser; the awarded trade is
#    still there (it lives in D1, not in the page).
```

If step 5 was run against production seed data and a pristine Sample is
wanted again: set `ADMIN_TOKEN`, then
`curl -X POST -H "x-admin-token: $ADMIN_TOKEN" $BASE/api/reset`
(reseeds Sample RFQs/quotes; cited observations, agents and the
immutable agent-action log are kept).

## Rollback

- **Code/assets:** dashboard → Worker → **Deployments** → previous
  version → **Rollback**; or revert the commit on `main` and let the
  Git build redeploy. Worker versions are retained by Cloudflare.
- **Data:** deploys never migrate or wipe D1. Schema changes are
  additive (`IF NOT EXISTS`); a bad seed is fixed by operator reset
  (above) or targeted SQL in the D1 Console. Before any future
  destructive migration, export first:
  `npx wrangler d1 export blind-rfq-award-desk --remote --output=backup.sql`.
- **Secrets:** rotate by setting a new value (dashboard or
  `wrangler secret put`); old `ADMIN_TOKEN` stops working immediately.
  Deleting `OPENAI_API_KEY` cleanly reverts intake to deterministic.

## Free-tier fit (checked 2026-12-26)

Cloudflare Workers Free + D1 Free, against this product's usage
(sources: Cloudflare Workers/D1 limits & pricing pages, via
<https://socketjournal.com/cloudflare-workers-free-tier/> and
<https://devops-daily.com/posts/cloudflare-workers-free-plan-limits-measured>,
both checked against Cloudflare docs in Dec 2026):

| Limit (Free) | Allowance | This product |
|---|---|---|
| Worker requests | 100,000/day (account) | API calls only; static assets free + unlimited. Demo traffic is orders of magnitude below. |
| CPU per request | 10 ms (I/O wait excluded) | **The tightest limit.** Handlers are small SQL + JSON; intake parsing/PDF extraction is the heaviest path. Watch for Error 1102 in logs after launch; if hit, the fix is trimming intake CPU or Workers Paid ($5/mo) — not needed pre-launch, and no card is on file. |
| Memory | 128 MB/isolate | Worker bundle ~140 KB; PDF intake caps input at 5 MB, inflated streams at 10 MB total. |
| D1 rows read | 5M/day | Indexed, paginated queries; bootstrap/market are the widest reads. |
| D1 rows written | 100k/day | Each award/intake writes a handful of rows (trade, ledger, audit). |
| D1 storage | 500 MB/database, 5 GB/account, 10 databases | Seed is kilobytes; years of Sample-scale data fit. |
| Worker size / assets | 64 MiB; 20,000 files, 25 MiB/file | One `index.html` (~127 KB) + `_headers`. |

No payment method is required for any of the above. Exceeding a daily
allowance returns errors until 00:00 UTC; it does not bill.

## What is NOT deployed

Only `src/worker.js` + `web/` (trading site) and `owner/`
(owner site, same Worker code) ship. `tests/`, `docs/` (including
gitignored `docs/private/`), `evals/`, `sim/`, `bench/` and the Python
reference core (`src/*.py`) stay in the private repo as evidence and
tooling; they are not reachable from the public URL. The Python core is
a subset reference model (RFQ/quote/award/settlement/ledger/mark,
catalog, pipeline, draft CLI; no auth/owner/trust/risk/workspace/
intake/agents) and is not deployed; the Worker implements the full
product against D1 and is tested against the real schema.
