// Audit-backend hardening tests: session safety, CSRF/content-type,
// rate limits, SITE host separation, KYB login creation, input
// bounds, webhook SSRF. Real worker + schema, in-memory fake D1.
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
  return { _sqlite: sqlite, prepare: (sql) => wrap(sql),
    async batch(stmts) { sqlite.exec("BEGIN");
      try { const out = stmts.map((s) => s._batchResult());
        sqlite.exec("COMMIT"); return out;
      } catch (e) { sqlite.exec("ROLLBACK"); throw e; } } };
}
const makeEnv = (extra = {}) => ({
  AUTH_ALLOW_HEADER_ACTORS: "1", ADMIN_TOKEN: "test-admin",
  DB: fakeD1(),
  ASSETS: { fetch: async () => new Response("static") }, ...extra });
let ipSeq = 0;
const freshIp = () => ({ "x-forwarded-for": "198.51.100." + (++ipSeq) });
async function call(env, method, path,
    { role, actor, body, headers = {} } = {}) {
  const h = { ...headers };
  if (role) h["x-role"] = role;
  if (actor) h["x-actor"] = actor;
  if (body !== undefined && !h["content-type"])
    h["content-type"] = "application/json";
  const res = await worker.fetch(new Request("http://test" + path, {
    method, headers: h,
    body: body === undefined ? undefined
      : typeof body === "string" ? body : JSON.stringify(body) }), env);
  const text = await res.text();
  let parsed = null; try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, body: parsed, text, headers: res.headers };
}
const buyer = { role: "buyer", actor: "buyer-1" };
const dealerA = { role: "dealer", actor: "dealer-a" };
const BUYER1 = { email: "buyer1@northwind.example",
  password: "Buyer1-Sample-2026!" };
const OWNER = { email: "owner@awarddesk.example",
  password: "Owner-Sample-2026!" };

test("session: browser login is cookie-only, API login gets token, " +
     "new login revokes prior sessions", async () => {
  const env = makeEnv();
  const ip = freshIp();
  // Browser-marked (Origin): no session_token in JSON, cookie works.
  const browser = await call(env, "POST", "/api/auth/login",
    { headers: { ...ip, origin: "http://test" }, body: BUYER1 });
  assert.equal(browser.status, 200, browser.text);
  assert.equal(browser.body.session_token, undefined);
  const cookie = browser.headers.get("set-cookie").split(";")[0];
  const me = await call(env, "GET", "/api/auth/me",
    { headers: { cookie } });
  assert.equal(me.status, 200);
  assert.equal(me.body.user.participant_id, "buyer-1");
  // Explicit opt-in header does not override browser cookie-only.
  const browserOptIn = await call(env, "POST", "/api/auth/login",
    { headers: { ...ip, origin: "http://test",
        "x-return-session-token": "1" }, body: BUYER1 });
  assert.equal(browserOptIn.body.session_token, undefined);
  // The browserOptIn login revoked the first browser session.
  assert.equal((await call(env, "GET", "/api/auth/me",
    { headers: { cookie } })).status, 401);
  // Non-browser API client: token returned, and it revokes prior.
  const api1 = await call(env, "POST", "/api/auth/login",
    { headers: ip, body: BUYER1 });
  assert.ok(api1.body.session_token.startsWith("ses_"));
  const api2 = await call(env, "POST", "/api/auth/login",
    { headers: ip, body: BUYER1 });
  assert.equal((await call(env, "GET", "/api/auth/me",
    { headers: { authorization: "Bearer " + api1.body.session_token } }))
    .status, 401, "prior session revoked by newer login");
  assert.equal((await call(env, "GET", "/api/auth/me",
    { headers: { authorization: "Bearer " + api2.body.session_token } }))
    .status, 200);
});

test("session: dead cookie cleared on me, bootstrap stays public",
  async () => {
    const env = makeEnv();
    const dead = { cookie: "rfq_session=ses_deadbeefdeadbeef" };
    const me = await call(env, "GET", "/api/auth/me", { headers: dead });
    assert.equal(me.status, 401);
    assert.match(me.headers.get("set-cookie") || "", /Max-Age=0/);
    const boot = await call(env, "GET", "/api/bootstrap",
      { headers: dead });
    assert.equal(boot.status, 200, boot.text);
    assert.deepEqual(boot.body.rfqs, []); // public Market view
    assert.ok(boot.body.market);
    assert.match(boot.headers.get("set-cookie") || "", /Max-Age=0/);
    // A bad Bearer credential is still a hard 401 on bootstrap and
    // does not clear any cookie.
    const bearer = await call(env, "GET", "/api/bootstrap",
      { headers: { authorization: "Bearer ses_deadbeef" } });
    assert.equal(bearer.status, 401);
    assert.equal(bearer.headers.get("set-cookie"), null);
  });

test("csrf: cross-origin mutating blocked incl DELETE + login; " +
     "non-JSON body 415; same-origin/bodyless still work", async () => {
  const env = makeEnv();
  const evil = { origin: "http://evil.example" };
  assert.equal((await call(env, "POST", "/api/auth/login",
    { headers: evil, body: BUYER1 })).status, 403);
  assert.equal((await call(env, "DELETE",
    "/api/rfq-templates/tpl-x/delete",
    { ...buyer, headers: evil })).status, 403);
  assert.equal((await call(env, "POST", "/api/rfqs",
    { ...buyer, headers: evil, body: {} })).status, 403);
  assert.equal((await call(env, "DELETE",
    "/api/rfq-templates/tpl-x/delete",
    { ...buyer, headers: { "sec-fetch-site": "cross-site",
        cookie: "rfq_session=ses_whatever" } })).status, 403);
  // Same-origin DELETE reaches the handler (404 = no such template).
  assert.equal((await call(env, "DELETE",
    "/api/rfq-templates/tpl-x/delete",
    { ...buyer, headers: { origin: "http://test" } })).status, 404);
  // Form-encoded / text-plain body: 415 even same-origin.
  const form = await call(env, "POST", "/api/auth/login",
    { headers: { origin: "http://test",
        "content-type": "text/plain" },
      body: JSON.stringify(BUYER1) });
  assert.equal(form.status, 415);
  // Bodyless mutation with no content-type stays legal.
  assert.equal((await call(env, "POST", "/api/auth/logout",
    { headers: { origin: "http://test" } })).status, 200);
});

test("rate: audit/verify GET capped; per-account login failures " +
     "throttled, successes not", async () => {
  const env = makeEnv();
  const ip = freshIp();
  let last;
  for (let i = 0; i < 31; i++)
    last = await call(env, "GET", "/api/audit/verify",
      { ...buyer, headers: ip });
  assert.equal(last.status, 429);
  // 20 failed logins for one account from one IP, then even the
  // correct password is throttled for that account+IP.
  const ip2 = freshIp();
  const creds = { email: "buyer2@helios.example",
    password: "Buyer2-Sample-2026!" };
  for (let i = 0; i < 20; i++)
    assert.equal((await call(env, "POST", "/api/auth/login",
      { headers: ip2, body: { ...creds, password: "wrong-" + i } }))
      .status, 401);
  assert.equal((await call(env, "POST", "/api/auth/login",
    { headers: ip2, body: creds })).status, 429);
  // A different IP is not locked out by that bucket.
  assert.equal((await call(env, "POST", "/api/auth/login",
    { headers: freshIp(), body: creds })).status, 200);
});

test("site: SITE=main hides owner API + owner login; SITE=owner " +
     "hides trading + participant login; market/health shared",
  async () => {
    const main = makeEnv({ SITE: "main" });
    assert.equal((await call(main, "GET", "/api/owner/overview"))
      .status, 404);
    const ownerOnMain = await call(main, "POST", "/api/auth/login",
      { headers: freshIp(), body: OWNER });
    assert.equal(ownerOnMain.status, 403);
    assert.equal(ownerOnMain.body.code, "wrong_site");
    assert.equal((await call(main, "POST", "/api/auth/login",
      { headers: freshIp(), body: BUYER1 })).status, 200);
    assert.equal((await call(main, "GET", "/api/market")).status, 200);
    assert.equal((await call(main, "GET", "/api/health")).status, 200);

    const ownerSite = makeEnv({ SITE: "owner" });
    assert.equal((await call(ownerSite, "GET", "/api/rfqs")).status, 404);
    assert.equal((await call(ownerSite, "POST", "/api/rfqs",
      { body: {} })).status, 404);
    assert.equal((await call(ownerSite, "GET", "/api/bootstrap"))
      .status, 404);
    const buyerOnOwner = await call(ownerSite, "POST", "/api/auth/login",
      { headers: freshIp(), body: BUYER1 });
    assert.equal(buyerOnOwner.status, 403);
    assert.equal(buyerOnOwner.body.code, "wrong_site");
    const ownerLogin = await call(ownerSite, "POST", "/api/auth/login",
      { headers: freshIp(), body: OWNER });
    assert.equal(ownerLogin.status, 200, ownerLogin.text);
    const ov = await call(ownerSite, "GET", "/api/owner/overview",
      { headers: { authorization:
          "Bearer " + ownerLogin.body.session_token } });
    assert.equal(ov.status, 200, ov.text);
    assert.equal((await call(ownerSite, "GET", "/api/market")).status,
      200);
    assert.equal((await call(ownerSite, "GET", "/api/health")).status,
      200);
  });

test("kyb: approve creates login with one-time temp password; " +
     "change-password rotates it; sample passwords locked", async () => {
  const env = makeEnv();
  const applied = await call(env, "POST", "/api/participants/apply",
    { headers: freshIp(), body: { org_name: "Audit Test GPU Co",
        type: "dealer", region: "US-East",
        contact_email: "ops@audittest.example" } });
  assert.equal(applied.status, 201, applied.text);
  const pid = applied.body.application.participant_id;
  const ownerLogin = await call(env, "POST", "/api/auth/login",
    { headers: freshIp(), body: OWNER });
  const ownerH = { authorization:
    "Bearer " + ownerLogin.body.session_token };
  const approved = await call(env, "POST",
    `/api/owner/participants/${pid}/approve`, { headers: ownerH });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.body.participant.kyb_status, "verified");
  assert.equal(approved.body.login.email, "ops@audittest.example");
  const temp = approved.body.login.temporary_password;
  assert.ok(typeof temp === "string" && temp.length >= 20);
  // Stored hashed only.
  const row = env.DB._sqlite.prepare(
    "SELECT password_hash FROM users WHERE email = ?")
    .get("ops@audittest.example");
  assert.match(row.password_hash, /^[0-9a-f]{64}$/);
  assert.ok(!row.password_hash.includes(temp));
  // Temp password logs in as the new dealer.
  const login = await call(env, "POST", "/api/auth/login",
    { headers: freshIp(),
      body: { email: "ops@audittest.example", password: temp } });
  assert.equal(login.status, 200, login.text);
  assert.equal(login.body.user.participant_id, pid);
  assert.equal(login.body.user.role, "dealer");
  const h = { authorization: "Bearer " + login.body.session_token };
  const changed = await call(env, "POST", "/api/auth/change-password",
    { headers: h, body: { current_password: temp,
        new_password: "Rotated-Password-2026!" } });
  assert.equal(changed.status, 200, changed.text);
  assert.equal((await call(env, "POST", "/api/auth/login",
    { headers: freshIp(),
      body: { email: "ops@audittest.example", password: temp } }))
    .status, 401, "temp password dead after rotation");
  assert.equal((await call(env, "POST", "/api/auth/login",
    { headers: freshIp(), body: { email: "ops@audittest.example",
        password: "Rotated-Password-2026!" } })).status, 200);
  // Sample account password cannot be changed (public demo login).
  const sample = await call(env, "POST", "/api/auth/login",
    { headers: freshIp(), body: BUYER1 });
  assert.equal((await call(env, "POST", "/api/auth/change-password",
    { headers: { authorization:
          "Bearer " + sample.body.session_token },
      body: { current_password: BUYER1.password,
        new_password: "Whatever-Password-1!" } })).status, 403);
});

test("bounds: catalog_sku __proto__/constructor 422 not 500; " +
     "feedback field bounds", async () => {
  const env = makeEnv();
  const rfqBody = { side: "buy", gpu: "H100", quantity: 2,
    grade_minimum: "C", warranty_min_months: 12, max_lead_days: 45,
    delivery_city: "Austin", delivery_state: "TX",
    delivery_street: "1 Test Way", invited_dealers: ["dealer-a"] };
  for (const sku of ["__proto__", "constructor", "toString",
      "x".repeat(100), 42, { nested: true }]) {
    const r = await call(env, "POST", "/api/rfqs",
      { ...buyer, headers: freshIp(),
        body: { ...rfqBody, catalog_sku: sku } });
    assert.equal(r.status, 422, JSON.stringify(sku) + " " + r.text);
    assert.equal(r.body.code, "invalid_catalog_sku");
  }
  const fleet = await call(env, "POST", "/api/fleet",
    { ...dealerA, headers: freshIp(), body: { serial: "SN-PROTO",
        gpu: "H100", condition: "used", location_city: "Austin",
        catalog_sku: "__proto__" } });
  assert.equal(fleet.status, 422, fleet.text);
  // Valid sku still works.
  const ok = await call(env, "POST", "/api/rfqs",
    { ...buyer, headers: freshIp(),
      body: { ...rfqBody, catalog_sku: "h100-sxm5-node-8" } });
  assert.equal(ok.status, 201, ok.text);

  const fb = (body) => call(env, "POST", "/api/feedback",
    { ...buyer, headers: freshIp(), body });
  const base = { entity_type: "rfq", entity_id: "rfq-sample-1",
    verdict: "corrected", corrected_fields: { quantity: 6 } };
  assert.equal((await fb(base)).status, 201);
  assert.equal((await fb({ ...base,
    corrected_fields: JSON.parse('{"__proto__":1}') })).status, 422);
  assert.equal((await fb({ ...base,
    corrected_fields: { nested: { deep: { deeper: 1 } } } }))
    .status, 422);
  assert.equal((await fb({ ...base, corrected_fields:
    Object.fromEntries(Array.from({ length: 21 },
      (_, i) => ["f" + i, i])) })).status, 422);
  assert.equal((await fb({ ...base, note: "x".repeat(2001) }))
    .status, 422);
  assert.equal((await fb({ ...base, confidence: 2 })).status, 422);
  assert.equal((await fb({ ...base,
    policy_tags: Array(11).fill("tag") })).status, 422);
  assert.equal((await fb({ ...base,
    entity_id: "x".repeat(129) })).status, 422);
  assert.equal((await fb({ ...base, kind: "Bad Kind!" })).status, 422);
  // Stats survive the __proto__ attempts (no prototype pollution).
  const stats = await call(env, "GET", "/api/feedback/stats",
    { ...buyer, headers: freshIp() });
  assert.equal(stats.status, 200);
  assert.equal({}.corrected, undefined);
});

test("webhook ssrf: localhost/private/reserved hosts blocked, " +
     "public https allowed", async () => {
  const env = makeEnv();
  const bad = [
    "https://localhost/hook", "https://foo.localhost/hook",
    "https://127.0.0.1/hook", "https://127.0.0.2/hook",
    "https://[::1]/hook", "https://[::ffff:127.0.0.1]/hook",
    "https://[fe80::1]/hook", "https://[fd00::1]/hook",
    "https://10.0.0.5/hook", "https://192.168.1.1/hook",
    "https://172.16.0.1/hook", "https://169.254.169.254/latest",
    "https://100.64.0.1/hook", "https://0.0.0.0/hook",
    "https://metadata.google.internal/hook",
    "https://metadata/hook", "https://printer.local/hook",
    "http://example.com/hook",
    "https://user:pass@example.com/hook",
    "https://example.com/" + "x".repeat(500),
  ];
  for (const url of bad) {
    const r = await call(env, "POST", "/api/webhooks",
      { ...buyer, headers: freshIp(), body: { name: "h", url } });
    assert.equal(r.status, 422, url + " -> " + r.status + " " + r.text);
  }
  const ok = await call(env, "POST", "/api/webhooks",
    { ...buyer, headers: freshIp(),
      body: { name: "alerts", url: "https://example.com/hook" } });
  assert.equal(ok.status, 201, ok.text);
});

test("admin token: wrong tokens 403, correct token works", async () => {
  const env = makeEnv();
  for (const tok of ["", "x", "test-admin-but-longer", "TEST-ADMIN"]) {
    const r = await call(env, "GET", "/api/participants/applications",
      { headers: { "x-admin-token": tok } });
    assert.equal(r.status, 403, JSON.stringify(tok));
  }
  assert.equal((await call(env, "GET",
    "/api/participants/applications",
    { headers: { "x-admin-token": "test-admin" } })).status, 200);
});

test("api security headers: private, error, cached and 304 JSON", async () => {
  const env = makeEnv();
  const check = (r, label) => {
    assert.equal(r.headers.get("x-content-type-options"), "nosniff", label);
    assert.match(r.headers.get("strict-transport-security") || "",
      /max-age=31536000/, label);
    assert.match(r.headers.get("content-security-policy") || "",
      /default-src 'none'/, label);
    assert.equal(r.headers.get("x-frame-options"), "DENY", label);
    assert.equal(r.headers.get("referrer-policy"), "no-referrer", label);
  };
  check(await call(env, "GET", "/api/health"), "health");
  check(await call(env, "GET", "/api/nope", buyer), "error");
  const market = await call(env, "GET", "/api/market");
  assert.equal(market.status, 200, market.text);
  check(market, "cached market");
  const etag = market.headers.get("etag");
  assert.ok(etag);
  const notModified = await call(env, "GET", "/api/market",
    { headers: { "if-none-match": etag } });
  assert.equal(notModified.status, 304);
  check(notModified, "304");
});
