// Sample agents + feedback seed (labelled Sample): five agents,
// eight feedback entries across the calibration bands, and a
// hash-chained action per agent, seeded idempotently on the
// migration cold start (ddl-agents-sample), empty-DB bootstrap,
// and operator reset. No usable Sample credential exists.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/worker.js";

const SCHEMA = readFileSync(new URL("../db/schema.sql", import.meta.url),
  "utf8");
function fakeD1(sqlite = null, withSchema = true) {
  sqlite = sqlite || new DatabaseSync(":memory:");
  if (withSchema) sqlite.exec(SCHEMA);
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
const makeEnv = (db) => ({ DB: db || fakeD1(),
  ADMIN_TOKEN: "test-admin-token",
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
const OWNER = { email: "owner@awarddesk.example",
  password: "Owner-Sample-2026!" };
const BUYER1 = { email: "buyer1@northwind.example",
  password: "Buyer1-Sample-2026!" };
async function login(env, creds) {
  const r = await call(env, "POST", "/api/auth/login", { body: creds });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { headers: { authorization: "Bearer " + r.body.session_token },
    user: r.body.user };
}
const count = (env, sql) =>
  env.DB._sqlite.prepare(sql).get().n;
// Simulate a fresh isolate cold start against the same database:
// new DB binding object (WeakSet miss) with the version marker
// cleared, so the full idempotent migration incl. the seed reruns.
async function coldStart(env) {
  env.DB._sqlite.prepare("DELETE FROM system_secrets WHERE " +
    "key = 'core_schema_version'").run();
  const fresh = makeEnv(fakeD1(env.DB._sqlite, false));
  const r = await call(fresh, "GET", "/api/health");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return fresh;
}

test("seed: 5 Sample agents, 8 Sample feedback, calibration " +
  "buckets populate, chain verifies with 5 entries", async () => {
  const env = makeEnv();
  const owner = await login(env, OWNER);
  const buyer = await login(env, BUYER1);
  const d = await call(env, "GET", "/api/owner/agents-feedback",
    { headers: owner.headers });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.equal(d.body.agents.length, 5);
  assert.ok(d.body.agents.every((a) => a.sample === true &&
    a.name.startsWith("Sample ") && a.status === "active" &&
    a.token_hash === undefined));
  assert.deepEqual([...new Set(d.body.agents.map((a) => a.surface))]
    .sort(), ["api", "cli", "mcp"]);
  assert.deepEqual([...new Set(d.body.agents.map((a) =>
    a.owner_role))].sort(), ["buyer", "dealer"]);
  // Grantable scopes only (server list is the authority).
  const mine = await call(env, "GET", "/api/agents",
    { headers: buyer.headers });
  assert.equal(mine.body.agents.length, 1);
  assert.equal(mine.body.agents[0].sample, true);
  for (const a of d.body.agents)
    for (const sc of a.scopes)
      assert.ok(mine.body.grantable_scopes.includes(sc), sc);
  // Hash-only tokens in storage.
  const hashes = env.DB._sqlite.prepare(
    "SELECT token_hash FROM agents WHERE is_sample = 1").all();
  assert.equal(hashes.length, 5);
  assert.ok(hashes.every((r) => /^[0-9a-f]{64}$/.test(r.token_hash)));
  // Feedback: 8 Sample, correct/corrected mix, bands populated.
  assert.equal(d.body.feedback.length, 8);
  assert.ok(d.body.feedback.every((f) => f.sample === true &&
    f.note.startsWith("Sample feedback:")));
  assert.equal(d.body.feedback_stats.total, 8);
  assert.equal(d.body.feedback_stats.by_verdict.correct, 4);
  assert.equal(d.body.feedback_stats.by_verdict.corrected, 4);
  const bands = d.body.feedback_stats.calibration;
  assert.equal(bands.length, 5);
  assert.ok(bands.slice(1).every((b) => b.n > 0),
    JSON.stringify(bands));
  assert.ok(d.body.feedback.every((f) => f.agent_uid &&
    f.confidence >= 0.55 && f.confidence <= 0.98));
  // Chain: 5 seeded entries, verify passes.
  assert.equal(d.body.chain.count, 5);
  assert.equal(d.body.agent_actions.length, 5);
  const v = await call(env, "POST",
    "/api/owner/agents-feedback/verify-chain",
    { headers: owner.headers, body: {} });
  assert.deepEqual(v.body, { ok: true, broken_at: null, count: 5 });
});

test("seed idempotent: bootstrap twice, counts stable", async () => {
  let env = makeEnv();
  await login(env, OWNER);
  env = await coldStart(env);
  env = await coldStart(env);
  assert.equal(count(env,
    "SELECT COUNT(*) AS n FROM agents WHERE is_sample = 1"), 5);
  assert.equal(count(env,
    "SELECT COUNT(*) AS n FROM feedback WHERE is_sample = 1"), 8);
  assert.equal(count(env,
    "SELECT COUNT(*) AS n FROM agent_actions"), 5);
  const owner = await login(env, OWNER);
  const v = await call(env, "POST",
    "/api/owner/agents-feedback/verify-chain",
    { headers: owner.headers, body: {} });
  assert.equal(v.body.ok, true);
  assert.equal(v.body.count, 5);
});

test("seed appends after an existing real chain tail", async () => {
  // Simulate prod before this seed existed: a real agent + GENESIS
  // chain entry already present when the migration first runs.
  const { createHash } = await import("node:crypto");
  const sha = (s) => createHash("sha256").update(s).digest("hex");
  const canonical = (o) => JSON.stringify(Object.fromEntries(
    Object.keys(o).sort().map((k) => [k, o[k]])));
  const env = makeEnv();
  const db = env.DB._sqlite;
  db.prepare("INSERT INTO agents (agent_uid, " +
    "owner_participant_id, name, surface, scopes_json, " +
    "token_hash, status, created_at) VALUES ('real-agent-1', " +
    "'buyer-1', 'Real ops agent', 'api', '[\"read\"]', ?, " +
    "'active', '2026-12-20T00:00:00.000Z')").run("0".repeat(64));
  const entry = { agent_uid: "real-agent-1", owner_id: "buyer-1",
    action: "agent:create", entity_type: "agent",
    entity_id: "real-agent-1",
    payload_hash: sha(canonical({ name: "Real ops agent" })),
    confidence: null, threshold_decision: "auto",
    outcome: "created", prev_hash: "GENESIS",
    created_at: "2026-12-20T00:00:00.000Z" };
  const tail = sha("GENESIS" + canonical(entry));
  db.prepare("INSERT INTO agent_actions (agent_uid, owner_id, " +
    "action, entity_type, entity_id, payload_hash, confidence, " +
    "threshold_decision, outcome, prev_hash, entry_hash, " +
    "created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(entry.agent_uid, entry.owner_id, entry.action,
      entry.entity_type, entry.entity_id, entry.payload_hash,
      entry.confidence, entry.threshold_decision, entry.outcome,
      entry.prev_hash, tail, entry.created_at);
  await login(env, OWNER); // first call runs the seed migration
  assert.equal(count(env,
    "SELECT COUNT(*) AS n FROM agents WHERE is_sample = 1"), 5);
  assert.equal(count(env,
    "SELECT COUNT(*) AS n FROM feedback WHERE is_sample = 1"), 8);
  const firstSample = db.prepare(
    "SELECT prev_hash FROM agent_actions WHERE agent_uid LIKE " +
    "'agent-sample-%' ORDER BY id LIMIT 1").get();
  assert.equal(firstSample.prev_hash, tail);
  const owner = await login(env, OWNER);
  const v = await call(env, "POST",
    "/api/owner/agents-feedback/verify-chain",
    { headers: owner.headers, body: {} });
  assert.equal(v.body.ok, true, JSON.stringify(v.body));
  assert.equal(v.body.count, 6); // 1 real + 5 Sample
});

test("reset: Sample feedback reseeds, agents + chain survive, " +
  "revoked Sample agent stays revoked", async () => {
  const env = makeEnv();
  const owner = await login(env, OWNER);
  const rev = await call(env, "POST",
    "/api/owner/agents/agent-sample-vertex-reader/revoke",
    { headers: owner.headers, body: {} });
  assert.equal(rev.status, 200, JSON.stringify(rev.body));
  const reset = await call(env, "POST", "/api/reset",
    { headers: { "x-admin-token": "test-admin-token" }, body: {} });
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  assert.equal(count(env,
    "SELECT COUNT(*) AS n FROM agents WHERE is_sample = 1"), 5);
  assert.equal(count(env,
    "SELECT COUNT(*) AS n FROM feedback WHERE is_sample = 1"), 8);
  assert.equal(count(env,
    "SELECT COUNT(*) AS n FROM agent_actions"), 5);
  assert.equal(env.DB._sqlite.prepare(
    "SELECT status FROM agents WHERE agent_uid = " +
    "'agent-sample-vertex-reader'").get().status, "revoked");
  const owner2 = await login(env, OWNER);
  const v = await call(env, "POST",
    "/api/owner/agents-feedback/verify-chain",
    { headers: owner2.headers, body: {} });
  assert.deepEqual(v.body, { ok: true, broken_at: null, count: 5 });
});

test("empty database bootstrap seeds Sample agents/feedback",
  async () => {
    const env = makeEnv(fakeD1(new DatabaseSync(":memory:"), false));
    const owner = await login(env, OWNER);
    const d = await call(env, "GET", "/api/owner/agents-feedback",
      { headers: owner.headers });
    assert.equal(d.status, 200, JSON.stringify(d.body));
    assert.equal(d.body.agents.filter((a) => a.sample).length, 5);
    assert.equal(d.body.feedback.filter((f) => f.sample).length, 8);
    assert.equal(d.body.chain.count, 5);
  });

test("pre-is_sample database: columns added, seed lands", async () => {
  // Prod shape before this change: agents/feedback tables exist
  // without is_sample and hold zero rows.
  const oldSchema = SCHEMA
    .replace("    revoked_at           TEXT,\n" +
      "    is_sample            INTEGER NOT NULL DEFAULT 0\n",
      "    revoked_at           TEXT\n")
    .replace("    created_at            TEXT NOT NULL,\n" +
      "    is_sample             INTEGER NOT NULL DEFAULT 0\n",
      "    created_at            TEXT NOT NULL\n");
  assert.ok(!oldSchema.includes("revoked_at           TEXT,\n" +
    "    is_sample"));
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(oldSchema);
  const env = makeEnv(fakeD1(sqlite, false));
  const owner = await login(env, OWNER);
  const d = await call(env, "GET", "/api/owner/agents-feedback",
    { headers: owner.headers });
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.equal(d.body.agents.filter((a) => a.sample).length, 5);
  assert.equal(d.body.feedback.filter((f) => f.sample).length, 8);
  assert.equal(d.body.chain.count, 5);
});

test("owner UI: Sample badges + seeded empty-state copy", () => {
  const ownerHtml = readFileSync(
    new URL("../owner/index.html", import.meta.url), "utf8");
  assert.ok(ownerHtml.includes('pill("Sample", "warn")'));
  assert.ok(ownerHtml.includes("Labelled Sample"));
  const webHtml = readFileSync(
    new URL("../web/index.html", import.meta.url), "utf8");
  assert.ok(webHtml.includes("a.sample"));
  const workerSrc = readFileSync(
    new URL("../src/worker.js", import.meta.url), "utf8");
  assert.ok(workerSrc.includes('"ddl-agents-sample"'));
  assert.ok(workerSrc.includes("batch-v15"));
});
