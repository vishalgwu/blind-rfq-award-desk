// Receipts + quantity-weighted settled mark tests: real worker +
// real db/schema.sql against in-memory fake D1 (same harness shape as
// test_worker.mjs). Run: node --test tests/test_receipts.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/worker.js";

const SCHEMA = readFileSync(new URL("../db/schema.sql", import.meta.url),
  "utf8");

function fakeD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(SCHEMA);
  const wrap = (sql, binds = []) => ({
    bind: (...args) => wrap(sql, args),
    async first() {
      const row = sqlite.prepare(sql).get(...binds);
      return row === undefined ? null : { ...row };
    },
    async all() {
      return { results: sqlite.prepare(sql).all(...binds)
        .map((r) => ({ ...r })) };
    },
    async run() {
      const info = sqlite.prepare(sql).run(...binds);
      return { success: true,
        meta: { changes: Number(info.changes),
          last_row_id: Number(info.lastInsertRowid) } };
    },
    _exec() { return sqlite.prepare(sql).run(...binds); },
    _batchResult() {
      if (/^\s*select/i.test(sql))
        return { success: true,
          results: sqlite.prepare(sql).all(...binds).map((r) => ({ ...r })),
          meta: { changes: 0 } };
      const info = this._exec();
      return { success: true, results: [],
        meta: { changes: Number(info.changes) } };
    },
  });
  return {
    _sqlite: sqlite,
    prepare: (sql) => wrap(sql),
    async batch(stmts) {
      sqlite.exec("BEGIN");
      try {
        const out = stmts.map((s) => s._batchResult());
        sqlite.exec("COMMIT");
        return out;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

function makeEnv() {
  return {
    AUTH_ALLOW_HEADER_ACTORS: "1",
    ADMIN_TOKEN: "test-admin-token",
    DB: fakeD1(),
    ASSETS: { fetch: async () => new Response("static", { status: 200 }) },
  };
}

async function call(env, method, path,
    { role, actor, body, headers = {} } = {}) {
  const h = { ...headers };
  if (role) h["x-role"] = role;
  if (actor) h["x-actor"] = actor;
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await worker.fetch(new Request("http://test" + path, {
    method, headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env);
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* static */ }
  return { status: res.status, body: parsed, text };
}
const buyer = { role: "buyer", actor: "buyer-1" };
const dealerA = { role: "dealer", actor: "dealer-a" };
const dealerB = { role: "dealer", actor: "dealer-b" };
const market = { role: "market" };
const admin = { headers: { "x-admin-token": "test-admin-token" } };

let seedN = 0;
// Direct trade+receipt seed for mark math (hash verified separately
// through the real settlement path).
function seedReceipt(env, { gpu = "H100", unitCents, quantity = 1,
    isSample = 0, settledAt = new Date().toISOString() }) {
  seedN += 1;
  const id = "rseed" + seedN, sql = env.DB._sqlite;
  sql.prepare(
    "INSERT INTO rfqs (id, buyer_id, gpu, quantity, grade_minimum, " +
    "warranty_min_months, max_lead_days, delivery_city, delivery_state, " +
    "delivery_street, status, is_sample, created_at) VALUES " +
    "(?, 'buyer-1', ?, ?, 'C', 12, 45, 'Austin', 'TX', '1 Seed Way', " +
    "'awarded', ?, ?)").run("rfq-" + id, gpu, quantity, isSample,
      settledAt);
  sql.prepare(
    "INSERT INTO quotes (id, rfq_id, dealer_id, unit_cents, grade, " +
    "lead_days, warranty_months, status, is_sample, created_at) VALUES " +
    "(?, ?, 'dealer-b', ?, 'C', 30, 12, 'accepted', ?, ?)")
    .run("quote-" + id, "rfq-" + id, unitCents, isSample, settledAt);
  sql.prepare(
    "INSERT INTO trades (id, rfq_id, quote_id, buyer_id, dealer_id, " +
    "unit_cents, quantity, total_cents, status, created_at, settled_at) " +
    "VALUES (?, ?, ?, 'buyer-1', 'dealer-b', ?, ?, ?, 'settled', ?, ?)")
    .run("trade-" + id, "rfq-" + id, "quote-" + id, unitCents, quantity,
      unitCents * quantity, settledAt, settledAt);
  sql.prepare(
    "INSERT INTO receipts (id, trade_id, gpu, asset_type, condition, " +
    "configuration, unit_cents, quantity, total_cents, unit, is_sample, " +
    "settled_at, issued_at, payload_json, content_hash) VALUES " +
    "(?, ?, ?, 'node', 'used', '8-GPU node', ?, ?, ?, 'usd_per_node', " +
    "?, ?, ?, '{}', ?)")
    .run("rcpt-trade-" + id, "trade-" + id, gpu, unitCents, quantity,
      unitCents * quantity, isSample, settledAt, settledAt,
      "seed-hash-" + id);
  return "trade-" + id;
}

test("receipt issued on settle: hash, immutability, party-only, sample apart",
  async () => {
    const env = makeEnv();
    const award = await call(env, "POST", "/api/rfqs/rfq-sample-1/award",
      { ...buyer, body: { quote_id: "quote-sample-b",
        binding_ack: true } });
    assert.equal(award.status, 200, JSON.stringify(award.body));
    const tradeId = award.body.trade.id;
    const step = (to, who = buyer) => call(env, "POST",
      `/api/trades/${tradeId}/transition`, { ...(to==="shipped" && who===buyer ? dealerB : who), body: { to, ...(to==="shipped"?{logistics:{carrier:"Test Carrier",tracking_number:"TRK-1"}}:{}) } });
    for (const to of ["payment_secured", "shipped", "delivered"])
      assert.equal((await step(to)).status, 200, to);
    const insp = await call(env, "POST",
      `/api/trades/${tradeId}/inspection`, { ...buyer, body: {
        serials: ["SN-1", "SN-2", "SN-3", "SN-4"],
        checklist: { power_on: true, burn_in: true,
          memory_test: true, network: true },
        result: "pass", notes: "nominal" } });
    assert.equal(insp.status, 201, JSON.stringify(insp.body));
    assert.equal((await step("inspection_passed")).status, 200);
    // No receipt before settlement.
    const early = await call(env, "GET",
      `/api/trades/${tradeId}/receipt`, buyer);
    assert.equal(early.body.receipt, null);
    assert.deepEqual(early.body.chain, []);

    const settled = await step("settled");
    assert.equal(settled.status, 200, JSON.stringify(settled.body));
    const receipt = settled.body.receipt;
    assert.equal(receipt.receipt_id, "rcpt-" + tradeId);
    assert.equal(receipt.receipt_kind, "settlement");
    assert.equal(receipt.unit_cents, 21300000);
    assert.equal(receipt.quantity, 4);
    assert.equal(receipt.total_cents, 85200000);
    assert.equal(receipt.unit, "usd_per_node");
    assert.equal(receipt.sample, true);
    assert.match(receipt.content_hash, /^[0-9a-f]{64}$/);

    // Hash recomputes from stored canonical payload.
    const row = env.DB._sqlite.prepare(
      "SELECT * FROM receipts WHERE trade_id = ?").get(tradeId);
    const digest = await crypto.subtle.digest("SHA-256",
      new TextEncoder().encode(row.payload_json));
    const hex = [...new Uint8Array(digest)]
      .map((b) => b.toString(16).padStart(2, "0")).join("");
    assert.equal(hex, row.content_hash);
    assert.equal(JSON.parse(row.payload_json).unit_cents, 21300000);

    // One per trade + immutable at the database level.
    assert.equal(env.DB._sqlite.prepare(
      "SELECT COUNT(*) AS n FROM receipts").get().n, 1);
    assert.throws(() => env.DB._sqlite.prepare(
      "UPDATE receipts SET unit_cents = 1 WHERE id = ?").run(row.id),
      /immutable/);
    assert.throws(() => env.DB._sqlite.prepare(
      "DELETE FROM receipts WHERE id = ?").run(row.id), /immutable/);
    assert.equal((await step("settled")).status, 409);

    // Party-only read; loser and market get nothing.
    const own = await call(env, "GET",
      `/api/trades/${tradeId}/receipt`, dealerB);
    assert.equal(own.status, 200);
    assert.equal(own.body.receipt.content_hash, receipt.content_hash);
    assert.equal(own.body.chain.length, 1);
    assert.equal((await call(env, "GET",
      `/api/trades/${tradeId}/receipt`, dealerA)).status, 404); // non-party = not found
    assert.equal((await call(env, "GET",
      `/api/trades/${tradeId}/receipt`, market)).status, 403);
    const conf = await call(env, "GET",
      `/api/trades/${tradeId}/confirmation`, buyer);
    assert.equal(conf.body.confirmation.receipt.receipt_id,
      receipt.receipt_id);

    // Sample receipt never enters the real mark; sample lane n=1
    // suppressed with dispersion withheld.
    const mkt = await call(env, "GET", "/api/market");
    assert.equal(mkt.body.settledMark.n, 0);
    assert.equal(mkt.body.settledMark.mark_cents, null);
    const lane = mkt.body.sampleSettledMark.lanes[0];
    assert.equal(lane.n, 1);
    assert.equal(lane.mark_cents, null);
    assert.equal(lane.iqr_cents, null);
    assert.equal(lane.min_cents, null);
    assert.equal(lane.total_quantity, null);
    assert.equal(lane.unit, "usd_per_node");
    assert.equal(lane.window_days, 90);
    assert.equal(lane.method, "quantity_weighted_median");

    // Operator reset wipes receipts (trigger recreated afterwards).
    const reset = await call(env, "POST", "/api/reset", admin);
    assert.equal(reset.status, 200);
    assert.equal(env.DB._sqlite.prepare(
      "SELECT COUNT(*) AS n FROM receipts").get().n, 0);
    assert.ok(env.DB._sqlite.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' " +
      "AND name = 'receipts_no_delete'").get());
    const after = await call(env, "GET", "/api/market");
    assert.equal(after.body.sampleSettledMark.n, 0);
    assert.equal(after.body.observations.length, 56);
  });

test("weighted median + IQR/range, 90d window, sample excluded, correction",
  async () => {
    const env = makeEnv();
    const now = Date.now();
    const recent = new Date(now - 86400e3).toISOString();
    seedReceipt(env, { unitCents: 20000000, quantity: 1,
      settledAt: recent });
    seedReceipt(env, { unitCents: 21000000, quantity: 1,
      settledAt: recent });
    seedReceipt(env, { unitCents: 22000000, quantity: 1,
      settledAt: recent });
    const bigTrade = seedReceipt(env, { unitCents: 30000000,
      quantity: 5, settledAt: recent });
    // Outside the rolling window: must not move the mark.
    seedReceipt(env, { unitCents: 1000000, quantity: 100,
      settledAt: new Date(now - 91 * 86400e3).toISOString() });
    // Sample receipt in the same lane: excluded from the real mark.
    seedReceipt(env, { unitCents: 99000000, quantity: 50, isSample: 1,
      settledAt: recent });

    let mkt = await call(env, "GET", "/api/market");
    // Backward-compatible shape plus new fields.
    for (const k of ["observations", "settledMark", "sampleSettledMark"])
      assert.ok(k in mkt.body, k);
    const mark = mkt.body.settledMark;
    for (const k of ["mark_cents", "lane", "lanes", "n", "suppressed",
        "confidence", "sample", "label", "unit", "window_days",
        "method", "iqr_cents",
        "range_cents", "published_total_quantity"])
      assert.ok(k in mark, k);
    // Quantity-weighted: total 8 units, half = 4, cumulative
    // 1,2,3,8 -> 30,000,000 (unweighted median would be 21,500,000).
    assert.equal(mark.mark_cents, 30000000);
    assert.equal(mark.lane, "H100 node USED");
    assert.equal(mark.unit, "usd_per_node");
    assert.equal(mark.n, 4);
    assert.equal(mark.published_total_quantity, 8);
    // Spread/extremes suppressed below n=5 (would republish trades).
    assert.equal(mark.q1_cents, null);
    assert.equal(mark.q3_cents, null);
    assert.equal(mark.iqr_cents, null);
    assert.equal(mark.min_cents, null);
    assert.equal(mark.max_cents, null);
    assert.equal(mark.range_cents, null);
    assert.equal(mark.window_days, 90);
    assert.equal(mkt.body.sampleSettledMark.n, 1);
    assert.equal(mkt.body.sampleSettledMark.mark_cents, null);

    // Correction stub: parties cannot, operator can, reason required.
    assert.equal((await call(env, "POST",
      `/api/trades/${bigTrade}/receipt/correction`,
      { ...buyer, body: { unit_cents: 23000000,
        reason: "mis-keyed price" } })).status, 403);
    assert.equal((await call(env, "POST",
      `/api/trades/${bigTrade}/receipt/correction`,
      { ...admin, body: { unit_cents: 23000000 } })).status, 422);
    const corr = await call(env, "POST",
      `/api/trades/${bigTrade}/receipt/correction`,
      { ...admin, body: { unit_cents: 23000000,
        reason: "mis-keyed price" } });
    assert.equal(corr.status, 201, JSON.stringify(corr.body));
    assert.equal(corr.body.receipt.receipt_kind, "correction");
    assert.equal(corr.body.receipt.supersedes_receipt_id,
      "rcpt-" + bigTrade);
    assert.equal(corr.body.receipt.unit_cents, 23000000);
    assert.equal(corr.body.receipt.total_cents, 115000000);
    // Original immutable and still in the chain.
    const chain = await call(env, "GET",
      `/api/trades/${bigTrade}/receipt`, buyer);
    assert.equal(chain.body.chain.length, 2);
    assert.equal(chain.body.chain[0].unit_cents, 30000000);
    assert.equal(chain.body.receipt.unit_cents, 23000000);
    // Mark now reads the correction head: cumulative 1,2,3,8 -> 23M.
    mkt = await call(env, "GET", "/api/market");
    assert.equal(mkt.body.settledMark.mark_cents, 23000000);
    assert.equal(mkt.body.settledMark.n, 4);
    assert.equal(mkt.body.settledMark.max_cents, null); // n=4 spread suppressed
  });

test("backfill: pre-receipt settled trade gets one receipt, cited = 56",
  async () => {
    const env = makeEnv();
    // Settled trade with no receipt, inserted before first API call
    // (simulates a database bootstrapped before receipts existed).
    const settledAt = new Date().toISOString();
    const sql = env.DB._sqlite;
    sql.prepare(
      "INSERT INTO trades (id, rfq_id, quote_id, buyer_id, dealer_id, " +
      "unit_cents, quantity, total_cents, status, created_at, " +
      "settled_at) VALUES ('trade-legacy', 'rfq-sample-1', " +
      "'quote-sample-b', 'buyer-1', 'dealer-b', 21300000, 4, " +
      "85200000, 'settled', ?, ?)").run(settledAt, settledAt);
    sql.prepare(
      "DELETE FROM market_observations WHERE observed_date = " +
      "'2026-12-27'").run(); // simulate pre-top-up database (38 rows)
    assert.equal(sql.prepare(
      "SELECT COUNT(*) AS n FROM market_observations " +
      "WHERE kind = 'cited'").get().n, 38); // pre-top-up; API adds 18

    const mkt = await call(env, "GET", "/api/market");
    assert.equal(mkt.body.observations.length, 56);
    assert.ok(mkt.body.observations.every((o) => o.source &&
      o.source_url && o.observed_date && o.accessed_date));
    const sources = new Set(mkt.body.observations.map((o) => o.source));
    assert.deepEqual([...sources].sort(),
      ["American Compute", "FastGPU", "gpucompare.com"]);
    // Backfilled receipt lands in the Sample lane (sample RFQ).
    assert.equal(mkt.body.sampleSettledMark.n, 1);
    assert.equal(sql.prepare(
      "SELECT COUNT(*) AS n FROM receipts").get().n, 1);
    const row = sql.prepare("SELECT * FROM receipts").get();
    assert.equal(row.id, "rcpt-trade-legacy");
    assert.equal(row.is_sample, 1);
    assert.match(row.content_hash, /^[0-9a-f]{64}$/);
    // Rerun is a no-op (no duplicate receipt, cited stays 56).
    const again = await call(env, "GET", "/api/market");
    assert.equal(again.body.observations.length, 56);
    assert.equal(sql.prepare(
      "SELECT COUNT(*) AS n FROM receipts").get().n, 1);
  });
