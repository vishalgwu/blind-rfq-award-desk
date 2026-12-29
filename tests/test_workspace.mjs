// Workspace tests: watchlists/alerts, RFQ templates, API keys,
// signed webhook outbox, fleet register. Real worker + schema,
// in-memory fake D1 (same harness shape as test_worker.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createHash, createHmac } from "node:crypto";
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
      return { success: true, meta: { changes: Number(info.changes),
        last_row_id: Number(info.lastInsertRowid) } };
    },
    _batchResult() {
      if (/^\s*select/i.test(sql))
        return { success: true,
          results: sqlite.prepare(sql).all(...binds).map((r) => ({ ...r })),
          meta: { changes: 0 } };
      const info = sqlite.prepare(sql).run(...binds);
      return { success: true, results: [],
        meta: { changes: Number(info.changes) } };
    },
  });
  return { _sqlite: sqlite, prepare: (sql) => wrap(sql),
    async batch(stmts) {
      sqlite.exec("BEGIN");
      try {
        const out = stmts.map((s) => s._batchResult());
        sqlite.exec("COMMIT"); return out;
      } catch (err) { sqlite.exec("ROLLBACK"); throw err; }
    } };
}
function makeEnv(schema) {
  return { AUTH_ALLOW_HEADER_ACTORS: "1", ADMIN_TOKEN: "test-admin",
    DB: fakeD1(schema),
    ASSETS: { fetch: async () => new Response("static") } };
}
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
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* static */ }
  return { status: res.status, body: parsed, text };
}
const buyer = { role: "buyer", actor: "buyer-1" };
const buyer2 = { role: "buyer", actor: "buyer-2" };
const dealerA = { role: "dealer", actor: "dealer-a" };
const dealerB = { role: "dealer", actor: "dealer-b" };
const RFQ_BODY = { side: "buy", gpu: "H100", quantity: 2,
  grade_minimum: "C", warranty_min_months: 12, max_lead_days: 45,
  delivery_city: "Austin", delivery_state: "TX",
  delivery_street: "1 Test Way", invited_dealers: ["dealer-a"] };
function canonical(obj) {
  if (obj === null || typeof obj !== "object") return JSON.stringify(obj);
  if (Array.isArray(obj)) return "[" + obj.map(canonical).join(",") + "]";
  return "{" + Object.keys(obj).sort()
    .map((k) => JSON.stringify(k) + ":" + canonical(obj[k])).join(",") + "}";
}
function verifySignature(secret, payload, signature) {
  const key = createHash("sha256").update(secret).digest();
  const expect = "sha256=" + createHmac("sha256", key)
    .update(canonical(payload)).digest("hex");
  assert.equal(signature, expect);
}
async function notifications(env, who) {
  const r = await call(env, "GET", "/api/notifications?limit=200", who);
  assert.equal(r.status, 200, r.text);
  return r.body.notifications;
}

test("watchlist: cited-price alert on create, deduped, isolated", async () => {
  const env = makeEnv();
  // H100 used node: appraisal 19.5M and median ask 19.6M are
  // separate lanes; cited median is the median-ask lane only.
  const created = await call(env, "POST", "/api/watchlists", { ...buyer,
    body: { gpu: "H100", condition: "used", max_price_cents: 20000000 } });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.watchlist.grade, "C");
  assert.equal(created.body.cited_evaluation.alerted, true);
  assert.equal(created.body.cited_evaluation.cited_median_cents, 19600000);
  const notes = await notifications(env, buyer);
  const alert = notes.find((n) => n.event_type === "price_alert");
  assert.ok(alert && alert.detail.cited_median_cents === 19600000);
  assert.match(alert.detail.label, /Cited median/);
  const again = await call(env, "POST", "/api/watchlists/evaluate",
    { ...buyer, body: {} });
  assert.equal(again.body.results[0].alerted, false);
  assert.equal(again.body.results[0].deduped, true);
  assert.equal(created.body.cited_evaluation.cited_metric, "median_ask");
  // A100 used node: median ask $68,750 vs appraisal $95,200. A $70k
  // max alerts on the median-ask lane; the blended $81,975 would not.
  const a100 = await call(env, "POST", "/api/watchlists", { ...buyer,
    body: { gpu: "A100", condition: "used", max_price_cents: 7000000 } });
  assert.equal(a100.body.cited_evaluation.cited_median_cents, 6875000);
  assert.equal(a100.body.cited_evaluation.cited_metric, "median_ask");
  assert.equal(a100.body.cited_evaluation.alerted, true);
  // Above-max watch does not alert; invalid input rejected.
  const high = await call(env, "POST", "/api/watchlists", { ...buyer,
    body: { gpu: "H100", condition: "new", max_price_cents: 100 } });
  assert.equal(high.body.cited_evaluation.alerted, false);
  assert.equal((await call(env, "POST", "/api/watchlists", { ...buyer,
    body: { gpu: "H100", condition: "shiny", max_price_cents: 1 } }))
    .status, 422);
  assert.equal((await call(env, "POST", "/api/watchlists", { ...buyer,
    body: { gpu: "H100", condition: "used", max_price_cents: 0 } }))
    .status, 422);
  // Isolation + pause.
  const other = await call(env, "GET", "/api/watchlists", buyer2);
  assert.deepEqual(other.body.watchlists, []);
  const id = created.body.watchlist.id;
  assert.equal((await call(env, "POST",
    `/api/watchlists/${id}/pause`, { ...buyer2, body: {} })).status, 404);
  const paused = await call(env, "POST", `/api/watchlists/${id}/pause`,
    { ...buyer, body: {} });
  assert.equal(paused.body.watchlist.status, "paused");
});

test("watchlist RFQ alert: invited only, grade floor respected", async () => {
  const env = makeEnv();
  for (const who of [dealerA, dealerB]) {
    const w = await call(env, "POST", "/api/watchlists", { ...who,
      body: { gpu: "H100", condition: "used", side: "buy",
        max_price_cents: 99000000 } });
    assert.equal(w.status, 201, w.text);
  }
  const rfq = await call(env, "POST", "/api/rfqs",
    { ...buyer, body: RFQ_BODY });
  assert.equal(rfq.status, 201, rfq.text);
  const aNotes = await notifications(env, dealerA);
  assert.ok(aNotes.some((n) => n.event_type === "watchlist_alert" &&
    n.rfq_id === rfq.body.rfq.id));
  const bNotes = await notifications(env, dealerB);
  assert.ok(!bNotes.some((n) => n.rfq_id === rfq.body.rfq.id),
    "uninvited dealer must learn nothing about the RFQ");
  // Grade-B-minimum RFQ does not match a used/C watch.
  const rfq2 = await call(env, "POST", "/api/rfqs", { ...buyer,
    body: { ...RFQ_BODY, grade_minimum: "B" } });
  const a2 = await notifications(env, dealerA);
  assert.ok(!a2.some((n) => n.event_type === "watchlist_alert" &&
    n.rfq_id === rfq2.body.rfq.id));
});

test("quote price alert goes to creator only", async () => {
  const env = makeEnv();
  await call(env, "POST", "/api/watchlists", { ...buyer,
    body: { gpu: "H100", condition: "used", max_price_cents: 21000000 } });
  const rfq = await call(env, "POST", "/api/rfqs",
    { ...buyer, body: RFQ_BODY });
  const quote = await call(env, "POST",
    `/api/rfqs/${rfq.body.rfq.id}/quotes`, { ...dealerA,
      body: { unit_cents: 20500000, shipping_cents: 0, grade: "C",
        lead_days: 30, warranty_months: 12 } });
  assert.equal(quote.status, 201, quote.text);
  const notes = await notifications(env, buyer);
  const alert = notes.find((n) => n.event_type === "price_alert" &&
    n.detail.quote_id);
  assert.ok(alert && alert.detail.unit_cents === 20500000);
  assert.equal(alert.detail.dealer_id, undefined);
  assert.equal(alert.detail.dealer_name, undefined);
  assert.equal(alert.detail.anonymised, true);
  // Only the opaque alias, never the real quote id.
  assert.match(alert.detail.quote_id, /^quote-anon-[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(alert).includes(quote.body.quote.id));
  assert.ok(!JSON.stringify(alert).includes("dealer-a"));
  const rival = await notifications(env, dealerB);
  assert.ok(!rival.some((n) => n.detail && n.detail.unit_cents));
});

test("templates: save, duplicate, instantiate with overrides", async () => {
  const env = makeEnv();
  const payload = { ...RFQ_BODY };
  const created = await call(env, "POST", "/api/rfq-templates",
    { ...buyer, body: { name: "Austin H100", payload } });
  assert.equal(created.status, 201, created.text);
  assert.equal((await call(env, "POST", "/api/rfq-templates",
    { ...buyer, body: { name: "Austin H100", payload } })).status, 409);
  assert.equal((await call(env, "POST", "/api/rfq-templates",
    { ...buyer, body: { name: "bad", payload: { nope: 1 } } })).status,
    422);
  const id = created.body.template.id;
  assert.equal((await call(env, "POST",
    `/api/rfq-templates/${id}/instantiate`,
    { ...buyer2, body: {} })).status, 404);
  const made = await call(env, "POST",
    `/api/rfq-templates/${id}/instantiate`,
    { ...buyer, body: { overrides: { quantity: 5 } } });
  assert.equal(made.status, 201, made.text);
  assert.equal(made.body.rfq.quantity, 5);
  assert.equal(made.body.rfq.gpu, "H100");
  const list = await call(env, "GET", "/api/rfq-templates", buyer);
  assert.equal(list.body.templates.length, 1);
});

test("api keys: scoped auth, hash-only, revoke, no credential minting",
  async () => {
    const env = makeEnv();
    const read = await call(env, "POST", "/api/api-keys", { ...buyer,
      body: { name: "reader", scopes: ["read"] } });
    assert.equal(read.status, 201, read.text);
    assert.match(read.body.secret, /^ak_/);
    const list = await call(env, "GET", "/api/api-keys", buyer);
    assert.ok(!list.text.includes(read.body.secret));
    assert.ok(!list.text.includes("key_hash"));
    const readH = { "x-api-key": read.body.secret };
    assert.equal((await call(env, "GET", "/api/rfqs",
      { headers: readH })).status, 200);
    assert.equal((await call(env, "POST", "/api/rfqs",
      { headers: readH, body: RFQ_BODY })).status, 403);
    const write = await call(env, "POST", "/api/api-keys", { ...buyer,
      body: { name: "writer", scopes: ["write"] } });
    const writeH = { authorization: "Bearer " + write.body.secret };
    assert.equal((await call(env, "POST", "/api/watchlists",
      { headers: writeH,
        body: { gpu: "A100", condition: "used",
          max_price_cents: 99000000 } })).status, 201);
    assert.equal((await call(env, "POST", "/api/api-keys",
      { headers: writeH, body: { name: "x" } })).status, 403);
    assert.equal((await call(env, "POST",
      "/api/rfqs/rfq-sample-1/award",
      { headers: writeH, body: { binding_ack: true } })).status, 403);
    assert.equal((await call(env, "GET", "/api/rfqs",
      { headers: { "x-api-key": "ak_wrong" } })).status, 401);
    const revoked = await call(env, "POST",
      `/api/api-keys/${read.body.api_key.id}/revoke`,
      { ...buyer, body: {} });
    assert.equal(revoked.body.api_key.status, "revoked");
    assert.equal((await call(env, "GET", "/api/rfqs",
      { headers: readH })).status, 401);
    assert.equal((await call(env, "POST", "/api/api-keys", { ...buyer,
      body: { name: "bad", scopes: ["admin"] } })).status, 422);
  });

// Mocked receiver: records every POST the worker makes.
function mockReceiver(handler) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    return handler(url, opts, calls.length);
  };
  return { calls, restore: () => { globalThis.fetch = realFetch; } };
}
async function makeHook(env, who, events = ["price_alert"]) {
  const hook = await call(env, "POST", "/api/webhooks", { ...who,
    body: { name: "alerts", url: "https://example.com/hook",
      event_types: events } });
  assert.equal(hook.status, 201, hook.text);
  return hook.body;
}

test("webhooks: signed delivery really POSTs, test, disable, " +
  "validation", async () => {
    const env = makeEnv();
    const rx = mockReceiver(() => new Response("ok", { status: 200 }));
    try {
    assert.equal((await call(env, "POST", "/api/webhooks", { ...buyer,
      body: { name: "bad", url: "http://example.com/hook" } })).status,
      422);
    const hook = await call(env, "POST", "/api/webhooks", { ...buyer,
      body: { name: "alerts", url: "https://example.com/hook",
        event_types: ["price_alert"] } });
    assert.equal(hook.status, 201, hook.text);
    assert.match(hook.body.secret, /^whsec_/);
    const list = await call(env, "GET", "/api/webhooks", buyer);
    assert.ok(!list.text.includes(hook.body.secret));
    assert.ok(!list.text.includes("secret_hash"));
    // Cited price alert POSTs a signed delivery immediately.
    await call(env, "POST", "/api/watchlists", { ...buyer,
      body: { gpu: "H100", condition: "used",
        max_price_cents: 20000000 } });
    assert.equal(rx.calls.length, 1);
    assert.equal(rx.calls[0].url, "https://example.com/hook");
    assert.equal(rx.calls[0].opts.method, "POST");
    assert.equal(rx.calls[0].opts.redirect, "manual");
    const deliveries = await call(env, "GET",
      "/api/webhooks/deliveries", buyer);
    assert.equal(deliveries.body.deliveries.length, 1);
    const d = deliveries.body.deliveries[0];
    assert.equal(d.status, "sent");
    assert.equal(d.attempts, 1);
    assert.equal(d.last_status_code, 200);
    assert.equal(d.last_error, null);
    assert.ok(d.sent_at && d.last_attempt_at);
    assert.equal(d.event_type, "price_alert");
    verifySignature(hook.body.secret, d.payload, d.signature);
    // Header signature verifies over the raw body as sent.
    assert.equal(
      rx.calls[0].opts.headers["x-blind-rfq-signature"], d.signature);
    assert.equal(rx.calls[0].opts.headers["x-blind-rfq-event"],
      "price_alert");
    assert.equal(rx.calls[0].opts.body, canonical(d.payload));
    const other = await call(env, "GET", "/api/webhooks/deliveries",
      buyer2);
    assert.deepEqual(other.body.deliveries, []);
    const testD = await call(env, "POST",
      `/api/webhooks/${hook.body.webhook.id}/test`, { ...buyer, body: {} });
    assert.equal(testD.status, 201, testD.text);
    assert.equal(testD.body.delivery.status, "sent");
    assert.equal(testD.body.delivery.attempts, 1);
    verifySignature(hook.body.secret, testD.body.delivery.payload,
      testD.body.delivery.signature);
    await call(env, "POST",
      `/api/webhooks/${hook.body.webhook.id}/disable`,
      { ...buyer, body: {} });
    assert.equal((await call(env, "POST",
      `/api/webhooks/${hook.body.webhook.id}/test`,
      { ...buyer, body: {} })).status, 409);
    // Mutations + attempts are audit-logged.
    const events = env.DB._sqlite.prepare(
      "SELECT event FROM audit_events WHERE entity_type IN " +
      "('webhook','webhook_delivery') ORDER BY id").all()
      .map((r) => r.event);
    assert.ok(events.includes("webhook_created"));
    assert.ok(events.includes("webhook_delivery_sent"));
    assert.ok(events.includes("webhook_test_sent"));
    assert.ok(events.includes("webhook_disabled"));
    } finally { rx.restore(); }
  });

test("fleet register: cited-median valuation, serial, isolation",
  async () => {
    const env = makeEnv();
    const created = await call(env, "POST", "/api/fleet", { ...dealerA,
      body: { serial: "SN-001", gpu: "H100", condition: "used",
        asset_type: "node", location_city: "Austin",
        location_state: "TX", location_country: "US" } });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.body.asset.valuation.value_cents, 19600000);
    assert.equal(created.body.asset.valuation.n, 1);
    assert.equal(created.body.asset.valuation.metric, "median_ask");
    assert.deepEqual(created.body.asset.valuation.sources, ["FastGPU"]);
    assert.match(created.body.asset.valuation.label, /Cited median/);
    assert.equal((await call(env, "POST", "/api/fleet", { ...dealerA,
      body: { serial: "SN-001", gpu: "A100", condition: "used",
        location_city: "Dallas" } })).status, 409);
    // Same serial under another participant is a different register.
    // A100 used valuation is the $68,750 median-ask lane, never the
    // $81,975 blend with the $95,200 appraisal.
    const a100 = await call(env, "POST", "/api/fleet", { ...dealerB,
      body: { serial: "SN-001", gpu: "A100", condition: "used",
        location_city: "Dallas" } });
    assert.equal(a100.status, 201);
    assert.equal(a100.body.asset.valuation.value_cents, 6875000);
    assert.equal(a100.body.asset.valuation.metric, "median_ask");
    assert.equal(a100.body.asset.valuation.n, 1);
    assert.deepEqual(a100.body.asset.valuation.sources, ["FastGPU"]);
    // No cited refurbished lane: value stays null, never invented.
    const refurb = await call(env, "POST", "/api/fleet", { ...dealerA,
      body: { serial: "SN-002", gpu: "H100", condition: "refurbished",
        location_city: "Austin" } });
    assert.equal(refurb.body.asset.valuation.value_cents, null);
    const id = created.body.asset.id;
    assert.equal((await call(env, "GET", `/api/fleet/${id}`, dealerB))
      .status, 404);
    const updated = await call(env, "POST", `/api/fleet/${id}/update`,
      { ...dealerA, body: { status: "listed" } });
    assert.equal(updated.body.asset.status, "listed");
    const list = await call(env, "GET", "/api/fleet", dealerA);
    assert.equal(list.body.summary.count, 2);
    assert.equal(list.body.summary.total_valuation_cents, 19600000);
  });

test("owner workspace: counts + fleet, no secrets, owner-only", async () => {
  const env = makeEnv();
  await call(env, "POST", "/api/fleet", { ...dealerA,
    body: { serial: "SN-OWN", gpu: "H100", condition: "used",
      location_city: "Austin" } });
  await call(env, "POST", "/api/api-keys", { ...buyer,
    body: { name: "reader" } });
  assert.equal((await call(env, "GET", "/api/owner/workspace", buyer))
    .status, 401);
  const login = await call(env, "POST", "/api/auth/login",
    { body: { email: "owner@awarddesk.example",
      password: "Owner-Sample-2026!" } });
  assert.equal(login.status, 200, login.text);
  const ws = await call(env, "GET", "/api/owner/workspace",
    { headers: { authorization: "Bearer " + login.body.session_token } });
  assert.equal(ws.status, 200, ws.text);
  assert.equal(ws.body.counts.fleet_assets, 1);
  assert.equal(ws.body.counts.api_keys_active, 1);
  assert.equal(ws.body.fleet[0].valuation.value_cents, 19600000);
  assert.ok(!ws.text.includes("key_hash"));
  assert.ok(!ws.text.includes("secret_hash"));
});

test("migration: pre-alert notifications table rebuilt, rows kept",
  async () => {
    // Old schema: no alert event types, no workspace tables.
    let old = SCHEMA.replace(
      "('rfq_published','quote_deadline','award','watchlist_alert',\n" +
      "                   'price_alert')",
      "('rfq_published','quote_deadline','award')");
    const cut = old.indexOf("-- Watchlists, RFQ templates");
    old = old.slice(0, cut);
    const env = makeEnv(old);
    env.DB._sqlite.exec(
      "INSERT INTO notifications (recipient_id, event_type, rfq_id," +
      " detail_json, created_at) VALUES ('buyer-1','award',NULL,'{}'," +
      " '2026-12-26T00:00:00.000Z')");
    const created = await call(env, "POST", "/api/watchlists",
      { ...buyer, body: { gpu: "H100", condition: "used",
        max_price_cents: 20000000 } });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.body.cited_evaluation.alerted, true);
    const notes = await notifications(env, buyer);
    assert.ok(notes.some((n) => n.event_type === "award"));
    assert.ok(notes.some((n) => n.event_type === "price_alert"));
  });

test("workspace AS_IS: watchlist/fleet spellings, template alias",
  async () => {
    const env = makeEnv();
    for (const form of ["AS-IS", "as_is", "AS_IS", "D"]) {
      const w = await call(env, "POST", "/api/watchlists", { ...buyer,
        body: { gpu: "H100", condition: form,
          max_price_cents: 99000000 } });
      assert.equal(w.status, 201, form + " " + w.text);
      assert.equal(w.body.watchlist.condition, "as_is", form);
      assert.equal(w.body.watchlist.condition_display, "AS_IS", form);
      assert.equal(w.body.watchlist.grade, "D", form);
    }
    const byGrade = await call(env, "POST", "/api/watchlists",
      { ...buyer, body: { gpu: "H100", grade: "D",
        max_price_cents: 99000000 } });
    assert.equal(byGrade.body.watchlist.condition, "as_is");
    let n = 0;
    for (const form of ["AS-IS", "as_is", "AS_IS", "D"]) {
      const f = await call(env, "POST", "/api/fleet", { ...dealerA,
        body: { serial: "SN-ASIS-" + (++n), gpu: "H100",
          condition: form, location_city: "Austin" } });
      assert.equal(f.status, 201, form + " " + f.text);
      assert.equal(f.body.asset.condition, "as_is", form);
      assert.equal(f.body.asset.condition_display, "AS_IS", form);
      assert.equal(f.body.asset.grade, "D", form);
      // No cited AS_IS lane: valuation stays null, never invented.
      assert.equal(f.body.asset.valuation.value_cents, null, form);
    }
    const upd = await call(env, "POST",
      "/api/fleet/" + (await call(env, "GET", "/api/fleet", dealerA))
        .body.assets[0].id + "/update",
      { ...dealerA, body: { condition: "AS-IS" } });
    assert.equal(upd.body.asset.condition_display, "AS_IS");

    // Template accepts condition_minimum as the canonical alias,
    // and an override condition_minimum beats a stored grade.
    const { grade_minimum, ...rest } = RFQ_BODY;
    const tpl = await call(env, "POST", "/api/rfq-templates",
      { ...buyer, body: { name: "as-is template",
        payload: { ...rest, condition_minimum: "AS_IS" } } });
    assert.equal(tpl.status, 201, tpl.text);
    const made = await call(env, "POST",
      `/api/rfq-templates/${tpl.body.template.id}/instantiate`,
      { ...buyer, body: {} });
    assert.equal(made.status, 201, made.text);
    assert.equal(made.body.rfq.condition_minimum, "AS_IS");
    const tpl2 = await call(env, "POST", "/api/rfq-templates",
      { ...buyer, body: { name: "grade template",
        payload: { ...RFQ_BODY, grade_minimum: "B" } } });
    const made2 = await call(env, "POST",
      `/api/rfq-templates/${tpl2.body.template.id}/instantiate`,
      { ...buyer, body: { overrides: { condition_minimum: "USED" } } });
    assert.equal(made2.status, 201, made2.text);
    assert.equal(made2.body.rfq.condition_minimum, "USED");
  });

test("api keys: e-sign and dispute freeze human-only, quote/RFQ kept",
  async () => {
    const env = makeEnv();
    const award = await call(env, "POST", "/api/rfqs/rfq-sample-1/award",
      { ...buyer, body: { quote_id: "quote-sample-b",
        binding_ack: true } });
    assert.equal(award.status, 200, award.text);
    const tradeId = award.body.trade.id;
    const doc = await call(env, "POST",
      `/api/trades/${tradeId}/documents`, { ...buyer, body: {
        doc_type: "contract", title: "MSA",
        content_text: "contract body" } });
    assert.equal(doc.status, 201, doc.text);
    const key = await call(env, "POST", "/api/api-keys", { ...buyer,
      body: { name: "writer", scopes: ["write"] } });
    const keyH = { "x-api-key": key.body.secret };
    const sign = await call(env, "POST",
      `/api/trades/${tradeId}/documents/${doc.body.document.id}/sign`,
      { headers: keyH, body: { intent_ack: true } });
    assert.equal(sign.status, 403, sign.text);
    assert.equal(sign.body.code, "api_key_cannot_sign");
    const freeze = await call(env, "POST",
      `/api/trades/${tradeId}/dispute/freeze`,
      { headers: keyH, body: { reason: "key attempt" } });
    assert.equal(freeze.status, 403, freeze.text);
    assert.equal(freeze.body.code, "api_key_cannot_freeze");
    // The key attempts changed nothing; a human can still do both.
    const humanSign = await call(env, "POST",
      `/api/trades/${tradeId}/documents/${doc.body.document.id}/sign`,
      { ...buyer, body: { intent_ack: true } });
    assert.equal(humanSign.status, 201, humanSign.text);
    const humanFreeze = await call(env, "POST",
      `/api/trades/${tradeId}/dispute/freeze`,
      { ...buyer, body: { reason: "human freeze" } });
    assert.equal(humanFreeze.status, 200, humanFreeze.text);
    // Quote/RFQ creation with a write key still works.
    const rfq = await call(env, "POST", "/api/rfqs",
      { headers: keyH, body: RFQ_BODY });
    assert.equal(rfq.status, 201, rfq.text);
    const dealerKey = await call(env, "POST", "/api/api-keys",
      { ...dealerA, body: { name: "quoter", scopes: ["write"] } });
    const quote = await call(env, "POST",
      `/api/rfqs/${rfq.body.rfq.id}/quotes`,
      { headers: { "x-api-key": dealerKey.body.secret },
        body: { unit_cents: 20500000, shipping_cents: 0, grade: "C",
          lead_days: 30, warranty_months: 12 } });
    assert.equal(quote.status, 201, quote.text);
  });

test("webhooks: 500 stays retryable, manual retry delivers, " +
  "non-owner denied", async () => {
  const env = makeEnv();
  let status = 500;
  const rx = mockReceiver(() =>
    new Response("receiver error body must not be stored",
      { status }));
  try {
    const hook = await makeHook(env, buyer);
    const id = hook.webhook.id;
    const testD = await call(env, "POST",
      `/api/webhooks/${id}/test`, { ...buyer, body: {} });
    assert.equal(testD.status, 201, testD.text);
    const d = testD.body.delivery;
    assert.equal(d.status, "pending");
    assert.equal(d.retryable, true);
    assert.equal(d.attempts, 1);
    assert.equal(d.last_status_code, 500);
    assert.equal(d.last_error, "http_500");
    assert.ok(d.next_attempt_at > d.last_attempt_at);
    assert.ok(!JSON.stringify(d).includes("must not be stored"));
    // Another participant: every mutation + retry is 404.
    for (const act of ["test", "disable", "enable", "revoke"])
      assert.equal((await call(env, "POST",
        `/api/webhooks/${id}/${act}`, { ...buyer2, body: {} })).status,
        404, act);
    assert.equal((await call(env, "POST",
      `/api/webhooks/deliveries/${d.id}/retry`,
      { ...buyer2, body: {} })).status, 404);
    // Owner retry forces an attempt despite backoff; now succeeds.
    status = 200;
    const retried = await call(env, "POST",
      `/api/webhooks/deliveries/${d.id}/retry`,
      { ...buyer, body: {} });
    assert.equal(retried.status, 200, retried.text);
    assert.equal(retried.body.delivery.status, "sent");
    assert.equal(retried.body.delivery.attempts, 2);
    assert.equal(retried.body.delivery.last_error, null);
    assert.equal(rx.calls.length, 2);
    // Terminal rows cannot be retried.
    assert.equal((await call(env, "POST",
      `/api/webhooks/deliveries/${d.id}/retry`,
      { ...buyer, body: {} })).status, 409);
  } finally { rx.restore(); }
});

test("webhooks: attempt cap 5 then failed; disabled hook not " +
  "attempted", async () => {
  const env = makeEnv();
  const rx = mockReceiver(() => new Response("no", { status: 503 }));
  try {
    const hook = await makeHook(env, buyer);
    const testD = await call(env, "POST",
      `/api/webhooks/${hook.webhook.id}/test`, { ...buyer, body: {} });
    const d = testD.body.delivery;
    // Disable: manual retry is refused and spends no attempt.
    await call(env, "POST",
      `/api/webhooks/${hook.webhook.id}/disable`,
      { ...buyer, body: {} });
    assert.equal((await call(env, "POST",
      `/api/webhooks/deliveries/${d.id}/retry`,
      { ...buyer, body: {} })).status, 409);
    assert.equal(rx.calls.length, 1);
    await call(env, "POST",
      `/api/webhooks/${hook.webhook.id}/enable`,
      { ...buyer, body: {} });
    let last = null;
    for (let i = 0; i < 4; i++)
      last = await call(env, "POST",
        `/api/webhooks/deliveries/${d.id}/retry`,
        { ...buyer, body: {} });
    assert.equal(last.body.delivery.status, "failed");
    assert.equal(last.body.delivery.attempts, 5);
    assert.equal(last.body.delivery.retryable, false);
    assert.equal(last.body.delivery.next_attempt_at, null);
    assert.equal(rx.calls.length, 5);
    assert.equal((await call(env, "POST",
      `/api/webhooks/deliveries/${d.id}/retry`,
      { ...buyer, body: {} })).status, 409);
    assert.equal(rx.calls.length, 5);
  } finally { rx.restore(); }
});

test("webhooks: receiver throw/timeout recorded, award flow " +
  "unaffected", async () => {
  const env = makeEnv();
  const rx = mockReceiver(() => { throw new Error("conn refused"); });
  try {
    await makeHook(env, buyer, ["award"]);
    const award = await call(env, "POST",
      "/api/rfqs/rfq-sample-1/award",
      { ...buyer, body: { quote_id: "quote-sample-b",
        binding_ack: true } });
    assert.equal(award.status, 200, award.text);
    const deliveries = await call(env, "GET",
      "/api/webhooks/deliveries", buyer);
    assert.equal(deliveries.body.deliveries.length, 1);
    const d = deliveries.body.deliveries[0];
    assert.equal(d.event_type, "award");
    assert.equal(d.status, "pending");
    assert.equal(d.attempts, 1);
    assert.match(d.last_error, /conn refused/);
    assert.equal(d.payload.data.outcome, "awarded");
  } finally { rx.restore(); }
});

test("webhooks: hanging receiver times out and records error",
  async () => {
    const env = makeEnv();
    const rx = mockReceiver((url, opts) => new Promise((_, reject) => {
      opts.signal.addEventListener("abort", () =>
        reject(new Error("aborted")));
    }));
    try {
      const hook = await makeHook(env, buyer);
      const testD = await call(env, "POST",
        `/api/webhooks/${hook.webhook.id}/test`,
        { ...buyer, body: {} });
      assert.equal(testD.body.delivery.status, "pending");
      assert.equal(testD.body.delivery.attempts, 1);
      assert.equal(testD.body.delivery.last_error,
        "timeout_after_5000ms");
      assert.equal(testD.body.delivery.last_status_code, null);
    } finally { rx.restore(); }
  });

test("webhooks: SSRF URL in DB blocked at send, never fetched",
  async () => {
    const env = makeEnv();
    const rx = mockReceiver(() => new Response("ok"));
    try {
      await call(env, "GET", "/api/webhooks", buyer); // migrate/seed
      const db = env.DB._sqlite;
      const when = new Date().toISOString();
      db.prepare("INSERT INTO webhooks (id, participant_id, name, " +
        "url, secret_hash, event_types_json, status, created_at, " +
        "updated_at) VALUES ('whk-ssrf','buyer-1','evil'," +
        "'https://169.254.169.254/latest','x','[\"price_alert\"]'," +
        "'active',?,?)").run(when, when);
      db.prepare("INSERT INTO webhook_deliveries (id, webhook_id, " +
        "participant_id, event_type, payload_json, signature, " +
        "status, attempts, created_at) VALUES ('whd-ssrf'," +
        "'whk-ssrf','buyer-1','price_alert','{}','sha256=x'," +
        "'pending',0,?)").run(when);
      const r = await call(env, "POST",
        "/api/webhooks/deliveries/whd-ssrf/retry",
        { ...buyer, body: {} });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.body.delivery.status, "failed");
      assert.match(r.body.delivery.last_error, /blocked_url/);
      assert.equal(rx.calls.length, 0);
    } finally { rx.restore(); }
  });

test("webhooks: due retry swept on next enqueue", async () => {
  const env = makeEnv();
  let status = 500;
  const rx = mockReceiver(() => new Response("x", { status }));
  try {
    await makeHook(env, buyer);
    await call(env, "POST", "/api/watchlists", { ...buyer,
      body: { gpu: "H100", condition: "used",
        max_price_cents: 20000000 } });
    let deliveries = (await call(env, "GET",
      "/api/webhooks/deliveries", buyer)).body.deliveries;
    assert.equal(deliveries[0].status, "pending");
    const firstId = deliveries[0].id;
    // Make the retry due, receiver recovers, next event sweeps it.
    env.DB._sqlite.prepare("UPDATE webhook_deliveries SET " +
      "next_attempt_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
      .run(firstId);
    status = 200;
    await call(env, "POST", "/api/watchlists", { ...buyer,
      body: { gpu: "A100", condition: "used",
        max_price_cents: 7000000 } });
    deliveries = (await call(env, "GET",
      "/api/webhooks/deliveries", buyer)).body.deliveries;
    const first = deliveries.find((d) => d.id === firstId);
    assert.equal(first.status, "sent");
    assert.equal(first.attempts, 2);
  } finally { rx.restore(); }
});

test("webhooks: pre-delivery DB gains columns via migration",
  async () => {
    const oldSchema = SCHEMA
      .replace("    last_attempt_at TEXT,\n", "")
      .replace("    last_status_code INTEGER,\n", "");
    assert.ok(!oldSchema.includes("last_attempt_at"));
    const env = makeEnv(oldSchema);
    const rx = mockReceiver(() => new Response("ok"));
    try {
      const hook = await makeHook(env, buyer);
      const cols = env.DB._sqlite.prepare(
        "SELECT name FROM pragma_table_info('webhook_deliveries')")
        .all().map((r) => r.name);
      assert.ok(cols.includes("last_attempt_at"));
      assert.ok(cols.includes("last_status_code"));
      const testD = await call(env, "POST",
        `/api/webhooks/${hook.webhook.id}/test`,
        { ...buyer, body: {} });
      assert.equal(testD.body.delivery.status, "sent");
      assert.equal(testD.body.delivery.last_status_code, 200);
    } finally { rx.restore(); }
  });
test("templates: delete happy + denied; workspace UI wired inline",
  async () => {
    const env = makeEnv();
    const created = await call(env, "POST", "/api/rfq-templates",
      { ...buyer, body: { name: "delete me", payload: { ...RFQ_BODY } } });
    assert.equal(created.status, 201, created.text);
    const id = created.body.template.id;
    // Another participant and the market role cannot delete it
    // (404/403, no existence oracle beyond own rows).
    assert.equal((await call(env, "POST",
      `/api/rfq-templates/${id}/delete`, { ...buyer2, body: {} }))
      .status, 404);
    assert.equal((await call(env, "POST",
      `/api/rfq-templates/${id}/delete`,
      { role: "market", body: {} })).status, 403);
    assert.equal((await call(env, "GET", "/api/rfq-templates", buyer))
      .body.templates.length, 1);
    const gone = await call(env, "POST",
      `/api/rfq-templates/${id}/delete`, { ...buyer, body: {} });
    assert.equal(gone.status, 200, gone.text);
    assert.equal(gone.body.deleted, id);
    assert.equal((await call(env, "GET", "/api/rfq-templates", buyer))
      .body.templates.length, 0);
    // Second delete is a clean 404, not a 500.
    assert.equal((await call(env, "POST",
      `/api/rfq-templates/${id}/delete`, { ...buyer, body: {} }))
      .status, 404);
    // UI: inline create form + inline delete confirm + key expiry
    // + four-eyes pre-request + dealer inbox are all wired, with
    // no browser dialog in the new controls.
    const html = readFileSync(new URL("../web/index.html",
      import.meta.url), "utf8");
    for (const needle of ['id="wsTplForm"', 'id="ws-tpl-name"',
        'id="ws-tpl-invited"', "data-ws-tpl-del-yes",
        "data-ws-tpl-confirm", 'id="ws-keydays"',
        'id="approvalRequestForm"', 'id="ar-approver"',
        'api("/api/dealer/inbox?limit=50")',
        'session.role === "dealer" && !quotedOnly'])
      assert.ok(html.includes(needle), "missing UI: " + needle);
    assert.ok(!html.includes(
      "No templates yet — save one via the API"),
      "API-only template hint replaced by the create form");
  });

test("api keys: expiry persisted, shown, and enforced", async () => {
  const env = makeEnv();
  const expiresAt = new Date(Date.now() + 90 * 86400e3).toISOString();
  const created = await call(env, "POST", "/api/api-keys", { ...buyer,
    body: { name: "expiring", scopes: ["read"],
      expires_at: expiresAt } });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.body.api_key.expires_at, expiresAt);
  assert.equal(created.body.api_key.display_status, "active");
  assert.equal(created.body.api_key.is_expired, false);
  const keyH = { "x-api-key": created.body.secret };
  assert.equal((await call(env, "GET", "/api/rfqs",
    { headers: keyH })).status, 200);
  // Past / malformed expiry is rejected at create.
  for (const bad of [new Date(Date.now() - 1000).toISOString(),
      "not-a-date", 12345]) {
    const r = await call(env, "POST", "/api/api-keys", { ...buyer,
      body: { name: "bad-expiry", expires_at: bad } });
    assert.equal(r.status, 422, JSON.stringify(bad));
    assert.equal(r.body.code, "invalid_expires_at");
  }
  // Once the expiry passes the key is a hard 401 and the list
  // folds it to expired (not active, not revoked).
  env.DB._sqlite.prepare(
    "UPDATE api_keys SET expires_at = ? WHERE id = ?")
    .run(new Date(Date.now() - 1000).toISOString(),
      created.body.api_key.id);
  const denied = await call(env, "GET", "/api/rfqs",
    { headers: keyH });
  assert.equal(denied.status, 401);
  assert.equal(denied.body.code, "api_key_expired");
  const list = await call(env, "GET", "/api/api-keys", buyer);
  const row = list.body.api_keys
    .find((k) => k.id === created.body.api_key.id);
  assert.equal(row.display_status, "expired");
  assert.equal(row.is_expired, true);
  assert.equal(list.body.counts.expired, 1);
  assert.equal(list.body.counts.active, 0);
});
