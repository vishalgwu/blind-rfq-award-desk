// P1 fixes from the 2026-12-28 four-role audit (v1.2.11): roster
// blindness, intake secret-field redaction + owner edit/duplicates,
// owner GMV/escrow Sample split, collar checked/unchecked honesty,
// payment-evidence gate for non-Sample trades, audit cursor walk,
// list/detail scope + pagination, public KYB apply rate limit.
// Sample logins stay public/prefilled by design.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/worker.js";
import { redactPii } from "../src/intake.js";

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
  return { status: res.status, body: parsed, text };
}
const buyer = { role: "buyer", actor: "buyer-1" };
const dealerA = { role: "dealer", actor: "dealer-a" };
async function ownerHeaders(env) {
  const r = await call(env, "POST", "/api/auth/login", { body: {
    email: "owner@awarddesk.example",
    password: "Owner-Sample-2026!" } });
  assert.equal(r.status, 200, r.text);
  return { authorization: "Bearer " + r.body.session_token };
}

test("roster: buyer/dealer get counts + own + anonymised invites, " +
  "no other company names; counterparty named after award", async () => {
  const env = makeEnv();
  for (const who of [buyer, dealerA]) {
    const r = await call(env, "GET", "/api/participants", who);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body.counts, { buyers: 3, dealers: 5, total: 8 });
    assert.ok(r.body.self && r.body.self.is_self);
    const blob = JSON.stringify(r.body);
    for (const name of ["Northwind AI", "Helios Compute",
        "Vertex Labs", "Apex Silicon", "Meridian Hardware",
        "Cobalt Systems", "Ironpeak Trading", "Solstice Compute"])
      if (name !== r.body.self.name)
        assert.ok(!blob.includes(name), who.actor + " leak: " + name);
    // Invite options still carry id + role for the picker.
    const others = r.body.participants.filter((p) => !p.is_self);
    assert.ok(others.every((p) => p.id && p.role && p.label &&
      !("name" in p)));
  }
  // After award, the winner is a named counterparty for the buyer.
  const award = await call(env, "POST", "/api/rfqs/rfq-sample-1/award",
    { ...buyer, body: { quote_id: "quote-sample-b",
      binding_ack: true } });
  assert.equal(award.status, 200, award.text);
  const after = await call(env, "GET", "/api/participants", buyer);
  const winner = after.body.participants
    .find((p) => p.id === "dealer-b");
  assert.equal(winner.is_counterparty, true);
  assert.equal(winner.name, "Meridian Hardware");
  const loser = after.body.participants.find((p) => p.id === "dealer-a");
  assert.ok(!("name" in loser), "loser stays blind");
  // Owner keeps the full named roster.
  const owner = await call(env, "GET", "/api/owner/participants",
    { headers: await ownerHeaders(env) });
  assert.equal(owner.body.participants.length, 8);
  assert.ok(owner.body.participants.every((p) => p.name));
});

test("intake: secret-like unknown fields redacted everywhere, " +
  "benign unknown fields kept", async () => {
  // Unit: CSV header/row, JSON key, benign values untouched.
  const csv = redactPii("gpu,unknown_secret_col,dock_code\n" +
    "H100,STRIP_ME_VALUE,DOCK-9\nH200,SECOND_SECRET,DOCK-10").redacted;
  assert.ok(!csv.includes("STRIP_ME_VALUE") &&
    !csv.includes("SECOND_SECRET") && csv.includes("DOCK-9"));
  const env = makeEnv();
  const res = await call(env, "POST", "/api/intake",
    { ...dealerA, body: { source_type: "csv", intent: "inventory",
      content_text: "gpu,quantity,condition,unit_price_usd," +
        "location_state,unknown_secret_col,dock_code\n" +
        "H100,6,USED,208000,TX,STRIP_ME_VALUE,DOCK-9" } });
  assert.equal(res.status, 201, res.text);
  assert.ok(!JSON.stringify(res.body).includes("STRIP_ME_VALUE"),
    "secret value in intake response");
  assert.equal(res.body.extraction.fields.unknown_fields.dock_code,
    "DOCK-9");
  assert.equal(
    res.body.extraction.fields.unknown_fields.unknown_secret_col,
    "[REDACTED:credential]");
  const row = env.DB._sqlite.prepare(
    "SELECT redacted_content, extraction_json FROM " +
    "intake_submissions WHERE id = ?").get(res.body.intake_id);
  assert.ok(!row.redacted_content.includes("STRIP_ME_VALUE"),
    "secret value stored");
  assert.ok(!row.extraction_json.includes("STRIP_ME_VALUE"));
  const json = await call(env, "POST", "/api/intake",
    { ...buyer, body: { source_type: "json", intent: "rfq",
      content_text: JSON.stringify({ side: "buy", gpu: "H100",
        quantity: 2, grade: "USED", warranty_months: 12,
        max_lead_days: 45, delivery_city: "Austin",
        delivery_state: "TX", api_token: "STRIP_ME_TOKEN",
        nested: { client_secret: "STRIP_ME_NESTED" },
        dock_code: "DOCK-77" }) } });
  assert.equal(json.status, 201, json.text);
  assert.ok(!JSON.stringify(json.body).includes("STRIP_ME"),
    "secret value in JSON intake response");
  assert.equal(json.body.extraction.fields.unknown_fields.dock_code,
    "DOCK-77");
});

test("owner intake: edit-before-approve + duplicate flag", async () => {
  const env = makeEnv();
  const headers = await ownerHeaders(env);
  const content = "Need 4 H100 nodes USED in Austin TX, " +
    "12 months warranty, 45 days lead";
  const first = await call(env, "POST", "/api/intake",
    { ...buyer, body: { source_type: "text", intent: "rfq",
      content_text: content } });
  assert.equal(first.status, 201, first.text);
  const dup = await call(env, "POST", "/api/intake",
    { ...buyer, body: { source_type: "text", intent: "rfq",
      content_text: content } });
  assert.equal(dup.status, 201, dup.text);
  const list = await call(env, "GET", "/api/owner/intake?limit=50",
    { headers });
  const dupRow = list.body.intake
    .find((r) => r.intake_id === dup.body.intake_id);
  assert.equal(dupRow.duplicate_of, first.body.intake_id);
  const firstRow = list.body.intake
    .find((r) => r.intake_id === first.body.intake_id);
  assert.equal(firstRow.duplicate_of, null);
  // Edit a field, then approve.
  const edit = await call(env, "POST",
    "/api/owner/intake/" + first.body.intake_id + "/edit",
    { headers, body: { fields: { quantity: 6,
      delivery_city: "Dallas" } } });
  assert.equal(edit.status, 200, edit.text);
  assert.equal(edit.body.intake.extraction.fields.quantity, 6);
  assert.equal(edit.body.intake.extraction.fields.delivery_city,
    "Dallas");
  // Invalid / non-editable / secret edits refused, nothing saved.
  for (const fields of [{ quantity: 0 }, { unknown_fields: {} },
      { api_secret: "x" }, { quantity: { nested: 1 } }]) {
    const bad = await call(env, "POST",
      "/api/owner/intake/" + first.body.intake_id + "/edit",
      { headers, body: { fields } });
    assert.equal(bad.status, 422, JSON.stringify(fields) + bad.text);
  }
  const approve = await call(env, "POST",
    "/api/owner/intake/" + first.body.intake_id + "/approve",
    { headers, body: {} });
  assert.equal(approve.status, 200, approve.text);
  // Buyer/dealer cannot use the owner edit route.
  const forbidden = await call(env, "POST",
    "/api/owner/intake/" + dup.body.intake_id + "/edit",
    { ...buyer, body: { fields: { quantity: 1 } } });
  assert.ok([401, 403].includes(forbidden.status), forbidden.text);
});

test("owner overview: real vs Sample money split + collar honesty",
  async () => {
    const env = makeEnv();
    const headers = await ownerHeaders(env);
    const award = await call(env, "POST",
      "/api/rfqs/rfq-sample-1/award",
      { ...buyer, body: { quote_id: "quote-sample-b",
        binding_ack: true } });
    assert.equal(award.status, 200, award.text);
    const tradeId = award.body.trade.id;
    const pay = await call(env, "POST",
      "/api/trades/" + tradeId + "/transition",
      { ...buyer, body: { to: "payment_secured" } });
    assert.equal(pay.status, 200, pay.text); // Sample: no evidence
    const ov = await call(env, "GET", "/api/owner/overview",
      { headers });
    const k = ov.body.kpis;
    assert.equal(k.gmv_cents, 85200000);
    assert.equal(k.gmv_sample_cents, 85200000);
    assert.equal(k.gmv_real_cents, 0);
    assert.equal(k.fees_sample_cents, k.fees_cents);
    assert.equal(k.fees_real_cents, 0);
    assert.equal(k.escrow_sample_cents, 85200000);
    assert.equal(k.escrow_real_cents, 0);
    assert.equal(k.trades_sample, 1);
    assert.equal(k.trades_real, 0);
    // Collar counts partition the quote book.
    assert.equal(k.collar_checked + k.collar_unchecked, k.quotes);
    assert.equal(k.collar_within + k.collar_flagged,
      k.collar_checked);
    assert.equal(k.collar_no_reference + k.collar_not_checked,
      k.collar_unchecked);
  });

test("escrow gate: non-Sample payment_secured needs evidence, " +
  "Sample stays one-click", async () => {
  const env = makeEnv();
  const apply = async (org, type, email) => {
    const r = await call(env, "POST", "/api/participants/apply",
      { body: { org_name: org, type, region: "US-TX",
        contact_email: email } });
    assert.equal(r.status, 201, r.text);
    const pid = r.body.application.participant_id;
    const ok = await call(env, "POST",
      "/api/participants/" + pid + "/approve",
      { headers: { "x-admin-token": "test-admin-token" } });
    assert.equal(ok.status, 200, ok.text);
    return pid;
  };
  const realBuyer = await apply("Real Buyer Inc", "buyer",
    "ops@realbuyer.example");
  const realDealer = await apply("Real Dealer Inc", "dealer",
    "ops@realdealer.example");
  const rb = { role: "buyer", actor: realBuyer };
  const rd = { role: "dealer", actor: realDealer };
  const created = await call(env, "POST", "/api/rfqs", { ...rb,
    body: { gpu: "H100", quantity: 1, grade_minimum: "C",
      warranty_min_months: 0, max_lead_days: 60,
      delivery_city: "Austin", delivery_state: "TX",
      delivery_street: "1 Main St",
      invited_dealers: [realDealer] } });
  assert.equal(created.status, 201, created.text);
  const rfqId = created.body.rfq.id;
  const quote = await call(env, "POST",
    "/api/rfqs/" + rfqId + "/quotes", { ...rd,
      body: { unit_cents: 15000000, shipping_cents: 0, grade: "C",
        lead_days: 30, warranty_months: 12 } });
  assert.equal(quote.status, 201, quote.text);
  const award = await call(env, "POST",
    "/api/rfqs/" + rfqId + "/award",
    { ...rb, body: { quote_id: quote.body.quote.id,
      binding_ack: true } });
  assert.equal(award.status, 200, award.text);
  assert.equal(award.body.trade.sample, false);
  const tradeId = award.body.trade.id;
  const noEvidence = await call(env, "POST",
    "/api/trades/" + tradeId + "/transition",
    { ...rb, body: { to: "payment_secured" } });
  assert.equal(noEvidence.status, 422, noEvidence.text);
  assert.equal(noEvidence.body.code,
    "payment_evidence_required");
  const bogusDoc = await call(env, "POST",
    "/api/trades/" + tradeId + "/transition",
    { ...rb, body: { to: "payment_secured",
      payment_evidence: { reference: "WIRE-123",
        document_id: "doc-does-not-exist" } } });
  assert.equal(bogusDoc.status, 422, bogusDoc.text);
  const withEvidence = await call(env, "POST",
    "/api/trades/" + tradeId + "/transition",
    { ...rb, body: { to: "payment_secured",
      payment_evidence: { reference: "WIRE-2026-123" } } });
  assert.equal(withEvidence.status, 200, withEvidence.text);
  const detail = await call(env, "GET", "/api/rfqs/" + rfqId, rb);
  assert.equal(detail.body.trade.payment_evidence.reference,
    "WIRE-2026-123");
  assert.equal(detail.body.trade.status, "payment_secured");
  // Real escrow now counts as real in the owner split.
  const ov = await call(env, "GET", "/api/owner/overview",
    { headers: await ownerHeaders(env) });
  assert.equal(ov.body.kpis.escrow_real_cents, 15000000);
  assert.equal(ov.body.kpis.gmv_real_cents, 15000000);
});

test("owner audit cursor walk reaches every event exactly once",
  async () => {
    const env = makeEnv();
    const headers = await ownerHeaders(env);
    await call(env, "GET", "/api/owner/overview", { headers });
    const seen = new Set();
    let before = null, total = null, pages = 0;
    for (;;) {
      const path = "/api/owner/audit?limit=7" +
        (before ? "&before=" + encodeURIComponent(before) : "");
      const r = await call(env, "GET", path, { headers });
      assert.equal(r.status, 200, r.text);
      total = r.body.total;
      for (const e of r.body.audit) {
        assert.ok(!seen.has(e.id), "duplicate event " + e.id);
        seen.add(e.id);
      }
      pages++;
      assert.ok(pages < 100, "cursor walk must terminate");
      if (!r.body.has_more) break;
      assert.ok(r.body.next_before, "has_more needs a cursor");
      before = r.body.next_before;
    }
    assert.equal(seen.size, total);
    assert.ok(pages > 1, "walk used multiple pages");
  });

test("list scope = detail scope; pagination pages are disjoint",
  async () => {
    const env = makeEnv();
    const all = await call(env, "GET", "/api/rfqs?limit=100", dealerA);
    assert.equal(all.status, 200, all.text);
    assert.equal(all.body.total, all.body.rfqs.length);
    for (const item of all.body.rfqs) {
      const d = await call(env, "GET",
        "/api/rfqs/" + item.rfq.id, dealerA);
      assert.equal(d.status, 200,
        "listed but not openable: " + item.rfq.id);
    }
    const p1 = await call(env, "GET",
      "/api/rfqs?limit=10&offset=0", dealerA);
    const p2 = await call(env, "GET",
      "/api/rfqs?limit=10&offset=10", dealerA);
    assert.equal(p1.body.total, all.body.total);
    const ids1 = new Set(p1.body.rfqs.map((x) => x.rfq.id));
    assert.ok(p2.body.rfqs.every((x) => !ids1.has(x.rfq.id)),
      "pages overlap");
    // Stable order across repeated loads.
    const again = await call(env, "GET",
      "/api/rfqs?limit=10&offset=0", dealerA);
    assert.deepEqual(again.body.rfqs.map((x) => x.rfq.id),
      p1.body.rfqs.map((x) => x.rfq.id));
  });

test("public KYB apply: tight rate limit, no account before approval",
  async () => {
    const env = makeEnv({ RATE_LIMIT_APPLY_PER_MIN: "2" });
    const ip = { "cf-connecting-ip": "203.0.113.77" };
    for (let i = 0; i < 2; i++) {
      const r = await call(env, "POST", "/api/participants/apply",
        { headers: ip, body: { org_name: "Apply Co " + i,
          type: "dealer", region: "HK",
          contact_email: "ops" + i + "@apply.example" } });
      assert.equal(r.status, 201, r.text);
      assert.equal(r.body.application.kyb_status, "pending");
    }
    const third = await call(env, "POST", "/api/participants/apply",
      { headers: ip, body: { org_name: "Apply Co 3",
        type: "dealer", region: "HK",
        contact_email: "ops3@apply.example" } });
    assert.equal(third.status, 429, third.text);
  });

test("sample-1 consistency: list = detail = activity figures",
  async () => {
    const env = makeEnv();
    const award = await call(env, "POST",
      "/api/rfqs/rfq-sample-1/award",
      { ...buyer, body: { quote_id: "quote-sample-b",
        binding_ack: true } });
    assert.equal(award.status, 200, award.text);
    const list = await call(env, "GET", "/api/rfqs?limit=100", buyer);
    const listed = list.body.rfqs
      .find((x) => x.rfq.id === "rfq-sample-1");
    const detail = await call(env, "GET",
      "/api/rfqs/rfq-sample-1", buyer);
    assert.equal(listed.rfq.quantity, 4);
    assert.equal(detail.body.rfq.quantity, listed.rfq.quantity);
    assert.equal(detail.body.trade.quantity, 4);
    assert.equal(detail.body.trade.unit_cents, 21300000);
    assert.equal(detail.body.trade.total_cents, 85200000);
    assert.equal(detail.body.trade.winner_id, "dealer-b");
    const accepted = detail.body.quotes
      .find((q) => q.status === "accepted");
    assert.equal(accepted.landed_total_cents,
      detail.body.trade.total_cents);
    const activity = await call(env, "GET",
      "/api/activity?limit=100", buyer);
    const blob = JSON.stringify((activity.body.activity || [])
      .filter((e) => e.rfq_id === "rfq-sample-1"));
    assert.ok(blob.includes("85200000") || blob.includes("852000"),
      "activity carries the same accepted total");
    assert.ok(!blob.includes("20500000") &&
      !blob.includes("205000000"),
      "non-compliant $205k quote must not appear as the award");
    // Binding total/ETA never blank.
    assert.ok(detail.body.trade.total_cents > 0);
    assert.ok(detail.body.trade.expected_eta_at,
      "ETA falls back to award + winner lead days");
    assert.equal(detail.body.trade.winner_lead_days, 30);
  });

test("activity scope = detail scope for buyer and dealer", async () => {
  const env = makeEnv();
  for (const who of [buyer, dealerA,
      { role: "dealer", actor: "dealer-c" }]) {
    const act = await call(env, "GET", "/api/activity?limit=200", who);
    assert.equal(act.status, 200, act.text);
    const ids = [...new Set((act.body.activity || [])
      .map((e) => e.rfq_id).filter(Boolean))];
    for (const id of ids) {
      const d = await call(env, "GET", "/api/rfqs/" + id, who);
      assert.equal(d.status, 200,
        who.actor + " activity row not openable: " + id);
    }
  }
});

test("legacy invited_dealers formats: list membership = detail access",
  async () => {
    const env = makeEnv();
    const db = env.DB._sqlite;
    // Non-Sample so the sample redistribution migration does not
    // rewrite these legacy fixtures back to canonical invite lists.
    db.prepare("UPDATE rfqs SET is_sample = 0 WHERE id IN " +
      "('rfq-sample-3','rfq-sample-4','rfq-sample-5')").run();
    db.prepare("UPDATE rfqs SET invited_dealers = ? WHERE id = ?")
      .run('"buyer-1"', "rfq-sample-3");
    db.prepare("UPDATE rfqs SET invited_dealers = ? WHERE id = ?")
      .run(JSON.stringify('["buyer-1"]'), "rfq-sample-4");
    db.prepare("UPDATE rfqs SET invited_dealers = ? WHERE id = ?")
      .run('["buyer-1",]', "rfq-sample-5");
    const list = await call(env, "GET", "/api/rfqs?limit=100", buyer);
    const ids = new Set(list.body.rfqs.map((x) => x.rfq.id));
    for (const id of ["rfq-sample-3", "rfq-sample-4", "rfq-sample-5"]) {
      assert.ok(ids.has(id), id + " should be list-visible");
      const detail = await call(env, "GET", "/api/rfqs/" + id, buyer);
      assert.equal(detail.status, 200, id + " detail must not 404");
    }
  });

test("notifications and owner intake buttons use visible scope / ids",
  async () => {
    const env = makeEnv();
    env.DB._sqlite.prepare(
      "INSERT INTO notifications (recipient_id, event_type, rfq_id, " +
      "detail_json, created_at, channel, status) VALUES " +
      "('buyer-1','award','rfq-sample-3','{}'," +
      "'2026-12-28T00:00:00.000Z','in_app','sent')").run();
    const notes = await call(env, "GET", "/api/notifications?limit=200",
      buyer);
    assert.equal(notes.status, 200, notes.text);
    assert.ok(!notes.body.notifications
      .some((n) => n.rfq_id === "rfq-sample-3"),
      "notification must not expose a non-visible RFQ");
    const ownerHtml = readFileSync(
      new URL("../owner/index.html", import.meta.url), "utf8");
    assert.ok(ownerHtml.includes(
      'data-intake-approve="${esc(r.intake_id)}"'));
    assert.ok(ownerHtml.includes(
      'data-intake-edit="${esc(r.intake_id)}"'));
    assert.ok(ownerHtml.includes(
      'data-intake-reject="${esc(r.intake_id)}"'));
  });
