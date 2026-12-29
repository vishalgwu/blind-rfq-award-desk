// v1.2.21: buy-side intake classification, budget/date extraction,
// and honest extraction-method surfacing (buyer + owner UI).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { extractDeterministic, intakeView } from "../src/intake.js";

const LIVE = "Hi team, we need 8x NVIDIA H100 SXM 80GB, deliver to " +
  "Virginia by 2027-02-15, budget up to 32000 USD per unit, " +
  "firm quote please. - procurement";

test("live buyer text: rfq not quote, budget ceiling + lead days", () => {
  const ex = extractDeterministic(LIVE, "text", "auto");
  assert.equal(ex.kind, "rfq");
  assert.equal(ex.fields.side, "buy");
  assert.equal(ex.fields.gpu, "H100");
  assert.equal(ex.fields.quantity, 8);
  assert.equal(ex.fields.price_range_high_cents, 3200000);
  assert.equal(ex.fields.unit_cents, undefined);
  const expected = Math.ceil(
    (Date.UTC(2027, 1, 15) - Date.now()) / 86400000);
  if (expected >= 0 && expected <= 730)
    assert.ok(Math.abs(ex.fields.max_lead_days - expected) <= 1);
});

test("sell-side quote wording still classifies as quote", () => {
  const ex = extractDeterministic(
    "Quote: 4x H100 nodes, asking price $213,000 per unit, " +
    "grade B, lead 30 days", "text", "auto");
  assert.equal(ex.kind, "quote");
});

test("intakeView exposes extraction_method without secrets", () => {
  const row = { id: "intake-x", status: "needs_review",
    source_type: "text", filename: null, redacted_content: "hi",
    extraction_json: JSON.stringify({ kind: "rfq", fields: {},
      source: "merged" }),
    guardrails_json: JSON.stringify({ llm_used: true,
      llm_error: null, llm_model: "gpt-4o" }),
    confirmed_entity_type: null, confirmed_entity_id: null,
    created_at: "2026-12-29T00:00:00Z" };
  const v = intakeView(row, { full: true });
  assert.deepEqual(v.extraction_method, { source: "merged",
    llm_used: true, llm_error: null, llm_model: "gpt-4o",
    vision: false });
  const v2 = intakeView({ ...row,
    guardrails_json: JSON.stringify({ llm_used: false,
      llm_error: "llm_http_500", llm_model: "gpt-4o" }) });
  assert.equal(v2.extraction_method.llm_error, "llm_http_500");
  const v3 = intakeView({ ...row, guardrails_json: "{}" });
  assert.equal(v3.extraction_method.llm_used, false);
  assert.equal(v3.extraction_method.llm_model, null);
});

test("buyer and owner UI render extraction method copy", () => {
  const web = readFileSync(new URL("../web/index.html",
    import.meta.url), "utf8");
  const owner = readFileSync(new URL("../owner/index.html",
    import.meta.url), "utf8");
  for (const html of [web, owner]) {
    assert.ok(html.includes("Extraction: deterministic + LLM"));
    assert.ok(html.includes("failed ("));
    assert.ok(html.includes("deterministic fallback"));
    assert.ok(html.includes("deterministic only"));
  }
  assert.ok(web.includes("Max unit budget (USD, review only)"));
});
