// Owner action forms (v1.2.13): dispute resolve, serial release,
// halt/resume trading and exposure limit converted from browser
// dialogs to inline forms in the intake-edit style. Exercises the
// pure builders/collectors, view hosts/buttons, and static wiring;
// server protections stay covered by trust/risk/owner suites.
// Run: node --test tests/test_owner_action_forms.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(
  new URL("../owner/index.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];

function loadOwner() {
  const el = { innerHTML: "", textContent: "", hidden: false,
    dataset: {}, style: {}, classList: { toggle() {} },
    querySelector: () => el, querySelectorAll: () => [],
    prepend() {}, remove() {} };
  const document = { querySelector: () => el,
    querySelectorAll: () => [], addEventListener() {},
    createElement: () => ({ ...el, setAttribute() {} }),
    visibilityState: "visible" };
  const module = { exports: {} };
  const fn = new Function("document", "window", "location",
    "history", "navigator", "localStorage", "fetch", "module",
    "exports",
    script + "\nmodule.exports = { VIEWS, state," +
    " disputeResolveFormHtml, collectDisputeResolve," +
    " serialReleaseFormHtml, collectSerialRelease," +
    " haltTradingFormHtml, collectHaltTrading," +
    " exposureLimitFormHtml, collectExposureLimit };");
  fn(document, { addEventListener() {} },
    { hash: "#/trust", pathname: "/" },
    { replaceState() {} },
    { clipboard: { writeText: async () => {} } },
    { setItem() {}, getItem: () => null },
    async () => { throw new Error("offline in test"); },
    module, module.exports);
  return module.exports;
}
const O = loadOwner();

test("dispute form: context, optional note, confirm checkbox", () => {
  const form = O.disputeResolveFormHtml(
    { id: "trade-1", label: "H100 × 4" });
  assert.match(form, /Resolve dispute freeze/);
  assert.match(form, /moves no money/);
  assert.match(form, /H100 × 4/);
  assert.match(form, /Resolution note \(optional/);
  assert.match(form, /data-action-field="note"/);
  assert.match(form, /data-action-field="confirmed"/);
  assert.match(form, />Clear dispute freeze</);
  assert.match(form, /data-action-cancel/);
  assert.match(form, /data-action-error[^>]*hidden/);
  assert.deepEqual(
    O.collectDisputeResolve({ note: "  settled offline ",
      confirmed: true }),
    { body: { resolution_note: "settled offline" } });
  assert.deepEqual(
    O.collectDisputeResolve({ note: "", confirmed: true }),
    { body: { resolution_note: "" } });
  assert.match(O.collectDisputeResolve(
    { note: "x", confirmed: false }).error, /confirmation box/);
  assert.match(O.collectDisputeResolve(
    { note: "x".repeat(501), confirmed: true }).error, /500/);
});

test("serial form: reason required 3-500, confirm checkbox", () => {
  const form = O.serialReleaseFormHtml("SN-123");
  assert.match(form, /Release serial/);
  assert.match(form, /SN-123/);
  assert.match(form, /audit log/);
  assert.match(form, />Release serial</);
  assert.deepEqual(O.collectSerialRelease(
    { reason: " returned to vendor ", confirmed: true }),
    { body: { reason: "returned to vendor" } });
  assert.match(O.collectSerialRelease(
    { reason: "ab", confirmed: true }).error, /3–500/);
  assert.match(O.collectSerialRelease(
    { reason: "", confirmed: true }).error, /required/);
  assert.match(O.collectSerialRelease(
    { reason: "valid reason", confirmed: false }).error,
    /confirmation box/);
});

test("halt form: reason shown to participants; resume shows it", () => {
  const halt = O.haltTradingFormHtml({ halted: false, reason: "" });
  assert.match(halt, /Halt trading \(kill switch\)/);
  assert.match(halt, /shown to participants/);
  assert.match(halt, /Existing trades can still settle/);
  assert.match(halt, /data-action-field="reason"/);
  assert.match(halt, />Halt trading</);
  assert.deepEqual(O.collectHaltTrading(
    { reason: " maintenance ", confirmed: true }, true),
    { body: { halted: true, reason: "maintenance" } });
  assert.match(O.collectHaltTrading(
    { reason: "x".repeat(201), confirmed: true }, true).error,
    /200/);
  assert.match(O.collectHaltTrading(
    { reason: "", confirmed: false }, true).error,
    /confirmation box/);
  const resume = O.haltTradingFormHtml(
    { halted: true, reason: "maintenance" });
  assert.match(resume, /Resume trading/);
  assert.match(resume, /currently halted: “maintenance”/);
  assert.ok(!resume.includes('data-action-field="reason"'));
  assert.deepEqual(O.collectHaltTrading(
    { confirmed: true }, false),
    { body: { halted: false, reason: "" } });
});

test("exposure form: prefill dollars, blank=default, cents out", () => {
  const form = O.exposureLimitFormHtml({ id: "buyer-1",
    name: "Northwind AI", exposure_limit_cents: 250000000,
    default_limit_cents: 500000000 });
  assert.match(form, /Set exposure limit/);
  assert.match(form, /Northwind AI/);
  assert.match(form, /Current override: \$2,500,000/);
  assert.match(form, /value="2500000\.00"/);
  assert.match(form, /default limit \(\$5,000,000\)/);
  assert.match(form, />Save exposure limit</);
  const noOverride = O.exposureLimitFormHtml({ id: "dealer-a",
    name: "Apex Silicon", exposure_limit_cents: null,
    default_limit_cents: 500000000 });
  assert.match(noOverride, /No override set/);
  assert.match(noOverride, /value=""/);
  assert.deepEqual(O.collectExposureLimit({ limit: "1250000.50" }),
    { body: { exposure_limit_cents: 125000050 } });
  assert.deepEqual(O.collectExposureLimit({ limit: "  " }),
    { body: { exposure_limit_cents: null } });
  assert.match(O.collectExposureLimit({ limit: "0" }).error,
    /positive dollar amount/);
  assert.match(O.collectExposureLimit({ limit: "-5" }).error,
    /positive dollar amount/);
  assert.match(O.collectExposureLimit({ limit: "abc" }).error,
    /positive dollar amount/);
});

test("trust/risk views host forms and carry button context", () => {
  const trust = O.VIEWS.trust({
    counts: { trades_dispute_frozen: 1, trade_documents: 0,
      esign_stub_signatures: 0, serials_active: 1,
      serials_released: 0 },
    frozen_trades: [{ id: "trade-1", gpu: "H100", quantity: 4,
      status: "awarded", dispute_reason: "late",
      dispute_frozen_by: "buyer-1",
      dispute_frozen_at: "2026-12-28T00:00:00Z" }],
    documents: [],
    serials: [{ serial: "SN-123", status: "active",
      trade_id: "trade-1", registered_by: "dealer-a" }],
  });
  assert.match(trust, /id="trustActionHost"/);
  assert.match(trust, /data-resolve="trade-1"/);
  assert.match(trust, /data-resolve-label="H100 × 4"/);
  assert.match(trust, /data-release="SN-123"/);
  const risk = O.VIEWS.risk({
    trading_halted: true, halt_reason: "maintenance",
    config: { collar_low_multiplier: 0.5,
      collar_high_multiplier: 2, exposure_limit_cents: 500000000,
      four_eyes_threshold_cents: 100000000 },
    pending_approvals: [],
    participants: [{ id: "buyer-1", name: "Northwind AI",
      role: "buyer", open_exposure_cents: 100,
      exposure_limit_cents: 250000000,
      effective_limit_cents: 250000000, headroom_cents: 99 }],
  });
  assert.match(risk, /id="riskActionHost"/);
  assert.match(risk, /data-halt="0"/);
  assert.match(risk, /data-halt-reason="maintenance"/);
  assert.match(risk, /data-exposure="buyer-1"/);
  assert.match(risk, /data-exposure-name="Northwind AI"/);
  assert.match(risk, /data-exposure-current="250000000"/);
  assert.match(risk, /data-exposure-default="500000000"/);
});

test("action notice renders once in its section", () => {
  O.state.actionNotice = { section: "risk", text: "Trading resumed." };
  const risk = O.VIEWS.risk({
    trading_halted: false, halt_reason: "",
    config: { collar_low_multiplier: 0.5,
      collar_high_multiplier: 2, exposure_limit_cents: 1,
      four_eyes_threshold_cents: 1 },
    pending_approvals: [], participants: [] });
  assert.match(risk, /Trading resumed\./);
  assert.equal(O.state.actionNotice, null);
});

test("no browser dialogs anywhere in owner dashboard", () => {
  assert.ok(!html.includes("prompt("), "prompt remains");
  assert.ok(!html.includes("alert("), "alert remains");
  assert.ok(!html.includes("confirm("), "confirm remains");
});

test("wiring: cancel discards, errors inline, endpoints unchanged", () => {
  const start = html.indexOf("const openActionForm");
  const end = html.indexOf('querySelectorAll("[data-intake-edit]")');
  assert.ok(start > 0 && end > start);
  const flow = html.slice(start, end);
  // Cancel clears the host and refocuses; it never calls the API.
  assert.match(flow,
    /cancel\.onclick = \(\) => \{ host\.innerHTML = ""; trigger\.focus\(\); \}/);
  // Validation + API errors land inline, buttons re-enabled.
  assert.match(flow, /if \(error\) \{ showError\(error\); return; \}/);
  assert.match(flow, /showError\(e\.message\)/);
  assert.match(flow,
    /confirm\.disabled = false; cancel\.disabled = false;/);
  // Existing endpoints and payloads, nothing new invented.
  assert.match(flow, /\/dispute\/resolve/);
  assert.match(flow, /\/release", \{ method: "POST", body \}/);
  assert.match(flow, /"\/api\/owner\/risk\/halt"/);
  assert.match(flow, /\/exposure-limit`/);
  // Success sets a confirmation notice and refreshes the section.
  assert.match(flow, /state\.actionNotice = \{ section: "trust"/);
  assert.match(flow, /state\.actionNotice = \{ section: "risk"/);
  assert.match(flow, /loadSection\("trust", true\)/);
  assert.match(flow, /loadSection\("risk", true\)/);
});
