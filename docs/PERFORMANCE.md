# Performance — hardcoded SQL, indexes, caching

Latency strategy: **few, hardcoded, parameterized SQL queries per
request** (JOINs / CTEs / window functions / `IN (...)` bulk reads),
indexes for every hot `WHERE`/`JOIN`/`ORDER BY`, `db.batch()` for
parallel independent reads (one D1 round trip), and HTTP caching only
where data is public. No ORM, no query builder, no N+1.

## Measured (bench/bench_api.mjs)

Scale seed: 50 buyers + 50 dealers, 500 RFQs, 2,000 quotes, 125
trades, 200 intake rows, 72 market observations. Harness: real
`src/worker.js` + real `db/schema.sql` on in-memory SQLite
(`node:sqlite`), 30 iterations after warmup.

**Caveat:** local SQLite has no network hop. D1 adds a round trip per
query/batch, so **queries per request** is the number that transfers
to production; local ms measure CPU + serialization only.

### Before → after (queries/req, p50 local ms)

| Endpoint | Before q | After q | Before p50 | After p50 |
|---|---:|---:|---:|---:|
| GET /api/bootstrap (buyer) | 1151 | **8** | 209.3 | 16.6 |
| GET /api/rfqs?limit=50 | 152 | **5** | 16.1 | 5.0 |
| GET /api/rfqs (dealer) | 152 | **5** | 15.2 | 5.3 |
| GET /api/health (auth) | 15 | **4** | 6.1 | 1.5 |
| GET /api/ledger/balances | 9 | **4** | 2.4 | 1.1 |
| GET /api/activity?limit=50 | 5 | **2** | 11.4 | 1.3 |
| GET /api/rfqs/:id | 5 | 5 | 0.8 | 0.5 |
| GET /api/market | 2 | 2 (+ETag 304) | 0.4 | 0.7 |
| GET /api/market/history | 1 | 1 (+ETag 304) | 0.6 | 1.6 |
| GET /api/intake?limit=50 | 2 | 2 | 0.5 | 0.3 |
| GET /api/review-queue | 3 | 3 (1 batch) | 0.4 | 0.3 |

Query counts include the auth lookup. Bootstrap/list counts are now
constant regardless of RFQ count (regression-tested).

## What changed

1. **Bulk detail reads** — `rfqDetails()` loads quotes + trades +
   audit for N RFQs in exactly 3 `IN (...)` queries, blindness
   enforced in the SQL `WHERE` (creator sees all quotes on own RFQs,
   others only their own rows, market none; on awarded RFQs rival
   rows are fetched server-side only to compute the caller's own
   rank and are filtered out before serialization). Was 3 queries
   per RFQ.
2. **SQL-side filtering/pagination** — `/api/rfqs` status/side/gpu,
   `LIMIT/OFFSET`, and total via `COUNT(*) OVER()` in one query.
   Was: fetch all, filter/slice in JS.
3. **Single-query reconciliation** — all four ledger checks + escrow
   figures in one CTE query. Was 5 round trips.
4. **Health counts** — 8 table counts in one query. Was 8.
5. **Activity feed** — one JOIN query, visibility + blind
   `quote_submitted` suppression in `WHERE`, `LIMIT` in SQL. Was:
   500 audit rows + every RFQ + every trade filtered in JS (also a
   payload leak risk at scale).
6. **Ledger balances scoped in SQL** — only the caller's accounts
   (+ escrow for trade parties) leave the database. Was: fetch all
   accounts, filter in JS.
7. **`db.batch()` parallel reads** — market data, RFQ detail,
   trade confirmation (rfq+quote+names+audit), review queue.
8. **Indexes** (`db/schema.sql`, latency section) for rfqs
   status/side/gpu/creator+created, quotes rfq/dealer/status, trades
   status/buyer/dealer, ledger account, audit rfq/actor/entity,
   observations kind/gpu/date, intake actor/status/created,
   agent_actions owner/decision. `EXPLAIN QUERY PLAN` index usage is
   asserted in `tests/test_worker.mjs`. Run `ANALYZE` once after bulk
   loads on real D1.
9. **HTTP caching** — public actor-independent GETs (`/api/market`,
   `/api/market/history`, `/api/participants`) return a strong ETag
   (SHA-256 of body) + `Cache-Control: public, max-age=60,
   s-maxage=300, stale-while-revalidate=600`; `If-None-Match` → 304
   empty body. Everything else: `private, no-store` +
   `Vary: x-role, x-actor, x-agent-uid`. Private dealer data is never
   shared-cached. Cloudflare compresses (gzip/brotli) automatically;
   no app-level compression needed.
10. **Payload trimming** — list views paginate in SQL (default 50);
    `/api/bootstrap?limit=50` caps RFQ details and returns
    `rfqs_total` (default unchanged for compatibility). At bench
    scale uncapped bootstrap is 248 KB — front ends should pass
    `limit=50` and page `/api/rfqs`.

## Prepared-statement pattern

Every query is a hardcoded string with `?` binds — SQL text is fixed
at authoring time, values are always bound parameters (no string
interpolation of user input; the only dynamic fragments are `IN`
placeholder counts and allowlisted filter clauses). D1 caches prepared
statements server-side per SQL text, so stable hardcoded SQL is also
the fastest path. Keep it that way: new endpoints get one named,
reviewable query, not composed fragments.

## Frontend latency contract (notes only)

- Bootstrap once with `?limit=50`; render dashboard from it.
- Prefetch `/api/market` + `/api/market/history` in parallel with
  bootstrap (public, ETag-cached — repeat views are 304s).
- RFQ list: server pagination (`limit/offset/status/side/gpu`),
  never fetch-all. Detail on click: one `/api/rfqs/:id`.
- Send `If-None-Match` on public GETs (browser does this
  automatically for cacheable responses).
- Mutations return the updated entity — no refetch-all after award,
  quote, or transition.

## Harness note for other test suites

Read paths now use `db.batch()` with SELECT statements (real D1
returns `results` per statement). Fake-D1 harnesses must handle
SELECTs inside `batch()` (return rows, not just `meta.changes`) —
see `_batchResult()` in `tests/test_worker.mjs` / `bench/bench_api.mjs`.

## Next levers (not done, honest)

- D1 read replication / sessions API when traffic justifies it.
- Materialized settled-mark table if observation count grows large.
- Response streaming for very large audit exports.
- Real D1 latency numbers once deployed (bench is local-only).
