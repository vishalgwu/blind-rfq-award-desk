<p align="center">
  <img src="web/logo.svg" alt="Award Desk logo" width="88" height="88">
</p>

<h1 align="center">Blind RFQ Award Desk</h1>

<p align="center">
  <strong>A simple marketplace for buying and selling AI hardware at a fair, provable price.</strong>
</p>

<p align="center">
  <a href="https://blind-rfq-award-desk.vishalfulsundar2024.workers.dev/"><strong>Buyer / Dealer site →</strong></a>
  &nbsp;&nbsp;·&nbsp;&nbsp;
  <a href="https://blind-rfq-owner.vishalfulsundar2024.workers.dev/"><strong>Owner dashboard →</strong></a>
</p>

<p align="center">
  Two live websites, one database: buyers and dealers trade on the first;
  the company owner controls everything from the second.
  <br>
  <strong>v1.2.20 · 3 buyers · 5 dealers · 26 Sample requests · 88 blind quotes · 56 cited real prices · 5 Sample agents · 8 Sample feedback entries · 325 Node tests</strong>
</p>

<p align="center">
  <img src="docs/screenshot-buyer-dealer.svg" alt="Illustration (not a screenshot) of the buyer and dealer site: dropdown login, cited price cards, identity-hidden blind quotes" width="100%">
  <br><em>Illustration, not a screenshot — buyer / dealer site: dropdown login (Buyer 1–3, Dealer A–E), cited prices, identity-hidden quotes.</em>
  <br><br>
  <img src="docs/screenshot-owner.svg" alt="Illustration (not a screenshot) of the owner dashboard: whole-company overview, trading, quotes, cited prices, trust and risk controls" width="100%">
  <br><em>Illustration, not a screenshot — owner dashboard: whole-company overview, trust, risk, receipts, ledger and audit.</em>
</p>

---

## The problem

AI servers — machines built around GPUs such as the NVIDIA H100 — cost
hundreds of thousands of dollars each. Yet they are still bought and sold
through phone calls, forwarded spreadsheets, and private broker messages.

That creates three problems:

1. **No one knows the right price.** The same server can be quoted at
   $200,000 by one seller and $240,000 by another, because condition,
   warranty, location, and delivery time are never written the same way.
2. **Quotes cannot be compared.** Each offer hides different terms, so the
   cheapest headline price is often not the cheapest real price.
3. **Payment is risky.** Money moves before the hardware is inspected, and
   there is no shared record of what was agreed.

## How it works

1. **Post a request.** A verified buyer states exactly what they need:
   which GPU, how many, condition, warranty, delivery place, and deadline.
   Sellers can post the reverse — a fleet they want to sell.
2. **Dealers quote in secret.** The buyer invites the dealers they want
   (for example Dealer A and Dealer B only). Only invited dealers see
   the request at all — uninvited dealers get no list entry, no inbox
   item, and no notification. Invited dealers send firm prices within
   48 hours, and no dealer can see another dealer's price. Even the
   buyer cannot see who sent which quote: quotes arrive anonymised
   as "Quote 1", "Quote 2", … and only the winner is named, after
   the award, to the two trade parties. This is the "blind" in the
   name, and it keeps every quote honest.
3. **Compare fair prices.** Every quote is converted to one clear number:
   the full landed cost, shipping included. Quotes that break the buyer's
   terms — too slow, no warranty — are marked and cannot win.
4. **Award one winner.** The buyer picks the best compliant quote and
   confirms it is binding. Only one winner is possible, even if two
   awards are clicked at the same moment. Losing dealers then learn
   only their own rank (second place is the "cover" bid) — never who
   won or at what price; indicative, withdrawn and non-compliant
   bids are unranked.
5. **Settle with proof.** Payment is secured, hardware ships, delivery is
   inspected, and only then is the trade settled. That settled price —
   never a quote — becomes the trusted market price everyone can see.

> A quote is an opinion. A settled trade is a receipt.

## Three views, three levels of trust

The same site looks different depending on who you are. The server — not
the browser — decides what each role may see.

| View | Sees | Can do |
|---|---|---|
| **Buyer 1–3** | Own requests, every quote on them anonymised as Quote 1, Quote 2, … (winner named after award), full delivery address | Invite dealers, award the winning quote |
| **Dealer A–E** | Only requests they are invited to, only their own quote, delivery state only; own rank after award | Send blind quotes |
| **Market** | Public prices and the settled price only | Read — nothing private |

Buyers and dealers **log in with email and password** — each company
sees only its own requests, quotes, notifications, and activity, and
gives its own quotes from its own account. There is no view switcher:
to act as Dealer A you log in as Dealer A. Market prices stay public
without a login. A dealer can never see a rival's price, the buyer's
address before an award, or a request they were not invited to; a
buyer can never see which dealer sent which quote before awarding,
and losing dealers stay anonymous even after the award (the owner
dashboard is the one view that sees every identity). That
privacy is enforced by the backend (session + SQL), not the browser,
and covered by tests.

### Sample accounts

Use only the top-right dropdowns (**Log in as Buyer ▾** / **Log in as
Dealer ▾**). Clicking an account logs out the current portal first,
then opens that account's login page with its Sample email and
password prefilled; **Log in** lands on that company's home page.
The owner signs in on the separate owner site. Seeded logins for
review (labelled **Sample**; passwords stored only as salted PBKDF2
hashes):

| Company | Email | Password |
|---|---|---|
| Buyer 1 · Northwind AI | `buyer1@northwind.example` | `Buyer1-Sample-2026!` |
| Buyer 2 · Helios Compute | `buyer2@helios.example` | `Buyer2-Sample-2026!` |
| Buyer 3 · Vertex Labs | `buyer3@vertex.example` | `Buyer3-Sample-2026!` |
| Dealer A | `dealera@dealer-a.example` | `DealerA-Sample-2026!` |
| Dealer B | `dealerb@dealer-b.example` | `DealerB-Sample-2026!` |
| Dealer C | `dealerc@dealer-c.example` | `DealerC-Sample-2026!` |
| Dealer D | `dealerd@dealer-d.example` | `DealerD-Sample-2026!` |
| Dealer E | `dealere@dealer-e.example` | `DealerE-Sample-2026!` |
| **Owner** (separate site) | `owner@awarddesk.example` | `Owner-Sample-2026!` |

## Owner dashboard (separate site)

The company owner gets a **separate control-room website** showing
the whole company (requests, quotes, trades, GMV, fees, escrow,
settlement, KYB, prices, ledger, audit, notifications, workspace,
intake review, trust & disputes, policies, risk controls, system
health). The owner can approve/reject companies, edit and approve/reject
intake submissions, decide four-eyes approvals, halt trading, set
exposure limits, freeze/resolve disputes and release serials, but
cannot bid, award, or move settlement. Live at
[blind-rfq-owner.vishalfulsundar2024.workers.dev](https://blind-rfq-owner.vishalfulsundar2024.workers.dev/)
— **Log in as Owner** with the Sample account above (also printed
and prefilled on its login page).

## Real data, clearly labelled

Prices on the site are not invented. The database holds **56 cited public
observations** — server prices, bare-card appraisals, and rental medians
for NVIDIA, AMD, and Intel hardware — each stored with its source and
date. Sources include American Compute, FastGPU, and gpucompare.com;
see [`docs/DATA_SOURCES.md`](docs/DATA_SOURCES.md) for every figure.

Sample requests are labelled **Sample** and never mixed with real
data: 26 requests and 88 blind quotes across the three buyers and
five dealers, priced near the cited observations. The settled mark
is per lane (GPU + asset type + condition), never averaged across
lanes, and hidden below three settled trades. Sample settled trades
form their own separate, labelled Sample lanes
(`sampleSettledMark`) and never enter the real mark. Conditions are **NEW / REFURBISHED / USED / AS_IS** in UI
and API; legacy grades A/B/C/D are accepted on input and mapped
(A=NEW, B=REFURBISHED, C=USED, D=AS_IS).

## Built for trust, risk, and proof

- **Identity hidden, rank only.** Quotes are Quote 1, Quote 2, … to the
  creator until award; the winner is named only to the trade parties.
  Losers learn only their own rank (cover = second) — never a rival
  price, identity, bidder count, or tied total.
- **Firm vs indicative.** Firm quotes can win. Indicative quotes are
  labelled, never awardable, and can convert to firm; quotes can be
  withdrawn and resubmitted as a new version.
- **Trust pack.** Parties-only document vault (hash + metadata),
  e-sign intent record, dispute freeze that blocks settlement until
  the owner resolves it, logistics/insurance evidence, inspection
  checklist with serials, and a global serial registry that rejects
  duplicate hardware.
- **Risk controls.** Price collar (0.2–3× cited median, explicit
  acknowledgement), per-company exposure limits, owner kill switch
  that halts new trading while reads and settlement continue, and
  four-eyes second approval for large awards.
- **Receipts and the settled mark.** Every settled trade issues an
  immutable receipt shown to both trade parties and the owner (corrections supersede, never edit); the published mark is the quantity-weighted
  median of receipts per lane over 90 days, suppressed below three
  trades (spread below five). Sample receipts publish only in the
  separate labelled Sample lanes, never in the real mark.
- **Workspace.** Watchlists and price alerts (invited-only), request
  templates, participant API keys (hash-only, cannot bind), signed
  webhooks (signed HTTPS POSTs with retries), and a fleet register
  valued from cited medians.
- **Session coherence.** Switching accounts is logout-first; in-flight
  requests are aborted/guarded so a previous account's private data can
  never paint under a new banner; identity is revalidated on tab focus
  and mutations are blocked if another tab changed the session; logout
  only reports success after the server confirms revocation; a new login
  revokes prior sessions for that user, and browser login responses never
  expose the session token (HttpOnly cookie only). Expired or revoked
  cookies clear cleanly back to the public market home.
- **Host separation.** The two Workers are separated in the backend, not
  just by URL: `SITE=main` serves trading routes and owner endpoints do
  not exist there; `SITE=owner` serves the owner dashboard and trading
  endpoints do not exist there. Owner credentials entered on the trading
  site are rejected cleanly with the session cleared.
- **Browser hardening.** Both sites ship Content-Security-Policy, HSTS,
  Permissions-Policy, `nosniff`, `no-referrer` and frame protection
  headers (see `web/_headers` / `owner/_headers`); CSRF origin checks
  cover every mutating method, and JSON content-type is enforced.
- **KYB login.** When the owner approves a new company, it receives a
  one-time temporary password (shown once in the owner dashboard), signs
  in normally, and rotates it via change-password; Sample accounts are
  locked against password change so the public review logins stay stable.

Security fixes and residual risks are listed in
[`docs/SECURITY.md`](docs/SECURITY.md).

## AI architecture — agents inside the project

AI helps read messy input and draft work. AI never makes a trade
binding: a human always gives the final binding acknowledgement.

```mermaid
flowchart TD
    A["Messy input<br/>Excel · PDF · dealer screenshot/photo · email · JSON"] --> B["Intake agent<br/>limits + file sniffing"]
    B --> C["Guardrails<br/>PII / secret redaction before storage<br/>prompt-injection scan"]
    C --> D["Deterministic extraction<br/>hardcoded parsers + PDF reader<br/>missing fields stay missing"]
    C -. "OPENAI_API_KEY secret set in production" .-> E["LLM extraction<br/>OpenAI gpt-4o<br/>redacted text · strict schema · temp 0"]
    D --> F["Validation + confidence score"]
    E --> F
    F -->|"≥ 0.95"| G["Auto-eligible draft"]
    F -->|"0.90 – 0.95"| H["Human review queue"]
    F -->|"< 0.90"| I["Human review mandatory<br/>agent cannot confirm"]
    G --> J["Human confirms"]
    H --> J
    I --> J
    J --> K["RFQ / quote created<br/>never auto-awarded"]
    K --> L["Human binding acknowledgement<br/>only a human can award / settle"]
    M["Agent identity<br/>UID + scoped token"] --> N["Immutable hash-chain log<br/>every agent action recorded"]
    N --> O["Feedback + calibration<br/>versioned policies"]
    O --> F
    P["Participant API keys<br/>hash-only · cannot bind"] --> K
    K --> Q["Signed webhook deliveries"]
```

| Layer | What it does | Hard limit |
|---|---|---|
| **Intake + guardrails** | Reads Excel, PDF, dealer screenshots/photos (AI vision, image never stored), email and JSON; redacts PII/secrets before storage, flags prompt injection, extracts fields with a confidence score | Drafts only; missing fields are never invented; below 0.95 a human must review |
| **LLM extraction** | OpenAI `gpt-4o` assists extraction on redacted text and dealer screenshots/photos (vision, image never stored), strict schema, temperature 0; the `OPENAI_API_KEY` secret is set on the production buyer/dealer Worker (verified on owner System: key configured yes), and buyer + owner intake screens state the extraction method used | Deterministic fallback on any LLM error; conflicts flagged, never silently overwritten; removing the secret reverts to deterministic-only |
| **Agent identity + log** | Per-agent UID, scoped one-time token (hash stored; scopes incl. `feedback:create` and dealer-owned `intake:create` for screenshot intake), append-only hash-chained action log recording every agent-authenticated request (reads and denials included), identifiable credential failures, and agent create/revoke; an operator reset never deletes the registry or log | `award:bind` / `settlement:release` are ungrantable; agent award/settlement returns 403 |
| **Feedback + policies** | Participant "Correct this extraction" feedback (redacted), owner Agents & feedback section with calibration/drift, HITL queue directed to the owner, and owner policy-version publishing (atomic supersede, audit-logged) | Threshold changes are recommendations until a human publishes a new policy version |
| **Human binding** | Creator reviews quotes and gives the binding acknowledgement; settlement is human-gated | No agent, API key or file can award, bind or release settlement |

Detail: [`docs/AGENT_IDENTITY.md`](docs/AGENT_IDENTITY.md),
[`docs/INTAKE_GUARDRAILS.md`](docs/INTAKE_GUARDRAILS.md),
[`docs/FEEDBACK_POLICY.md`](docs/FEEDBACK_POLICY.md).

## Technology

| Layer | Choice |
|---|---|
| Frontend | One fast page, plain HTML/CSS/JavaScript, no build step |
| Backend | Cloudflare Worker — modular ES modules in `src/` (`worker.js` router/domain, plus `auth.js`, `intake.js`, `pdf.js`, `policy.js`, `ratelimit.js`, `crypto.js`, `http.js`, `constants.js`, `util.js`) |
| Database | Cloudflare D1 (SQLite); tables and seed data create themselves on first use |
| Money | Integer cents everywhere; totals are always computed by the server |
| Safety | Blind-quote privacy, atomic single-winner award, append-only audit log, double-entry ledger |
| Extra core | A Python/SQL reference model of a subset of the rules in `src/` (not deployed; see below), with its own tests |

Infrastructure runs on free tiers; the only paid usage is the
per-call OpenAI LLM intake extraction when its secret is set.

## Architecture and version control

```text
Buyer / Dealer site ──┐
                      ├── Cloudflare Worker API (/api/*) ── D1 database
Owner dashboard ──────┘    sessions · blindness in SQL · ledger · audit
```

- One Worker codebase serves both sites (`wrangler.jsonc`,
  `SITE=main`, and `wrangler.owner.jsonc`, `SITE=owner`); the backend
  enforces host separation, and both share one D1 database that
  bootstraps and migrates itself — no manual SQL.
- Version **v1.2.20**. Source of truth is GitHub `main`:
  `origin` → `https://github.com/vishalgwu/blind-rfq-award-desk.git`.
  Cloudflare deploys from `main`, so the live sites update only
  when a new version is committed and pushed — never by editing
  the live site directly.

## Run it yourself

```bash
npm test              # Node suites: backend, login, owner, red-team, catalog,
                      # receipts, quote types, trust, risk, workspace
npm run test:python   # Python reference-core tests
npm run test:evals    # file-reading quality checks (54 cases)

# Deploy buyer/dealer site (Cloudflare account required; docs/DEPLOYMENT.md)
npx wrangler deploy

# Deploy owner dashboard as a second free Worker (docs/OWNER.md)
npx wrangler deploy --config wrangler.owner.jsonc
```

## Honest limits

This is a working product, not a finished company. Plainly:

- Login is real (email + password, server sessions, logout and expiry
  enforced; role headers cannot impersonate anyone), but the seeded
  accounts are public **Sample accounts** with documented passwords.
  Production needs private credentials per company, email verification,
  password reset, and/or OIDC/SSO before real prices or money move.
- Notifications are in-app (`GET /api/notifications`); no email or SMS
  service is connected. Webhooks are really delivered: signed HTTPS
  POSTs on enqueue, up to 5 attempts with backoff (retries fire on
  the participant's next event or a manual retry — no cron).
- Rate limits guard login (per IP and per account), intake/PDF, other
  writes and expensive reads (HTTP 429); they are in-memory per Worker
  isolate, not a distributed quota.
- CSP still allows `'unsafe-inline'` because each frontend is a single
  inline HTML file, and the buyer/dealer intake loads pdf.js from a
  CDN at runtime (pinned, CSP-scoped; Tesseract.js was removed —
  screenshot/photo reading is server-side AI vision, dealer-only);
  splitting the frontends or self-hosting pdf.js would tighten this.
- Payments, shipping, and contracts are modelled in the ledger and
  workflow; no bank, carrier, or e-signature service is connected.
- Company verification (KYB) is an apply-and-approve flow, not a check
  against a real registry.
- The AI reader for messy files runs when the `OPENAI_API_KEY`
  server secret is set (set in production; verified on the owner
  System page: key configured yes); without it, or on any LLM error,
  the built-in
  deterministic reader handles every file. LLM calls are billed
  per use by OpenAI; the rest of the stack runs on free tiers.

## Resume points — what was built (STAR)

Each point follows STAR: the **Situation** (problem), **Task** (what
had to be true), **Action** (what was built), and **Result** (proof).

- **Blind trading mechanism.** *Situation:* AI hardware worth hundreds
  of thousands of dollars trades by phone and spreadsheet, so quotes
  are secret, uneven, and impossible to compare. *Task:* dealers must
  quote firm prices without ever seeing a rival's price. *Action:*
  built pinned-spec RFQs with a 48-hour firm-quote window and
  landed-cost comparison, with blindness enforced in SQL — a dealer
  physically cannot receive a rival's quote rows, quotes are
  anonymised to the buyer pre-award (Quote 1, Quote 2, …; only the
  winner is named post-award, to the trade parties), and losers get
  rank-only feedback (cover = second; indicative/withdrawn/
  non-compliant unranked). *Result:* 26 sample requests and 88 blind
  quotes live across 3 buyers and 5 dealers, with blindness,
  anonymisation and rank feedback covered by tests.
- **Atomic award and exact money.** *Situation:* two clicks at the
  same moment could award two winners on a near-million-dollar trade.
  *Task:* exactly one binding winner, and money that always balances.
  *Action:* conditional-insert award with a unique constraint,
  integer cents everywhere, server-derived totals, a double-entry
  ledger, and an append-only audit log. *Result:* double-award and
  concurrency tests pass; the ledger reconciles and escrow equals
  paid-but-unsettled totals.
- **Trustworthy price mark.** *Situation:* nobody can say what an
  H100 is worth, and averaging unlike prices creates a fake number.
  *Task:* one reference price people can mark against. *Action:*
  settled-trade mark published per lane (GPU + asset type +
  condition), never averaged across lanes, suppressed below three
  settled trades, with Sample receipts only in separate labelled
  Sample lanes. *Result:* no real mark is shown until real settled
  evidence exists in that lane.
- **Real cited market data.** *Situation:* invented demo prices would
  destroy trust in a pricing product. *Task:* every real price must
  be checkable. *Action:* stored 56 public observations (server
  asks, bare-card appraisals, rental medians) with source and date,
  kept separate from clearly labelled Sample data. *Result:* Prices
  page shows source + date for every real figure.
- **Safe messy-file intake.** *Situation:* real flow arrives as
  Excel, PDF, dealer screenshots/photos, and forwarded email — with private data
  and sometimes hidden instructions inside. *Task:* read files fast
  without leaking data or letting a file force a trade. *Action:*
  PII/secret redaction before storage, prompt-injection flags,
  hardcoded server-side PDF reader, confidence scoring, and human
  review below 95%; missing fields are never invented. *Result:*
  54/54 intake evals pass, including PII and injection cases.
- **Agent identity and immutable log.** *Situation:* AI agents will
  draft and check requests, but must never bind the company.
  *Task:* every agent action attributable and tamper-evident.
  *Action:* per-agent UID with scoped tokens and a hash-chained,
  append-only action log; agents are forbidden from binding awards
  or releasing settlement. *Result:* tampering is detected by chain
  verification, and agent award attempts are rejected in tests.
- **Real login and invited-only visibility.** *Situation:* a shared
  view switcher lets anyone act as anyone. *Task:* each company sees
  only its own data, and only invited dealers learn a request exists.
  *Action:* email/password login with salted PBKDF2 hashes and
  server sessions for 3 buyers and 5 dealers; identity comes from
  the session, never client headers; uninvited dealers get no list,
  inbox, notification, or detail. *Result:* header-spoofing and
  cross-buyer tests are rejected; each login shows different data.
- **Owner control room.** *Situation:* buyers and dealers have a
  platform, but the company owner cannot see the whole business.
  *Task:* full oversight without trading power. *Action:* built a
  separate owner website (overview, money/fees, KYB approvals,
  ledger, audit, workspace, intake review, trust & disputes,
  policies, risk controls, system health) with KYB/intake/dispute/
  serial/risk control powers that cannot bid, award,
  or move settlement. *Result:* owner dashboard live as a second
  site; buyer/dealer sessions are rejected from owner endpoints.
- **Latency engineered, not hoped for.** *Situation:* the first
  version made 1,151 database queries for one bootstrap request —
  an N+1 pattern that dies at scale and on a network database.
  *Task:* constant, small query counts per request. *Action:*
  hardcoded parameterized SQL with bulk `IN (...)` reads, JOINs and
  CTEs, indexes on hot paths, batched parallel reads, and ETag
  caching only for public prices. *Result (local bench, see
  [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md)): bootstrap
  1,151 → 8 queries/request (p50 209.3 → 16.6 ms local), RFQ list
  152 → 5 queries (p50 16.1 → 5.0 ms local), activity 5 → 2 queries
  (p50 11.4 → 1.3 ms local). Local numbers exclude the D1 network
  hop; queries-per-request is the figure that transfers to production.
- **Verified and deployed live.** *Situation:* a marketplace selling
  correctness cannot ship untested. *Task:* prove the rules, then
  put it in front of people at zero cost. *Action:* 325 Node tests
  (backend, auth, owner, security red-team, catalog, receipts,
  quote types, trust, risk controls, workspace), 26 Python
  tests, and 54/54 evals; deployed two Cloudflare Workers sharing
  one self-bootstrapping D1 database on free tiers.
  *Result:* both websites live on free tiers, top-right dropdown
  logout-first login for Buyer 1–3 / Dealer A–E plus separate owner
  login, no manual database setup.

## For developers

Short map for a new engineer (or an AI agent) reading this repo:

- **Start here:** this README, then `docs/PRODUCT.md` (what/why) and
  `docs/ARCHITECTURE.md` (how). Price sources: `docs/DATA_SOURCES.md`.
  Threats and open risks: `docs/SECURITY.md`.
- **Backend entry:** `src/worker.js` — Cloudflare Worker
  router/domain core serving the site and JSON API under `/api/*`;
  focused modules beside it: `auth.js` (sessions/passwords),
  `intake.js` + `pdf.js` (messy-file reading), `policy.js`,
  `ratelimit.js`, `crypto.js`, `http.js`, `constants.js`, `util.js`.
- **Database:** `db/schema.sql` is the readable schema + seed;
  `src/schema_sql.js` is the generated copy the Worker runs to
  bootstrap an empty D1. After any schema change run
  `node scripts/generate_schema_sql.mjs` (or `npm run schema:generate`;
  `npm run schema:check` fails if the generated file is stale).
  Never edit `src/schema_sql.js` by hand.
- **Frontends:** `web/index.html` (buyer/dealer, one file, no build)
  and `owner/index.html` (owner dashboard). Both call `/api/*`;
  identity comes from the login session cookie. Host separation:
  `SITE=main|owner` — owner endpoints do not exist on the trading
  site and trading endpoints do not exist on the owner site.
- **Python core (honest scope):** `src/` also holds a Python/SQL
  reference model (`rfq_desk.py`, `pipeline.py`, CLI) of a subset —
  RFQ/quote/award/settlement/ledger/mark, catalog validation,
  cited-data pipeline, draft CLI. It is not deployed (no `src/*.py`
  file ships in either Worker) and does not implement login/auth,
  invited-only visibility, rank feedback, intake, agents, owner,
  trust, risk controls or workspace; the Worker is the authoritative
  product surface. `src/app.py` is localhost-only with zero real
  authentication (`X-Org-Id` header stub) — never deploy it or expose
  it on a network.
- **Run tests:** `npm test`, `npm run test:python` and
  `npm run test:evals`. All must pass before shipping.
- **Deploy:** `npx wrangler deploy` (buyer/dealer site,
  `wrangler.jsonc`) and `npx wrangler deploy --config wrangler.owner.jsonc`
  (owner site). Free tier only; never commit secrets — use Worker
  secrets for keys/tokens.
- **Rules that must not break:** dealers never see rival quotes or
  uninvited requests; quote identity stays hidden from the creator
  pre-award and losers stay anonymous post-award (owner exempt);
  rank feedback is own-rank only, firm compliant bids only; money
  stays integer cents with server-derived
  totals; only settled trades move the price mark; Sample data stays
  labelled and out of real marks; agents never bind or release.

## Learn more

- [`docs/PRODUCT.md`](docs/PRODUCT.md) — the product in full
- [`docs/WORKFLOW.md`](docs/WORKFLOW.md) — request to settled price, step by step
- [`docs/RESEARCH.md`](docs/RESEARCH.md) — problem evidence and pain → product map
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) — how the system is built
- [`docs/FULLSTACK.md`](docs/FULLSTACK.md) — login, roles and the API contract
- [`docs/SECURITY.md`](docs/SECURITY.md) — threats, fixes, and open risks
- [`docs/INTAKE_GUARDRAILS.md`](docs/INTAKE_GUARDRAILS.md) — messy files, handled safely
- [`docs/AGENT_IDENTITY.md`](docs/AGENT_IDENTITY.md) — agent UIDs, immutable log, thresholds
- [`docs/FEEDBACK_POLICY.md`](docs/FEEDBACK_POLICY.md) — feedback loop and versioned policies
- [`docs/EVALS.md`](docs/EVALS.md) — intake eval cases, scoring and baseline
- [`docs/DATA_SOURCES.md`](docs/DATA_SOURCES.md) — every price and its source
- [`docs/CATALOG.md`](docs/CATALOG.md) — hardware catalog and price methodology
- [`docs/OWNER.md`](docs/OWNER.md) — owner dashboard and how to deploy the second site
- [`docs/TRUST.md`](docs/TRUST.md) — documents, dispute freeze, logistics, serials
- [`docs/RISK_CONTROLS.md`](docs/RISK_CONTROLS.md) — price collar, exposure limits, kill switch, four-eyes
- [`docs/WORKSPACE.md`](docs/WORKSPACE.md) — watchlists, templates, API keys, webhooks, fleet
- [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md) — hardcoded SQL, indexes, measured latency
- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — how the live sites are deployed
- [`docs/RUNBOOK.md`](docs/RUNBOOK.md) — signals, incidents, rollback
- [`docs/REQUIREMENTS_COVERAGE.md`](docs/REQUIREMENTS_COVERAGE.md) — requirements evidence

## License

[MIT](LICENSE) © 2026 Vishal Balaji Fulsundar
