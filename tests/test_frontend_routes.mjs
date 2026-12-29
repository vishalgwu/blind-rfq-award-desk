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
  assert.ok(html.includes("flex-wrap:wrap;white-space:normal;overflow:visible"));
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

test("owner login link on trading top-right, back-link on owner site", () => {
  // Trading: one static anchor in the top-right account bar, after
  // the Buyer/Dealer menus and before Log out. It is plain HTML
  // (never re-rendered, so no duplication) and carries no
  // data-roles/hidden, so the role-scoped nav hiding in
  // updateRoleChrome() cannot hide it in market, buyer, or dealer
  // state. It is a link only: owner auth stays on the owner host.
  const ownerLink = '<a class="btn secondary small" ' +
    'href="https://blind-rfq-owner.vishalfulsundar2024.workers.dev/">' +
    'Log in as Company Owner</a>';
  assert.equal(html.split(ownerLink).length - 1, 1);
  assert.ok(html.indexOf('id="loginDealerBtn"') <
    html.indexOf(ownerLink));
  assert.ok(html.indexOf(ownerLink) < html.indexOf('id="logoutBtn"'));
  assert.ok(html.indexOf(ownerLink) < html.indexOf("<script>"));
  // Owner site: "Buyer/dealer site" back-link in both the login
  // card (logged out) and the shell rail (logged in); the two
  // templates replace #app, so only one ever renders at a time.
  const backHref =
    'href="https://blind-rfq-award-desk.vishalfulsundar2024.workers.dev/">' +
    'Buyer/dealer site</a>';
  assert.equal(ownerHtml.split(backHref).length - 1, 2);
  const loginTpl = ownerHtml.slice(
    ownerHtml.indexOf("function renderLogin"),
    ownerHtml.indexOf("function renderShell"));
  const shellTpl = ownerHtml.slice(
    ownerHtml.indexOf("function renderShell"),
    ownerHtml.indexOf("async function loadSection"));
  assert.ok(loginTpl.includes(backHref));
  assert.ok(shellTpl.includes(backHref));
  assert.ok(shellTpl.indexOf(backHref) <
    shellTpl.indexOf('id="logout"'));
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

test("header actions uniform size: anchors and dropdown buttons", () => {
  // Root cause of unequal sizes: .small only styled <button>, so
  // anchor actions (View Market prices / Request access / Company
  // Owner) rendered at base .btn size beside smaller dropdowns.
  assert.ok(html.includes("button.btn.small,a.btn.small{"));
  const layer = html.slice(html.indexOf("Header + stat-card fit"));
  assert.ok(layer.includes(".account .btn,.topright>.btn{"));
  for (const rule of ["display:inline-flex", "min-height:40px",
    "padding:8px 16px", "font-size:13.5px", "border-radius:999px",
    "box-sizing:border-box", "align-items:center",
    "justify-content:center"])
    assert.ok(layer.includes(rule), rule);
  // Mobile: header actions wrap two-up, never overlap or clip.
  assert.ok(layer.includes(
    ".account .btn{flex:1 1 calc(50% - 8px)"));
  assert.ok(layer.includes(
    ".login-menu-wrap{flex:1 1 calc(50% - 8px)"));
  for (const label of ["View Market prices", "Request access",
    "Log in as Buyer", "Log in as Dealer",
    "Log in as Company Owner", "Log out"])
    assert.ok(html.includes(label), label);
});

test("stat boxes contain their numbers (strip, metrics, kv)", () => {
  const layer = html.slice(html.indexOf("Header + stat-card fit"));
  // Market strip: no nowrap inheritance, cell wraps its content,
  // price and lane each on their own wrapping line.
  assert.ok(layer.includes(".mstrip{white-space:normal;flex-wrap:wrap;"));
  assert.ok(layer.includes("min-width:min(180px,100%)"));
  assert.ok(layer.includes(".mstrip .cell b{display:block;"));
  assert.ok(layer.includes("font-size:clamp(17px,2vw,21px)"));
  assert.ok(layer.includes(".mstrip .lane{display:block;"));
  // Dashboard metric + kv cards scale and wrap inside the card.
  assert.ok(layer.includes(".metric,.kv{min-width:0;"));
  assert.ok(layer.includes(
    ".metric b{font-size:clamp(22px,3vw,34px)"));
  assert.ok(layer.includes("overflow-wrap:anywhere"));
});

test("owner KPI boxes contain their numbers", () => {
  const layer = ownerHtml.slice(
    ownerHtml.indexOf("Stat-card fit"));
  assert.ok(layer.includes(".kpi{min-width:0;overflow-wrap:anywhere}"));
  assert.ok(layer.includes(
    ".kpi .n{font-size:clamp(20px,2.6vw,26px)"));
  assert.ok(layer.includes(".kpi .l{overflow-wrap:anywhere}"));
});

test("market strip: no vertical clipping of the three lines", () => {
  // Regression: min-height:74px + overflow-y:hidden clipped the
  // price digits and the "Indicative \u00b7 cited" line live.
  assert.ok(!html.includes("overflow-y:hidden;min-height:74px"));
  const layer = html.slice(html.indexOf("Strip height is content-driven"));
  assert.ok(layer.includes("overflow:visible;"));
  assert.ok(layer.includes("height:auto;min-height:0;max-height:none;"));
  assert.ok(layer.includes("flex-direction:column"));
  for (const sel of [".mstrip .cell small", ".mstrip .cell b",
    ".mstrip .lane"]) {
    const i = layer.indexOf(sel + "{");
    assert.ok(i >= 0, sel);
    assert.ok(layer.slice(i, i + 220).includes("line-height:1.3"), sel);
  }
  // No fixed height / hidden overflow anywhere on strip or cells.
  for (const m of html.matchAll(/\.mstrip[^{]*\{([^}]*)\}/g)) {
    assert.ok(!/overflow(-y)?:hidden/.test(m[1]), m[0]);
    assert.ok(!/(^|;)height:\d/.test(m[1]), m[0]);
    assert.ok(!/max-height:\d/.test(m[1]), m[0]);
  }
});

test("role banner never overlaps market strip (flex flow)", () => {
  // Regression: .main is a fixed-height flex column; the strip's
  // min-height:0 let it shrink below its three-line cells once
  // the loaded dashboard made .content tall, so the role banner
  // below painted over the H100/H200/settled price+cited lines.
  const layer = html.slice(html.indexOf("Banner/strip flow"));
  assert.ok(layer.includes(
    ".main>header.topbar,.main>.mstrip{flex:0 0 auto}"));
  assert.ok(layer.includes(".main>.content{flex:1 0 auto}"));
  assert.ok(layer.includes(".main>.mstrip{min-height:112px}"));
  assert.ok(layer.includes("#roleBanner{position:static;"));
  assert.ok(layer.includes(
    ".role-banner{position:static;margin:20px 0 4px}"));
  // DOM order: header, strip, then banner inside content.
  assert.ok(html.indexOf('id="marketStrip"') <
    html.indexOf('id="roleBanner"'));
  // No absolute positioning or negative margins on banner/strip.
  for (const m of html.matchAll(
    /\.(?:mstrip|role-banner)[^{]*\{([^}]*)\}/g)) {
    assert.ok(!/position:absolute/.test(m[1]), m[0]);
    assert.ok(!/margin[^:]*:-\d/.test(m[1]), m[0]);
  }
  for (const m of html.matchAll(/#roleBanner[^{]*\{([^}]*)\}/g)) {
    assert.ok(!/position:absolute/.test(m[1]), m[0]);
    assert.ok(!/margin[^:]*:-\d/.test(m[1]), m[0]);
  }
  // All three role banners share the one .role-banner class, so
  // market/buyer/dealer are covered by the same flow rules.
  for (const cls of ["role-banner role-market",
    "role-banner role-buyer", "role-banner role-dealer"])
    assert.ok(html.includes(cls), cls);
});
