// API latency bench: real src/worker.js + real db/schema.sql against an
// in-memory fake D1 (node:sqlite), seeded at scale: 50 buyers + 50
// sellers/dealers, 500 RFQs, 2,000 quotes, trades/ledger/audit/intake.
// Run: node bench/bench_api.mjs [--iterations=30]
// CAVEAT: local SQLite has no network hop; D1 adds per-query round-trip
// latency, so query COUNT per request is the number that transfers.
// p50/p95/p99 here measure CPU + serialization, not D1 network time.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/worker.js";

const SCHEMA = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");
const ITER = Number((process.argv.find((a) => a.startsWith("--iterations=")) || "")
  .split("=")[1]) || 30;

let queryCount = 0;
function fakeD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(SCHEMA);
  const wrap = (sql, binds = []) => ({
    bind: (...args) => wrap(sql, args),
    async first() {
      queryCount++;
      const row = sqlite.prepare(sql).get(...binds);
      return row === undefined ? null : { ...row };
    },
    async all() {
      queryCount++;
      return { results: sqlite.prepare(sql).all(...binds).map((r) => ({ ...r })) };
    },
    async run() {
      queryCount++;
      const info = sqlite.prepare(sql).run(...binds);
      return { success: true, meta: { changes: Number(info.changes),
        last_row_id: Number(info.lastInsertRowid) } };
    },
    _exec() { queryCount++; return sqlite.prepare(sql).run(...binds); },
    _batchResult() { queryCount++;
      if (/^\s*select/i.test(sql))
        return { success: true,
          results: sqlite.prepare(sql).all(...binds).map((r) => ({ ...r })),
          meta: { changes: 0 } };
      queryCount--; const info = this._exec();
      return { success: true, results: [],
        meta: { changes: Number(info.changes) } };
    },
  });
  return {
    _sqlite: sqlite,
    prepare: (sql) => wrap(sql),
    async batch(stmts) {
      // One D1 batch = one network round trip; statements still counted.
      sqlite.exec("BEGIN");
      try {
        const out = stmts.map((s) => s._batchResult());
        sqlite.exec("COMMIT");
        return out;
      } catch (err) { sqlite.exec("ROLLBACK"); throw err; }
    },
  };
}

// Deterministic scale seed (no RNG): 50 buyers, 50 dealers, 500 RFQs
// (mix buy/sell, open/awarded), 4 quotes each = 2,000, trades+ledger+
// audit for awarded, intake rows, extra settled observations.
function seedScale(db) {
  const s = db._sqlite;
  const gpus = ["A100", "H100", "H200", "B200", "B300"];
  const states = ["TX", "VA", "CA", "NY", "WA"];
  s.exec("BEGIN");
  const insP = s.prepare("INSERT OR IGNORE INTO participants " +
    "(id,name,role,kyb_status,joined_at) VALUES (?,?,?,?,?)");
  for (let i = 0; i < 50; i++)
    insP.run("bench-buyer-" + i, "Bench Buyer " + i, "buyer", "verified",
      "2026-11-01T00:00:00.000Z");
  for (let i = 0; i < 50; i++)
    insP.run("bench-dealer-" + i, "Bench Dealer " + i, "dealer", "verified",
      "2026-11-01T00:00:00.000Z");
  const insR = s.prepare("INSERT INTO rfqs (id,buyer_id,side,gpu,quantity," +
    "grade_minimum,warranty_min_months,max_lead_days,delivery_city," +
    "delivery_state,delivery_street,status,is_sample,created_at) " +
    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  const insQ = s.prepare("INSERT INTO quotes (id,rfq_id,dealer_id,unit_cents," +
    "shipping_cents,grade,lead_days,warranty_months,status,is_sample," +
    "created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
  const insT = s.prepare("INSERT INTO trades (id,rfq_id,quote_id,buyer_id," +
    "dealer_id,unit_cents,quantity,total_cents,status,created_at,settled_at) " +
    "VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  const insL = s.prepare("INSERT INTO ledger_entries (journal_id,trade_id," +
    "account,debit_cents,credit_cents,memo,created_at) VALUES (?,?,?,?,?,?,?)");
  const insA = s.prepare("INSERT INTO audit_events (rfq_id,entity_type," +
    "entity_id,actor_id,event,detail_json,created_at) VALUES (?,?,?,?,?,?,?)");
  const when = "2026-12-20T00:00:00.000Z";
  for (let i = 0; i < 500; i++) {
    const creator = i % 5 === 4 ? "bench-dealer-" + (i % 50)
      : "bench-buyer-" + (i % 50);
    const side = i % 5 === 4 ? "sell" : "buy";
    const awarded = i % 4 === 0;
    const rfqId = "bench-rfq-" + i;
    insR.run(rfqId, creator, side, gpus[i % 5], 4, "C", 12, 45,
      "Austin", states[i % 5], i + " Bench St",
      awarded ? "awarded" : "open", 1, when);
    for (let j = 0; j < 4; j++) {
      const bidder = "bench-dealer-" + ((i + j) % 50);
      insQ.run("bench-quote-" + i + "-" + j, rfqId,
        bidder === creator ? "bench-dealer-" + ((i + 7) % 50) : bidder,
        20000000 + j * 100000, 0, "C", 30, 12,
        awarded ? (j === 0 ? "accepted" : "rejected") : "submitted",
        1, when, null);
    }
    insA.run(rfqId, "rfq", rfqId, creator, "rfq_created", "{}", when);
    if (awarded) {
      const tradeId = "bench-trade-" + i;
      const payee = "bench-dealer-" + (i % 50);
      insT.run(tradeId, rfqId, "bench-quote-" + i + "-0", creator, payee,
        20000000, 4, 80000000, "payment_secured", when, null);
      insL.run("bench-jrnl-a-" + i, tradeId, "buyer_receivable:" + creator,
        80000000, 0, "award", when);
      insL.run("bench-jrnl-a-" + i, tradeId, "dealer_payable:" + payee,
        0, 80000000, "award", when);
      insL.run("bench-jrnl-p-" + i, tradeId, "escrow_cash",
        80000000, 0, "payment_secured", when);
      insL.run("bench-jrnl-p-" + i, tradeId, "buyer_receivable:" + creator,
        0, 80000000, "payment_secured", when);
      insA.run(rfqId, "trade", tradeId, creator, "quote_accepted",
        JSON.stringify({ total_cents: 80000000 }), when);
    }
  }
  const insI = s.prepare("INSERT INTO intake_submissions (id,actor_id," +
    "source_type,filename,content_hash,redacted_content,status," +
    "extraction_json,guardrails_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)");
  for (let i = 0; i < 200; i++)
    insI.run("bench-intake-" + i, "bench-buyer-" + (i % 50), "email",
      "note-" + i + ".eml", "hash" + i, "redacted bench content " + i,
      i % 3 ? "draft" : "needs_review", "{}", "{}", when);
  const insO = s.prepare("INSERT INTO market_observations (kind,source," +
    "source_url,metric,gpu,configuration,condition,value_cents,unit," +
    "observed_date,accessed_date,note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
  for (let i = 0; i < 60; i++)
    insO.run("settled", "Settled trade (anonymised, Sample scenario)", "",
      "settled_trade", gpus[i % 5], "8-GPU node", "used",
      19000000 + i * 10000, "usd_per_node",
      "2026-12-" + String(1 + (i % 28)).padStart(2, "0"), "2026-12-26",
      "bench settled");
  s.exec("COMMIT");
}

const env = { AUTH_ALLOW_HEADER_ACTORS: "1", DB: fakeD1(),
  ASSETS: { fetch: async () => new Response("static") } };
seedScale(env.DB);

const buyer = { "x-role": "buyer", "x-actor": "bench-buyer-0" };
const dealer = { "x-role": "dealer", "x-actor": "bench-dealer-1" };
const CASES = [
  ["GET /api/health (auth)", "/api/health", buyer],
  ["GET /api/bootstrap (buyer)", "/api/bootstrap", buyer],
  ["GET /api/rfqs?limit=50 (buyer)", "/api/rfqs?limit=50", buyer],
  ["GET /api/rfqs (dealer)", "/api/rfqs", dealer],
  ["GET /api/rfqs/:id (creator)", "/api/rfqs/bench-rfq-0", buyer],
  ["GET /api/activity?limit=50", "/api/activity?limit=50", buyer],
  ["GET /api/market", "/api/market", {}],
  ["GET /api/market/history", "/api/market/history", {}],
  ["GET /api/participants (buyer)", "/api/participants", buyer],
  ["GET /api/ledger/balances", "/api/ledger/balances", buyer],
  ["GET /api/intake?limit=50", "/api/intake?limit=50", buyer],
  ["GET /api/review-queue", "/api/review-queue", buyer],
];

const pct = (sorted, p) =>
  sorted[Math.min(sorted.length - 1, Math.floor(p / 100 * sorted.length))];

console.log("Scale: 100 participants, 500 RFQs, 2000 quotes, " +
  "125 trades, 200 intake, 72 observations. Iterations: " + ITER);
console.log("| Endpoint | status | queries/req | KB | p50 ms | p95 ms | p99 ms |");
console.log("|---|---:|---:|---:|---:|---:|---:|");
for (const [name, path, headers] of CASES) {
  let status = 0, bytes = 0, queries = 0;
  const times = [];
  for (let i = 0; i < ITER + 3; i++) { // 3 warmup, uncounted
    queryCount = 0;
    const t0 = performance.now();
    const res = await worker.fetch(
      new Request("http://bench" + path, { headers }), env);
    const text = await res.text();
    const dt = performance.now() - t0;
    if (i >= 3) { times.push(dt); status = res.status;
      bytes = text.length; queries = queryCount; }
  }
  times.sort((a, b) => a - b);
  console.log("| " + name + " | " + status + " | " + queries + " | " +
    (bytes / 1024).toFixed(1) + " | " + pct(times, 50).toFixed(2) +
    " | " + pct(times, 95).toFixed(2) + " | " + pct(times, 99).toFixed(2) + " |");
}
