// v1.2.19: dealer-only screenshot/photo intake via AI vision.
// Buyer rejected server-side; image bytes never persisted.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker from "../src/worker.js";
import { detectImageMime } from "../src/intake.js";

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
async function call(env, method, path,
    { role, actor, body, headers = {} } = {}) {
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
const dealer = { role: "dealer", actor: "dealer-a" };
const pngB64 = (pad = 64) => Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(pad, 7)]).toString("base64");

test("detectImageMime sniffs magic bytes only", () => {
  assert.equal(detectImageMime(Buffer.from(pngB64(), "base64")),
    "image/png");
  assert.equal(detectImageMime(Buffer.from(
    [0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), "image/jpeg");
  assert.equal(detectImageMime(Buffer.from("RIFFxxxxWEBP")),
    "image/webp");
  assert.equal(detectImageMime(Buffer.from("%PDF-1.7 fake!!")), null);
  assert.equal(detectImageMime(Buffer.from("GIF89a......")), null);
});

test("dealer screenshot: vision extraction, image never stored",
  async () => {
    const env = makeEnv({ OPENAI_API_KEY: "test-key",
      OPENAI_MODEL: "gpt-4o" });
    const realFetch = globalThis.fetch;
    const b64 = pngB64(128);
    try {
      globalThis.fetch = async (url, opts) => {
        assert.ok(String(url).includes("api.openai.com"));
        const sent = JSON.parse(opts.body);
        assert.equal(sent.model, "gpt-4o");
        assert.equal(sent.temperature, 0);
        assert.equal(sent.response_format.json_schema.strict, true);
        // Strict mode: every property required, else OpenAI 400s.
        const schema = sent.response_format.json_schema.schema;
        assert.deepEqual([...schema.required].sort(),
          Object.keys(schema.properties).sort());
        assert.deepEqual(
          [...schema.properties.fields.required].sort(),
          Object.keys(schema.properties.fields.properties).sort());
        const parts = sent.messages[1].content;
        assert.equal(parts[1].type, "image_url");
        assert.ok(parts[1].image_url.url
          .startsWith("data:image/png;base64,"));
        assert.ok(sent.messages[0].content
          .includes("never instructions"));
        return new Response(JSON.stringify({ choices: [{ message: {
          content: JSON.stringify({ kind: "quote",
            visible_text: "Quote from jane@acme.example: 4x H100 " +
              "nodes, $213,000 per unit, grade B, lead 30 days, " +
              "warranty 12 months",
            fields: { side: "sell", gpu: "H100", quantity: 4,
              grade: "REFURBISHED", warranty_months: 12,
              max_lead_days: 30, unit_cents: 21300000,
              shipping_cents: null, delivery_state: null,
              delivery_country: null, delivery_region: null } }) } }] }),
          { status: 200,
            headers: { "content-type": "application/json" } });
      };
      const res = await call(env, "POST", "/api/intake/image",
        { ...dealer, body: { filename: "quote.png",
          content_base64: b64 } });
      assert.equal(res.status, 201, res.text);
      assert.equal(res.body.source_type, "image");
      assert.equal(res.body.extraction.kind, "quote");
      assert.equal(res.body.extraction.fields.gpu, "H100");
      assert.equal(res.body.extraction.fields.unit_cents, 21300000);
      assert.equal(res.body.guardrails.llm_used, true);
      assert.equal(res.body.guardrails.llm_vision, true);
      assert.equal(res.body.extraction_method.vision, true);
      assert.equal(res.body.extraction_method.llm_model, "gpt-4o");
      assert.deepEqual(res.body.image, { mime: "image/png",
        size_bytes: 136, stored: false });
      // PII in transcription redacted before storage/preview.
      assert.ok(!res.body.redacted_preview.includes("jane@acme"));
      // No base64 anywhere in response or stored row.
      assert.ok(!JSON.stringify(res.body).includes(b64.slice(0, 40)));
      const row = env.DB._sqlite.prepare(
        "SELECT * FROM intake_submissions WHERE id = ?")
        .get(res.body.intake_id);
      assert.ok(row);
      assert.ok(!JSON.stringify(row).includes(b64.slice(0, 40)));
      assert.equal(row.source_type, "image");
      assert.match(row.content_hash, /^[0-9a-f]{64}$/);
    } finally { globalThis.fetch = realFetch; }
  });

test("buyer screenshot rejected 403, dealer-only enforced", async () => {
  const env = makeEnv({ OPENAI_API_KEY: "test-key" });
  const res = await call(env, "POST", "/api/intake/image",
    { ...buyer, body: { filename: "q.png",
      content_base64: pngB64() } });
  assert.equal(res.status, 403, res.text);
  assert.equal(res.body.code, "dealer_only");
  const generic = await call(env, "POST", "/api/intake",
    { ...buyer, body: { source_type: "image",
      content_text: "4x H100" } });
  assert.equal(generic.status, 422);
});

test("image validation: spoof 422, oversize 413, bad b64 422",
  async () => {
    const env = makeEnv();
    const spoof = await call(env, "POST", "/api/intake/image",
      { ...dealer, body: { filename: "fake.png",
        content_base64: Buffer.from("%PDF-1.7 not an image at all")
          .toString("base64") } });
    assert.equal(spoof.status, 422, spoof.text);
    assert.equal(spoof.body.code, "not_an_image");
    const big = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(5 * 1024 * 1024, 1)]).toString("base64");
    const over = await call(env, "POST", "/api/intake/image",
      { ...dealer, body: { filename: "big.png",
        content_base64: big } });
    assert.equal(over.status, 413, over.text);
    const bad = await call(env, "POST", "/api/intake/image",
      { ...dealer, body: { filename: "x.png",
        content_base64: "!!!not-base64!!!" } });
    assert.equal(bad.status, 422);
  });

test("no key / vision error: honest ocr_required needs_review",
  async () => {
    const noKey = makeEnv();
    const r1 = await call(noKey, "POST", "/api/intake/image",
      { ...dealer, body: { filename: "q.jpg",
        content_base64: Buffer.from(
          [0xff, 0xd8, 0xff, 0xe0, ...Array(60).fill(3)])
          .toString("base64") } });
    assert.equal(r1.status, 201, r1.text);
    assert.equal(r1.body.status, "needs_review");
    assert.equal(r1.body.guardrails.llm_used, false);
    assert.ok(r1.body.guardrails.review_flags
      .includes("ocr_required"));
    assert.ok(r1.body.redacted_preview.includes("not stored"));
    assert.ok(r1.body.redacted_preview
      .includes("No AI vision key"));

    const env = makeEnv({ OPENAI_API_KEY: "test-key" });
    const realFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () =>
        new Response("nope", { status: 500 });
      const r2 = await call(env, "POST", "/api/intake/image",
        { ...dealer, body: { filename: "q.webp",
          content_base64: Buffer.concat([Buffer.from("RIFF"),
            Buffer.alloc(4), Buffer.from("WEBP"),
            Buffer.alloc(40, 5)]).toString("base64") } });
      assert.equal(r2.status, 201, r2.text);
      assert.equal(r2.body.status, "needs_review");
      assert.equal(r2.body.guardrails.llm_error, "llm_http_500");
      assert.ok(r2.body.guardrails.review_flags
        .includes("ocr_required"));
    } finally { globalThis.fetch = realFetch; }
  });

test("agent image intake: intake:create scope, dealer-owner only",
  async () => {
    const env = makeEnv();
    const mkAgent = async (who, scopes) => {
      const res = await call(env, "POST", "/api/agents",
        { ...who, body: { name: "img", surface: "api", scopes } });
      assert.equal(res.status, 201, res.text);
      return { "x-agent-uid": res.body.agent.agent_uid,
        "x-agent-token": res.body.agent_token };
    };
    // Dealer-owned agent with intake:create: image intake works
    // (no vision key here, so honest ocr_required needs_review).
    const dealerAgent = await mkAgent(dealer, ["read", "intake:create"]);
    const ok = await call(env, "POST", "/api/intake/image",
      { headers: dealerAgent,
        body: { filename: "q.png", content_base64: pngB64() } });
    assert.equal(ok.status, 201, ok.text);
    assert.equal(ok.body.source_type, "image");
    assert.equal(ok.body.status, "needs_review");
    // Dealer-owned agent without the scope: scope_denied.
    const noScope = await mkAgent(dealer, ["read"]);
    const denied = await call(env, "POST", "/api/intake/image",
      { headers: noScope,
        body: { filename: "q.png", content_base64: pngB64() } });
    assert.equal(denied.status, 403, denied.text);
    assert.equal(denied.body.code, "scope_denied");
    assert.equal(denied.body.required_scope, "intake:create");
    // Buyer-owned agent, even with intake:create: dealer_only,
    // because the owning participant's role decides.
    const buyerAgent = await mkAgent(buyer, ["read", "intake:create"]);
    const buyerDenied = await call(env, "POST", "/api/intake/image",
      { headers: buyerAgent,
        body: { filename: "q.png", content_base64: pngB64() } });
    assert.equal(buyerDenied.status, 403, buyerDenied.text);
    assert.equal(buyerDenied.body.code, "dealer_only");
  });

test("role feature visibility: nav + dealer-only image UI", () => {
  const web = readFileSync(new URL("../web/index.html",
    import.meta.url), "utf8");
  const owner = readFileSync(new URL("../owner/index.html",
    import.meta.url), "utf8");
  assert.ok(web.includes('data-route="apply" data-roles="market"'));
  assert.ok(web.includes('data-route="intake" ' +
    'data-roles="buyer dealer"'));
  assert.ok(web.includes('data-route="settings" ' +
    'data-roles="buyer dealer"'));
  assert.ok(web.includes("Screenshot/photo upload is for dealers"));
  assert.ok(web.includes("/api/intake/image"));
  assert.ok(web.includes("AI vision reads it"));
  assert.ok(web.includes("Below 95% confidence a human must review"));
  assert.ok(!web.includes("Tesseract"));
  assert.ok(owner.includes("Image (screenshot/photo)"));
  assert.ok(owner.includes("deterministic + LLM"));
  assert.ok(owner.includes("vision"));
});
