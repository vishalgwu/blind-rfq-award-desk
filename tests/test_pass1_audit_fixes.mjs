// Pass 0 + Pass 1 cleanup-audit fixes (v1.2.14): atomic settlement,
// conditional quote/award writes, intake/KYB race guards, SITE
// fail-closed, idempotency replay, bootstrap limits, cancel/expire.
// Sample logins stay public/prefilled by design.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/worker.js";

const SCHEMA = readFileSync(new URL("../db/schema.sql", import.meta.url),
  "utf8");
function fakeD1(existing) {
  const sqlite = existing || new DatabaseSync(":memory:");
  if (!existing) sqlite.exec(SCHEMA);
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
const makeEnv = (extra = {}) => ({ DB: fakeD1(),
  AUTH_ALLOW_HEADER_ACTORS: "1", ADMIN_TOKEN: "test-admin-token",
  ASSETS: { fetch: async () => new Response("static",
    { status: 200 }) }, ...extra });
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
  return { status: res.status, body: parsed, text,
    contentType: res.headers.get("content-type") || "" };
}
const buyer = { role: "buyer", actor: "buyer-1" };
const dealerA = { role: "dealer", actor: "dealer-a" };
const dealerB = { role: "dealer", actor: "dealer-b" };
async function ownerHeaders(env) {
  const r = await call(env, "POST", "/api/auth/login", { body: {
    email: "owner@awarddesk.example",
    password: "Owner-Sample-2026!" } });
  assert.equal(r.status, 200, r.text);
  return { authorization: "Bearer " + r.body.session_token };
}

const RFQ_BODY = { gpu: "H200", quantity: 2, grade_minimum: "B",
  warranty_min_months: 12, max_lead_days: 30, delivery_city: "Dallas",
  delivery_state: "TX", delivery_street: "9 Private Rd",
  invited_dealers: ["dealer-a", "dealer-b"] };
const QUOTE_BODY = { unit_cents: 30000000, shipping_cents: 0,
  grade: "REFURBISHED", lead_days: 20, warranty_months: 12 };
async function makeRfq(env, extra = {}) {
  const r = await call(env, "POST", "/api/rfqs",
    { ...buyer, body: { ...RFQ_BODY, ...extra } });
  assert.equal(r.status, 201, r.text);
  return r.body.rfq.id;
}
const count = (env, sql, ...b) =>
  env.DB._sqlite.prepare(sql).get(...b).n;

test("SITE typo fails closed everywhere; main/owner unchanged", async () => {
  for (const site of ["Main", " main", "prod"]) {
    const env = makeEnv({ SITE: site });
    for (const path of ["/api/health", "/api/rfqs",
        "/api/owner/health", "/api/auth/me"]) {
      const r = await call(env, "GET", path, buyer);
      assert.equal(r.status, 503, site + " " + path + " " + r.text);
      assert.equal(r.body.code, "site_not_configured");
    }
    const login = await call(env, "POST", "/api/auth/login",
      { body: { email: "x@example.com", password: "nope-nope" } });
    assert.equal(login.status, 503);
    const page = await worker.fetch(
      new Request("http://test/"), env);
    assert.equal(page.status, 503);
  }
  const main = makeEnv({ SITE: "main" });
  assert.equal((await call(main, "GET", "/api/health")).status, 200);
  assert.equal((await call(main, "GET", "/api/owner/health",
    buyer)).status, 404);
  const owner = makeEnv({ SITE: "owner" });
  assert.equal((await call(owner, "GET", "/api/health")).status, 200);
  assert.equal((await call(owner, "GET", "/api/rfqs", buyer)).status,
    404);
});

test("CI runs the full suite; every test file is in npm test", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml",
    import.meta.url), "utf8");
  assert.ok(ci.includes("npm test"));
  assert.ok(ci.includes("npm run schema:check"));
  const pkg = JSON.parse(readFileSync(
    new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(pkg.scripts.test.includes("test_pass1_audit_fixes.mjs"));
});

test("settlement batch failure rolls status back; retry succeeds; " +
  "idempotent replay", async () => {
  const env = makeEnv();
  const id = await makeRfq(env);
  const q = await call(env, "POST", "/api/rfqs/" + id + "/quotes",
    { ...dealerA, body: QUOTE_BODY });
  assert.equal(q.status, 201, q.text);
  const award = await call(env, "POST", "/api/rfqs/" + id + "/award",
    { ...buyer, body: { quote_id: q.body.quote.id,
      binding_ack: true } });
  assert.equal(award.status, 200, award.text);
  const tradeId = award.body.trade.id;
  // Inject a failure into the settlement batch: ledger insert aborts.
  env.DB._sqlite.exec(
    "CREATE TRIGGER fail_ledger BEFORE INSERT ON ledger_entries " +
    "WHEN NEW.memo = 'payment_secured' " +
    "BEGIN SELECT RAISE(ABORT, 'injected'); END");
  const failed = await call(env, "POST",
    "/api/trades/" + tradeId + "/transition",
    { ...buyer, body: { to: "payment_secured",
      payment_evidence: { reference: "wire-1" } } });
  assert.ok(failed.status >= 500, failed.text);
  const row = env.DB._sqlite.prepare(
    "SELECT status, payment_reference FROM trades WHERE id = ?")
    .get(tradeId);
  assert.equal(row.status, "confirmed",
    "status flip must roll back with the ledger");
  assert.equal(row.payment_reference, null);
  assert.equal(count(env,
    "SELECT COUNT(*) n FROM audit_events WHERE entity_id = ? " +
    "AND event = 'settlement_transition'", tradeId), 0);
  env.DB._sqlite.exec("DROP TRIGGER fail_ledger");
  const ok = await call(env, "POST",
    "/api/trades/" + tradeId + "/transition",
    { ...buyer, body: { to: "payment_secured",
      payment_evidence: { reference: "wire-1" } },
      headers: { "idempotency-key": "settle-1" } });
  assert.equal(ok.status, 200, ok.text);
  const replay = await call(env, "POST",
    "/api/trades/" + tradeId + "/transition",
    { ...buyer, body: { to: "payment_secured",
      payment_evidence: { reference: "wire-1" } },
      headers: { "idempotency-key": "settle-1" } });
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.body.trade.status, "payment_secured");
  assert.equal(count(env,
    "SELECT COUNT(*) n FROM ledger_entries WHERE trade_id = ? " +
    "AND memo = 'payment_secured'", tradeId), 2);
});

test("quote/award conditional writes: past expiry, deadline, cancel, " +
  "expire, extend revival", async () => {
  const env = makeEnv();
  const id = await makeRfq(env);
  const past = await call(env, "POST", "/api/rfqs/" + id + "/quotes",
    { ...dealerA, body: { ...QUOTE_BODY,
      expires_at: "2020-01-01T00:00:00.000Z" } });
  assert.equal(past.status, 422);
  assert.equal(past.body.code, "invalid_expires_at");
  const q = await call(env, "POST", "/api/rfqs/" + id + "/quotes",
    { ...dealerA, body: QUOTE_BODY });
  assert.equal(q.status, 201, q.text);
  // Past-deadline open RFQ cannot be awarded; read path expires it.
  env.DB._sqlite.prepare(
    "UPDATE rfqs SET quote_deadline_at = ? WHERE id = ?")
    .run("2020-01-01T00:00:00.000Z", id);
  const lateAward = await call(env, "POST",
    "/api/rfqs/" + id + "/award",
    { ...buyer, body: { quote_id: q.body.quote.id,
      binding_ack: true } });
  assert.equal(lateAward.status, 409, lateAward.text);
  const detail = await call(env, "GET", "/api/rfqs/" + id, buyer);
  assert.equal(detail.body.rfq.status, "expired");
  assert.equal(detail.body.quotes[0].status, "expired");
  // Creator revives by extending; quoting reopens.
  const future = new Date(Date.now() + 86400e3).toISOString();
  const ext = await call(env, "POST", "/api/rfqs/" + id + "/deadline",
    { ...buyer, body: { quote_deadline_at: future } });
  assert.equal(ext.status, 200, ext.text);
  assert.equal(ext.body.rfq.status, "open");
  // Cancel: non-creator 403, creator 200, then quote/award closed.
  const notCreator = await call(env, "POST",
    "/api/rfqs/" + id + "/cancel", { ...dealerA, body: {} });
  assert.equal(notCreator.status, 403);
  const cancelled = await call(env, "POST",
    "/api/rfqs/" + id + "/cancel", { ...buyer, body: {} });
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal(cancelled.body.rfq.status, "cancelled");
  const again = await call(env, "POST",
    "/api/rfqs/" + id + "/cancel", { ...buyer, body: {} });
  assert.equal(again.status, 409);
  const lateQuote = await call(env, "POST",
    "/api/rfqs/" + id + "/quotes", { ...dealerB, body: QUOTE_BODY });
  assert.equal(lateQuote.status, 409);
  const list = await call(env, "GET",
    "/api/rfqs?status=cancelled&limit=100", buyer);
  assert.ok(list.body.rfqs.some((x) => x.rfq.id === id));
  // GPU filter parity for non-NVIDIA lanes.
  const mi = await call(env, "GET", "/api/rfqs?gpu=MI300X&limit=100",
    buyer);
  assert.equal(mi.status, 200, mi.text);
});

test("RFQ create idempotency replay creates one RFQ + one notice set",
  async () => {
  const env = makeEnv();
  const opts = { ...buyer, body: RFQ_BODY,
    headers: { "idempotency-key": "create-1" } };
  const a = await call(env, "POST", "/api/rfqs", opts);
  const b = await call(env, "POST", "/api/rfqs", opts);
  assert.equal(a.status, 201, a.text);
  assert.equal(b.status, 201, b.text);
  assert.equal(b.body.rfq.id, a.body.rfq.id);
  assert.deepEqual(b.body.rfq.invited_dealers,
    ["dealer-a", "dealer-b"]);
  assert.equal(count(env,
    "SELECT COUNT(*) n FROM notifications WHERE rfq_id = ? " +
    "AND event_type = 'rfq_published'", a.body.rfq.id), 2);
});

test("bootstrap default limit 50 + has_more + audit cap 50", async () => {
  const env = makeEnv();
  await call(env, "GET", "/api/health", buyer);
  const s = env.DB._sqlite;
  for (let i = 0; i < 60; i++)
    s.prepare("INSERT INTO rfqs (id,buyer_id,side,gpu,quantity," +
      "grade_minimum,warranty_min_months,max_lead_days,delivery_city," +
      "delivery_state,delivery_street,status,is_sample,created_at," +
      "invited_dealers) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run("pass1-rfq-" + i, "buyer-1", "buy", "H100", 2, "C", 12, 45,
        "Austin", "TX", "1 St", "open", 1,
        "2026-12-26T00:00:00.000Z", '["dealer-a"]');
  for (let i = 0; i < 60; i++)
    s.prepare("INSERT INTO audit_events (rfq_id,entity_type," +
      "entity_id,actor_id,event,detail_json,created_at) " +
      "VALUES ('pass1-rfq-0','rfq','pass1-rfq-0','buyer-1'," +
      "'rfq_created','{}',?)")
      .run("2026-12-26T00:" + String(i).padStart(2, "0") +
        ":00.000Z");
  const boot = await call(env, "GET", "/api/bootstrap", buyer);
  assert.equal(boot.status, 200, boot.text);
  assert.equal(boot.body.rfqs.length, 50);
  assert.equal(boot.body.limit, 50);
  assert.equal(boot.body.has_more, true);
  assert.equal(boot.body.next_offset, 50);
  const page2 = await call(env, "GET",
    "/api/bootstrap?limit=50&offset=50", buyer);
  assert.ok(page2.body.rfqs.length >= 10);
  const ids = new Set(boot.body.rfqs.map((x) => x.rfq.id));
  assert.ok(page2.body.rfqs.every((x) => !ids.has(x.rfq.id)));
  const detail = await call(env, "GET", "/api/rfqs/pass1-rfq-0", buyer);
  assert.ok(detail.body.audit.length <= 50,
    "audit capped, got " + detail.body.audit.length);
});

test("KYB double decision: loser 409, no login for rejected", async () => {
  const env = makeEnv();
  const headers = await ownerHeaders(env);
  const apply = await call(env, "POST", "/api/participants/apply",
    { body: { org_name: "Pass1 Metals LLC", type: "dealer",
      region: "US-TX", contact_email: "ops@pass1metals.example" } });
  assert.equal(apply.status, 201, apply.text);
  const pid = apply.body.application.participant_id;
  const reject = await call(env, "POST",
    "/api/owner/participants/" + pid + "/reject",
    { headers, body: {} });
  assert.equal(reject.status, 200, reject.text);
  const approve = await call(env, "POST",
    "/api/owner/participants/" + pid + "/approve",
    { headers, body: {} });
  assert.equal(approve.status, 409, approve.text);
  assert.equal(count(env,
    "SELECT COUNT(*) n FROM users WHERE participant_id = ?", pid), 0);
  assert.equal(count(env,
    "SELECT COUNT(*) n FROM audit_events WHERE entity_id = ? " +
    "AND event = 'kyb_approved'", pid), 0);
});

test("intake confirm: indicative stays indicative, replay + stale " +
  "claim recovery, owner race guard", async () => {
  const env = makeEnv();
  const id = await makeRfq(env);
  const intake = await call(env, "POST", "/api/intake",
    { ...dealerA, body: { source_type: "text",
      content_text: "Quote for " + id + ": H200 USED, unit $300,000, " +
        "lead 20 days, warranty 12 months, indicative" } });
  assert.equal(intake.status, 201, intake.text);
  const intakeId = intake.body.id || intake.body.intake_id;
  // Force extracted fields to a known indicative quote.
  const row = env.DB._sqlite.prepare(
    "SELECT extraction_json FROM intake_submissions WHERE id = ?")
    .get(intakeId);
  const extraction = JSON.parse(row.extraction_json);
  extraction.kind = "quote";
  extraction.fields = { rfq_id: id, unit_cents: 30000000,
    shipping_cents: 0, grade: "USED", condition: "USED",
    quote_type: "indicative", lead_days: 20, warranty_months: 12 };
  env.DB._sqlite.prepare(
    "UPDATE intake_submissions SET extraction_json = ?, " +
    "status = 'confirming', confirm_claimed_at = ? WHERE id = ?")
    .run(JSON.stringify(extraction), "2020-01-01T00:00:00.000Z",
      intakeId);
  const confirm = await call(env, "POST",
    "/api/intake/" + intakeId + "/confirm",
    { ...dealerA, body: {},
      headers: { "idempotency-key": "intake-1" } });
  assert.equal(confirm.status, 201, confirm.text);
  assert.equal(confirm.body.entity.quote_type, "indicative");
  const replay = await call(env, "POST",
    "/api/intake/" + intakeId + "/confirm",
    { ...dealerA, body: {},
      headers: { "idempotency-key": "intake-1" } });
  assert.equal(replay.status, 201, replay.text);
  assert.equal(replay.body.entity.id, confirm.body.entity.id);
  assert.equal(count(env,
    "SELECT COUNT(*) n FROM quotes WHERE rfq_id = ? " +
    "AND dealer_id = 'dealer-a'", id), 1);
  // Owner edit/decision on confirmed intake: 409, nothing changes.
  const headers = await ownerHeaders(env);
  const edit = await call(env, "POST",
    "/api/owner/intake/" + intakeId + "/edit",
    { headers, body: { fields: { unit_cents: 1 } } });
  assert.equal(edit.status, 409, edit.text);
});

test("intake CSV *_cents columns are verbatim cents, shipping 0 kept",
  async () => {
  const env = makeEnv();
  const csv = "gpu,quantity,unit_cents,shipping_cents,grade," +
    "warranty_months,lead_days,state\n" +
    "H100,2,21300000,0,USED,12,30,TX";
  const r = await call(env, "POST", "/api/intake",
    { ...buyer, body: { source_type: "csv", content_text: csv } });
  assert.equal(r.status, 201, r.text);
  const fields = (r.body.extraction || {}).fields || r.body.fields || {};
  const item = (fields.items && fields.items[0]) || fields;
  assert.equal(item.unit_cents, 21300000, JSON.stringify(r.body));
  assert.equal(item.shipping_cents, 0);
});

test("owner audit has_more exact-multiple page", async () => {
  const env = makeEnv();
  const headers = await ownerHeaders(env);
  const total = count(env, "SELECT COUNT(*) n FROM audit_events");
  const page = await call(env, "GET",
    "/api/owner/audit?limit=" + total, { headers });
  assert.equal(page.status, 200, page.text);
  assert.equal(page.body.audit.length, total);
  assert.equal(page.body.has_more, false);
  assert.equal(page.body.next_before, null);
});

test("alias secret: empty stored value repaired and stable", async () => {
  const env = makeEnv();
  await call(env, "GET", "/api/health", buyer);
  env.DB._sqlite.prepare(
    "UPDATE system_secrets SET value = '' WHERE key = 'quote_alias'")
    .run();
  env.DB._sqlite.prepare(
    "DELETE FROM system_secrets WHERE key = 'core_schema_version'")
    .run();
  // Fresh env object over same DB simulates a new isolate.
  const env2 = { ...env, DB: fakeD1(env.DB._sqlite) };
  const r = await call(env2, "GET", "/api/rfqs/rfq-sample-1", buyer);
  assert.equal(r.status, 200, r.text);
  const stored = env.DB._sqlite.prepare(
    "SELECT value FROM system_secrets WHERE key = 'quote_alias'")
    .get();
  assert.ok(stored.value.length >= 32, "alias secret repaired");
});
