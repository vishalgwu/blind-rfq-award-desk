// Part 2 feedback loop closes: owner feedback/calibration view,
// owner-session policy publish (supersede + audit + strict
// validation), ADMIN_TOKEN API unchanged, participant correction
// capture with redaction, and the inline UI builders/forms.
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
  ASSETS: { fetch: async () => new Response("static", { status: 200 }) },
  ...extra });
async function call(env, method, path, { body, headers = {} } = {}) {
  const h = { ...headers };
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await worker.fetch(new Request("http://test" + path,
    { method, headers: h,
      body: body === undefined ? undefined : JSON.stringify(body) }), env);
  const text = await res.text();
  let parsed = null; try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, body: parsed, headers: res.headers };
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
  return { user: r.body.user,
    headers: { authorization: "Bearer " + r.body.session_token } };
}
const one = (env, sql, ...binds) =>
  env.DB._sqlite.prepare(sql).get(...binds);

async function seedFeedback(env, buyer) {
  const intake = await call(env, "POST", "/api/intake",
    { headers: buyer.headers, body: { source_type: "phone_note",
      content_text: "buy 4 x H100 grade USED 12 months warranty " +
        "lead time 45 days delivery to Austin, TX" } });
  assert.equal(intake.status, 201, JSON.stringify(intake.body));
  const fb = await call(env, "POST", "/api/feedback",
    { headers: buyer.headers, body: {
      entity_type: "intake", entity_id: intake.body.intake_id,
      verdict: "corrected",
      corrected_fields: { quantity: 6,
        delivery_city: "mail jane@acme.example" },
      note: "caller jane@acme.example said six, not four" } });
  assert.equal(fb.status, 201, JSON.stringify(fb.body));
  return { intake, fb };
}

test("owner feedback: whole-company redacted view + calibration; " +
  "non-owner 403, anonymous 401", async () => {
  const env = makeEnv();
  const owner = await login(env, OWNER);
  const buyer = await login(env, BUYER1);
  const dealer = await login(env, DEALERA);
  const { fb } = await seedFeedback(env, buyer);
  // High-confidence correct + near-threshold wrong, other actor:
  // owner stats must aggregate across participants.
  const detail = await call(env, "GET", "/api/rfqs/rfq-sample-1",
    { headers: buyer.headers });
  const alias = detail.body.quotes
    .find((q) => q.unit_cents === 21300000).id;
  for (const [verdict, confidence] of [["correct", 0.97],
                                       ["wrong", 0.92]]) {
    const r = await call(env, "POST", "/api/feedback",
      { headers: buyer.headers, body: { entity_type: "quote",
        entity_id: alias, verdict, confidence, kind: "quote",
        source_type: "email" } });
    assert.equal(r.status, 201);
  }

  for (const who of [buyer, dealer]) {
    const r = await call(env, "GET", "/api/owner/feedback",
      { headers: who.headers });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "owner_required");
  }
  assert.equal((await call(env, "GET", "/api/owner/feedback")).status,
    401);

  const r = await call(env, "GET", "/api/owner/feedback?limit=50",
    { headers: owner.headers });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.total, 11); // 8 Sample + 3 created here
  assert.equal(r.body.total_count, 11);
  assert.equal(r.body.feedback.length, 11);
  const corrected = r.body.feedback.find((f) => f.id ===
    fb.body.feedback.id);
  assert.equal(corrected.actor_id, "buyer-1");
  assert.ok(corrected.actor_name);
  assert.equal(corrected.actor_role, "buyer");
  assert.equal(corrected.corrected_fields.quantity, 6);
  assert.equal(typeof corrected.confidence, "number");
  assert.ok(corrected.kind);
  assert.equal(corrected.source_type, "phone_note");
  assert.equal(corrected.policy_version, "confidence_threshold@v1");
  // Redacted before storage and again on the owner way out.
  assert.ok(!JSON.stringify(r.body).includes("jane@acme"));
  assert.ok(corrected.note.includes("[REDACTED:email]"));
  const stored = one(env,
    "SELECT note_redacted, corrected_fields_json FROM feedback " +
    "WHERE id = ?", fb.body.feedback.id);
  assert.ok(!stored.note_redacted.includes("jane@acme"));
  assert.ok(!stored.corrected_fields_json.includes("jane@acme"));
  // Calibration buckets carry correction rate, not just correct rate.
  const top = r.body.calibration.at(-1);
  assert.equal(top.bucket, "0.95-1.00");
  // Sample seed adds 0.96 correct + 0.98 corrected (top) and
  // 0.92 correct (near) to this test's 0.97 correct / 0.92 wrong.
  assert.equal(top.n, 3);
  assert.equal(top.correct_rate, 0.667);
  assert.equal(top.correction_rate, 0.333);
  const near = r.body.calibration.at(-2);
  assert.equal(near.n, 2);
  assert.equal(near.corrected_or_wrong, 1);
  assert.equal(near.correction_rate, 0.5);
  assert.ok(Array.isArray(r.body.drift));
  assert.ok(r.body.drift.some((d) => d.intakes >= 1 && d.feedback >= 1));
  assert.ok(r.body.threshold_recommendation.action);
  assert.equal((await call(env, "GET", "/api/owner/feedback?limit=0",
    { headers: owner.headers })).status, 422);
});

test("owner policy publish: supersedes atomically, audit-logged, " +
  "decisions use new version; non-owner denied", async () => {
  const env = makeEnv();
  const owner = await login(env, OWNER);
  const buyer = await login(env, BUYER1);
  const body = { name: "confidence_threshold",
    rule: { auto: 0.9, review_floor: 0.85 }, status: "active" };
  const denied = await call(env, "POST", "/api/owner/policies",
    { headers: buyer.headers, body });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, "owner_required");
  assert.equal((await call(env, "POST", "/api/owner/policies",
    { body })).status, 401);

  const pub = await call(env, "POST", "/api/owner/policies",
    { headers: owner.headers, body });
  assert.equal(pub.status, 201, JSON.stringify(pub.body));
  assert.equal(pub.body.policy.version, 2);
  assert.equal(pub.body.policy.status, "active");
  assert.equal(pub.body.policy.created_by, "owner-1");
  assert.deepEqual(pub.body.superseded,
    { id: "pol-confidence-threshold-v1", version: 1 });
  assert.equal(one(env, "SELECT status FROM policies WHERE " +
    "name = 'confidence_threshold' AND version = 1").status,
    "superseded");
  assert.equal(one(env, "SELECT COUNT(*) AS n FROM policies WHERE " +
    "name = 'confidence_threshold' AND status = 'active'").n, 1);
  const audit = one(env, "SELECT * FROM audit_events WHERE " +
    "event = 'policy_published'");
  assert.ok(audit);
  assert.equal(audit.actor_id, "owner-1");
  assert.equal(audit.entity_type, "policy");
  assert.equal(audit.entity_id, pub.body.policy.id);
  const detail = JSON.parse(audit.detail_json);
  assert.equal(detail.version, 2);
  assert.equal(detail.superseded_version, 1);
  assert.deepEqual(detail.rule, body.rule);

  // Decisions after publish use the new version.
  const intake = await call(env, "POST", "/api/intake",
    { headers: buyer.headers, body: { source_type: "phone_note",
      content_text: "buy 4 x H100 grade USED 12 months warranty " +
        "lead time 45 days delivery to Austin, TX" } });
  assert.equal(intake.status, 201);
  assert.equal(
    intake.body.guardrails.policy.versions.confidence_threshold, 2);
  const fb = await call(env, "POST", "/api/feedback",
    { headers: buyer.headers, body: { entity_type: "intake",
      entity_id: intake.body.intake_id, verdict: "correct" } });
  assert.equal(fb.body.feedback.policy_version,
    "confidence_threshold@v2");

  // Draft publish changes nothing live.
  const draft = await call(env, "POST", "/api/owner/policies",
    { headers: owner.headers, body: { name: "mark_suppression",
      rule: { min_n: 5 }, status: "draft" } });
  assert.equal(draft.status, 201);
  assert.equal(draft.body.policy.status, "draft");
  assert.equal(draft.body.superseded, null);
  assert.equal(one(env, "SELECT version FROM policies WHERE " +
    "name = 'mark_suppression' AND status = 'active'").version, 1);
});

test("policy publish validation: strict thresholds/JSON, hard " +
  "guardrails cannot weaken; ADMIN_TOKEN API still works", async () => {
  const env = makeEnv({ ADMIN_TOKEN: "test-admin-token" });
  const owner = await login(env, OWNER);
  const buyer = await login(env, BUYER1);
  const bad = [
    { name: "confidence_threshold",
      rule: { auto: 0.8, review_floor: 0.9 } },
    { name: "confidence_threshold",
      rule: { auto: "0.9", review_floor: 0.85 } },
    { name: "confidence_threshold",
      rule: { auto: 1.5, review_floor: 0.85 } },
    { name: "confidence_threshold",
      rule: { auto: 0.9, review_floor: 0.85, extra: 1 } },
    { name: "confidence_threshold", rule: "not-an-object" },
    { name: "price_sanity", rule: { min_ratio: "0.2", max_ratio: 3 } },
    { name: "price_sanity", rule: { min_ratio: 3, max_ratio: 0.2 } },
    { name: "export_control_review",
      rule: { destinations: ["hk"], action: "human_review" } },
    { name: "export_control_review",
      rule: { destinations: ["HK", "HK"] } },
    { name: "pii_redaction", rule: { mandatory: false } },
    { name: "agent_cannot_bind", rule: { agent_can_bind: true } },
    { name: "mark_suppression", rule: { min_n: 0 } },
    { name: "nope", rule: {} },
    { name: "mark_suppression", rule: { min_n: 3 }, status: "live" },
    { name: "mark_suppression", rule: { min_n: 3 }, surprise: 1 },
  ];
  for (const body of bad) {
    const r = await call(env, "POST", "/api/owner/policies",
      { headers: owner.headers, body });
    assert.equal(r.status, 422, JSON.stringify(body) + " -> " +
      JSON.stringify(r.body));
  }
  // No version rows or audit rows leaked from rejected publishes.
  assert.equal(one(env, "SELECT COUNT(*) AS n FROM policies").n, 6);
  assert.equal(one(env, "SELECT COUNT(*) AS n FROM audit_events " +
    "WHERE event = 'policy_published'").n, 0);

  // ADMIN_TOKEN path unchanged: participant + token publishes,
  // participant without token is denied.
  const body = { name: "confidence_threshold",
    rule: { auto: 0.93, review_floor: 0.88 } };
  assert.equal((await call(env, "POST", "/api/policies",
    { headers: buyer.headers, body })).status, 403);
  const pub = await call(env, "POST", "/api/policies",
    { headers: { ...buyer.headers,
        "x-admin-token": "test-admin-token" }, body });
  assert.equal(pub.status, 201, JSON.stringify(pub.body));
  assert.equal(pub.body.policy.version, 2);
  assert.equal(one(env, "SELECT status FROM policies WHERE " +
    "name = 'confidence_threshold' AND version = 1").status,
    "superseded");
});

test("participant correction: create + redaction + own-intake gate",
  async () => {
    const env = makeEnv();
    const buyer = await login(env, BUYER1);
    const dealer = await login(env, DEALERA);
    const { intake, fb } = await seedFeedback(env, buyer);
    assert.equal(fb.body.feedback.verdict, "corrected");
    assert.equal(fb.body.feedback.entity_type, "intake");
    assert.equal(fb.body.feedback.entity_id, intake.body.intake_id);
    assert.ok(!JSON.stringify(fb.body).includes("jane@acme"));
    // Another participant cannot correct someone else's extraction.
    const other = await call(env, "POST", "/api/feedback",
      { headers: dealer.headers, body: { entity_type: "intake",
        entity_id: intake.body.intake_id, verdict: "corrected",
        corrected_fields: { quantity: 9 } } });
    assert.equal(other.status, 404);
    // Corrected without fields is rejected.
    assert.equal((await call(env, "POST", "/api/feedback",
      { headers: buyer.headers, body: { entity_type: "intake",
        entity_id: intake.body.intake_id,
        verdict: "corrected" } })).status, 422);
  });

test("UI: owner feedback section + publish form, participant " +
  "correction form; no browser dialogs", () => {
  const ownerHtml = readFileSync(
    new URL("../owner/index.html", import.meta.url), "utf8");
  const webHtml = readFileSync(
    new URL("../web/index.html", import.meta.url), "utf8");
  assert.ok(!/\b(prompt|alert|confirm)\s*\(/.test(ownerHtml),
    "no prompt/alert/confirm dialogs in owner UI");
  assert.ok(ownerHtml.includes("renderOwnerFeedbackLoopSection"));
  assert.ok(ownerHtml.includes("/api/owner/feedback?limit=50"));
  assert.ok(ownerHtml.includes("data-policy-publish"));
  assert.ok(ownerHtml.includes('api("/api/owner/policies"'));
  assert.ok(webHtml.includes("Correct this extraction"));
  assert.ok(webHtml.includes('api("/api/feedback"'));

  // Owner pure builders/collector.
  const script = ownerHtml.match(/<script>([\s\S]*)<\/script>/)[1];
  const el = { innerHTML: "", textContent: "", hidden: false,
    dataset: {}, style: {}, classList: { toggle() {} },
    querySelector: () => el, querySelectorAll: () => [],
    prepend() {}, remove() {} };
  const document = { querySelector: () => el,
    querySelectorAll: () => [], addEventListener() {},
    createElement: () => ({ ...el, setAttribute() {} }),
    visibilityState: "visible" };
  const mod = { exports: {} };
  new Function("document", "window", "location", "history",
    "navigator", "localStorage", "fetch", "module", "exports",
    script + "\nmodule.exports = { VIEWS," +
    " renderOwnerFeedbackLoopSection, policyPublishFormHtml," +
    " collectPolicyPublish };")(
    document, { addEventListener() {} },
    { hash: "#/policies", pathname: "/" }, { replaceState() {} },
    { clipboard: { writeText: async () => {} } },
    { setItem() {}, getItem: () => null },
    async () => { throw new Error("offline in test"); },
    mod, mod.exports);
  const O = mod.exports;
  const section = O.renderOwnerFeedbackLoopSection({
    total: 2, total_count: 2, by_verdict: { corrected: 1, correct: 1 },
    calibration: [{ bucket: "0.95-1.00", n: 2, correct: 1,
      correct_rate: 0.5, corrected_or_wrong: 1, correction_rate: 0.5 }],
    drift: [{ day: "2026-12-29", intakes: 3, avg_confidence: 0.91,
      feedback: 2, correction_rate: 0.5 }],
    threshold_recommendation: { action: "keep",
      reason: "insufficient calibration data" },
    feedback: [{ id: 1, actor_id: "buyer-1", actor_name: "Northwind AI",
      actor_role: "buyer", entity_type: "intake",
      entity_id: "intake-1", verdict: "corrected", confidence: 0.97,
      kind: "rfq", source_type: "phone_note",
      corrected_fields: { quantity: 6 },
      note: "caller [REDACTED:email] said six",
      created_at: "2026-12-29T00:00:00.000Z" }] });
  assert.match(section, /Feedback &amp; calibration/);
  assert.match(section, /Calibration by confidence band/);
  assert.match(section, /0\.95-1\.00/);
  assert.match(section, /50%/);
  assert.match(section, /Northwind AI/);
  assert.match(section, /REDACTED:email/);
  const policiesView = O.VIEWS.policies({ policies: [{
    name: "confidence_threshold", version: 1, status: "active",
    rule: { auto: 0.95, review_floor: 0.9 }, created_by: "system",
    created_at: "2026-12-26T00:00:00.000Z" }] });
  assert.match(policiesView, /data-policy-publish="confidence_threshold"/);
  assert.match(policiesView, /ownerFeedbackLoopHost/);
  const form = O.policyPublishFormHtml({
    name: "confidence_threshold", version: 1,
    rule: { auto: 0.95, review_floor: 0.9 } });
  assert.match(form, /Publish new Confidence threshold version/);
  assert.match(form, /data-action-field="rule"/);
  assert.match(form, /supersedes the current one/);
  assert.deepEqual(O.collectPolicyPublish({
    name: "confidence_threshold", status: "active",
    rule: '{"auto":0.9,"review_floor":0.85}', confirmed: true }),
    { body: { name: "confidence_threshold", status: "active",
      rule: { auto: 0.9, review_floor: 0.85 } } });
  assert.match(O.collectPolicyPublish({ name: "x", status: "active",
    rule: "{nope", confirmed: true }).error, /not valid JSON/);
  assert.match(O.collectPolicyPublish({ name: "x", status: "active",
    rule: "[]", confirmed: true }).error, /JSON object/);
  assert.match(O.collectPolicyPublish({ name: "x", status: "active",
    rule: "{}", confirmed: false }).error, /confirmation box/);

  // Participant pure builders/collector.
  const webScript = webHtml.match(/<script>([\s\S]*)<\/script>/)[1];
  const wmod = { exports: {} };
  new Function("location", "module", "exports", webScript)(
    { hash: "#/intake" }, wmod, wmod.exports);
  const W = wmod.exports;
  const cform = W.intakeCorrectionFormHtml(["quantity", "unit_cents"]);
  assert.match(cform, /Correct this extraction/);
  assert.match(cform, /redacted/);
  assert.deepEqual(W.collectIntakeCorrection(
    { verdict: "corrected", field: "quantity", value: "6",
      note: "six not four" }, "intake-1"),
    { body: { entity_type: "intake", entity_id: "intake-1",
      verdict: "corrected", corrected_fields: { quantity: 6 },
      note: "six not four" } });
  assert.equal(W.collectIntakeCorrection(
    { verdict: "corrected", field: "unit_cents", value: "$213,000",
      note: "" }, "intake-1").body.corrected_fields.unit_cents,
    21300000);
  assert.match(W.collectIntakeCorrection(
    { verdict: "corrected", field: "quantity", value: "",
      note: "" }, "intake-1").error, /correct value/);
  assert.deepEqual(W.collectIntakeCorrection(
    { verdict: "correct", field: "quantity", value: "6",
      note: "" }, "intake-1").body.corrected_fields, {});
});
