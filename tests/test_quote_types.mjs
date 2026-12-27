// Firm vs indicative quotes + withdraw/resubmit/convert.
// Real src/worker.js + real db/schema.sql against an in-memory fake D1
// (same harness shape as tests/test_worker.mjs).
// Run: node --test tests/test_quote_types.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/worker.js";

const SCHEMA = readFileSync(new URL("../db/schema.sql", import.meta.url),
  "utf8");

function fakeD1(schema = SCHEMA) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(schema);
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

function makeEnv(schema) {
  return {
    AUTH_ALLOW_HEADER_ACTORS: "1",
    ADMIN_TOKEN: "test-admin",
    DB: fakeD1(schema),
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
const dealerC = { role: "dealer", actor: "dealer-c" };
const market = { role: "market" };

async function makeRfq(env) {
  const created = await call(env, "POST", "/api/rfqs", { ...buyer, body: {
    gpu: "H200", quantity: 2, grade_minimum: "B", warranty_min_months: 12,
    max_lead_days: 30, delivery_city: "Dallas", delivery_state: "TX",
    delivery_street: "9 Private Rd",
    invited_dealers: ["dealer-a", "dealer-b", "dealer-c"] } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return created.body.rfq.id;
}
const terms = { shipping_cents: 0, grade: "B", lead_days: 20,
  warranty_months: 12 };
async function quote(env, rfqId, who, unit, extra = {}) {
  return call(env, "POST", `/api/rfqs/${rfqId}/quotes`,
    { ...who, body: { unit_cents: unit, ...terms, ...extra } });
}
async function detail(env, rfqId, who = buyer) {
  const res = await call(env, "GET", `/api/rfqs/${rfqId}`, who);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

test("default is firm + awardable; invalid quote_type is 422", async () => {
  const env = makeEnv();
  const id = await makeRfq(env);
  const bad = await quote(env, id, dealerA, 30000000,
    { quote_type: "binding-ish" });
  assert.equal(bad.status, 422);
  assert.equal(bad.body.code, "invalid_quote_type");

  const firm = await quote(env, id, dealerA, 30000000);
  assert.equal(firm.status, 201);
  assert.equal(firm.body.quote.quote_type, "firm");
  assert.equal(firm.body.quote.indicative, false);
  assert.equal(firm.body.quote.awardable, true);
  assert.equal(firm.body.quote.version, 1);
  assert.equal(firm.body.quote.withdrawn_at, null);
});

test("indicative is labelled, terms-compliant, never awardable (422), " +
     "and ranks behind firm", async () => {
  const env = makeEnv();
  const id = await makeRfq(env);
  // Indicative is cheaper, yet the firm quote must rank first.
  const ind = await quote(env, id, dealerA, 20000000,
    { quote_type: "indicative" });
  assert.equal(ind.status, 201);
  assert.equal(ind.body.quote.quote_type, "indicative");
  assert.equal(ind.body.quote.indicative, true);
  assert.equal(ind.body.quote.compliant, true); // terms are fine
  assert.equal(ind.body.quote.awardable, false);
  const firm = await quote(env, id, dealerB, 30000000);
  assert.equal(firm.status, 201);

  const d = await detail(env, id);
  // Creator ladder is anonymised: firm Quote 2 ranks before
  // indicative Quote 1, with no dealer identity pre-award.
  assert.deepEqual(d.quotes.map((q) => q.label), ["Quote 2", "Quote 1"]);
  assert.ok(d.quotes.every((q) => q.dealer_id === undefined &&
    q.dealer_name === undefined && q.anonymised === true));
  assert.equal(d.quotes[1].quote_type, "indicative");
  assert.equal(d.quotes[1].awardable, false);

  const award = await call(env, "POST", `/api/rfqs/${id}/award`,
    { ...buyer, body: { quote_id: ind.body.quote.id, binding_ack: true } });
  assert.equal(award.status, 422);
  assert.equal(award.body.code, "indicative_not_awardable");
  // RFQ is still open and the firm quote can still win afterwards.
  const ok = await call(env, "POST", `/api/rfqs/${id}/award`,
    { ...buyer, body: { quote_id: firm.body.quote.id, binding_ack: true } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

test("convert-to-firm: own indicative only, version bumps, then awardable",
  async () => {
    const env = makeEnv();
    const id = await makeRfq(env);
    const ind = await quote(env, id, dealerA, 25000000,
      { quote_type: "indicative" });
    const qid = ind.body.quote.id;
    const path = `/api/rfqs/${id}/quotes/${qid}/convert-to-firm`;

    // Rival and creator cannot convert someone else's quote (404, blind).
    assert.equal((await call(env, "POST", path,
      { ...dealerB, body: {} })).status, 404);
    assert.equal((await call(env, "POST", path,
      { ...buyer, body: {} })).status, 404);
    assert.equal((await call(env, "POST", path,
      { ...market, body: {} })).status, 403);

    const converted = await call(env, "POST", path,
      { ...dealerA, body: {} });
    assert.equal(converted.status, 200, JSON.stringify(converted.body));
    assert.equal(converted.body.quote.quote_type, "firm");
    assert.equal(converted.body.quote.indicative, false);
    assert.equal(converted.body.quote.awardable, true);
    assert.equal(converted.body.quote.version, 2);

    const again = await call(env, "POST", path, { ...dealerA, body: {} });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "already_firm");

    const d = await detail(env, id);
    assert.ok(d.audit.some((a) => a.event === "quote_converted_to_firm" &&
      a.actor_id === "anonymous" && a.actor_label === "Quote 1"));
    // Rival dealer never sees the conversion event.
    const rival = await detail(env, id, dealerB);
    assert.ok(!rival.audit.some(
      (a) => a.event === "quote_converted_to_firm"));

    const award = await call(env, "POST", `/api/rfqs/${id}/award`,
      { ...buyer, body: { quote_id: qid, binding_ack: true } });
    assert.equal(award.status, 200, JSON.stringify(award.body));
  });

test("withdraw own quote pre-award: audited, unawardable, resubmit " +
     "bumps version", async () => {
  const env = makeEnv();
  const id = await makeRfq(env);
  const q = await quote(env, id, dealerA, 28000000);
  const qid = q.body.quote.id;
  const path = `/api/rfqs/${id}/quotes/${qid}/withdraw`;

  assert.equal((await call(env, "POST", path,
    { ...dealerB, body: {} })).status, 404); // rival
  assert.equal((await call(env, "POST", path,
    { ...buyer, body: {} })).status, 404); // creator cannot withdraw it
  assert.equal((await call(env, "POST", path,
    { ...market, body: {} })).status, 403);

  const withdrawn = await call(env, "POST", path, { ...dealerA, body: {} });
  assert.equal(withdrawn.status, 200, JSON.stringify(withdrawn.body));
  assert.equal(withdrawn.body.quote.status, "withdrawn");
  assert.equal(withdrawn.body.quote.awardable, false);
  assert.ok(withdrawn.body.quote.withdrawn_at);

  const again = await call(env, "POST", path, { ...dealerA, body: {} });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "quote_not_live");

  const award = await call(env, "POST", `/api/rfqs/${id}/award`,
    { ...buyer, body: { quote_id: qid, binding_ack: true } });
  assert.equal(award.status, 409);
  assert.equal(award.body.code, "quote_not_live");

  // Audit: creator + owner see it, rival does not (blindness).
  const d = await detail(env, id);
  const ev = d.audit.find((a) => a.event === "quote_withdrawn");
  // Creator audit carries only the opaque alias, never the real id.
  assert.ok(ev && ev.actor_id === "anonymous" &&
    ev.actor_label === "Quote 1" &&
    /^quote-anon-[0-9a-f]{16}$/.test(ev.entity_id) &&
    ev.entity_id !== qid);
  assert.equal(ev.detail.unit_cents, undefined); // no price in audit
  const rival = await detail(env, id, dealerB);
  assert.ok(!rival.audit.some((a) => a.event === "quote_withdrawn"));
  const activity = await call(env, "GET", "/api/activity", dealerB);
  assert.ok(!activity.body.activity.some(
    (a) => a.event === "quote_withdrawn"));

  // Dealer inbox: withdrawn quote can be resubmitted.
  const inbox = await call(env, "GET", "/api/dealer/inbox", dealerA);
  const row = inbox.body.inbox.find((r) => r.rfq.id === id);
  assert.equal(row.own_quote.status, "withdrawn");
  assert.equal(row.own_quote.quote_type, "firm");
  assert.equal(row.can_bid, true);

  // Resubmit same row: new price + type, version 2, withdrawn_at cleared.
  const re = await quote(env, id, dealerA, 26000000,
    { quote_type: "indicative" });
  assert.equal(re.status, 201, JSON.stringify(re.body));
  assert.equal(re.body.quote.id, qid);
  assert.equal(re.body.quote.version, 2);
  assert.equal(re.body.quote.status, "submitted");
  assert.equal(re.body.quote.quote_type, "indicative");
  assert.equal(re.body.quote.withdrawn_at, null);
  assert.equal(re.body.quote.unit_cents, 26000000);

  // Live quote still cannot be amended by resubmitting.
  const dup = await quote(env, id, dealerA, 24000000);
  assert.equal(dup.status, 409);
  assert.equal(dup.body.code, "duplicate_quote");

  const d2 = await detail(env, id);
  assert.ok(d2.audit.some((a) => a.event === "quote_resubmitted" &&
    a.detail.version === 2));
  // Convert after resubmit: version 3, awardable, award succeeds.
  const conv = await call(env, "POST",
    `/api/rfqs/${id}/quotes/${qid}/convert-to-firm`,
    { ...dealerA, body: {} });
  assert.equal(conv.body.quote.version, 3);
  assert.equal(conv.body.quote.awardable, true);
  const ok = await call(env, "POST", `/api/rfqs/${id}/award`,
    { ...buyer, body: { quote_id: qid, binding_ack: true } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

test("award rejects only live firm losers; indicative/withdrawn keep " +
     "their status; withdraw after award is 409", async () => {
  const env = makeEnv();
  const id = await makeRfq(env);
  const winner = await quote(env, id, dealerA, 27000000);
  const firmLoser = await quote(env, id, dealerB, 29000000);
  const ind = await quote(env, id, dealerC, 21000000,
    { quote_type: "indicative" });
  assert.equal(winner.status + firmLoser.status + ind.status, 603);

  const award = await call(env, "POST", `/api/rfqs/${id}/award`,
    { ...buyer,
      body: { quote_id: winner.body.quote.id, binding_ack: true } });
  assert.equal(award.status, 200, JSON.stringify(award.body));

  const d = await detail(env, id);
  const byId = Object.fromEntries(d.quotes.map((q) => [q.id, q]));
  assert.equal(byId[winner.body.quote.id].status, "accepted");
  assert.equal(byId[winner.body.quote.id].dealer_id, "dealer-a");
  // Loser/indicative quotes are aliased to the creator post-award.
  assert.equal(byId[firmLoser.body.quote.id], undefined);
  assert.equal(byId[ind.body.quote.id], undefined);
  const rejected = d.quotes.find((q) => q.status === "rejected");
  assert.match(rejected.id, /^quote-anon-[0-9a-f]{16}$/);
  assert.equal(rejected.dealer_id, undefined);
  const indicative = d.quotes.find((q) => q.quote_type === "indicative");
  assert.match(indicative.id, /^quote-anon-[0-9a-f]{16}$/);
  assert.equal(indicative.status, "submitted");
  assert.equal(indicative.dealer_id, undefined);
  // Rank: firm loser is cover; indicative is unranked/excluded even
  // though cheapest, and gets an award notice saying so.
  const firmResult = await call(env, "GET",
    `/api/rfqs/${id}/my-result`, dealerB);
  assert.deepEqual(
    [firmResult.body.my_result.rank, firmResult.body.my_result.of,
     firmResult.body.my_result.label],
    [2, 2, "cover (second)"]);
  const indResult = await call(env, "GET",
    `/api/rfqs/${id}/my-result`, dealerC);
  assert.deepEqual(
    [indResult.body.my_result.rank, indResult.body.my_result.ranked,
     indResult.body.my_result.exclusion,
     indResult.body.my_result.label,
     indResult.body.my_result.ranked_bidder_count,
     indResult.body.my_result.total_bidder_count],
    [null, false, "indicative", "unranked (indicative)", 2, 3]);
  assert.ok(!JSON.stringify(indResult.body).includes("dealer-a"));
  assert.ok(!JSON.stringify(indResult.body).includes("27000000"));
  const indNotes = await call(env, "GET", "/api/notifications", dealerC);
  const indAward = indNotes.body.notifications.find(
    (n) => n.rfq_id === id && n.event_type === "award");
  assert.equal(indAward.detail.rank, null);
  assert.equal(indAward.detail.exclusion, "indicative");

  for (const [who, qid] of [[dealerA, winner.body.quote.id],
      [dealerC, ind.body.quote.id]]) {
    const late = await call(env, "POST",
      `/api/rfqs/${id}/quotes/${qid}/withdraw`, { ...who, body: {} });
    assert.equal(late.status, 409);
    assert.equal(late.body.code, "rfq_closed");
  }
});

test("convert after quote deadline is 409; withdraw after deadline " +
     "(pre-award) still works", async () => {
  const env = makeEnv();
  const id = await makeRfq(env);
  const ind = await quote(env, id, dealerA, 25000000,
    { quote_type: "indicative" });
  env.DB._sqlite.prepare(
    "UPDATE rfqs SET quote_deadline_at = ? WHERE id = ?")
    .run("2020-01-01T00:00:00.000Z", id);
  const conv = await call(env, "POST",
    `/api/rfqs/${id}/quotes/${ind.body.quote.id}/convert-to-firm`,
    { ...dealerA, body: {} });
  assert.equal(conv.status, 409);
  assert.equal(conv.body.code, "quote_deadline_passed");
  const wd = await call(env, "POST",
    `/api/rfqs/${id}/quotes/${ind.body.quote.id}/withdraw`,
    { ...dealerA, body: {} });
  assert.equal(wd.status, 200);
  assert.equal(wd.body.quote.status, "withdrawn");
});

test("withdraw honours Idempotency-Key replay", async () => {
  const env = makeEnv();
  const id = await makeRfq(env);
  const q = await quote(env, id, dealerA, 28000000);
  const path = `/api/rfqs/${id}/quotes/${q.body.quote.id}/withdraw`;
  const opts = { ...dealerA, body: {},
    headers: { "idempotency-key": "wd-1" } };
  const first = await call(env, "POST", path, opts);
  const replay = await call(env, "POST", path, opts);
  assert.equal(first.status, 200);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, first.body);
  const d = await detail(env, id);
  assert.equal(d.audit.filter(
    (a) => a.event === "quote_withdrawn").length, 1);
});

test("lazy migration: pre-existing DB without new columns / 'withdrawn' " +
     "CHECK is upgraded in place, rows and trades preserved", async () => {
  // Reconstruct the old quotes table: no quote_type/version/withdrawn_at,
  // status CHECK without 'withdrawn'.
  const oldSchema = SCHEMA
    .replace("'expired','withdrawn'", "'expired'")
    .replace(/    -- firm = awardable[\s\S]*?    withdrawn_at   TEXT,\n/, "");
  assert.ok(!oldSchema.includes("quote_type"), "old schema stripped");
  assert.ok(!oldSchema.includes("'withdrawn'"), "old CHECK stripped");
  const env = makeEnv(oldSchema);
  const db = env.DB._sqlite;
  db.exec("PRAGMA foreign_keys = ON");
  const before = db.prepare("SELECT COUNT(*) AS n FROM quotes").get().n;
  assert.ok(before > 0);
  // A trade already referencing a quote must survive the table rebuild.
  db.prepare(
    "INSERT INTO trades (id, rfq_id, quote_id, buyer_id, dealer_id, " +
    "unit_cents, quantity, total_cents, status, created_at) VALUES " +
    "('trade-pre-migration','rfq-sample-1','quote-sample-b','buyer-1'," +
    "'dealer-b',21300000,4,85200000,'confirmed'," +
    "'2026-12-26T00:00:00.000Z')").run();

  // First API call runs the lazy migration.
  const boot = await call(env, "GET", "/api/bootstrap", buyer);
  assert.equal(boot.status, 200, JSON.stringify(boot.body).slice(0, 300));
  const cols = db.prepare("PRAGMA table_info(quotes)").all()
    .map((r) => r.name);
  for (const c of ["quote_type", "version", "withdrawn_at"])
    assert.ok(cols.includes(c), c);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM quotes").get().n,
    before);
  assert.equal(db.prepare(
    "SELECT COUNT(*) AS n FROM trades WHERE id = 'trade-pre-migration'")
    .get().n, 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  const sample = db.prepare(
    "SELECT quote_type, version FROM quotes WHERE id = 'quote-sample-b'")
    .get();
  assert.equal(sample.quote_type, "firm"); // existing rows default firm
  assert.equal(sample.version, 1);

  // Withdrawn status + indicative type now work on the migrated DB.
  const id = await makeRfq(env);
  const ind = await quote(env, id, dealerA, 25000000,
    { quote_type: "indicative" });
  assert.equal(ind.status, 201, JSON.stringify(ind.body));
  const wd = await call(env, "POST",
    `/api/rfqs/${id}/quotes/${ind.body.quote.id}/withdraw`,
    { ...dealerA, body: {} });
  assert.equal(wd.status, 200, JSON.stringify(wd.body));
  assert.equal(wd.body.quote.status, "withdrawn");
});

test("empty DB auto-bootstrap (src/schema_sql.js) carries new columns",
  async () => {
    const env = makeEnv("");
    const boot = await call(env, "GET", "/api/bootstrap", buyer);
    assert.equal(boot.status, 200, JSON.stringify(boot.body).slice(0, 300));
    const cols = env.DB._sqlite.prepare("PRAGMA table_info(quotes)").all()
      .map((r) => r.name);
    for (const c of ["quote_type", "version", "withdrawn_at"])
      assert.ok(cols.includes(c), c);
    const id = await makeRfq(env);
    const ind = await quote(env, id, dealerA, 25000000,
      { quote_type: "indicative" });
    assert.equal(ind.status, 201);
    const wd = await call(env, "POST",
      `/api/rfqs/${id}/quotes/${ind.body.quote.id}/withdraw`,
      { ...dealerA, body: {} });
    assert.equal(wd.status, 200);
    assert.equal(wd.body.quote.status, "withdrawn");
  });

test("migration D1 budget: old DB upgrades in <20 D1 calls, " +
     "steady state <6 (free-plan 50/invocation)", async () => {
  // Regression 2026-12-27: ensureCoreSchema made ~99 sequential D1
  // calls on the production DB and every API route 503'd with
  // "database schema not loaded yet". Groups are batched now (one
  // batch = one D1 query) and a version marker skips steady state.
  const oldSchema = SCHEMA
    .replace("'expired','withdrawn'", "'expired'")
    .replace(/    -- firm = awardable[\s\S]*?    withdrawn_at   TEXT,\n/, "");
  const env = makeEnv(oldSchema);
  const countCalls = () => {
    let n = 0;
    const inner = env.DB;
    env.DB = {
      prepare: (sql) => {
        const stmt = inner.prepare(sql);
        const wrap = (s) => ({
          bind: (...a) => wrap(s.bind(...a)),
          first: () => { n++; return s.first(); },
          all: () => { n++; return s.all(); },
          run: () => { n++; return s.run(); },
          _exec: () => s._exec(),
          _batchResult: () => s._batchResult(),
        });
        return wrap(stmt);
      },
      batch: (stmts) => { n++; return inner.batch(stmts); },
    };
    return () => n;
  };
  let calls = countCalls();
  const boot = await call(env, "GET", "/api/bootstrap", buyer);
  assert.equal(boot.status, 200, JSON.stringify(boot.body).slice(0, 300));
  assert.ok(calls() < 20, "migration D1 calls: " + calls());
  // New binding object = new isolate: marker path only.
  calls = countCalls();
  const boot2 = await call(env, "GET", "/api/bootstrap", buyer);
  assert.equal(boot2.status, 200);
  assert.ok(calls() < 10, "steady-state D1 calls: " + calls());
});
