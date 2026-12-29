// P2 backend fixes from the 2026-12-28 live audit (v1.2.11):
// quoted=1 "My quotes", sell timeline/expiry labelling, participant
// region, workspace counts/alerts/templates, notification dedupe +
// honest display status, buyer/seller + real/Sample exposure, owner
// bidder/actor roles, branded owner 404, API-key prefix/display.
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

test("quoted=1: only own non-withdrawn quotes, total + pagination, " +
  "visibility never widens", async () => {
  const env = makeEnv();
  const all = await call(env, "GET", "/api/rfqs?limit=100", dealerA);
  const quoted = await call(env, "GET",
    "/api/rfqs?quoted=1&limit=100", dealerA);
  assert.equal(quoted.status, 200, quoted.text);
  assert.equal(quoted.body.quoted, true);
  assert.ok(quoted.body.total < all.body.total,
    "quoted narrows the visible list");
  assert.equal(quoted.body.total, quoted.body.rfqs.length);
  for (const item of quoted.body.rfqs) {
    assert.equal(item.has_quoted, true, item.rfq.id);
    assert.ok(item.my_quote && item.my_quote.is_own, item.rfq.id);
    assert.notEqual(item.my_quote.status, "withdrawn");
    const d = await call(env, "GET", "/api/rfqs/" + item.rfq.id,
      dealerA);
    assert.equal(d.status, 200, "quoted row must open: " + item.rfq.id);
  }
  // Withdrawn leaves My quotes.
  const target = quoted.body.rfqs.find((x) =>
    x.rfq.status === "open" && x.my_quote.status === "submitted" &&
    x.rfq.id !== "rfq-sample-1");
  const wd = await call(env, "POST",
    "/api/rfqs/" + target.rfq.id + "/quotes/" + target.my_quote.id +
    "/withdraw", { ...dealerA, body: {} });
  assert.equal(wd.status, 200, wd.text);
  const after = await call(env, "GET",
    "/api/rfqs?quoted=1&limit=100", dealerA);
  assert.equal(after.body.total, quoted.body.total - 1);
  assert.ok(!after.body.rfqs.some((x) => x.rfq.id === target.rfq.id));
  // Pagination: disjoint pages, stable order, total past the end.
  const p1 = await call(env, "GET",
    "/api/rfqs?quoted=1&limit=3&offset=0", dealerA);
  const p2 = await call(env, "GET",
    "/api/rfqs?quoted=1&limit=3&offset=3", dealerA);
  const ids1 = new Set(p1.body.rfqs.map((x) => x.rfq.id));
  assert.ok(p2.body.rfqs.every((x) => !ids1.has(x.rfq.id)));
  const past = await call(env, "GET",
    "/api/rfqs?quoted=1&limit=3&offset=1000", dealerA);
  assert.equal(past.body.rfqs.length, 0);
  assert.equal(past.body.total, after.body.total);
  const bad = await call(env, "GET", "/api/rfqs?quoted=yes", dealerA);
  assert.equal(bad.status, 422);
  // Buyer who bid on the sell fleet sees it in My quotes.
  const buyerQuoted = await call(env, "GET",
    "/api/rfqs?quoted=1&limit=100", buyer);
  assert.ok(buyerQuoted.body.rfqs
    .some((x) => x.rfq.id === "rfq-sample-sell-1"));
});

test("sell timeline: no quote predates its RFQ; expired bid labelled " +
  "while RFQ open; migration repairs legacy sample rows only",
  async () => {
    const env = makeEnv();
    const detail = await call(env, "GET",
      "/api/rfqs/rfq-sample-sell-1", dealerA);
    assert.equal(detail.body.rfq.status, "open");
    for (const q of detail.body.quotes)
      assert.ok(q.created_at >= detail.body.rfq.created_at,
        q.id + " predates RFQ");
    const expired = detail.body.quotes
      .find((q) => q.expired);
    assert.ok(expired, "seeded expired bid still present");
    assert.equal(expired.display_status, "expired");
    assert.equal(expired.display_label, "Quote expired");
    assert.equal(expired.rfq_status, "open");
    assert.match(expired.status_explanation, /request itself/);
    assert.ok(expired.expires_at > expired.created_at);
    const live = detail.body.quotes.filter((q) => !q.expired);
    assert.ok(live.every((q) => q.display_status === "submitted" &&
      q.display_label === "Live"));
    // Legacy repair on an existing DB: corrupt Sample rows, drop
    // the invite guard and duplicate an invite, clear the schema
    // marker, then bootstrap again through a fresh DB wrapper.
    const db = env.DB._sqlite;
    db.prepare("UPDATE quotes SET created_at = " +
      "'2026-12-18T01:00:00.000Z', expires_at = " +
      "'2026-12-20T00:00:00.000Z' WHERE id = " +
      "'quote-sample-sell-buyer'").run();
    db.prepare("UPDATE participants SET region = NULL " +
      "WHERE id = 'dealer-c'").run();
    db.prepare("INSERT INTO rfqs (id, buyer_id, side, gpu, quantity, " +
      "grade_minimum, warranty_min_months, max_lead_days, " +
      "delivery_city, delivery_state, delivery_street, status, " +
      "is_sample, created_at) VALUES ('rfq-real-legacy','buyer-1', " +
      "'buy','H100',1,'C',0,30,'Austin','TX','1 Main','open',0," +
      "'2026-12-26T01:00:00.000Z')").run();
    db.prepare("INSERT INTO quotes (id, rfq_id, dealer_id, " +
      "unit_cents, shipping_cents, grade, lead_days, " +
      "warranty_months, status, is_sample, created_at, expires_at) " +
      "VALUES ('quote-real-legacy','rfq-real-legacy','dealer-b'," +
      "100,0,'B',10,6,'submitted',0,'2026-12-18T01:00:00.000Z'," +
      "'2026-12-20T00:00:00.000Z')").run();
    db.prepare("DROP INDEX idx_notifications_invite_unique").run();
    db.prepare("INSERT INTO notifications (recipient_id, event_type, " +
      "rfq_id, detail_json, created_at, channel, status, read_at) " +
      "VALUES ('dealer-b','rfq_published','rfq-sample-1','{}'," +
      "'2026-12-28T00:00:00.000Z','in_app','sent'," +
      "'2026-12-28T01:00:00.000Z')").run();
    db.prepare("DELETE FROM system_secrets WHERE key = " +
      "'core_schema_version'").run();
    const env2 = { ...env, DB: fakeD1(db) };
    const repaired = await call(env2, "GET",
      "/api/rfqs/rfq-sample-sell-1", dealerA);
    assert.equal(repaired.status, 200, repaired.text);
    const fixed = repaired.body.quotes.find((q) => q.expired);
    assert.ok(fixed.created_at >= repaired.body.rfq.created_at,
      "sample quote repaired to after RFQ creation");
    assert.ok(fixed.expires_at > fixed.created_at);
    const real = db.prepare("SELECT created_at, expires_at FROM " +
      "quotes WHERE id = 'quote-real-legacy'").get();
    assert.equal(real.created_at, "2026-12-18T01:00:00.000Z",
      "real rows are never rewritten by the sample repair");
    assert.equal(real.expires_at, "2026-12-20T00:00:00.000Z");
    assert.equal(db.prepare("SELECT region FROM participants " +
      "WHERE id = 'dealer-c'").get().region, "HK");
    const invites = db.prepare("SELECT COUNT(*) AS n, " +
      "MAX(read_at) AS read_at FROM notifications WHERE " +
      "event_type = 'rfq_published' AND recipient_id = 'dealer-b' " +
      "AND rfq_id = 'rfq-sample-1'").get();
    assert.equal(invites.n, 1, "duplicate invite collapsed");
    assert.equal(invites.read_at, "2026-12-28T01:00:00.000Z",
      "read stamp preserved through dedupe");
  });

test("region: sample companies seeded, owner people API exposes it, " +
  "applicant region carried through", async () => {
  const env = makeEnv();
  const headers = await ownerHeaders(env);
  const owner = await call(env, "GET", "/api/owner/participants",
    { headers });
  assert.equal(owner.body.participants.length, 8);
  assert.ok(owner.body.participants.every((p) => p.region),
    JSON.stringify(owner.body.participants.map((p) => p.region)));
  const self = await call(env, "GET", "/api/participants", buyer);
  assert.equal(self.body.self.region, "US-TX");
  // Anonymised others still carry no region fingerprint.
  assert.ok(self.body.participants.filter((p) => !p.is_self &&
    !p.is_counterparty).every((p) => !("region" in p)));
  const apply = await call(env, "POST", "/api/participants/apply",
    { body: { org_name: "Region Co", type: "dealer",
      region: "US-OR", contact_email: "ops@region.example" } });
  assert.equal(apply.status, 201, apply.text);
  const after = await call(env, "GET", "/api/owner/participants",
    { headers });
  const row = after.body.participants
    .find((p) => p.id === apply.body.application.participant_id);
  assert.equal(row.region, "US-OR");
});

test("workspace counts, alerts with explanations, templates complete",
  async () => {
    const env = makeEnv();
    const watch = await call(env, "POST", "/api/watchlists",
      { ...dealerA, body: { gpu: "H100", condition: "used",
        max_price_cents: 999999999 } });
    assert.equal(watch.status, 201, watch.text);
    await call(env, "POST", "/api/watchlists/" +
      watch.body.watchlist.id + "/pause", { ...dealerA, body: {} });
    const watches = await call(env, "GET", "/api/watchlists", dealerA);
    assert.deepEqual(watches.body.counts,
      { total: 1, active: 0, paused: 1 });
    const tpl = await call(env, "POST", "/api/rfq-templates",
      { ...buyer, body: { name: "H100 restock",
        payload: { side: "buy", gpu: "H100", quantity: 2 } } });
    assert.equal(tpl.status, 201, tpl.text);
    const templates = await call(env, "GET", "/api/rfq-templates",
      buyer);
    assert.equal(templates.body.counts.total, 1);
    assert.equal(templates.body.templates[0].summary.label,
      "Buy 2 × H100");
    assert.equal(templates.body.templates[0].payload.gpu, "H100");
    // Owner workspace: counts partition, alerts explained, template
    // payload + roles present.
    const headers = await ownerHeaders(env);
    const ws = await call(env, "GET", "/api/owner/workspace",
      { headers });
    const c = ws.body.counts;
    assert.equal(c.watchlists_active + c.watchlists_paused,
      c.watchlists);
    assert.equal(c.api_keys_active + c.api_keys_revoked +
      c.api_keys_expired, c.api_keys);
    assert.equal(c.webhooks_active + c.webhooks_disabled, c.webhooks);
    assert.equal(c.alerts_unread + c.alerts_read, c.alerts);
    assert.equal(c.templates, 1);
    assert.equal(ws.body.templates[0].payload.gpu, "H100");
    assert.equal(ws.body.templates[0].participant_role, "buyer");
    for (const a of ws.body.alerts) {
      assert.ok(a.label && a.explanation, "alert explained");
      assert.ok(["unread", "read"].includes(a.display_status));
    }
    // Participant notifications carry label + explanation too.
    const notes = await call(env, "GET",
      "/api/notifications?limit=50", dealerB);
    assert.ok(notes.body.notifications.length > 0);
    assert.ok(notes.body.notifications.every((n) =>
      n.label && n.explanation && n.display_status &&
      n.delivery_label.includes("In-app only")));
  });

test("notifications: invite dedupe, badge = list predicate, honest " +
  "display status", async () => {
  const env = makeEnv();
  const db = env.DB._sqlite;
  // Unique guard rejects a second invite row for same recipient+RFQ.
  const before = db.prepare("SELECT COUNT(*) AS n FROM notifications " +
    "WHERE event_type = 'rfq_published' AND recipient_id = 'dealer-b' " +
    "AND rfq_id = 'rfq-sample-1'").get().n;
  assert.equal(before, 1);
  assert.throws(() => db.prepare(
    "INSERT INTO notifications (recipient_id, event_type, rfq_id, " +
    "detail_json, created_at, channel, status) VALUES " +
    "('dealer-b','rfq_published','rfq-sample-1','{}'," +
    "'2026-12-28T00:00:00.000Z','in_app','sent')").run(),
    /UNIQUE/);
  // Deadline reminders may repeat (not deduped).
  db.prepare("INSERT INTO notifications (recipient_id, event_type, " +
    "rfq_id, detail_json, created_at, channel, status) VALUES " +
    "('dealer-b','quote_deadline','rfq-sample-1','{}'," +
    "'2026-12-28T00:00:00.000Z','in_app','sent')").run();
  const notes = await call(env, "GET",
    "/api/notifications?limit=200", dealerB);
  const invites = notes.body.notifications.filter((n) =>
    n.event_type === "rfq_published" && n.rfq_id === "rfq-sample-1");
  assert.equal(invites.length, 1);
  assert.equal(invites[0].display_status, "unread");
  assert.equal(invites[0].channel, "in_app");
  assert.equal(invites[0].attempts, 0);
  // Badge counts exactly the visible list rows.
  assert.equal(notes.body.total_count, notes.body.notifications.length);
  assert.equal(notes.body.unread_count,
    notes.body.notifications.filter((n) => !n.read_at).length);
  const read = await call(env, "POST", "/api/notifications/read",
    { ...dealerB, body: {} });
  assert.equal(read.body.marked_read, notes.body.unread_count);
  const after = await call(env, "GET",
    "/api/notifications?limit=200", dealerB);
  assert.equal(after.body.unread_count, 0);
  assert.ok(after.body.notifications.every((n) =>
    n.display_status === "read"));
  // Owner view: display status + recipient role + in-app totals.
  const owner = await call(env, "GET", "/api/owner/notifications",
    { headers: await ownerHeaders(env) });
  assert.ok(owner.body.notifications.every((n) =>
    n.display_status && n.recipient_role));
  assert.ok(owner.body.totals.in_app >= owner.body.totals.in_app_unread);
});

test("exposure: buyer/seller sides + real/Sample split (risk, owner, " +
  "settings)", async () => {
  const env = makeEnv();
  const award = await call(env, "POST", "/api/rfqs/rfq-sample-1/award",
    { ...buyer, body: { quote_id: "quote-sample-b",
      binding_ack: true } });
  assert.equal(award.status, 200, award.text);
  const me = await call(env, "GET", "/api/risk/me", buyer);
  const e = me.body.exposure;
  assert.equal(e.open_exposure_cents, 85200000);
  assert.equal(e.buyer_exposure_cents, 85200000);
  assert.equal(e.seller_exposure_cents, 0);
  assert.equal(e.open_exposure_sample_cents, 85200000);
  assert.equal(e.open_exposure_real_cents, 0);
  const headers = await ownerHeaders(env);
  const risk = await call(env, "GET", "/api/owner/risk", { headers });
  const bRow = risk.body.participants.find((p) => p.id === "buyer-1");
  const dRow = risk.body.participants.find((p) => p.id === "dealer-b");
  assert.equal(bRow.buyer_exposure_cents, 85200000);
  assert.equal(bRow.seller_exposure_cents, 0);
  assert.equal(dRow.seller_exposure_cents, 85200000);
  assert.equal(dRow.dealer_exposure_cents, 85200000);
  assert.equal(dRow.buyer_exposure_cents, 0);
  assert.equal(dRow.open_exposure_sample_cents, 85200000);
  assert.equal(dRow.open_exposure_real_cents, 0);
  assert.equal(bRow.open_exposure_cents,
    bRow.buyer_exposure_cents + bRow.seller_exposure_cents);
  const people = await call(env, "GET", "/api/owner/participants",
    { headers });
  const pRow = people.body.participants.find((p) => p.id === "dealer-b");
  assert.equal(pRow.seller_exposure_cents, 85200000);
  assert.equal(pRow.exposure_real_cents, 0);
});

test("owner quotes/audit carry bidder and actor roles", async () => {
  const env = makeEnv();
  const headers = await ownerHeaders(env);
  const quotes = await call(env, "GET", "/api/owner/quotes?limit=200",
    { headers });
  assert.ok(quotes.body.quotes.every((q) => q.bidder_role &&
    q.creator_role && q.display_status));
  const sellBid = quotes.body.quotes
    .find((q) => q.id === "quote-sample-sell-buyer");
  assert.equal(sellBid.bidder_role, "buyer");
  assert.equal(sellBid.creator_role, "dealer");
  assert.equal(sellBid.display_status, "expired");
  assert.equal(sellBid.rfq_status, "open");
  const audit = await call(env, "GET", "/api/owner/audit?limit=50",
    { headers });
  assert.ok(audit.body.audit.every((a) => "actor_role" in a));
  assert.ok(audit.body.audit.some((a) =>
    ["buyer", "dealer", "system", "owner"].includes(a.actor_role)));
  // Participant anonymised quotes never carry bidder role.
  const detail = await call(env, "GET", "/api/rfqs/rfq-sample-1",
    buyer);
  assert.ok(detail.body.quotes.every((q) =>
    !("bidder_role" in q) || q.is_own));
});

test("owner site unknown page: branded HTML 404; API/main unchanged",
  async () => {
    const ownerEnv = makeEnv({ SITE: "owner",
      ASSETS: { fetch: async () => new Response("nope",
        { status: 404 }) } });
    const page = await call(ownerEnv, "GET", "/no-such-page-<script>");
    assert.equal(page.status, 404);
    assert.match(page.contentType, /text\/html/);
    assert.match(page.text, /Blind RFQ Award Desk — Owner/);
    assert.match(page.text, /href="\/"/);
    assert.ok(!page.text.includes("no-such-page"),
      "path must not be reflected");
    const api = await call(ownerEnv, "GET", "/api/owner/nope",
      { headers: await ownerHeaders(ownerEnv) });
    assert.equal(api.status, 404);
    assert.match(api.contentType, /application\/json/);
    const mainEnv = makeEnv({ SITE: "main",
      ASSETS: { fetch: async () => new Response("nope",
        { status: 404 }) } });
    const main = await call(mainEnv, "GET", "/no-such-page");
    assert.equal(main.status, 404);
    assert.equal(main.text, "nope", "main site assets unchanged");
    const mainApi = await call(mainEnv, "GET", "/api/nope", buyer);
    assert.equal(mainApi.status, 404);
    assert.match(mainApi.contentType, /application\/json/);
  });

test("api keys: prefix only, status/revoked_at, expired display",
  async () => {
    const env = makeEnv();
    const created = await call(env, "POST", "/api/api-keys",
      { ...buyer, body: { name: "integration", scopes: ["read"] } });
    assert.equal(created.status, 201, created.text);
    const secret = created.body.secret;
    const list = await call(env, "GET", "/api/api-keys", buyer);
    assert.equal(list.body.counts.active, 1);
    const key = list.body.api_keys[0];
    assert.ok(key.key_prefix && secret.startsWith(key.key_prefix));
    assert.ok(!JSON.stringify(list.body).includes(secret));
    assert.ok(!("key_hash" in key) && !("secret" in key));
    assert.equal(key.display_status, "active");
    assert.equal(key.revoked_at, null);
    const revoked = await call(env, "POST",
      "/api/api-keys/" + key.id + "/revoke", { ...buyer, body: {} });
    assert.equal(revoked.body.api_key.status, "revoked");
    assert.ok(revoked.body.api_key.revoked_at);
    assert.equal(revoked.body.api_key.display_status, "revoked");
    // Expired-but-active key displays expired, counts partition.
    env.DB._sqlite.prepare("INSERT INTO api_keys (id, participant_id, " +
      "name, key_prefix, key_hash, scopes_json, status, created_at, " +
      "expires_at) VALUES ('key-expired','buyer-1','old','ak_old'," +
      "'hash-old','[\"read\"]','active','2026-01-01T00:00:00.000Z'," +
      "'2026-06-01T00:00:00.000Z')").run();
    const after = await call(env, "GET", "/api/api-keys", buyer);
    assert.deepEqual(after.body.counts,
      { total: 2, active: 0, revoked: 1, expired: 1 });
    const headers = await ownerHeaders(env);
    const ws = await call(env, "GET", "/api/owner/workspace",
      { headers });
    assert.ok(!JSON.stringify(ws.body.api_keys).includes("hash-old"));
    assert.ok(ws.body.api_keys.every((k) => k.key_prefix &&
      k.display_status && "revoked_at" in k));
    assert.equal(ws.body.counts.api_keys_expired, 1);
  });

test("cancelled trade: loser my_result carries trade_status only, " +
  "no winner identity/price", async () => {
  const env = makeEnv();
  const award = await call(env, "POST", "/api/rfqs/rfq-sample-1/award",
    { ...buyer, body: { quote_id: "quote-sample-b",
      binding_ack: true } });
  assert.equal(award.status, 200, award.text);
  env.DB._sqlite.prepare(
    "UPDATE trades SET status = 'cancelled' WHERE rfq_id = ?")
    .run("rfq-sample-1");
  const loser = await call(env, "GET", "/api/rfqs/rfq-sample-1",
    dealerA);
  assert.equal(loser.status, 200, loser.text);
  assert.equal(loser.body.my_result.trade_status, "cancelled");
  assert.equal(loser.body.my_result.trade_cancelled, true);
  assert.equal(loser.body.my_result.outcome, "lost");
  const mine = JSON.stringify(loser.body.my_result);
  assert.ok(!mine.includes("Meridian") && !mine.includes("dealer-b") &&
    !mine.includes("852000"), mine);
  assert.equal(loser.body.trade, null);
});
