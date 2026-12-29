// Owner dashboard tests: /api/owner/* is owner-session only.
// Buyer/dealer sessions get 403, no session 401, header actors never
// qualify, and the owner cannot trade on the participant surface.
// Run: node --test tests/test_owner.mjs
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
  return { token: r.body.session_token, user: r.body.user,
    headers: { authorization: "Bearer " + r.body.session_token } };
}
const OWNER_GETS = ["/api/owner/overview", "/api/owner/rfqs",
  "/api/owner/quotes", "/api/owner/trades", "/api/owner/participants",
  "/api/owner/market", "/api/owner/ledger", "/api/owner/audit",
  "/api/owner/notifications", "/api/owner/policies",
  "/api/owner/intake", "/api/owner/health"];

test("owner: login role owner, not a participant, sees whole company",
  async () => {
    const env = makeEnv();
    const owner = await login(env, OWNER);
    assert.equal(owner.user.role, "owner");
    assert.equal(owner.user.participant_id, null);
    assert.equal(owner.user.sample_account, true);
    const me = await call(env, "GET", "/api/auth/me",
      { headers: owner.headers });
    assert.equal(me.body.user.role, "owner");
    // Owner is not in the participant directory / counts, and the
    // directory itself is not public (anonymous gets 401, no roster).
    const anonParts = await call(env, "GET", "/api/participants");
    assert.equal(anonParts.status, 401);
    const parts = await call(env, "GET", "/api/owner/participants",
      { headers: owner.headers });
    assert.equal(parts.body.participants.length, 8);
    assert.ok(!parts.body.participants.some((x) =>
      x.id === "owner-1" || x.role === "owner"));

    for (const path of OWNER_GETS) {
      const r = await call(env, "GET", path, { headers: owner.headers });
      assert.equal(r.status, 200, path + " " + JSON.stringify(r.body));
    }
    const ov = await call(env, "GET", "/api/owner/overview",
      { headers: owner.headers });
    assert.equal(ov.body.kpis.rfqs, 26);
    assert.equal(ov.body.kpis.rfqs_open, 26);
    assert.equal(ov.body.kpis.quotes, 88);
    assert.equal(ov.body.kpis.participants, 8);
    assert.equal(ov.body.kpis.buyers, 3);
    assert.equal(ov.body.kpis.dealers, 5);
    assert.equal(ov.body.kpis.cited_observations, 56);
    assert.equal(ov.body.reconciliation.ok, true);
    // Owner sees rival quotes + invite lists + full delivery.
    const quotes = await call(env, "GET", "/api/owner/quotes?limit=500",
      { headers: owner.headers });
    assert.equal(quotes.body.quotes.length, 88);
    // Owner sees all dealer identities even pre-award.
    assert.ok(quotes.body.quotes.every((q) => q.dealer_id &&
      q.dealer_name && q.identity_revealed === true &&
      q.anonymised === false));
    const rfqs = await call(env, "GET", "/api/owner/rfqs?limit=500",
      { headers: owner.headers });
    const sample1 = rfqs.body.rfqs.find((r) => r.id === "rfq-sample-1");
    assert.deepEqual(sample1.invited_dealers,
      ["dealer-a", "dealer-b", "dealer-c"]);
    assert.equal(sample1.delivery_city, "Austin");
    assert.ok(sample1.delivery_street);
    const market = await call(env, "GET", "/api/owner/market",
      { headers: owner.headers });
    assert.equal(market.body.cited_count, 56);
    const health = await call(env, "GET", "/api/owner/health",
      { headers: owner.headers });
    assert.equal(health.body.config.header_actors_allowed, false);
  });

test("owner: buyer/dealer 403, anonymous 401, headers never qualify",
  async () => {
    const env = makeEnv();
    for (const creds of [BUYER1, DEALERA]) {
      const u = await login(env, creds);
      for (const path of OWNER_GETS) {
        const r = await call(env, "GET", path, { headers: u.headers });
        assert.equal(r.status, 403, creds.email + " " + path);
        assert.equal(r.body.code, "owner_required");
      }
      const kyb = await call(env, "POST",
        "/api/owner/participants/buyer-1/approve",
        { headers: u.headers, body: {} });
      assert.equal(kyb.status, 403);
    }
    for (const path of OWNER_GETS)
      assert.equal((await call(env, "GET", path)).status, 401, path);
    // Even with the test-only header flag on, headers are not owner.
    const flagged = makeEnv({ AUTH_ALLOW_HEADER_ACTORS: "1" });
    for (const headers of [{ "x-role": "owner", "x-actor": "owner-1" },
        { "x-role": "buyer", "x-actor": "buyer-1" }]) {
      const r = await call(flagged, "GET", "/api/owner/overview",
        { headers });
      assert.ok([401, 403].includes(r.status), JSON.stringify(r));
    }
    // Wrong owner password: same 401 oracle as participants.
    const bad = await call(env, "POST", "/api/auth/login",
      { body: { ...OWNER, password: "wrong" } });
    assert.equal(bad.status, 401);
    assert.equal(bad.body.code, "invalid_credentials");
  });

test("owner: KYB approve/reject works; owner cannot trade", async () => {
    const env = makeEnv();
    const owner = await login(env, OWNER);
    const applied = await call(env, "POST", "/api/participants/apply",
      { body: { org_name: "New Compute Co", type: "dealer",
        region: "Texas", contact_email: "ops@newcompute.example" } });
    assert.equal(applied.status, 201, JSON.stringify(applied.body));
    const pid = applied.body.application.participant_id;
    const people = await call(env, "GET", "/api/owner/participants",
      { headers: owner.headers });
    const pending = people.body.participants.find((p) => p.id === pid);
    assert.equal(pending.kyb_status, "pending");
    assert.equal(pending.contact_email, "ops@newcompute.example");
    const approved = await call(env, "POST",
      `/api/owner/participants/${pid}/approve`,
      { headers: owner.headers, body: {} });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.participant.kyb_status, "verified");
    // Second decision on a decided application conflicts.
    const again = await call(env, "POST",
      `/api/owner/participants/${pid}/reject`,
      { headers: owner.headers, body: {} });
    assert.equal(again.status, 409);
    // Audit records the owner as actor.
    const audit = await call(env, "GET", "/api/owner/audit?limit=5",
      { headers: owner.headers });
    assert.ok(audit.body.audit.some((a) =>
      a.event === "kyb_approved" && a.actor_id === "owner-1"));

    // Owner session is refused on the participant/trading surface.
    for (const [method, path, body] of [
        ["GET", "/api/rfqs", undefined],
        ["GET", "/api/bootstrap", undefined],
        ["POST", "/api/rfqs", { side: "sell", gpu: "H100",
          quantity: 1, grade_minimum: "C", warranty_min_months: 0,
          max_lead_days: 30, delivery_city: "Austin",
          delivery_state: "TX", delivery_street: "1 Owner Way" }],
        ["POST", "/api/rfqs/rfq-sample-1/award",
          { quote_id: "quote-sample-b", binding_ack: true }],
        ["GET", "/api/notifications", undefined],
        ["GET", "/api/ledger/balances", undefined]]) {
      const r = await call(env, method, path,
        { headers: owner.headers, body });
      assert.equal(r.status, 403, method + " " + path);
      assert.equal(r.body.code, "owner_dashboard_only");
    }
    // Public market + health still work for the owner.
    assert.equal((await call(env, "GET", "/api/market",
      { headers: owner.headers })).status, 200);
    // Logout revokes the owner session.
    await call(env, "POST", "/api/auth/logout",
      { headers: owner.headers, body: {} });
    assert.equal((await call(env, "GET", "/api/owner/overview",
      { headers: owner.headers })).status, 401);
  });

test("owner: migration seeds owner tables on pre-owner database",
  async () => {
    const env = makeEnv();
    env.DB._sqlite.exec(
      "DROP TABLE owner_sessions; DROP TABLE owner_users;");
    const owner = await login(env, OWNER);
    const ov = await call(env, "GET", "/api/owner/overview",
      { headers: owner.headers });
    assert.equal(ov.status, 200);
    assert.equal(ov.body.kpis.rfqs, 26);
    // Main site unchanged: buyer login + own data still work.
    const buyer = await login(env, BUYER1);
    const boot = await call(env, "GET", "/api/bootstrap",
      { headers: buyer.headers });
    assert.equal(boot.body.rfqs.length, 10);
  });

test("leak: anon/market surface, malformed cookie, apply enumeration",
  async () => {
    const env = makeEnv({ ADMIN_TOKEN: "adm-marker",
      OPENAI_API_KEY: "sk-marker" });
    // Malformed session cookie is no session (401), never a 500.
    const bad = await call(env, "GET", "/api/owner/overview",
      { headers: { cookie: "rfq_session=%" } });
    assert.equal(bad.status, 401);
    // Public/market payloads carry no private markers or secrets,
    // with or without spoofed role headers.
    for (const headers of [{}, { "x-role": "owner",
        "x-actor": "owner-1" }, { "x-role": "dealer",
        "x-actor": "dealer-a" }]) {
      for (const path of ["/api/health", "/api/risk/status",
          "/api/market", "/api/market/history", "/api/participants",
          "/api/bootstrap"]) {
        const r = await call(env, "GET", path, { headers });
        // Participant directory is authenticated-only now.
        assert.equal(r.status,
          path === "/api/participants" ? 401 : 200, path);
        const text = JSON.stringify(r.body);
        for (const marker of ["adm-marker", "sk-marker",
            "password_hash", "token_hash", "secret_hash",
            "1200 Sample Industrial", "contact_email",
            "Northwind AI", "Apex Silicon"])
          assert.ok(!text.includes(marker), path + " leaked " + marker);
      }
      // Health/risk disclose no global activity counts to anon.
      const health = await call(env, "GET", "/api/health", { headers });
      assert.deepEqual(Object.keys(health.body).sort(),
        ["db", "halt_reason", "ok", "trading_halted", "version"]);
    }
    // Duplicate application / login-email application: identical
    // generic 201, nothing stored (no contact-email oracle).
    const before = env.DB._sqlite.prepare(
      "SELECT COUNT(*) AS n FROM participants").get().n;
    for (const email of ["buyer1@northwind.example",
        "owner@awarddesk.example"]) {
      const r = await call(env, "POST", "/api/participants/apply",
        { body: { org_name: "Probe Co", type: "buyer",
          region: "Texas", contact_email: email } });
      assert.equal(r.status, 201, email);
      assert.equal(r.body.application.kyb_status, "pending");
    }
    const first = await call(env, "POST", "/api/participants/apply",
      { body: { org_name: "Fresh Co", type: "dealer",
        region: "Texas", contact_email: "ops@fresh.example" } });
    assert.equal(first.status, 201);
    const dup = await call(env, "POST", "/api/participants/apply",
      { body: { org_name: "Fresh Again", type: "dealer",
        region: "Texas", contact_email: "ops@fresh.example" } });
    assert.equal(dup.status, 201);
    assert.notEqual(dup.body.application.participant_id,
      first.body.application.participant_id);
    const after = env.DB._sqlite.prepare(
      "SELECT COUNT(*) AS n FROM participants").get().n;
    assert.equal(after, before + 1); // only the fresh application
  });

test("headers: CSP/HSTS/Permissions-Policy on both sites, intake-safe",
  () => {
    const web = readFileSync(new URL("../web/_headers", import.meta.url),
      "utf8");
    const owner = readFileSync(
      new URL("../owner/_headers", import.meta.url), "utf8");
    for (const [name, text] of [["web", web], ["owner", owner]]) {
      assert.match(text, /Content-Security-Policy:/, name);
      assert.match(text, /Strict-Transport-Security: max-age=31536000/,
        name);
      assert.match(text, /Permissions-Policy:.*camera=\(\)/, name);
      assert.match(text, /Permissions-Policy:.*microphone=\(\)/, name);
      assert.match(text, /Permissions-Policy:.*geolocation=\(\)/, name);
      assert.match(text, /object-src 'none'/, name);
      assert.match(text, /base-uri 'self'/, name);
      assert.match(text, /form-action 'self'/, name);
      assert.match(text, /frame-ancestors 'self'/, name);
      assert.match(text, /X-Content-Type-Options: nosniff/, name);
      // Both apps are single inline-script files for now.
      assert.match(text, /script-src 'self' 'unsafe-inline'/, name);
      assert.match(text, /style-src 'self' 'unsafe-inline'/, name);
    }
    // Web intake: pdf.js + Tesseract.js load from jsDelivr, spawn
    // blob workers, compile WASM, and fetch OCR language data.
    assert.match(web, /script-src[^;]*'wasm-unsafe-eval'/);
    assert.match(web, /script-src[^;]*https:\/\/cdn\.jsdelivr\.net/);
    assert.match(web, /worker-src 'self' blob: https:\/\/cdn\.jsdelivr\.net/);
    assert.match(web, /connect-src[^;]*https:\/\/tessdata\.projectnaptha\.com/);
    assert.match(web, /img-src 'self' data: blob:/);
    // Owner: no CDN/worker/WASM surface at all.
    assert.ok(!owner.includes("jsdelivr"));
    assert.ok(!owner.includes("wasm-unsafe-eval"));
    assert.match(owner, /worker-src 'none'/);
    assert.match(owner, /connect-src 'self';/);
  });

test("owner UI: sample login stays public/prefilled; auth race guards",
  () => {
    const html = readFileSync(
      new URL("../owner/index.html", import.meta.url), "utf8");
    // Sample owner login remains visible and prefilled by design.
    assert.ok(html.includes("Sample owner account"));
    assert.ok(html.includes('value="owner@awarddesk.example"'));
    assert.ok(html.includes('value="Owner-Sample-2026!"'));
    // Login double-submit guard disables both login buttons.
    assert.match(html, /if \(state\.loginBusy\) return/);
    assert.match(html, /\$\("#one-click"\), \$\("#login-submit"\)/);
    assert.match(html, /b\.disabled = true/);
    // Generation guard: pending section fetch cannot repopulate
    // cache/view after logout or identity change.
    assert.match(html, /const gen = state\.gen;\s*\n\s*state\.section = id/);
    assert.match(html,
      /if \(gen !== state\.gen \|\| !state\.user\) return;/);
    // Failed logout keeps the session and says so (no fake success);
    // only success (or an already-gone 401 session) shows login.
    assert.match(html, /Log out failed:/);
    assert.match(html, /You are still logged in/);
    assert.ok(!html.includes('.catch(() => {});\n    state.user = null'));
    // Multi-tab/focus identity revalidation.
    assert.match(html, /addEventListener\("focus"/);
    assert.match(html, /visibilitychange/);
    assert.match(html, /addEventListener\("storage"/);
    assert.match(html, /revalidateIdentity/);
  });

test("cited lanes + range fields + notif badge/cache freshness",
  async () => {
    const env = makeEnv();
    const owner = await login(env, OWNER);
    // API: cited rows carry value_low/high_cents; range-only rows
    // exist (value_cents null) and lanes cover appraisal/ask/rental.
    const market = await call(env, "GET", "/api/owner/market",
      { headers: owner.headers });
    assert.equal(market.status, 200);
    const obs = market.body.observations;
    assert.equal(obs.length, market.body.cited_count);
    const laneOf = (r) => r.metric === "reference_value" ? "appraisal"
      : r.metric === "median_ask" ? "ask"
      : String(r.metric).startsWith("rental") ? "rental" : "other";
    const lanes = {};
    for (const r of obs) lanes[laneOf(r)] = (lanes[laneOf(r)] || 0) + 1;
    assert.ok(lanes.appraisal > 0 && lanes.ask > 0 && lanes.rental > 0,
      JSON.stringify(lanes));
    assert.equal(Object.values(lanes).reduce((a, b) => a + b, 0),
      obs.length);
    const rangeOnly = obs.filter((r) => r.value_cents === null);
    assert.ok(rangeOnly.length > 0);
    assert.ok(rangeOnly.every((r) =>
      Number.isInteger(r.value_low_cents) &&
      Number.isInteger(r.value_high_cents) &&
      r.value_low_cents <= r.value_high_cents));
    assert.ok(obs.filter((r) => r.unit === "usd_per_gpu_hour")
      .every((r) => laneOf(r) === "rental"));

    // Whole-table failed count: seed beyond any page derivation.
    const ins = env.DB._sqlite.prepare(
      "INSERT INTO notifications (recipient_id, event_type, rfq_id," +
      " detail_json, created_at, channel, status, attempts," +
      " last_error) VALUES ('buyer-1','award',NULL,'{}'," +
      " '2026-12-28T00:00:00.000Z',?,?,1,'boom')");
    ins.run("email", "failed"); ins.run("webhook", "failed");
    ins.run("email", "pending");
    const notifs = await call(env, "GET",
      "/api/owner/notifications?limit=1", { headers: owner.headers });
    assert.equal(notifs.status, 200);
    assert.equal(notifs.body.notifications.length, 1); // page truncated
    assert.equal(notifs.body.totals.failed, 2); // totals are not
    assert.equal(notifs.body.totals.pending, 1);
    assert.ok(notifs.body.totals.total >= 3);
    assert.ok(notifs.body.totals.unread >= 3);
    const ov = await call(env, "GET", "/api/owner/overview",
      { headers: owner.headers });
    assert.equal(ov.body.kpis.notifications_failed, 2);

    // Owner UI: lane-separated cited tables, range-only rendering,
    // failed badge, stale-while-revalidate cache.
    const ownerHtml = readFileSync(
      new URL("../owner/index.html", import.meta.url), "utf8");
    for (const text of ["Appraisal / reference values", "Median asks",
        "Rental list prices", "range only — no point value",
        "value_low_cents", "value_high_cents", "data-notif-badge",
        "updateNotifBadgeFrom", "sectionSeq", "cached.html",
        "data-kyb-dismiss"])
      assert.ok(ownerHtml.includes(text), "owner missing " + text);
    assert.ok(!ownerHtml.includes("range_low_cents"));
    // Sample owner password stays plain/prefilled by design.
    assert.ok(ownerHtml.includes('value="Owner-Sample-2026!"'));
    assert.ok(ownerHtml.includes('type="text"'));

    // Main UI: cited range uses the API's value_* field names.
    const webHtml = readFileSync(
      new URL("../web/index.html", import.meta.url), "utf8");
    assert.ok(webHtml.includes("o.value_low_cents"));
    assert.ok(webHtml.includes("o.value_high_cents"));
    assert.ok(!webHtml.includes("range_low_cents"));
    assert.ok(!webHtml.includes("range_high_cents"));
    assert.ok(webHtml.includes("range only — no point value"));
  });
