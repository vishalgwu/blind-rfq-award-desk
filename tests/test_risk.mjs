// Risk controls: price collar, exposure limits, kill switch,
// four-eyes large-award approval. Real worker + real schema, fake D1.
//
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/worker.js";

const SCHEMA = readFileSync(new URL("../db/schema.sql", import.meta.url),
  "utf8");
function fakeD1({ empty = false } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  if (!empty) sqlite.exec(SCHEMA);
  const wrap = (sql, binds = []) => ({
    bind: (...a) => wrap(sql, a),
    async first() { const r = sqlite.prepare(sql).get(...binds);
      return r === undefined ? null : { ...r }; },
    async all() { return { results: sqlite.prepare(sql).all(...binds)
      .map((r) => ({ ...r })) }; },
    async run() { const i = sqlite.prepare(sql).run(...binds);
      return { success: true, meta: { changes: Number(i.changes),
        last_row_id: Number(i.lastInsertRowid) } }; },
    _batchResult() {
      if (/^\s*(select|with)\b/i.test(sql))
        return { success: true,
          results: sqlite.prepare(sql).all(...binds)
            .map((r) => ({ ...r })), meta: { changes: 0 } };
      const i = sqlite.prepare(sql).run(...binds);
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
const makeEnv = (extra = {}) => ({
  AUTH_ALLOW_HEADER_ACTORS: "1", DB: fakeD1(),
  ASSETS: { fetch: async () => new Response("static", { status: 200 }) },
  ...extra });
async function call(env, method, path,
    { role, actor, body, headers = {} } = {}) {
  const h = { ...headers };
  if (role) h["x-role"] = role;
  if (actor) h["x-actor"] = actor;
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await worker.fetch(new Request("http://test" + path, {
    method, headers: h,
    body: body === undefined ? undefined : JSON.stringify(body) }), env);
  const text = await res.text();
  let parsed = null; try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, body: parsed };
}
const buyer = { role: "buyer", actor: "buyer-1" };
const buyer2 = { role: "buyer", actor: "buyer-2" };
const dealerA = { role: "dealer", actor: "dealer-a" };
const dealerB = { role: "dealer", actor: "dealer-b" };
const dealerC = { role: "dealer", actor: "dealer-c" };
async function ownerHeaders(env) {
  const r = await call(env, "POST", "/api/auth/login", { body: {
    email: "owner@awarddesk.example", password: "Owner-Sample-2026!" } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { headers: { authorization: "Bearer " + r.body.session_token } };
}
async function makeRfq(env, who = buyer, patch = {}) {
  const r = await call(env, "POST", "/api/rfqs", { ...who, body: {
    gpu: "H100", quantity: 1, grade_minimum: "C",
    warranty_min_months: 0, max_lead_days: 60,
    delivery_city: "Austin", delivery_state: "TX",
    delivery_street: "1 Main St",
    invited_dealers: ["dealer-a", "dealer-b", "dealer-c"], ...patch } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.rfq.id;
}
const quote = (env, rfqId, who, unit, patch = {}) =>
  call(env, "POST", `/api/rfqs/${rfqId}/quotes`, { ...who, body: {
    unit_cents: unit, shipping_cents: 0, grade: "C", lead_days: 10,
    warranty_months: 12, ...patch } });
const award = (env, rfqId, quoteId, patch = {}, who = buyer) =>
  call(env, "POST", `/api/rfqs/${rfqId}/award`, { ...who, body: {
    quote_id: quoteId, binding_ack: true, ...patch } });

test("risk defaults: status public, sample award unimpeded", async () => {
  const env = makeEnv();
  const st = await call(env, "GET", "/api/risk/status");
  assert.equal(st.status, 200);
  assert.equal(st.body.trading_halted, false);
  assert.equal(st.body.config.collar_high_multiplier, 3);
  assert.equal(st.body.config.collar_low_multiplier, 0.2);
  assert.equal(st.body.config.exposure_limit_cents, 5000000000);
  assert.equal(st.body.config.four_eyes_threshold_cents, 1000000000);
  const me = await call(env, "GET", "/api/risk/me", buyer);
  assert.equal(me.body.exposure.open_exposure_cents, 0);
  const a = await award(env, "rfq-sample-1", "quote-sample-b");
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(a.body.four_eyes.required, false);
  assert.equal(a.body.price_collar.status, "within");
  const me2 = await call(env, "GET", "/api/risk/me", buyer);
  assert.equal(me2.body.exposure.open_exposure_cents, 85200000);
});

test("collar: fat-finger quote blocked, ack stores flag, award re-checks",
  async () => {
    const env = makeEnv();
    const id = await makeRfq(env);
    // H100 node cited median ~$196k; $700k is >3x, $10k is <0.2x.
    const high = await quote(env, id, dealerB, 70000000);
    assert.equal(high.status, 422);
    assert.equal(high.body.code, "price_collar_confirmation_required");
    assert.equal(high.body.price_collar.status, "above");
    assert.ok(high.body.price_collar.ratio > 3);
    assert.ok(high.body.price_collar.reference_n >= 1);
    const low = await quote(env, id, dealerC, 1000000);
    assert.equal(low.status, 422);
    assert.equal(low.body.price_collar.status, "below");
    // Nothing was stored for the blocked quotes.
    let detail = await call(env, "GET", `/api/rfqs/${id}`, buyer);
    assert.equal(detail.body.quotes.length, 0);
    const ok = await quote(env, id, dealerB, 70000000,
      { price_collar_ack: true });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.quote.price_collar.flagged, true);
    assert.equal(ok.body.quote.price_collar.confirmed, true);
    detail = await call(env, "GET", `/api/rfqs/${id}`, buyer);
    assert.equal(detail.body.quotes[0].price_collar.status, "above");
    // Award needs its own acknowledgement.
    const blocked = await award(env, id, ok.body.quote.id);
    assert.equal(blocked.status, 422);
    assert.equal(blocked.body.code, "price_collar_confirmation_required");
    const done = await award(env, id, ok.body.quote.id,
      { price_collar_ack: true });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    // Within-collar quote carries no flag.
    const id2 = await makeRfq(env);
    const normal = await quote(env, id2, dealerB, 21000000);
    assert.equal(normal.status, 201);
    assert.equal(normal.body.quote.price_collar.status, "within");
    assert.equal(normal.body.quote.price_collar.flagged, false);
  });

test("collar: env multipliers honoured, no-reference lane unblocked",
  async () => {
    const env = makeEnv({ PRICE_COLLAR_HIGH_MULTIPLIER: "1.1",
      PRICE_COLLAR_LOW_MULTIPLIER: "0.9" });
    const id = await makeRfq(env);
    const r = await quote(env, id, dealerB, 25000000); // ~1.28x median
    assert.equal(r.status, 422);
    assert.equal(r.body.price_collar.high_multiplier, 1.1);
    // MI355X node has no cited usd_per_node row: never invent a price.
    const env2 = makeEnv();
    const id2 = await makeRfq(env2, buyer,
      { gpu: "MI355X", catalog_sku: "mi355x-node-8" });
    const q2 = await quote(env2, id2, dealerB, 999999999);
    assert.equal(q2.status, 201, JSON.stringify(q2.body));
    assert.equal(q2.body.quote.price_collar.status, "no_reference");
  });

test("exposure: env limit blocks second award, cancel frees headroom",
  async () => {
    // $300k limit; each award is $210k (qty 1).
    const env = makeEnv({ PARTICIPANT_EXPOSURE_LIMIT_CENTS: "30000000" });
    const id1 = await makeRfq(env);
    const q1 = await quote(env, id1, dealerB, 21000000);
    assert.equal((await award(env, id1, q1.body.quote.id)).status, 200);
    const id2 = await makeRfq(env);
    const q2 = await quote(env, id2, dealerC, 21000000);
    const blocked = await award(env, id2, q2.body.quote.id);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, "exposure_limit_exceeded");
    assert.equal(blocked.body.exposure.participant_id, "buyer-1");
    assert.equal(blocked.body.exposure.exposure_cents, 21000000);
    // RFQ stays open; cancelling trade 1 frees the limit.
    const detail = await call(env, "GET", `/api/rfqs/${id1}`, buyer);
    const cancel = await call(env, "POST",
      `/api/trades/${detail.body.trade.id}/transition`,
      { ...buyer, body: { to: "cancelled" } });
    assert.equal(cancel.status, 200);
    assert.equal((await award(env, id2, q2.body.quote.id)).status, 200);
  });

test("exposure: owner per-participant override binds the payee",
  async () => {
    const env = makeEnv();
    const owner = await ownerHeaders(env);
    const set = await call(env, "POST",
      "/api/owner/participants/dealer-b/exposure-limit",
      { ...owner, body: { exposure_limit_cents: 10000000 } });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const id = await makeRfq(env);
    const q = await quote(env, id, dealerB, 21000000);
    const blocked = await award(env, id, q.body.quote.id);
    assert.equal(blocked.status, 409);
    // Pre-award the bidder stays anonymised: no identity, and no
    assert.equal(blocked.body.exposure.participant_id,
      "anonymous_counterparty");
    assert.equal(blocked.body.exposure.anonymised, true);
    assert.equal(blocked.body.exposure.limit_cents, undefined);
    assert.equal(blocked.body.exposure.exposure_cents, undefined);
    assert.ok(!JSON.stringify(blocked.body).includes("dealer-b"));
    // Clearing the override restores the default.
    const clear = await call(env, "POST",
      "/api/owner/participants/dealer-b/exposure-limit",
      { ...owner, body: { exposure_limit_cents: null } });
    assert.equal(clear.status, 200);
    assert.equal((await award(env, id, q.body.quote.id)).status, 200);
    const risk = await call(env, "GET", "/api/owner/risk", owner);
    const db = risk.body.participants.find((p) => p.id === "dealer-b");
    assert.equal(db.open_exposure_cents, 21000000);
    assert.equal(db.effective_limit_cents, 5000000000);
    // Participants cannot set limits.
    const no = await call(env, "POST",
      "/api/owner/participants/dealer-b/exposure-limit",
      { ...buyer, body: { exposure_limit_cents: 1 } });
    assert.equal(no.status, 401);
  });

test("kill switch: owner halt blocks RFQ/quote/award, reads+settle live",
  async () => {
    const env = makeEnv();
    const owner = await ownerHeaders(env);
    const id = await makeRfq(env);
    const q = await quote(env, id, dealerB, 21000000);
    // An already-bound trade, to prove settlement survives the halt.
    const id0 = await makeRfq(env);
    const q0 = await quote(env, id0, dealerB, 21000000);
    const bound = await award(env, id0, q0.body.quote.id);
    assert.equal(bound.status, 200);
    assert.equal((await call(env, "POST", "/api/owner/risk/halt",
      { ...buyer, body: { halted: true } })).status, 401);
    assert.equal((await call(env, "POST", "/api/owner/risk/halt",
      { body: { halted: true } })).status, 401);
    const halt = await call(env, "POST", "/api/owner/risk/halt",
      { ...owner, body: { halted: true, reason: "price feed suspect" } });
    assert.equal(halt.status, 200);
    assert.equal(halt.body.trading_halted, true);
    const rfqTry = await call(env, "POST", "/api/rfqs", { ...buyer, body: {
      gpu: "H100", quantity: 1, grade_minimum: "C",
      warranty_min_months: 0, max_lead_days: 60,
      delivery_city: "Austin", delivery_state: "TX",
      delivery_street: "1 Main St" } });
    assert.equal(rfqTry.status, 503);
    assert.equal(rfqTry.body.code, "trading_halted");
    const quoteTry = await quote(env, id, dealerC, 20000000);
    assert.equal(quoteTry.status, 503);
    const awardTry = await award(env, id, q.body.quote.id);
    assert.equal(awardTry.status, 503);
    // Reads and health still work and disclose the halt.
    const health = await call(env, "GET", "/api/health");
    assert.equal(health.body.trading_halted, true);
    assert.equal(health.body.halt_reason, "price feed suspect");
    assert.equal((await call(env, "GET", `/api/rfqs/${id}`, buyer)).status,
      200);
    const settle = await call(env, "POST",
      `/api/trades/${bound.body.trade.id}/transition`,
      { ...buyer, body: { to: "payment_secured" } });
    assert.equal(settle.status, 200, JSON.stringify(settle.body));
    // Audited.
    const audit = await call(env, "GET", "/api/owner/audit?limit=50", owner);
    assert.ok(audit.body.audit.some((a) => a.event === "trading_halted" &&
      a.actor_id === "owner-1"));
    const resume = await call(env, "POST", "/api/owner/risk/halt",
      { ...owner, body: { halted: false } });
    assert.equal(resume.body.trading_halted, false);
    assert.equal((await award(env, id, q.body.quote.id)).status, 200);
    const audit2 = await call(env, "GET", "/api/owner/audit?limit=50", owner);
    assert.ok(audit2.body.audit.some((a) => a.event === "trading_resumed"));
  });

test("four-eyes: designated participant approves, then award binds once",
  async () => {
    // Threshold $150k; award is $210k.
    const env = makeEnv({ FOUR_EYES_AWARD_THRESHOLD_CENTS: "15000000" });
    const id = await makeRfq(env);
    const q = await quote(env, id, dealerB, 21000000);
    await quote(env, id, dealerC, 22000000); // rival bidder
    // A rival bidder (or any invited bidder, quoted or not) can
    // never be the approver: the approval carries the winning
    // total, which a rival could undercut pre-award.
    for (const bad of ["dealer-c", "dealer-a"]) {
      const r = await award(env, id, q.body.quote.id,
        { approver_id: bad });
      assert.equal(r.status, 422, bad);
      assert.equal(r.body.code, "invalid_approver");
    }
    assert.equal((await call(env, "GET", "/api/award-approvals",
      dealerC)).body.approvals.length, 0);
    const first = await award(env, id, q.body.quote.id,
      { approver_id: "buyer-2" });
    assert.equal(first.status, 409, JSON.stringify(first.body));
    assert.equal(first.body.code, "four_eyes_approval_required");
    const approval = first.body.approval;
    assert.equal(approval.status, "pending");
    assert.equal(approval.approver_id, undefined);
    assert.equal(approval.requested_by, undefined);
    assert.equal(approval.decided_by, undefined);
    assert.equal(approval.total_cents, undefined);
    assert.equal(first.body.total_cents, undefined);
    assert.ok(!first.body.error.includes("buyer-2"));
    assert.ok(!first.body.error.includes("21000000"));
    assert.equal(approval.requested_by_you, true);
    assert.equal(approval.approver_is_you, false);
    assert.equal(approval.approver_kind, "participant");
    assert.equal(approval.above_threshold, true);
    // Nothing bound yet.
    let detail = await call(env, "GET", `/api/rfqs/${id}`, buyer);
    assert.equal(detail.body.trade, null);
    assert.equal(detail.body.rfq.status, "open");
    // Rival bidder's activity must not leak total or approver.
    const rivalActivity = await call(env, "GET", "/api/activity", dealerC);
    const approvalEvents = rivalActivity.body.activity.filter(
      (a) => a.event.startsWith("award_approval"));
    for (const a of approvalEvents) {
      assert.equal(a.detail.total_cents, undefined);
      assert.equal(a.detail.approver_id, undefined);
      assert.equal(a.detail.quote_id, undefined);
    }
    // Creator and winning bidder cannot self-approve; only designated.
    for (const who of [buyer, dealerB, dealerC]) {
      const r = await call(env, "POST",
        `/api/award-approvals/${approval.id}/approve`,
        { ...who, body: {} });
      assert.equal(r.status, 404, JSON.stringify(r.body)); // no oracle
    }
    // Designated approver sees it in their list; a rival does not.
    const list = await call(env, "GET", "/api/award-approvals", buyer2);
    assert.equal(list.body.approvals.length, 1);
    // Approver view is redacted too: no creator id, no total.
    const seen = list.body.approvals[0];
    assert.equal(seen.requested_by, undefined);
    assert.equal(seen.approver_id, undefined);
    assert.equal(seen.total_cents, undefined);
    assert.equal(seen.requested_by_you, false);
    assert.equal(seen.approver_is_you, true);
    assert.ok(!JSON.stringify(seen).includes("buyer-1"));
    assert.ok(!JSON.stringify(seen).includes("21000000"));
    const rival = await call(env, "GET", "/api/award-approvals", dealerC);
    assert.equal(rival.body.approvals.length, 0);
    const ok = await call(env, "POST",
      `/api/award-approvals/${approval.id}/approve`,
      { ...buyer2, body: {} });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.approval.status, "approved");
    assert.equal(ok.body.approval.total_cents, undefined);
    assert.equal(ok.body.approval.requested_by, undefined);
    assert.equal(ok.body.approval.decided_by_you, true);
    const done = await award(env, id, q.body.quote.id);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.four_eyes.approval.status, "consumed");
    // Approval is single-use: second award is the usual already-awarded.
    const again = await award(env, id, q.body.quote.id);
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "already_awarded");
  });

test("four-eyes: owner queue approves; reject forces a fresh request",
  async () => {
    const env = makeEnv({ FOUR_EYES_AWARD_THRESHOLD_CENTS: "15000000" });
    const owner = await ownerHeaders(env);
    const id = await makeRfq(env);
    const q = await quote(env, id, dealerB, 21000000);
    // Explicit pre-request, no designated approver -> owner queue.
    const req = await call(env, "POST", `/api/rfqs/${id}/award-approvals`,
      { ...buyer, body: { quote_id: q.body.quote.id } });
    assert.equal(req.status, 201, JSON.stringify(req.body));
    assert.equal(req.body.approval.approver_kind, "owner");
    const rejected = await call(env, "POST",
      `/api/owner/award-approvals/${req.body.approval.id}/reject`,
      { ...owner, body: {} });
    assert.equal(rejected.body.approval.status, "rejected");
    // Award attempt creates a fresh pending approval.
    const retry = await award(env, id, q.body.quote.id);
    assert.equal(retry.status, 409);
    assert.notEqual(retry.body.approval.id, req.body.approval.id);
    const approved = await call(env, "POST",
      `/api/owner/award-approvals/${retry.body.approval.id}/approve`,
      { ...owner, body: {} });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.approval.decided_by, "owner-1");
    assert.equal((await award(env, id, q.body.quote.id)).status, 200);
    // Below-threshold awards need no approval and say so.
    const env2 = makeEnv();
    const id2 = await makeRfq(env2);
    const q2 = await quote(env2, id2, dealerB, 21000000);
    const notNeeded = await call(env2, "POST",
      `/api/rfqs/${id2}/award-approvals`,
      { ...buyer, body: { quote_id: q2.body.quote.id } });
    assert.equal(notNeeded.status, 422);
    assert.equal(notNeeded.body.code, "approval_not_required");
    // Approver cannot be creator or winner.
    const env3 = makeEnv({ FOUR_EYES_AWARD_THRESHOLD_CENTS: "15000000" });
    const id3 = await makeRfq(env3);
    const q3 = await quote(env3, id3, dealerB, 21000000);
    for (const bad of ["buyer-1", "dealer-b", "nobody"]) {
      const r = await award(env3, id3, q3.body.quote.id,
        { approver_id: bad });
      assert.equal(r.status, 422, bad);
      assert.equal(r.body.code, "invalid_approver");
    }
  });

test("risk schema: empty DB bootstraps; pre-risk DB migrates", async () => {
  const empty = { AUTH_ALLOW_HEADER_ACTORS: "1", DB: fakeD1({ empty: true }),
    ASSETS: { fetch: async () => new Response("static") } };
  const health = await call(empty, "GET", "/api/health");
  assert.equal(health.status, 200, JSON.stringify(health.body));
  assert.equal(health.body.trading_halted, false);
  const owner = await ownerHeaders(empty);
  assert.equal((await call(empty, "GET", "/api/owner/risk", owner)).status,
    200);
  // Simulate a database created before risk controls existed.
  const env = makeEnv();
  const s = env.DB._sqlite;
  s.exec("DROP TABLE award_approvals; DROP TABLE risk_controls;" +
    "DROP TABLE participant_exposure_limits;" +
    "ALTER TABLE quotes DROP COLUMN collar_status;" +
    "ALTER TABLE quotes DROP COLUMN collar_reference_cents;" +
    "ALTER TABLE quotes DROP COLUMN collar_ratio;" +
    "ALTER TABLE quotes DROP COLUMN collar_confirmed;");
  const h2 = await call(env, "GET", "/api/health");
  assert.equal(h2.status, 200, JSON.stringify(h2.body));
  const id = await makeRfq(env);
  const q = await quote(env, id, dealerB, 70000000);
  assert.equal(q.status, 422); // collar live after migration
  assert.equal((await call(env, "GET", "/api/risk/status")).status, 200);
});

test("four-eyes by alias: approval views alias, owner keeps real id",
  async () => {
    const env = makeEnv({ FOUR_EYES_AWARD_THRESHOLD_CENTS: "15000000" });
    // Sample quote ids encode the dealer; creator sees only alias.
    const detail = await call(env, "GET", "/api/rfqs/rfq-sample-1", buyer);
    const alias = detail.body.quotes
      .find((q) => q.unit_cents === 21300000).id;
    assert.match(alias, /^quote-anon-[0-9a-f]{16}$/);
    const req = await call(env, "POST",
      "/api/rfqs/rfq-sample-1/award-approvals",
      { ...buyer, body: { quote_id: alias, approver_id: "buyer-2" } });
    assert.equal(req.status, 201, JSON.stringify(req.body));
    assert.equal(req.body.approval.quote_id, alias);
    const approverList = await call(env, "GET", "/api/award-approvals",
      buyer2);
    assert.equal(approverList.body.approvals[0].quote_id, alias);
    const decided = await call(env, "POST",
      `/api/award-approvals/${req.body.approval.id}/approve`,
      { ...buyer2, body: {} });
    assert.equal(decided.body.approval.quote_id, alias);
    // Owner approval views keep the real id.
    const owner = await ownerHeaders(env);
    const ownerList = await call(env, "GET", "/api/owner/award-approvals",
      owner);
    assert.equal(ownerList.body.approvals[0].quote_id, "quote-sample-b");
    const ownerRisk = await call(env, "GET", "/api/owner/risk", owner);
    assert.equal(ownerRisk.body.pending_approvals[0].quote_id,
      "quote-sample-b");
    // Award by alias binds once approval exists.
    const done = await award(env, "rfq-sample-1", alias);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.trade.quote_id, "quote-sample-b");
    assert.equal(done.body.four_eyes.approval.quote_id, alias);
  });

test("directory private; newly approved participant is invitable; " +
  "invite picker loads it dynamically", async () => {
    const env = makeEnv({ ADMIN_TOKEN: "test-admin-token" });
    assert.equal((await call(env, "GET", "/api/participants")).status,
      401);
    assert.equal((await call(env, "GET", "/api/participants",
      { role: "market" })).status, 403);
    for (const who of [buyer, { role: "market" }]) {
      const boot = await call(env, "GET", "/api/bootstrap", who);
      assert.deepEqual(boot.body.participants, []);
    }
    const apply = await call(env, "POST", "/api/participants/apply", {
      body: { org_name: "Harbour Compute Ltd", type: "dealer",
        region: "HK", contact_email: "ops@harbour.example" } });
    assert.equal(apply.status, 201, JSON.stringify(apply.body));
    const pid = apply.body.application.participant_id;
    let dir = await call(env, "GET", "/api/participants", buyer);
    assert.equal(dir.status, 200);
    assert.ok(!dir.body.participants.some((x) => x.id === pid),
      "pending applicant must not be in the directory");
    const ok = await call(env, "POST",
      `/api/participants/${pid}/approve`,
      { headers: { "x-admin-token": "test-admin-token" } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    // Immediately invitable: directory carries the new firm...
    dir = await call(env, "GET", "/api/participants", buyer);
    const entry = dir.body.participants.find((x) => x.id === pid);
    assert.ok(entry, "newly approved participant in directory");
    // Anonymised invite option: invitable by id, name stays blind.
    assert.ok(!("name" in entry), "new firm name must stay blind");
    assert.ok(entry.label.startsWith("Verified dealer"));
    assert.equal(entry.role, "dealer");
    assert.equal(entry.verified, true);
    // ...and an RFQ inviting only them is visible to them.
    const created = await call(env, "POST", "/api/rfqs", { ...buyer,
      body: { gpu: "H100", quantity: 1, grade_minimum: "C",
        warranty_min_months: 0, max_lead_days: 60,
        delivery_city: "Austin", delivery_state: "TX",
        delivery_street: "1 Main St", invited_dealers: [pid] } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body.rfq.invited_dealers, [pid]);
    const seen = await call(env, "GET",
      `/api/rfqs/${created.body.rfq.id}`,
      { role: "dealer", actor: pid });
    assert.equal(seen.status, 200, JSON.stringify(seen.body));
    // Picker is dynamic: fetched directory, no hardcoded sample
    // roster, no client id->name map; sample logins untouched.
    const html = readFileSync(new URL("../web/index.html",
      import.meta.url), "utf8");
    assert.ok(html.includes('id="inviteOptions"'));
    assert.ok(html.includes('api("/api/participants")'));
    assert.ok(!html.includes('["dealer-a","dealer"'),
      "hardcoded invite roster removed");
    assert.ok(!html.includes("function participantName"),
      "client id->name map removed");
    assert.ok(html.includes("Buyer1-Sample-2026!"));
    assert.ok(html.includes("DealerE-Sample-2026!"));
  });

test("four-eyes pre-request: designate, approve, award; denied paths",
  async () => {
    const env = makeEnv(
      { FOUR_EYES_AWARD_THRESHOLD_CENTS: "15000000" });
    const id = await makeRfq(env);
    const q = await quote(env, id, dealerB, 21000000);
    assert.equal(q.status, 201, JSON.stringify(q.body));
    const quoteId = q.body.quote.id;
    // Only the creator may pre-request: a bidder and another
    // buyer are denied before any approval row exists.
    for (const who of [dealerB, buyer2]) {
      const r = await call(env, "POST",
        `/api/rfqs/${id}/award-approvals`,
        { ...who, body: { quote_id: quoteId,
          approver_id: "buyer-2" } });
      assert.ok([403, 404].includes(r.status),
        JSON.stringify(r.body));
    }
    // Ineligible approvers get the one generic error (creator,
    // invited bidder, unknown id) — no unmasking oracle.
    for (const bad of ["buyer-1", "dealer-a", "nobody"]) {
      const r = await call(env, "POST",
        `/api/rfqs/${id}/award-approvals`,
        { ...buyer, body: { quote_id: quoteId, approver_id: bad } });
      assert.equal(r.status, 422, bad);
      assert.equal(r.body.code, "invalid_approver");
    }
    // Creator designates buyer-2 before awarding.
    const req = await call(env, "POST",
      `/api/rfqs/${id}/award-approvals`,
      { ...buyer, body: { quote_id: quoteId,
        approver_id: "buyer-2" } });
    assert.equal(req.status, 201, JSON.stringify(req.body));
    assert.equal(req.body.approval.status, "pending");
    assert.equal(req.body.approval.approver_kind, "participant");
    assert.equal(req.body.approval.total_cents, undefined);
    assert.ok(req.body.approval.expires_at);
    // Re-requesting the same terms reuses the pending approval.
    const again = await call(env, "POST",
      `/api/rfqs/${id}/award-approvals`,
      { ...buyer, body: { quote_id: quoteId,
        approver_id: "buyer-2" } });
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.equal(again.body.approval.id, req.body.approval.id);
    // Award still blocked while pending; approver approves;
    // then the award binds exactly once.
    assert.equal((await award(env, id, quoteId)).status, 409);
    const ok = await call(env, "POST",
      `/api/award-approvals/${req.body.approval.id}/approve`,
      { ...buyer2, body: {} });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const done = await award(env, id, quoteId);
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.four_eyes.approval.status, "consumed");
  });
