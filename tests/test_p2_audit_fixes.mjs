// Remaining P2 audit fixes: pagination, four-eyes, policies, intake parsing, idempotency hash, reset/webhook/watchlist/deadline/KYB/session guards.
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

test("agent actions: newest first, strict limit, cursor", async () => {
  const env = makeEnv();
  const agent = await call(env, "POST", "/api/agents", { ...buyer,
    body: { name: "A", surface: "cli", scopes: ["read"] } });
  assert.equal(agent.status, 201, agent.text);
  const uid = agent.body.agent.agent_uid;
  const ins = env.DB._sqlite.prepare(
    "INSERT INTO agent_actions (agent_uid, owner_id, action, " +
    "entity_type, entity_id, payload_hash, confidence, " +
    "threshold_decision, outcome, prev_hash, entry_hash, created_at) " +
    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)");
  for (let i = 1; i <= 3; i++)
    ins.run(uid, "buyer-1", "read:" + i, "rfq", "r" + i, "h", 1,
      "auto", "ok", "p" + i, "e" + i, "2026-12-29T00:00:0" + i + "Z");
  const page1 = await call(env, "GET",
    "/api/agents/" + uid + "/actions?limit=2", buyer);
  assert.equal(page1.status, 200, page1.text);
  assert.deepEqual(page1.body.actions.map((a) => a.action),
    ["read:3", "read:2"]);
  assert.equal(page1.body.has_more, true);
  const page2 = await call(env, "GET", "/api/agents/" + uid +
    "/actions?limit=2&before=" + page1.body.next_before, buyer);
  assert.deepEqual(page2.body.actions.map((a) => a.action),
    ["read:1", "agent:create"]);
  assert.equal(page2.body.has_more, false);
  assert.equal((await call(env, "GET",
    "/api/agents/" + uid + "/actions?limit=10abc", buyer)).status, 422);
});

test("webhook revoke is terminal; disable/enable still works", async () => {
  const env = makeEnv();
  const hook = await call(env, "POST", "/api/webhooks", { ...buyer,
    body: { name: "h", url: "https://example.com/hook",
      event_types: ["price_alert"] } });
  const id = hook.body.webhook.id;
  await call(env, "POST", "/api/webhooks/" + id + "/disable",
    { ...buyer, body: {} });
  const enabled = await call(env, "POST",
    "/api/webhooks/" + id + "/enable", { ...buyer, body: {} });
  assert.equal(enabled.body.webhook.status, "active");
  const revoked = await call(env, "POST",
    "/api/webhooks/" + id + "/revoke", { ...buyer, body: {} });
  assert.equal(revoked.body.webhook.status, "revoked");
  const revive = await call(env, "POST",
    "/api/webhooks/" + id + "/enable", { ...buyer, body: {} });
  assert.equal(revive.status, 409);
  assert.equal(revive.body.code, "webhook_revoked");
  assert.equal(env.DB._sqlite.prepare(
    "SELECT secret_hash FROM webhooks WHERE id = ?").get(id)
    .secret_hash, "");
});

test("watchlist quote alert uses landed price incl. shipping", async () => {
  const env = makeEnv();
  await call(env, "POST", "/api/watchlists", { ...buyer,
    body: { gpu: "H200", condition: "refurbished",
      max_price_cents: 30000000 } });
  const id = await makeRfq(env); // quantity 2
  // Unit at max but shipping pushes landed above max: no alert.
  const q1 = await call(env, "POST", "/api/rfqs/" + id + "/quotes",
    { ...dealerA, body: { ...QUOTE_BODY, shipping_cents: 2000000 } });
  assert.equal(q1.status, 201, q1.text);
  assert.equal(count(env, "SELECT COUNT(*) AS n FROM notifications " +
    "WHERE event_type = 'price_alert' AND detail_json LIKE " +
    "'%landed_unit_cents%'"), 0);
  // Landed at/below max: alert fires with landed figure.
  const q2 = await call(env, "POST", "/api/rfqs/" + id + "/quotes",
    { ...dealerB, body: { ...QUOTE_BODY, unit_cents: 29000000,
      shipping_cents: 2000000 } });
  assert.equal(q2.status, 201, q2.text);
  assert.equal(count(env, "SELECT COUNT(*) AS n FROM notifications " +
    "WHERE event_type = 'price_alert' AND detail_json LIKE " +
    "'%landed_unit_cents%'"), 1);
});

test("deadline extension cannot move backwards; null deadline 422",
  async () => {
    const env = makeEnv();
    const id = await makeRfq(env);
    const later = new Date(Date.now() + 10 * 86400e3).toISOString();
    const ext = await call(env, "POST",
      "/api/rfqs/" + id + "/deadline",
      { ...buyer, body: { quote_deadline_at: later } });
    assert.equal(ext.status, 200, ext.text);
    const earlier = new Date(Date.now() + 5 * 86400e3).toISOString();
    const back = await call(env, "POST",
      "/api/rfqs/" + id + "/deadline",
      { ...buyer, body: { quote_deadline_at: earlier } });
    assert.equal(back.status, 422);
    env.DB._sqlite.prepare(
      "UPDATE rfqs SET quote_deadline_at = NULL WHERE id = ?").run(id);
    const nul = await call(env, "POST",
      "/api/rfqs/" + id + "/deadline",
      { ...buyer, body: { quote_deadline_at: later } });
    assert.equal(nul.status, 422);
  });

test("idempotency request hash is SHA-256; conflict still 409", async () => {
  const env = makeEnv();
  const key = { "idempotency-key": "p2-key-1" };
  const first = await call(env, "POST", "/api/rfqs",
    { ...buyer, body: RFQ_BODY, headers: key });
  assert.equal(first.status, 201, first.text);
  const row = env.DB._sqlite.prepare(
    "SELECT request_hash FROM idempotency_keys").get();
  assert.match(row.request_hash, /^[0-9a-f]{64}$/);
  const replay = await call(env, "POST", "/api/rfqs",
    { ...buyer, body: RFQ_BODY, headers: key });
  assert.equal(replay.body.rfq.id, first.body.rfq.id);
  const conflict = await call(env, "POST", "/api/rfqs",
    { ...buyer, body: { ...RFQ_BODY, quantity: 3 }, headers: key });
  assert.equal(conflict.status, 409);
});

test("activity + owner list pagination reaches older rows", async () => {
  const env = makeEnv();
  await makeRfq(env);
  await makeRfq(env, { quantity: 3 });
  const p1 = await call(env, "GET", "/api/activity?limit=1", buyer);
  assert.equal(p1.status, 200, p1.text);
  assert.equal(p1.body.activity.length, 1);
  assert.equal(p1.body.has_more, true);
  const p2 = await call(env, "GET", "/api/activity?limit=1&before=" +
    encodeURIComponent(p1.body.next_before), buyer);
  assert.equal(p2.body.activity.length, 1);
  assert.notDeepEqual(p2.body.activity[0], p1.body.activity[0]);
  const headers = await ownerHeaders(env);
  const o1 = await call(env, "GET", "/api/owner/rfqs?limit=1",
    { headers });
  assert.equal(o1.body.has_more, true);
  assert.equal(o1.body.next_offset, 1);
  const o2 = await call(env, "GET",
    "/api/owner/rfqs?limit=1&offset=1", { headers });
  assert.notEqual(o2.body.rfqs[0].id, o1.body.rfqs[0].id);
  assert.equal((await call(env, "GET",
    "/api/owner/rfqs?offset=-1", { headers })).status, 422);
});

test("policy: strict status, draft activation, fail-closed load",
  async () => {
    const env = makeEnv();
    const admin = { "x-admin-token": "test-admin-token" };
    const bad = await call(env, "POST", "/api/policies",
      { ...buyer, headers: admin, body: { name: "mark_suppression",
        rule: { min_n: 5 }, status: "actve" } });
    assert.equal(bad.status, 422);
    const draft = await call(env, "POST", "/api/policies",
      { ...buyer, headers: admin, body: { name: "mark_suppression",
        rule: { min_n: 5 }, status: "draft" } });
    assert.equal(draft.status, 201, draft.text);
    assert.equal(draft.body.policy.status, "draft");
    const act = await call(env, "POST", "/api/policies/" +
      draft.body.policy.id + "/activate",
      { ...buyer, headers: admin, body: {} });
    assert.equal(act.status, 200, act.text);
    assert.equal(act.body.policy.status, "active");
    assert.equal(count(env, "SELECT COUNT(*) AS n FROM policies " +
      "WHERE name = 'mark_suppression' AND status = 'active'"), 1);
    const { loadActivePolicies } = await import("../src/policy.js");
    await assert.rejects(loadActivePolicies({ prepare: () => ({
      all: async () => { throw new Error("disk on fire"); } }) }),
      /disk on fire/);
    assert.deepEqual(await loadActivePolicies({ prepare: () => ({
      all: async () => { throw new Error("no such table: policies"); }
    }) }), []);
  });

test("intake CSV: strict ints, warranty_years, *_cents schema error",
  async () => {
    const env = makeEnv();
    const csv = "gpu,quantity,warranty_years,unit_cents,delivery_state\n" +
      "H100,-5,2,-100,TX";
    const r = await call(env, "POST", "/api/intake", { ...buyer,
      body: { source_type: "csv", intent: "rfq", content_text: csv } });
    assert.equal(r.status, 201, r.text);
    const fields = r.body.extraction.fields;
    assert.equal(fields.quantity, -5); // kept, range-checked, not 5
    assert.equal(fields.warranty_months, 24);
    assert.equal(fields.unit_cents, undefined);
    assert.ok(JSON.stringify(r.body).includes("quantity_out_of_range"));
    assert.ok(JSON.stringify(r.body)
      .includes("unit_cents_invalid") ||
      JSON.stringify(r.body).includes("unit_cents_column_invalid") ||
      JSON.stringify(r.body).includes("unit_cents_cents_column_invalid"));
    const junk = await call(env, "POST", "/api/intake", { ...buyer,
      body: { source_type: "csv", intent: "rfq",
        content_text: "gpu,quantity,warranty_months,delivery_state\n" +
          "H100,2,2 years,TX" } });
    assert.equal(junk.body.extraction.fields.warranty_months, undefined);
  });

test("four-eyes: expired approval cannot be decided", async () => {
  const env = makeEnv();
  const id = await makeRfq(env);
  const q = await call(env, "POST", "/api/rfqs/" + id + "/quotes",
    { ...dealerA, body: QUOTE_BODY });
  const past = new Date(Date.now() - 3600e3).toISOString();
  env.DB._sqlite.prepare(
    "INSERT INTO award_approvals (id, rfq_id, quote_id, requested_by, " +
    "approver_id, total_cents, threshold_cents, status, created_at, " +
    "expires_at) VALUES ('approval-x', ?, ?, 'buyer-1', NULL, " +
    "100, 50, 'pending', ?, ?)").run(id, q.body.quote.id, past, past);
  const headers = await ownerHeaders(env);
  const r = await call(env, "POST",
    "/api/owner/award-approvals/approval-x/approve",
    { headers, body: {} });
  assert.equal(r.status, 409, r.text);
  assert.equal(env.DB._sqlite.prepare(
    "SELECT status FROM award_approvals WHERE id = 'approval-x'")
    .get().status, "expired");
});

test("KYB apply duplicate creates exactly one application", async () => {
  const env = makeEnv();
  const body = { org_name: "Dup Co", type: "buyer", region: "US-TX",
    contact_email: "dup@example.com" };
  const a = await call(env, "POST", "/api/participants/apply", { body });
  const b = await call(env, "POST", "/api/participants/apply", { body });
  assert.equal(a.status, 201); assert.equal(b.status, 201);
  assert.equal(count(env, "SELECT COUNT(*) AS n FROM " +
    "participant_applications WHERE contact_email = 'dup@example.com'"),
    1);
});

test("garbage session expiry does not authenticate forever", async () => {
  const env = makeEnv();
  const login = await call(env, "POST", "/api/auth/login", { body: {
    email: "buyer1@northwind.example",
    password: "Buyer1-Sample-2026!" } });
  assert.equal(login.status, 200, login.text);
  env.DB._sqlite.prepare(
    "UPDATE sessions SET expires_at = 'garbage'").run();
  const me = await call(env, "GET", "/api/auth/me", { headers: {
    authorization: "Bearer " + login.body.session_token } });
  assert.equal(me.status, 401);
});

test("reset revokes owner sessions + KYB companies, keeps agents", async () => {
  const env = makeEnv();
  const headers = await ownerHeaders(env);
  await call(env, "POST", "/api/agents", { ...buyer,
    body: { name: "A", surface: "cli", scopes: ["read"] } });
  await call(env, "POST", "/api/participants/apply", { body: {
    org_name: "Reset Co", type: "dealer", region: "US-CA",
    contact_email: "reset@example.com" } });
  const reset = await call(env, "POST", "/api/reset",
    { headers: { "x-admin-token": "test-admin-token" }, body: {} });
  assert.equal(reset.status, 200, reset.text);
  assert.equal(count(env,
    "SELECT COUNT(*) AS n FROM owner_sessions"), 0);
  // Agent registry + immutable log survive an operator reseed.
  assert.equal(count(env, "SELECT COUNT(*) AS n FROM agents"), 6); // 5 Sample + 1
  assert.ok(count(env,
    "SELECT COUNT(*) AS n FROM agent_actions") >= 1);
  assert.equal(count(env, "SELECT COUNT(*) AS n FROM participants " +
    "WHERE id NOT IN ('buyer-1','buyer-2','buyer-3','dealer-a'," +
    "'dealer-b','dealer-c','dealer-d','dealer-e')"), 0);
  const me = await call(env, "GET", "/api/owner/health", { headers });
  assert.equal(me.status, 401);
  // Sample logins survive the reseed.
  const relogin = await call(env, "POST", "/api/auth/login", { body: {
    email: "buyer1@northwind.example",
    password: "Buyer1-Sample-2026!" } });
  assert.equal(relogin.status, 200, relogin.text);
});

test("frontend: stale mutation settles; owner form wipe guard", () => {
  const web = readFileSync(new URL("../web/index.html",
    import.meta.url), "utf8");
  assert.ok(web.includes('apiError(\n      "Account or page changed'));
  assert.ok(web.includes('"stale"'));
  const owner = readFileSync(new URL("../owner/index.html",
    import.meta.url), "utf8");
  assert.ok(owner.includes("[data-owner-action-form]"));
  assert.ok(owner.includes("#intakeEditForm"));
});
