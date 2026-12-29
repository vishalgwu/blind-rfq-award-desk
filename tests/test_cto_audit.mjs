// Fresh CTO audit regressions (v1.2.5): sample-1 binding-trade
// invariant across Buyer/Dealer/Owner, loser Activity blindness,
// seeded audit completeness, sample deadline roll on cold start,
// owner System epoch/sessions, and frontend stale-route guards.
// Sample passwords stay plain/prefilled by design.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/worker.js";
import { redactPii } from "../src/intake.js";

const SCHEMA = readFileSync(new URL("../db/schema.sql", import.meta.url),
  "utf8");
function fakeD1(sqlite) {
  if (!sqlite) {
    sqlite = new DatabaseSync(":memory:");
    sqlite.exec(SCHEMA);
  }
  const wrap = (sql, binds = []) => ({
    bind: (...a) => wrap(sql, a),
    async first() { const r = sqlite.prepare(sql).get(...binds);
      return r === undefined ? null : { ...r }; },
    async all() { return { results: sqlite.prepare(sql).all(...binds)
      .map((r) => ({ ...r })) }; },
    async run() { const i = sqlite.prepare(sql).run(...binds);
      return { success: true, meta: { changes: Number(i.changes),
        last_row_id: Number(i.lastInsertRowid) } }; },
    _exec() { return sqlite.prepare(sql).run(...binds); },
    _batchResult() {
      if (/^\s*(select|with)\b/i.test(sql))
        return { success: true,
          results: sqlite.prepare(sql).all(...binds)
            .map((r) => ({ ...r })), meta: { changes: 0 } };
      const i = this._exec();
      return { success: true, results: [],
        meta: { changes: Number(i.changes) } };
    },
  });
  return { prepare: (sql) => wrap(sql), _sqlite: sqlite,
    async batch(stmts) { sqlite.exec("BEGIN");
      try { const out = stmts.map((s) => s._batchResult());
        sqlite.exec("COMMIT"); return out;
      } catch (e) { sqlite.exec("ROLLBACK"); throw e; } } };
}
const makeEnv = (db) => ({ DB: db || fakeD1(),
  AUTH_ALLOW_HEADER_ACTORS: "1",
  ASSETS: { fetch: async () => new Response("static",
    { status: 200 }) } });
async function call(env, method, path, { role, actor, body,
    headers = {} } = {}) {
  const h = { ...headers };
  if (role) h["x-role"] = role;
  if (actor) h["x-actor"] = actor;
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await worker.fetch(new Request("http://test" + path,
    { method, headers: h,
      body: body === undefined ? undefined : JSON.stringify(body) }),
    env);
  const text = await res.text();
  let parsed = null; try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, body: parsed, text };
}
const buyer = { role: "buyer", actor: "buyer-1" };
const dealerA = { role: "dealer", actor: "dealer-a" };
const dealerB = { role: "dealer", actor: "dealer-b" };
const RFQ = "/api/rfqs/rfq-sample-1";

test("sample-1 invariant: buyer/dealerB/owner/bootstrap agree", async () => {
  const env = makeEnv();
  const award = await call(env, "POST", RFQ + "/award",
    { ...buyer, body: { quote_id: "quote-sample-b",
      binding_ack: true } });
  assert.equal(award.status, 200, award.text);
  for (const who of [buyer, dealerB]) {
    const d = await call(env, "GET", RFQ, who);
    assert.equal(d.body.rfq.id, "rfq-sample-1");
    assert.equal(d.body.trade.rfq_id, "rfq-sample-1");
    assert.equal(d.body.trade.quote_id, "quote-sample-b");
    assert.equal(d.body.trade.winner_id, "dealer-b");
    assert.equal(d.body.trade.unit_cents, 21300000);
    assert.equal(d.body.trade.quantity, 4);
    assert.equal(d.body.trade.total_cents, 85200000);
    const accepted = d.body.quotes.find(
      (q) => q.status === "accepted");
    assert.equal(accepted.id, "quote-sample-b");
    assert.equal(accepted.landed_total_cents,
      d.body.trade.total_cents);
  }
  const boot = await call(env, "GET", "/api/bootstrap", buyer);
  const detail = (boot.body.details || []).find(
    (d) => d.rfq.id === "rfq-sample-1");
  if (detail && detail.trade) {
    assert.equal(detail.trade.winner_id, "dealer-b");
    assert.equal(detail.trade.total_cents, 85200000);
  } else {
    // Bootstrap details are open-board scoped; awarded sample-1
    // must still not appear with a different winner anywhere.
    assert.ok(!JSON.stringify(boot.body).includes("19100000"),
      "bootstrap crossed with another trade");
  }
  // Owner view of the same trade.
  const login = await call(env, "POST", "/api/auth/login",
    { body: { email: "owner@awarddesk.example",
      password: "Owner-Sample-2026!" } });
  assert.equal(login.status, 200, login.text);
  const trades = await call(env, "GET", "/api/owner/trades",
    { headers: { authorization:
      "Bearer " + login.body.session_token } });
  const t = trades.body.trades.find(
    (x) => x.rfq_id === "rfq-sample-1");
  assert.ok(t);
  assert.equal(t.dealer_id, "dealer-b");
  assert.equal(t.unit_cents, 21300000);
  assert.equal(t.total_cents, 85200000);
});

test("loser activity/detail never deanonymise creator/winner", async () => {
  const env = makeEnv();
  await call(env, "POST", RFQ + "/award",
    { ...buyer, body: { quote_id: "quote-sample-b",
      binding_ack: true } });
  const act = await call(env, "GET", "/api/activity", dealerA);
  assert.equal(act.status, 200, act.text);
  const mine = (act.body.activity || []).filter(
    (e) => e.rfq_id === "rfq-sample-1");
  const blob = JSON.stringify(mine);
  for (const leak of ["dealer-b", "Meridian", "buyer-1",
      "Northwind", "quote_accepted", "rfq_awarded", "85200000",
      "21300000"])
    assert.ok(!blob.includes(leak), "activity leak: " + leak);
  const detail = await call(env, "GET", RFQ, dealerA);
  const dblob = JSON.stringify(detail.body.audit || []);
  for (const leak of ["Meridian", "Northwind", "85200000"])
    assert.ok(!dblob.includes(leak), "detail audit leak: " + leak);
});

test("seeded sample quotes/RFQs all have audit rows, no dupes", async () => {
  const env = makeEnv();
  await call(env, "GET", "/api/health", buyer); // ensure/migration
  const db = env.DB._sqlite;
  const missingQ = db.prepare(
    "SELECT COUNT(*) n FROM quotes q WHERE q.is_sample = 1 AND " +
    "NOT EXISTS (SELECT 1 FROM audit_events a WHERE " +
    "a.entity_type='quote' AND a.entity_id=q.id AND " +
    "a.event='quote_submitted')").get().n;
  assert.equal(missingQ, 0);
  const missingR = db.prepare(
    "SELECT COUNT(*) n FROM rfqs r WHERE r.is_sample = 1 AND " +
    "NOT EXISTS (SELECT 1 FROM audit_events a WHERE " +
    "a.rfq_id=r.id AND a.event='rfq_created')").get().n;
  assert.equal(missingR, 0);
  const dupes = db.prepare(
    "SELECT COUNT(*) n FROM (SELECT entity_id FROM audit_events " +
    "WHERE event='quote_submitted' GROUP BY entity_id " +
    "HAVING COUNT(*) > 1)").get().n;
  assert.equal(dupes, 0);
});

test("open sample deadline rolls on cold start, real RFQ untouched",
  async () => {
    const env = makeEnv();
    await call(env, "GET", "/api/health", buyer);
    const db = env.DB._sqlite;
    db.prepare("UPDATE rfqs SET quote_deadline_at = " +
      "'2020-01-01T00:00:00.000Z' WHERE id = " +
      "'rfq-sample-sell-1'").run();
    // Cold start: new db object over same sqlite, marker current.
    const env2 = makeEnv(fakeD1(db));
    const d = await call(env2, "GET",
      "/api/rfqs/rfq-sample-sell-1", dealerA);
    assert.equal(d.status, 200, d.text);
    assert.equal(d.body.rfq.status, "open");
    assert.equal(d.body.rfq.quote_deadline_passed, false);
    assert.ok(Date.parse(d.body.rfq.quote_deadline_at) > Date.now());
  });

test("owner health: no epoch, sessions split, table counts", async () => {
  const env = makeEnv();
  const login = await call(env, "POST", "/api/auth/login",
    { body: { email: "owner@awarddesk.example",
      password: "Owner-Sample-2026!" } });
  const h = await call(env, "GET", "/api/owner/health",
    { headers: { authorization:
      "Bearer " + login.body.session_token } });
  assert.equal(h.status, 200, h.text);
  assert.ok(Date.parse(h.body.started_at) > Date.parse("2026-01-01"),
    "started_at not epoch: " + h.body.started_at);
  assert.ok(h.body.uptime_seconds >= 0 &&
    h.body.uptime_seconds < 86400 * 365);
  assert.equal(h.body.counts.owner_sessions_active, 1);
  assert.equal(h.body.counts.sessions_active_total,
    h.body.counts.sessions_active + 1);
  assert.ok(h.body.counts.notifications > 0);
  assert.ok(h.body.counts.owner_users >= 1);
});

test("frontend guards: route stale, mismatch, filter, settings, ETA",
  () => {
    const web = readFileSync(new URL("../web/index.html",
      import.meta.url), "utf8");
    const owner = readFileSync(new URL("../owner/index.html",
      import.meta.url), "utf8");
    assert.match(web, /routeGeneration\+\+/);
    assert.match(web, /routeGen !== routeGeneration/);
    assert.match(web, /Data mismatch — not showing a binding trade/);
    assert.ok(web.includes(
      "'<option value=\"sell\">Sell</option></select></div>'"),
      "dealer Sell filter default removed");
    assert.match(web, /Log in as Buyer or Dealer to see your price collar/);
    assert.match(web, /Not set yet — add carrier \/ ETA below/);
    assert.match(owner, /t <= 0\) return "—"/);
    // Sample passwords stay plain/prefilled by design.
    assert.ok(web.includes("Buyer1-Sample-2026!"));
    assert.ok(owner.includes("Owner-Sample-2026!"));
  });

test("notification epoch repaired; owner tables object", async () => {
  const env = makeEnv();
  const db = env.DB._sqlite;
  db.prepare("UPDATE notifications SET created_at = " +
    "'1970-01-01T00:00:00.000Z', sent_at = " +
    "'1970-01-01T00:00:00.000Z' WHERE id = " +
    "(SELECT MIN(id) FROM notifications)").run();
  await call(env, "GET", "/api/health", buyer);
  const bad = db.prepare("SELECT COUNT(*) n FROM notifications " +
    "WHERE created_at < '2020-01-01' OR " +
    "(sent_at IS NOT NULL AND sent_at < '2020-01-01')").get().n;
  assert.equal(bad, 0);
  const login = await call(env, "POST", "/api/auth/login",
    { body: { email: "owner@awarddesk.example",
      password: "Owner-Sample-2026!" } });
  const h = await call(env, "GET", "/api/owner/health",
    { headers: { authorization:
      "Bearer " + login.body.session_token } });
  assert.ok(h.body.tables.notifications > 0);
  assert.equal(h.body.tables.owner_sessions, 1);
  assert.equal(h.body.tables.owner_users, 1);
  assert.equal(h.body.counts.notifications_pending, 0);
});

test("activity newest-first by event time, not backfill id", async () => {
  const env = makeEnv();
  await call(env, "GET", "/api/health", buyer); // ensure/backfill
  const db = env.DB._sqlite;
  const ins = db.prepare(
    "INSERT INTO audit_events (rfq_id, entity_type, entity_id, " +
    "actor_id, event, detail_json, created_at) VALUES " +
    "('rfq-sample-1','rfq','rfq-sample-1','buyer-1',?,'{}',?)");
  // Newer event first, then a backfilled older event with a
  // higher id — id order would interleave the dates.
  ins.run("rfq_deadline_extended", "2026-12-28T12:00:00.000Z");
  ins.run("rfq_deadline_extended", "2026-12-20T12:00:00.000Z");
  const act = await call(env, "GET", "/api/activity?limit=200", buyer);
  assert.equal(act.status, 200, act.text);
  const times = act.body.activity.map((a) => a.created_at);
  assert.deepEqual(times, [...times].sort().reverse(),
    "activity dates must be newest-first: " + times.join(","));
  // RFQ detail audit is chronological oldest-first.
  const detail = await call(env, "GET", RFQ, buyer);
  const dtimes = (detail.body.audit || []).map((a) => a.created_at);
  assert.deepEqual(dtimes, [...dtimes].sort());
  // Owner recent + audit pages: monotonic, cursor continues cleanly.
  const login = await call(env, "POST", "/api/auth/login",
    { body: { email: "owner@awarddesk.example",
      password: "Owner-Sample-2026!" } });
  const auth = { headers: { authorization:
    "Bearer " + login.body.session_token } };
  const overview = await call(env, "GET", "/api/owner/overview", auth);
  const rtimes = overview.body.recent_activity.map((a) => a.created_at);
  assert.deepEqual(rtimes, [...rtimes].sort().reverse());
  const page1 = await call(env, "GET",
    "/api/owner/audit?limit=10", auth);
  const page2 = await call(env, "GET",
    "/api/owner/audit?limit=10&before=" +
    encodeURIComponent(page1.body.next_before), auth);
  assert.equal(page2.status, 200, page2.text);
  const all = [...page1.body.audit, ...page2.body.audit];
  const atimes = all.map((a) => a.created_at);
  assert.deepEqual(atimes, [...atimes].sort().reverse());
  assert.equal(new Set(all.map((a) => a.id)).size, all.length,
    "cursor pages must not overlap");
  const web = readFileSync(new URL("../web/index.html",
    import.meta.url), "utf8");
  assert.match(web, /sortAuditNewest\(events\)/);
  assert.ok(web.includes("Buyer1-Sample-2026!"),
    "sample passwords stay plain/prefilled");
});

test("iban redaction: checksum + platform ids survive", () => {
  const real = redactPii("pay DE89 3704 0044 0532 0130 00 please");
  assert.ok(real.redacted.includes("[REDACTED:iban]"));
  const id = redactPii("quote for rfq-eba8f676d31b H200 grade B");
  assert.ok(id.redacted.includes("rfq-eba8f676d31b"), id.redacted);
});
