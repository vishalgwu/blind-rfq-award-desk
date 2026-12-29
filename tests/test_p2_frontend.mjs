// P2 frontend audit fixes (2026-12-28): static assertions in the
// style of test_frontend_routes.mjs, plus unit checks of the pure
// copy/sort helpers extracted from the single-file SPA.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(
  new URL("../web/index.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];

function load(hash = "#/dashboard") {
  const location = { hash };
  const module = { exports: {} };
  const fn = new Function("location", "module", "exports", script);
  fn(location, module, module.exports);
  return module.exports;
}

test("1: dealer Buy option disabled with explanation; buyer Sell kept", () => {
  assert.ok(html.includes(
    'session.role==="dealer" ? " disabled" : " selected"'));
  assert.ok(html.includes("Dealers cannot post Buy requests"));
  assert.ok(html.includes("(buyers only)"));
  // Buyer keeps both sides, dealer defaults to Sell.
  assert.ok(html.includes(
    "'<option value=\"sell\"' + (session.role===\"dealer\"?\" selected\":\"\")"));
  assert.ok(html.includes("Switch the side to Sell."));
});

test("2: invites unchecked by default, explicit invite-all toggle", () => {
  // No pre-checked invite box and no auto-check in the picker sync.
  assert.ok(!html.includes('\'" checked> \' + esc(label)'));
  assert.ok(!html.includes("else if (!el.checked) el.checked = true"));
  assert.ok(html.includes('id="inviteAll"'));
  assert.ok(html.includes(
    "Invite all verified participants eligible for this side"));
  assert.ok(html.includes("Nobody is invited by default"));
  // Toggle on = deliberate omission (server invites all eligible);
  // toggle off = explicit ticked list is sent and required.
  assert.ok(html.includes("delete body.invited_dealers"));
  assert.ok(html.includes("inviteAll || body.invited_dealers.length >= 1"));
  assert.ok(html.includes(
    'document.querySelectorAll(".f-invite:checked")'));
  // Labels synthesised anonymised; picker never renders pt.label/name
  // (the API names post-award counterparties there).
  const picker = html.slice(html.indexOf("var counters = {};"),
    html.indexOf('var btn = document.getElementById("rfqSubmit");'));
  assert.ok(picker.includes('"Verified " + pt.role + " " + counters[pt.role]'));
  assert.ok(!picker.includes("esc(pt.label)"));
  assert.ok(!picker.includes("esc(pt.name)"));
});

test("3: My quotes filters via quoted=1 with chip and clear link", () => {
  assert.equal(load("#/rfqs?quoted=1").currentRoute().quoted, true);
  assert.equal(load("#/rfqs").currentRoute().quoted, false);
  assert.equal(load("#/rfqs?quoted=0").currentRoute().quoted, false);
  assert.equal(load("#/rfqs/rfq-1").currentRoute().name, "rfq-detail");
  assert.ok((html.match(/#\/rfqs\?quoted=1/g) || []).length >= 2,
    "banner + dashboard My quotes links");
  assert.ok(html.includes('quotedOnly ? "&quoted=1" : ""'));
  assert.ok(html.includes("Filter: requests you quoted on"));
  assert.ok(html.includes("Clear filter — show all requests"));
  assert.ok(html.includes("Requests you quoted on"));
  assert.ok(html.includes("You have not quoted on any requests yet."));
  assert.ok(html.includes("rfqListView(route)"));
});

test("4: settlement next-move copy, never 'Your move: Cancelled'", () => {
  const { settlementNextText } = load();
  assert.equal(settlementNextText({ status: "cancelled" }),
    "No move — trade cancelled");
  assert.equal(settlementNextText({ status: "settled" }),
    "No move — trade settled");
  assert.equal(settlementNextText({ status: "disputed" },
    { mine: ["cancelled"], waiting: [] }),
    "Your move: Cancel trade");
  assert.equal(settlementNextText({ status: "confirmed" },
    { mine: ["payment_secured", "cancelled"], waiting: [] }),
    "Your move: Payment secured / Cancel trade");
  assert.equal(settlementNextText({ status: "payment_secured" },
    { mine: [], waiting: ["shipped", "disputed"] }),
    "Waiting on the other party: Shipped / Open dispute");
  assert.equal(settlementNextText(
    { status: "delivered", dispute_frozen: true },
    { mine: [], waiting: [] }),
    "No move — settlement is dispute-frozen");
  assert.ok(!html.includes('"Your move: " + mine.mine'));
});

test("5: rank feedback explains rank-1 loss and cancellation", () => {
  const { myResultCard } = load();
  const base = { outcome: "lost", rank: 1, compliant: true,
    ranked: true, basis: "landed_cost", label: "rank 1" };
  const lost = myResultCard(base);
  assert.match(lost, /ranked first on price/);
  assert.match(lost, /creator, the winner and the winning\s+price stay hidden/);
  const cancelled = myResultCard(base, { tradeCancelled: true });
  assert.match(cancelled, /trade cancelled/);
  assert.match(cancelled, /no settlement to join/);
  assert.match(cancelled, /creator, the winner and the winning price stay hidden/);
  assert.match(cancelled, /Cancelled/);
  // Forward-compatible backend signal on my_result itself.
  assert.match(myResultCard({ ...base, trade_status: "cancelled" }),
    /trade cancelled/);
  const wonCancelled = myResultCard(
    { ...base, outcome: "won" }, { tradeStatus: "cancelled" });
  assert.match(wonCancelled, /won this award — the trade was later cancelled/);
  assert.ok(html.includes('" · not awarded"'));
});

test("6: timelines sorted by event time in detail and activity", () => {
  const { auditCard, tapeTable } = load();
  const ev = (at, event) => ({ at, event, actor_label: "You" });
  const shuffled = [ev("2026-12-03T00:00:00Z", "award_created"),
    ev("2026-12-01T00:00:00Z", "rfq_created"),
    ev("2026-12-02T00:00:00Z", "quote_submitted")];
  const detail = auditCard(shuffled);
  assert.ok(detail.indexOf("2026-12-01") < detail.indexOf("2026-12-02"));
  assert.ok(detail.indexOf("2026-12-02") < detail.indexOf("2026-12-03"));
  assert.match(detail, /oldest first/);
  const tape = tapeTable(shuffled.map((a) => ({ a, rfqId: "rfq-1" })));
  assert.ok(tape.indexOf("2026-12-03") < tape.indexOf("2026-12-02"));
  assert.ok(tape.indexOf("2026-12-02") < tape.indexOf("2026-12-01"));
});

test("13: sample-account header on both login dropdowns", () => {
  assert.ok(html.includes("Sample accounts (for review)"));
  assert.ok(html.includes("bm.innerHTML = head + items("));
  assert.ok(html.includes("dm.innerHTML = head + items("));
  // Logins stay public/prefilled/unmasked by design.
  assert.ok(html.includes("Buyer1-Sample-2026!"));
  assert.ok(html.includes('id="loginPassword" type="text"'));
});

test("14: logged-out Settings is login-gated", () => {
  assert.ok(html.includes(
    '"intake-detail","workspace","settings"].includes(route.name)'));
  const settings = html.slice(html.indexOf("function settingsView(){"),
    html.indexOf("/* ---------- Intake ---------- */"));
  assert.ok(settings.includes("if (!session.user){"));
  assert.ok(settings.includes(
    "Log in as Buyer or Dealer to see your price collar"));
});

test("15b: logged-out 404 lists public routes only", () => {
  const nf = html.slice(html.indexOf("function notFoundView(route){"),
    html.indexOf("var CRUMBS ="));
  assert.ok(nf.includes("session.user"));
  const publicBranch = nf.slice(nf.indexOf(": '<a class=\"btn\""));
  assert.ok(publicBranch.includes('href="#/market">Prices'));
  assert.ok(publicBranch.includes('href="#/research">Research'));
  assert.ok(publicBranch.includes('href="#/apply">Request access'));
  assert.ok(!publicBranch.includes("#/rfqs"));
  assert.ok(!publicBranch.includes("Upload file"));
});

test("16: loading placeholders clear when content paints", () => {
  // Invite loading is a separate node removed on success and error,
  // before checkboxes paint.
  assert.ok(html.includes('id="inviteLoading"'));
  assert.ok((html.match(/loading\.remove\(\)/g) || []).length >= 2);
  assert.ok(html.includes("clear before checkboxes paint"));
  // RFQ list: one synchronous paint, no full-view loading flash
  // over it; pagination clears stale rows into a loading row that
  // applyFilters then replaces.
  const list = html.slice(html.indexOf("function rfqListView(route){"),
    html.indexOf("/* ---------- Create RFQ ---------- */"));
  assert.ok(!list.includes("setView(loadingHtml())"));
  assert.ok(list.includes('bodyEl.innerHTML = \'<p class="muted">Loading…</p>\''));
  // Detail content replaces the loading view in one setView(body).
  assert.ok(html.includes("setView(body);\n  bindDetailEvents"));
});

test("17: revoked API keys labelled; exposure honestly combined", () => {
  assert.ok(html.includes('<span class="badge b-bad">Revoked</span>'));
  assert.ok(html.includes("k.revoked_at"));
  assert.ok(html.includes("revoke date not"));
  assert.ok(html.includes('String(k.key_prefix || "").slice(0, 11)'));
  assert.ok(html.includes("Only the key prefix is ever shown"));
  assert.ok(html.includes(
    "Your open exposure (Sample + non-Sample combined)"));
  assert.ok(html.includes("does not split this figure into Sample vs"));
  // Split renders if the API provides real/sample fields.
  assert.ok(html.includes("open_exposure_real_cents"));
  assert.ok(html.includes("open_exposure_sample_cents"));
  assert.ok(html.includes("Open exposure — real (non-Sample)"));
});
