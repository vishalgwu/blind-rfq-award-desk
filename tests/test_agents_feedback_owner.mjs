// v1.2.21: owner Agents & feedback section — agent registry,
// hash-chain verify, feedback/calibration loop, owner policy
// publishing, HITL queue directed to the owner; feedback:create
// grantable; agent screenshot intake scope.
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
  ADMIN_TOKEN: "test-admin-token",
  ASSETS: { fetch: async () => new Response("static",
    { status: 200 }) }, ...extra });
async function call(env, method, path, { body, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await worker.fetch(new Request("http://test" + path,
    { method, headers: h,
      body: body === undefined ? undefined : JSON.stringify(body) }),
    env);
  const text = await res.text();
  let parsed = null; try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, body: parsed };
}
const OWNER = { email: "owner@awarddesk.example",
  password: "Owner-Sample-2026!" };
const BUYER1 = { email: "buyer1@northwind.example",
  password: "Buyer1-Sample-2026!" };
const DEALERA = { email: "dealera@dealer-a.example",
  password: "DealerA-Sample-2026!" };
async function login(env, creds) {
  const r = await call(env, "POST", "/api/auth/login", { body: creds });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { headers: { authorization: "Bearer " + r.body.session_token },
    user: r.body.user };
}
async function makeAgent(env, session, scopes) {
  const r = await call(env, "POST", "/api/agents",
    { headers: session.headers,
      body: { name: "Ops agent", surface: "api", scopes } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { ...r.body.agent, token: r.body.agent_token,
    headers: { "x-agent-uid": r.body.agent.agent_uid,
      "x-agent-token": r.body.agent_token } };
}
const pngB64 = () => Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 7)]).toString("base64");

test("owner agents-feedback: owner-only, agents/actions/feedback/" +
  "calibration/policies/HITL in one payload", async () => {
  const env = makeEnv();
  const owner = await login(env, OWNER);
  const buyer = await login(env, BUYER1);
  const dealer = await login(env, DEALERA);

  // Non-owner and anonymous are refused everywhere in the section.
  for (const [method, path, body] of [
    ["GET", "/api/owner/agents-feedback", undefined],
    ["POST", "/api/owner/agents-feedback/verify-chain", {}],
    ["POST", "/api/owner/agents/some-uid/revoke", {}],
    ["POST", "/api/owner/policies",
      { name: "confidence_threshold",
        rule: { auto: 0.95, review_floor: 0.9 } }],
  ]) {
    assert.equal((await call(env, method, path,
      { headers: buyer.headers, body })).status, 403, path);
    assert.equal((await call(env, method, path,
      { body })).status, 401, path);
  }

  const agent = await makeAgent(env, dealer,
    ["read", "intake:create", "intake:confirm", "feedback:create"]);
  assert.ok(agent.scopes.includes("feedback:create"));

  // Dealer agent screenshot intake maps to intake:create; no LLM
  // key here, so it lands needs_review (ocr_required), not invented.
  const img = await call(env, "POST", "/api/intake/image",
    { headers: agent.headers,
      body: { filename: "quote.png", content_base64: pngB64() } });
  assert.equal(img.status, 201, JSON.stringify(img.body));
  assert.equal(img.body.status, "needs_review");

  // Buyer-owned agent: screenshot intake is dealer-only even with
  // the scope; the denial is the role rule, not scope_denied.
  const buyerAgent = await makeAgent(env, buyer,
    ["read", "intake:create"]);
  const denied = await call(env, "POST", "/api/intake/image",
    { headers: buyerAgent.headers,
      body: { filename: "q.png", content_base64: pngB64() } });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, "dealer_only");

  // Agent feedback works with the now-grantable scope.
  const fb = await call(env, "POST", "/api/feedback",
    { headers: agent.headers, body: {
      entity_type: "intake", entity_id: img.body.intake_id,
      verdict: "corrected",
      corrected_fields: { quantity: 16 },
      note: "screenshot quantity was 16, contact a@b.example" } });
  assert.equal(fb.status, 201, JSON.stringify(fb.body));
  assert.equal(fb.body.feedback.agent_uid, agent.agent_uid);
  assert.ok(!fb.body.feedback.note.includes("a@b.example"));

  // Agent cannot confirm the low-confidence intake: escalation.
  const confirm = await call(env, "POST",
    "/api/intake/" + img.body.intake_id + "/confirm",
    { headers: agent.headers, body: { fields: {} } });
  assert.equal(confirm.status, 403);
  assert.equal(confirm.body.code, "human_review_required");

  // A pending four-eyes approval joins the HITL queue.
  const quote = env.DB._sqlite.prepare(
    "SELECT id FROM quotes WHERE rfq_id = 'rfq-sample-1' LIMIT 1")
    .get();
  env.DB._sqlite.prepare(
    "INSERT INTO award_approvals (id, rfq_id, quote_id, " +
    "requested_by, approver_id, total_cents, threshold_cents, " +
    "status, created_at, expires_at) VALUES " +
    "('appr-test-1','rfq-sample-1',?,'buyer-1',NULL,2000000000," +
    "1000000000,'pending',?,?)")
    .run(quote.id, new Date().toISOString(),
      new Date(Date.now() + 86400000).toISOString());

  const d = await call(env, "GET", "/api/owner/agents-feedback",
    { headers: owner.headers });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.equal(d.body.agents.length, 7); // 5 Sample + 2 created
  assert.ok(d.body.agents.every((a) => a.owner_name &&
    a.token_hash === undefined));
  assert.ok(d.body.agent_actions.length >= 2);
  assert.ok(d.body.chain.count >= 2);
  assert.equal(d.body.feedback.length, 9); // 8 Sample + 1 created
  assert.equal(d.body.feedback_stats.total, 9);
  assert.equal(d.body.feedback_stats.calibration.length, 5);
  assert.ok(Array.isArray(d.body.feedback_stats.drift));
  assert.ok(d.body.feedback_stats.threshold_recommendation);
  assert.equal(d.body.policies.filter(
    (p) => p.status === "active").length, 6);
  assert.ok(d.body.policy_names.includes("confidence_threshold"));
  const types = d.body.hitl_queue.map((x) => x.type);
  assert.ok(types.includes("intake_review"), types.join(","));
  assert.ok(types.includes("four_eyes_approval"), types.join(","));
  assert.ok(types.includes("agent_escalation"), types.join(","));
  assert.equal(d.body.hitl_counts.total, d.body.hitl_queue.length);
  const intakeItem = d.body.hitl_queue.find(
    (x) => x.type === "intake_review");
  assert.equal(intakeItem.section, "intake");
  assert.ok(intakeItem.created_at);
  assert.equal(typeof intakeItem.age_seconds, "number");

  // Chain verify: ok + count for owner; tamper breaks it.
  const v = await call(env, "POST",
    "/api/owner/agents-feedback/verify-chain",
    { headers: owner.headers, body: {} });
  assert.equal(v.body.ok, true);
  assert.equal(v.body.count, d.body.chain.count);
  // Simulate a DB-level attacker: triggers block app tampering, so
  // drop one in the test DB; the hash chain must still catch it.
  env.DB._sqlite.exec("DROP TRIGGER agent_actions_no_update");
  env.DB._sqlite.prepare(
    "UPDATE agent_actions SET outcome = 'tampered' " +
    "WHERE id = (SELECT MIN(id) FROM agent_actions)").run();
  const v2 = await call(env, "POST",
    "/api/owner/agents-feedback/verify-chain",
    { headers: owner.headers, body: {} });
  assert.equal(v2.body.ok, false);
  assert.ok(v2.body.broken_at >= 1);
});

test("owner revoke agent: audit-logged, agent stops, idempotent",
  async () => {
    const env = makeEnv();
    const owner = await login(env, OWNER);
    const dealer = await login(env, DEALERA);
    const agent = await makeAgent(env, dealer, ["read"]);
    const r = await call(env, "POST",
      "/api/owner/agents/" + agent.agent_uid + "/revoke",
      { headers: owner.headers, body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.agent.status, "revoked");
    assert.ok(r.body.agent.revoked_at);
    const after = await call(env, "GET", "/api/rfqs",
      { headers: agent.headers });
    assert.equal(after.status, 403);
    assert.equal(after.body.code, "agent_revoked");
    const audit = env.DB._sqlite.prepare(
      "SELECT * FROM audit_events WHERE event = " +
      "'agent_revoked_by_owner'").all();
    assert.equal(audit.length, 1);
    const again = await call(env, "POST",
      "/api/owner/agents/" + agent.agent_uid + "/revoke",
      { headers: owner.headers, body: {} });
    assert.equal(again.status, 200);
    assert.equal(again.body.agent.status, "revoked");
    const missing = await call(env, "POST",
      "/api/owner/agents/nope/revoke",
      { headers: owner.headers, body: {} });
    assert.equal(missing.status, 404);
  });

test("owner publishes policy version: validation, supersede, " +
  "decisions use it, admin-token API still works", async () => {
  const env = makeEnv();
  const owner = await login(env, OWNER);
  const buyer = await login(env, BUYER1);

  const bad = await call(env, "POST", "/api/owner/policies",
    { headers: owner.headers, body: {
      name: "confidence_threshold",
      rule: { auto: 0.8, review_floor: 0.9 } } });
  assert.equal(bad.status, 422);
  const badName = await call(env, "POST", "/api/owner/policies",
    { headers: owner.headers,
      body: { name: "nope", rule: {} } });
  assert.equal(badName.status, 422);

  const pub = await call(env, "POST", "/api/owner/policies",
    { headers: owner.headers, body: {
      name: "confidence_threshold",
      rule: { auto: 0.96, review_floor: 0.9 }, status: "active" } });
  assert.equal(pub.status, 201, JSON.stringify(pub.body));
  assert.equal(pub.body.policy.version, 2);
  assert.equal(pub.body.policy.status, "active");
  const rows = env.DB._sqlite.prepare(
    "SELECT version, status FROM policies " +
    "WHERE name = 'confidence_threshold' ORDER BY version").all();
  assert.deepEqual(rows.map((r) => [r.version, r.status]),
    [[1, "superseded"], [2, "active"]]);
  const audit = env.DB._sqlite.prepare(
    "SELECT * FROM audit_events WHERE event = " +
    "'policy_published'").all();
  assert.equal(audit.length, 1);

  // New intake decisions record and use v2.
  const intake = await call(env, "POST", "/api/intake",
    { headers: buyer.headers, body: {
      source_type: "text",
      content_text: "need 8x NVIDIA H100, Virginia" } });
  assert.equal(intake.status, 201, JSON.stringify(intake.body));
  assert.equal(
    intake.body.guardrails.policy.versions.confidence_threshold, 2);

  // Operator-token API unchanged.
  const op = await call(env, "POST", "/api/policies",
    { headers: { ...buyer.headers,
        "x-admin-token": "test-admin-token" },
      body: { name: "mark_suppression", rule: { min_n: 4 } } });
  assert.equal(op.status, 201, JSON.stringify(op.body));
  assert.equal(op.body.policy.version, 2);
});

test("owner + participant UI: section, HITL, publish form, " +
  "correction button, no browser dialogs in owner", () => {
  const ownerHtml = readFileSync(
    new URL("../owner/index.html", import.meta.url), "utf8");
  assert.ok(ownerHtml.includes('"agents-feedback", "Agents & feedback"'));
  assert.ok(ownerHtml.includes("/api/owner/agents-feedback"));
  assert.ok(ownerHtml.includes("Human-in-the-loop queue"));
  assert.ok(ownerHtml.includes("Verify chain"));
  assert.ok(ownerHtml.includes("Publish new policy version"));
  assert.ok(ownerHtml.includes("data-agent-revoke"));
  assert.ok(!/\bprompt\s*\(|\balert\s*\(|\bconfirm\s*\(/.test(
    ownerHtml));
  const webHtml = readFileSync(
    new URL("../web/index.html", import.meta.url), "utf8");
  assert.ok(webHtml.includes("Correct this extraction"));
  assert.ok(webHtml.includes('"/api/feedback"'));
});

test("participant Settings agents: create/token-once/list/revoke, " +
  "forbidden scopes, cross-participant + agent-auth denied", async () => {
  const env = makeEnv();
  const buyer = await login(env, BUYER1);
  const dealer = await login(env, DEALERA);
  const owner = await login(env, OWNER);

  // Grantable list never offers bind/release.
  const empty = await call(env, "GET", "/api/agents",
    { headers: buyer.headers });
  assert.equal(empty.status, 200);
  assert.ok(empty.body.grantable_scopes.includes("feedback:create"));
  assert.ok(!empty.body.grantable_scopes.includes("award:bind"));
  assert.ok(!empty.body.grantable_scopes
    .includes("settlement:release"));

  for (const sc of ["award:bind", "settlement:release", "nope"]) {
    const bad = await call(env, "POST", "/api/agents",
      { headers: buyer.headers,
        body: { name: "x", scopes: ["read", sc] } });
    assert.equal(bad.status, 422, sc);
  }
  // Owner/market cannot own trading agents.
  assert.equal((await call(env, "POST", "/api/agents",
    { headers: owner.headers,
      body: { name: "x", scopes: ["read"] } })).status, 403);

  const created = await call(env, "POST", "/api/agents",
    { headers: buyer.headers, body: { name: "Intake bot",
      surface: "api", scopes: ["read", "read", "intake:create"] } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const uid = created.body.agent.agent_uid;
  const token = created.body.agent_token;
  assert.ok(token.startsWith("agt_"));
  assert.deepEqual(created.body.agent.scopes,
    ["read", "intake:create"]); // deduped server-side
  // Hash-only storage; token never re-shown by list.
  const row = env.DB._sqlite.prepare(
    "SELECT token_hash FROM agents WHERE agent_uid = ?").get(uid);
  assert.match(row.token_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(row.token_hash, token);
  const list = await call(env, "GET", "/api/agents",
    { headers: buyer.headers });
  assert.equal(list.body.agents.length, 2); // Sample + created
  assert.ok(!JSON.stringify(list.body).includes(token));
  assert.equal(list.body.agents[0].token_hash, undefined);
  // Audit-logged creation.
  assert.equal(env.DB._sqlite.prepare(
    "SELECT COUNT(*) AS n FROM audit_events WHERE event = " +
    "'agent_created' AND entity_id = ?").get(uid).n, 1);

  // Cross-participant: invisible, cannot revoke or read actions.
  const dealerList = await call(env, "GET", "/api/agents",
    { headers: dealer.headers });
  assert.ok(!dealerList.body.agents.some((a) => a.agent_uid === uid));
  assert.equal((await call(env, "POST",
    "/api/agents/" + uid + "/revoke",
    { headers: dealer.headers, body: {} })).status, 404);
  assert.equal((await call(env, "GET",
    "/api/agents/" + uid + "/actions",
    { headers: dealer.headers })).status, 404);

  // Agent auth itself cannot manage agents.
  const agentHeaders = { "x-agent-uid": uid, "x-agent-token": token };
  assert.equal((await call(env, "GET", "/api/agents",
    { headers: agentHeaders })).status, 403);
  assert.equal((await call(env, "POST", "/api/agents",
    { headers: agentHeaders,
      body: { name: "y", scopes: ["read"] } })).status, 403);

  // Own revoke: audit-logged, token stops working, idempotent.
  const rev = await call(env, "POST", "/api/agents/" + uid + "/revoke",
    { headers: buyer.headers, body: {} });
  assert.equal(rev.status, 200);
  assert.equal(rev.body.agent.status, "revoked");
  assert.equal(env.DB._sqlite.prepare(
    "SELECT COUNT(*) AS n FROM audit_events WHERE event = " +
    "'agent_revoked' AND entity_id = ?").get(uid).n, 1);
  assert.equal((await call(env, "GET", "/api/rfqs",
    { headers: agentHeaders })).status, 403);
  assert.equal((await call(env, "POST",
    "/api/agents/" + uid + "/revoke",
    { headers: buyer.headers, body: {} })).status, 200);
  assert.equal(env.DB._sqlite.prepare(
    "SELECT COUNT(*) AS n FROM audit_events WHERE event = " +
    "'agent_revoked' AND entity_id = ?").get(uid).n, 1);
});

test("participant Settings UI: agents card, grantable scopes from " +
  "server, token-once, forbidden scopes never offered", () => {
  const webHtml = readFileSync(
    new URL("../web/index.html", import.meta.url), "utf8");
  assert.ok(webHtml.includes("Your agents"));
  assert.ok(webHtml.includes("loadSettingsAgents"));
  assert.ok(webHtml.includes("grantable_scopes"));
  assert.ok(webHtml.includes("Agent token — shown once"));
  assert.ok(webHtml.includes("data-agent-revoke"));
  assert.ok(!webHtml.includes("award:bind"));
  assert.ok(!webHtml.includes("settlement:release"));
});
