// P2 owner-polish regressions (live audit 2026-12-28, owner site):
// humanised labels/ids/cents, "Not provided" blanks, workspace
// counts/templates/alerts, notification delivery honesty, exposure
// labelling, Bidder (role), branded hash-route 404.
// Extracts the single-file SPA script and renders VIEWS with a
// stubbed DOM, plus static assertions in the existing style.
// Run: node --test tests/test_p2_owner.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(
  new URL("../owner/index.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];

function loadOwner(hash = "#/overview", pathname = "/") {
  const el = { innerHTML: "", textContent: "", hidden: false,
    dataset: {}, style: {}, classList: { toggle() {} },
    querySelector: () => el, querySelectorAll: () => [],
    prepend() {}, remove() {} };
  const document = { querySelector: () => el,
    querySelectorAll: () => [], addEventListener() {},
    createElement: () => ({ ...el, setAttribute() {} }),
    visibilityState: "visible" };
  const window = { addEventListener() {} };
  const location = { hash, pathname };
  const module = { exports: {} };
  const fn = new Function("document", "window", "location",
    "history", "navigator", "localStorage", "fetch", "module",
    "exports", "alert", "prompt", "confirm",
    script + "\nmodule.exports = { VIEWS, humanise, statusLabel," +
    " statusPill, fieldsHtml, detailText, idHtml, notProvided," +
    " notifStatusHtml, groupNotifications, routeFromHash," +
    " auditRowHtml, logisticsHtml, insuranceHtml, state };");
  fn(document, window, location, { replaceState() {} },
    { clipboard: { writeText: async () => {} } },
    { setItem() {}, getItem: () => null },
    async () => { throw new Error("offline in test"); },
    module, module.exports, () => {}, () => null, () => true);
  return { ...module.exports, el };
}
const O = loadOwner();

test("7: statuses/events humanised, ids muted copyable, cents dollars",
  () => {
    assert.equal(O.humanise("payment_secured"), "Payment secured");
    assert.equal(O.humanise("needs_review"), "Needs review");
    assert.equal(O.humanise("no_reference"), "No cited reference");
    assert.equal(O.humanise("rfq_published"), "Request published");
    assert.match(O.statusPill("payment_secured"), /Payment secured/);
    assert.ok(!O.statusPill("needs_review").includes("needs_review"));
    const id = O.idHtml("rfq-sample-1", "request ID");
    assert.match(id, /class="id" data-copy="rfq-sample-1"/);
    assert.match(id, /Click to copy request ID/);
    // Intake extracted + unknown_fields: *_cents render as dollars,
    // nested objects recurse, snake keys/values humanise.
    const fields = O.fieldsHtml({ unit_cents: 123456,
      shipping_cents: "5000", status: "needs_review",
      unknown_fields: { total_cents: 99900, note_text: "x" },
      delivery_city: "" });
    assert.match(fields, /Unit:.*\$1,234\.56/);
    assert.match(fields, /Shipping:.*\$50/);
    assert.match(fields, /Total:.*\$999/);
    assert.match(fields, /Needs review/);
    assert.match(fields, /Not provided/);
    assert.ok(!fields.includes("123456"));
    assert.ok(!fields.includes("_cents"));
    // Audit detail: dollars + humanised keys, never raw cents.
    const detail = O.detailText({ total_cents: 250000,
      collar_status: "no_reference" });
    assert.match(detail, /Total: \$2,500/);
    assert.match(detail, /Collar status: No cited reference/);
    // No raw-JSON rendering of intake/policy payloads remains.
    assert.ok(!html.includes("JSON.stringify((r.extraction"));
    assert.ok(!html.includes("JSON.stringify(r.rule)"));
  });

test("8: blank region/logistics/insurance say Not provided", () => {
  assert.match(O.notProvided(""), /Not provided/);
  assert.match(O.notProvided(null), /Not provided/);
  const people = O.VIEWS.people({ participants: [{
    id: "buyer-1", name: "Northwind AI", role: "buyer",
    kyb_status: "verified", contact_email: null, region: "",
    rfq_count: 1, quote_count: 0, trade_count: 0,
    open_exposure_cents: 0, exposure_limit_cents: null,
    last_login_at: null }] });
  assert.match(people, /Not provided/);
  assert.match(people, /Buyer/);
  assert.ok(!people.includes("<td></td>"));
  assert.match(O.logisticsHtml({ logistics: {} }), /Not provided/);
  assert.match(O.insuranceHtml({ insurance: {} }), /Not provided/);
  assert.match(O.insuranceHtml({ insurance: { provider: "Acme",
    policy_ref: "", coverage_cents: 100000 } }),
    /Acme[\s\S]*Policy: Not provided[\s\S]*\$1,000/);
  const trades = O.VIEWS.trades({ total_count: 1, trades: [{
    id: "trade-1", gpu: "H100", quantity: 2, side: "sell",
    buyer_name: "Northwind AI", buyer_id: "buyer-1",
    dealer_name: "", dealer_id: "dealer-a", total_cents: 1000,
    unit_cents: 500, platform_fee_cents: 10,
    status: "payment_secured", sample: true,
    payment_evidence: {}, winner_name: null, winner_id: null,
    logistics: {}, insurance: {}, created_at: null,
    settled_at: null }] });
  assert.match(trades, /Payment secured/);
  assert.match(trades, /Not provided — no carrier/);
  assert.match(trades, /Not provided — no insurer/);
  assert.match(trades, /data-copy="trade-1"/);
});

const workspaceData = (over = {}) => ({
  counts: { watchlists: 2, watchlists_active: 1, alerts: 2,
    fleet_assets: 0, api_keys_active: 0, api_keys_revoked: 0,
    rfq_templates: 1, webhooks_active: 0,
    webhook_deliveries_pending: 0 },
  fleet_label: "Valuation is the cited median",
  webhook_note: "Signed deliveries are queued in the outbox",
  fleet: [], api_keys: [], webhook_deliveries: [], webhooks: [],
  watchlists: [
    { id: "watch-1", participant_name: "Northwind AI",
      participant_id: "buyer-1", name: "H100 watch", gpu: "H100",
      condition: "used", side: "buy", max_price_cents: 100000,
      status: "active" },
    { id: "watch-2", participant_name: "Northwind AI",
      participant_id: "buyer-1", name: "B200 watch", gpu: "B200",
      condition: "new", side: "buy", max_price_cents: null,
      status: "paused" }],
  templates: [{ id: "tpl-1", participant_name: "Northwind AI",
    participant_id: "buyer-1", name: "Standard H100 buy",
    created_at: "2026-12-28T00:00:00.000Z",
    updated_at: "2026-12-28T00:00:00.000Z" }],
  ...over });

test("9: workspace counts from rows, alerts explained, templates listed",
  () => {
    const view = O.VIEWS.workspace(workspaceData());
    // 2 rows = 1 active + 1 paused, stated everywhere, not "Active 1".
    assert.match(view, />2<\/div>[\s\S]*Watchlists[\s\S]*1 active · 1 paused/);
    assert.match(view, /Watchlists \(1 active · 1 paused\)/);
    assert.match(view, /Paused/);
    // Alerts explained in plain words.
    assert.match(view, /Alerts created/);
    assert.match(view, /in-app messages to participants/);
    assert.match(view, /not watchlists themselves/);
    // Templates section actually rendered.
    assert.match(view, /Request templates \(1\)/);
    assert.match(view, /Standard H100 buy/);
    // No webhook rows: no webhook claim/section.
    assert.match(view, /No webhooks are configured/);
    assert.ok(!view.includes("Webhook deliveries (queued outbox)"));
    // Backend alert rows render with recipient + inbox state.
    const withAlerts = O.VIEWS.workspace(workspaceData({
      alerts: [{ id: 1, recipient_id: "buyer-1",
        recipient_name: "Northwind AI", recipient_role: "buyer",
        event_type: "watchlist_alert", label: "Watchlist alert",
        explanation: "A request matches your watchlist (H100).",
        rfq_id: "rfq-1", channel: "in_app", status: "sent",
        read_at: null, created_at: "2026-12-28T00:00:00.000Z" }] }));
    assert.match(withAlerts, /Watchlist \/ price alerts/);
    assert.match(withAlerts, /In-app · unread/);
    // Templates absent from API: mention removed entirely.
    const noTpl = O.VIEWS.workspace(workspaceData({
      templates: undefined,
      counts: { ...workspaceData().counts, rfq_templates: undefined } }));
    assert.ok(!/template/i.test(noTpl));
    // Count without list: said honestly.
    const countOnly = O.VIEWS.workspace(workspaceData({
      templates: undefined }));
    assert.match(countOnly, /did not\s+provide the template list/);
  });

test("10: notifications never claim sent/delivered without evidence",
  () => {
    assert.match(O.notifStatusHtml({ channel: "in_app",
      status: "sent", read_at: null }), /In-app · unread/);
    assert.match(O.notifStatusHtml({ channel: "in_app",
      status: "sent", read_at: "2026-12-28T00:00:00Z" }),
      /In-app · read/);
    assert.match(O.notifStatusHtml({ channel: "webhook",
      status: "pending", attempts: 0 }), /queued — not sent/);
    assert.match(O.notifStatusHtml({ channel: "webhook",
      status: "sent", sent_at: null }),
      /marked sent — no sent time recorded/);
    assert.match(O.notifStatusHtml({ channel: "email",
      status: "failed" }), /failed/);
    const dup = { recipient_id: "buyer-1",
      recipient_name: "Northwind AI", event_type: "rfq_published",
      rfq_id: "rfq-1", channel: "in_app", status: "sent",
      read_at: null, attempts: 0, detail: {},
      created_at: "2026-12-28T00:00:00.000Z" };
    assert.equal(O.groupNotifications([dup, { ...dup }]).length, 1);
    assert.equal(O.groupNotifications([dup, { ...dup }])[0]._dupes, 2);
    const view = O.VIEWS.notifications({
      totals: { total: 3, failed: 0, pending: 0, unread: 3 },
      counts: [{ channel: "in_app", status: "sent", n: 3 }],
      notifications: [dup, { ...dup }, { ...dup,
        event_type: "quote_deadline" }] });
    assert.match(view, /In-app · unread/);
    assert.match(view, /×2 duplicates/);
    assert.match(view, /No webhook rows exist/);
    assert.match(view, /Request published/);
    assert.ok(!/sent immediately/i.test(view));
    assert.ok(!html.includes("in-app sent immediately"));
    assert.ok(!html.includes("are sent immediately"));
  });

const riskData = (participants, over = {}) => ({
  trading_halted: false, halt_reason: "",
  config: { collar_low_multiplier: 0.2, collar_high_multiplier: 3,
    exposure_limit_cents: 5000000000,
    four_eyes_threshold_cents: 1000000000 },
  pending_approvals: [], flagged_quotes: [], participants, ...over });
const part = (over = {}) => ({ id: "buyer-1", name: "Northwind AI",
  role: "buyer", open_exposure_cents: 100000,
  exposure_limit_cents: null, effective_limit_cents: 5000000000,
  headroom_cents: 4999900000, ...over });

test("11: exposure labelled for what the data represents", () => {
  // Combined figure only: say so, no invented seller split.
  const combined = O.VIEWS.risk(riskData([part(),
    part({ id: "dealer-a", name: "Apex Silicon", role: "dealer",
      open_exposure_cents: 0 })]));
  assert.match(combined, /Exposure by participant/);
  assert.match(combined, /payer \+ payee combined/);
  assert.match(combined, /seller-side exposure are not\s+split/);
  assert.match(combined, /All current exposure sits with buyer-role/);
  assert.ok(!combined.includes("Seller (payee) exposure</th>"));
  // Backend seller/buyer split appears: render both columns.
  const split = O.VIEWS.risk(riskData([part({
    buyer_exposure_cents: 70000, seller_exposure_cents: 30000 })]));
  assert.match(split, /Buyer \(payer\) exposure/);
  assert.match(split, /Seller \(payee\) exposure/);
  assert.match(split, /\$700/);
  assert.match(split, /\$300/);
  const basis = O.VIEWS.risk(riskData([part({
    buyer_exposure_cents: 1, seller_exposure_cents: 2,
    open_exposure_real_cents: 0,
    open_exposure_sample_cents: 100000 })],
    { exposure_basis: "Open awarded totals: buyer/payer side plus seller side." }));
  assert.match(basis, /Open awarded totals/);
  assert.match(basis, /real \$0 · Sample \$1,000/);
  // Explicit buyer-only scope from backend: honest Buyer label.
  const buyerOnly = O.VIEWS.risk(riskData([part()],
    { exposure_scope: "buyer-only" }));
  assert.match(buyerOnly, /<h2>Buyer exposure<\/h2>/);
  assert.match(buyerOnly,
    /seller-side\s+exposure is not represented/);
});

test("12: quotes/audit say Bidder (role) and actor role", () => {
  const quotes = O.VIEWS.quotes({ total_count: 1, quotes: [{
    id: "quote-1", rfq_id: "rfq-sell-1", gpu: "H100", side: "sell",
    dealer_id: "buyer-1", dealer_name: "Northwind AI",
    quote_type: "firm", compliant: true, reasons: [],
    status: "submitted", unit_cents: 100000, shipping_cents: 0,
    landed_total_cents: 200000, landed_unit_cents: 100000,
    quantity: 2, asset_type: "node", condition: "used",
    lead_days: 7, warranty_months: 12, version: 1, sample: true,
    price_collar: { status: "no_reference", flagged: false },
    created_at: "2026-12-28T00:00:00.000Z" }] });
  assert.match(quotes, /Bidder \(role\)/);
  assert.match(quotes, /Northwind AI <span class="muted">\(Buyer\)<\/span>/);
  assert.match(quotes, /No cited reference/);
  assert.ok(!quotes.includes("Dealer (owner view)"));
  const row = O.auditRowHtml({ created_at: "2026-12-28T00:00:00Z",
    event: "quote_submitted", actor_name: "Northwind AI",
    actor_id: "buyer-1", entity_type: "quote", entity_id: "quote-1",
    rfq_id: "rfq-sell-1", detail: { total_cents: 200000 } });
  assert.match(row, /Quote submitted/);
  assert.match(row, /Northwind AI <span class="muted">\(Buyer\)<\/span>/);
  assert.match(row, /data-copy="quote-1"/);
  assert.match(row, /Total: \$2,000/);
  // Explicit backend actor_role wins over id inference.
  assert.match(O.auditRowHtml({ created_at: null, event: "x",
    actor_name: "Apex Silicon", actor_id: "p-9",
    actor_role: "dealer", entity_type: "trade", entity_id: "t-1",
    detail: {} }), /\(Dealer\)/);
});

test("15a: unknown hash/path is a branded in-app 404", () => {
  assert.equal(O.routeFromHash("#/overview").name, "overview");
  assert.equal(O.routeFromHash("#/workspace").name, "workspace");
  assert.equal(O.routeFromHash("").name, "overview");
  assert.equal(O.routeFromHash("#/nope").name, "not-found");
  assert.equal(O.routeFromHash("#/rfqs/rfq-1").name, "not-found");
  assert.ok(html.includes("Page not found"));
  assert.ok(html.includes('href="#/overview"'));
  assert.ok(html.includes("Back to overview"));
  // SPA-fallback unknown path renders 404, not the dashboard.
  const spa = loadOwner("", "/no-such-page");
  assert.match(spa.el.innerHTML, /Page not found/);
});

test("guards: sample login public/prefilled, version pinned", () => {
  assert.ok(html.includes("Sample owner account"));
  assert.ok(html.includes('value="owner@awarddesk.example"'));
  assert.ok(html.includes('value="Owner-Sample-2026!"'));
  assert.ok(html.includes("logo.svg?v=1.2.13"));
});
