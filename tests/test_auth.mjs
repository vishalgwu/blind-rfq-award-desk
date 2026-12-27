// Login/session tests in PRODUCTION mode: AUTH_ALLOW_HEADER_ACTORS is
// OFF (as pinned in wrangler.jsonc), so x-role/x-actor headers must
// not impersonate anyone. Run: node --test tests/test_auth.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/worker.js";

const SCHEMA = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");
function fakeD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(SCHEMA);
  const wrap = (sql, binds = []) => ({
    bind: (...a) => wrap(sql, a),
    async first() { const r = sqlite.prepare(sql).get(...binds);
      return r === undefined ? null : { ...r }; },
    async all() { return { results: sqlite.prepare(sql).all(...binds).map(r => ({ ...r })) }; },
    async run() { const i = sqlite.prepare(sql).run(...binds);
      return { success: true, meta: { changes: Number(i.changes),
        last_row_id: Number(i.lastInsertRowid) } }; },
    _exec() { return sqlite.prepare(sql).run(...binds); },
    _batchResult() {
      if (/^\s*(select|with)\b/i.test(sql))
        return { success: true,
          results: sqlite.prepare(sql).all(...binds).map(r => ({ ...r })),
          meta: { changes: 0 } };
      const i = this._exec();
      return { success: true, results: [], meta: { changes: Number(i.changes) } };
    },
  });
  return { prepare: (sql) => wrap(sql), _sqlite: sqlite,
    async batch(stmts) { sqlite.exec("BEGIN");
      try { const out = stmts.map(s => s._batchResult());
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
const BUYER1 = { email: "buyer1@northwind.example",
  password: "Buyer1-Sample-2026!" };
const DEALERA = { email: "dealera@dealer-a.example",
  password: "DealerA-Sample-2026!" };

test("auth: login, me, own data only, logout invalidates", async () => {
  const env = makeEnv();
  // No login: private surfaces closed, market prices public.
  assert.equal((await call(env, "GET", "/api/rfqs")).status, 401);
  assert.equal((await call(env, "GET", "/api/auth/me")).status, 401);
  const mkt = await call(env, "GET", "/api/market");
  assert.equal(mkt.status, 200);
  assert.equal(mkt.body.observations.length, 56);
  const boot = await call(env, "GET", "/api/bootstrap");
  assert.deepEqual(boot.body.rfqs, []); // public market view

  // Wrong password and unknown email: same 401, no oracle.
  for (const body of [{ ...BUYER1, password: "wrong" },
      { email: "nobody@example.com", password: BUYER1.password }, {}]) {
    const r = await call(env, "POST", "/api/auth/login", { body });
    assert.equal(r.status, 401);
    assert.equal(r.body.code, "invalid_credentials");
  }

  // Correct login: cookie + bearer token, identity from session.
  const login = await call(env, "POST", "/api/auth/login", { body: BUYER1 });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  assert.equal(login.body.user.participant_id, "buyer-1");
  assert.equal(login.body.user.role, "buyer");
  assert.equal(login.body.user.sample_account, true);
  const cookie = login.headers.get("set-cookie");
  assert.match(cookie, /rfq_session=/);
  assert.match(cookie, /HttpOnly/);
  const token = login.body.session_token;
  assert.ok(token.startsWith("ses_"));

  const me = await call(env, "GET", "/api/auth/me",
    { headers: { cookie: cookie.split(";")[0] } });
  assert.equal(me.status, 200);
  assert.equal(me.body.user.email, BUYER1.email);

  // Buyer 1 session sees own RFQs; header spoofing cannot switch actor.
  const mine = await call(env, "GET", "/api/bootstrap",
    { headers: { authorization: "Bearer " + token,
        "x-role": "dealer", "x-actor": "dealer-a" } });
  assert.equal(mine.status, 200);
  assert.equal(mine.body.rfqs.length, 10); // Buyer 1 view, not Dealer A
  const detail = mine.body.rfqs.find((d) => d.rfq.id === "rfq-sample-1");
  assert.equal(detail.quotes.length, 3);

  // Logout revokes the session server-side.
  const out = await call(env, "POST", "/api/auth/logout",
    { headers: { authorization: "Bearer " + token }, body: {} });
  assert.equal(out.status, 200);
  assert.match(out.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await call(env, "GET", "/api/auth/me",
    { headers: { authorization: "Bearer " + token } })).status, 401);
  assert.equal((await call(env, "GET", "/api/rfqs",
    { headers: { authorization: "Bearer " + token } })).status, 401);
});

test("auth: x-role/x-actor headers cannot impersonate in prod mode", async () => {
  const env = makeEnv();
  for (const headers of [
      { "x-role": "buyer", "x-actor": "buyer-1" },
      { "x-role": "dealer", "x-actor": "dealer-a" }]) {
    const r = await call(env, "GET", "/api/rfqs/rfq-sample-1", { headers });
    assert.equal(r.status, 401);
    assert.ok(!JSON.stringify(r.body).includes("21300000"));
  }
  // Health with spoofed headers stays public (no counts oracle).
  const h = await call(env, "GET", "/api/health",
    { headers: { "x-role": "buyer", "x-actor": "buyer-1" } });
  assert.equal(h.body.counts, undefined);
});

test("auth: dealer login sees only own quote; expiry enforced", async () => {
  const env = makeEnv();
  const login = await call(env, "POST", "/api/auth/login", { body: DEALERA });
  assert.equal(login.status, 200);
  const auth = { authorization: "Bearer " + login.body.session_token };
  const detail = await call(env, "GET", "/api/rfqs/rfq-sample-1",
    { headers: auth });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.quotes.length, 1);
  assert.equal(detail.body.quotes[0].dealer_id, "dealer-a");
  assert.ok(!JSON.stringify(detail.body).includes("21300000"));

  // Expire the session in the DB: next call is 401.
  env.DB._sqlite.prepare(
    "UPDATE sessions SET expires_at = '2020-01-01T00:00:00.000Z'").run();
  assert.equal((await call(env, "GET", "/api/auth/me",
    { headers: auth })).status, 401);

  // Passwords are stored hashed, sessions stored hashed.
  const u = env.DB._sqlite.prepare(
    "SELECT password_hash FROM users WHERE email = ?").get(DEALERA.email);
  assert.ok(!u.password_hash.includes(DEALERA.password));
  assert.match(u.password_hash, /^[0-9a-f]{64}$/);
  const s = env.DB._sqlite.prepare(
    "SELECT token_hash FROM sessions").get();
  assert.match(s.token_hash, /^[0-9a-f]{64}$/);
  assert.ok(!s.token_hash.includes(login.body.session_token));
});

test("auth: all 8 sample accounts log in; migration seeds old DB", async () => {
  const env = makeEnv();
  const accounts = [
    ["buyer1@northwind.example", "Buyer1-Sample-2026!", "buyer-1"],
    ["buyer2@helios.example", "Buyer2-Sample-2026!", "buyer-2"],
    ["buyer3@vertex.example", "Buyer3-Sample-2026!", "buyer-3"],
    ["dealera@dealer-a.example", "DealerA-Sample-2026!", "dealer-a"],
    ["dealerb@dealer-b.example", "DealerB-Sample-2026!", "dealer-b"],
    ["dealerc@dealer-c.example", "DealerC-Sample-2026!", "dealer-c"],
    ["dealerd@dealer-d.example", "DealerD-Sample-2026!", "dealer-d"],
    ["dealere@dealer-e.example", "DealerE-Sample-2026!", "dealer-e"],
  ];
  for (const [email, password, pid] of accounts) {
    const r = await call(env, "POST", "/api/auth/login",
      { body: { email, password } });
    assert.equal(r.status, 200, email);
    assert.equal(r.body.user.participant_id, pid);
  }
  // Pre-auth database (users/sessions dropped): first API call
  // migrates + seeds, login then works without manual SQL.
  const old = makeEnv();
  old.DB._sqlite.exec("DROP TABLE sessions; DROP TABLE users;");
  const r = await call(old, "POST", "/api/auth/login", { body: BUYER1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test("auth: logout->login cycles all 8 accounts repeat (5 rounds)", async () => {
  const env = makeEnv();
  const accounts = [
    ["buyer1@northwind.example", "Buyer1-Sample-2026!", "buyer-1"],
    ["buyer2@helios.example", "Buyer2-Sample-2026!", "buyer-2"],
    ["buyer3@vertex.example", "Buyer3-Sample-2026!", "buyer-3"],
    ["dealera@dealer-a.example", "DealerA-Sample-2026!", "dealer-a"],
    ["dealerb@dealer-b.example", "DealerB-Sample-2026!", "dealer-b"],
    ["dealerc@dealer-c.example", "DealerC-Sample-2026!", "dealer-c"],
    ["dealerd@dealer-d.example", "DealerD-Sample-2026!", "dealer-d"],
    ["dealere@dealer-e.example", "DealerE-Sample-2026!", "dealer-e"],
  ];
  // 40 logins from one IP in one window: above the old 30/min cap
  // that also broke repeat switching; each login is preceded by a
  // logout of the previous portal, exactly like the UI flow.
  let token = null;
  for (let round = 0; round < 5; round++) {
    for (const [email, password, pid] of accounts) {
      if (token) {
        const out = await call(env, "POST", "/api/auth/logout",
          { headers: { authorization: "Bearer " + token }, body: {} });
        assert.equal(out.status, 200);
        assert.equal((await call(env, "GET", "/api/auth/me",
          { headers: { authorization: "Bearer " + token } })).status, 401);
      }
      const r = await call(env, "POST", "/api/auth/login",
        { body: { email, password } });
      assert.equal(r.status, 200, `round ${round} ${email}`);
      assert.equal(r.body.user.participant_id, pid);
      token = r.body.session_token;
    }
  }
});

test("auth: every buyer<->dealer cross switch (logout then login)", async () => {
  const buyers = [
    ["buyer1@northwind.example", "Buyer1-Sample-2026!", "buyer-1"],
    ["buyer2@helios.example", "Buyer2-Sample-2026!", "buyer-2"],
    ["buyer3@vertex.example", "Buyer3-Sample-2026!", "buyer-3"],
  ];
  const dealers = [
    ["dealera@dealer-a.example", "DealerA-Sample-2026!", "dealer-a"],
    ["dealerb@dealer-b.example", "DealerB-Sample-2026!", "dealer-b"],
    ["dealerc@dealer-c.example", "DealerC-Sample-2026!", "dealer-c"],
    ["dealerd@dealer-d.example", "DealerD-Sample-2026!", "dealer-d"],
    ["dealere@dealer-e.example", "DealerE-Sample-2026!", "dealer-e"],
  ];
  // Includes the reported Buyer 1 -> Dealer B flow. Fresh env per
  // source account keeps the login rate cap out of the matrix.
  let crossIp = 0;
  for (const [src, targets] of [[buyers, dealers], [dealers, buyers]]) {
    for (const [sEmail, sPw, sPid] of src) {
      const env = makeEnv();
      // Unique IP per source: the per-IP login cap is isolate-global
      // and this matrix performs >120 logins in one process.
      const ip = { "x-forwarded-for": "10.9." + (++crossIp) + ".1" };
      let r = await call(env, "POST", "/api/auth/login",
        { headers: ip, body: { email: sEmail, password: sPw } });
      assert.equal(r.status, 200, sEmail);
      assert.equal(r.body.user.participant_id, sPid);
      let token = r.body.session_token;
      for (const [tEmail, tPw, tPid] of targets) {
        const out = await call(env, "POST", "/api/auth/logout",
          { headers: { authorization: "Bearer " + token }, body: {} });
        assert.equal(out.status, 200, `${sPid} logout`);
        r = await call(env, "POST", "/api/auth/login",
          { headers: ip, body: { email: tEmail, password: tPw } });
        assert.equal(r.status, 200, `${sPid} -> ${tPid}`);
        assert.equal(r.body.user.participant_id, tPid);
        token = r.body.session_token;
        const me = await call(env, "GET", "/api/auth/me",
          { headers: { authorization: "Bearer " + token } });
        assert.equal(me.body.user.participant_id, tPid);
        // Switch back to the source for the next target.
        await call(env, "POST", "/api/auth/logout",
          { headers: { authorization: "Bearer " + token }, body: {} });
        r = await call(env, "POST", "/api/auth/login",
          { headers: ip, body: { email: sEmail, password: sPw } });
        assert.equal(r.status, 200, `${tPid} -> ${sPid}`);
        token = r.body.session_token;
      }
    }
  }
});

test("frontend identity guards: owner reject, races, multi-tab, logout", () => {
  const html = readFileSync(new URL("../web/index.html", import.meta.url),
    "utf8");
  // Sample login ID/password stay public and prefilled exactly, and
  // the top-right dropdowns remain the only login entry.
  for (const cred of [
      "buyer1@northwind.example", "Buyer1-Sample-2026!",
      "buyer2@helios.example", "Buyer2-Sample-2026!",
      "buyer3@vertex.example", "Buyer3-Sample-2026!",
      "dealera@dealer-a.example", "DealerA-Sample-2026!",
      "dealerb@dealer-b.example", "DealerB-Sample-2026!",
      "dealerc@dealer-c.example", "DealerC-Sample-2026!",
      "dealerd@dealer-d.example", "DealerD-Sample-2026!",
      "dealere@dealer-e.example", "DealerE-Sample-2026!"])
    assert.ok(html.includes(cred), cred);
  assert.ok(html.includes("SAMPLE_ACCOUNTS.slice(0, 3)"));
  assert.ok(html.includes("SAMPLE_ACCOUNTS.slice(3)"));
  // C2: owner/non-participant users are never adopted on the main
  // site; the owner session is cleared and a clear message shown.
  assert.ok(html.includes("function isParticipantUser(user)"));
  assert.ok(html.includes("That is the owner account. Use a buyer"));
  assert.ok(html.includes("function clearOwnerSession()"));
  assert.ok(html.includes('"owner_dashboard_only"'));
  // C3: generation guard + AbortController in api(); stale responses
  // are ignored so private data cannot paint after logout/switch.
  assert.ok(html.includes("identityGeneration++"));
  assert.ok(html.includes("new AbortController()"));
  assert.ok(html.includes("function stalePromise()"));
  assert.ok(html.includes("if (stale()) return stalePromise();"));
  // C4: revalidate on focus/visibility/storage/pageshow and before
  // mutating actions; 401s recover to the market home.
  assert.ok(html.includes('window.addEventListener("focus"'));
  assert.ok(html.includes('document.addEventListener("visibilitychange"'));
  assert.ok(html.includes('window.addEventListener("storage"'));
  assert.ok(html.includes('window.addEventListener("pageshow"'));
  assert.ok(html.includes("Account changed in another tab"));
  assert.ok(html.includes("action was not sent"));
  assert.ok(html.includes("function handleUnauthorized()"));
  assert.ok(html.includes('"session_invalid"'));
  // C5: logout success only on server confirmation; failure keeps
  // the identity and offers retry.
  assert.ok(html.includes("Log out failed"));
  assert.ok(html.includes("still logged in as"));
  assert.ok(!html.includes('.catch(function(){ return null; })\n' +
    '    .then(function(){\n      setIdentity(null);\n' +
    '      toast("Logged out'));
  // Double-select + init race: both dropdowns disabled until the
  // identity resolves and for the whole switch.
  assert.match(html, /id="loginBuyerBtn" type="button" disabled/);
  assert.match(html, /id="loginDealerBtn" type="button" disabled/);
  assert.ok(html.includes("function updateLoginMenuState()"));
  assert.ok(html.includes("identityBusy || !identityReady"));
  assert.ok(html.includes("refreshIdentity({initial:true, force:true})"));
});
