// v1.2.24 regression: Dealer A Home "Could not load / internal
// error" live, buyer fine. Root cause: D1 caps bound parameters at
// 100 per query; rfqDetails' participants query bound the page ids
// four times, so dealer-a/b (25 visible RFQs) bound 101 values and
// bootstrap 500'd. Local SQLite has no such cap, so this harness
// enforces the D1 cap on every bind.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/worker.js";

const SCHEMA = readFileSync(new URL("../db/schema.sql", import.meta.url),
  "utf8");
const D1_MAX_BINDS = 100;
function fakeD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(SCHEMA);
  const wrap = (sql, binds = []) => ({
    bind: (...a) => {
      if (a.length > D1_MAX_BINDS)
        throw new Error("D1_ERROR: too many SQL variables: binds=" +
          a.length);
      return wrap(sql, a);
    },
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
const makeEnv = () => ({ DB: fakeD1(), SITE: "main",
  ASSETS: { fetch: async () => new Response("static",
    { status: 200 }) } });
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
const ACCOUNTS = [
  ["buyer1@northwind.example", "Buyer1-Sample-2026!", "buyer-1"],
  ["buyer2@helios.example", "Buyer2-Sample-2026!", "buyer-2"],
  ["buyer3@vertex.example", "Buyer3-Sample-2026!", "buyer-3"],
  ["dealera@dealer-a.example", "DealerA-Sample-2026!", "dealer-a"],
  ["dealerb@dealer-b.example", "DealerB-Sample-2026!", "dealer-b"],
  ["dealerc@dealer-c.example", "DealerC-Sample-2026!", "dealer-c"],
  ["dealerd@dealer-d.example", "DealerD-Sample-2026!", "dealer-d"],
  ["dealere@dealer-e.example", "DealerE-Sample-2026!", "dealer-e"],
];
async function login(env, email, password) {
  const r = await call(env, "POST", "/api/auth/login",
    { body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { authorization: "Bearer " + r.body.session_token };
}

test("bootstrap/home succeeds for every sample participant " +
  "under the D1 100-bind cap (dealer-a/b see 25 RFQs)", async () => {
  const env = makeEnv();
  for (const [email, password, pid] of ACCOUNTS) {
    const headers = await login(env, email, password);
    const boot = await call(env, "GET", "/api/bootstrap", { headers });
    assert.equal(boot.status, 200,
      pid + " bootstrap: " + JSON.stringify(boot.body));
    assert.equal(boot.body.rfqs.length, boot.body.rfqs_total, pid);
    if (pid === "dealer-a" || pid === "dealer-b")
      assert.equal(boot.body.rfqs_total, 25, pid);
  }
});

test("max-size pages stay under the D1 bind cap: bootstrap/" +
  "rfqs limit=100, activity limit=200", async () => {
  const env = makeEnv();
  const dealer = await login(env, ACCOUNTS[3][0], ACCOUNTS[3][1]);
  for (const path of ["/api/bootstrap?limit=100",
      "/api/rfqs?limit=100", "/api/activity?limit=200"]) {
    const r = await call(env, "GET", path, { headers: dealer });
    assert.equal(r.status, 200, path + ": " + JSON.stringify(r.body));
  }
  const buyer = await login(env, ACCOUNTS[0][0], ACCOUNTS[0][1]);
  const act = await call(env, "GET", "/api/activity?limit=200",
    { headers: buyer });
  assert.equal(act.status, 200, JSON.stringify(act.body));
});
