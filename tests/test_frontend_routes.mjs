// Frontend routing / stale-paint / market-strip regressions.
// Extracts the single-file SPA script and runs currentRoute()
// with a stubbed location; the rest are source assertions in the
// same style as the existing frontend guard tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(
  new URL("../web/index.html", import.meta.url), "utf8");
const ownerHtml = readFileSync(
  new URL("../owner/index.html", import.meta.url), "utf8");
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];

function routeFor(hash) {
  const location = { hash };
  const module = { exports: {} };
  const fn = new Function("location", "module", "exports",
    script + "\nmodule.exports = { currentRoute, countdownText };");
  fn(location, module, module.exports);
  return module.exports;
}

test("router: import alias, unknown 404, malformed hash", () => {
  const cases = [
    ["#/rfqs/import", "intake"],
    ["#/intake", "intake"],
    ["#/rfqs/new", "rfq-new"],
    ["#/rfqs/rfq-1", "rfq-detail"],
    ["#/audit", "activity"],
    ["#/nope", "not-found"],
    ["#/rfqs/new/extra", "not-found"],
    ["#/rfqs/rfq-1/extra", "not-found"],
    ["#/market/xyz", "not-found"],
    ["#/login/bogus", "not-found"],
    ["#/login/account-3", "login"],
    ["#/rfqs/%", "not-found"],
    ["#/intake/%", "not-found"],
  ];
  for (const [hash, name] of cases)
    assert.equal(routeFor(hash).currentRoute().name, name, hash);
  assert.ok(html.includes("Page not found"));
  assert.ok(html.includes('href="#/rfqs/import"'));
});

test("countdown stops at award/close", () => {
  const { countdownText } = routeFor("#/dashboard");
  const future = new Date(Date.now() + 86400e3).toISOString();
  assert.match(countdownText(
    { status: "awarded", quote_deadline_at: future }).text,
    /quoting closed/);
  assert.match(countdownText(
    { status: "open", quote_deadline_at: future }).text, /left/);
});

test("stale paint: synchronous loading, clear before logout", () => {
  assert.ok(!html.includes("Avoid a loading flash"));
  assert.ok(html.includes("Paint synchronously"));
  assert.ok((html.match(/clearPrivateDom\(\);\n      return api\("\/api\/auth\/logout"/g) || []).length >= 2);
  assert.ok(html.includes("function activityView(){\n  setView(loadingHtml());"));
});

test("market strip: static first, deduped, one row", () => {
  assert.ok(html.includes("paintMarketStripLoading"));
  assert.ok(html.includes("marketStripPromise"));
  assert.ok(html.includes("Indicative \\u00b7 cited"));
  assert.ok(!html.includes("min-width:min(220px,82vw)"));
  assert.ok(html.includes("flex-wrap:nowrap;white-space:nowrap;overflow-x:auto"));
  assert.ok(!/hashchange[\s\S]{0,200}loadMarketStrip\(\)/.test(
    html.slice(html.indexOf("hashchange"))));
});

test("counts, settled lane, blotter, People copy", () => {
  assert.ok(html.includes("Open invited RFQs"));
  assert.ok(html.includes("Quotes on your RFQs"));
  assert.ok(html.includes("counterparty_name || tradeWinner(t)"));
  assert.ok(html.includes("suppressed below n=3, ' +\n    'even when a settled trade appears here"));
  assert.ok(html.includes("Company names stay blind until award"));
  assert.ok(!html.includes("H100 settled mark (sample)"));
  assert.ok(ownerHtml.includes("total_count"));
  assert.ok(ownerHtml.includes("firm compliant on loaded page"));
  assert.ok(ownerHtml.includes("cover (second)"));
  assert.ok(ownerHtml.includes('" UTC"'));
});

test("tied rank, markOf suppression, deadline copy", () => {
  assert.ok(html.includes("Not awarded — rank withheld"));
  assert.ok(html.includes("Rank withheld"));
  assert.ok(html.includes("multiple lanes — see Prices"));
  assert.ok(html.includes("Quotes close 48 hours after posting"));
  assert.ok(html.includes("Quote deadline passed — quoting and award are closed"));
  assert.ok(html.includes("totalVisible"));
});

test("market strip settled always resolves (global chrome + timeout)", () => {
  // Route/identity stale guard must not drop the public strip fetch:
  // a never-settling promise left "Settled mark loading…" forever.
  assert.ok(html.includes('api("/api/market", {globalChrome:true})'));
  assert.ok(html.includes('api("/api/health", {globalChrome:true})'));
  assert.ok(html.includes("!opts.authFlow && !opts.globalChrome &&"));
  assert.ok(html.includes("market timeout"));
  assert.ok(html.includes("marketStripSeq"));
  assert.ok(html.includes("unknownFieldsHtml"));
  assert.ok(html.includes('k!=="unknown_fields"'));
});
