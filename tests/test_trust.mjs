// Trust layer tests: document vault stub + e-sign audit stub, dispute
// freeze, logistics/insurance evidence, global serial registry.
// Run: node --test tests/test_trust.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import worker from "../src/worker.js";

const SCHEMA = readFileSync(new URL("../db/schema.sql", import.meta.url),
  "utf8");
function fakeD1(sqlite = new DatabaseSync(":memory:"), loadSchema = true) {
  if (loadSchema) sqlite.exec(SCHEMA);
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
const makeEnv = (db) => ({ AUTH_ALLOW_HEADER_ACTORS: "1",
  ADMIN_TOKEN: "test-admin-token", DB: db || fakeD1(),
  ASSETS: { fetch: async () => new Response("static", { status: 200 }) } });
async function call(env, method, path, { role, actor, body, headers = {} } = {}) {
  const h = { ...headers };
  if (role) h["x-role"] = role;
  if (actor) h["x-actor"] = actor;
  if (body !== undefined) h["content-type"] = "application/json";
  const res = await worker.fetch(new Request("http://test" + path, {
    method, headers: h,
    body: body === undefined ? undefined : JSON.stringify(body) }), env);
  const text = await res.text();
  let parsed = null; try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, body: parsed, text };
}
const buyer = { role: "buyer", actor: "buyer-1" };
const buyer2 = { role: "buyer", actor: "buyer-2" };
const dealerB = { role: "dealer", actor: "dealer-b" };
const dealerC = { role: "dealer", actor: "dealer-c" };
const market = { role: "market" };
const HASH = "a".repeat(64);

async function awardSample(env) {
  const r = await call(env, "POST", "/api/rfqs/rfq-sample-1/award",
    { ...buyer, body: { quote_id: "quote-sample-b", binding_ack: true } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.trade;
}
async function secondTrade(env) {
  const rfq = await call(env, "POST", "/api/rfqs", { ...buyer2, body: {
    gpu: "H200", quantity: 2, grade_minimum: "B", warranty_min_months: 12,
    max_lead_days: 30, delivery_city: "Dallas", delivery_state: "TX",
    delivery_street: "9 Private Rd" } });
  assert.equal(rfq.status, 201, JSON.stringify(rfq.body));
  const q = await call(env, "POST", `/api/rfqs/${rfq.body.rfq.id}/quotes`,
    { ...dealerC, body: { unit_cents: 30000000, shipping_cents: 0,
      grade: "B", lead_days: 20, warranty_months: 12 } });
  assert.equal(q.status, 201, JSON.stringify(q.body));
  const a = await call(env, "POST", `/api/rfqs/${rfq.body.rfq.id}/award`,
    { ...buyer2, body: { quote_id: q.body.quote.id, binding_ack: true } });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  return a.body.trade;
}
async function ownerHeaders(env) {
  const r = await call(env, "POST", "/api/auth/login", { body: {
    email: "owner@awarddesk.example", password: "Owner-Sample-2026!" } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { authorization: "Bearer " + r.body.session_token };
}
async function transition(env, who, tradeId, to, extra = {}) {
  return call(env, "POST", `/api/trades/${tradeId}/transition`,
    { ...who, body: { to, ...(to==="shipped"?{logistics:{carrier:"Test Carrier",tracking_number:"TRK-1"}}:{}), ...extra } });
}

test("documents: parties-only vault, hash, duplicate, e-sign stub", async () => {
  const env = makeEnv();
  const trade = await awardSample(env);
  const docs = `/api/trades/${trade.id}/documents`;

  const badHash = await call(env, "POST", docs, { ...buyer, body: {
    doc_type: "contract", title: "MSA", content_hash: "xyz" } });
  assert.equal(badHash.status, 422);
  assert.equal(badHash.body.code, "invalid_content_hash");
  const badType = await call(env, "POST", docs, { ...buyer, body: {
    doc_type: "passport", title: "X", content_hash: HASH } });
  assert.equal(badType.status, 422);

  const created = await call(env, "POST", docs, { ...buyer, body: {
    doc_type: "contract", title: "Master sale agreement",
    content_text: "contract body v1", storage_ref: "vault://ext/1" } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const doc = created.body.document;
  assert.equal(doc.content_hash,
    createHash("sha256").update("contract body v1").digest("hex"));
  assert.equal(doc.visibility, "parties_only");
  assert.equal(doc.esign_status, "unsigned");
  assert.match(doc.vault_notice, /no file bytes are stored/);
  assert.match(doc.esign_stub_notice, /not a legal/);
  // Content text itself is never stored.
  const row = env.DB._sqlite.prepare(
    "SELECT * FROM trade_documents WHERE id = ?").get(doc.id);
  assert.ok(!JSON.stringify(row).includes("contract body v1"));

  const dupe = await call(env, "POST", docs, { ...dealerB, body: {
    doc_type: "contract", title: "Copy", content_text: "contract body v1" } });
  assert.equal(dupe.status, 409);
  assert.equal(dupe.body.code, "duplicate_document");

  // Non-party + market cannot see the vault.
  assert.equal((await call(env, "GET", docs, dealerC)).status, 404); // non-party = not found
  assert.equal((await call(env, "GET", docs, market)).status, 403);
  assert.equal((await call(env, "POST", docs, { ...dealerC, body: {
    doc_type: "other", title: "X", content_hash: HASH } })).status, 404);
  const list = await call(env, "GET", docs, dealerB);
  assert.equal(list.status, 200);
  assert.equal(list.body.documents.length, 1);

  // E-sign stub: intent ack required, both parties, then fully stubbed.
  const sign = `${docs}/${doc.id}/sign`;
  assert.equal((await call(env, "POST", sign,
    { ...buyer, body: {} })).body.code, "intent_ack_required");
  const s1 = await call(env, "POST", sign,
    { ...buyer, body: { intent_ack: true } });
  assert.equal(s1.status, 201, JSON.stringify(s1.body));
  assert.equal(s1.body.document.esign_status, "partially_signed_stub");
  assert.equal(s1.body.document.signatures[0].signer_role, "payer");
  assert.match(s1.body.document.signatures[0].audit_hash, /^[a-f0-9]{64}$/);
  assert.equal((await call(env, "POST", sign,
    { ...buyer, body: { intent_ack: true } })).status, 409);
  assert.equal((await call(env, "POST", sign,
    { ...dealerC, body: { intent_ack: true } })).status, 404);
  const s2 = await call(env, "POST", sign,
    { ...dealerB, body: { intent_ack: true } });
  assert.equal(s2.body.document.esign_status, "fully_signed_stub");
  assert.equal(s2.body.document.signatures.length, 2);

  // Non-contract docs cannot be signed.
  const ins = await call(env, "POST", docs, { ...dealerB, body: {
    doc_type: "insurance", title: "Cargo policy", content_hash: HASH } });
  assert.equal(ins.status, 201);
  assert.equal((await call(env, "POST",
    `${docs}/${ins.body.document.id}/sign`,
    { ...buyer, body: { intent_ack: true } })).status, 422);

  // Losing dealer audit view must not leak vault/logistics/dispute data.
  await call(env, "POST", `/api/trades/${trade.id}/logistics`,
    { ...dealerB, body: { carrier: "Secret Carrier",
      tracking_number: "TRK-SECRET-1" } });
  const loserAudit = await call(env, "GET",
    "/api/audit?rfq_id=rfq-sample-1", dealerC);
  assert.ok(!JSON.stringify(loserAudit.body).includes("TRK-SECRET-1"));
  assert.ok(!JSON.stringify(loserAudit.body).includes(doc.content_hash));

  // Owner can view (ops), participant session cannot use owner route.
  const oh = await ownerHeaders(env);
  const ownerDocs = await call(env, "GET",
    `/api/owner/trades/${trade.id}/documents`, { headers: oh });
  assert.equal(ownerDocs.status, 200);
  assert.equal(ownerDocs.body.documents.length, 2);
  assert.equal(ownerDocs.body.documents[0].signatures.length, 2);
});

test("dispute freeze blocks settlement; only owner/ops resolve", async () => {
  const env = makeEnv();
  const trade = await awardSample(env);
  assert.equal(trade.dispute_frozen, false);
  assert.deepEqual(trade.legal_next, ["payment_secured", "cancelled"]);

  const frozen = await call(env, "POST",
    `/api/trades/${trade.id}/dispute/freeze`,
    { ...dealerB, body: { reason: "Serials do not match manifest" } });
  assert.equal(frozen.status, 200, JSON.stringify(frozen.body));
  assert.equal(frozen.body.trade.dispute_frozen, true);
  assert.deepEqual(frozen.body.trade.legal_next, []);

  for (const [who, to] of [[buyer, "payment_secured"],
      [buyer, "cancelled"], [dealerB, "cancelled"]]) {
    const r = await transition(env, who, trade.id, to);
    assert.equal(r.status, 409, to);
    assert.equal(r.body.code, "dispute_frozen");
  }
  // Parties cannot resolve; evidence can still be added while frozen.
  assert.equal((await call(env, "POST",
    `/api/trades/${trade.id}/dispute/resolve`,
    { ...buyer, body: { resolution_note: "ok" } })).status, 403);
  assert.equal((await call(env, "POST",
    `/api/trades/${trade.id}/documents`, { ...buyer, body: {
      doc_type: "other", title: "Evidence", content_hash: HASH } }))
    .status, 201);
  // Double freeze rejected.
  assert.equal((await call(env, "POST",
    `/api/trades/${trade.id}/dispute/freeze`,
    { ...buyer, body: { reason: "again please" } })).status, 409);

  // Owner trust view + resolve; settlement then resumes.
  const oh = await ownerHeaders(env);
  const trust = await call(env, "GET", "/api/owner/trust",
    { headers: oh });
  assert.equal(trust.body.counts.trades_dispute_frozen, 1);
  assert.equal(trust.body.frozen_trades[0].id, trade.id);
  assert.equal((await call(env, "GET", "/api/owner/trust",
    buyer)).status, 401); // header actors never qualify as owner
  const resolved = await call(env, "POST",
    `/api/owner/trades/${trade.id}/dispute/resolve`,
    { headers: oh, body: { resolution_note: "Manifest corrected" } });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  assert.equal(resolved.body.trade.dispute_frozen, false);
  assert.equal(resolved.body.trade.status, "confirmed"); // no money moved
  assert.equal((await transition(env, buyer, trade.id,
    "payment_secured")).status, 200);

  // Owner freeze + operator admin-token resolve.
  assert.equal((await call(env, "POST",
    `/api/owner/trades/${trade.id}/dispute/freeze`,
    { headers: oh, body: { reason: "Ops review" } })).status, 200);
  assert.equal((await transition(env, dealerB, trade.id, "shipped"))
    .body.code, "dispute_frozen");
  assert.equal((await call(env, "POST",
    `/api/trades/${trade.id}/dispute/resolve`,
    { headers: { "x-admin-token": "wrong" }, body: {} })).status, 403);
  assert.equal((await call(env, "POST",
    `/api/trades/${trade.id}/dispute/resolve`,
    { headers: { "x-admin-token": "test-admin-token" },
      body: { resolution_note: "Cleared by ops" } })).status, 200);
  assert.equal((await transition(env, dealerB, trade.id, "shipped"))
    .status, 200);
});

test("logistics + insurance evidence, inline with shipped", async () => {
  const env = makeEnv();
  const trade = await awardSample(env);
  const ins = await call(env, "POST", `/api/trades/${trade.id}/documents`,
    { ...dealerB, body: { doc_type: "insurance",
      title: "Cargo insurance certificate", content_hash: HASH } });
  const insId = ins.body.document.id;
  const contract = await call(env, "POST",
    `/api/trades/${trade.id}/documents`, { ...buyer, body: {
      doc_type: "contract", title: "MSA", content_hash: "b".repeat(64) } });

  const badEta = await call(env, "POST", `/api/trades/${trade.id}/logistics`,
    { ...dealerB, body: { eta_at: "next Tuesday-ish" } });
  assert.equal(badEta.status, 422);
  const badEvidence = await call(env, "POST",
    `/api/trades/${trade.id}/logistics`, { ...dealerB, body: {
      insurance_evidence_document_id: contract.body.document.id } });
  assert.equal(badEvidence.status, 422);
  assert.equal(badEvidence.body.code, "invalid_insurance_evidence");
  assert.equal((await call(env, "POST",
    `/api/trades/${trade.id}/logistics`,
    { ...dealerC, body: { carrier: "X" } })).status, 404);

  const upd = await call(env, "POST", `/api/trades/${trade.id}/logistics`,
    { ...dealerB, body: { carrier: "Example Freight",
      tracking_number: "TRK-12345", eta_at: "2027-01-10T12:00:00Z",
      insurance_provider: "Example Mutual",
      insurance_policy_ref: "POL-9", insurance_coverage_cents: 90000000,
      insurance_evidence_document_id: insId } });
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  assert.equal(upd.body.logistics.carrier, "Example Freight");
  assert.equal(upd.body.insurance.evidence_document_id, insId);
  assert.match(upd.body.insurance.note, /not verified/);

  // Partial update keeps other fields; GET is parties-only.
  const upd2 = await call(env, "POST", `/api/trades/${trade.id}/logistics`,
    { ...buyer, body: { eta_at: "2027-01-11" } });
  assert.equal(upd2.body.logistics.tracking_number, "TRK-12345");
  assert.equal((await call(env, "GET",
    `/api/trades/${trade.id}/logistics`, market)).status, 403);

  // Inline logistics on the shipped transition.
  assert.equal((await transition(env, buyer, trade.id,
    "payment_secured")).status, 200);
  const shipped = await transition(env, dealerB, trade.id, "shipped",
    { logistics: { carrier: "Other Carrier",
      tracking_number: "TRK-999" } });
  assert.equal(shipped.status, 200, JSON.stringify(shipped.body));
  assert.equal(shipped.body.trade.logistics.carrier, "Other Carrier");
  assert.equal(shipped.body.trade.insurance.policy_ref, "POL-9");
});

test("serial registry: global anti-duplicate, inspection, release", async () => {
  const env = makeEnv();
  const t1 = await awardSample(env);
  const t2 = await secondTrade(env);

  const reg = await call(env, "POST", `/api/trades/${t1.id}/serials`,
    { ...dealerB, body: { serials: ["SN-AAAA-1", "SN-AAAA-2"] } });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  // Idempotent on same trade, blocked (case-insensitive) on another,
  // and the error does not leak the other trade id.
  assert.equal((await call(env, "POST", `/api/trades/${t1.id}/serials`,
    { ...buyer, body: { serials: ["sn-aaaa-1"] } })).status, 201);
  const dupe = await call(env, "POST", `/api/trades/${t2.id}/serials`,
    { ...dealerC, body: { serials: ["sn-aaaa-1"] } });
  assert.equal(dupe.status, 409);
  assert.equal(dupe.body.code, "duplicate_serial_global");
  assert.ok(!JSON.stringify(dupe.body).includes(t1.id));
  assert.equal((await call(env, "GET", `/api/trades/${t1.id}/serials`,
    dealerC)).status, 404);

  // Inspection registers serials; same serial on trade 2 inspection
  // is blocked globally.
  for (const [who, to] of [[buyer, "payment_secured"],
      [dealerB, "shipped"], [buyer, "delivered"]])
    assert.equal((await transition(env, who, t1.id, to)).status, 200);
  const insp = await call(env, "POST", `/api/trades/${t1.id}/inspection`,
    { ...buyer, body: { serials: ["SN-AAAA-1", "SN-BBBB-1"],
      checklist: { power_on: true, burn_in: true, memory_test: true,
        network: true }, result: "pass", notes: "ok" } });
  assert.equal(insp.status, 201, JSON.stringify(insp.body));
  const serials1 = await call(env, "GET", `/api/trades/${t1.id}/serials`,
    buyer);
  assert.deepEqual(serials1.body.serials.map((s) => s.serial_normalized),
    ["SN-AAAA-1", "SN-AAAA-2", "SN-BBBB-1"]);

  for (const [who, to] of [[buyer2, "payment_secured"],
      [dealerC, "shipped"], [buyer2, "delivered"]])
    assert.equal((await transition(env, who, t2.id, to)).status, 200);
  const insp2 = await call(env, "POST", `/api/trades/${t2.id}/inspection`,
    { ...buyer2, body: { serials: ["SN-BBBB-1"],
      checklist: { power_on: true, burn_in: true, memory_test: true,
        network: true }, result: "pass", notes: "ok" } });
  assert.equal(insp2.status, 409);
  assert.equal(insp2.body.code, "duplicate_serial_global");

  // Owner release frees the serial for the other trade.
  const oh = await ownerHeaders(env);
  assert.equal((await call(env, "POST",
    "/api/owner/serials/SN-BBBB-1/release",
    { headers: oh, body: { reason: "Trade unwound, verified return" } }))
    .status, 200);
  assert.equal((await call(env, "POST", `/api/trades/${t2.id}/serials`,
    { ...dealerC, body: { serials: ["SN-BBBB-1"] } })).status, 201);
  const trust = await call(env, "GET", "/api/owner/trust",
    { headers: oh });
  assert.equal(trust.body.counts.serials_active, 3);
});

test("agents cannot freeze/sign; empty-DB bootstrap has trust tables",
  async () => {
    const env = makeEnv();
    const trade = await awardSample(env);
    const agent = await call(env, "POST", "/api/agents", { ...buyer, body: {
      name: "Helper", surface: "api", scopes: ["read", "rfq:create"] } });
    assert.equal(agent.status, 201, JSON.stringify(agent.body));
    const ah = { "x-agent-uid": agent.body.agent.agent_uid,
      "x-agent-token": agent.body.agent_token };
    const r = await call(env, "POST",
      `/api/trades/${trade.id}/dispute/freeze`,
      { headers: ah, body: { reason: "agent attempt" } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, "scope_denied");

    // Fresh empty database: Worker bootstraps from schema_sql.js.
    const empty = makeEnv(fakeD1(new DatabaseSync(":memory:"), false));
    assert.equal((await call(empty, "GET", "/api/health")).status, 200);
    const oh = await ownerHeaders(empty);
    const trust = await call(empty, "GET", "/api/owner/trust",
      { headers: oh });
    assert.equal(trust.status, 200, JSON.stringify(trust.body));
    assert.equal(trust.body.counts.trade_documents, 0);
    assert.equal(trust.body.counts.serials_active, 0);
  });

test("migration: pre-trust DB gains tables/columns + serial backfill",
  async () => {
    const env = makeEnv();
    const trade = await awardSample(env);
    for (const [who, to] of [[buyer, "payment_secured"],
        [dealerB, "shipped"], [buyer, "delivered"]])
      assert.equal((await transition(env, who, trade.id, to)).status, 200);
    assert.equal((await call(env, "POST",
      `/api/trades/${trade.id}/inspection`, { ...buyer, body: {
        serials: ["SN-LEGACY-1"],
        checklist: { power_on: true, burn_in: true, memory_test: true,
          network: true }, result: "pass", notes: "ok" } })).status, 201);
    // Simulate a database from before the trust layer.
    const sqlite = env.DB._sqlite;
    sqlite.exec("DROP TABLE trade_document_signatures;" +
      "DROP TABLE trade_documents; DROP TABLE serial_registry;");
    // A real pre-trust database also predates the migration marker.
    sqlite.exec("DELETE FROM system_secrets WHERE " +
      "key = 'core_schema_version'");
    for (const col of ["dispute_frozen", "dispute_reason", "carrier",
        "tracking_number", "eta_at", "insurance_provider"])
      sqlite.exec(`ALTER TABLE trades DROP COLUMN ${col}`);
    // New binding object = new isolate: migration runs again.
    const env2 = makeEnv(fakeD1(sqlite, false));
    const docs = await call(env2, "GET",
      `/api/trades/${trade.id}/documents`, buyer);
    assert.equal(docs.status, 200, JSON.stringify(docs.body));
    assert.deepEqual(docs.body.documents, []);
    const serials = await call(env2, "GET",
      `/api/trades/${trade.id}/serials`, buyer);
    assert.deepEqual(serials.body.serials.map((s) => s.serial),
      ["SN-LEGACY-1"]); // backfilled from inspection
    assert.equal((await call(env2, "POST",
      `/api/trades/${trade.id}/dispute/freeze`,
      { ...buyer, body: { reason: "post-migration freeze" } })).status, 200);
  });
