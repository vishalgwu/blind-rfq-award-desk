# Deployment — live full-stack product on Cloudflare Workers + D1 (free)

The product is **two Cloudflare Workers from one codebase**
(`src/worker.js`, `SITE=main|owner`): the buyer/dealer site (`web/`)
and the owner dashboard (`owner/`), each serving its front end via
the `ASSETS` binding plus the JSON API (`/api/*`), backed by one
**Cloudflare D1** database (SQLite, `DB` binding). It is not a static
site: RFQs, blind quotes, awards, settlement, intake, agents, feedback
and the audit chain all persist in D1 and survive refresh/redeploy.

Live URLs: buyer/dealer
`https://blind-rfq-award-desk.vishalfulsundar2024.workers.dev/` and
owner `https://blind-rfq-owner.vishalfulsundar2024.workers.dev/`
(`docs/OWNER.md`), deployed from GitHub `main`, sharing one D1
database that bootstraps and migrates itself — no manual SQL.
**Free plan only — if any step asks for a card, stop; no step in
this document needs one.** The one-time setup below is for a fresh
fork/account; the live deployment already has it done.

## Configuration contract (audited against `src/worker.js`)

`wrangler.jsonc` (repo root) is the single source of deploy config:

| Setting | Value | Why |
|---|---|---|
| `name` | `blind-rfq-award-desk` | matches the connected Worker + workers.dev subdomain |
| `main` | `src/worker.js` | Worker entry; routes `/api/*`, else `env.ASSETS` |
| `compatibility_date` | `2026-12-01` | pinned; bump deliberately, not casually |
| `assets` | `./web`, binding `ASSETS` | front end; `web/_headers` honoured |
| `d1_databases` | binding `DB`, name `blind-rfq-award-desk`, real `database_id` | identifier, not a secret; a fresh fork replaces it (step 2) |
| `vars` | `SITE`, `OPENAI_MODEL`, intake/confidence/session limits, risk-control limits, `AUTH_ALLOW_HEADER_ACTORS="0"` | non-secret config; values equal code defaults; header impersonation pinned off |

Secrets — **never in git, never in `wrangler.jsonc`, never pasted in chat**:

| Secret | Required? | Effect |
|---|---|---|
| `ADMIN_TOKEN` | Recommended | Enables operator-only `POST /api/reset` (header `x-admin-token`). Unset = reset disabled (403), which is the safe default. Set a long random value only if reseeding the Sample scenario is wanted. |
| `OPENAI_API_KEY` | Optional | Enables LLM-assisted intake extraction (strict JSON schema, redacted text only, deterministic fallback on any error). Unset = fully deterministic extraction; product works without it. |

Set either secret in the dashboard (**Workers & Pages → blind-rfq-award-desk
→ Settings → Variables and Secrets → Add → Secret**) or by CLI:
`npx wrangler secret put ADMIN_TOKEN`.

## One-time setup (owner steps)

Prerequisite: code on GitHub `main` and the Cloudflare Worker
connected to that repo (pushes to `main` redeploy), or Wrangler CLI.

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

### 3. (Optional) Set secrets

`ADMIN_TOKEN` and/or `OPENAI_API_KEY` as above. Neither blocks launch.

### 4. Deploy and verify

`npx wrangler deploy` (and `npx wrangler deploy --config
wrangler.owner.jsonc` for the owner site). Tables and seed create
themselves on first API request; do not paste schema SQL manually.
Then verify (next section) before sharing the link.

## Cloudflare Git build settings

The connected Worker builds from the repo root with Wrangler; there is
no framework and no compile step:

| Setting | Value |
|---|---|
| Repository / branch | `blind-rfq-award-desk` / `main` |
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

# 1. Health: expect {"ok":true,"db":true,...}
curl -s $BASE/api/health

# 2. Log in as a Sample buyer (credentials in README), keep the cookie
curl -s -c /tmp/buyer.cookies -H 'content-type: application/json' \
  -X POST $BASE/api/auth/login \
  -d '{"email":"buyer1@northwind.example","password":"Buyer1-Sample-2026!"}'

# 3. Bootstrap as that buyer: own requests, anonymised quotes
curl -s -b /tmp/buyer.cookies $BASE/api/bootstrap

# 4. Market (public): cited observations, settled mark suppressed below n=3
curl -s $BASE/api/market
```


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

## What is NOT deployed

Only `src/worker.js` + `web/` (trading site) and `owner/`
(owner site, same Worker code) ship. `tests/`, `docs/`, `evals/`,
`sim/`, `bench/` and the Python reference core (`src/*.py`) are not
reachable from the public URL; `docs/private/` is gitignored and
never leaves the local machine. The Python core is
a subset reference model (RFQ/quote/award/settlement/ledger/mark,
catalog, pipeline, draft CLI; no auth/owner/trust/risk/workspace/
intake/agents) and is not deployed; the Worker implements the full
product against D1 and is tested against the real schema.
