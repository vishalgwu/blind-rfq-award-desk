// Owner intake edit full form (v1.2.12): replaces the prompt()-
// based Edit-before-approve with an inline form. Extracts the
// owner SPA script and exercises the pure form helpers, plus
// static assertions that the intake flow has no prompt/alert.
// Server-side edit protections stay covered by
// tests/test_p1_audit_fixes.mjs (owner intake edit test).
// Run: node --test tests/test_intake_edit_form.mjs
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
    "exports", "alert", "prompt", "confirm",
    script + "\nmodule.exports = { VIEWS, state," +
    " intakeEditFieldsFor, intakeEditFormHtml," +
    " collectIntakeEdits };");
  fn(document, { addEventListener() {} },
    { hash: "#/intake", pathname: "/" },
    { replaceState() {} },
    { clipboard: { writeText: async () => {} } },
    { setItem() {}, getItem: () => null },
    async () => { throw new Error("offline in test"); },
    module, module.exports, () => {}, () => null, () => true);
  return module.exports;
}
const O = loadOwner();

const row = {
  intake_id: "intake-test-1", status: "needs_review",
  extraction: {
    kind: "rfq",
    fields: { side: "buy", gpu: "H100", quantity: 4,
      grade: "USED", unit_cents: 21300000, shipping_cents: 250000,
      delivery_city: "Austin", delivery_state: "TX",
      delivery_country: "US",
      unknown_fields: { dock_code: "DOCK-77",
        api_secret: "should-never-render" },
      nested: { a: 1 } },
    missing_fields: ["warranty_months"],
  },
};

test("form renders prefilled known fields with plain labels", () => {
  const form = O.intakeEditFormHtml(row);
  assert.match(form, /id="intakeEditForm"/);
  assert.match(form, /Edit extracted fields/);
  // Prefilled values: number, money as dollars, text.
  assert.match(form, /name="quantity"[^>]*value="4"/);
  assert.match(form, /name="unit_cents"[^>]*value="213000\.00"/);
  assert.match(form, /name="shipping_cents"[^>]*value="2500\.00"/);
  assert.match(form, /name="delivery_city"[^>]*value="Austin"/);
  // Selects with the extracted value selected.
  assert.match(form, /<select[^>]*name="gpu"/);
  assert.match(form, /<option value="H100" selected>H100<\/option>/);
  assert.match(form, /<option value="buy" selected>Buy<\/option>/);
  assert.match(form, /<option value="USED" selected>Used<\/option>/);
  // Plain-English labels, missing field offered blank.
  assert.match(form, /Unit price \(USD\)/);
  assert.match(form, /Warranty \(months\) \(missing\)/);
  assert.match(form, /name="warranty_months"[^>]*value=""/);
  // Unknown/secret/nested fields are never offered.
  assert.ok(!form.includes("dock_code"));
  assert.ok(!form.includes("api_secret"));
  assert.ok(!form.includes("should-never-render"));
  assert.ok(!form.includes('name="nested"'));
  // Save + Cancel controls and an inline error slot.
  assert.match(form, /data-intake-edit-save/);
  assert.match(form, /data-intake-edit-cancel/);
  assert.match(form, /data-intake-edit-error[^>]*hidden/);
});

test("collect sends changed fields only, money as cents", () => {
  const values = { side: "buy", gpu: "H100", quantity: "6",
    grade: "USED", unit_cents: "205000.50",
    shipping_cents: "2500.00", delivery_city: "Austin",
    delivery_state: "tx", delivery_country: "US",
    warranty_months: "12" };
  const { edits, error } = O.collectIntakeEdits(row, values);
  assert.equal(error, undefined);
  assert.deepEqual(edits, { quantity: 6, unit_cents: 20500050,
    warranty_months: 12 });
});

test("unchanged form collects no edits; clearing sends blank", () => {
  const same = { side: "buy", gpu: "H100", quantity: "4",
    grade: "USED", unit_cents: "213000.00",
    shipping_cents: "2500", delivery_city: "Austin",
    delivery_state: "TX", delivery_country: "US",
    warranty_months: "" };
  assert.deepEqual(O.collectIntakeEdits(row, same).edits, {});
  const cleared = { ...same, delivery_city: "" };
  assert.deepEqual(O.collectIntakeEdits(row, cleared).edits,
    { delivery_city: "" });
});

test("invalid number/money is an inline validation error", () => {
  const badQty = O.collectIntakeEdits(row, { quantity: "0" });
  assert.match(badQty.error, /Quantity must be a whole number/);
  assert.equal(badQty.edits, undefined);
  const badMoney = O.collectIntakeEdits(row,
    { unit_cents: "-5" });
  assert.match(badMoney.error, /Unit price \(USD\)/);
  const frac = O.collectIntakeEdits(row, { quantity: "2.5" });
  assert.match(frac.error, /Quantity/);
});

test("intake view hosts the form and rows for wiring", () => {
  const view = O.VIEWS.intake({ intake: [row] });
  assert.match(view, /id="intakeEditHost"/);
  assert.match(view, /data-intake-edit="intake-test-1"/);
  assert.equal(O.state.intakeRows["intake-test-1"], row);
});

test("no prompt/alert anywhere in the intake edit flow", () => {
  const start = html.indexOf('querySelectorAll("[data-intake-edit]")');
  const end = html.indexOf("const auditOlder");
  assert.ok(start > 0 && end > start);
  const flow = html.slice(start, end);
  assert.ok(!flow.includes("prompt("), flow);
  assert.ok(!flow.includes("alert("), flow);
  // Cancel discards locally: clears the host, sends nothing.
  assert.match(flow, /cancel\.onclick = \(\) => \{ host\.innerHTML = ""/);
  // Save posts changed fields to the existing owner endpoint and
  // API errors land in the inline error element, values kept.
  assert.match(flow, /\/api\/owner\/intake\/\$\{/);
  assert.match(flow, /body: \{ fields: edits \}/);
  assert.match(flow, /showError\(e\.message\)/);
  assert.match(flow, /state\.intakeNotice = "Intake fields saved: "/);
});
