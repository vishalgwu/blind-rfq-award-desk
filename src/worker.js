// Blind RFQ Award Desk — Cloudflare Worker (full-stack backend).
//
// Serves the static front end (env.ASSETS, ./web) and a JSON REST API
// under /api/* backed by Cloudflare D1 (env.DB, SQLite). The actor is
// derived server-side from the session (see auth.js); the owner
// account (role 'owner') reaches /api/owner/* only and cannot trade.
// The server — never the client — enforces:
//   * only INVITED bidders see a request at all; uninvited dealers get
//     no list/inbox/detail/notification rows;
//   * dealers see only their own quotes and delivery STATE (never
//     city/street, a rival's price/identity/terms; after award a
//     bidder learns only their OWN rank — see computeMyResult);
//   * the creator sees all quotes on their own RFQs, anonymised
//     pre-award ("Quote 1", ...); only the winner's identity is
//     revealed, after award, to the trade parties;
//   * market sees cited public data and the settled-trade mark only.
// The award is atomic (conditional INSERT + UNIQUE(trades.rfq_id)).
// Modules: constants/util/crypto/http/ratelimit/auth/intake/pdf/policy.
// Contract: docs/FULLSTACK.md. Risk controls: docs/RISK_CONTROLS.md.

import { SCHEMA_STATEMENTS } from "./schema_sql.js";
import {
  VERSION, startedAt, uptimeSeconds, GPU_CATALOG, CATALOG_SKUS, catalogSkuEntry,
  ASSET_TYPES, COOLING_TYPES, NIC_GBPS, QUOTE_DEADLINE_HOURS,
  platformFeeBps, MAX_CENTS, MAX_WARRANTY_MONTHS, MAX_LEAD_DAYS,
  USPS_STATES, ISO_COUNTRIES, CONDITION_RANK, CONDITION_TO_LEGACY_GRADE,
  normalizeCondition, conditionOf, marketCondition, SETTLEMENT_TRANSITIONS,
  ESCROW_STATUSES,
} from "./constants.js";
import {
  nowIso, uid, isInt, pageParam, medianCents, parseJsonSafe, safeDecode,
  envNum,
} from "./util.js";
import {
  sha256Hex, canonical, bytesToHex, pbkdf2Hex, timingSafeEqualHex,
  isAdminToken, hmacHex,
} from "./crypto.js";
import { json, jsonCached, fail } from "./http.js";
import { rateLimit } from "./ratelimit.js";
import {
  siteOf, siteConfigFail, clearSessionCookie, hasSessionCookie, withDeadCookieCleared,
  sessionAuth, authenticate, handleLogin, handleLogout, handleMe,
  handleChangePassword,
} from "./auth.js";
import {
  INTAKE_SOURCE_TYPES, INTAKE_MAX_CHARS, redactPii, scanInjection,
  extractDeterministic, llmExtract, llmExtractImage, detectImageMime,
  IMAGE_MAX_BYTES, validateExtraction, intakeView,
  SECRET_FIELD_RE,
} from "./intake.js";
import { PDF_MAX_BYTES, bytesToLatin1, latin1ToBytes, extractPdfText } from "./pdf.js";
import {
  thresholds, evaluatePolicies, loadActivePolicies, policyVersions,
  policyRule, thresholdFromPolicies, policyDecisionStmt,
  policyDecisionStmtGated, detectDestination,
  handleListPolicies, handleCreatePolicy, handleActivatePolicy,
  publishPolicyVersion, POLICY_NAMES,
} from "./policy.js";

// Risk controls
// Defaults are deliberately wide so the Sample flow never trips them:
// collar 0.2x-3x the cited median (mirrors the price_sanity policy),
// $50M open exposure per participant, four-eyes above $10M landed.
// All four are env-tunable; invalid env values fall back to defaults.
function riskConfig(env) {
  const mult = (v, d, ok) => {
    const n = envNum(v);
    return Number.isFinite(n) && ok(n) ? n : d;
  };
  const cents = (v, d) => {
    const n = envNum(v);
    return Number.isSafeInteger(n) && n > 0 && n <= d * 100 ? n : d;
  };
  return {
    collar_high_multiplier: mult(env && env.PRICE_COLLAR_HIGH_MULTIPLIER,
      3, (n) => n > 1 && n <= 100),
    collar_low_multiplier: mult(env && env.PRICE_COLLAR_LOW_MULTIPLIER,
      0.2, (n) => n > 0 && n < 1),
    exposure_limit_cents: cents(env &&
      env.PARTICIPANT_EXPOSURE_LIMIT_CENTS, 5000000000),
    four_eyes_threshold_cents: cents(env &&
      env.FOUR_EYES_AWARD_THRESHOLD_CENTS, 1000000000),
  };
}
const COLLAR_UNIT = { node: "usd_per_node", bare: "usd_per_gpu",
  rack: "usd_per_rack" };
// Cited reference for one lane: median of cited (never Sample, never
// settled) observations for the same GPU and unit. Range-only rows
// contribute their midpoint. No cited rows -> no_reference, no block:
// the collar must never invent a reference price.
async function citedMedian(db, rfq, condition) {
  const unit = COLLAR_UNIT[rfq.asset_type || "node"] || "usd_per_node";
  const cond = String(condition || laneCondition(rfq)).toLowerCase();
  const rows = (await db.prepare(
    "SELECT metric, value_cents, value_low_cents, value_high_cents " +
    "FROM market_observations WHERE kind = 'cited' AND is_sample = 0 " +
    "AND gpu = ? AND unit = ? AND condition = ? " +
    "AND metric IN ('median_ask','reference_value') ORDER BY metric")
    .bind(rfq.gpu, unit, cond).all()).results;
  const metricRows = rows.some((r) => r.metric === "median_ask")
    ? rows.filter((r) => r.metric === "median_ask") : rows;
  const values = metricRows.map((r) => r.value_cents ??
    (r.value_low_cents !== null && r.value_high_cents !== null
      ? Math.round((r.value_low_cents + r.value_high_cents) / 2)
      : r.value_low_cents ?? r.value_high_cents))
    .filter((v) => Number.isInteger(v) && v > 0);
  return { reference_cents: values.length ? medianCents(values) : null,
    reference_n: values.length, reference_unit: unit,
    reference_basis: "median of one cited metric class (median asks preferred, else reference values; same GPU + condition + unit, never rentals)" };
}
async function priceCollar(db, env, rfq, landedUnitCents, condition) {
  const cfg = riskConfig(env);
  const ref = await citedMedian(db, rfq, condition);
  const base = { ...ref, landed_unit_cents: landedUnitCents,
    low_multiplier: cfg.collar_low_multiplier,
    high_multiplier: cfg.collar_high_multiplier,
    low_cents: ref.reference_cents === null ? null
      : Math.floor(ref.reference_cents * cfg.collar_low_multiplier),
    high_cents: ref.reference_cents === null ? null
      : Math.ceil(ref.reference_cents * cfg.collar_high_multiplier),
    ratio: ref.reference_cents === null ? null
      : Math.round(10000 * landedUnitCents / ref.reference_cents) / 10000 };
  base.status = ref.reference_cents === null ? "no_reference"
    : landedUnitCents > base.high_cents ? "above"
    : landedUnitCents < base.low_cents ? "below" : "within";
  base.flagged = base.status === "above" || base.status === "below";
  base.confirmation_required = base.flagged;
  return base;
}
function collarFail(collar, what) {
  const ratio = collar.ratio === null || collar.ratio === undefined
    ? null : Math.round(collar.ratio * 10) / 10;
  return fail(422, what + " is " +
    (collar.status === "above" ? "well above" : "well below") +
    " the typical cited price" +
    (ratio === null ? "" : " (about " + ratio + "x the cited median)") +
    ". Check for an extra or missing zero, then confirm if the " +
    "price is intended.", "price_collar_confirmation_required",
    { price_collar: collar });
}
// Kill switch singleton (risk_controls). Reads never halt; only new
// RFQs, quotes and awards do. Settlement of existing trades continues.
async function riskControls(db) {
  let row = null;
  try {
    row = await db.prepare(
      "SELECT trading_halted, halt_reason, updated_by, updated_at " +
      "FROM risk_controls WHERE id = 'global'").first();
  } catch { row = null; /* table not migrated yet: not halted */ }
  return { trading_halted: !!(row && row.trading_halted),
    halt_reason: (row && row.halt_reason) || "",
    halt_updated_by: (row && row.updated_by) || null,
    halt_updated_at: (row && row.updated_at) || null };
}
async function haltFail(db) {
  const risk = await riskControls(db);
  if (!risk.trading_halted) return null;
  return fail(503, "trading is halted by the owner" +
    (risk.halt_reason ? ": " + risk.halt_reason : "") +
    ". New requests, quotes and awards are paused; existing trades " +
    "can still settle.", "trading_halted", { risk });
}
// Open exposure = awarded-but-unsettled totals where the participant
// is payer or payee. Settled and cancelled trades free the limit.
const OPEN_EXPOSURE_SQL =
  "SELECT COALESCE(SUM(total_cents),0) AS cents FROM trades " +
  "WHERE (buyer_id = ? OR dealer_id = ?) " +
  "AND status NOT IN ('settled','cancelled')";
async function openExposure(db, participantId) {
  const row = await db.prepare(OPEN_EXPOSURE_SQL)
    .bind(participantId, participantId).first();
  return row ? row.cents : 0;
}
// Open exposure split by side and by real vs Sample. trades.buyer_id
// is the payer and trades.dealer_id the payee on BOTH sides (sell-side
// awards mirror), so buyer_exposure = payer side, seller/dealer
// exposure = payee side. Sample split mirrors the owner overview:
// Sample RFQ or a Sample login on either side counts as Sample.
async function exposureSplit(db, participantId) {
  const sample = sampleTradeExpr("t");
  const row = await db.prepare(
    "SELECT COALESCE(SUM(CASE WHEN t.buyer_id = ? THEN t.total_cents " +
    "ELSE 0 END),0) AS buyer_cents, " +
    "COALESCE(SUM(CASE WHEN t.dealer_id = ? THEN t.total_cents " +
    "ELSE 0 END),0) AS seller_cents, " +
    "COALESCE(SUM(CASE WHEN " + sample + " THEN t.total_cents " +
    "ELSE 0 END),0) AS sample_cents, " +
    "COALESCE(SUM(CASE WHEN NOT " + sample + " THEN t.total_cents " +
    "ELSE 0 END),0) AS real_cents, COUNT(*) AS open_trades " +
    "FROM trades t WHERE (t.buyer_id = ? OR t.dealer_id = ?) " +
    "AND t.status NOT IN ('settled','cancelled')")
    .bind(participantId, participantId, participantId, participantId)
    .first();
  const r = row || {};
  return {
    buyer_exposure_cents: r.buyer_cents || 0,
    payer_exposure_cents: r.buyer_cents || 0,
    seller_exposure_cents: r.seller_cents || 0,
    dealer_exposure_cents: r.seller_cents || 0,
    payee_exposure_cents: r.seller_cents || 0,
    open_exposure_sample_cents: r.sample_cents || 0,
    open_exposure_real_cents: r.real_cents || 0,
    exposure_sample_cents: r.sample_cents || 0,
    exposure_real_cents: r.real_cents || 0,
    open_trades: r.open_trades || 0,
    exposure_basis: "Open (unsettled, uncancelled) awarded totals. " +
      "Buyer/payer side and seller/dealer/payee side; Sample = " +
      "Sample request or Sample login, real = everything else.",
  };
}
async function exposureCheck(db, env, participantId, awardTotalCents) {
  const p = await db.prepare(
    "SELECT exposure_limit_cents FROM participant_exposure_limits " +
    "WHERE participant_id = ?").bind(participantId).first();
  const limit = (p && p.exposure_limit_cents) ||
    riskConfig(env).exposure_limit_cents;
  const exposure = await openExposure(db, participantId);
  return { participant_id: participantId, exposure_cents: exposure,
    limit_cents: limit, award_total_cents: awardTotalCents,
    headroom_cents: limit - exposure,
    exceeded: exposure + awardTotalCents > limit };
}
// Pre-award exposure errors must not identify (or fingerprint via
// exposure/limit figures) the anonymised bidder: only the caller's
// own figures are shown; the counterparty is named as such.
function exposureView(check, actor) {
  if (check.participant_id === actor) return check;
  return { participant_id: "anonymous_counterparty",
    anonymised: true, award_total_cents: check.award_total_cents,
    exceeded: check.exceeded };
}
// Opaque alias for an anonymised quote. Seeded Sample quote ids
// encode the dealer (quote-sample-3-a), so the real id must never
// ride an anonymised view, audit row, notification or approval shown
// to the creator / a rival / a loser. The alias is a KEYED hash
// scoped to the RFQ: the key is a random secret generated once and
// stored only in the database (system_secrets, loaded by
// ensureCoreSchema before routing), so knowing the algorithm and a
// guessed/seeded quote id is NOT enough to recompute an alias and
// unmask Quote 1/2/3. The creator can award by alias and the server
// resolves it by recomputing aliases for that RFQ's quotes only
// (resolveQuoteForAward). Own, winning (to trade parties) and
// owner views keep the real id.
let _aliasSecret = null;
const _aliasSecretByDb = new WeakMap();
async function loadAliasSecret(db) {
  if (_aliasSecretByDb.has(db)) {
    _aliasSecret = _aliasSecretByDb.get(db);
    return _aliasSecret;
  }
  const fresh = [...crypto.getRandomValues(new Uint8Array(32))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  try {
    // One batch = one D1 query (free-plan invocation budget).
    const out = await db.batch([
      db.prepare(
        "CREATE TABLE IF NOT EXISTS system_secrets (" +
        "key TEXT PRIMARY KEY, value TEXT NOT NULL)"),
      db.prepare(
        "INSERT OR IGNORE INTO system_secrets (key, value) " +
        "VALUES (?, ?)").bind("quote_alias", fresh),
      db.prepare(
        "SELECT value FROM system_secrets WHERE key = ?")
        .bind("quote_alias"),
    ]);
    const row = out && out[2] && out[2].results && out[2].results[0];
    if (row && typeof row.value === "string" &&
        row.value.length >= 32) {
      _aliasSecret = row.value;
      _aliasSecretByDb.set(db, _aliasSecret);
      return _aliasSecret;
    }
    // Stored value missing/short (manual edit, partial restore):
    // repair it in place so every isolate converges on one secret.
    const repaired = await db.prepare(
      "UPDATE system_secrets SET value = ? WHERE key = ? AND " +
      "(value IS NULL OR length(value) < 32)")
      .bind(fresh, "quote_alias").run();
    if (repaired.meta && repaired.meta.changes === 1) {
      _aliasSecret = fresh;
      _aliasSecretByDb.set(db, _aliasSecret);
      return _aliasSecret;
    }
    const reread = await db.prepare(
      "SELECT value FROM system_secrets WHERE key = ?")
      .bind("quote_alias").first();
    if (reread && typeof reread.value === "string" &&
        reread.value.length >= 32) {
      _aliasSecret = reread.value;
      _aliasSecretByDb.set(db, _aliasSecret);
      return _aliasSecret;
    }
    _aliasSecret = fresh;
    return _aliasSecret;
  } catch (err) {
    // Never 503 the API over the alias key: fall back to a
    // per-isolate secret for THIS request only. It is deliberately
    // not cached, so the next request retries persisting instead of
    // this isolate issuing aliases no other isolate can resolve.
    console.error(JSON.stringify({ level: "error",
      message: "alias secret load failed, using ephemeral: " +
        String(err && err.message || err) }));
    _aliasSecret = fresh;
    return _aliasSecret;
  }
}
function anonQuoteId(rfqId, quoteId) {
  const s = String(_aliasSecret || "") + "\0" +
    String(rfqId || "") + "\0" + String(quoteId || "");
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return "quote-anon-" +
    (h2 >>> 0).toString(16).padStart(8, "0") +
    (h1 >>> 0).toString(16).padStart(8, "0");
}
function isAnonQuoteId(v) {
  return typeof v === "string" && /^quote-anon-[0-9a-f]{16}$/.test(v);
}
// Alias any real quote id riding a stored detail/payload object
// (notifications, webhook deliveries), including legacy rows.
function scrubQuoteIdsDetail(detail, rfqId) {
  if (!detail || typeof detail !== "object") return detail;
  if (Array.isArray(detail))
    return detail.map((v) => scrubQuoteIdsDetail(v, rfqId));
  const out = { ...detail };
  if (typeof out.quote_id === "string" && !isAnonQuoteId(out.quote_id))
    out.quote_id = anonQuoteId(rfqId, out.quote_id);
  if (typeof out.quote_version_key === "string" &&
      !out.quote_version_key.startsWith("quote-anon-")) {
    const [qid, ...rest] = out.quote_version_key.split(":");
    out.quote_version_key = anonQuoteId(rfqId, qid) +
      (rest.length ? ":" + rest.join(":") : "");
  }
  if (out.data && typeof out.data === "object")
    out.data = scrubQuoteIdsDetail(out.data, rfqId);
  return out;
}
// Award/approval quote lookup: real id (own/winner/back-compat) or
// the opaque alias from an anonymised view. An alias only ever
// resolves against quotes on this RFQ; another RFQ's alias is a 404.
async function resolveQuoteForAward(db, rfqId, presented) {
  const id = presented || "";
  const exact = await db.prepare(
    QUOTE_SELECT + " WHERE q.id = ? AND q.rfq_id = ?")
    .bind(id, rfqId).first();
  if (exact) return exact;
  if (!isAnonQuoteId(id)) return null;
  const rows = (await db.prepare(
    QUOTE_SELECT + " WHERE q.rfq_id = ? ORDER BY q.rowid")
    .bind(rfqId).all()).results;
  const matches = rows.filter((q) => anonQuoteId(rfqId, q.id) === id);
  return matches.length === 1 ? matches[0] : null;
}
// Viewer-aware approval view. `viewer === true` is the owner surface
// (full row, real quote id). Participant viewers (creator or the
// designated approver, identified by actor id) never receive the
// other party's participant id or the winning total: pre-award that
// pair would unmask the creator to the approver (and vice versa)
// and publish the exact award price before it binds. They get
// self-relative flags + the threshold the total exceeded instead;
// the creator already knows the total from their own quote list,
// and the approver only needs to confirm a large award, not price
// it. trade_id is creator-only (the approver is not a trade party).
function approvalView(row, viewer = null) {
  if (viewer === true) {
    return { id: row.id, rfq_id: row.rfq_id, quote_id: row.quote_id,
      requested_by: row.requested_by,
      approver_id: row.approver_id || null,
      approver_kind: row.approver_id ? "participant" : "owner",
      total_cents: row.total_cents,
      threshold_cents: row.threshold_cents, status: row.status,
      decided_by: row.decided_by || null,
      decided_at: row.decided_at || null, trade_id: row.trade_id || null,
      created_at: row.created_at, expires_at: row.expires_at };
  }
  const actor = typeof viewer === "string" ? viewer : null;
  return { id: row.id, rfq_id: row.rfq_id,
    quote_id: anonQuoteId(row.rfq_id, row.quote_id),
    requested_by_you: !!actor && row.requested_by === actor,
    approver_kind: row.approver_id ? "participant" : "owner",
    approver_is_you: !!actor && row.approver_id === actor,
    threshold_cents: row.threshold_cents, above_threshold: true,
    status: row.status,
    decided_by_you: !!actor && !!row.decided_by &&
      row.decided_by === actor,
    decided_at: row.decided_at || null,
    trade_id: actor && row.requested_by === actor
      ? row.trade_id || null : null,
    created_at: row.created_at, expires_at: row.expires_at };
}
// Lazy column migration for D1 databases created before core-gap columns
// existed; fresh databases get them from db/schema.sql. Once per isolate
// per DB binding (WeakSet), PRAGMA-checked, idempotent.
const _coreSchemaReady = new WeakSet();
let _ensureErrors = [];
// Idempotent cited-data top-up for already-bootstrapped databases:
// INSERT OR IGNORE dedupes on the cited unique index, runs once per
// isolate cold start, no reset needed. Mirrors db/schema.sql top-up.
const CITED_TOPUP_SQL = "INSERT OR IGNORE INTO market_observations (kind, source, source_url,\n  metric, gpu, configuration, condition, value_cents, value_low_cents,\n  value_high_cents, unit, observed_date, accessed_date, note) VALUES\n  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'median_ask', 'B300', '8-GPU server', 'new', 53500000, 47500000, 61300000, 'usd_per_node', '2026-12-23', '2026-12-26', 'Median public asking price, 11 listings read 2026-12-23; asks are not transaction prices'),\n  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'median_ask', 'B200', '8-GPU server', 'new', 47500000, 44400000, 50000000, 'usd_per_node', '2026-12-23', '2026-12-26', 'Median public asking price, 11 listings read 2026-12-23; asks are not transaction prices'),\n  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'median_ask', 'H200', '8-GPU server', 'new', 35100000, 33200000, 36200000, 'usd_per_node', '2026-12-23', '2026-12-26', 'Median public asking price, 5 listings read 2026-12-23; asks are not transaction prices'),\n  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'median_ask', 'RTX PRO 6000', '8-GPU server', 'new', 17640000, 12400000, 19080000, 'usd_per_node', '2026-12-23', '2026-12-26', 'Median public asking price, 7 listings read 2026-12-23; asks are not transaction prices'),\n  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'median_ask', 'A100', '8-GPU server 80GB', 'used', 6875000, 6750000, 7000000, 'usd_per_node', '2026-12-23', '2026-12-26', 'Median public asking price, 2 listings read 2026-12-23; asks are not transaction prices'),\n  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'MI300X', 'AMD Instinct MI300X 192GB', 'n/a', 365, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 6 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),\n  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'L40S', 'NVIDIA L40S 48GB', 'n/a', 167, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 19 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),\n  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'RTX 4090', 'NVIDIA RTX 4090 24GB', 'n/a', 69, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 3 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),\n  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'RTX 5090', 'NVIDIA RTX 5090 32GB', 'n/a', 115, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 3 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),\n  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'GH200', 'NVIDIA GH200 96GB', 'n/a', 252, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 5 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),\n  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'A100', 'NVIDIA A100 80GB PCIe', 'n/a', 478, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 3 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),\n  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'RTX PRO 6000', 'NVIDIA RTX PRO 6000 Blackwell 96GB', 'n/a', 450, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 7 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),\n  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'A40', 'NVIDIA A40 48GB', 'n/a', 186, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 3 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),\n  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'L4', 'NVIDIA L4 24GB', 'n/a', 102, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 8 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),\n  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'T4', 'NVIDIA T4 16GB', 'n/a', 105, NULL, NULL, 'usd_per_gpu_hour', '2026-12-26', '2026-12-26', 'Rental list-price market median, 3 providers, checked 2026-12-27 01:35 UTC; not a hardware value'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'H100', 'H100 NVL bare card', 'used', NULL, 2100000, 2300000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'H100', 'H100 PCIe bare card', 'used', NULL, 1600000, 2400000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'H100', 'H100 SXM bare card', 'used', NULL, 1000000, 1400000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'L40S', 'L40S PCIe bare card', 'used', NULL, 550000, 680000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'L4', 'L4 PCIe bare card', 'used', NULL, 210000, 240000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'A100', 'A100 SXM4 80GB bare card', 'used', NULL, 470000, 540000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'A100', 'A100 PCIe 40GB bare card', 'used', NULL, 420000, 500000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'MI210', 'AMD Instinct MI210 64GB bare card', 'used', NULL, 400000, 430000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'A40', 'A40 PCIe bare card', 'used', NULL, 370000, 390000, 'usd_per_gpu', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'B300', 'GB300 NVL72 rack', 'new', NULL, 800000000, 860000000, 'usd_per_rack', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'RTX PRO 6000', 'RTX PRO 6000 8-GPU server', 'new', NULL, 10000000, 15000000, 'usd_per_node', '2026-12-26', '2026-12-26', 'Latest appraisal/ballpark figure on source page accessed 2026-12-26; not a live quote');";

// Cited top-up 2026-12-27: 18 more observations (56 total), same
// idempotent pattern; mirrors db/schema.sql (docs/DATA_SOURCES.md).
const CITED_TOPUP2_SQL = "INSERT OR IGNORE INTO market_observations (kind, source, source_url,\n  metric, gpu, configuration, condition, value_cents, value_low_cents,\n  value_high_cents, unit, observed_date, accessed_date, note, is_sample,\n  asset_type) VALUES\n  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'RTX A6000', 'NVIDIA RTX A6000 48GB', 'n/a', 57, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Rental list-price market median, 5 providers, checked 2026-12-27 02:25 UTC; not a hardware value', 0, 'bare'),\n  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'RTX 4000 Ada', 'NVIDIA RTX 4000 Ada 20GB', 'n/a', 76, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Rental list-price market median, 3 providers, checked 2026-12-27 02:25 UTC; not a hardware value', 0, 'bare'),\n  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'RTX 6000 Ada', 'NVIDIA RTX 6000 Ada 48GB', 'n/a', 81, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Rental list-price market median, 5 providers, checked 2026-12-27 02:25 UTC; not a hardware value', 0, 'bare'),\n  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'L40', 'NVIDIA L40 48GB', 'n/a', 95, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Rental list-price market median, 5 providers, checked 2026-12-27 02:25 UTC; not a hardware value', 0, 'bare'),\n  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'A10', 'NVIDIA A10 24GB', 'n/a', 142, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Rental list-price market median, 5 providers, checked 2026-12-27 02:25 UTC; not a hardware value', 0, 'bare'),\n  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'A100', 'NVIDIA A100 40GB SXM4', 'n/a', 301, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Rental list-price market median, 6 providers, checked 2026-12-27 02:25 UTC; not a hardware value', 0, 'bare'),\n  ('cited', 'gpucompare.com', 'https://gpucompare.com/cheapest-gpu-cloud', 'rental_median', 'H100', 'NVIDIA H100 NVL 94GB', 'n/a', 328, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Rental list-price market median, 3 providers, checked 2026-12-27 02:25 UTC; not a hardware value', 0, 'bare'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'L40', 'L40 PCIe bare card', 'used', NULL, 300000, 430000, 'usd_per_gpu', '2026-12-27', '2026-12-27', 'Latest appraisal/ballpark figure on source page accessed 2026-12-27; not a live quote', 0, 'bare'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'A10', 'A10 PCIe bare card', 'used', NULL, 140000, 190000, 'usd_per_gpu', '2026-12-27', '2026-12-27', 'Latest appraisal/ballpark figure on source page accessed 2026-12-27; not a live quote', 0, 'bare'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'A30', 'A30 PCIe bare card', 'used', NULL, 170000, 190000, 'usd_per_gpu', '2026-12-27', '2026-12-27', 'Latest appraisal/ballpark figure on source page accessed 2026-12-27; not a live quote', 0, 'bare'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'MI100', 'AMD Instinct MI100 32GB bare card', 'used', NULL, 99000, 120000, 'usd_per_gpu', '2026-12-27', '2026-12-27', 'Latest appraisal/ballpark figure on source page accessed 2026-12-27; not a live quote', 0, 'bare'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'A100', 'A100 SXM4 40GB bare card', 'used', NULL, 170000, 200000, 'usd_per_gpu', '2026-12-27', '2026-12-27', 'Latest appraisal/ballpark figure on source page accessed 2026-12-27; not a live quote', 0, 'bare'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'T4', 'Tesla T4 bare card', 'used', NULL, 51000, 58000, 'usd_per_gpu', '2026-12-27', '2026-12-27', 'Latest appraisal/ballpark figure on source page accessed 2026-12-27; not a live quote', 0, 'bare'),\n  ('cited', 'American Compute', 'https://www.amcompute.com/appraisals', 'reference_value', 'V100', 'Tesla V100 PCIe 32GB bare card', 'used', NULL, 76000, 83000, 'usd_per_gpu', '2026-12-27', '2026-12-27', 'Latest appraisal/ballpark figure on source page accessed 2026-12-27; not a live quote', 0, 'bare'),\n  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'rental_low', 'B300', 'B300 in 8-GPU machine', 'n/a', 715, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Lowest live rent per GPU-hour at a cloud renting eight in one machine, as of 2026-12-27; rental list price, not a hardware value', 0, 'bare'),\n  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'rental_low', 'B200', 'B200 in 8-GPU machine', 'n/a', 587, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Lowest live rent per GPU-hour at a cloud renting eight in one machine, as of 2026-12-27; rental list price, not a hardware value', 0, 'bare'),\n  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'rental_low', 'H200', 'H200 in 8-GPU machine', 'n/a', 314, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Lowest live rent per GPU-hour at a cloud renting eight in one machine, as of 2026-12-27; rental list price, not a hardware value', 0, 'bare'),\n  ('cited', 'FastGPU', 'https://fastgpu.co/blog/buy-vs-rent-gpu-cluster-2027', 'rental_low', 'H100', 'H100 SXM in 8-GPU machine', 'n/a', 245, NULL, NULL, 'usd_per_gpu_hour', '2026-12-27', '2026-12-27', 'Lowest live rent per GPU-hour at a cloud renting eight in one machine, as of 2026-12-27; rental list price, not a hardware value', 0, 'bare')";
// Receipts DDL for databases bootstrapped before receipts existed;
// fresh databases get the same statements from db/schema.sql.
const RECEIPTS_DDL_SQL = [
  "CREATE TABLE IF NOT EXISTS receipts (\n    id                    TEXT PRIMARY KEY,\n    trade_id              TEXT NOT NULL REFERENCES trades(id),\n    receipt_kind          TEXT NOT NULL DEFAULT 'settlement'\n                          CHECK (receipt_kind IN ('settlement','correction')),\n    supersedes_receipt_id TEXT REFERENCES receipts(id),\n    correction_reason     TEXT,\n    gpu                   TEXT NOT NULL,\n    asset_type            TEXT NOT NULL DEFAULT 'node'\n                          CHECK (asset_type IN ('bare','node','rack')),\n    condition             TEXT NOT NULL,\n    configuration         TEXT NOT NULL,\n    unit_cents            INTEGER NOT NULL CHECK (unit_cents > 0),\n    quantity              INTEGER NOT NULL CHECK (quantity > 0),\n    total_cents           INTEGER NOT NULL CHECK (total_cents > 0),\n    unit                  TEXT NOT NULL,\n    is_sample             INTEGER NOT NULL DEFAULT 0,\n    settled_at            TEXT NOT NULL,\n    issued_at             TEXT NOT NULL,\n    payload_json          TEXT NOT NULL,\n    content_hash          TEXT NOT NULL UNIQUE,\n    CHECK ((receipt_kind = 'settlement' AND supersedes_receipt_id IS NULL)\n        OR (receipt_kind = 'correction'\n            AND supersedes_receipt_id IS NOT NULL))\n)",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_receipts_one_settlement_per_trade\n  ON receipts(trade_id) WHERE receipt_kind = 'settlement'",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_receipts_one_successor\n  ON receipts(supersedes_receipt_id) WHERE supersedes_receipt_id IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS idx_receipts_lane_settled\n  ON receipts(is_sample, gpu, asset_type, condition, settled_at)",
  "CREATE TRIGGER IF NOT EXISTS receipts_no_update\nBEFORE UPDATE ON receipts\nBEGIN SELECT RAISE(ABORT, 'receipts are immutable'); END",
  "CREATE TRIGGER IF NOT EXISTS receipts_no_delete\nBEFORE DELETE ON receipts\nBEGIN SELECT RAISE(ABORT, 'receipts are immutable'); END"
];
const MARK_WINDOW_DAYS = 90;
function receiptUnit(assetType) {
  return assetType === "bare" ? "usd_per_gpu"
    : assetType === "rack" ? "usd_per_rack" : "usd_per_node";
}
function laneCondition(rfq) {
  // Canonical condition term (NEW/REFURBISHED/USED/AS_IS):
  // condition_minimum is authoritative, legacy grade is the fallback.
  return conditionOf(rfq, "condition_minimum", "grade_minimum") ||
    "USED";
}
function laneConfiguration(rfq) {
  return rfq && rfq.asset_type === "rack" ? "NVL72 rack"
    : rfq && rfq.asset_type === "bare" ? "bare card" : "8-GPU node";
}
// Build one immutable receipt. content_hash = SHA-256 of the canonical
// JSON payload (every field below except the hash itself); payload_json
// stores that exact payload so anyone can recompute and verify.
// A correction is a new receipt superseding the current head; the
// original row is never edited (triggers abort UPDATE/DELETE).
async function buildReceipt({ tradeId, kind = "settlement", supersedes = null,
    reason = null, gpu, assetType = "node", condition, configuration,
    unitCents, quantity, totalCents = null, isSample = 0, settledAt, issuedAt }) {
  const id = kind === "settlement" ? "rcpt-" + tradeId
    : "rcpt-corr-" + (await sha256Hex(
        tradeId + "|" + supersedes + "|" + issuedAt)).slice(0, 24);
  const payload = {
    receipt_id: id, trade_id: tradeId, receipt_kind: kind,
    supersedes_receipt_id: supersedes, correction_reason: reason,
    gpu, asset_type: assetType, condition, configuration,
    unit_cents: unitCents, quantity,
    total_cents: totalCents ?? unitCents * quantity, unit: receiptUnit(assetType),
    is_sample: isSample ? 1 : 0, settled_at: settledAt,
    issued_at: issuedAt,
  };
  const payloadJson = canonical(payload);
  return { ...payload, payload_json: payloadJson,
    content_hash: await sha256Hex(payloadJson) };
}
function receiptInsertStmtGated(db, r, gateSql, gateBinds = []) {
  return db.prepare(
    "INSERT INTO receipts (id, trade_id, receipt_kind, " +
    "supersedes_receipt_id, correction_reason, gpu, asset_type, " +
    "condition, configuration, unit_cents, quantity, total_cents, " +
    "unit, is_sample, settled_at, issued_at, payload_json, " +
    "content_hash) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE " +
    gateSql)
    .bind(r.receipt_id, r.trade_id, r.receipt_kind,
      r.supersedes_receipt_id, r.correction_reason, r.gpu, r.asset_type,
      r.condition, r.configuration, r.unit_cents, r.quantity,
      r.total_cents, r.unit, r.is_sample, r.settled_at, r.issued_at,
      r.payload_json, r.content_hash, ...gateBinds);
}
function receiptInsertStmt(db, r, orIgnore = false) {
  return db.prepare(
    "INSERT " + (orIgnore ? "OR IGNORE " : "") + "INTO receipts (id, " +
    "trade_id, receipt_kind, supersedes_receipt_id, correction_reason, " +
    "gpu, asset_type, condition, configuration, unit_cents, quantity, " +
    "total_cents, unit, is_sample, settled_at, issued_at, payload_json, " +
    "content_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(r.receipt_id, r.trade_id, r.receipt_kind,
      r.supersedes_receipt_id, r.correction_reason, r.gpu, r.asset_type,
      r.condition, r.configuration, r.unit_cents, r.quantity,
      r.total_cents, r.unit, r.is_sample, r.settled_at, r.issued_at,
      r.payload_json, r.content_hash);
}
function receiptView(r) {
  if (!r) return null;
  return {
    receipt_id: r.id || r.receipt_id, trade_id: r.trade_id,
    receipt_kind: r.receipt_kind,
    supersedes_receipt_id: r.supersedes_receipt_id || null,
    correction_reason: r.correction_reason || null,
    gpu: r.gpu, asset_type: r.asset_type,
    condition: marketCondition(r.condition),
    configuration: r.configuration, unit_cents: r.unit_cents,
    quantity: r.quantity, total_cents: r.total_cents, unit: r.unit,
    sample: !!r.is_sample, settled_at: r.settled_at,
    issued_at: r.issued_at, content_hash: r.content_hash,
  };
}
// Chain head per trade: the receipt no correction supersedes yet.
const RECEIPT_HEAD_WHERE =
  "NOT EXISTS (SELECT 1 FROM receipts c " +
  "WHERE c.supersedes_receipt_id = receipts.id)";
// Backfill receipts for trades settled before receipts existed, so the
// mark does not lose them. Deterministic id/hash; INSERT OR IGNORE and
// the one-settlement-per-trade index make reruns no-ops.
async function backfillReceipts(db) {
  const rows = (await db.prepare(
    "SELECT t.id AS trade_id, t.unit_cents, t.quantity, t.settled_at, " +
    "t.created_at, r.gpu, r.asset_type, r.grade_minimum, " +
    "r.condition_minimum, r.is_sample, r.catalog_sku, q.condition AS q_condition, q.grade AS q_grade " +
    "FROM trades t LEFT JOIN rfqs r ON r.id = t.rfq_id LEFT JOIN quotes q ON q.id=t.quote_id " +
    "WHERE t.status = 'settled' AND NOT EXISTS (SELECT 1 FROM receipts " +
    "WHERE receipts.trade_id = t.id AND receipt_kind = 'settlement')")
    .all()).results;
  const stmts = [];
  for (const t of rows) {
    const settledAt = t.settled_at || t.created_at;
    const rfq = { gpu: t.gpu, asset_type: t.asset_type,
      grade_minimum: t.grade_minimum,
      condition_minimum: t.condition_minimum };
    const receipt = await buildReceipt({
      tradeId: t.trade_id, gpu: t.gpu || "H100",
      assetType: t.asset_type || "node", condition: conditionOf({condition:t.q_condition,grade:t.q_grade},"condition","grade") || laneCondition(rfq),
      configuration: t.catalog_sku || laneConfiguration(rfq), unitCents: t.unit_cents,
      quantity: t.quantity, isSample: t.is_sample ? 1 : 0,
      settledAt, issuedAt: settledAt });
    stmts.push(receiptInsertStmt(db, receipt, true));
  }
  if (stmts.length) await db.batch(stmts);
}
// Quantity-weighted quantile (lower): sort by unit price, walk
// cumulative quantity to the first row reaching q * total quantity.
// q=0.5 is the volume-weighted median mark; q=0.25/0.75 give the IQR.
function weightedQuantileCents(sortedRows, q) {
  const totalQty = sortedRows.reduce((a, r) => a + r.quantity, 0);
  const threshold = q * totalQty;
  let cum = 0;
  for (const r of sortedRows) {
    cum += r.quantity;
    if (cum >= threshold) return r.unit_cents;
  }
  return sortedRows[sortedRows.length - 1].unit_cents;
}
// Expanded Sample board top-up (24 labelled Sample RFQs, rfq-sample-3..26)
// for already-bootstrapped databases; INSERT OR IGNORE on unique ids,
// mirrors db/schema.sql. Prices anchored to cited observations; these
// are Sample requests, not real online RFQs.
const SAMPLE_RFQS_TOPUP_SQL = "INSERT OR IGNORE INTO rfqs (id, buyer_id, side, gpu, quantity, grade_minimum,\n  warranty_min_months, max_lead_days, delivery_city, delivery_state,\n  delivery_country, delivery_region, delivery_street, status, is_sample,\n  created_at, quote_deadline_at, asset_type, catalog_sku) VALUES\n  ('rfq-sample-3', 'buyer-1', 'buy', 'H100', 2, 'C', 12, 45, 'Austin', 'TX', 'US', NULL, '103 Sample Market Way', 'open', 1, '2026-12-26T02:00:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'h100-sxm5-node-8'),\n  ('rfq-sample-4', 'buyer-1', 'buy', 'H200', 4, 'B', 12, 60, 'Ashburn', 'VA', 'US', NULL, '104 Sample Market Way', 'open', 1, '2026-12-26T02:01:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'h200-sxm5-node-8'),\n  ('rfq-sample-5', 'dealer-a', 'sell', 'B200', 8, 'A', 24, 90, 'Hong Kong', 'HK', 'HK', 'Hong Kong', '105 Sample Market Way', 'open', 1, '2026-12-26T02:02:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'b200-sxm6-node-8'),\n  ('rfq-sample-6', 'buyer-1', 'buy', 'B300', 1, 'A', 24, 90, 'Singapore', 'SG', 'SG', 'Singapore', '106 Sample Market Way', 'open', 1, '2026-12-26T02:03:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'b300-sxm6-node-8'),\n  ('rfq-sample-7', 'buyer-1', 'buy', 'A100', 16, 'C', 6, 30, 'Frankfurt', 'DE', 'DE', 'Hesse', '107 Sample Market Way', 'open', 1, '2026-12-26T02:04:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'a100-80gb-node-8'),\n  ('rfq-sample-8', 'dealer-b', 'sell', 'MI300X', 4, 'B', 12, 45, 'Mumbai', 'IN', 'IN', 'Maharashtra', '108 Sample Market Way', 'open', 1, '2026-12-26T02:05:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'mi300x-node-8'),\n  ('rfq-sample-9', 'buyer-1', 'buy', 'GAUDI3', 8, 'B', 12, 45, 'Dallas', 'TX', 'US', NULL, '109 Sample Market Way', 'open', 1, '2026-12-26T02:06:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'gaudi-3-node-8'),\n  ('rfq-sample-10', 'buyer-1', 'buy', 'H100', 6, 'B', 12, 30, 'Phoenix', 'AZ', 'US', NULL, '110 Sample Market Way', 'open', 1, '2026-12-26T02:07:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'h100-sxm5-node-8'),\n  ('rfq-sample-11', 'dealer-c', 'sell', 'B200', 2, 'A', 24, 60, 'Hong Kong', 'HK', 'HK', 'Hong Kong', '111 Sample Market Way', 'open', 1, '2026-12-26T02:08:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'b200-sxm6-node-8'),\n  ('rfq-sample-12', 'buyer-1', 'buy', 'H200', 4, 'C', 6, 45, 'Singapore', 'SG', 'SG', 'Singapore', '112 Sample Market Way', 'open', 1, '2026-12-26T02:09:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'h200-sxm5-node-8'),\n  ('rfq-sample-13', 'buyer-1', 'buy', 'A100', 12, 'C', 6, 30, 'Berlin', 'DE', 'DE', 'Berlin', '113 Sample Market Way', 'open', 1, '2026-12-26T02:10:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'a100-80gb-node-8'),\n  ('rfq-sample-14', 'dealer-a', 'sell', 'B300', 1, 'A', 24, 90, 'Bengaluru', 'IN', 'IN', 'Karnataka', '114 Sample Market Way', 'open', 1, '2026-12-26T02:11:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'b300-sxm6-node-8'),\n  ('rfq-sample-15', 'buyer-1', 'buy', 'MI300X', 4, 'B', 12, 45, 'Chicago', 'IL', 'US', NULL, '115 Sample Market Way', 'open', 1, '2026-12-26T02:12:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'mi300x-node-8'),\n  ('rfq-sample-16', 'buyer-1', 'buy', 'H100', 8, 'C', 12, 30, 'Denver', 'CO', 'US', NULL, '116 Sample Market Way', 'open', 1, '2026-12-26T02:13:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'h100-sxm5-node-8'),\n  ('rfq-sample-17', 'dealer-b', 'sell', 'GAUDI3', 6, 'B', 6, 45, 'Hong Kong', 'HK', 'HK', 'Hong Kong', '117 Sample Market Way', 'open', 1, '2026-12-26T02:14:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'gaudi-3-node-8'),\n  ('rfq-sample-18', 'buyer-1', 'buy', 'B200', 2, 'A', 24, 60, 'Singapore', 'SG', 'SG', 'Singapore', '118 Sample Market Way', 'open', 1, '2026-12-26T02:15:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'b200-sxm6-node-8'),\n  ('rfq-sample-19', 'buyer-1', 'buy', 'H200', 4, 'B', 12, 45, 'Munich', 'DE', 'DE', 'Bavaria', '119 Sample Market Way', 'open', 1, '2026-12-26T02:16:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'h200-sxm5-node-8'),\n  ('rfq-sample-20', 'dealer-c', 'sell', 'A100', 10, 'C', 6, 30, 'Hyderabad', 'IN', 'IN', 'Telangana', '120 Sample Market Way', 'open', 1, '2026-12-26T02:17:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'a100-80gb-node-8'),\n  ('rfq-sample-21', 'buyer-1', 'buy', 'B300', 1, 'A', 24, 120, 'Ashburn', 'VA', 'US', NULL, '121 Sample Market Way', 'open', 1, '2026-12-26T02:18:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'rack', 'gb300-nvl72-rack'),\n  ('rfq-sample-22', 'buyer-1', 'buy', 'H100', 4, 'B', 12, 45, 'Austin', 'TX', 'US', NULL, '122 Sample Market Way', 'open', 1, '2026-12-26T02:19:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'h100-sxm5-node-8'),\n  ('rfq-sample-23', 'dealer-a', 'sell', 'MI300X', 8, 'B', 12, 45, 'Singapore', 'SG', 'SG', 'Singapore', '123 Sample Market Way', 'open', 1, '2026-12-26T02:20:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'mi300x-node-8'),\n  ('rfq-sample-24', 'buyer-1', 'buy', 'B200', 2, 'A', 24, 60, 'Frankfurt', 'DE', 'DE', 'Hesse', '124 Sample Market Way', 'open', 1, '2026-12-26T02:21:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'b200-sxm6-node-8'),\n  ('rfq-sample-25', 'buyer-1', 'buy', 'GAUDI3', 6, 'C', 6, 30, 'Mumbai', 'IN', 'IN', 'Maharashtra', '125 Sample Market Way', 'open', 1, '2026-12-26T02:22:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'gaudi-3-node-8'),\n  ('rfq-sample-26', 'dealer-b', 'sell', 'H200', 4, 'B', 12, 45, 'Seattle', 'WA', 'US', NULL, '126 Sample Market Way', 'open', 1, '2026-12-26T02:23:00.000Z', strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours'), 'node', 'h200-sxm5-node-8');";
const SAMPLE_QUOTES_TOPUP_SQL = "INSERT OR IGNORE INTO quotes (id, rfq_id, dealer_id, unit_cents,\n  shipping_cents, grade, lead_days, warranty_months, status, is_sample,\n  created_at, expires_at) VALUES\n  ('quote-sample-3-a', 'rfq-sample-3', 'dealer-a', 19200000, 0, 'C', 75, 12, 'submitted', 1, '2026-12-26T03:00:00.000Z', NULL),\n  ('quote-sample-3-b', 'rfq-sample-3', 'dealer-b', 20000000, 250000, 'C', 37, 12, 'submitted', 1, '2026-12-26T03:00:00.000Z', NULL),\n  ('quote-sample-3-c', 'rfq-sample-3', 'dealer-c', 20700000, 500000, 'A', 44, 18, 'submitted', 1, '2026-12-26T03:00:00.000Z', NULL),\n  ('quote-sample-4-a', 'rfq-sample-4', 'dealer-a', 33900000, 0, 'B', 45, 0, 'submitted', 1, '2026-12-26T03:01:00.000Z', NULL),\n  ('quote-sample-4-b', 'rfq-sample-4', 'dealer-b', 35200000, 250000, 'B', 52, 12, 'submitted', 1, '2026-12-26T03:01:00.000Z', NULL),\n  ('quote-sample-4-c', 'rfq-sample-4', 'dealer-c', 36500000, 500000, 'A', 59, 18, 'submitted', 1, '2026-12-26T03:01:00.000Z', NULL),\n  ('quote-sample-5-b', 'rfq-sample-5', 'dealer-b', 45100000, 0, 'A', 120, 24, 'submitted', 1, '2026-12-26T03:02:00.000Z', NULL),\n  ('quote-sample-5-c', 'rfq-sample-5', 'dealer-c', 47000000, 250000, 'A', 82, 24, 'submitted', 1, '2026-12-26T03:02:00.000Z', NULL),\n  ('quote-sample-6-a', 'rfq-sample-6', 'dealer-a', 50900000, 0, 'A', 75, 0, 'submitted', 1, '2026-12-26T03:03:00.000Z', NULL),\n  ('quote-sample-6-b', 'rfq-sample-6', 'dealer-b', 53000000, 250000, 'A', 82, 24, 'submitted', 1, '2026-12-26T03:03:00.000Z', NULL),\n  ('quote-sample-7-a', 'rfq-sample-7', 'dealer-a', 8500000, 0, 'C', 60, 6, 'submitted', 1, '2026-12-26T03:04:00.000Z', NULL),\n  ('quote-sample-7-b', 'rfq-sample-7', 'dealer-b', 8900000, 250000, 'C', 22, 6, 'submitted', 1, '2026-12-26T03:04:00.000Z', NULL),\n  ('quote-sample-7-c', 'rfq-sample-7', 'dealer-c', 9200000, 500000, 'A', 29, 12, 'submitted', 1, '2026-12-26T03:04:00.000Z', NULL),\n  ('quote-sample-8-a', 'rfq-sample-8', 'dealer-a', 15000000, 0, 'B', 30, 0, 'submitted', 1, '2026-12-26T03:05:00.000Z', NULL),\n  ('quote-sample-8-c', 'rfq-sample-8', 'dealer-c', 15700000, 250000, 'B', 37, 12, 'submitted', 1, '2026-12-26T03:05:00.000Z', NULL),\n  ('quote-sample-9-a', 'rfq-sample-9', 'dealer-a', 8900000, 0, 'B', 75, 12, 'submitted', 1, '2026-12-26T03:06:00.000Z', NULL),\n  ('quote-sample-9-b', 'rfq-sample-9', 'dealer-b', 9300000, 250000, 'B', 37, 12, 'submitted', 1, '2026-12-26T03:06:00.000Z', NULL),\n  ('quote-sample-9-c', 'rfq-sample-9', 'dealer-c', 9600000, 500000, 'A', 44, 18, 'submitted', 1, '2026-12-26T03:06:00.000Z', NULL),\n  ('quote-sample-10-a', 'rfq-sample-10', 'dealer-a', 20400000, 0, 'B', 15, 0, 'submitted', 1, '2026-12-26T03:07:00.000Z', NULL),\n  ('quote-sample-10-b', 'rfq-sample-10', 'dealer-b', 21200000, 250000, 'B', 22, 12, 'submitted', 1, '2026-12-26T03:07:00.000Z', NULL),\n  ('quote-sample-11-a', 'rfq-sample-11', 'dealer-a', 46100000, 0, 'A', 90, 24, 'submitted', 1, '2026-12-26T03:08:00.000Z', NULL),\n  ('quote-sample-11-b', 'rfq-sample-11', 'dealer-b', 48000000, 250000, 'A', 52, 24, 'submitted', 1, '2026-12-26T03:08:00.000Z', NULL),\n  ('quote-sample-12-a', 'rfq-sample-12', 'dealer-a', 32500000, 0, 'C', 30, 0, 'submitted', 1, '2026-12-26T03:09:00.000Z', NULL),\n  ('quote-sample-12-b', 'rfq-sample-12', 'dealer-b', 33800000, 250000, 'C', 37, 6, 'submitted', 1, '2026-12-26T03:09:00.000Z', NULL),\n  ('quote-sample-12-c', 'rfq-sample-12', 'dealer-c', 35000000, 500000, 'A', 44, 12, 'submitted', 1, '2026-12-26T03:09:00.000Z', NULL),\n  ('quote-sample-13-a', 'rfq-sample-13', 'dealer-a', 7000000, 0, 'C', 60, 6, 'submitted', 1, '2026-12-26T03:10:00.000Z', NULL),\n  ('quote-sample-13-b', 'rfq-sample-13', 'dealer-b', 7300000, 250000, 'C', 22, 6, 'submitted', 1, '2026-12-26T03:10:00.000Z', NULL),\n  ('quote-sample-13-c', 'rfq-sample-13', 'dealer-c', 7500000, 500000, 'A', 29, 12, 'submitted', 1, '2026-12-26T03:10:00.000Z', NULL),\n  ('quote-sample-14-b', 'rfq-sample-14', 'dealer-b', 51900000, 0, 'A', 75, 0, 'submitted', 1, '2026-12-26T03:11:00.000Z', NULL),\n  ('quote-sample-14-c', 'rfq-sample-14', 'dealer-c', 54000000, 250000, 'A', 82, 24, 'submitted', 1, '2026-12-26T03:11:00.000Z', NULL),\n  ('quote-sample-15-a', 'rfq-sample-15', 'dealer-a', 14400000, 0, 'B', 75, 12, 'submitted', 1, '2026-12-26T03:12:00.000Z', NULL),\n  ('quote-sample-15-b', 'rfq-sample-15', 'dealer-b', 14900000, 250000, 'B', 37, 12, 'submitted', 1, '2026-12-26T03:12:00.000Z', NULL),\n  ('quote-sample-15-c', 'rfq-sample-15', 'dealer-c', 15500000, 500000, 'A', 44, 18, 'submitted', 1, '2026-12-26T03:12:00.000Z', NULL),\n  ('quote-sample-16-a', 'rfq-sample-16', 'dealer-a', 18600000, 0, 'C', 15, 0, 'submitted', 1, '2026-12-26T03:13:00.000Z', NULL),\n  ('quote-sample-16-b', 'rfq-sample-16', 'dealer-b', 19400000, 250000, 'C', 22, 12, 'submitted', 1, '2026-12-26T03:13:00.000Z', NULL),\n  ('quote-sample-16-c', 'rfq-sample-16', 'dealer-c', 20100000, 500000, 'A', 29, 18, 'submitted', 1, '2026-12-26T03:13:00.000Z', NULL),\n  ('quote-sample-17-a', 'rfq-sample-17', 'dealer-a', 8300000, 0, 'B', 75, 6, 'submitted', 1, '2026-12-26T03:14:00.000Z', NULL),\n  ('quote-sample-17-c', 'rfq-sample-17', 'dealer-c', 8700000, 250000, 'B', 37, 6, 'submitted', 1, '2026-12-26T03:14:00.000Z', NULL),\n  ('quote-sample-18-a', 'rfq-sample-18', 'dealer-a', 43800000, 0, 'A', 45, 0, 'submitted', 1, '2026-12-26T03:15:00.000Z', NULL),\n  ('quote-sample-18-b', 'rfq-sample-18', 'dealer-b', 45700000, 250000, 'A', 52, 24, 'submitted', 1, '2026-12-26T03:15:00.000Z', NULL),\n  ('quote-sample-19-a', 'rfq-sample-19', 'dealer-a', 34000000, 0, 'B', 75, 12, 'submitted', 1, '2026-12-26T03:16:00.000Z', NULL),\n  ('quote-sample-19-b', 'rfq-sample-19', 'dealer-b', 35500000, 250000, 'B', 37, 12, 'submitted', 1, '2026-12-26T03:16:00.000Z', NULL),\n  ('quote-sample-19-c', 'rfq-sample-19', 'dealer-c', 36700000, 500000, 'A', 44, 18, 'submitted', 1, '2026-12-26T03:16:00.000Z', NULL),\n  ('quote-sample-20-a', 'rfq-sample-20', 'dealer-a', 9200000, 0, 'C', 15, 0, 'submitted', 1, '2026-12-26T03:17:00.000Z', NULL),\n  ('quote-sample-20-b', 'rfq-sample-20', 'dealer-b', 9600000, 250000, 'C', 22, 6, 'submitted', 1, '2026-12-26T03:17:00.000Z', NULL),\n  ('quote-sample-21-a', 'rfq-sample-21', 'dealer-a', 805100000, 2500000, 'A', 150, 24, 'submitted', 1, '2026-12-26T03:18:00.000Z', NULL),\n  ('quote-sample-21-b', 'rfq-sample-21', 'dealer-b', 838300000, 2500000, 'A', 112, 24, 'submitted', 1, '2026-12-26T03:18:00.000Z', NULL),\n  ('quote-sample-21-c', 'rfq-sample-21', 'dealer-c', 867400000, 2500000, 'A', 119, 30, 'submitted', 1, '2026-12-26T03:18:00.000Z', NULL),\n  ('quote-sample-22-a', 'rfq-sample-22', 'dealer-a', 19900000, 0, 'B', 30, 0, 'submitted', 1, '2026-12-26T03:19:00.000Z', NULL),\n  ('quote-sample-22-b', 'rfq-sample-22', 'dealer-b', 20700000, 250000, 'B', 37, 12, 'submitted', 1, '2026-12-26T03:19:00.000Z', NULL),\n  ('quote-sample-23-b', 'rfq-sample-23', 'dealer-b', 15700000, 0, 'B', 75, 12, 'submitted', 1, '2026-12-26T03:20:00.000Z', NULL),\n  ('quote-sample-23-c', 'rfq-sample-23', 'dealer-c', 16400000, 250000, 'B', 37, 12, 'submitted', 1, '2026-12-26T03:20:00.000Z', NULL),\n  ('quote-sample-24-a', 'rfq-sample-24', 'dealer-a', 45400000, 0, 'A', 45, 0, 'submitted', 1, '2026-12-26T03:21:00.000Z', NULL),\n  ('quote-sample-24-b', 'rfq-sample-24', 'dealer-b', 47300000, 250000, 'A', 52, 24, 'submitted', 1, '2026-12-26T03:21:00.000Z', NULL),\n  ('quote-sample-24-c', 'rfq-sample-24', 'dealer-c', 48900000, 500000, 'A', 59, 30, 'submitted', 1, '2026-12-26T03:21:00.000Z', NULL),\n  ('quote-sample-25-a', 'rfq-sample-25', 'dealer-a', 9500000, 0, 'C', 60, 6, 'submitted', 1, '2026-12-26T03:22:00.000Z', NULL),\n  ('quote-sample-25-b', 'rfq-sample-25', 'dealer-b', 9900000, 250000, 'C', 22, 6, 'submitted', 1, '2026-12-26T03:22:00.000Z', NULL),\n  ('quote-sample-25-c', 'rfq-sample-25', 'dealer-c', 10200000, 500000, 'A', 29, 12, 'submitted', 1, '2026-12-26T03:22:00.000Z', NULL),\n  ('quote-sample-26-a', 'rfq-sample-26', 'dealer-a', 33200000, 0, 'B', 30, 0, 'submitted', 1, '2026-12-26T03:23:00.000Z', NULL),\n  ('quote-sample-26-c', 'rfq-sample-26', 'dealer-c', 34500000, 250000, 'B', 37, 12, 'submitted', 1, '2026-12-26T03:23:00.000Z', NULL);";

// Multi-party Sample distribution (mirrors db/schema.sql): 3 buyers +
// 5 dealers with different data; invite subsets per request. Idempotent;
// guarded so an awarded Sample trade is never rewritten.
const SAMPLE_DISTRIBUTION_SQL = [
 "INSERT OR IGNORE INTO participants (id, name, role, kyb_status, joined_at) VALUES\n  ('buyer-2','Helios Compute','buyer','verified','2026-11-03T00:00:00.000Z'),\n  ('buyer-3','Vertex Labs','buyer','verified','2026-11-04T00:00:00.000Z'),\n  ('dealer-d','Ironpeak Trading','dealer','verified','2026-11-20T00:00:00.000Z'),\n  ('dealer-e','Solstice Compute','dealer','verified','2026-11-24T00:00:00.000Z');",
 "UPDATE participants SET name = CASE id WHEN 'buyer-2' THEN 'Helios Compute' WHEN 'buyer-3' THEN 'Vertex Labs' ELSE name END WHERE id IN ('buyer-2','buyer-3') AND name LIKE 'Sample Buyer%';",
 "UPDATE participants SET name = CASE id WHEN 'dealer-a' THEN 'Apex Silicon' WHEN 'dealer-b' THEN 'Meridian Hardware' WHEN 'dealer-c' THEN 'Cobalt Systems' WHEN 'dealer-d' THEN 'Ironpeak Trading' WHEN 'dealer-e' THEN 'Solstice Compute' ELSE name END WHERE id IN ('dealer-a','dealer-b','dealer-c','dealer-d','dealer-e') AND name LIKE 'Dealer %';",
 "UPDATE rfqs SET buyer_id = CASE id WHEN 'rfq-sample-1' THEN 'buyer-1' WHEN 'rfq-sample-sell-1' THEN 'dealer-a' WHEN 'rfq-sample-3' THEN 'buyer-2' WHEN 'rfq-sample-4' THEN 'buyer-3' WHEN 'rfq-sample-5' THEN 'dealer-d' WHEN 'rfq-sample-6' THEN 'buyer-1' WHEN 'rfq-sample-7' THEN 'buyer-2' WHEN 'rfq-sample-8' THEN 'dealer-b' WHEN 'rfq-sample-9' THEN 'buyer-3' WHEN 'rfq-sample-10' THEN 'buyer-1' WHEN 'rfq-sample-11' THEN 'dealer-c' WHEN 'rfq-sample-12' THEN 'buyer-2' WHEN 'rfq-sample-13' THEN 'buyer-3' WHEN 'rfq-sample-14' THEN 'dealer-e' WHEN 'rfq-sample-15' THEN 'buyer-1' WHEN 'rfq-sample-16' THEN 'buyer-2' WHEN 'rfq-sample-17' THEN 'dealer-d' WHEN 'rfq-sample-18' THEN 'buyer-3' WHEN 'rfq-sample-19' THEN 'buyer-1' WHEN 'rfq-sample-20' THEN 'dealer-c' WHEN 'rfq-sample-21' THEN 'buyer-2' WHEN 'rfq-sample-22' THEN 'buyer-3' WHEN 'rfq-sample-23' THEN 'dealer-a' WHEN 'rfq-sample-24' THEN 'buyer-1' WHEN 'rfq-sample-25' THEN 'buyer-2' WHEN 'rfq-sample-26' THEN 'dealer-e' ELSE buyer_id END,\n  invited_dealers = CASE id WHEN 'rfq-sample-1' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-c\"]' WHEN 'rfq-sample-sell-1' THEN '[\"dealer-b\", \"dealer-c\", \"dealer-d\", \"buyer-1\", \"buyer-2\"]' WHEN 'rfq-sample-3' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-c\", \"dealer-d\"]' WHEN 'rfq-sample-4' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-c\", \"dealer-e\"]' WHEN 'rfq-sample-5' THEN '[\"dealer-b\", \"dealer-c\", \"dealer-e\", \"buyer-2\", \"buyer-3\"]' WHEN 'rfq-sample-6' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-e\"]' WHEN 'rfq-sample-7' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-c\"]' WHEN 'rfq-sample-8' THEN '[\"dealer-a\", \"dealer-c\", \"dealer-d\", \"buyer-1\"]' WHEN 'rfq-sample-9' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-c\", \"dealer-d\", \"dealer-e\"]' WHEN 'rfq-sample-10' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-d\"]' WHEN 'rfq-sample-11' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-e\", \"buyer-3\"]' WHEN 'rfq-sample-12' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-c\", \"dealer-e\"]' WHEN 'rfq-sample-13' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-c\"]' WHEN 'rfq-sample-14' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-c\", \"buyer-1\"]' WHEN 'rfq-sample-15' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-c\", \"dealer-d\"]' WHEN 'rfq-sample-16' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-c\", \"dealer-d\", \"dealer-e\"]' WHEN 'rfq-sample-17' THEN '[\"dealer-a\", \"dealer-c\", \"dealer-e\", \"buyer-2\"]' WHEN 'rfq-sample-18' THEN '[\"dealer-a\", \"dealer-b\"]' WHEN 'rfq-sample-19' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-c\", \"dealer-e\"]' WHEN 'rfq-sample-20' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-d\", \"buyer-1\"]' WHEN 'rfq-sample-21' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-c\"]' WHEN 'rfq-sample-22' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-e\"]' WHEN 'rfq-sample-23' THEN '[\"dealer-b\", \"dealer-c\", \"dealer-d\", \"buyer-3\"]' WHEN 'rfq-sample-24' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-c\", \"dealer-d\"]' WHEN 'rfq-sample-25' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-c\", \"dealer-e\"]' WHEN 'rfq-sample-26' THEN '[\"dealer-a\", \"dealer-b\", \"dealer-c\", \"buyer-2\"]' ELSE invited_dealers END\nWHERE is_sample = 1 AND status = 'open' AND id IN ('rfq-sample-1','rfq-sample-sell-1','rfq-sample-3','rfq-sample-4','rfq-sample-5','rfq-sample-6','rfq-sample-7','rfq-sample-8','rfq-sample-9','rfq-sample-10','rfq-sample-11','rfq-sample-12','rfq-sample-13','rfq-sample-14','rfq-sample-15','rfq-sample-16','rfq-sample-17','rfq-sample-18','rfq-sample-19','rfq-sample-20','rfq-sample-21','rfq-sample-22','rfq-sample-23','rfq-sample-24','rfq-sample-25','rfq-sample-26')\n  AND NOT EXISTS (SELECT 1 FROM trades t WHERE t.rfq_id = rfqs.id);",
 "INSERT OR IGNORE INTO quotes (id, rfq_id, dealer_id, unit_cents,\n  shipping_cents, grade, lead_days, warranty_months, status, is_sample,\n  created_at, expires_at)\nWITH v(id, rfq_id, dealer_id, unit_cents, shipping_cents, grade,\n  lead_days, warranty_months, status, is_sample, created_at,\n  expires_at) AS (VALUES\n  ('quote-sample-sell-d','rfq-sample-sell-1','dealer-d',9350000,0,'B',18,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-3-d','rfq-sample-3','dealer-d',20400000,250000,'C',40,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-4-e','rfq-sample-4','dealer-e',35800000,250000,'B',55,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-5-e','rfq-sample-5','dealer-e',46500000,250000,'A',85,24,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-6-e','rfq-sample-6','dealer-e',53800000,250000,'A',85,24,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-8-d','rfq-sample-8','dealer-d',15400000,250000,'B',40,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-9-d','rfq-sample-9','dealer-d',9450000,250000,'B',40,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-10-d','rfq-sample-10','dealer-d',20800000,250000,'B',25,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-11-e','rfq-sample-11','dealer-e',47200000,250000,'A',55,24,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-12-e','rfq-sample-12','dealer-e',34400000,250000,'C',40,6,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-14-a','rfq-sample-14','dealer-a',52500000,0,'A',80,0,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-15-d','rfq-sample-15','dealer-d',15200000,250000,'B',40,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-16-d','rfq-sample-16','dealer-d',19800000,250000,'C',25,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-16-e','rfq-sample-16','dealer-e',20400000,500000,'B',28,18,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-17-e','rfq-sample-17','dealer-e',8550000,250000,'B',40,6,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-19-e','rfq-sample-19','dealer-e',36100000,250000,'B',40,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-20-d','rfq-sample-20','dealer-d',9400000,250000,'C',25,6,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-22-e','rfq-sample-22','dealer-e',21100000,250000,'B',40,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-23-d','rfq-sample-23','dealer-d',16100000,250000,'B',40,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-24-d','rfq-sample-24','dealer-d',48100000,250000,'A',55,24,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-25-e','rfq-sample-25','dealer-e',10050000,250000,'C',25,6,'submitted',1,'2026-12-26T03:30:00.000Z',NULL),\n  ('quote-sample-26-b','rfq-sample-26','dealer-b',33900000,250000,'B',40,12,'submitted',1,'2026-12-26T03:30:00.000Z',NULL))\nSELECT * FROM v\nWHERE EXISTS (SELECT 1 FROM rfqs r WHERE r.id = v.rfq_id\n  AND r.status = 'open');",
 "INSERT INTO audit_events (rfq_id, entity_type, entity_id, actor_id,\n  event, detail_json, created_at)\nSELECT r.id, 'rfq', r.id, r.buyer_id, 'rfq_created',\n  json_object('gpu', r.gpu, 'quantity', r.quantity, 'side', r.side,\n    'sample', json('true')), r.created_at FROM rfqs r\nWHERE r.is_sample = 1 AND NOT EXISTS (SELECT 1 FROM audit_events a\n  WHERE a.rfq_id = r.id AND a.event = 'rfq_created');",
 "INSERT INTO notifications (recipient_id, event_type, rfq_id,\n  detail_json, created_at, channel, status)\nSELECT je.value, 'rfq_published', r.id,\n  json_object('side', r.side, 'gpu', r.gpu, 'quantity', r.quantity,\n    'quote_deadline_at', r.quote_deadline_at, 'sample', json('true')),\n  r.created_at, 'in_app', 'pending'\nFROM rfqs r, json_each(r.invited_dealers) je\nWHERE r.is_sample = 1 AND je.value != r.buyer_id\n  AND NOT EXISTS (SELECT 1 FROM notifications n\n    WHERE n.recipient_id = je.value AND n.rfq_id = r.id\n      AND n.event_type = 'rfq_published');",
 "INSERT INTO notifications (recipient_id, event_type, rfq_id,\n  detail_json, created_at, channel, status)\nSELECT je.value, 'quote_deadline', r.id,\n  json_object('side', r.side, 'gpu', r.gpu,\n    'due_at', r.quote_deadline_at, 'sample', json('true')),\n  r.created_at, 'in_app', 'pending'\nFROM rfqs r, json_each(r.invited_dealers) je\nWHERE r.is_sample = 1 AND je.value != r.buyer_id\n  AND NOT EXISTS (SELECT 1 FROM notifications n\n    WHERE n.recipient_id = je.value AND n.rfq_id = r.id\n      AND n.event_type = 'quote_deadline');",
  // Sample AS_IS lane: one labelled Sample request/quote pair carries
  // the AS_IS condition so the lane is visible on the board. Only the
  // canonical condition columns are touched (legacy grade mirror stays
  // 'C'), so this is safe on pre-migration databases too.
  "UPDATE rfqs SET condition_minimum = 'AS_IS' WHERE id = 'rfq-sample-25' " +
    "AND is_sample = 1 AND status = 'open'",
  "UPDATE quotes SET condition = 'AS_IS' WHERE id = 'quote-sample-25-a' " +
    "AND is_sample = 1 AND status = 'submitted'",
];

const AUTH_TABLES_SQL = [
  "CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, " +
  "email TEXT NOT NULL UNIQUE, participant_id TEXT NOT NULL UNIQUE " +
  "REFERENCES participants(id), password_hash TEXT NOT NULL, " +
  "password_salt TEXT NOT NULL, iterations INTEGER NOT NULL, " +
  "is_sample INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL " +
  "DEFAULT '2026-12-26T00:00:00.000Z', last_login_at TEXT)",
  "CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, " +
  "user_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, " +
  "expires_at TEXT NOT NULL, revoked_at TEXT, last_seen_at TEXT)",
  "CREATE INDEX IF NOT EXISTS idx_sessions_user " +
  "ON sessions(user_id, expires_at)",
  // Owner/controller credentials: separate tables, never a participant,
  // so the owner can never be invited, bid, or award (docs/OWNER.md).
  "CREATE TABLE IF NOT EXISTS owner_users (id TEXT PRIMARY KEY, " +
  "email TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL " +
  "DEFAULT 'Company Owner', password_hash TEXT NOT NULL, " +
  "password_salt TEXT NOT NULL, iterations INTEGER NOT NULL, " +
  "is_sample INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL " +
  "DEFAULT '2026-12-26T00:00:00.000Z', last_login_at TEXT)",
  "CREATE TABLE IF NOT EXISTS owner_sessions (token_hash TEXT " +
  "PRIMARY KEY, user_id TEXT NOT NULL REFERENCES owner_users(id), " +
  "created_at TEXT NOT NULL, expires_at TEXT NOT NULL, " +
  "revoked_at TEXT, last_seen_at TEXT)",
  "CREATE INDEX IF NOT EXISTS idx_owner_sessions_user " +
  "ON owner_sessions(user_id, expires_at)",
];
const OWNER_SEED_SQL =
  "INSERT OR IGNORE INTO owner_users (id, email, display_name, " +
  "password_hash, password_salt, iterations, is_sample) VALUES " +
  "('user-owner-1','owner@awarddesk.example','Company Owner'," +
  "'2406eb69ff1ee624a7e259b6079a3d6d71cc9c0c577ba5056f9b6664f5f3defc'," +
  "'9c41f7a2b8d34e6f90a1c5d27b3e8f04',100000,1)";
// Sample login accounts: PBKDF2-HMAC-SHA256 hashes only; the sample
// passwords are documented in README.md / the login screen for review.
const AUTH_SEED_SQL =
  "INSERT OR IGNORE INTO users (id, email, participant_id, " +
  "password_hash, password_salt, iterations, is_sample) VALUES " +
  "('user-buyer-1','buyer1@northwind.example','buyer-1','003120293672f0cdf8f5b69cf6c626915377af23dd17f98fed94024b05f0ad55','85e9397d76824159f5fa3694a66e12ab',100000,1)," +
  "('user-buyer-2','buyer2@helios.example','buyer-2','40a6c058d57bb5a186a87cc7d1d33121d4e127bab5538398dc2b2f930e0fd9a1','486ff2e98b9ee4982a3c1a00fbb553dc',100000,1)," +
  "('user-buyer-3','buyer3@vertex.example','buyer-3','0625a8636acb1af93c4fd7cfacc5e76273fb37d37c49c99bfe0d441b4c424e65','68ba7dfa3655ba30ccab92f103694f4d',100000,1)," +
  "('user-dealer-a','dealera@dealer-a.example','dealer-a','b8c2f7de8dbedd5d3560b866af3f31cac2a19a18b99ac5e0ce40495408d6c6c6','5ef0f96c6d2fd6e50aa11e411d470f5d',100000,1)," +
  "('user-dealer-b','dealerb@dealer-b.example','dealer-b','ff84822dbb8c24d99b5611b94ef9366c3468d555f46aad4a2cbc5c111d474c96','f10e33102755c7ddd5ae6653df0b7fb0',100000,1)," +
  "('user-dealer-c','dealerc@dealer-c.example','dealer-c','209388ce957ca1d812b0d2161d91c63e9836a80babbf18af7597d6cc6e343384','fc32705cb8838fbe7d29e97392a07c2f',100000,1)," +
  "('user-dealer-d','dealerd@dealer-d.example','dealer-d','75941cc0be485182bd172187894a966d7019db025d73eeeb5382e472aac643d6','876befd46b51510e34af14dca4033943',100000,1)," +
  "('user-dealer-e','dealere@dealer-e.example','dealer-e','2e28488b995441d601b71ec6280b766831edc65402ecc860cfcae68e3b37ce47','72532be063e5d91972b030980a14db84',100000,1)";

// Lazy condition-terminology backfill: canonical condition columns
// (added additively below) are filled from the legacy grade letters.
// Idempotent; only NULL canonical values are touched, so AS_IS rows
// (legacy mirror 'C') are never overwritten back to USED.
const CONDITION_BACKFILL_SQL = [
  "UPDATE rfqs SET condition_minimum = CASE grade_minimum " +
    "WHEN 'A' THEN 'NEW' WHEN 'B' THEN 'REFURBISHED' " +
    "WHEN 'D' THEN 'AS_IS' ELSE 'USED' END " +
    "WHERE condition_minimum IS NULL",
  "UPDATE quotes SET condition = CASE grade " +
    "WHEN 'A' THEN 'NEW' WHEN 'B' THEN 'REFURBISHED' " +
    "WHEN 'D' THEN 'AS_IS' ELSE 'USED' END " +
    "WHERE condition IS NULL",
];
// Trust layer tables for databases created before they existed
// (fresh databases get them from db/schema.sql via SCHEMA_STATEMENTS).
const TRUST_TABLES_SQL = [
  "CREATE TABLE IF NOT EXISTS trade_documents (" +
  "id TEXT PRIMARY KEY, trade_id TEXT NOT NULL REFERENCES trades(id), " +
  "doc_type TEXT NOT NULL CHECK (doc_type IN " +
  "('contract','insurance','logistics','other')), " +
  "title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200), " +
  "content_hash TEXT NOT NULL CHECK (length(content_hash) = 64), " +
  "storage_ref TEXT, uploaded_by TEXT NOT NULL REFERENCES participants(id), " +
  "visibility TEXT NOT NULL DEFAULT 'parties_only' " +
  "CHECK (visibility = 'parties_only'), " +
  "esign_status TEXT NOT NULL DEFAULT 'unsigned' CHECK (esign_status IN " +
  "('unsigned','partially_signed_stub','fully_signed_stub')), " +
  "created_at TEXT NOT NULL, UNIQUE (trade_id, doc_type, content_hash))",
  "CREATE INDEX IF NOT EXISTS idx_trade_documents_trade " +
  "ON trade_documents(trade_id, created_at, id)",
  "CREATE TABLE IF NOT EXISTS trade_document_signatures (" +
  "id TEXT PRIMARY KEY, " +
  "document_id TEXT NOT NULL REFERENCES trade_documents(id), " +
  "trade_id TEXT NOT NULL REFERENCES trades(id), " +
  "signer_id TEXT NOT NULL REFERENCES participants(id), " +
  "signer_role TEXT NOT NULL CHECK (signer_role IN ('payer','payee')), " +
  "intent_ack INTEGER NOT NULL DEFAULT 1 CHECK (intent_ack = 1), " +
  "audit_hash TEXT NOT NULL CHECK (length(audit_hash) = 64), " +
  "stub_notice TEXT NOT NULL, signed_at TEXT NOT NULL, " +
  "UNIQUE (document_id, signer_id))",
  "CREATE INDEX IF NOT EXISTS idx_doc_signatures_doc " +
  "ON trade_document_signatures(document_id, signed_at, id)",
  "CREATE TABLE IF NOT EXISTS serial_registry (" +
  "serial_normalized TEXT PRIMARY KEY, serial TEXT NOT NULL, " +
  "trade_id TEXT NOT NULL REFERENCES trades(id), " +
  "inspection_id TEXT REFERENCES trade_inspections(id), " +
  "registered_by TEXT NOT NULL, " +
  "status TEXT NOT NULL DEFAULT 'active' " +
  "CHECK (status IN ('active','released')), " +
  "release_reason TEXT, released_by TEXT, released_at TEXT, " +
  "created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_serial_registry_trade " +
  "ON serial_registry(trade_id, status)",
];
const ESIGN_STUB_NOTICE = "E-sign audit stub only: this records an " +
  "acknowledgement of intent and its hash. It is not a legal or " +
  "qualified electronic signature, and no identity proofing or " +
  "signing ceremony was performed.";
const DOC_VAULT_NOTICE = "Document vault stub: metadata and SHA-256 " +
  "hash only; no file bytes are stored or fetched by this service.";

// Workspace tables (watchlists/templates/api_keys/webhooks/fleet):
// created on existing databases too; fresh ones get them from
// db/schema.sql via SCHEMA_STATEMENTS.
const ITEM7_TABLES_SQL = [
  "CREATE TABLE IF NOT EXISTS watchlists (\n    id              TEXT PRIMARY KEY,\n    participant_id  TEXT NOT NULL REFERENCES participants(id),\n    name            TEXT NOT NULL DEFAULT '',\n    gpu             TEXT NOT NULL CHECK (gpu IN\n                    ('A100','H100','H200','B200','B300','MI300X',\n                     'MI325X','MI355X','GAUDI3')),\n    condition       TEXT NOT NULL CHECK (condition IN\n                    ('new','refurbished','used','as_is')),\n    grade           TEXT NOT NULL CHECK (grade IN ('A','B','C','D')),\n    side            TEXT NOT NULL DEFAULT 'any'\n                    CHECK (side IN ('any','buy','sell')),\n    asset_type      TEXT CHECK (asset_type IS NULL OR asset_type IN\n                    ('bare','node','rack')),\n    max_price_cents INTEGER NOT NULL CHECK (max_price_cents BETWEEN 1\n                    AND 1000000000000),\n    status          TEXT NOT NULL DEFAULT 'active'\n                    CHECK (status IN ('active','paused')),\n    created_at      TEXT NOT NULL,\n    updated_at      TEXT NOT NULL\n);",
  "CREATE INDEX IF NOT EXISTS idx_watchlists_participant\n  ON watchlists(participant_id, status);",
  "CREATE INDEX IF NOT EXISTS idx_watchlists_gpu\n  ON watchlists(gpu, status);",
  "CREATE TABLE IF NOT EXISTS rfq_templates (\n    id             TEXT PRIMARY KEY,\n    participant_id TEXT NOT NULL REFERENCES participants(id),\n    name           TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),\n    payload_json   TEXT NOT NULL DEFAULT '{}',\n    created_at     TEXT NOT NULL,\n    updated_at     TEXT NOT NULL,\n    UNIQUE (participant_id, name)\n);",
  "CREATE INDEX IF NOT EXISTS idx_rfq_templates_participant\n  ON rfq_templates(participant_id, name);",
  "CREATE TABLE IF NOT EXISTS api_keys (\n    id             TEXT PRIMARY KEY,\n    participant_id TEXT NOT NULL REFERENCES participants(id),\n    name           TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),\n    key_prefix     TEXT NOT NULL,\n    key_hash       TEXT NOT NULL UNIQUE,\n    scopes_json    TEXT NOT NULL DEFAULT '[\"read\"]',\n    status         TEXT NOT NULL DEFAULT 'active'\n                   CHECK (status IN ('active','revoked')),\n    created_at     TEXT NOT NULL,\n    last_used_at   TEXT,\n    expires_at     TEXT,\n    revoked_at     TEXT\n);",
  "CREATE INDEX IF NOT EXISTS idx_api_keys_participant\n  ON api_keys(participant_id, status);",
  "CREATE TABLE IF NOT EXISTS webhooks (\n    id               TEXT PRIMARY KEY,\n    participant_id   TEXT NOT NULL REFERENCES participants(id),\n    name             TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),\n    url              TEXT NOT NULL CHECK (length(url) BETWEEN 8 AND 500),\n    secret_hash      TEXT NOT NULL,\n    event_types_json TEXT NOT NULL DEFAULT '[]',\n    status           TEXT NOT NULL DEFAULT 'active'\n                     CHECK (status IN ('active','disabled')),\n    created_at       TEXT NOT NULL,\n    updated_at       TEXT NOT NULL,\n    revoked_at       TEXT\n);",
  "CREATE INDEX IF NOT EXISTS idx_webhooks_participant\n  ON webhooks(participant_id, status);",
  "CREATE TABLE IF NOT EXISTS webhook_deliveries (\n    id              TEXT PRIMARY KEY,\n    webhook_id      TEXT NOT NULL REFERENCES webhooks(id),\n    participant_id  TEXT NOT NULL REFERENCES participants(id),\n    event_type      TEXT NOT NULL,\n    rfq_id          TEXT,\n    payload_json    TEXT NOT NULL DEFAULT '{}',\n    signature       TEXT NOT NULL,\n    status          TEXT NOT NULL DEFAULT 'pending'\n                    CHECK (status IN ('pending','sent','failed')),\n    attempts        INTEGER NOT NULL DEFAULT 0,\n    next_attempt_at TEXT,\n    sent_at         TEXT,\n    last_error      TEXT,\n    last_attempt_at TEXT,\n    last_status_code INTEGER,\n    created_at      TEXT NOT NULL\n);",
  "CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_outbox\n  ON webhook_deliveries(status, next_attempt_at, created_at);",
  "CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_participant\n  ON webhook_deliveries(participant_id, created_at);",
  "CREATE TABLE IF NOT EXISTS fleet_assets (\n    id               TEXT PRIMARY KEY,\n    participant_id   TEXT NOT NULL REFERENCES participants(id),\n    serial           TEXT NOT NULL CHECK (length(serial) BETWEEN 1 AND 80),\n    gpu              TEXT NOT NULL CHECK (gpu IN\n                     ('A100','H100','H200','B200','B300','MI300X',\n                      'MI325X','MI355X','GAUDI3')),\n    condition        TEXT NOT NULL CHECK (condition IN\n                     ('new','refurbished','used','as_is')),\n    grade            TEXT NOT NULL CHECK (grade IN ('A','B','C','D')),\n    asset_type       TEXT NOT NULL DEFAULT 'node'\n                     CHECK (asset_type IN ('bare','node','rack')),\n    catalog_sku      TEXT,\n    location_city    TEXT NOT NULL CHECK (length(location_city) <= 100),\n    location_state   TEXT,\n    location_country TEXT NOT NULL DEFAULT 'US'\n                     CHECK (length(location_country) = 2),\n    location_region  TEXT CHECK (location_region IS NULL OR\n                     length(location_region) <= 100),\n    status           TEXT NOT NULL DEFAULT 'in_service'\n                     CHECK (status IN ('in_service','storage','listed',\n                      'maintenance','retired','sold')),\n    created_at       TEXT NOT NULL,\n    updated_at       TEXT NOT NULL,\n    UNIQUE (participant_id, serial)\n);",
  "CREATE INDEX IF NOT EXISTS idx_fleet_participant\n  ON fleet_assets(participant_id, status);"
];
// Core-schema migration version. Bump whenever ensureCoreSchema gains
// a step; the marker row in system_secrets lets steady-state cold
// starts skip the whole migration after one probe query.
const CORE_SCHEMA_VERSION = "2026-12-29-batch-v15";
// P2 repairs (2026-12-28 audit), all idempotent and Sample-scoped
// where they rewrite history: a Sample quote cannot predate its
// request or expire before it was placed; Sample companies get a
// region; duplicate invite notifications collapse to one row (a read
// stamp on any duplicate is preserved) behind a partial unique index
// scoped to rfq_published so deadline reminders may still repeat.
const P2_REPAIR_SQL = [
  "UPDATE quotes SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', " +
  "(SELECT r.created_at FROM rfqs r WHERE r.id = quotes.rfq_id), " +
  "'+30 minutes') WHERE is_sample = 1 AND created_at < " +
  "(SELECT r.created_at FROM rfqs r WHERE r.id = quotes.rfq_id)",
  "UPDATE quotes SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', " +
  "created_at, '+24 hours') WHERE is_sample = 1 " +
  "AND expires_at IS NOT NULL AND expires_at <= created_at",
  "UPDATE audit_events SET created_at = (SELECT q.created_at " +
  "FROM quotes q WHERE q.id = audit_events.entity_id) " +
  "WHERE entity_type = 'quote' AND event = 'quote_submitted' " +
  "AND entity_id LIKE 'quote-sample-%' AND EXISTS (SELECT 1 " +
  "FROM quotes q JOIN rfqs r ON r.id = q.rfq_id " +
  "WHERE q.id = audit_events.entity_id AND q.is_sample = 1 " +
  "AND audit_events.created_at < r.created_at)",
  "UPDATE participants SET region = CASE id " +
  "WHEN 'buyer-1' THEN 'US-TX' WHEN 'buyer-2' THEN 'US-VA' " +
  "WHEN 'buyer-3' THEN 'US-CA' WHEN 'dealer-a' THEN 'US-TX' " +
  "WHEN 'dealer-b' THEN 'US-WA' WHEN 'dealer-c' THEN 'HK' " +
  "WHEN 'dealer-d' THEN 'SG' WHEN 'dealer-e' THEN 'DE' " +
  "ELSE region END WHERE id IN ('buyer-1','buyer-2','buyer-3'," +
  "'dealer-a','dealer-b','dealer-c','dealer-d','dealer-e') " +
  "AND (region IS NULL OR region = '')",
  "UPDATE participants SET region = (SELECT a.region FROM " +
  "participant_applications a WHERE a.participant_id = participants.id) " +
  "WHERE (region IS NULL OR region = '') AND EXISTS (SELECT 1 FROM " +
  "participant_applications a WHERE a.participant_id = participants.id " +
  "AND a.region <> '')",
  "UPDATE notifications SET read_at = COALESCE(read_at, " +
  "(SELECT MAX(n2.read_at) FROM notifications n2 " +
  "WHERE n2.recipient_id = notifications.recipient_id " +
  "AND n2.event_type = 'rfq_published' " +
  "AND n2.rfq_id = notifications.rfq_id)) " +
  "WHERE event_type = 'rfq_published' AND rfq_id IS NOT NULL",
  "DELETE FROM notifications WHERE event_type = 'rfq_published' " +
  "AND rfq_id IS NOT NULL AND id NOT IN (SELECT MIN(id) FROM " +
  "notifications WHERE event_type = 'rfq_published' " +
  "AND rfq_id IS NOT NULL GROUP BY recipient_id, rfq_id)",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_invite_unique " +
  "ON notifications(recipient_id, rfq_id) " +
  "WHERE event_type = 'rfq_published' AND rfq_id IS NOT NULL",
];
// Reset reseeds via SAMPLE_DISTRIBUTION_SQL: backfill there too.
SAMPLE_DISTRIBUTION_SQL.push(
  "INSERT INTO audit_events (rfq_id, entity_type, entity_id, " +
  "actor_id, event, detail_json, created_at) " +
  "SELECT q.rfq_id, 'quote', q.id, q.dealer_id, " +
  "'quote_submitted', json_object('sample', json('true')), " +
  "q.created_at FROM quotes q WHERE q.is_sample = 1 AND " +
  "NOT EXISTS (SELECT 1 FROM audit_events a WHERE " +
  "a.entity_type = 'quote' AND a.entity_id = q.id AND " +
  "a.event IN ('quote_submitted','quote_resubmitted'," +
  "'intake_confirmed'))");
const SAMPLE_DEADLINE_ROLL_SQL =
  "UPDATE rfqs SET quote_deadline_at = " +
  "strftime('%Y-%m-%dT%H:%M:%fZ','now','+48 hours') " +
  "WHERE is_sample = 1 AND status = 'open' AND " +
  "(quote_deadline_at IS NULL OR quote_deadline_at <= " +
  "strftime('%Y-%m-%dT%H:%M:%fZ','now'))";
// Seeded sample quotes/RFQs predate audit writes: backfill the
// missing lifecycle rows so the audit tape is complete. Detail
// carries no price/identity beyond actor (auditView anonymises).
const NOTIFICATION_EPOCH_REPAIR_SQL = [
  "UPDATE notifications SET created_at = COALESCE(" +
  "(SELECT r.created_at FROM rfqs r WHERE r.id = " +
  "notifications.rfq_id AND r.created_at > '2020-01-01'), " +
  "strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE created_at " +
  "IS NULL OR created_at < '2020-01-01'",
  "UPDATE notifications SET sent_at = created_at WHERE " +
  "sent_at IS NOT NULL AND sent_at < '2020-01-01'",
];
const SAMPLE_AUDIT_BACKFILL_SQL = [
  "INSERT INTO audit_events (rfq_id, entity_type, entity_id, " +
  "actor_id, event, detail_json, created_at) " +
  "SELECT r.id, 'rfq', r.id, r.buyer_id, 'rfq_created', " +
  "json_object('gpu', r.gpu, 'quantity', r.quantity, 'side', " +
  "r.side, 'sample', json('true')), r.created_at FROM rfqs r " +
  "WHERE r.is_sample = 1 AND NOT EXISTS (SELECT 1 FROM " +
  "audit_events a WHERE a.rfq_id = r.id AND " +
  "a.event = 'rfq_created')",
  "INSERT INTO audit_events (rfq_id, entity_type, entity_id, " +
  "actor_id, event, detail_json, created_at) " +
  "SELECT q.rfq_id, 'quote', q.id, q.dealer_id, " +
  "'quote_submitted', json_object('sample', json('true')), " +
  "q.created_at FROM quotes q WHERE q.is_sample = 1 AND " +
  "NOT EXISTS (SELECT 1 FROM audit_events a WHERE " +
  "a.entity_type = 'quote' AND a.entity_id = q.id AND " +
  "a.event IN ('quote_submitted','quote_resubmitted'," +
  "'intake_confirmed'))",
];
// Sample agents + feedback seed (labelled Sample, is_sample = 1):
// the owner Agents & feedback section must not demo empty, so five
// Sample agents (owned by Sample participants, grantable scopes
// only), eight Sample feedback entries across the calibration
// bands, and one hash-chained action per Sample agent are seeded
// idempotently on the migration cold start (group
// "ddl-agents-sample"), on empty-database bootstrap, and after an
// operator reset. Token hashes below are SHA-256 of random strings
// that were generated once and discarded: no usable Sample agent
// credential exists anywhere, published or otherwise, so these
// agents can never authenticate. Reset behaviour: agents and the
// immutable chain survive a reset untouched (a revoked Sample
// agent stays revoked; INSERT OR IGNORE never reactivates it),
// feedback is wiped by reset and reseeded here with the same fixed
// ids. Chain seeding appends after the existing tail (real entries
// included) and only when no Sample-agent action exists yet, so a
// rerun or a reset never duplicates or forks the chain; the whole
// batch is atomic and UNIQUE(prev_hash) makes a concurrent cold
// start fail the group, which the next cold start retries as a
// no-op once the winner's entries are visible.
const SAMPLE_AGENTS = [
  { uid: "agent-sample-northwind-intake", owner: "buyer-1",
    name: "Sample intake agent — Northwind", surface: "api",
    scopes: ["read", "intake:create", "intake:confirm",
      "feedback:create"],
    tokenHash:
      "f81ebd9b1984ef862848e884e5884276c01ba396e689b0045567355071f95026",
    createdDaysAgo: 6, lastSeenHoursAgo: 49 },
  { uid: "agent-sample-helios-rfq", owner: "buyer-2",
    name: "Sample RFQ agent — Helios", surface: "mcp",
    scopes: ["read", "rfq:create", "feedback:create"],
    tokenHash:
      "e269f3b1b1a25393a1007deb4e579c7a234258fa2f0e24576ca197c26215263b",
    createdDaysAgo: 5, lastSeenHoursAgo: 38 },
  { uid: "agent-sample-vertex-reader", owner: "buyer-3",
    name: "Sample market reader — Vertex", surface: "cli",
    scopes: ["read", "intake:create"],
    tokenHash:
      "0445933f017bea28bb3e22ffb15415039ca3e8516ae08f6d790d073ee78b235e",
    createdDaysAgo: 4, lastSeenHoursAgo: 26 },
  { uid: "agent-sample-apex-quote", owner: "dealer-a",
    name: "Sample quote agent — Apex", surface: "api",
    scopes: ["read", "intake:create", "quote:create",
      "feedback:create"],
    tokenHash:
      "b01dfa34808c609e501c1116c4de002f364c04a127b39d2409bbd89274a03255",
    createdDaysAgo: 3, lastSeenHoursAgo: 14 },
  { uid: "agent-sample-meridian-intake", owner: "dealer-b",
    name: "Sample intake agent — Meridian", surface: "mcp",
    scopes: ["read", "quote:create", "feedback:create"],
    tokenHash:
      "80e1e058e1fd6da91b1d796e019eb05d1a6e8cf1c76674e7ca16583fa3b64239",
    createdDaysAgo: 2, lastSeenHoursAgo: 5 },
];
// Fixed ids 910001-910008: INSERT OR IGNORE makes reruns no-ops.
// Confidences span 0.58-0.98 so every calibration band above 0.50
// populates; notes/corrections are redacted Sample text.
const SAMPLE_FEEDBACK = [
  { id: 910001, actor: "buyer-1",
    agent: "agent-sample-northwind-intake", entityType: "intake",
    entityId: "intake-sample-northwind-1", verdict: "corrected",
    corrected: { quantity: 16 },
    note: "Sample feedback: quantity corrected 8 to 16; " +
      "contact details redacted.",
    tags: ["confidence_threshold"], confidence: 0.58,
    kind: "rfq", source: "text", hoursAgo: 49 },
  { id: 910002, actor: "buyer-2",
    agent: "agent-sample-helios-rfq", entityType: "rfq",
    entityId: "rfq-sample-3", verdict: "correct", corrected: {},
    note: "Sample feedback: extraction matched the request.",
    tags: [], confidence: 0.67, kind: "rfq", source: "text",
    hoursAgo: 40 },
  { id: 910003, actor: "dealer-a",
    agent: "agent-sample-apex-quote", entityType: "intake",
    entityId: "intake-sample-apex-1", verdict: "corrected",
    corrected: { lead_days: 30 },
    note: "Sample feedback: screenshot lead time corrected " +
      "to 30 days.",
    tags: ["confidence_threshold"], confidence: 0.74,
    kind: "quote", source: "image", hoursAgo: 31 },
  { id: 910004, actor: "buyer-1",
    agent: "agent-sample-northwind-intake", entityType: "rfq",
    entityId: "rfq-sample-1", verdict: "correct", corrected: {},
    note: "Sample feedback: phone-note fields confirmed.",
    tags: [], confidence: 0.83, kind: "rfq",
    source: "phone_note", hoursAgo: 25 },
  { id: 910005, actor: "dealer-b",
    agent: "agent-sample-meridian-intake", entityType: "intake",
    entityId: "intake-sample-meridian-1", verdict: "corrected",
    corrected: { warranty_months: 12 },
    note: "Sample feedback: warranty corrected to 12 months.",
    tags: ["confidence_threshold"], confidence: 0.88,
    kind: "quote", source: "email", hoursAgo: 18 },
  { id: 910006, actor: "buyer-3",
    agent: "agent-sample-vertex-reader", entityType: "rfq",
    entityId: "rfq-sample-4", verdict: "correct", corrected: {},
    note: "Sample feedback: GPU and quantity read correctly.",
    tags: [], confidence: 0.92, kind: "rfq", source: "text",
    hoursAgo: 12 },
  { id: 910007, actor: "dealer-a",
    agent: "agent-sample-apex-quote", entityType: "rfq",
    entityId: "rfq-sample-sell-1", verdict: "correct",
    corrected: {},
    note: "Sample feedback: sell-side fields confirmed.",
    tags: [], confidence: 0.96, kind: "rfq", source: "email",
    hoursAgo: 7 },
  { id: 910008, actor: "buyer-2",
    agent: "agent-sample-helios-rfq", entityType: "intake",
    entityId: "intake-sample-helios-1", verdict: "corrected",
    corrected: { gpu: "H200" },
    note: "Sample feedback: GPU corrected H100 to H200 " +
      "despite high confidence.",
    tags: ["confidence_threshold"], confidence: 0.98,
    kind: "rfq", source: "pdf_text", hoursAgo: 3 },
];
// One chained action per Sample agent, mirroring the handler log
// semantics (intake below the review floor escalates; feedback is
// human_review by construction). Payloads carry sample: true.
const SAMPLE_AGENT_ACTIONS = [
  { uid: "agent-sample-northwind-intake", owner: "buyer-1",
    action: "intake:create", entityType: "intake",
    entityId: "intake-sample-northwind-1",
    payload: { sample: true, source_type: "text", kind: "rfq" },
    confidence: 0.58, decision: "human_review",
    outcome: "needs_review", hoursAgo: 50 },
  { uid: "agent-sample-helios-rfq", owner: "buyer-2",
    action: "rfq:create", entityType: "rfq",
    entityId: "rfq-sample-3",
    payload: { sample: true, side: "buy", gpu: "H100",
      quantity: 2 },
    confidence: 1, decision: "auto", outcome: "created",
    hoursAgo: 38 },
  { uid: "agent-sample-vertex-reader", owner: "buyer-3",
    action: "read", entityType: "route", entityId: "/api/rfqs",
    payload: { sample: true, method: "GET", path: "/api/rfqs",
      status: 200 },
    confidence: null, decision: "auto", outcome: "http_200",
    hoursAgo: 26 },
  { uid: "agent-sample-apex-quote", owner: "dealer-a",
    action: "quote:create", entityType: "quote",
    entityId: "quote-sample-a",
    payload: { sample: true, rfq_id: "rfq-sample-1" },
    confidence: 1, decision: "auto", outcome: "created",
    hoursAgo: 14 },
  { uid: "agent-sample-meridian-intake", owner: "dealer-b",
    action: "feedback:create", entityType: "intake",
    entityId: "intake-sample-meridian-1",
    payload: { sample: true, verdict: "corrected" },
    confidence: 0.88, decision: "human_review",
    outcome: "corrected", hoursAgo: 5 },
];
async function seedSampleAgentsFeedback(db) {
  const batchFallback = async (stmts) => {
    try { await db.batch(stmts); return; } catch { /* per-stmt */ }
    const errors = [];
    for (const stmt of stmts) {
      try { await stmt.run(); } catch (err) {
        // Concurrent isolate created/added it first: not a failure.
        if (!/duplicate column|already exists/i
            .test(String(err && err.message || err)))
          errors.push(String(err && err.message || err));
      }
    }
    if (errors.length) throw new Error(errors.join(" | "));
  };
  // Additive DDL: tables for pre-agent databases (fresh ones get
  // them from db/schema.sql), then is_sample for pre-seed tables.
  // Only run when the probe shows a table missing, and probe +
  // chain tail + inserts are each ONE batch: the whole seed is
  // 2 D1 calls on a current database (3 when is_sample is new),
  // inside the migration budget the free plan imposes.
  const createTables = () => batchFallback([
    db.prepare("CREATE TABLE IF NOT EXISTS agents (" +
      "agent_uid TEXT PRIMARY KEY, owner_participant_id TEXT " +
      "NOT NULL REFERENCES participants(id), name TEXT NOT NULL, " +
      "surface TEXT NOT NULL CHECK (surface IN " +
      "('web','cli','api','email','phone','mcp')), scopes_json " +
      "TEXT NOT NULL DEFAULT '[\"read\",\"intake:create\"]', " +
      "token_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT " +
      "'active' CHECK (status IN ('active','revoked')), " +
      "created_at TEXT NOT NULL, last_seen_at TEXT, " +
      "revoked_at TEXT, is_sample INTEGER NOT NULL DEFAULT 0)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_agents_owner " +
      "ON agents(owner_participant_id)"),
    db.prepare("CREATE TABLE IF NOT EXISTS agent_actions (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT, agent_uid TEXT " +
      "NOT NULL REFERENCES agents(agent_uid), owner_id TEXT " +
      "NOT NULL REFERENCES participants(id), action TEXT NOT " +
      "NULL, entity_type TEXT, entity_id TEXT, payload_hash " +
      "TEXT NOT NULL, confidence REAL, threshold_decision TEXT " +
      "NOT NULL CHECK (threshold_decision IN " +
      "('auto','human_review','rejected')), outcome TEXT NOT " +
      "NULL DEFAULT 'ok', prev_hash TEXT NOT NULL, entry_hash " +
      "TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL)"),
    db.prepare("CREATE INDEX IF NOT EXISTS " +
      "idx_agent_actions_agent ON agent_actions(agent_uid, id)"),
    db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS " +
      "idx_agent_actions_prev_hash ON agent_actions(prev_hash)"),
    db.prepare("CREATE TRIGGER IF NOT EXISTS " +
      "agent_actions_no_update BEFORE UPDATE ON agent_actions " +
      "BEGIN SELECT RAISE(ABORT, " +
      "'agent_actions is immutable'); END"),
    db.prepare("CREATE TRIGGER IF NOT EXISTS " +
      "agent_actions_no_delete BEFORE DELETE ON agent_actions " +
      "BEGIN SELECT RAISE(ABORT, " +
      "'agent_actions is immutable'); END"),
    db.prepare("CREATE TABLE IF NOT EXISTS feedback (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT, actor_id TEXT NOT " +
      "NULL REFERENCES participants(id), agent_uid TEXT, " +
      "entity_type TEXT NOT NULL CHECK (entity_type IN " +
      "('intake','extraction','quote','rfq','trade'," +
      "'agent_action')), entity_id TEXT NOT NULL, verdict TEXT " +
      "NOT NULL CHECK (verdict IN ('correct','corrected'," +
      "'wrong','policy_violation')), corrected_fields_json " +
      "TEXT NOT NULL DEFAULT '{}', note_redacted TEXT NOT NULL " +
      "DEFAULT '', policy_tags_json TEXT NOT NULL DEFAULT '[]', " +
      "confidence REAL, kind TEXT, source_type TEXT, " +
      "policy_version TEXT, created_at TEXT NOT NULL, " +
      "is_sample INTEGER NOT NULL DEFAULT 0)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_feedback_actor " +
      "ON feedback(actor_id, id)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_feedback_entity " +
      "ON feedback(entity_type, entity_id)"),
  ]);
  const uids = SAMPLE_AGENTS.map((a) => a.uid);
  const probe = () => db.batch([
    db.prepare("SELECT name FROM pragma_table_info('agents')"),
    db.prepare("SELECT name FROM pragma_table_info('feedback')"),
    db.prepare("SELECT name FROM pragma_table_info('agent_actions')"),
    db.prepare("SELECT COUNT(*) AS n FROM agent_actions WHERE " +
      "agent_uid IN (" + uids.map(() => "?").join(",") + ")")
      .bind(...uids),
    db.prepare("SELECT entry_hash FROM agent_actions " +
      "ORDER BY id DESC LIMIT 1"),
  ]);
  let colProbe;
  try { colProbe = await probe(); } catch {
    await createTables(); colProbe = await probe();
  }
  if ([0, 1, 2].some((i) => !colProbe[i].results.length)) {
    await createTables(); colProbe = await probe();
  }
  const alters = [];
  for (const [i, table] of [[0, "agents"], [1, "feedback"]])
    if (!colProbe[i].results.some((r) => r.name === "is_sample"))
      alters.push(db.prepare("ALTER TABLE " + table +
        " ADD COLUMN is_sample INTEGER NOT NULL DEFAULT 0"));
  if (alters.length) await batchFallback(alters);
  const now = Date.now();
  const ago = (ms) => new Date(now - ms).toISOString();
  const stmts = [];
  for (const a of SAMPLE_AGENTS)
    stmts.push(db.prepare(
      "INSERT OR IGNORE INTO agents (agent_uid, " +
      "owner_participant_id, name, surface, scopes_json, " +
      "token_hash, status, created_at, last_seen_at, is_sample) " +
      "SELECT ?,?,?,?,?,?,'active',?,?,1 WHERE EXISTS " +
      "(SELECT 1 FROM participants WHERE id = ?)")
      .bind(a.uid, a.owner, a.name, a.surface,
        JSON.stringify(a.scopes), a.tokenHash,
        ago(a.createdDaysAgo * 86400e3),
        ago(a.lastSeenHoursAgo * 3600e3), a.owner));
  for (const f of SAMPLE_FEEDBACK)
    stmts.push(db.prepare(
      "INSERT OR IGNORE INTO feedback (id, actor_id, agent_uid, " +
      "entity_type, entity_id, verdict, corrected_fields_json, " +
      "note_redacted, policy_tags_json, confidence, kind, " +
      "source_type, policy_version, created_at, is_sample) " +
      "SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,1 WHERE EXISTS " +
      "(SELECT 1 FROM participants WHERE id = ?) AND EXISTS " +
      "(SELECT 1 FROM agents WHERE agent_uid = ?)")
      .bind(f.id, f.actor, f.agent, f.entityType, f.entityId,
        f.verdict, JSON.stringify(f.corrected), f.note,
        JSON.stringify(f.tags), f.confidence, f.kind, f.source,
        "confidence_threshold@v1", ago(f.hoursAgo * 3600e3),
        f.actor, f.agent));
  // Chain: append the Sample entries after the probed tail, but
  // only if none exist yet (see header comment), in the SAME
  // atomic batch as the agents/feedback inserts. Entry shape and
  // hashing mirror agentLogStmt / verifyAgentChain exactly.
  let prevHash = colProbe[4].results.length
    ? colProbe[4].results[0].entry_hash : "GENESIS";
  for (const a of colProbe[3].results[0].n > 0
      ? [] : SAMPLE_AGENT_ACTIONS) {
    const payloadHash = await sha256Hex(canonical(a.payload));
    const createdAt = ago(a.hoursAgo * 3600e3);
    const entry = { agent_uid: a.uid, owner_id: a.owner,
      action: a.action, entity_type: a.entityType,
      entity_id: a.entityId, payload_hash: payloadHash,
      confidence: a.confidence, threshold_decision: a.decision,
      outcome: a.outcome, prev_hash: prevHash,
      created_at: createdAt };
    const entryHash = await sha256Hex(prevHash + canonical(entry));
    stmts.push(db.prepare(
      "INSERT INTO agent_actions (agent_uid, owner_id, action, " +
      "entity_type, entity_id, payload_hash, confidence, " +
      "threshold_decision, outcome, prev_hash, entry_hash, " +
      "created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind(a.uid, a.owner, a.action, a.entityType, a.entityId,
        payloadHash, a.confidence, a.decision, a.outcome,
        prevHash, entryHash, createdAt));
    prevHash = entryHash;
  }
  await db.batch(stmts);
}
async function ensureCoreSchema(db) {
  // Never throw: a migration failure must degrade, not 503 the API.
  _ensureErrors = [];
  try { await ensureCoreSchemaInner(db); } catch (err) {
    _ensureErrors.push("ensure: " +
      String(err && err.message || err).slice(0, 300));
    console.error(JSON.stringify({ level: "error",
      message: "core schema ensure failed (degraded): " +
        String(err && err.message || err) }));
    // Not marked ready: the next request retries the migration
    // instead of this isolate serving degraded schema until
    // recycle. Still load the alias secret so aliases are never
    // an unkeyed hash of a guessable quote id.
    try { await loadAliasSecret(db); } catch { /* ephemeral set */ }
  }
}
async function ensureCoreSchemaInner(db) {
  if (_coreSchemaReady.has(db)) { await loadAliasSecret(db); return; }
  // Fault isolation: no single migration group may 503 the whole API
  // (that took production down on 2026-12-27: ~99 sequential D1 calls
  // in one invocation exceeded the free-plan 50 D1 queries/invocation
  // limit). Every group below is ONE db.batch() call (a batch counts
  // as one D1 query), failures are logged and retried on the next
  // cold start, and the version marker is only written when every
  // group succeeded. Health/login/market keep serving degraded.
  let allOk = true;
  const group = async (name, fn) => {
    try { await fn(); } catch (err) {
      allOk = false;
      _ensureErrors.push(name + ": " +
        String(err && err.message || err).slice(0, 300));
      console.error(JSON.stringify({ level: "error",
        message: "core schema group failed (degraded, will retry): " +
          name + ": " + String(err && err.message || err) }));
    }
  };
  const batchSql = (list) =>
    db.batch(list.map((s) => db.prepare(s)));
  // Batch first (one D1 query); if the batch is rejected as a whole
  // (one bad statement rolls back every table in it), retry statement
  // by statement so the good tables still land, and surface only the
  // statements that truly failed.
  // Steady-state fast path: one small query. If the marker table
  // does not exist yet this throws and we fall through to the probe.
  try {
    const rows = (await db.prepare(
      "SELECT key, value FROM system_secrets WHERE key IN " +
      "('core_schema_version','quote_alias')").all()).results;
    const marker = rows.find((r) => r.key === "core_schema_version");
    // Cache an existing alias secret even when the marker is stale:
    // finish() then skips its loadAliasSecret D1 batch entirely.
    const alias = rows.find((r) => r.key === "quote_alias");
    if (alias && typeof alias.value === "string" &&
        alias.value.length >= 32) {
      _aliasSecret = alias.value;
      _aliasSecretByDb.set(db, alias.value);
    }
    if (marker && marker.value === CORE_SCHEMA_VERSION) {
      if (!alias || !alias.value || alias.value.length < 32)
        await loadAliasSecret(db);
      // Sample board must never look expired, but the roll-forward
      // in the gated migration only runs on a version bump: ~48h
      // later open samples sit past deadline. Roll once per
      // isolate on cold start (this fast path runs once per db
      // object; _coreSchemaReady then short-circuits).
      try {
        await db.prepare(SAMPLE_DEADLINE_ROLL_SQL).run();
      } catch (err) {
        _ensureErrors.push("sample-deadline-roll: " +
          String(err && err.message || err).slice(0, 200));
      }
      _coreSchemaReady.add(db);
      return;
    }
  } catch { /* pre-marker database: full migration below */ }
  const batchSqlFallback = async (list) => {
    try { await batchSql(list); return; } catch { /* fall through */ }
    const errors = [];
    for (const sql of list) {
      try { await db.prepare(sql).run(); } catch (err) {
        errors.push(sql.slice(0, 60) + " :: " +
          String(err && err.message || err));
      }
    }
    if (errors.length) throw new Error(errors.join(" | "));
  };
  const want = {
    participants: { region: "TEXT" },
    rfqs: { condition_minimum: "TEXT",
      invited_dealers: "TEXT NOT NULL DEFAULT '[]'",
      quote_deadline_at: "TEXT",
      asset_type: "TEXT NOT NULL DEFAULT 'node'", catalog_sku: "TEXT",
      ram_gb_min: "INTEGER", nic_gbps: "INTEGER", cooling: "TEXT",
      delivery_country: "TEXT NOT NULL DEFAULT 'US'",
      delivery_region: "TEXT" },
    trades: { platform_fee_bps: "INTEGER NOT NULL DEFAULT 0",
      platform_fee_cents: "INTEGER NOT NULL DEFAULT 0",
      dispute_frozen: "INTEGER NOT NULL DEFAULT 0",
      dispute_reason: "TEXT", dispute_frozen_at: "TEXT",
      dispute_frozen_by: "TEXT", dispute_resolved_at: "TEXT",
      dispute_resolved_by: "TEXT", dispute_resolution_note: "TEXT",
      carrier: "TEXT", tracking_number: "TEXT", eta_at: "TEXT",
      logistics_updated_at: "TEXT", logistics_updated_by: "TEXT",
      insurance_provider: "TEXT", insurance_policy_ref: "TEXT",
      insurance_coverage_cents: "INTEGER",
      insurance_evidence_document_id: "TEXT",
      payment_reference: "TEXT",
      payment_evidence_document_id: "TEXT",
      payment_evidence_at: "TEXT", payment_evidence_by: "TEXT" },
    market_observations: {
      is_sample: "INTEGER NOT NULL DEFAULT 0",
      asset_type: "TEXT NOT NULL DEFAULT 'node'" },
    quotes: {
      condition: "TEXT",
      quote_type: "TEXT NOT NULL DEFAULT 'firm' " +
        "CHECK (quote_type IN ('firm','indicative'))",
      version: "INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)",
      withdrawn_at: "TEXT",
      collar_status: "TEXT", collar_reference_cents: "INTEGER",
      collar_ratio: "REAL",
      collar_confirmed: "INTEGER NOT NULL DEFAULT 0" },
    participant_applications: { decision_token: "TEXT" },
    intake_submissions: { confirm_claimed_at: "TEXT",
      confirm_claim_token: "TEXT" },
    notifications: {
      channel: "TEXT NOT NULL DEFAULT 'in_app'",
      status: "TEXT NOT NULL DEFAULT 'pending'",
      attempts: "INTEGER NOT NULL DEFAULT 0",
      next_attempt_at: "TEXT", sent_at: "TEXT", last_error: "TEXT" },
  };
  // Probe columns/tables in ONE batch (one D1 query). A UNION ALL
  // probe hit D1's compound-SELECT term limit in production once
  // the migrated tables grew past ~100 columns total.
  const probeBatch = await db.batch([
    db.prepare("SELECT name FROM pragma_table_info('participants')"),
    db.prepare("SELECT name FROM pragma_table_info('rfqs')"),
    db.prepare("SELECT name FROM pragma_table_info('quotes')"),
    db.prepare("SELECT name FROM pragma_table_info('trades')"),
    db.prepare(
      "SELECT name FROM pragma_table_info('market_observations')"),
    db.prepare("SELECT name FROM pragma_table_info('notifications')"),
    db.prepare(
      "SELECT name FROM pragma_table_info('participant_applications')"),
    db.prepare(
      "SELECT name FROM pragma_table_info('intake_submissions')"),
    db.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' " +
      "AND name IN ('quotes','notifications','trade_inspections'," +
      "'participant_applications','system_secrets','intake_submissions')"),
  ]);
  const probe = [];
  ["participants", "rfqs", "quotes", "trades",
    "market_observations", "notifications",
    "participant_applications", "intake_submissions"]
    .forEach((t, i) => {
      for (const r of probeBatch[i].results) probe.push({ t, name: r.name });
    });
  for (const r of probeBatch[8].results) {
    probe.push({ t: "table", name: r.name });
    if (r.name === "quotes")
      probe.push({ t: "quotes_sql", name: r.sql });
    if (r.name === "notifications")
      probe.push({ t: "notifications_sql", name: r.sql });
    if (r.name === "intake_submissions")
      probe.push({ t: "intake_sql", name: r.sql });
  }
  const have = new Set(probe.map((r) => r.t + "." + r.name));
  const finish = async () => {
    await loadAliasSecret(db);
    if (allOk) await group("version-marker", () => db.prepare(
      "INSERT INTO system_secrets (key, value) VALUES " +
      "('core_schema_version', ?) ON CONFLICT(key) DO UPDATE SET " +
      "value = excluded.value").bind(CORE_SCHEMA_VERSION).run());
    // Only a fully migrated isolate is marked ready: a degraded one
    // retries on the next request instead of serving broken schema
    // until recycle.
    if (allOk) _coreSchemaReady.add(db);
  };
  if (![...have].some((k) => k.startsWith("rfqs."))) {
    // Empty database: create schema + seed automatically, no manual
    // SQL. Batched in chunks: one batch = one D1 query.
    await group("bootstrap", async () => {
      for (let i = 0; i < SCHEMA_STATEMENTS.length; i += 40)
        await batchSql(SCHEMA_STATEMENTS.slice(i, i + 40));
    });
    await group("ddl-agents-sample",
      () => seedSampleAgentsFeedback(db));
    await finish();
    return;
  }
  // No second system_secrets probe here: the fast path above already
  // read marker + alias in one query (repeating it cost a D1 call on
  // every migration and pushed old-DB upgrades to the 25-call budget
  // once system_secrets joined the schema). If that read failed
  // transiently, the idempotent migration below simply re-runs.
  const alters = [];
  for (const [table, cols] of Object.entries(want))
    for (const [col, decl] of Object.entries(cols))
      if (!have.has(table + "." + col) &&
          [...have].some((k) => k.startsWith(table + ".")))
        alters.push("ALTER TABLE " + table + " ADD COLUMN " +
          col + " " + decl);
  if (alters.length) await group("add-columns", async () => {
    try { await batchSql(alters); } catch {
      // A concurrent isolate may have added a column first (batch is
      // atomic, so nothing applied): retry one by one, ignoring
      // duplicate-column races, surfacing anything else.
      for (const sql of alters) {
        try { await db.prepare(sql).run(); } catch (err) {
          if (!/duplicate column|already exists/i
              .test(String(err && err.message || err))) throw err;
        }
      }
    }
  });
  // Quotes status CHECK predating 'withdrawn' cannot be widened by
  // ADD COLUMN, so rebuild the table once (columns above already
  // added, so the copy list is stable). One batch transaction with
  // FK enforcement deferred to commit, by when the rebuilt table is
  // back under its original name and trades references resolve.
  // Fresh databases already carry 'withdrawn' and skip this. If the
  // rebuild fails, log and continue degraded: indicative/convert
  // still work via the added columns, withdraw reports
  // migration_pending, and the next cold start retries.
  const quotesSql = probe.find((r) => r.t === "quotes_sql");
  if (quotesSql && !String(quotesSql.name).includes("'withdrawn'")) {
    const cols = "id, rfq_id, dealer_id, unit_cents, shipping_cents, " +
      "grade, condition, lead_days, warranty_months, status, " +
      "is_sample, created_at, expires_at, quote_type, version, " +
      "withdrawn_at, collar_status, collar_reference_cents, " +
      "collar_ratio, collar_confirmed";
    await group("quotes-rebuild", () => batchSql([
      "PRAGMA defer_foreign_keys = ON",
      "CREATE TABLE IF NOT EXISTS quotes_new (" +
        "id TEXT PRIMARY KEY, " +
        "rfq_id TEXT NOT NULL REFERENCES rfqs(id), " +
        "dealer_id TEXT NOT NULL REFERENCES participants(id), " +
        "unit_cents INTEGER NOT NULL " +
        "CHECK (unit_cents BETWEEN 1 AND 1000000000000), " +
        "shipping_cents INTEGER NOT NULL DEFAULT 0 " +
        "CHECK (shipping_cents BETWEEN 0 AND 1000000000000), " +
        "grade TEXT NOT NULL CHECK (grade IN " +
        "('A','B','C','D','NEW','REFURBISHED','USED','AS_IS')), " +
        "condition TEXT CHECK (condition IS NULL OR condition IN " +
        "('NEW','REFURBISHED','USED','AS_IS')), " +
        "lead_days INTEGER NOT NULL CHECK (lead_days BETWEEN 0 AND 730), " +
        "warranty_months INTEGER NOT NULL " +
        "CHECK (warranty_months BETWEEN 0 AND 120), " +
        "status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN " +
        "('submitted','accepted','rejected','expired','withdrawn')), " +
        "is_sample INTEGER NOT NULL DEFAULT 0, " +
        "created_at TEXT NOT NULL, expires_at TEXT, " +
        "quote_type TEXT NOT NULL DEFAULT 'firm' " +
        "CHECK (quote_type IN ('firm','indicative')), " +
        "version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1), " +
        "withdrawn_at TEXT, collar_status TEXT, " +
        "collar_reference_cents INTEGER, collar_ratio REAL, " +
        "collar_confirmed INTEGER NOT NULL DEFAULT 0, " +
        "UNIQUE (rfq_id, dealer_id))",
      "INSERT OR IGNORE INTO quotes_new (" + cols + ") SELECT " +
        cols + " FROM quotes",
      "DROP TABLE quotes",
      "ALTER TABLE quotes_new RENAME TO quotes",
      "CREATE INDEX IF NOT EXISTS idx_quotes_rfq ON quotes(rfq_id)",
      "CREATE INDEX IF NOT EXISTS idx_quotes_rfq_created " +
        "ON quotes(rfq_id, created_at, id)",
      "CREATE INDEX IF NOT EXISTS idx_quotes_dealer_rfq " +
        "ON quotes(dealer_id, rfq_id)",
      "CREATE INDEX IF NOT EXISTS idx_quotes_rfq_status " +
        "ON quotes(rfq_id, status)",
      // Discard the violation DROP TABLE recorded; foreign_key_check
      // is clean by now (rebuilt table is back under its name).
      "PRAGMA defer_foreign_keys = OFF",
    ]));
  }
  // Intake source CHECK predating screenshot/photo ('image')
  // cannot be widened by ADD COLUMN; rebuild once, same pattern
  // as quotes. Fresh databases already carry 'image' and skip.
  const intakeSql = probe.find((r) => r.t === "intake_sql");
  if (intakeSql && !String(intakeSql.name).includes("'image'")) {
    const cols = "id, actor_id, source_type, filename, content_hash, " +
      "redacted_content, status, extraction_json, guardrails_json, " +
      "confirmed_entity_type, confirmed_entity_id, created_at, " +
      "confirmed_at, confirm_claimed_at, confirm_claim_token";
    await group("intake-rebuild", () => batchSql([
      "PRAGMA defer_foreign_keys = ON",
      "CREATE TABLE IF NOT EXISTS intake_submissions_new (" +
        "id TEXT PRIMARY KEY, " +
        "actor_id TEXT NOT NULL REFERENCES participants(id), " +
        "source_type TEXT NOT NULL CHECK (source_type IN " +
        "('text','phone_note','email','csv','excel_csv','pdf_text'," +
        "'image_text','image','json','toml')), " +
        "filename TEXT, content_hash TEXT NOT NULL, " +
        "redacted_content TEXT NOT NULL, " +
        "status TEXT NOT NULL CHECK (status IN " +
        "('draft','needs_review','rejected','confirming','confirmed')), " +
        "extraction_json TEXT NOT NULL DEFAULT '{}', " +
        "guardrails_json TEXT NOT NULL DEFAULT '{}', " +
        "confirmed_entity_type TEXT, confirmed_entity_id TEXT, " +
        "created_at TEXT NOT NULL, confirmed_at TEXT, " +
        "confirm_claimed_at TEXT, confirm_claim_token TEXT)",
      "INSERT OR IGNORE INTO intake_submissions_new (" + cols +
        ") SELECT " + cols + " FROM intake_submissions",
      "DROP TABLE intake_submissions",
      "ALTER TABLE intake_submissions_new RENAME TO intake_submissions",
      "CREATE INDEX IF NOT EXISTS idx_intake_actor " +
        "ON intake_submissions(actor_id)",
      "CREATE INDEX IF NOT EXISTS idx_intake_hash " +
        "ON intake_submissions(actor_id, content_hash)",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_intake_confirmed_entity " +
        "ON intake_submissions(confirmed_entity_id) " +
        "WHERE confirmed_entity_id IS NOT NULL",
      "CREATE INDEX IF NOT EXISTS idx_intake_actor_created " +
        "ON intake_submissions(actor_id, created_at DESC, id DESC)",
      "CREATE INDEX IF NOT EXISTS idx_intake_actor_status_created " +
        "ON intake_submissions(actor_id, status, created_at DESC)",
      "PRAGMA defer_foreign_keys = OFF",
    ]));
  }
  // Additive tables/indexes, one batch per family (IF NOT EXISTS),
  // each with per-statement fallback: one rejected statement must
  // not roll back every other table (production, 2026-12-27).
  await group("ddl-core", () => batchSqlFallback([
    "CREATE TABLE IF NOT EXISTS trade_inspections (" +
    "id TEXT PRIMARY KEY, trade_id TEXT NOT NULL REFERENCES trades(id), " +
    "inspector_id TEXT NOT NULL REFERENCES participants(id), " +
    "serials_json TEXT NOT NULL DEFAULT '[]', " +
    "checklist_json TEXT NOT NULL DEFAULT '{}', " +
    "result TEXT NOT NULL CHECK (result IN ('pass','fail')), " +
    "notes_redacted TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS participant_applications (" +
    "participant_id TEXT PRIMARY KEY REFERENCES participants(id), " +
    "region TEXT NOT NULL, contact_email TEXT NOT NULL, " +
    "applied_at TEXT NOT NULL, decided_at TEXT)",
    "CREATE TABLE IF NOT EXISTS notifications (" +
    "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
    "recipient_id TEXT NOT NULL REFERENCES participants(id), " +
    "event_type TEXT NOT NULL CHECK (event_type IN " +
    "('rfq_published','quote_deadline','award','watchlist_alert'," +
    "'price_alert')), rfq_id TEXT, " +
    "detail_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, " +
    "read_at TEXT, channel TEXT NOT NULL DEFAULT 'in_app' " +
    "CHECK (channel IN ('in_app','webhook','email')), " +
    "status TEXT NOT NULL DEFAULT 'pending' " +
    "CHECK (status IN ('pending','sent','failed')), " +
    "attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, " +
    "sent_at TEXT, last_error TEXT)",
    // Notification indexes ride this batch (and the rebuild batch
    // below) instead of their own group: one less D1 call per
    // migration, same IF NOT EXISTS idempotence.
    "CREATE INDEX IF NOT EXISTS idx_notifications_recipient " +
    "ON notifications(recipient_id, id)",
    "CREATE INDEX IF NOT EXISTS idx_notifications_outbox " +
    "ON notifications(status, next_attempt_at, id)",
    // Activity is newest by event time: backfilled sample rows get
    // fresh ids with old created_at, so id order interleaves dates.
    "CREATE INDEX IF NOT EXISTS idx_audit_created_id " +
    "ON audit_events(created_at DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_audit_rfq_created_id " +
    "ON audit_events(rfq_id, created_at, id)",
    ...TRUST_TABLES_SQL,
  ]));
  await group("ddl-risk", () => batchSqlFallback([
    "CREATE TABLE IF NOT EXISTS risk_controls (" +
    "id TEXT PRIMARY KEY CHECK (id = 'global'), " +
    "trading_halted INTEGER NOT NULL DEFAULT 0 " +
    "CHECK (trading_halted IN (0,1)), " +
    "halt_reason TEXT NOT NULL DEFAULT '', updated_by TEXT, " +
    "updated_at TEXT)",
    "CREATE TABLE IF NOT EXISTS award_approvals (" +
    "id TEXT PRIMARY KEY, rfq_id TEXT NOT NULL REFERENCES rfqs(id), " +
    "quote_id TEXT NOT NULL REFERENCES quotes(id), " +
    "requested_by TEXT NOT NULL REFERENCES participants(id), " +
    "approver_id TEXT REFERENCES participants(id), " +
    "total_cents INTEGER NOT NULL CHECK (total_cents > 0), " +
    "threshold_cents INTEGER NOT NULL CHECK (threshold_cents > 0), " +
    "status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN " +
    "('pending','approved','rejected','expired','consumed')), " +
    "decided_by TEXT, decided_at TEXT, " +
    "trade_id TEXT REFERENCES trades(id), created_at TEXT NOT NULL, " +
    "expires_at TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS participant_exposure_limits (" +
    "participant_id TEXT PRIMARY KEY REFERENCES participants(id), " +
    "exposure_limit_cents INTEGER NOT NULL " +
    "CHECK (exposure_limit_cents > 0), updated_by TEXT, " +
    "updated_at TEXT)",
    "INSERT OR IGNORE INTO risk_controls (id, trading_halted) " +
    "VALUES ('global', 0)",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_award_approvals_pending " +
    "ON award_approvals(rfq_id, quote_id) WHERE status = 'pending'",
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_award_approvals_approved " +
    "ON award_approvals(rfq_id, quote_id) WHERE status = 'approved'",
    "CREATE INDEX IF NOT EXISTS idx_trades_buyer_status " +
    "ON trades(buyer_id, status)",
    "CREATE INDEX IF NOT EXISTS idx_trades_dealer_status " +
    "ON trades(dealer_id, status)",
  ]));
  await group("ddl-workspace", () => batchSqlFallback([
    ...ITEM7_TABLES_SQL,
  ]));
  // Part 3 (webhook delivery): additive columns on pre-delivery
  // databases. Distinct batch name; idempotent — probe first and
  // ALTER only what is missing, tolerating a concurrent isolate
  // that added the same column first. Fresh databases already
  // carry both columns (db/schema.sql / ITEM7_TABLES_SQL).
  await group("ddl-webhook-delivery-part3", async () => {
    const cols = (await db.prepare(
      "SELECT name FROM pragma_table_info('webhook_deliveries')")
      .all()).results.map((r) => r.name);
    if (!cols.length) return; // table absent: ddl-workspace retries
    const wantCols = { last_attempt_at: "TEXT",
      last_status_code: "INTEGER" };
    for (const [col, decl] of Object.entries(wantCols)) {
      if (cols.includes(col)) continue;
      try {
        await db.prepare("ALTER TABLE webhook_deliveries ADD COLUMN " +
          col + " " + decl).run();
      } catch (err) {
        if (!/duplicate column|already exists/i
            .test(String(err && err.message || err))) throw err;
      }
    }
  });
  await group("ddl-auth", () => batchSqlFallback([
    ...AUTH_TABLES_SQL,
  ]));
  await group("ddl-receipts", () => batchSqlFallback([
    ...RECEIPTS_DDL_SQL,
  ]));
  // Pre-alert databases have a notifications CHECK without the
  // watchlist/price alert event types; rebuild preserving rows.
  const notifSql = probe.find((r) => r.t === "notifications_sql");
  if (notifSql && !String(notifSql.name).includes("watchlist_alert"))
    await group("notifications-rebuild", () => batchSql([
      "DROP INDEX IF EXISTS idx_notifications_recipient",
      "DROP INDEX IF EXISTS idx_notifications_outbox",
      "DROP TABLE IF EXISTS notifications_old",
      "ALTER TABLE notifications RENAME TO notifications_old",
      "CREATE TABLE notifications (" +
        "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
        "recipient_id TEXT NOT NULL REFERENCES participants(id), " +
        "event_type TEXT NOT NULL CHECK (event_type IN " +
        "('rfq_published','quote_deadline','award','watchlist_alert'," +
        "'price_alert')), rfq_id TEXT, " +
        "detail_json TEXT NOT NULL DEFAULT '{}', " +
        "created_at TEXT NOT NULL, read_at TEXT, " +
        "channel TEXT NOT NULL DEFAULT 'in_app' " +
        "CHECK (channel IN ('in_app','webhook','email')), " +
        "status TEXT NOT NULL DEFAULT 'pending' " +
        "CHECK (status IN ('pending','sent','failed')), " +
        "attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, " +
        "sent_at TEXT, last_error TEXT)",
      "INSERT INTO notifications (id, recipient_id, event_type, " +
        "rfq_id, detail_json, created_at, read_at, channel, status, " +
        "attempts, next_attempt_at, sent_at, last_error) " +
        "SELECT id, recipient_id, event_type, rfq_id, detail_json, " +
        "created_at, read_at, channel, status, attempts, " +
        "next_attempt_at, sent_at, last_error FROM notifications_old",
      "DROP TABLE notifications_old",
      // Recreate the indexes dropped above, in this same batch.
      "CREATE INDEX IF NOT EXISTS idx_notifications_recipient " +
      "ON notifications(recipient_id, id)",
      "CREATE INDEX IF NOT EXISTS idx_notifications_outbox " +
      "ON notifications(status, next_attempt_at, id)",
    ]));
  // Backfills + seeds, three batches. All idempotent.
  await group("backfill-1", () => batchSqlFallback([
    // Global serial registry from pre-registry inspections (first
    // trade wins). json_each is built into SQLite/D1.
    "INSERT OR IGNORE INTO serial_registry (serial_normalized, " +
    "serial, trade_id, inspection_id, registered_by, status, " +
    "created_at, updated_at) SELECT upper(trim(j.value)), " +
    "trim(j.value), i.trade_id, i.id, i.inspector_id, 'active', " +
    "i.created_at, i.created_at FROM trade_inspections i, " +
    "json_each(i.serials_json) j ORDER BY i.created_at, i.id",
    // Pre-is_sample settled rows came from Sample trades only.
    "UPDATE market_observations SET is_sample = 1 " +
    "WHERE kind = 'settled' AND (source LIKE '%Sample%' OR " +
    "note LIKE '%Sample%')",
    "INSERT OR IGNORE INTO participants (id, name, role, kyb_status, " +
    "joined_at) VALUES ('buyer-2','Helios Compute','buyer','verified'," +
    "'2026-11-03T00:00:00.000Z'), ('buyer-3','Vertex Labs'," +
    "'buyer','verified','2026-11-04T00:00:00.000Z'), " +
    "('dealer-d','Ironpeak Trading','dealer','verified'," +
    "'2026-11-20T00:00:00.000Z'), ('dealer-e','Solstice Compute','dealer'," +
    "'verified','2026-11-24T00:00:00.000Z')",
  ]));
  await group("backfill-auth-seed", () => batchSqlFallback([
    AUTH_SEED_SQL, OWNER_SEED_SQL,
  ]));
  await group("backfill-cited-1", () => batchSqlFallback([
    CITED_TOPUP_SQL,
  ]));
  await group("backfill-cited-2", () => batchSqlFallback([
    CITED_TOPUP2_SQL,
  ]));
  await group("backfill-3", () => batchSqlFallback([
    SAMPLE_RFQS_TOPUP_SQL, SAMPLE_QUOTES_TOPUP_SQL,
    ...CONDITION_BACKFILL_SQL, ...SAMPLE_DISTRIBUTION_SQL,
    // Sample board must never look expired: open Sample RFQs whose
    // 48h deadline has passed roll forward 48h from migration time.
    // Real (non-Sample) deadlines are never touched.
    SAMPLE_DEADLINE_ROLL_SQL,
    ...SAMPLE_AUDIT_BACKFILL_SQL,
    ...NOTIFICATION_EPOCH_REPAIR_SQL,
    ...P2_REPAIR_SQL,
    "UPDATE notifications SET status='sent', " +
    "sent_at=COALESCE(sent_at,created_at) WHERE channel='in_app' " +
    "AND status='pending'",
  ]));
  await group("collar-backfill", async () => {
    const [rowsRes, obsRes] = await db.batch([
      db.prepare("SELECT q.id,q.unit_cents,q.shipping_cents,q.condition,q.grade," +
        "r.gpu,r.quantity,r.asset_type,r.condition_minimum,r.grade_minimum " +
        "FROM quotes q JOIN rfqs r ON r.id=q.rfq_id " +
        "WHERE q.collar_status IS NULL LIMIT 500"),
      db.prepare("SELECT gpu,condition,unit,metric,value_cents,value_low_cents," +
        "value_high_cents FROM market_observations WHERE kind='cited' " +
        "AND is_sample=0 AND metric IN ('median_ask','reference_value')")]);
    const rows = rowsRes.results, obs = obsRes.results;
    if (!rows.length) return;
    const refs = new Map();
    for (const q of rows) {
      const cond = String(conditionOf(q,"condition","grade")).toLowerCase();
      const unit = COLLAR_UNIT[q.asset_type||"node"]||"usd_per_node";
      const key=[q.gpu,unit,cond].join("|");
      if (!refs.has(key)) {
        let lane=obs.filter(o=>o.gpu===q.gpu&&o.unit===unit&&o.condition===cond);
        if (lane.some(o=>o.metric==="median_ask")) lane=lane.filter(o=>o.metric==="median_ask");
        const vals=lane.map(o=>o.value_cents ?? (o.value_low_cents!==null&&o.value_high_cents!==null?Math.round((o.value_low_cents+o.value_high_cents)/2):o.value_low_cents??o.value_high_cents)).filter(v=>Number.isInteger(v)&&v>0);
        refs.set(key, vals.length?medianCents(vals):null);
      }
    }
    const cfg=riskConfig({}); const stmts=[];
    for (const q of rows) {
      const landed=Math.round((q.unit_cents*q.quantity+q.shipping_cents)/q.quantity);
      const cond=String(conditionOf(q,"condition","grade")).toLowerCase();
      const ref=refs.get([q.gpu,COLLAR_UNIT[q.asset_type||"node"]||"usd_per_node",cond].join("|"));
      const status=ref===null?"no_reference":landed>ref*cfg.collar_high_multiplier?"above":landed<ref*cfg.collar_low_multiplier?"below":"within";
      stmts.push(db.prepare("UPDATE quotes SET collar_status=?,collar_reference_cents=?,collar_ratio=? WHERE id=?")
        .bind(status,ref,ref?Math.round(10000*landed/ref)/10000:null,q.id));
    }
    await db.batch(stmts);
  });
  await group("receipts-backfill", () => backfillReceipts(db));
  // Sample agents/feedback/chain seed: after backfill-3 so the
  // Sample participants and RFQs it references already exist.
  await group("ddl-agents-sample",
    () => seedSampleAgentsFeedback(db));
  await finish();
}

const SAMPLE = {
  rfq: {
    id: "rfq-sample-1", buyer_id: "buyer-1", gpu: "H100", quantity: 4,
    grade_minimum: "C", warranty_min_months: 12, max_lead_days: 45,
    delivery_city: "Austin", delivery_state: "TX",
    delivery_street: "1200 Sample Industrial Pkwy",
  },
  quotes: [
    { id: "quote-sample-a", dealer_id: "dealer-a", unit_cents: 20500000,
      shipping_cents: 0, grade: "C", lead_days: 90, warranty_months: 0 },
    { id: "quote-sample-b", dealer_id: "dealer-b", unit_cents: 21300000,
      shipping_cents: 0, grade: "C", lead_days: 30, warranty_months: 12 },
    { id: "quote-sample-c", dealer_id: "dealer-c", unit_cents: 21800000,
      shipping_cents: 0, grade: "B", lead_days: 40, warranty_months: 12 },
  ],
  sellRfq: {
    id: "rfq-sample-sell-1", buyer_id: "dealer-a", side: "sell",
    gpu: "A100", quantity: 8, grade_minimum: "B", warranty_min_months: 6,
    max_lead_days: 30, delivery_city: "Dallas", delivery_state: "TX",
    delivery_street: "4400 Sample Fleet Way",
  },
  sellQuotes: [
    { id: "quote-sample-sell-b", dealer_id: "dealer-b", unit_cents: 9200000,
      shipping_cents: 0, grade: "B", lead_days: 14, warranty_months: 6,
      expires_at: null },
    { id: "quote-sample-sell-c", dealer_id: "dealer-c", unit_cents: 9500000,
      shipping_cents: 0, grade: "B", lead_days: 21, warranty_months: 12,
      expires_at: null },
    { id: "quote-sample-sell-buyer", dealer_id: "buyer-1",
      unit_cents: 9000000, shipping_cents: 0, grade: "B", lead_days: 10,
      warranty_months: 6,
      // Relative to reset time (see handleReset): placed after the
      // sell request opens, expired before the reset completes.
      expires_offset_hours: -2 },
  ],
};

// Agent identity
// Every automated surface acts under its own agent UID, owned by a
// verified participant, with narrow scopes. Agents can never bind an
// award or release settlement. Every agent-authenticated request
// (reads included), every identifiable agent credential failure, and
// agent create/revoke are written to the immutable hash-chained
// agent_actions log (see the handleApi wrapper). Confidence thresholds:
// >= CONFIDENCE_AUTO_THRESHOLD (0.95) auto, >= CONFIDENCE_REVIEW_FLOOR
// (0.90) human review, below floor human review mandatory and agents
// cannot confirm. See docs/AGENT_IDENTITY.md.
const AGENT_SURFACES = ["web", "cli", "api", "email", "phone", "mcp"];
const AGENT_SCOPES = ["read", "intake:create", "intake:confirm",
  "rfq:create", "quote:create", "feedback:create"];
const AGENT_FORBIDDEN_SCOPES = ["award:bind", "settlement:release"];

// Build one hash-chained log insert. prev_hash is read first; the
// UNIQUE(prev_hash) index makes a concurrent append fail instead of
// forking the chain, and callers retry with the new head.
async function agentLogStmt(db, agentUid, ownerId, { action,
    entity_type = null, entity_id = null, payload = {},
    confidence = null, threshold_decision = "auto", outcome = "ok" }) {
  const payloadHash = await sha256Hex(canonical(payload));
  const last = await db.prepare(
    "SELECT entry_hash FROM agent_actions ORDER BY id DESC LIMIT 1").first();
  const prevHash = last ? last.entry_hash : "GENESIS";
  const createdAt = nowIso();
  const entry = { agent_uid: agentUid, owner_id: ownerId,
    action, entity_type, entity_id, payload_hash: payloadHash,
    confidence, threshold_decision, outcome, prev_hash: prevHash,
    created_at: createdAt };
  const entryHash = await sha256Hex(prevHash + canonical(entry));
  const stmt = db.prepare(
    "INSERT INTO agent_actions (agent_uid, owner_id, action, entity_type, " +
    "entity_id, payload_hash, confidence, threshold_decision, outcome, " +
    "prev_hash, entry_hash, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(agentUid, ownerId, action, entity_type, entity_id,
      payloadHash, confidence, threshold_decision, outcome, prevHash,
      entryHash, createdAt);
  return { stmt, entryHash };
}
// Append a log entry, optionally in the same transaction as the
// mutation it records (makeStmts), retrying on chain-head races.
// A failed batch rolls the mutation back too: no unlogged write.
async function appendAgentLog(db, agentUid, ownerId, fields,
    makeStmts = null) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const { stmt, entryHash } =
      await agentLogStmt(db, agentUid, ownerId, fields);
    try {
      if (makeStmts) await db.batch([...makeStmts(), stmt]);
      else await stmt.run();
      return entryHash;
    } catch (e) {
      if (!/unique|constraint/i.test(String(e && e.message || e)) ||
          attempt === 7) throw e;
    }
  }
}
async function logAgentAction(db, auth, fields) {
  if (!auth || !auth.agent) return null;
  const entryHash = await appendAgentLog(db, auth.agent.agent_uid,
    auth.actor, fields);
  // The handleApi wrapper logs a generic entry only when no handler
  // already recorded this request with richer detail.
  auth._agentLogCount = (auth._agentLogCount || 0) + 1;
  return entryHash;
}
async function authenticateAgent(request, db, ctx = null) {
  const agentUid = request.headers.get("x-agent-uid") || "";
  const token = request.headers.get("x-agent-token") || "";
  if (!agentUid) return null;
  const row = await db.prepare(
    "SELECT a.*, p.role AS owner_role, p.name AS owner_name, " +
    "p.kyb_status FROM agents a JOIN participants p " +
    "ON p.id = a.owner_participant_id WHERE a.agent_uid = ?")
    .bind(agentUid).first();
  // Unknown UID: not identifiable (no agent row to attach a log
  // entry to), so this failure cannot be recorded in the chain.
  if (!row) return fail(401, "unknown agent uid", "unauthorized");
  // Identifiable credential failures are recorded against the agent
  // (payload is method+path only, never the presented token).
  // Best-effort: a log failure never turns a refusal into a grant.
  const authFail = async (status, message, code, outcome) => {
    try {
      await appendAgentLog(db, row.agent_uid, row.owner_participant_id, {
        action: "agent:auth", entity_type: "route",
        entity_id: new URL(request.url).pathname,
        payload: { method: request.method,
          path: new URL(request.url).pathname, outcome },
        threshold_decision: "rejected", outcome });
    } catch (e) {
      console.error(JSON.stringify({ level: "error",
        message: "agent auth-failure log failed: " +
          String(e && e.message || e) }));
    }
    return fail(status, message, code);
  };
  if (!token)
    return authFail(401, "x-agent-token header required",
      "unauthorized", "missing_token");
  const presented = await sha256Hex(token);
  if (!timingSafeEqualHex(presented, row.token_hash))
    return authFail(401, "invalid agent token", "unauthorized",
      "invalid_token");
  if (row.status !== "active")
    return authFail(403, "agent is revoked", "agent_revoked",
      "agent_revoked");
  if (row.kyb_status !== "verified")
    return authFail(403, "agent owner is not KYB-verified",
      "not_verified", "owner_not_verified");
  await db.prepare("UPDATE agents SET last_seen_at = ? WHERE agent_uid = ?")
    .bind(nowIso(), agentUid).run();
  const auth = { role: row.owner_role, actor: row.owner_participant_id,
    participant: { id: row.owner_participant_id, name: row.owner_name,
      role: row.owner_role, kyb_status: row.kyb_status },
    agent: { agent_uid: row.agent_uid, name: row.name,
      surface: row.surface, scopes: JSON.parse(row.scopes_json || "[]") },
    _agentLogCount: 0 };
  if (ctx) ctx.agentAuth = auth;
  return auth;
}
function agentView(row) {
  return { agent_uid: row.agent_uid,
    owner_participant_id: row.owner_participant_id, name: row.name,
    surface: row.surface, scopes: JSON.parse(row.scopes_json || "[]"),
    status: row.status, sample: !!row.is_sample,
    created_at: row.created_at,
    last_seen_at: row.last_seen_at, revoked_at: row.revoked_at };
}
async function handleCreateAgent(db, auth, body) {
  if (auth.agent)
    return fail(403, "agents cannot create agents", "forbidden");
  if (!["buyer", "dealer"].includes(auth.role))
    return fail(403, "only buyer/dealer companies can create agents",
      "forbidden");
  if (!body || typeof body !== "object")
    return fail(400, "JSON body required", "invalid_body");
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "";
  if (!name) return fail(422, "name is required", "invalid_name");
  const surface = String(body.surface || "api").toLowerCase();
  if (!AGENT_SURFACES.includes(surface))
    return fail(422, "surface must be " + AGENT_SURFACES.join("|"),
      "invalid_surface");
  const scopes = body.scopes === undefined
    ? ["read", "intake:create"]
    : Array.isArray(body.scopes) ? [...new Set(body.scopes)] : body.scopes;
  if (!Array.isArray(scopes) || !scopes.length)
    return fail(422, "scopes must be a non-empty array", "invalid_scopes");
  for (const sc of scopes) {
    if (AGENT_FORBIDDEN_SCOPES.includes(sc))
      return fail(422, "scope " + sc + " can never be granted to an agent; " +
        "binding and settlement release are human-only", "forbidden_scope");
    if (!AGENT_SCOPES.includes(sc))
      return fail(422, "unknown scope (allowed: " +
        AGENT_SCOPES.join(", ") + ")", "invalid_scopes");
  }
  const agentUid = crypto.randomUUID();
  const token = "agt_" + crypto.randomUUID().replace(/-/g, "") +
    crypto.randomUUID().replace(/-/g, "");
  const when = nowIso();
  const tokenHash = await sha256Hex(token);
  // Registry row + agent:create chain entry + audit row commit
  // together (or none do): log covers the agent's whole lifecycle,
  // token stored hash-only.
  await appendAgentLog(db, agentUid, auth.actor, {
    action: "agent:create", entity_type: "agent", entity_id: agentUid,
    payload: { name, surface, scopes }, outcome: "created" },
  () => [db.prepare(
    "INSERT INTO agents (agent_uid, owner_participant_id, name, surface, " +
    "scopes_json, token_hash, status, created_at) VALUES (?,?,?,?,?,?,?,?)")
    .bind(agentUid, auth.actor, name, surface, JSON.stringify(scopes),
      tokenHash, "active", when),
  auditStmt(db, "system", "agent", agentUid, auth.actor,
    "agent_created", { name, surface, scopes }, when)]);
  const row = await db.prepare("SELECT * FROM agents WHERE agent_uid = ?")
    .bind(agentUid).first();
  return json({ agent: agentView(row), agent_token: token,
    note: "Store this token now; only its SHA-256 hash is kept and it " +
      "cannot be shown again." }, 201);
}
async function handleListAgents(db, auth) {
  if (auth.agent)
    return fail(403, "agents cannot list agents", "forbidden");
  if (!["buyer", "dealer"].includes(auth.role))
    return fail(403, "only buyer/dealer companies have agents",
      "forbidden");
  const rows = (await db.prepare(
    "SELECT * FROM agents WHERE owner_participant_id = ? " +
    "ORDER BY created_at DESC").bind(auth.actor).all()).results;
  // Grantable lists come from the server so Settings can never offer
  // a scope the API would reject (award:bind / settlement:release
  // are never grantable and never listed).
  return json({ agents: rows.map(agentView),
    grantable_scopes: AGENT_SCOPES, surfaces: AGENT_SURFACES });
}
async function handleRevokeAgent(db, auth, agentUid) {
  if (auth.agent)
    return fail(403, "agents cannot revoke agents", "forbidden");
  const row = await db.prepare(
    "SELECT * FROM agents WHERE agent_uid = ? AND owner_participant_id = ?")
    .bind(agentUid, auth.actor).first();
  if (!row) return fail(404, "agent not found", "not_found");
  // Revocation + agent:revoke chain entry + gated audit row commit
  // together; repeat revoke still recorded in chain as attempt,
  // audit row exactly once.
  const alreadyRevoked = row.status === "revoked";
  const when = nowIso();
  await appendAgentLog(db, agentUid, auth.actor, {
    action: "agent:revoke", entity_type: "agent", entity_id: agentUid,
    payload: { already_revoked: alreadyRevoked },
    outcome: alreadyRevoked ? "already_revoked" : "revoked" },
  alreadyRevoked ? null : () => [db.prepare(
    "UPDATE agents SET status = 'revoked', revoked_at = ? " +
    "WHERE agent_uid = ? AND owner_participant_id = ? " +
    "AND status = 'active'").bind(when, agentUid, auth.actor),
  auditStmtGated(db, "system", "agent", agentUid, auth.actor,
    "agent_revoked", { name: row.name }, when,
    "EXISTS (SELECT 1 FROM agents WHERE agent_uid = ? " +
    "AND revoked_at = ?)", [agentUid, when])]);
  const after = await db.prepare("SELECT * FROM agents WHERE agent_uid = ?")
    .bind(agentUid).first();
  return json({ agent: agentView(after) });
}
async function handleAgentActions(db, auth, agentUid, url) {
  const row = await db.prepare(
    "SELECT * FROM agents WHERE agent_uid = ? AND owner_participant_id = ?")
    .bind(agentUid, auth.actor).first();
  if (!row) return fail(404, "agent not found", "not_found");
  const limit = pageParam(url, "limit", 100, 1, 500);
  if (limit === null)
    return fail(422, "limit must be an integer 1-500", "invalid_limit");
  const before = pageParam(url, "before", null, 1, Number.MAX_SAFE_INTEGER);
  if (url.searchParams.get("before") !== null && before === null)
    return fail(422, "before must be an action id cursor", "invalid_cursor");
  const rows = (await db.prepare(
    "SELECT * FROM agent_actions WHERE agent_uid = ? " +
    (before ? "AND id < ? " : "") +
    "ORDER BY id DESC LIMIT ?")
    .bind(...(before ? [agentUid, before, limit + 1]
      : [agentUid, limit + 1])).all()).results;
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return json({ agent_uid: agentUid, actions: page,
    has_more: hasMore,
    next_before: hasMore && page.length ? page[page.length - 1].id : null });
}
// Recompute every hash link. Shared by the participant verdict
// endpoint and the owner Agents & feedback verify button.
async function verifyAgentChain(db) {
  const rows = (await db.prepare(
    "SELECT * FROM agent_actions ORDER BY id").all()).results;
  let prev = "GENESIS";
  for (const r of rows) {
    const entry = { agent_uid: r.agent_uid, owner_id: r.owner_id,
      action: r.action, entity_type: r.entity_type,
      entity_id: r.entity_id, payload_hash: r.payload_hash,
      confidence: r.confidence, threshold_decision: r.threshold_decision,
      outcome: r.outcome, prev_hash: r.prev_hash,
      created_at: r.created_at };
    const expect = await sha256Hex(r.prev_hash + canonical(entry));
    if (r.prev_hash !== prev || expect !== r.entry_hash)
      return { ok: false, broken_at: r.id, count: rows.length };
    prev = r.entry_hash;
  }
  return { ok: true, broken_at: null, count: rows.length };
}
async function handleAuditVerify(db, auth) {
  if (auth.role === "market")
    return fail(403, "market role cannot verify audit", "forbidden");
  const v = await verifyAgentChain(db);
  // Global entry count/head would reveal other participants' agent
  // activity timing; participants get the verdict only.
  return json({ ok: v.ok, broken_at: v.broken_at });
}
async function handleReviewQueue(db, auth) {
  if (auth.role === "market")
    return fail(403, "market role cannot view review queue", "forbidden");
  const [intakeRes, actionRes] = await db.batch([
    db.prepare(
      "SELECT * FROM intake_submissions WHERE actor_id = ? " +
      "AND status = 'needs_review' ORDER BY created_at DESC")
      .bind(auth.actor),
    db.prepare(
      "SELECT * FROM agent_actions WHERE owner_id = ? " +
      "AND threshold_decision = 'human_review' ORDER BY id DESC LIMIT 100")
      .bind(auth.actor),
  ]);
  const intakes = intakeRes.results;
  const actions = actionRes.results;
  return json({ review_queue: intakes.map((r) => intakeView(r)),
    agent_actions_pending_review: actions });
}

// View models
const TRADE_ONLY_EVENTS = new Set(["settlement_transition",
  "dispute_frozen", "dispute_resolved", "inspection_recorded",
  "document_added", "document_esign_stub", "logistics_updated",
  "serials_registered", "serial_released", "trade_cancelled",
  "receipt_issued", "receipt_correction"]);
function auditRowVisible(row, auth, trade, creatorId) {
  if (TRADE_ONLY_EVENTS.has(row.event)) {
    return !!(trade && (auth.actor === trade.buyer_id ||
      auth.actor === trade.dealer_id));
  }
  // Four-eyes approval rows: creator and the acting approver only.
  // The mere existence of an approval request tells a rival bidder
  // the creator picked a quote above the threshold (and, when the
  // rival's own total is below it, that the pick was not them) —
  // a pre-award blindness break even with detail fields stripped.
  if (row.event.startsWith("award_approval_")) {
    return creatorId === auth.actor || row.actor_id === auth.actor;
  }
  if (creatorId === auth.actor || row.actor_id === auth.actor) return true;
  // Trade party (winner) sees award/settlement, never rival quote
  // lifecycle count/timing: rank-only feedback stays rank-only.
  if (QUOTE_LIFECYCLE_EVENTS.has(row.event)) return false;
  if (trade && (auth.actor === trade.buyer_id || auth.actor === trade.dealer_id)) return true;
  // Allowlist for non-creators: existence of award/approval/reset and
  // rival lifecycle events is itself blind information.
  return ["rfq_created", "rfq_deadline_extended"].includes(row.event);
}
// intake_confirmed belongs here: confirming a quote via intake is a
// quote submission, so rival bidders must not learn it happened.
const QUOTE_LIFECYCLE_EVENTS = new Set(["quote_submitted",
  "quote_withdrawn", "quote_resubmitted", "quote_converted_to_firm",
  "intake_confirmed"]);
// Identity rule: dealer_id/dealer_name are OMITTED unless
// opts.revealIdentity (own quote, winning quote shown to a trade
// party after award, or owner view). Everyone else gets only the
// anonymised label ("Quote 1", ...; "Your quote" for the bidder).
// opts.asOf freezes the expiry check at a past instant (the award
// time), so a quote live at award does not flip to non-compliant
// afterwards and rewrite the ranking retroactively.
function quoteView(rfq, q, opts = {}) {
  const reasons = [];
  const condition = conditionOf(q, "condition", "grade");
  const conditionMinimum = conditionOf(rfq, "condition_minimum",
    "grade_minimum");
  if (CONDITION_RANK[condition] < CONDITION_RANK[conditionMinimum])
    reasons.push("condition " + condition + " below minimum " +
      conditionMinimum);
  if (q.lead_days > rfq.max_lead_days)
    reasons.push("lead time " + q.lead_days + "d exceeds max " + rfq.max_lead_days + "d");
  if (q.warranty_months < rfq.warranty_min_months)
    reasons.push("warranty " + q.warranty_months + "mo below floor " +
      rfq.warranty_min_months + "mo");
  // Expiry only retires a still-submitted quote: an accepted/rejected
  // quote past its expires_at keeps its award outcome, it does not
  // flip to "Expired" after the fact. A submitted quote can expire
  // while its RFQ stays open for other bids — display_status/label
  // say exactly that so the two states never read as a contradiction.
  const expiredAt = !!(q.expires_at &&
    q.expires_at <= (opts.asOf || nowIso()));
  // With an asOf (award instant) expiry is judged then, even for the
  // accepted/rejected rows it produced; without one, only a still-
  // submitted quote can be expired now.
  const expired = q.status === "expired" ||
    (expiredAt && (q.status === "submitted" || !!opts.asOf));
  if (expired) reasons.push("expired");
  const displayStatus = ["accepted", "rejected", "withdrawn"]
    .includes(q.status) ? q.status : expired ? "expired" : q.status;
  const displayLabel = displayStatus === "expired" ? "Quote expired"
    : q.status === "submitted" ? "Live"
    : q.status === "accepted" ? "Accepted"
    : q.status === "rejected" ? "Not selected"
    : q.status === "withdrawn" ? "Withdrawn" : q.status;
  // Landed total is EXACT: unit*quantity + shipping. Landed unit is the
  // total divided by quantity, rounded to the nearest cent for display
  // and the price mark; landed_remainder_cents discloses the rounding
  // residue (total - unit*quantity, within +/- quantity/2 cents) so no
  // shipping cent is ever silently dropped or invented.
  const landedTotal = q.unit_cents * rfq.quantity + q.shipping_cents;
  const landedUnit = Math.round(landedTotal / rfq.quantity);
  const reveal = !!opts.revealIdentity;
  return {
    // Anonymised views carry only the opaque alias, never the real
    // id (seeded ids encode the dealer). Reveal = own / winner to a
    // trade party / owner, and keeps the real id.
    id: reveal ? q.id : anonQuoteId(q.rfq_id || rfq.id, q.id),
    rfq_id: q.rfq_id,
    label: opts.label || null,
    anonymised: !reveal, identity_revealed: reveal,
    is_own: !!opts.isOwn,
    ...(reveal ? { dealer_id: q.dealer_id,
      dealer_name: q.dealer_name,
      // Bidder role only where identity is already revealed (own /
      // winner / owner): pre-award it would narrow the anonymity set.
      bidder_role: q.dealer_role || opts.bidderRole || null,
      dealer_role: q.dealer_role || opts.bidderRole || null } : {}),
    unit_cents: q.unit_cents, shipping_cents: q.shipping_cents,
    landed_unit_cents: landedUnit,
    landed_total_cents: landedTotal,
    landed_remainder_cents: landedTotal - landedUnit * rfq.quantity,
    grade: condition, condition,
    lead_days: q.lead_days, warranty_months: q.warranty_months,
    // compliant = terms only (condition/lead/warranty/expiry).
    // Awardability is separate: only a live FIRM compliant quote can
    // win. Indicative quotes are labelled price indications, never
    // awardable as-is.
    compliant: reasons.length === 0, reasons, status: q.status,
    display_status: displayStatus, display_label: displayLabel,
    status_explanation: displayStatus === "expired"
      ? "This quote expired" + (q.expires_at
          ? " at " + q.expires_at : "") +
        "; the request itself may still be open for other bids."
      : displayLabel + ".",
    rfq_status: rfq.status || null,
    quote_type: q.quote_type === "indicative" ? "indicative" : "firm",
    indicative: q.quote_type === "indicative",
    awardable: q.quote_type !== "indicative" &&
      q.status === "submitted" && reasons.length === 0,
    version: q.version || 1,
    withdrawn_at: q.withdrawn_at || null,
    price_collar: q.collar_status ? {
      status: q.collar_status,
      flagged: q.collar_status === "above" || q.collar_status === "below",
      reference_cents: q.collar_reference_cents ?? null,
      ratio: q.collar_ratio ?? null,
      confirmed: !!q.collar_confirmed,
    } : { status: "not_checked", flagged: false,
      reference_cents: null, ratio: null, confirmed: false },
    sample: !!q.is_sample, created_at: q.created_at,
    expires_at: q.expires_at || null, expired,
  };
}

// Post-award rank feedback
// After award, each bidder learns ONLY their own outcome and rank:
// FIRM compliant bids rank by exact landed total (unit*quantity +
// shipping, ascending), ties share a rank (1,2,2,4), rank 2 is the
// "cover" bid. Indicative, withdrawn and non-compliant (incl.
// expired-at-award) bids are UNRANKED with an explicit exclusion —
// they never enter the ranked pool and never shift anyone's rank.
// No rival price, identity, terms or winner is ever included.
// Compliance is judged as of the award instant, so later expiry
// cannot rewrite it. Returns null pre-award, for the creator, and
// for non-bidders. total_bidder_count counts every quote row on the
// RFQ (firm + indicative + withdrawn); ranked_bidder_count counts
// only the firm compliant pool that ranks are drawn from.
function rankLabel(rank, tied) {
  if (rank === 1) return tied ? "tied for best" : "best";
  if (rank === 2) return "cover (second)";
  if (rank === 3) return "third";
  const s = ["th", "st", "nd", "rd"], v = rank % 100;
  return rank + (s[(v - 20) % 10] || s[v] || s[0]);
}
function computeMyResult(rfq, quoteRows, actor, tradeRow) {
  if (!tradeRow || !actor || actor === rfq.buyer_id) return null;
  const own = quoteRows.find((q) => q.dealer_id === actor);
  if (!own) return null;
  const asOf = tradeRow.created_at;
  // Ranked pool: firm bids that were live at award (accepted winner
  // + rejected firm losers) and compliant at that instant.
  const pool = quoteRows.filter((q) =>
    (q.status === "accepted" || q.status === "rejected") &&
    q.quote_type !== "indicative");
  const rankedViews = pool
    .map((q) => quoteView(rfq, q, { asOf }))
    .filter((v) => v.compliant);
  const ownView = quoteView(rfq, own,
    { asOf, isOwn: true, revealIdentity: true });
  const base = {
    rfq_id: rfq.id,
    outcome: tradeRow.quote_id === own.id ? "won" : "lost",
    quote_type: ownView.quote_type,
    status: own.status,
    compliant: ownView.compliant,
    reasons: ownView.reasons,
    basis: (rfq.side || "buy") === "sell" ? "highest_landed_bid" : "landed_cost",
    awarded_at: tradeRow.created_at,
    // Settlement state only (e.g. cancelled), so a losing bidder's
    // rank feedback can explain a cancelled trade. No winner
    // identity or price: rank-only feedback stays rank-only.
    trade_status: tradeRow.status || null,
    trade_cancelled: tradeRow.status === "cancelled",
  };
  const exclusion = own.status === "withdrawn" ? "withdrawn"
    : ownView.indicative ? "indicative"
    : !ownView.compliant ? "non_compliant"
    : !(own.status === "accepted" || own.status === "rejected")
      ? "not_live_at_award" : null;
  if (exclusion)
    return { ...base, rank: null, tied: false,
      ranked: false, exclusion,
      label: "unranked (" + exclusion.replace(/_/g, "-") + ")" };
  const sell = (rfq.side || "buy") === "sell";
  const rank = 1 + rankedViews.filter((v) => sell
    ? v.landed_total_cents > ownView.landed_total_cents
    : v.landed_total_cents < ownView.landed_total_cents).length;
  const tied = rankedViews.some((v) =>
    v.id !== anonQuoteId(rfq.id, own.id) &&
    v.landed_total_cents === ownView.landed_total_cents);
  // A tied loser told rank 1/tied learns the winner's exact total
  // (their own). Suppress rank in that case; winner may know.
  if (tied && base.outcome === "lost")
    return { ...base, rank: null, tied: false, ranked: true,
      exclusion: null, label: "lost" };
  return { ...base, rank, tied,
    ranked: true, exclusion: null, label: rankLabel(rank, tied) };
}

// Invited bidders: invited_dealers is a JSON array of participant ids
// chosen by the creator. Only the creator ever sees the list itself
// (who else was invited is rival information); an invited bidder sees
// only that they are invited. Uninvited bidders see nothing at all.
function invitedList(rfq) {
  // Match SQL json_each visibility even for legacy rows: accept a
  // JSON array, a scalar participant id, a double-encoded array,
  // or an array with a trailing comma. Otherwise such a row could
  // appear in list SQL but 404 in detail.
  if (Array.isArray(rfq.invited_dealers))
    return rfq.invited_dealers.filter((x) => typeof x === "string");
  let raw = rfq.invited_dealers || "[]";
  for (let depth = 0; depth < 3; depth++) {
    try {
      const v = JSON.parse(raw);
      if (Array.isArray(v))
        return v.filter((x) => typeof x === "string");
      if (typeof v === "string") {
        if (v.trim().startsWith("[")) { raw = v; continue; }
        return v ? [v] : [];
      }
      return [];
    } catch {
      const repaired = String(raw).replace(/,\s*([\]}])/g, "$1");
      if (repaired === raw) return [];
      raw = repaired;
    }
  }
  return [];
}
function isInvited(rfq, actor) {
  return !!actor && invitedList(rfq).includes(actor);
}
// SQL form of the same rule, enforced in WHERE clauses (alias r = rfqs).
const INVITED_EXISTS_R =
  "EXISTS (SELECT 1 FROM json_each(CASE " +
  "WHEN json_type(r.invited_dealers) = 'text' AND " +
  "json_extract(r.invited_dealers, '$') LIKE '[%' " +
  "THEN json_extract(r.invited_dealers, '$') " +
  "ELSE r.invited_dealers END) je WHERE je.value = ?)";
async function hasQuoted(db, rfqId, actor) {
  if (!actor) return false;
  return !!(await db.prepare(
    "SELECT 1 AS x FROM quotes WHERE rfq_id = ? AND dealer_id = ?")
    .bind(rfqId, actor).first());
}
// Creator, invited bidder, or someone who already quoted (legacy rows
// created before invite lists existed) may see the RFQ. Nobody else.
async function canSeeRfq(db, rfq, auth) {
  return auth.actor === rfq.buyer_id || isInvited(rfq, auth.actor) ||
    await hasQuoted(db, rfq.id, auth.actor);
}

function rfqView(rfq, auth) {
  const view = {
    id: rfq.id, side: rfq.side || "buy",
    is_creator: !!(auth.actor && auth.actor === rfq.buyer_id),
    gpu: rfq.gpu, quantity: rfq.quantity,
    grade_minimum: conditionOf(rfq, "condition_minimum", "grade_minimum"),
    condition_minimum: conditionOf(rfq, "condition_minimum",
      "grade_minimum"),
    warranty_min_months: rfq.warranty_min_months,
    max_lead_days: rfq.max_lead_days,
    // Dealers/bidders see country + region/state only, never city or
    // street pre-award (city hidden for non-US too). delivery_state is
    // a USPS code for US delivery and null otherwise — a foreign code
    // is never presented as a US state.
    delivery_country: rfq.delivery_country || "US",
    delivery_region: rfq.delivery_region ||
      ((rfq.delivery_country || "US") === "US" ? rfq.delivery_state : null),
    delivery_state: (rfq.delivery_country || "US") === "US"
      ? rfq.delivery_state : null,
    status: rfq.status, sample: !!rfq.is_sample, created_at: rfq.created_at,
    asset_type: rfq.asset_type || "node",
    catalog_sku: rfq.catalog_sku || null,
    config: { ram_gb_min: rfq.ram_gb_min ?? null,
      nic_gbps: rfq.nic_gbps ?? null, cooling: rfq.cooling || null },
    quote_deadline_at: rfq.quote_deadline_at || null,
    quote_deadline_passed: !!(rfq.quote_deadline_at &&
      rfq.quote_deadline_at <= nowIso()),
    seconds_to_deadline: rfq.quote_deadline_at
      ? Math.floor((Date.parse(rfq.quote_deadline_at) - Date.now()) / 1000)
      : null,
  };
  if (auth.actor && auth.actor === rfq.buyer_id) {
    view.creator_id = rfq.buyer_id; view.creator_name = rfq.buyer_name;
    view.buyer_id = rfq.buyer_id; view.buyer_name = rfq.buyer_name;
    view.invited_dealers = invitedList(rfq);
  }
  else if (isInvited(rfq, auth.actor)) view.invited = true;
  // City/street: the RFQ creator only. Everyone else gets country +
  // region/state, always.
  if (auth.actor && auth.actor === rfq.buyer_id) {
    view.delivery_city = rfq.delivery_city;
    view.delivery_street = rfq.delivery_street;
  }
  return view;
}

function tradeView(t, auth, contacts) {
  const frozen = !!(t.dispute_frozen);
  return {
    id: t.id, rfq_id: t.rfq_id, quote_id: t.quote_id,
    buyer_id: t.buyer_id, dealer_id: t.dealer_id, dealer_name: t.dealer_name,
    payer_id: t.buyer_id, payee_id: t.dealer_id,
    // Winning bidder (quote author), revealed post-award to parties
    // only: tradeView is never served to non-parties except owner.
    winner_id: t.winner_id || null, winner_name: t.winner_name || null,
    buyer_name: t.buyer_name || null,
    counterparty_id: auth && auth.actor === t.buyer_id ? t.dealer_id
      : auth && auth.actor === t.dealer_id ? t.buyer_id : null,
    counterparty_name: auth && auth.actor === t.buyer_id
      ? (t.dealer_name || null)
      : auth && auth.actor === t.dealer_id
        ? (t.buyer_name || null) : null,
    counterparty_contact_email: (() => {
      if (!auth || !contacts) return null;
      const other = auth.actor === t.buyer_id ? t.dealer_id
        : auth.actor === t.dealer_id ? t.buyer_id : null;
      return other ? (contacts[other] || null) : null;
    })(),
    unit_cents: t.unit_cents, quantity: t.quantity,
    // Binding total is never blank: fall back to unit x quantity
    // if a legacy row somehow lacks the server-derived total.
    total_cents: t.total_cents ??
      (t.unit_cents && t.quantity ? t.unit_cents * t.quantity : null),
    status: t.status,
    winner_lead_days: t.winner_lead_days ?? null,
    // ETA fallback: award date + winning quote lead time, until
    // real logistics ETA is recorded.
    expected_eta_at: t.eta_at || (t.created_at &&
      Number.isInteger(t.winner_lead_days)
      ? new Date(Date.parse(t.created_at) +
          t.winner_lead_days * 86400000).toISOString() : null),
    // Sample = seeded RFQ or a Sample login on either side (QA/demo).
    sample: !!(t.rfq_is_sample || t.buyer_is_sample ||
      t.dealer_is_sample),
    payment_evidence: {
      reference: t.payment_reference || null,
      document_id: t.payment_evidence_document_id || null,
      recorded_at: t.payment_evidence_at || null,
      recorded_by: t.payment_evidence_by || null,
      note: "Payment evidence is party-recorded metadata; it is " +
        "not verified with any bank or escrow provider.",
    },
    platform_fee_bps: t.platform_fee_bps ?? 0,
    platform_fee_cents: t.platform_fee_cents ?? 0,
    // While frozen the parties have no legal settlement moves; only an
    // operator/owner resolve clears the freeze (it moves no money).
    legal_next: frozen ? [] : (SETTLEMENT_TRANSITIONS[t.status] || []),
    dispute_frozen: frozen,
    dispute_reason: frozen ? (t.dispute_reason || null) : null,
    dispute_frozen_at: t.dispute_frozen_at || null,
    dispute_frozen_by: t.dispute_frozen_by || null,
    dispute_resolved_at: t.dispute_resolved_at || null,
    dispute_resolved_by: t.dispute_resolved_by || null,
    logistics: {
      carrier: t.carrier || null,
      tracking_number: t.tracking_number || null,
      eta_at: t.eta_at || null,
      updated_at: t.logistics_updated_at || null,
      updated_by: t.logistics_updated_by || null,
    },
    insurance: {
      provider: t.insurance_provider || null,
      policy_ref: t.insurance_policy_ref || null,
      coverage_cents: t.insurance_coverage_cents ?? null,
      evidence_document_id: t.insurance_evidence_document_id || null,
      note: "Insurance evidence is party-recorded metadata/hash; " +
        "coverage is not verified with any insurer.",
    },
    created_at: t.created_at, settled_at: t.settled_at,
  };
}

const IDENTITY_DETAIL_KEYS = new Set(["dealer_id", "dealer_name",
  "winner_id", "winner_name", "payee_id", "payee_name", "bidder_id",
  "bidder_name", "actor_id", "actor_name", "participant_id",
  "participant_name", "approver_id", "decided_by", "uploaded_by",
  "signer_id", "inspector_id", "creator_id", "creator_name",
  "buyer_id", "buyer_name", "requested_by", "org_name", "submitter",
  "submitter_name", "requested_by_name", "approver_name", "name",
  "registered_by", "released_by", "updated_by", "dispute_frozen_by",
  "dispute_resolved_by", "recipient_id", "recipient_name",
  "invited_dealers", "invited_participants", "contact_email",
  "email", "company", "company_name", "counterparty",
  "counterparty_name", "buyer", "seller", "winner", "loser",
  "creator", "contact", "phone", "street", "city"]);
// Any *_id / *_name / *_by detail key is identity-bearing unless it is
// one of the opaque entity references auditView aliases separately.
const IDENTITY_KEY_RE = /(?:^|_)(?:id|name|by)$/;
const SAFE_DETAIL_ID_KEYS = new Set(["quote_id", "entity_id",
  "trade_id", "rfq_id", "approval_id", "document_id",
  "insurance_evidence_document_id", "inspection_id", "receipt_id",
  "agent_uid", "watchlist_id", "webhook_id", "delivery_id",
  "intake_id", "template_id", "api_key_id", "fleet_id", "policy_id"]);
// Recursively drop identity fields whose value is not in keepIds.
// Defence in depth for stored detail_json (audit/notifications):
// producers do not write bidder identity there, but a legacy or
// future row must not leak it through a read path.
function scrubIdentityDetail(value, keepIds) {
  if (Array.isArray(value))
    return value.map((v) => scrubIdentityDetail(v, keepIds));
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const identityKey = IDENTITY_DETAIL_KEYS.has(k) ||
      (IDENTITY_KEY_RE.test(k) && !SAFE_DETAIL_ID_KEYS.has(k));
    if (identityKey &&
        !(typeof v === "string" && keepIds.has(v))) continue;
    // A bare participant id as a value is identity too, whatever the
    // key is called (sample ids encode the company).
    if (typeof v === "string" && /^(?:buyer|dealer)-[a-z0-9]+$/i.test(v) &&
        !keepIds.has(v)) continue;
    out[k] = scrubIdentityDetail(v, keepIds);
  }
  return out;
}

// Award money under any key spelling (total, award_total_cents,
// amount_usd, landed_price...) is parties/creator-only. A losing
// dealer must not recover the winning total from a legacy/future
// detail row that auditView's explicit deletes did not name.
const MONEY_KEY_RE = /(?:total|amount|price|fee|exposure|landed|_cents$|_usd$)/i;
function scrubMoneyDetail(value) {
  if (Array.isArray(value)) return value.map(scrubMoneyDetail);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (MONEY_KEY_RE.test(k)) continue;
    out[k] = scrubMoneyDetail(v);
  }
  return out;
}
function auditView(row, auth, trade, ctx = {}) {
  let detail = {};
  try { detail = JSON.parse(row.detail_json || "{}"); } catch { detail = {}; }
  // A non-party must not learn the winning price from audit. Parties are
  // payer (trade.buyer_id) and payee (trade.dealer_id) on either side.
  const party = !!(trade && (auth.actor === trade.dealer_id ||
    auth.actor === trade.buyer_id));
  const winnerId = ctx.winnerId || (trade && trade.winner_id) || null;
  const creatorId = ctx.creatorId || null;
  // Identity in detail survives only for self / creator (already
  // named in rfqView) and, post-award, the winner shown to a party.
  const keep = new Set([auth.actor, "system"].filter(Boolean));
  if (auth.actor && auth.actor === creatorId) keep.add(creatorId);
  if (party) {
    for (const id of [winnerId, trade.buyer_id, trade.dealer_id])
      if (id) keep.add(id);
  }
  const creatorApprover = auth.actor && auth.actor === creatorId
    ? { approver_id: detail.approver_id, decided_by: detail.decided_by }
    : null;
  const quoteLifecycle = QUOTE_LIFECYCLE_EVENTS.has(row.event);
  const keepDetail = quoteLifecycle
    ? new Set([auth.actor, "system",
        auth.actor === creatorId ? creatorId : null].filter(Boolean))
    : keep;
  detail = scrubIdentityDetail(detail, keepDetail);
  if (creatorApprover) {
    if (creatorApprover.approver_id !== undefined)
      detail.approver_id = creatorApprover.approver_id;
    if (creatorApprover.decided_by !== undefined)
      detail.decided_by = creatorApprover.decided_by;
  }
  // Quote ids in detail: real only for the winning quote shown to a
  // trade party. Every other quote (loser, pre-award approval target)
  // is aliased, pre- and post-award — seeded ids encode the dealer.
  const winnerQuoteId = ctx.winnerQuoteId ||
    (trade && trade.quote_id) || null;
  const quoteIdFor = (qid) => party && winnerQuoteId && qid === winnerQuoteId
    ? qid : anonQuoteId(row.rfq_id, qid);
  if (typeof detail.quote_id === "string" &&
      !isAnonQuoteId(detail.quote_id))
    detail.quote_id = quoteIdFor(detail.quote_id);
  if (typeof detail.quote_version_key === "string" &&
      !detail.quote_version_key.startsWith("quote-anon-")) {
    const [qid, ...rest] = detail.quote_version_key.split(":");
    detail.quote_version_key = quoteIdFor(qid) +
      (rest.length ? ":" + rest.join(":") : "");
  }
  if (detail.entity_type === "quote" &&
      typeof detail.entity_id === "string" &&
      row.actor_id !== auth.actor &&
      !isAnonQuoteId(detail.entity_id))
    detail.entity_id = quoteIdFor(detail.entity_id);
  if (!party) {
    // Losing dealers must not learn who won: strip winner quote too.
    delete detail.quote_id; delete detail.trade_id;
    delete detail.total_cents; delete detail.unit_cents;
    delete detail.landed_total_cents; delete detail.landed_unit_cents;
    delete detail.platform_fee_cents; delete detail.platform_fee_bps;
    // Trust-layer evidence is parties-only, audit included.
    for (const k of ["content_hash", "document_id", "audit_hash",
        "reason", "resolution_note", "carrier", "tracking_number",
        "eta_at", "insurance_provider",
        "insurance_evidence_document_id", "serial"])
      delete detail[k];
    delete detail.collar_status; delete detail.collar_ratio;
    if (!(auth.actor && auth.actor === creatorId)) {
      delete detail.approver_id; delete detail.decided_by;
    }
    delete detail.approval_id;
    delete detail.exposure_cents; delete detail.limit_cents;
    if (!(auth.actor && auth.actor === creatorId))
      detail = scrubMoneyDetail(detail);
  }
  // Actor: quote_submitted rows name the bidder, and settlement rows
  // can name the winner. Keep the actor only when it is the caller,
  // the creator, system, or (post-award, to a party) a trade party /
  // the winner. Everyone else is "anonymous" with a quote label.
  const actorKept = (quoteLifecycle
      ? (row.actor_id === auth.actor || row.actor_id === "system")
      : keep.has(row.actor_id)) ||
    (auth.actor && auth.actor === creatorId &&
     String(row.event || "").startsWith("award_approval_"));
  const actorLabel = actorKept
    ? (row.actor_id === "system" ? "System"
      : row.actor_id === auth.actor ? "You"
      : (ctx.actorNames && ctx.actorNames[row.actor_id]) ||
        "Counterparty")
    : (ctx.quoteLabels && ctx.quoteLabels[row.entity_id]) ||
      (QUOTE_LIFECYCLE_EVENTS.has(row.event) ? "Bidder"
        : row.actor_id === creatorId ? "Creator (identity hidden)"
        : "Counterparty");
  return {
    rfq_id: row.rfq_id, entity_type: row.entity_type,
    // A quote entity_id is the real (dealer-encoding) id only for
    // its author or the winning quote shown to a trade party.
    entity_id: row.entity_type === "quote" &&
        row.actor_id !== auth.actor
      ? quoteIdFor(row.entity_id)
      : (row.entity_type === "trade" ||
          row.entity_type === "receipt") && !party
        ? "anonymous" : row.entity_id,
    actor_id: actorKept ? row.actor_id : "anonymous",
    actor_label: actorLabel, anonymised_actor: !actorKept,
    event: row.event,
    detail, created_at: row.created_at,
  };
}

// Data
const RFQ_SELECT =
  "SELECT r.*, p.name AS buyer_name FROM rfqs r " +
  "JOIN participants p ON p.id = r.buyer_id";
const QUOTE_SELECT =
  "SELECT q.*, p.name AS dealer_name, p.role AS dealer_role " +
  "FROM quotes q " +
  "JOIN participants p ON p.id = q.dealer_id";
const TRADE_SELECT =
  "SELECT t.*, p.name AS dealer_name, b.name AS buyer_name, " +
  "wq.dealer_id AS winner_id, wq.lead_days AS winner_lead_days, " +
  "wp.name AS winner_name, trq.is_sample AS rfq_is_sample, " +
  "tub.is_sample AS buyer_is_sample, " +
  "tud.is_sample AS dealer_is_sample FROM trades t " +
  "JOIN participants p ON p.id = t.dealer_id " +
  "JOIN participants b ON b.id = t.buyer_id " +
  "LEFT JOIN quotes wq ON wq.id = t.quote_id " +
  "LEFT JOIN participants wp ON wp.id = wq.dealer_id " +
  "LEFT JOIN rfqs trq ON trq.id = t.rfq_id " +
  "LEFT JOIN users tub ON tub.participant_id = t.buyer_id " +
  "LEFT JOIN users tud ON tud.participant_id = t.dealer_id";

async function getRfq(db, id) {
  return db.prepare(RFQ_SELECT + " WHERE r.id = ?").bind(id).first();
}
async function getTradeForRfq(db, rfqId) {
  return db.prepare(TRADE_SELECT + " WHERE t.rfq_id = ?").bind(rfqId).first();
}
// Lazy expiry: a non-Sample open RFQ past its quote deadline becomes
// expired (quotes expire, pending approvals lapse) on read paths.
// Sample deadlines roll forward instead and are never expired here.
// The creator can revive an expired RFQ by extending the deadline.
async function expirePastDeadlineRfqs(db) {
  const when = nowIso();
  const any = await db.prepare(
    "SELECT 1 AS x FROM rfqs WHERE status = 'open' AND is_sample = 0 " +
    "AND quote_deadline_at IS NOT NULL AND quote_deadline_at <= ? " +
    "LIMIT 1").bind(when).first();
  if (!any) return;
  await db.batch([
    db.prepare(
      "UPDATE quotes SET status = 'expired' WHERE status = 'submitted' " +
      "AND rfq_id IN (SELECT id FROM rfqs WHERE status = 'open' " +
      "AND is_sample = 0 AND quote_deadline_at IS NOT NULL " +
      "AND quote_deadline_at <= ?)").bind(when),
    db.prepare(
      "UPDATE award_approvals SET status = 'expired' " +
      "WHERE status IN ('pending','approved') AND rfq_id IN " +
      "(SELECT id FROM rfqs WHERE status = 'open' AND is_sample = 0 " +
      "AND quote_deadline_at IS NOT NULL AND quote_deadline_at <= ?)")
      .bind(when),
    db.prepare(
      "UPDATE rfqs SET status = 'expired' WHERE status = 'open' " +
      "AND is_sample = 0 AND quote_deadline_at IS NOT NULL " +
      "AND quote_deadline_at <= ?").bind(when),
  ]);
}

// Full role-filtered detail for one RFQ. Caller has checked visibility.
// One db.batch = one D1 round trip for quotes + trade + audit.
async function rfqDetail(db, rfq, auth) {
  const details = await rfqDetails(db, [rfq], auth);
  return details[0];
}

// D1 caps bound parameters at 100 per query (local SQLite does not,
// so tests must enforce it). The participants query below used to
// bind the page ids four times, so a 25-RFQ page bound 101 values
// and every dealer with 25+ visible RFQs got a 500 on Home while
// buyers with fewer RFQs loaded fine. Ids now travel as a JSON
// array bind and pages chunk at 90 RFQs (quotes binds ids+actor x2),
// so no query exceeds the cap at any page size.
const D1_MAX_BINDS = 100;
function chunksOf(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size)
    out.push(arr.slice(i, i + size));
  return out;
}
async function rfqDetails(db, rfqs, auth) {
  const out = [];
  for (const chunk of chunksOf(rfqs, D1_MAX_BINDS - 10))
    out.push(...await rfqDetailsChunk(db, chunk, auth));
  return out;
}

// Bulk detail for one chunk of RFQs in 4 hardcoded queries (quotes,
// trades, audit, participants) with IN (...) + role filtering.
// Pre-award the WHERE clause fetches only the creator's full ladder
// or the actor's own quote rows. On an awarded RFQ rival rows are
// also fetched server-side, solely to compute the actor's own rank
// (computeMyResult); they are filtered out below before
// serialization, so a bidder still only ever receives their own
// quote plus their rank. Market sees none.
async function rfqDetailsChunk(db, rfqs, auth) {
  if (!rfqs.length) return [];
  const ids = rfqs.map((r) => r.id);
  const ph = ids.map(() => "?").join(",");
  const [quoteRes, tradeRes, auditRes, partRes] = await db.batch([
    auth.actor
      ? db.prepare(
          QUOTE_SELECT + " JOIN rfqs r ON r.id = q.rfq_id " +
          "WHERE q.rfq_id IN (" + ph + ") " +
          "AND (r.buyer_id = ? OR q.dealer_id = ? " +
          "OR r.status = 'awarded') " +
          "ORDER BY q.rowid")
          .bind(...ids, auth.actor, auth.actor)
      : db.prepare(QUOTE_SELECT + " WHERE 1 = 0"),
    db.prepare(TRADE_SELECT + " WHERE t.rfq_id IN (" + ph + ")")
      .bind(...ids),
    auth.role === "market"
      ? db.prepare("SELECT * FROM audit_events WHERE 1 = 0")
      : db.prepare(
          // Latest 50 audit rows per RFQ, never an unbounded load.
          "SELECT * FROM (SELECT *, ROW_NUMBER() OVER " +
          "(PARTITION BY rfq_id ORDER BY created_at DESC, id DESC) " +
          "AS _rn FROM audit_events WHERE rfq_id IN (" + ph + ")) " +
          "WHERE _rn <= 50 ORDER BY created_at, id")
          .bind(...ids),
    db.prepare(
      // Only participants referenced by this page (creator, quoters,
      // invitees, audit actors, caller) — not the whole roster.
      // Page ids travel as one JSON-array bind per subquery (5
      // binds total): repeating them in four IN lists bound 101
      // values for a 25-RFQ dealer page, over D1's 100-bind cap
      // (the Dealer Home 500).
      "SELECT p.id, p.name, p.role, " +
      "COALESCE(a.contact_email, u.email) AS contact_email " +
      "FROM participants p " +
      "LEFT JOIN participant_applications a " +
      " ON a.participant_id = p.id " +
      "LEFT JOIN users u ON u.participant_id = p.id " +
      "WHERE p.kyb_status = 'verified' AND (p.id = ? OR p.id IN " +
      "(SELECT buyer_id FROM rfqs " +
      "WHERE id IN (SELECT value FROM json_each(?)) " +
      "UNION SELECT dealer_id FROM quotes " +
      "WHERE rfq_id IN (SELECT value FROM json_each(?)) " +
      "UNION SELECT actor_id FROM audit_events " +
      "WHERE rfq_id IN (SELECT value FROM json_each(?)) " +
      "UNION SELECT je.value FROM rfqs r2, " +
      "json_each(r2.invited_dealers) je " +
      "WHERE r2.id IN (SELECT value FROM json_each(?))))")
      .bind(auth.actor || "", JSON.stringify(ids),
        JSON.stringify(ids), JSON.stringify(ids),
        JSON.stringify(ids)),
  ]);
  const actorNames = Object.fromEntries(
    partRes.results.map((p) => [p.id, p.name]));
  const participantById = Object.fromEntries(
    partRes.results.map((p) => [p.id, p]));
  const quotesByRfq = new Map(), tradeByRfq = new Map(), auditByRfq = new Map();
  for (const q of quoteRes.results) {
    if (!quotesByRfq.has(q.rfq_id)) quotesByRfq.set(q.rfq_id, []);
    quotesByRfq.get(q.rfq_id).push(q);
  }
  for (const t of tradeRes.results) tradeByRfq.set(t.rfq_id, t);
  for (const a of auditRes.results) {
    if (!auditByRfq.has(a.rfq_id)) auditByRfq.set(a.rfq_id, []);
    auditByRfq.get(a.rfq_id).push(a);
  }
  return rfqs.map((rfq) => {
    const tradeRow = tradeByRfq.get(rfq.id) || null;
    const isCreator = auth.actor === rfq.buyer_id;
    const isParty = !!(tradeRow && (isCreator ||
      auth.actor === tradeRow.dealer_id ||
      auth.actor === tradeRow.buyer_id));
    // Rival rows fetched on awarded RFQs exist only to compute the
    // caller's own rank; they are never serialized to a bidder.
    const allRows = quotesByRfq.get(rfq.id) || [];
    const visibleRows = isCreator ? allRows
      : allRows.filter((q) => q.dealer_id === auth.actor);
    // Labels are assigned in submission order (SQL ORDER BY rowid;
    // created_at is only ms-resolution) before the display sort, so
    // "Quote 2" stays Quote 2 as prices/new quotes arrive. Only the
    // creator sees the full set; a bidder sees only their own quote,
    // labelled "Your quote" so no rank or rival count is implied.
    const quoteLabels = {};
    allRows.forEach((q, i) => {
      quoteLabels[q.id] = isCreator ? "Quote " + (i + 1) : "Your quote";
    });
    // Display order: awardable firm first, then compliant indicative,
    // then other non-awardable, withdrawn last; landed cost within.
    // Post-award compliance is frozen at the award instant.
    // Ranked pool mirrors computeMyResult: firm compliant live or
    // post-award accepted/rejected. Non-compliant/indicative/
    // withdrawn are unranked and never sort as #1.
    const sortRank = (q) => q.compliant && !q.indicative &&
        ["submitted", "accepted", "rejected"].includes(q.status) ? 0
      : q.status === "withdrawn" ? 3
      : q.indicative && q.compliant && q.status === "submitted" ? 1 : 2;
    const quotes = visibleRows
      .map((q) => {
        const isOwn = q.dealer_id === auth.actor;
        const isWinner = !!(tradeRow && q.id === tradeRow.quote_id);
        return quoteView(rfq, q, {
          label: quoteLabels[q.id], isOwn,
          asOf: tradeRow ? tradeRow.created_at : null,
          // Reveal: own identity to self; winner identity post-award
          // to parties only. Losers stay anonymised even post-award.
          revealIdentity: isOwn || (isWinner && isParty),
        });
      })
      .sort((a, b) => sortRank(a) - sortRank(b) ||
        ((rfq.side || "buy") === "sell"
          ? b.landed_total_cents - a.landed_total_cents
          : a.landed_total_cents - b.landed_total_cents));
    const contacts = Object.fromEntries(partRes.results.map(
      (p) => [p.id, p.contact_email || null]));
    const trade = tradeRow && isParty
      ? tradeView(tradeRow, auth, contacts) : null;
    const rfqOut = rfqView(rfq, auth);
    if (isParty) {
      // Post-award, trade parties only: creator identity + full
      // delivery/pickup address. Losers/invited non-winners: none.
      rfqOut.creator_id = rfq.buyer_id;
      rfqOut.creator_name = actorNames[rfq.buyer_id] || null;
      rfqOut.delivery_city = rfq.delivery_city || null;
      rfqOut.delivery_street = rfq.delivery_street || null;
    }
    if (Array.isArray(rfqOut.invited_dealers)) {
      // Creator chose the invite set, but company names stay blind
      // until award; otherwise inviting everyone reconstructs the
      // roster. Owner view keeps real names.
      const counters = {};
      rfqOut.invited_participants = rfqOut.invited_dealers.map((id) => {
        const role = (participantById[id] || {}).role || "participant";
        counters[role] = (counters[role] || 0) + 1;
        return { label: "Verified " + role + " " + counters[role],
          role };
      });
    }
    const myQuote = quotes.find((q) => q.is_own) || null;
    return {
      rfq: rfqOut, quotes, trade,
      has_quoted: !!myQuote, my_quote: myQuote,
      // Own post-award rank feedback for bidders; null pre-award, for
      // the creator, and for invited non-bidders. Rank only.
      my_result: computeMyResult(rfq, allRows, auth.actor, tradeRow),
      // Rival quote lifecycle events (who bid/withdrew, when) are
      // blindness leaks: non-creators see only their own quote events,
      // and auditView anonymises bidder actors for the creator too.
      audit: auth.role === "market" ? []
        : (auditByRfq.get(rfq.id) || [])
            .filter((r) => auditRowVisible(r, auth, tradeRow,
              rfq.buyer_id))
            .map((r) => auditView(r, auth, tradeRow,
              { creatorId: rfq.buyer_id, quoteLabels, actorNames })),
    };
  });
}

async function marketData(db) {
  // mark_suppression policy min_n is the publication floor (default
  // 3, never below 3: fewer receipts would republish one trade).
  const markRule = policyRule(await loadActivePolicies(db),
    "mark_suppression");
  const markMinN = Math.max(3,
    Number.isInteger(markRule && markRule.min_n) ? markRule.min_n : 3);
  // Rolling 90-day window ending now; future-dated receipts excluded.
  const windowEnd = new Date();
  const windowStart = new Date(
    windowEnd.getTime() - MARK_WINDOW_DAYS * 86400e3);
  // window_start/end stay internal: publishing exact timestamps
  // would change the body (and ETag) on every request.
  const window = { window_days: MARK_WINDOW_DAYS,
    method: "quantity_weighted_median" };
  // One batch: cited observations + receipt chain heads in window.
  // The mark is computed from receipts (settled trades) only; the
  // anonymised settled observations remain for history/back-compat.
  const obsRes = await db.prepare(
    "SELECT source, source_url, metric, gpu, configuration, condition, " +
    "value_cents, value_low_cents, value_high_cents, unit, observed_date, " +
    "accessed_date, note FROM market_observations WHERE kind = 'cited' " +
    "ORDER BY gpu, metric, condition").all();
  let receiptRes = { results: [] };
  try {
    receiptRes = await db.prepare(
      "SELECT gpu, asset_type, condition, unit, unit_cents, quantity, " +
      "is_sample, settled_at FROM receipts WHERE " + RECEIPT_HEAD_WHERE +
      " AND settled_at >= ? AND settled_at <= ? " +
      "ORDER BY gpu, asset_type, condition, unit_cents")
      .bind(windowStart.toISOString(), windowEnd.toISOString()).all();
  } catch { /* receipts not migrated yet: cited prices still serve */ }
  const observations = obsRes.results.map((o) => ({
    ...o, condition: marketCondition(o.condition),
    label: "Real public data" }));
  // Per-lane marks only (gpu + asset_type + condition): never median
  // across GPUs/configs. Real and Sample lanes are kept apart; Sample
  // receipts never enter the real mark. Below n=3 receipts per lane
  // the value and dispersion are suppressed (they would republish
  // one trade); n and the unit still publish.
  const lanesFor = (sample) => {
    const groups = new Map();
    for (const r of receiptRes.results) {
      if (!!r.is_sample !== sample) continue;
      const condition = marketCondition(r.condition);
      const key = [r.gpu, r.asset_type || "node", condition].join("|");
      if (!groups.has(key)) groups.set(key, { gpu: r.gpu,
        asset_type: r.asset_type || "node", condition,
        unit: r.unit || receiptUnit(r.asset_type || "node"), rows: [] });
      groups.get(key).rows.push(r);
    }
    return [...groups.values()].map((g) => {
      const rows = g.rows.slice()
        .sort((a, b) => a.unit_cents - b.unit_cents);
      const n = rows.length, published = n >= markMinN;
      // Spread/extremes only at n>=5: at n=3 min/max/q1/q3 republish
      // individual settled trades exactly.
      const spread = n >= 5;
      const q1 = spread ? weightedQuantileCents(rows, 0.25) : null;
      const q3 = spread ? weightedQuantileCents(rows, 0.75) : null;
      const min = spread ? rows[0].unit_cents : null;
      const max = spread ? rows[n - 1].unit_cents : null;
      return {
        gpu: g.gpu, asset_type: g.asset_type, condition: g.condition,
        lane: g.gpu + " " + g.asset_type + " " + g.condition,
        unit: g.unit,
        mark_cents: published ? weightedQuantileCents(rows, 0.5) : null,
        n,
        total_quantity: published
          ? rows.reduce((a, r) => a + r.quantity, 0) : null,
        q1_cents: q1, q3_cents: q3,
        iqr_cents: spread ? q3 - q1 : null,
        min_cents: min, max_cents: max,
        range_cents: spread ? max - min : null,
        ...window,
        suppressed: n > 0 && n < markMinN,
        confidence: n < markMinN ? "low" : "normal",
        sample,
        label: sample ? "Sample settled trades only"
          : "Settled trades only; quotes never enter the mark",
      };
    }).sort((a, b) => a.lane.localeCompare(b.lane));
  };
  const lanes = lanesFor(false), sampleLanes = lanesFor(true);
  const summary = (ls, sample) => {
    const n = ls.reduce((a, l) => a + l.n, 0);
    const published = ls.filter((l) => l.mark_cents !== null);
    const single = published.length === 1 ? published[0] : null;
    return {
      // Headline only when exactly one lane publishes; otherwise the
      // per-lane list is the mark (no cross-lane number exists).
      mark_cents: single ? single.mark_cents : null,
      lane: single ? single.lane : null,
      unit: single ? single.unit : null,
      q1_cents: single ? single.q1_cents : null,
      q3_cents: single ? single.q3_cents : null,
      iqr_cents: single ? single.iqr_cents : null,
      min_cents: single ? single.min_cents : null,
      max_cents: single ? single.max_cents : null,
      range_cents: single ? single.range_cents : null,
      published_total_quantity: published.reduce(
        (a, l) => a + (l.total_quantity || 0), 0),
      ...window,
      lanes: ls, n,
      suppressed: ls.some((l) => l.suppressed),
      confidence: n === 0 ? "no data" : published.length ? "normal" : "low",
      sample,
      label: (sample ? "Sample settled trades only, per lane; "
        : "Settled trades only, per lane; ") +
        "quantity-weighted median over rolling " + MARK_WINDOW_DAYS +
        " days; quotes never enter the mark; value suppressed " +
        "below n=3 per lane",
    };
  };
  return {
    observations,
    settledMark: summary(lanes, false),
    sampleSettledMark: summary(sampleLanes, true),
  };
}

async function reconciliation(db) {
  // One hardcoded CTE query for all four checks + escrow figures.
  const escrowPh = ESCROW_STATUSES.map(() => "?").join(",");
  const row = await db.prepare(
    "WITH unbalanced AS (" +
    "  SELECT COUNT(*) AS n FROM (SELECT journal_id FROM ledger_entries " +
    "  GROUP BY journal_id HAVING SUM(debit_cents) != SUM(credit_cents)))," +
    "escrow AS (SELECT COALESCE(SUM(debit_cents) - SUM(credit_cents), 0) " +
    "  AS bal FROM ledger_entries WHERE account = 'escrow_cash')," +
    "expected AS (SELECT COALESCE(SUM(total_cents), 0) AS t FROM trades " +
    "  WHERE status IN (" + escrowPh + "))," +
    "no_audit AS (SELECT COUNT(*) AS n FROM trades t " +
    "  LEFT JOIN audit_events a ON a.entity_type = 'trade' " +
    "  AND a.entity_id = t.id WHERE a.id IS NULL)," +
    "no_trade AS (SELECT COUNT(*) AS n FROM rfqs r " +
    "  LEFT JOIN trades t ON t.rfq_id = r.id " +
    "  WHERE r.status = 'awarded' AND t.id IS NULL) " +
    "SELECT (SELECT n FROM unbalanced) AS unbalanced_n, " +
    "(SELECT bal FROM escrow) AS escrow_bal, " +
    "(SELECT t FROM expected) AS expected_t, " +
    "(SELECT n FROM no_audit) AS no_audit_n, " +
    "(SELECT n FROM no_trade) AS no_trade_n")
    .bind(...ESCROW_STATUSES).first();
  const checks = {
    all_journals_balanced: row.unbalanced_n === 0,
    escrow_matches_open_trades: row.escrow_bal === row.expected_t,
    every_trade_has_audit: row.no_audit_n === 0,
    every_award_has_trade: row.no_trade_n === 0,
  };
  return {
    ok: Object.values(checks).every(Boolean), checks,
    escrow_cents: row.escrow_bal, expected_escrow_cents: row.expected_t,
  };
}

// Ledger reads are scoped to the caller's own accounts. A losing bidder
// must never learn the winning total from balances or reconciliation;
// escrow amounts are scoped to the caller's own trades only.
async function isTradeParty(db, actor) {
  if (!actor) return false;
  const row = await db.prepare(
    "SELECT 1 AS x FROM trades WHERE buyer_id = ? OR dealer_id = ? LIMIT 1")
    .bind(actor, actor).first();
  return !!row;
}
async function scopedReconciliation(db, auth) {
  // Global escrow total would let any trade party subtract its own
  // escrow and infer rivals' winning totals exactly. Amounts shown
  // are the caller's own trades only; checks stay global booleans.
  const rec = await reconciliation(db);
  const actor = (auth && auth.actor) || "";
  if (!actor || !(await isTradeParty(db, actor)))
    return { ok: rec.ok, checks: rec.checks };
  const escrowPh = ESCROW_STATUSES.map(() => "?").join(",");
  const own = await db.prepare(
    "SELECT (SELECT COALESCE(SUM(debit_cents) - SUM(credit_cents), 0) " +
    "  FROM ledger_entries WHERE account = 'escrow_cash' AND trade_id IN " +
    "  (SELECT id FROM trades WHERE buyer_id = ? OR dealer_id = ?)) " +
    "  AS escrow_bal, " +
    "(SELECT COALESCE(SUM(total_cents), 0) FROM trades " +
    "  WHERE status IN (" + escrowPh + ") " +
    "  AND (buyer_id = ? OR dealer_id = ?)) AS expected_t")
    .bind(actor, actor, ...ESCROW_STATUSES, actor, actor).first();
  return { ok: rec.ok, checks: rec.checks,
    escrow_cents: own.escrow_bal,
    expected_escrow_cents: own.expected_t,
    scope: "own_trades" };
}
async function ledgerBalances(db, auth) {
  // Scoped in SQL: only the caller's own accounts, plus escrow_cash
  // entries for the caller's own trades only. The global escrow
  // balance would reveal rival winning totals by subtraction.
  const actor = (auth && auth.actor) || "";
  const rows = (await db.prepare(
    "SELECT account, SUM(debit_cents) - SUM(credit_cents) AS balance_cents " +
    "FROM ledger_entries WHERE account LIKE '%:' || ? " +
    "OR (account = 'escrow_cash' AND trade_id IN (SELECT id FROM " +
    "trades WHERE buyer_id = ? OR dealer_id = ?)) " +
    "GROUP BY account ORDER BY account")
    .bind(actor, actor, actor).all()).results;
  const balances = {};
  for (const r of rows) balances[r.account] = r.balance_cents;
  return balances;
}

// Balanced double-entry journal as prepared statements (caller batches).
function journalStmts(db, tradeId, memo, lines, when) {
  const debits = lines.reduce((s, l) => s + l[1], 0);
  const credits = lines.reduce((s, l) => s + l[2], 0);
  if (debits !== credits || debits <= 0)
    throw new Error("unbalanced journal " + memo);
  const journalId = uid("jrnl");
  return lines.map(([account, debit, credit]) =>
    db.prepare(
      "INSERT INTO ledger_entries (journal_id, trade_id, account, " +
      "debit_cents, credit_cents, memo, created_at) VALUES (?,?,?,?,?,?,?)")
      .bind(journalId, tradeId, account, debit, credit, memo, when));
}

function auditStmt(db, rfqId, entityType, entityId, actorId, event, detail, when) {
  return db.prepare(
    "INSERT INTO audit_events (rfq_id, entity_type, entity_id, actor_id, " +
    "event, detail_json, created_at) VALUES (?,?,?,?,?,?,?)")
    .bind(rfqId, entityType, entityId, actorId, event,
      JSON.stringify(detail || {}), when);
}

// Same audit insert, but only fires when gateSql (an EXISTS/NOT EXISTS
// predicate over current DB state) holds at batch execution time.
// Conditional-write batches use this so a concurrency loser whose
// UPDATE/INSERT matched 0 rows writes no audit/idempotency rows.
function auditStmtGated(db, rfqId, entityType, entityId, actorId, event,
    detail, when, gateSql, gateBinds = []) {
  return db.prepare(
    "INSERT INTO audit_events (rfq_id, entity_type, entity_id, actor_id, " +
    "event, detail_json, created_at) SELECT ?,?,?,?,?,?,? WHERE " + gateSql)
    .bind(rfqId, entityType, entityId, actorId, event,
      JSON.stringify(detail || {}), when, ...gateBinds);
}
function journalStmtsGated(db, tradeId, memo, lines, when, gateSql,
    gateBinds = []) {
  const debits = lines.reduce((s, l) => s + l[1], 0);
  const credits = lines.reduce((s, l) => s + l[2], 0);
  if (debits !== credits || debits <= 0)
    throw new Error("unbalanced journal " + memo);
  const journalId = uid("jrnl");
  return lines.map(([account, debit, credit]) =>
    db.prepare(
      "INSERT INTO ledger_entries (journal_id, trade_id, account, " +
      "debit_cents, credit_cents, memo, created_at) " +
      "SELECT ?,?,?,?,?,?,? WHERE " + gateSql)
      .bind(journalId, tradeId, account, debit, credit, memo, when,
        ...gateBinds));
}

// Notifications: in-app events recipients pull via
// GET /api/notifications. No email is sent. Webhooks are a
// separate signed delivery path (webhook_deliveries, delivered by
// attemptWebhookDelivery below); a notification row itself is
// never emailed or POSTed anywhere.
function notifyStmt(db, recipientId, eventType, rfqId, detail, when) {
  if (!when || !(Date.parse(when) > Date.parse("2020-01-01")))
    when = nowIso();
  // Invite notifications are idempotent: one rfq_published row per
  // recipient + RFQ (partial unique index), so a retried create or a
  // re-seed can never double-notify. Other events (deadline reminders,
  // awards, alerts) may legitimately repeat and insert normally.
  // Stored status stays 'sent' for compatibility (in-app row exists);
  // display_status below is the honest user-facing semantics.
  const verb = eventType === "rfq_published" && rfqId
    ? "INSERT OR IGNORE" : "INSERT";
  return db.prepare(
    verb + " INTO notifications (recipient_id, event_type, rfq_id, " +
    "detail_json, created_at, channel, status, sent_at) " +
    "VALUES (?,?,?,?,?,'in_app','sent',?)")
    .bind(recipientId, eventType, rfqId, JSON.stringify(detail || {}), when, when);
}
const NOTIFICATION_LABELS = {
  rfq_published: "New request you're invited to",
  quote_deadline: "Quote deadline",
  award: "Award result",
  watchlist_alert: "Watchlist alert",
  price_alert: "Price alert",
};
// Honest in-app semantics: channel is in_app, no email was sent,
// attempts stay 0 (a configured webhook delivers separately and
// reports its own status). display_status is read/unread; UIs must
// not render the stored status ('sent') as external delivery.
function notificationDisplay(r, detail = {}) {
  const unread = !r.read_at;
  const label = NOTIFICATION_LABELS[r.event_type] ||
    String(r.event_type || "").replace(/_/g, " ");
  const explanation = detail.explanation ||
    (r.event_type === "rfq_published"
      ? "You were invited to quote on this request."
      : r.event_type === "quote_deadline"
        ? "Quote deadline for a request you are invited to" +
          (detail.due_at ? ": " + detail.due_at : "") + "."
        : r.event_type === "watchlist_alert"
          ? "A request you are invited to matches your watchlist" +
            (detail.gpu ? " (" + detail.gpu + ")" : "") + "."
          : r.event_type === "price_alert"
            ? (detail.label ||
              "A price crossed your watchlist maximum.")
            : r.event_type === "award"
              ? "Award outcome for a request you took part in."
              : label + ".");
  return { label, explanation,
    display_status: unread ? "unread" : "read",
    display_label: unread ? "Unread" : "Read",
    is_unread: unread,
    delivery_label: "In-app only — no email was sent" };
}
async function handleNotifications(db, auth, url) {
  if (auth.role === "market" || !auth.actor)
    return fail(403, "market role has no notifications", "forbidden");
  const limit = pageParam(url, "limit", 50, 1, 200);
  const offset = pageOffset(url);
  if (limit === null || offset === null)
    return fail(422, "limit must be an integer 1-200, offset >= 0",
      "invalid_limit");
  // RFQ notifications use the same visibility predicate as detail:
  // creator, invited, or quoted. A recipient-only row must not link
  // to an RFQ whose detail would 404.
  const visibleNotification =
    "(n.rfq_id IS NULL OR EXISTS (SELECT 1 FROM rfqs r " +
    "WHERE r.id = n.rfq_id AND (r.buyer_id = ? OR " +
    INVITED_EXISTS_R + " OR EXISTS (SELECT 1 FROM quotes q " +
    "WHERE q.rfq_id = r.id AND q.dealer_id = ?))))";
  const [rowsRes, unreadRes] = await db.batch([
    db.prepare(
      "SELECT n.id, n.event_type, n.rfq_id, n.detail_json, " +
      "n.created_at, n.read_at, n.channel, n.status, n.attempts, " +
      "n.next_attempt_at, n.sent_at, n.last_error " +
      "FROM notifications n WHERE n.recipient_id = ? AND " +
      visibleNotification +
      " ORDER BY n.created_at DESC, n.id DESC LIMIT ? OFFSET ?")
      .bind(auth.actor, auth.actor, auth.actor, auth.actor, limit,
        offset),
    db.prepare("SELECT COUNT(*) AS total, " +
      "SUM(n.read_at IS NULL) AS unread FROM notifications n " +
      "WHERE n.recipient_id = ? AND " + visibleNotification)
      .bind(auth.actor, auth.actor, auth.actor, auth.actor),
  ]);
  const rows = rowsRes.results;
  return json({ unread_count: unreadRes.results[0].unread || 0,
    total_count: unreadRes.results[0].total || 0,
    ...pageMeta(offset, limit, rows.length,
      unreadRes.results[0].total || 0),
    notifications: rows.map((r) => {
    let detail = {};
    try { detail = JSON.parse(r.detail_json || "{}"); } catch { detail = {}; }
    // Bidder/winner identity never rides a notification to anyone
    // but that participant themselves; the winner is revealed via
    // the trade/detail payload to parties after award instead.
    detail = scrubIdentityDetail(detail, new Set([auth.actor]));
    if (detail.outcome === "lost" || detail.outcome === "rejected")
      detail = scrubMoneyDetail(detail);
    // Quote ids likewise: a price alert to the creator carries only
    // the opaque alias (legacy rows with a real id are aliased here).
    detail = scrubQuoteIdsDetail(detail, r.rfq_id);
    return { id: r.id, event_type: r.event_type, rfq_id: r.rfq_id,
      detail, created_at: r.created_at, read_at: r.read_at,
      channel: r.channel || "in_app", status: r.status || "pending",
      ...notificationDisplay(r, detail),
      attempts: r.attempts || 0,
      next_attempt_at: r.next_attempt_at || null,
      sent_at: r.sent_at || null, last_error: r.last_error || null };
  }) });
}

// Watchlists/templates/keys/fleet
// Participant workspace: watchlists with in-app alerts, reusable RFQ
// templates, scoped API keys, signed webhooks (really
// POSTed, with retries), fleet register.
// Privacy invariants kept: an RFQ alert only reaches INVITED bidders
// (an uninvited watchlist learns nothing, not even that an RFQ
// exists); a quote-price alert only reaches the RFQ creator, who is
// already entitled to see that quote. Secrets are hash-only.
const CONDITION_GRADE = { new: "A", refurbished: "B", used: "C",
  as_is: "D" };
const GRADE_CONDITION = { A: "new", B: "refurbished", C: "used",
  D: "as_is" };
const ALL_GPUS = [...new Set([...GPU_CATALOG,
  ...Object.values(CATALOG_SKUS).map(([, g]) => g)])];
const WEBHOOK_EVENTS = ["rfq_published", "quote_deadline", "award",
  "watchlist_alert", "price_alert"];
// Real delivery (part 3): each enqueued row is POSTed immediately
// after enqueue; failures stay 'pending' with exponential backoff
// and are retried on the participant's next enqueue (sweep) or via
// POST /api/webhooks/deliveries/:id/retry. There is no cron
// scheduler on the free tier, so a retry only fires on one of
// those two triggers. Cap: 5 attempts, then terminal 'failed'.
const WEBHOOK_MAX_ATTEMPTS = 5;
const WEBHOOK_TIMEOUT_MS = 5000;
const WEBHOOK_SIGNATURE_HEADER = "x-blind-rfq-signature";
const API_KEY_SCOPES = ["read", "write"];
const FLEET_STATUSES = ["in_service", "storage", "listed",
  "maintenance", "retired", "sold"];
const TEMPLATE_FIELDS = ["side", "gpu", "catalog_sku", "asset_type",
  "quantity", "grade_minimum", "condition_minimum",
  "warranty_min_months", "max_lead_days",
  "delivery_city", "delivery_state", "delivery_country",
  "delivery_region", "delivery_street", "invited_dealers",
  "ram_gb_min", "nic_gbps", "cooling"];

function parseCondition(raw) {
  // AS-IS / as is / AS_IS / as_is / D all canonicalise to as_is.
  const v = String(raw || "").trim().toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (Object.hasOwn(CONDITION_GRADE, v)) return v;
  if (v === "refurb") return "refurbished";
  if (v.length === 1 &&
      Object.hasOwn(GRADE_CONDITION, v.toUpperCase()))
    return GRADE_CONDITION[v.toUpperCase()];
  return null;
}
function parseGpu(raw) {
  const v = String(raw || "").trim().toUpperCase();
  return ALL_GPUS.includes(v) ? v : null;
}
function cleanName(raw, max = 80) {
  const v = typeof raw === "string" ? raw.trim() : "";
  return v && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v) ? v : null;
}
function requireParticipant(auth) {
  if (!auth || !auth.actor || auth.role === "market")
    return fail(403, "login as a buyer or dealer first", "forbidden");
  return null;
}
async function getOwnRow(db, table, id, actor) {
  return db.prepare("SELECT * FROM " + table +
    " WHERE id = ? AND participant_id = ?").bind(id, actor).first();
}

// Cited median for one lane (gpu + condition + unit for the asset
// type + ONE metric class). Median asks are preferred; appraisal/
// reference values are used only when no median ask exists in the
// lane — the two are never blended into one median (e.g. A100 used
// node: $68,750 median ask vs $95,200 appraisal, not $81,975).
// Same rule as citedMedian (price collar) and intake price sanity.
// Range observations contribute their midpoint. Rental medians
// (usd_per_gpu_hour) and Sample rows never enter a valuation.
async function citedLaneMedian(db, gpu, condition, assetType) {
  const unit = { bare: "usd_per_gpu", node: "usd_per_node",
    rack: "usd_per_rack" }[assetType || "node"];
  const rows = (await db.prepare(
    "SELECT source, metric, value_cents, value_low_cents, " +
    "value_high_cents, observed_date FROM market_observations " +
    "WHERE kind = 'cited' AND is_sample = 0 AND gpu = ? " +
    "AND condition = ? AND unit = ? " +
    "AND metric IN ('median_ask','reference_value')")
    .bind(gpu, condition, unit).all()).results;
  const metric = rows.some((r) => r.metric === "median_ask")
    ? "median_ask" : "reference_value";
  const lane = rows.filter((r) => r.metric === metric)
    .map((r) => ({ ...r, value: r.value_cents !== null
      ? r.value_cents
      : (r.value_low_cents !== null && r.value_high_cents !== null
        ? Math.round((r.value_low_cents + r.value_high_cents) / 2)
        : r.value_low_cents ?? r.value_high_cents) }))
    .filter((r) => Number.isInteger(r.value) && r.value > 0);
  if (!lane.length) return null;
  const values = lane.map((r) => r.value);
  return { median_cents: medianCents(values), n: values.length, unit,
    metric,
    sources: [...new Set(lane.map((r) => r.source))],
    observed_from: lane.map((r) => r.observed_date).sort()[0],
    observed_to: lane.map((r) => r.observed_date).sort().at(-1),
    label: "Cited median of real public " +
      (metric === "median_ask" ? "median asks"
        : "appraisal/reference values") +
      " (one metric lane only, range midpoints included) — " +
      "not a settled trade price" };
}

// Signing key derivation: only SHA-256(secret) is stored, and that
// hash is the HMAC key. A receiver holding the secret recomputes
// SHA-256(secret), then verifies HMAC over the canonical payload.
// The POST body IS the canonical JSON, so the receiver can verify
// the signature header over the raw request body directly.
function webhookBackoffMs(attemptsDone) {
  // 30s, 60s, 120s, 240s after attempts 1-4 (cap reached at 5).
  return Math.min(3600_000, 30_000 * 2 ** Math.max(0, attemptsDone - 1));
}
function webhookUrlBlocked(urlText) {
  let url;
  try { url = new URL(urlText); } catch { return "invalid_url"; }
  if (url.protocol !== "https:") return "url_must_be_https";
  if (url.username || url.password) return "url_embeds_credentials";
  if (isNonPublicWebhookHost(url.hostname)) return "non_public_host";
  return null;
}
// One delivery attempt. NEVER throws: every failure (network,
// timeout, non-2xx, blocked URL, DB hiccup while recording) is
// recorded on the row and returned, so trade flow that enqueued
// the delivery can never be broken by a receiver. The attempt is
// claimed with a conditional UPDATE before fetching, so two
// concurrent sweeps/retries cannot double-POST the same attempt.
// Response bodies are never stored — only the status code and a
// truncated error string. Redirects are not followed (a 3xx is a
// failed attempt), so a public URL cannot bounce the POST to a
// private address.
async function attemptWebhookDelivery(db, deliveryId) {
  try {
    const row = await db.prepare(
      "SELECT d.*, h.url AS hook_url, h.status AS hook_status, " +
      "h.revoked_at AS hook_revoked_at FROM webhook_deliveries d " +
      "JOIN webhooks h ON h.id = d.webhook_id WHERE d.id = ?")
      .bind(deliveryId).first();
    if (!row || row.status !== "pending") return row || null;
    if (row.hook_status !== "active" || row.hook_revoked_at)
      return row; // disabled/revoked: stays pending, no attempt spent
    if (row.attempts >= WEBHOOK_MAX_ATTEMPTS) {
      await db.prepare(
        "UPDATE webhook_deliveries SET status = 'failed', " +
        "next_attempt_at = NULL, last_error = COALESCE(last_error, " +
        "'attempt_cap_reached') WHERE id = ? AND status = 'pending'")
        .bind(deliveryId).run();
      return { ...row, status: "failed" };
    }
    const attemptAt = nowIso();
    // Compare-and-swap on the attempts value read above: a
    // concurrent attempt that claimed first makes this match 0.
    const claim = await db.prepare(
      "UPDATE webhook_deliveries SET attempts = attempts + 1, " +
      "last_attempt_at = ? WHERE id = ? AND status = 'pending' " +
      "AND attempts = ?")
      .bind(attemptAt, deliveryId, row.attempts).run();
    if (!claim.meta || claim.meta.changes !== 1) return row;
    const attempts = row.attempts + 1;
    let statusCode = null, error = null, terminal = false;
    const blocked = webhookUrlBlocked(row.hook_url);
    if (blocked) {
      // URL is immutable (no update endpoint), so retrying a
      // blocked URL can never succeed: fail terminally, no fetch.
      error = "blocked_url:" + blocked;
      terminal = true;
    } else {
      const payload = parseJsonSafe(row.payload_json, {});
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(),
        WEBHOOK_TIMEOUT_MS);
      try {
        const res = await fetch(row.hook_url, {
          method: "POST", redirect: "manual",
          signal: controller.signal,
          headers: { "content-type": "application/json",
            [WEBHOOK_SIGNATURE_HEADER]: row.signature,
            "x-blind-rfq-event": row.event_type,
            "x-blind-rfq-delivery": row.id,
            "user-agent": "BlindRFQ-Webhooks/1.0" },
          body: canonical(payload) });
        statusCode = res.status;
        try { await res.body?.cancel(); } catch { /* unread body */ }
        if (statusCode < 200 || statusCode >= 300)
          error = "http_" + statusCode;
      } catch (err) {
        error = controller.signal.aborted
          ? "timeout_after_" + WEBHOOK_TIMEOUT_MS + "ms"
          : String(err && err.message || err).slice(0, 200);
      } finally { clearTimeout(timer); }
    }
    const delivered = !error;
    const failed = !delivered &&
      (terminal || attempts >= WEBHOOK_MAX_ATTEMPTS);
    const nextAttemptAt = delivered || failed ? null
      : new Date(Date.now() + webhookBackoffMs(attempts)).toISOString();
    await db.prepare(
      "UPDATE webhook_deliveries SET status = ?, sent_at = ?, " +
      "next_attempt_at = ?, last_error = ?, last_status_code = ? " +
      "WHERE id = ? AND status = 'pending'")
      .bind(delivered ? "sent" : failed ? "failed" : "pending",
        delivered ? nowIso() : null, nextAttemptAt,
        delivered ? null : error, statusCode, deliveryId).run();
    // Audit the attempt (no URL, no payload: paths can carry
    // secrets). rfq_id stays 'system' so webhook activity never
    // appears in an RFQ's audit tape to other parties.
    try {
      await auditStmt(db, "system", "webhook_delivery", deliveryId,
        row.participant_id,
        delivered ? "webhook_delivery_sent"
          : failed ? "webhook_delivery_failed"
          : "webhook_delivery_retry_scheduled",
        { webhook_id: row.webhook_id, event_type: row.event_type,
          attempt: attempts, status_code: statusCode,
          error: delivered ? null : error }, nowIso()).run();
    } catch { /* audit is best-effort; delivery result stands */ }
    return { ...row, attempts, last_attempt_at: attemptAt,
      status: delivered ? "sent" : failed ? "failed" : "pending",
      last_error: delivered ? null : error,
      last_status_code: statusCode, next_attempt_at: nextAttemptAt,
      sent_at: delivered ? nowIso() : null };
  } catch (err) {
    console.error(JSON.stringify({ level: "error",
      message: "webhook delivery attempt failed to record: " +
        String(err && err.message || err) }));
    return null;
  }
}
// Retry sweep: due 'pending' rows for one participant (active
// hooks only), bounded so one enqueue cannot fan out unboundedly.
async function sweepDueWebhookDeliveries(db, participantId,
    excludeIds = []) {
  try {
    const rows = (await db.prepare(
      "SELECT d.id FROM webhook_deliveries d " +
      "JOIN webhooks h ON h.id = d.webhook_id " +
      "WHERE d.participant_id = ? AND d.status = 'pending' " +
      "AND d.attempts < ? AND d.next_attempt_at IS NOT NULL " +
      "AND d.next_attempt_at <= ? AND h.status = 'active' " +
      "AND h.revoked_at IS NULL ORDER BY d.next_attempt_at, d.id " +
      "LIMIT 5")
      .bind(participantId, WEBHOOK_MAX_ATTEMPTS, nowIso()).all())
      .results.filter((r) => !excludeIds.includes(r.id));
    await Promise.allSettled(rows.map((r) =>
      attemptWebhookDelivery(db, r.id)));
    return rows.length;
  } catch { return 0; }
}
async function enqueueWebhooks(db, participantId, eventType, rfqId,
    detail, when) {
  const hooks = (await db.prepare(
    "SELECT * FROM webhooks WHERE participant_id = ? " +
    "AND status = 'active'").bind(participantId).all()).results
    .filter((h) => parseJsonSafe(h.event_types_json, [])
      .includes(eventType));
  const deliveryIds = [];
  for (const hook of hooks) {
    const deliveryId = uid("whd");
    const payload = { id: deliveryId, event: eventType,
      created_at: when, participant_id: participantId,
      rfq_id: rfqId || null, data: detail || {} };
    const signature = "sha256=" +
      await hmacHex(hook.secret_hash, canonical(payload));
    await db.prepare(
      "INSERT INTO webhook_deliveries (id, webhook_id, " +
      "participant_id, event_type, rfq_id, payload_json, signature, " +
      "status, attempts, created_at) VALUES (?,?,?,?,?,?,?,'pending',0,?)")
      .bind(deliveryId, hook.id, participantId, eventType,
        rfqId || null, JSON.stringify(payload), signature, when).run();
    deliveryIds.push(deliveryId);
  }
  // Deliver immediately after enqueue, in parallel, fully caught:
  // a slow/dead receiver (5s timeout each) never fails the trade
  // flow that produced the event. Then sweep this participant's
  // due retries — the only automatic retry trigger (no cron).
  try {
    await Promise.allSettled(deliveryIds.map((id) =>
      attemptWebhookDelivery(db, id)));
    await sweepDueWebhookDeliveries(db, participantId, deliveryIds);
  } catch { /* attempt/sweep already catch; belt and braces */ }
  return hooks.length;
}
async function alertNotify(db, recipientId, eventType, rfqId, detail,
    when) {
  await notifyStmt(db, recipientId, eventType, rfqId, detail, when).run();
  await enqueueWebhooks(db, recipientId, eventType, rfqId, detail, when);
}
async function alertExists(db, recipientId, eventType, rfqId,
    watchlistId, extraKey, extraVal) {
  let sql = "SELECT 1 AS x FROM notifications WHERE recipient_id = ? " +
    "AND event_type = ? AND json_extract(detail_json, " +
    "'$.watchlist_id') = ?";
  const binds = [recipientId, eventType, watchlistId];
  if (rfqId) { sql += " AND rfq_id = ?"; binds.push(rfqId); }
  if (extraKey) {
    sql += " AND json_extract(detail_json, '$." + extraKey + "') = ?";
    binds.push(extraVal);
  }
  return !!(await db.prepare(sql + " LIMIT 1").bind(...binds).first());
}

// RFQ trigger: invited bidders only, gpu/side/asset match, and the
// RFQ grade floor must accept the watched condition (a used/C watch
// does not match a grade-B-minimum request).
async function generateRfqWatchlistAlerts(db, rfq) {
  const invited = parseJsonSafe(
    typeof rfq.invited_dealers === "string"
      ? rfq.invited_dealers : JSON.stringify(rfq.invited_dealers || []),
    []);
  if (!invited.length) return 0;
  const ph = invited.map(() => "?").join(",");
  const watches = (await db.prepare(
    "SELECT * FROM watchlists WHERE status = 'active' AND gpu = ? " +
    "AND participant_id IN (" + ph + ") AND participant_id != ?")
    .bind(rfq.gpu, ...invited, rfq.buyer_id).all()).results
    .filter((w) => (w.side === "any" || w.side === rfq.side) &&
      (!w.asset_type || w.asset_type === (rfq.asset_type || "node")) &&
      CONDITION_RANK[conditionOf(rfq, "condition_minimum",
        "grade_minimum")] <= CONDITION_RANK[w.condition.toUpperCase()]);
  let sent = 0;
  for (const w of watches) {
    if (await alertExists(db, w.participant_id, "watchlist_alert",
        rfq.id, w.id)) continue;
    const cited = await citedLaneMedian(db, w.gpu, w.condition,
      w.asset_type || rfq.asset_type || "node");
    await alertNotify(db, w.participant_id, "watchlist_alert", rfq.id, {
      explanation: "A request you are invited to matches your " +
        w.gpu + " watchlist.",
      watchlist_id: w.id, gpu: rfq.gpu, condition: w.condition,
      side: rfq.side, quantity: rfq.quantity,
      grade_minimum: rfq.grade_minimum,
      max_price_cents: w.max_price_cents,
      cited_median_cents: cited ? cited.median_cents : null,
      cited_metric: cited ? cited.metric : null,
      cited_label: cited ? cited.label : null,
      price_at_or_below_max: cited
        ? cited.median_cents <= w.max_price_cents : null,
      quote_deadline_at: rfq.quote_deadline_at || null,
    }, rfq.created_at || nowIso());
    sent++;
  }
  return sent;
}
// Quote-price trigger: creator only (already sees the quote).
async function generateQuotePriceAlerts(db, rfq, quote) {
  if (quote.quote_type === "indicative" ||
      quote.status === "withdrawn") return 0;
  // Landed comparison: unit + shipping/quantity must be at/below
  // the per-unit maximum, not the bare unit price.
  const qty = rfq.quantity || 1;
  const landedTotal = quote.unit_cents * qty + (quote.shipping_cents || 0);
  const watches = (await db.prepare(
    "SELECT * FROM watchlists WHERE status = 'active' AND gpu = ? " +
    "AND participant_id = ?")
    .bind(rfq.gpu, rfq.buyer_id).all()).results
    .filter((w) => landedTotal <= w.max_price_cents * qty &&
      (w.side === "any" || w.side === rfq.side) &&
      CONDITION_RANK[conditionOf(quote, "condition", "grade")] >=
        CONDITION_RANK[w.condition.toUpperCase()]);
  // Only the opaque alias rides the alert (notification + webhook):
  // the real seeded id encodes the dealer, even to the creator.
  const alias = anonQuoteId(rfq.id, quote.id);
  let sent = 0;
  for (const w of watches) {
    if (await alertExists(db, w.participant_id, "price_alert", rfq.id,
        w.id, "quote_version_key",
        alias + ":v" + (quote.version || 1))) continue;
    await alertNotify(db, w.participant_id, "price_alert", rfq.id, {
      explanation: "A blind quote on your request is at or below " +
        "your watchlist maximum.",
      watchlist_id: w.id, gpu: rfq.gpu, condition: w.condition,
      quote_id: alias,
      quote_version_key: alias + ":v" + (quote.version || 1),
      quote_type: quote.quote_type || "firm",
      // Anonymised pre-award: no dealer_id/name, even to the creator
      // (this detail also rides webhook deliveries).
      anonymised: true,
      unit_cents: quote.unit_cents,
      landed_unit_cents: Math.round(landedTotal / qty),
      shipping_cents: quote.shipping_cents || 0, grade: quote.grade,
      max_price_cents: w.max_price_cents,
      label: "Blind quote at or below your watchlist max; " +
        "visible to you as RFQ creator only",
    }, quote.created_at || nowIso());
    sent++;
  }
  return sent;
}
// Cited-price trigger: evaluated on watchlist create and on demand.
async function evaluateWatchlistCitedPrice(db, w) {
  const cited = await citedLaneMedian(db, w.gpu, w.condition,
    w.asset_type || "node");
  if (!cited || cited.median_cents > w.max_price_cents)
    return { alerted: false, cited };
  if (await alertExists(db, w.participant_id, "price_alert", null, w.id,
      "cited_median_cents", cited.median_cents))
    return { alerted: false, cited, deduped: true };
  await alertNotify(db, w.participant_id, "price_alert", null, {
    explanation: "The cited median for your watchlist lane is at " +
      "or below your maximum.",
    watchlist_id: w.id, gpu: w.gpu, condition: w.condition,
    cited_median_cents: cited.median_cents, cited_n: cited.n,
    cited_metric: cited.metric,
    cited_sources: cited.sources, max_price_cents: w.max_price_cents,
    label: cited.label,
  }, nowIso());
  return { alerted: true, cited };
}


function statusCounts(rows, statuses) {
  const counts = { total: rows.length };
  for (const st of statuses)
    counts[st] = rows.filter((r) => r.status === st).length;
  return counts;
}
function watchlistView(w) {
  return { id: w.id, participant_id: w.participant_id, name: w.name,
    gpu: w.gpu, condition: w.condition,
    condition_display: String(w.condition || "").toUpperCase(),
    grade: w.grade, side: w.side,
    asset_type: w.asset_type, max_price_cents: w.max_price_cents,
    status: w.status, created_at: w.created_at,
    updated_at: w.updated_at };
}
async function handleCreateWatchlist(db, auth, body) {
  const bad = requireParticipant(auth); if (bad) return bad;
  if (!body || typeof body !== "object")
    return fail(400, "JSON body required", "invalid_body");
  const gpu = parseGpu(body.gpu);
  if (!gpu) return fail(422, "gpu must be one of " + ALL_GPUS.join(", "),
    "invalid_gpu");
  const condition = parseCondition(body.condition ?? body.grade);
  if (!condition) return fail(422,
    "condition must be new|refurbished|used|as_is (AS-IS/AS_IS/D " +
    "also accepted; or grade A|B|C|D)",
    "invalid_condition");
  const side = String(body.side || "any").toLowerCase();
  if (!["any", "buy", "sell"].includes(side))
    return fail(422, "side must be any|buy|sell", "invalid_side");
  const assetType = body.asset_type
    ? String(body.asset_type).toLowerCase() : null;
  if (assetType && !ASSET_TYPES.includes(assetType))
    return fail(422, "asset_type must be bare|node|rack",
      "invalid_asset_type");
  if (!isInt(body.max_price_cents) || body.max_price_cents <= 0 ||
      body.max_price_cents > MAX_CENTS)
    return fail(422, "max_price_cents must be an integer 1-" + MAX_CENTS,
      "invalid_max_price_cents");
  const name = body.name === undefined ? "" : cleanName(body.name);
  if (name === null)
    return fail(422, "name must be <=80 chars, no control chars",
      "invalid_name");
  const when = nowIso();
  const row = { id: uid("watch"), participant_id: auth.actor, name, gpu,
    condition, grade: CONDITION_GRADE[condition], side,
    asset_type: assetType, max_price_cents: body.max_price_cents,
    status: "active", created_at: when, updated_at: when };
  await db.prepare(
    "INSERT INTO watchlists (id, participant_id, name, gpu, condition, " +
    "grade, side, asset_type, max_price_cents, status, created_at, " +
    "updated_at) VALUES (?,?,?,?,?,?,?,?,?,'active',?,?)")
    .bind(row.id, row.participant_id, name, gpu, condition, row.grade,
      side, assetType, row.max_price_cents, when, when).run();
  const evaluation = await evaluateWatchlistCitedPrice(db, row);
  return json({ watchlist: watchlistView(row),
    cited_evaluation: { alerted: evaluation.alerted,
      cited_median_cents: evaluation.cited
        ? evaluation.cited.median_cents : null,
      cited_metric: evaluation.cited ? evaluation.cited.metric : null,
      cited_n: evaluation.cited ? evaluation.cited.n : null,
      label: evaluation.cited ? evaluation.cited.label
        : "No cited observations for this gpu/condition/unit lane" } },
    201);
}
async function handleListWatchlists(db, auth) {
  const bad = requireParticipant(auth); if (bad) return bad;
  const rows = (await db.prepare(
    "SELECT * FROM watchlists WHERE participant_id = ? " +
    "ORDER BY created_at, id").bind(auth.actor).all()).results;
  return json({ watchlists: rows.map(watchlistView),
    counts: statusCounts(rows, ["active", "paused"]) });
}
async function handleWatchlistAction(db, auth, id, action) {
  const bad = requireParticipant(auth); if (bad) return bad;
  const row = await getOwnRow(db, "watchlists", id, auth.actor);
  if (!row) return fail(404, "watchlist not found", "not_found");
  if (action === "delete") {
    await db.prepare("DELETE FROM watchlists WHERE id = ?")
      .bind(id).run();
    return json({ ok: true, deleted: id });
  }
  const status = action === "pause" ? "paused" : "active";
  await db.prepare("UPDATE watchlists SET status = ?, updated_at = ? " +
    "WHERE id = ?").bind(status, nowIso(), id).run();
  return json({ watchlist: watchlistView(
    await getOwnRow(db, "watchlists", id, auth.actor)) });
}
async function handleEvaluateWatchlists(db, auth) {
  const bad = requireParticipant(auth); if (bad) return bad;
  const rows = (await db.prepare(
    "SELECT * FROM watchlists WHERE participant_id = ? " +
    "AND status = 'active'").bind(auth.actor).all()).results;
  const results = [];
  for (const w of rows) {
    const ev = await evaluateWatchlistCitedPrice(db, w);
    results.push({ watchlist_id: w.id, alerted: ev.alerted,
      deduped: !!ev.deduped,
      cited_median_cents: ev.cited ? ev.cited.median_cents : null,
      cited_metric: ev.cited ? ev.cited.metric : null,
      max_price_cents: w.max_price_cents });
  }
  return json({ evaluated: results.length, results });
}

function templateView(t) {
  const payload = parseJsonSafe(t.payload_json, {});
  return { id: t.id, participant_id: t.participant_id, name: t.name,
    payload,
    summary: { side: payload.side || "buy", gpu: payload.gpu || null,
      quantity: payload.quantity ?? null,
      asset_type: payload.asset_type || null,
      label: [payload.side === "sell" ? "Sell" : "Buy",
        payload.quantity ? payload.quantity + " ×" : null,
        payload.gpu || "request"].filter(Boolean).join(" ") },
    created_at: t.created_at, updated_at: t.updated_at };
}
function cleanTemplatePayload(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { error: "payload must be an object of RFQ fields" };
  const unknown = Object.keys(raw)
    .filter((k) => !TEMPLATE_FIELDS.includes(k));
  if (unknown.length)
    return { error: "unknown template fields: " + unknown.join(", ") };
  const payload = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === "invited_dealers") {
      if (!Array.isArray(v) || v.length > 50 ||
          v.some((x) => typeof x !== "string"))
        return { error: "invited_dealers must be an array of ids" };
      payload[k] = v;
    } else if (["string", "number", "boolean"].includes(typeof v) ||
        v === null) payload[k] = v;
    else return { error: k + " must be a scalar" };
  }
  if (JSON.stringify(payload).length > 8000)
    return { error: "payload too large (max 8000 chars)" };
  return { payload };
}
async function handleCreateTemplate(db, auth, body) {
  const bad = requireParticipant(auth); if (bad) return bad;
  if (!body || typeof body !== "object")
    return fail(400, "JSON body required", "invalid_body");
  const name = cleanName(body.name);
  if (!name) return fail(422, "name is required (<=80 chars)",
    "invalid_name");
  const { payload, error } = cleanTemplatePayload(
    body.payload ?? body.template ?? {});
  if (error) return fail(422, error, "invalid_template");
  const when = nowIso();
  const id = uid("tpl");
  try {
    await db.prepare(
      "INSERT INTO rfq_templates (id, participant_id, name, " +
      "payload_json, created_at, updated_at) VALUES (?,?,?,?,?,?)")
      .bind(id, auth.actor, name, JSON.stringify(payload), when, when)
      .run();
  } catch (err) {
    if (String(err && err.message).includes("UNIQUE"))
      return fail(409, "a template with that name already exists",
        "duplicate_template");
    throw err;
  }
  return json({ template: templateView(
    await getOwnRow(db, "rfq_templates", id, auth.actor)) }, 201);
}
async function handleListTemplates(db, auth) {
  const bad = requireParticipant(auth); if (bad) return bad;
  const rows = (await db.prepare(
    "SELECT * FROM rfq_templates WHERE participant_id = ? ORDER BY name")
    .bind(auth.actor).all()).results;
  return json({ templates: rows.map(templateView),
    counts: { total: rows.length } });
}
async function handleTemplateAction(db, auth, id, action, body) {
  const bad = requireParticipant(auth); if (bad) return bad;
  const row = await getOwnRow(db, "rfq_templates", id, auth.actor);
  if (!row) return fail(404, "template not found", "not_found");
  if (action === "delete") {
    await db.prepare("DELETE FROM rfq_templates WHERE id = ?")
      .bind(id).run();
    return json({ ok: true, deleted: id });
  }
  if (action === "get") return json({ template: templateView(row) });
  // instantiate: template payload + per-use overrides (overrides win),
  // then the normal RFQ validation/privacy path runs unchanged.
  const overrides = (body && (body.overrides ?? body)) || {};
  const { payload: cleanOverrides, error } =
    cleanTemplatePayload(overrides);
  if (error) return fail(422, error, "invalid_template");
  const merged = { ...parseJsonSafe(row.payload_json, {}),
    ...cleanOverrides };
  // condition_minimum is the canonical alias: when supplied (in the
  // template or as an override) it wins over any grade_minimum, so
  // handleCreateRfq never sees a stale legacy grade instead.
  if (merged.condition_minimum !== undefined)
    delete merged.grade_minimum;
  return handleCreateRfq(db, auth, merged);
}

function apiKeyView(k) {
  const scopes = parseJsonSafe(k.scopes_json, []);
  // Prefix only: the secret/hash never leave the database after the
  // one-time create response. display_status folds in expiry, which
  // the stored status alone does not show.
  const expired = k.status === "active" && !!k.expires_at &&
    k.expires_at <= nowIso();
  return { id: k.id, participant_id: k.participant_id, name: k.name,
    key_prefix: k.key_prefix, prefix_label: k.key_prefix + "…", scopes,
    effective_scopes: scopes.includes("write")
      ? ["read", "write"] : scopes,
    status: k.status,
    display_status: k.status === "revoked" ? "revoked"
      : expired ? "expired" : "active",
    is_expired: expired,
    created_at: k.created_at,
    last_used_at: k.last_used_at, expires_at: k.expires_at,
    revoked_at: k.revoked_at };
}
async function handleCreateApiKey(db, auth, body) {
  const bad = requireParticipant(auth); if (bad) return bad;
  if (!body || typeof body !== "object")
    return fail(400, "JSON body required", "invalid_body");
  const name = cleanName(body.name);
  if (!name) return fail(422, "name is required (<=80 chars)",
    "invalid_name");
  const scopes = body.scopes === undefined ? ["read"] : body.scopes;
  if (!Array.isArray(scopes) || !scopes.length ||
      scopes.some((s) => !API_KEY_SCOPES.includes(s)))
    return fail(422, "scopes must be a non-empty subset of read|write",
      "invalid_scopes");
  let expiresAt = null;
  if (body.expires_at !== undefined && body.expires_at !== null) {
    if (typeof body.expires_at !== "string" ||
        Number.isNaN(Date.parse(body.expires_at)) ||
        Date.parse(body.expires_at) <= Date.now())
      return fail(422, "expires_at must be a future ISO timestamp",
        "invalid_expires_at");
    expiresAt = new Date(body.expires_at).toISOString();
    if (expiresAt <= nowIso())
      return fail(422, "expires_at must be in the future",
        "invalid_expires_at");
  }
  const secret = "ak_" + crypto.randomUUID().replace(/-/g, "") +
    crypto.randomUUID().replace(/-/g, "");
  const id = uid("key");
  await db.prepare(
    "INSERT INTO api_keys (id, participant_id, name, key_prefix, " +
    "key_hash, scopes_json, status, created_at, expires_at) " +
    "VALUES (?,?,?,?,?,?,'active',?,?)")
    .bind(id, auth.actor, name, secret.slice(0, 11),
      await sha256Hex(secret),
      JSON.stringify([...new Set(scopes)]), nowIso(), expiresAt).run();
  return json({ api_key: apiKeyView(
      await getOwnRow(db, "api_keys", id, auth.actor)),
    secret,
    note: "Store this key now; only its SHA-256 hash is kept and it " +
      "cannot be shown again. Send it as x-api-key or Bearer token." },
    201);
}
async function handleListApiKeys(db, auth) {
  const bad = requireParticipant(auth); if (bad) return bad;
  const rows = (await db.prepare(
    "SELECT * FROM api_keys WHERE participant_id = ? " +
    "ORDER BY created_at, id").bind(auth.actor).all()).results;
  const views = rows.map(apiKeyView);
  return json({ api_keys: views,
    counts: { total: views.length,
      active: views.filter((k) => k.display_status === "active").length,
      revoked: views.filter((k) => k.display_status === "revoked").length,
      expired: views.filter((k) => k.display_status === "expired").length } });
}
async function handleRevokeApiKey(db, auth, id) {
  const bad = requireParticipant(auth); if (bad) return bad;
  const row = await getOwnRow(db, "api_keys", id, auth.actor);
  if (!row) return fail(404, "api key not found", "not_found");
  if (row.status !== "revoked")
    await db.prepare("UPDATE api_keys SET status = 'revoked', " +
      "revoked_at = ? WHERE id = ?").bind(nowIso(), id).run();
  return json({ api_key: apiKeyView(
    await getOwnRow(db, "api_keys", id, auth.actor)) });
}
// x-api-key header, or Authorization: Bearer ak_... . A presented but
// invalid/revoked/expired key is a hard 401 (no silent fallback).
async function authenticateApiKey(request, db) {
  let presented = request.headers.get("x-api-key") || "";
  if (!presented) {
    const m = (request.headers.get("authorization") || "")
      .match(/^Bearer\s+(ak_.+)$/i);
    if (m) presented = m[1].trim();
  }
  if (!presented) return null;
  const row = await db.prepare(
    "SELECT k.*, p.name AS participant_name, p.role, p.kyb_status " +
    "FROM api_keys k JOIN participants p ON p.id = k.participant_id " +
    "WHERE k.key_hash = ?")
    .bind(await sha256Hex(presented)).first();
  if (!row) return fail(401, "invalid api key", "invalid_api_key");
  if (row.status !== "active")
    return fail(401, "api key is revoked", "api_key_revoked");
  if (row.expires_at && row.expires_at <= nowIso())
    return fail(401, "api key is expired", "api_key_expired");
  if (row.kyb_status !== "verified")
    return fail(403, "participant is not KYB-verified", "not_verified");
  await db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?")
    .bind(nowIso(), row.id).run();
  return { role: row.role, actor: row.participant_id,
    participant: { id: row.participant_id,
      name: row.participant_name, role: row.role,
      kyb_status: row.kyb_status },
    api_key: { id: row.id, name: row.name,
      scopes: parseJsonSafe(row.scopes_json, []) } };
}

function webhookView(h) {
  return { id: h.id, participant_id: h.participant_id, name: h.name,
    url: h.url, event_types: parseJsonSafe(h.event_types_json, []),
    status: h.revoked_at ? "revoked" : h.status,
    created_at: h.created_at,
    updated_at: h.updated_at, revoked_at: h.revoked_at };
}
// SSRF guard for webhook URLs, checked at creation AND re-checked
// at send time in attemptWebhookDelivery (redirects are not
// followed). Residual risk: a public hostname whose DNS resolves
// to a private address (rebinding) cannot be checked from a
// Worker fetch; the platform fetch is the last line there.
// https only — no localhost exception — and no private, loopback,
// link-local, CGNAT, documentation, multicast or reserved IP
// literals (v4, v6, and v4-mapped v6), no *.localhost/*.local/
// *.internal names, and no single-label hosts (e.g. "metadata").
function isPrivateIpv4(host) {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null; // not an IPv4 literal
  const [a, b] = [Number(m[1]), Number(m[2])];
  if ([m[1], m[2], m[3], m[4]].some((p) => Number(p) > 255))
    return true;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || b === 0 || b === 2)) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0) || (a === 100 && b >= 64 && b <= 127);
}
function isNonPublicWebhookHost(hostname) {
  let host = String(hostname || "").toLowerCase()
    .replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host || host === "localhost" ||
      host.endsWith(".localhost") || host.endsWith(".local") ||
      host.endsWith(".internal"))
    return true;
  const v4 = isPrivateIpv4(host);
  if (v4 !== null) return v4;
  if (host.includes(":")) { // IPv6 literal
    if (host === "::1" || host === "::") return true;
    const mapped = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIpv4(mapped[1]) !== false;
    if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(host)) {
      const parts = host.split(":").slice(3)
        .map((h) => parseInt(h, 16));
      return isPrivateIpv4(
        [parts[0] >> 8, parts[0] & 255, parts[1] >> 8,
          parts[1] & 255].join(".")) !== false;
    }
    const first = parseInt(host.split(":")[0] || "0", 16);
    return (first >= 0xfe80 && first <= 0xfebf) || // link-local
      (first >= 0xfc00 && first <= 0xfdff) || // unique-local
      first >= 0xff00 || // multicast
      host.startsWith("2001:db8:") || host === "2001:db8::";
  }
  // DNS name: must be a dotted FQDN with sane labels.
  if (!host.includes(".") ||
      !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/
        .test(host))
    return true;
  return false;
}
async function handleCreateWebhook(db, auth, body) {
  const bad = requireParticipant(auth); if (bad) return bad;
  if (!body || typeof body !== "object")
    return fail(400, "JSON body required", "invalid_body");
  const name = cleanName(body.name);
  if (!name) return fail(422, "name is required (<=80 chars)",
    "invalid_name");
  if (typeof body.url !== "string" || body.url.length < 8 ||
      body.url.length > 500)
    return fail(422, "url must be a string of 8-500 chars",
      "invalid_url");
  let url;
  try { url = new URL(body.url); } catch {
    return fail(422, "url must be a valid URL", "invalid_url"); }
  if (url.protocol !== "https:")
    return fail(422, "url must be https", "invalid_url");
  if (isNonPublicWebhookHost(url.hostname))
    return fail(422, "url host must be a public host", "invalid_url");
  if (url.username || url.password)
    return fail(422, "url must not embed credentials", "invalid_url");
  const events = body.event_types === undefined
    ? ["watchlist_alert", "price_alert"] : body.event_types;
  if (!Array.isArray(events) || !events.length ||
      events.some((e) => !WEBHOOK_EVENTS.includes(e)))
    return fail(422, "event_types must be a non-empty subset of " +
      WEBHOOK_EVENTS.join("|"), "invalid_event_types");
  const secret = "whsec_" + crypto.randomUUID().replace(/-/g, "") +
    crypto.randomUUID().replace(/-/g, "");
  const id = uid("whk");
  const when = nowIso();
  await db.prepare(
    "INSERT INTO webhooks (id, participant_id, name, url, secret_hash, " +
    "event_types_json, status, created_at, updated_at) " +
    "VALUES (?,?,?,?,?,?,'active',?,?)")
    .bind(id, auth.actor, name, url.toString(),
      await sha256Hex(secret),
      JSON.stringify([...new Set(events)]), when, when).run();
  await auditStmt(db, "system", "webhook", id, auth.actor,
    "webhook_created",
    { event_types: [...new Set(events)] }, when).run();
  return json({ webhook: webhookView(
      await getOwnRow(db, "webhooks", id, auth.actor)),
    secret,
    note: "Store this secret now; only its SHA-256 hash is kept. " +
      "Each event is POSTed to your URL as canonical JSON with " +
      "header " + WEBHOOK_SIGNATURE_HEADER + ": sha256=" +
      "HMAC-SHA256(key=SHA-256(secret) bytes, raw body). " +
      "Failed deliveries retry up to " + WEBHOOK_MAX_ATTEMPTS +
      " attempts." }, 201);
}
async function handleListWebhooks(db, auth) {
  const bad = requireParticipant(auth); if (bad) return bad;
  const rows = (await db.prepare(
    "SELECT * FROM webhooks WHERE participant_id = ? " +
    "ORDER BY created_at, id").bind(auth.actor).all()).results;
  return json({ webhooks: rows.map(webhookView),
    counts: statusCounts(rows, ["active", "disabled"]) });
}
function webhookDeliveryView(r, actor) {
  return { id: r.id, webhook_id: r.webhook_id,
    event_type: r.event_type, rfq_id: r.rfq_id,
    payload: (() => { const raw = parseJsonSafe(r.payload_json, {});
      const clean = scrubQuoteIdsDetail(
        scrubIdentityDetail(raw, new Set([actor])), r.rfq_id);
      if (raw && raw.id) clean.id = raw.id;
      return clean; })(),
    signature: r.signature, status: r.status, attempts: r.attempts,
    max_attempts: WEBHOOK_MAX_ATTEMPTS,
    retryable: r.status === "pending" &&
      r.attempts < WEBHOOK_MAX_ATTEMPTS,
    next_attempt_at: r.next_attempt_at || null,
    sent_at: r.sent_at || null, last_error: r.last_error || null,
    last_attempt_at: r.last_attempt_at || null,
    last_status_code: r.last_status_code ?? null,
    created_at: r.created_at };
}
async function handleWebhookAction(db, auth, id, action) {
  const bad = requireParticipant(auth); if (bad) return bad;
  const row = await getOwnRow(db, "webhooks", id, auth.actor);
  if (!row) return fail(404, "webhook not found", "not_found");
  if (action === "disable" || action === "revoke") {
    // Disable is reversible; revoke is terminal (revoked_at set,
    // secret hash cleared) so a leaked secret can never be revived
    // by enable. Schema status stays active|disabled. Pending
    // deliveries of a disabled/revoked hook are never attempted.
    const when = nowIso();
    if (action === "revoke")
      await db.prepare("UPDATE webhooks SET status = 'disabled', " +
        "revoked_at = ?, secret_hash = '', updated_at = ? WHERE id = ?")
        .bind(when, when, id).run();
    else
      await db.prepare("UPDATE webhooks SET status = 'disabled', " +
        "updated_at = ? WHERE id = ? AND revoked_at IS NULL")
        .bind(when, id).run();
    await auditStmt(db, "system", "webhook", id, auth.actor,
      action === "revoke" ? "webhook_revoked" : "webhook_disabled",
      {}, when).run();
    return json({ webhook: webhookView(
      await getOwnRow(db, "webhooks", id, auth.actor)) });
  }
  if (action === "enable") {
    if (row.revoked_at)
      return fail(409, "webhook was revoked and cannot be re-enabled; " +
        "create a new webhook for a fresh secret", "webhook_revoked");
    const when = nowIso();
    const upd = await db.prepare("UPDATE webhooks SET status = 'active', " +
      "updated_at = ? WHERE id = ? AND revoked_at IS NULL")
      .bind(when, id).run();
    if (!upd.meta || upd.meta.changes !== 1)
      return fail(409, "webhook was revoked and cannot be re-enabled",
        "webhook_revoked");
    await auditStmt(db, "system", "webhook", id, auth.actor,
      "webhook_enabled", {}, when).run();
    return json({ webhook: webhookView(
      await getOwnRow(db, "webhooks", id, auth.actor)) });
  }
  // test: enqueue one signed delivery and POST it immediately; the
  // response reports the real outcome (sent / pending-retry /
  // failed), never a queued-only claim.
  if (row.status !== "active" || row.revoked_at)
    return fail(409, "webhook is disabled", "webhook_disabled");
  const when = nowIso();
  const deliveryId = uid("whd");
  const payload = { id: deliveryId, event: "webhook_test",
    created_at: when, participant_id: auth.actor, rfq_id: null,
    data: { message: "test delivery" } };
  const signature = "sha256=" +
    await hmacHex(row.secret_hash, canonical(payload));
  await db.prepare(
    "INSERT INTO webhook_deliveries (id, webhook_id, participant_id, " +
    "event_type, rfq_id, payload_json, signature, status, attempts, " +
    "created_at) VALUES (?,?,?,'webhook_test',NULL,?,?,'pending',0,?)")
    .bind(deliveryId, id, auth.actor, JSON.stringify(payload),
      signature, when).run();
  await auditStmt(db, "system", "webhook", id, auth.actor,
    "webhook_test_sent", { delivery_id: deliveryId }, when).run();
  await attemptWebhookDelivery(db, deliveryId);
  const saved = await db.prepare(
    "SELECT * FROM webhook_deliveries WHERE id = ?")
    .bind(deliveryId).first();
  return json({ delivery: webhookDeliveryView(saved, auth.actor) },
    201);
}
// Manual retry: force one attempt now, ignoring next_attempt_at
// backoff. Own deliveries only (404 otherwise); terminal rows and
// disabled/revoked hooks are 409, never silently re-sent.
async function handleRetryWebhookDelivery(db, auth, deliveryId) {
  const bad = requireParticipant(auth); if (bad) return bad;
  const row = await db.prepare(
    "SELECT d.*, h.status AS hook_status, " +
    "h.revoked_at AS hook_revoked_at FROM webhook_deliveries d " +
    "JOIN webhooks h ON h.id = d.webhook_id " +
    "WHERE d.id = ? AND d.participant_id = ?")
    .bind(deliveryId, auth.actor).first();
  if (!row) return fail(404, "delivery not found", "not_found");
  if (row.status !== "pending" ||
      row.attempts >= WEBHOOK_MAX_ATTEMPTS)
    return fail(409, "delivery is " + row.status +
      " and cannot be retried", "delivery_not_retryable");
  if (row.hook_status !== "active" || row.hook_revoked_at)
    return fail(409, "webhook is disabled", "webhook_disabled");
  await auditStmt(db, "system", "webhook_delivery", deliveryId,
    auth.actor, "webhook_delivery_retry_requested",
    { webhook_id: row.webhook_id, attempt: row.attempts + 1 },
    nowIso()).run();
  await attemptWebhookDelivery(db, deliveryId);
  const saved = await db.prepare(
    "SELECT * FROM webhook_deliveries WHERE id = ?")
    .bind(deliveryId).first();
  return json({ delivery: webhookDeliveryView(saved, auth.actor) });
}
async function handleListWebhookDeliveries(db, auth, url) {
  const bad = requireParticipant(auth); if (bad) return bad;
  const limit = pageParam(url, "limit", 50, 1, 200);
  const offset = pageOffset(url);
  if (limit === null || offset === null)
    return fail(422, "limit must be an integer 1-200, offset >= 0",
      "invalid_limit");
  const rows = (await db.prepare(
    "SELECT * FROM webhook_deliveries WHERE participant_id = ? " +
    "ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?")
    .bind(auth.actor, limit + 1, offset).all()).results;
  const hasMore = rows.length > limit;
  return json({ ...pageMeta(offset, limit,
      Math.min(rows.length, limit),
      hasMore ? offset + limit + 1 : offset + rows.length),
    deliveries: rows.slice(0, limit).map((r) =>
      webhookDeliveryView(r, auth.actor)) });
}

async function fleetView(db, a) {
  const cited = await citedLaneMedian(db, a.gpu, a.condition, a.asset_type);
  return { id: a.id, participant_id: a.participant_id,
    serial: a.serial, gpu: a.gpu, condition: a.condition,
    condition_display: String(a.condition || "").toUpperCase(),
    grade: a.grade, asset_type: a.asset_type,
    catalog_sku: a.catalog_sku,
    location: { city: a.location_city, state: a.location_state,
      country: a.location_country, region: a.location_region },
    status: a.status, created_at: a.created_at,
    updated_at: a.updated_at,
    valuation: cited ? { value_cents: cited.median_cents,
        metric: cited.metric,
        unit: cited.unit, n: cited.n, sources: cited.sources,
        observed_from: cited.observed_from,
        observed_to: cited.observed_to, label: cited.label }
      : { value_cents: null,
          label: "No cited observations for this gpu/condition/unit " +
            "lane; no value is invented" } };
}
function parseFleetBody(body, partial = false) {
  const out = {};
  const need = (k) => !partial || body[k] !== undefined;
  if (need("serial")) {
    const serial = cleanName(body.serial);
    if (!serial) return { error: "serial is required (<=80 chars)" };
    out.serial = serial;
  }
  if (need("gpu")) {
    const gpu = parseGpu(body.gpu);
    if (!gpu) return { error: "gpu must be one of " + ALL_GPUS.join(", ") };
    out.gpu = gpu;
  }
  if (need("condition") || body.grade !== undefined) {
    const condition = parseCondition(body.condition ?? body.grade);
    if (!condition)
      return { error: "condition must be new|refurbished|used|as_is " +
        "(AS-IS/AS_IS/D also accepted)" };
    out.condition = condition;
    out.grade = CONDITION_GRADE[condition];
  }
  if (body.asset_type !== undefined) {
    const at = String(body.asset_type).toLowerCase();
    if (!ASSET_TYPES.includes(at))
      return { error: "asset_type must be bare|node|rack" };
    out.asset_type = at;
  } else if (!partial) out.asset_type = "node";
  if (body.catalog_sku !== undefined) {
    if (body.catalog_sku !== null &&
        typeof body.catalog_sku !== "string")
      return { error: "catalog_sku must be a catalog slug" };
    const sku = body.catalog_sku
      ? body.catalog_sku.trim().toLowerCase() : null;
    if (sku && (sku.length > 64 || !catalogSkuEntry(sku)))
      return { error: "catalog_sku must be a catalog slug" };
    out.catalog_sku = sku;
    if (sku) {
      const [skuAsset, skuGpu] = catalogSkuEntry(sku);
      if (out.gpu && out.gpu !== skuGpu)
        return { error: "gpu contradicts catalog_sku" };
      if (out.asset_type && body.asset_type !== undefined &&
          out.asset_type !== skuAsset)
        return { error: "asset_type contradicts catalog_sku" };
      out.gpu = skuGpu; out.asset_type = skuAsset;
    }
  }
  if (need("location_city")) {
    const city = cleanName(body.location_city, 100);
    if (!city) return { error: "location_city is required" };
    out.location_city = city;
  }
  if (body.location_country !== undefined || !partial) {
    const country = String(body.location_country || "US")
      .trim().toUpperCase();
    if (!ISO_COUNTRIES.has(country))
      return { error: "location_country must be an ISO alpha-2 code" };
    out.location_country = country;
  }
  if (body.location_state !== undefined)
    out.location_state = body.location_state
      ? String(body.location_state).trim().toUpperCase().slice(0, 2)
      : null;
  if (body.location_region !== undefined)
    out.location_region = body.location_region
      ? cleanName(body.location_region, 100) : null;
  if (body.status !== undefined) {
    const st = String(body.status).toLowerCase();
    if (!FLEET_STATUSES.includes(st))
      return { error: "status must be " + FLEET_STATUSES.join("|") };
    out.status = st;
  } else if (!partial) out.status = "in_service";
  return { fields: out };
}
async function handleCreateFleetAsset(db, auth, body) {
  const bad = requireParticipant(auth); if (bad) return bad;
  if (!body || typeof body !== "object")
    return fail(400, "JSON body required", "invalid_body");
  const { fields, error } = parseFleetBody(body);
  if (error) return fail(422, error, "invalid_fleet_asset");
  const id = uid("asset");
  const when = nowIso();
  try {
    await db.prepare(
      "INSERT INTO fleet_assets (id, participant_id, serial, gpu, " +
      "condition, grade, asset_type, catalog_sku, location_city, " +
      "location_state, location_country, location_region, status, " +
      "created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind(id, auth.actor, fields.serial, fields.gpu, fields.condition,
        fields.grade, fields.asset_type, fields.catalog_sku ?? null,
        fields.location_city, fields.location_state ?? null,
        fields.location_country, fields.location_region ?? null,
        fields.status, when, when).run();
  } catch (err) {
    if (String(err && err.message).includes("UNIQUE"))
      return fail(409, "serial already registered for your company",
        "duplicate_serial");
    throw err;
  }
  return json({ asset: await fleetView(db,
    await getOwnRow(db, "fleet_assets", id, auth.actor)) }, 201);
}
async function handleListFleet(db, auth) {
  const bad = requireParticipant(auth); if (bad) return bad;
  const rows = (await db.prepare(
    "SELECT * FROM fleet_assets WHERE participant_id = ? " +
    "ORDER BY gpu, serial").bind(auth.actor).all()).results;
  const assets = [];
  for (const r of rows) assets.push(await fleetView(db, r));
  const valued = assets.filter((a) => a.valuation.value_cents !== null);
  return json({ assets,
    counts: statusCounts(assets,
      ["in_service", "storage", "listed", "maintenance", "retired",
        "sold"]),
    summary: { count: assets.length, valued_count: valued.length,
      total_valuation_cents: valued.reduce(
        (s, a) => s + a.valuation.value_cents, 0),
      label: "Sum of cited-median valuations where a cited lane " +
        "exists; not a settled trade value" } });
}
async function handleFleetAction(db, auth, id, action, body) {
  const bad = requireParticipant(auth); if (bad) return bad;
  const row = await getOwnRow(db, "fleet_assets", id, auth.actor);
  if (!row) return fail(404, "fleet asset not found", "not_found");
  if (action === "delete") {
    await db.prepare("DELETE FROM fleet_assets WHERE id = ?")
      .bind(id).run();
    return json({ ok: true, deleted: id });
  }
  if (action === "get")
    return json({ asset: await fleetView(db, row) });
  const { fields, error } = parseFleetBody(body || {}, true);
  if (error) return fail(422, error, "invalid_fleet_asset");
  const keys = Object.keys(fields);
  if (!keys.length)
    return fail(422, "no updatable fields supplied", "invalid_body");
  try {
    await db.prepare("UPDATE fleet_assets SET " +
      keys.map((k) => k + " = ?").join(", ") +
      ", updated_at = ? WHERE id = ?")
      .bind(...keys.map((k) => fields[k]), nowIso(), id).run();
  } catch (err) {
    if (String(err && err.message).includes("UNIQUE"))
      return fail(409, "serial already registered for your company",
        "duplicate_serial");
    throw err;
  }
  return json({ asset: await fleetView(db,
    await getOwnRow(db, "fleet_assets", id, auth.actor)) });
}

// Idempotency
async function idemLookup(db, actor, key, endpoint, bodyText) {
  if (!key) return null;
  const row = await db.prepare(
    "SELECT request_hash, status_code, response_json FROM idempotency_keys " +
    "WHERE actor_id = ? AND key = ? AND endpoint = ?")
    .bind(actor, key, endpoint).first();
  if (!row) return null;
  if (row.request_hash !== await sha256Hex(bodyText))
    return fail(409, "Idempotency-Key reused with a different payload",
      "idempotency_conflict");
  return json(JSON.parse(row.response_json), row.status_code);
}
async function idemStoreStmt(db, actor, key, endpoint, bodyText, status, payload) {
  if (!key) return null;
  return db.prepare(
    "INSERT OR IGNORE INTO idempotency_keys " +
    "(actor_id, key, endpoint, request_hash, status_code, response_json) " +
    "VALUES (?,?,?,?,?,?)")
    .bind(actor, key, endpoint, await sha256Hex(bodyText), status,
      JSON.stringify(payload));
}

async function idemStoreStmtGated(db, actor, key, endpoint, bodyText, status,
    payload, gateSql, gateBinds = []) {
  if (!key) return null;
  return db.prepare(
    "INSERT OR IGNORE INTO idempotency_keys " +
    "(actor_id, key, endpoint, request_hash, status_code, response_json) " +
    "SELECT ?,?,?,?,?,? WHERE " + gateSql)
    .bind(actor, key, endpoint, await sha256Hex(bodyText), status,
      JSON.stringify(payload), ...gateBinds);
}

// Handlers
async function handleHealth(db, auth) {
  // Health is not an activity oracle: no global table counts for
  // anyone here (owner counts live on /api/owner/health); escrow
  // amounts in reconciliation are scoped to the caller's trades.
  if (!auth || !auth.actor) {
    const rec = await reconciliation(db);
    const risk = await riskControls(db);
    return json({ ok: rec.ok, db: true, version: VERSION,
      trading_halted: risk.trading_halted,
      halt_reason: risk.halt_reason }, rec.ok ? 200 : 503);
  }
  const rec = await scopedReconciliation(db, auth);
  const risk = await riskControls(db);
  return json({ ok: rec.ok, db: true, version: VERSION,
    trading_halted: risk.trading_halted, halt_reason: risk.halt_reason,
    started_at: startedAt(), uptime_seconds: uptimeSeconds(),
    reconciliation: rec }, rec.ok ? 200 : 503);
}

function participantView(p) {
  return { id: p.id, name: p.name, role: p.role,
    region: p.region || null,
    verified: p.kyb_status === "verified", kyb_status: p.kyb_status,
    joined: p.joined_at || null };
}
// Participant directory for buyer/dealer callers, blindness-safe:
// role counts, the caller's own company, anonymised invite options
// (id + role only, so a creator can still invite a newly approved
// firm), and names only for post-award trade counterparties — the
// same identities the trade view already reveals. The full named
// roster is owner-only (/api/owner/participants); serving it here
// let any participant enumerate the whole anonymity set pre-award.
async function handleParticipants(db, auth) {
  if (!auth || !auth.actor || auth.role === "market")
    return fail(403, "login required", "forbidden");
  const [rowsRes, tradeRes] = await db.batch([
    db.prepare(
      "SELECT p.id, p.name, p.role, p.kyb_status, p.joined_at, " +
      "COALESCE(p.region, a.region) AS region FROM participants p " +
      "LEFT JOIN participant_applications a " +
      "ON a.participant_id = p.id " +
      "WHERE p.kyb_status = 'verified' ORDER BY p.role, p.id"),
    db.prepare(
      "SELECT buyer_id, dealer_id FROM trades " +
      "WHERE buyer_id = ? OR dealer_id = ?")
      .bind(auth.actor, auth.actor),
  ]);
  const rows = rowsRes.results;
  const counterpartyIds = new Set();
  for (const t of tradeRes.results) {
    if (t.buyer_id !== auth.actor) counterpartyIds.add(t.buyer_id);
    if (t.dealer_id !== auth.actor) counterpartyIds.add(t.dealer_id);
  }
  const counts = { buyers: 0, dealers: 0, total: rows.length };
  const counters = { buyer: 0, dealer: 0 };
  let self = null;
  const participants = rows.map((p) => {
    if (p.role === "buyer") counts.buyers++;
    if (p.role === "dealer") counts.dealers++;
    if (p.id === auth.actor) {
      self = { ...participantView(p), is_self: true,
        label: p.name };
      return self;
    }
    counters[p.role] = (counters[p.role] || 0) + 1;
    const revealed = counterpartyIds.has(p.id);
    return { id: p.id, role: p.role,
      verified: p.kyb_status === "verified",
      kyb_status: p.kyb_status, is_self: false,
      is_counterparty: revealed,
      // Name only where a trade already revealed it to this caller.
      ...(revealed ? { name: p.name } : {}),
      label: revealed ? p.name
        : "Verified " + p.role + " " + counters[p.role] };
  });
  return json({ participants, counts, self });
}

async function handleBootstrap(db, auth, url) {
  // Default page is 50 RFQ details; callers page the rest via
  // offset here or /api/rfqs. has_more/next_offset drive that.
  const limit = url ? pageParam(url, "limit", 50, 1, 100) : 50;
  if (limit === null)
    return fail(422, "limit must be an integer 1-100", "invalid_limit");
  const offset = url ? pageParam(url, "offset", 0, 0, 100000) : 0;
  if (offset === null)
    return fail(422, "offset must be an integer 0-100000",
      "invalid_offset");
  // No participant roster here: bootstrap is served to the public
  // Market view too, and bundling the id->name directory into every
  // page load leaked it. Logged-in participants fetch the directory
  // explicitly from GET /api/participants (invite picker / People).
  // `participants: []` stays for shape compatibility.
  const [rfqs, market] = await Promise.all([
    listRfqs(db, auth, { limit, offset }),
    marketData(db),
  ]);
  const details = await rfqDetails(db, rfqs, auth);
  const total = rfqs.length ? (rfqs[0]._total ?? rfqs.length)
    : (rfqs._total ?? 0);
  const hasMore = offset + details.length < total;
  return json({ participants: [], rfqs: details, market,
    rfqs_total: total, limit, offset, has_more: hasMore,
    next_offset: hasMore ? offset + details.length : null });
}

// "My quotes" (quoted=1): RFQs where the actor has a quote that was
// not withdrawn — submitted (live or expired), accepted, or rejected.
// A withdrawn quote is the actor retracting, so it leaves My quotes
// (it still shows in the RFQ detail/history). Same visibility
// predicate as the plain list, so quoted can only narrow, never widen.
const QUOTED_STATUSES = ["submitted", "accepted", "rejected", "expired"];
async function listRfqs(db, auth,
    { status, side, gpu, limit, offset, quoted } = {}) {
  if (!auth.actor) return []; // market: no RFQ data at all
  await expirePastDeadlineRfqs(db);
  // Own RFQs (either side), RFQs the actor is INVITED to bid on, and
  // any RFQ the actor already quoted/bid on. Uninvited requests never
  // appear. Filters + pagination in SQL; total via COUNT(*) OVER()
  // window on the same scan. Detail views stay blind.
  const where = ["(r.buyer_id = ? OR " + INVITED_EXISTS_R + " OR EXISTS " +
    "(SELECT 1 FROM quotes q WHERE q.rfq_id = r.id AND q.dealer_id = ?))"];
  const binds = [auth.actor, auth.actor, auth.actor];
  if (quoted) {
    where.push("EXISTS (SELECT 1 FROM quotes q2 WHERE q2.rfq_id = r.id " +
      "AND q2.dealer_id = ? AND q2.status IN (" +
      QUOTED_STATUSES.map(() => "?").join(",") + "))");
    binds.push(auth.actor, ...QUOTED_STATUSES);
  }
  if (status) { where.push("r.status = ?"); binds.push(status); }
  if (side) { where.push("r.side = ?"); binds.push(side); }
  if (gpu) { where.push("r.gpu = ?"); binds.push(gpu); }
  let sql = "SELECT r.*, p.name AS buyer_name, COUNT(*) OVER() AS _total " +
    "FROM rfqs r JOIN participants p ON p.id = r.buyer_id WHERE " +
    where.join(" AND ") + " ORDER BY r.created_at, r.id";
  const pageBinds = [...binds];
  if (limit !== undefined) {
    sql += " LIMIT ? OFFSET ?";
    pageBinds.push(limit, offset || 0);
  }
  const rows = (await db.prepare(sql).bind(...pageBinds).all()).results;
  if (limit !== undefined && !rows.length && (offset || 0) > 0) {
    // Window total vanishes on an empty page past the end; recount so
    // total stays correct for pagination beyond the last page.
    const count = await db.prepare(
      "SELECT COUNT(*) AS n FROM rfqs r WHERE " + where.join(" AND "))
      .bind(...binds).first();
    return Object.assign([], { _total: count ? count.n : 0 });
  }
  return rows;
}

async function handleListRfqs(db, auth, url) {
  const quotedRaw = url.searchParams.get("quoted");
  if (quotedRaw !== null &&
      !["1", "true", "0", "false"].includes(quotedRaw))
    return fail(422, "quoted must be 1 or 0", "invalid_quoted");
  const quoted = quotedRaw === "1" || quotedRaw === "true";
  const status = url.searchParams.get("status");
  const side = url.searchParams.get("side");
  const gpu = url.searchParams.get("gpu");
  if (status && !["open", "awarded", "cancelled", "expired"].includes(status))
    return fail(422, "status must be open|awarded|cancelled|expired",
      "invalid_status");
  if (side && !["buy", "sell"].includes(side))
    return fail(422, "side must be buy|sell", "invalid_side");
  if (gpu && !ALL_GPUS.includes(gpu.toUpperCase()))
    return fail(422, "gpu must be one of " + ALL_GPUS.join(", "),
      "invalid_gpu");
  const limit = pageParam(url, "limit", 50, 1, 100);
  const offset = pageParam(url, "offset", 0, 0, 100000);
  if (limit === null)
    return fail(422, "limit must be an integer 1-100", "invalid_limit");
  if (offset === null)
    return fail(422, "offset must be an integer 0-100000", "invalid_offset");
  const page = await listRfqs(db, auth,
    { status, side, gpu: gpu && gpu.toUpperCase(), limit, offset,
      quoted });
  const total = page.length ? page[0]._total : (page._total ?? 0);
  const details = await rfqDetails(db, page, auth);
  return json({ rfqs: details, total, limit, offset, quoted,
    has_more: offset + details.length < total,
    next_offset: offset + details.length < total
      ? offset + details.length : null,
    ...(quoted ? { quoted_statuses: QUOTED_STATUSES } : {}) });
}

// Creator chooses who may see/bid: body.invited_dealers (participant
// ids). Omitted = every eligible verified participant (buy: dealers;
// sell: everyone except the creator). Explicit list is validated hard:
// verified, not the creator, dealers only on the buy side.
async function resolveInvited(db, auth, side, body) {
  if (body.invited_dealers === undefined) {
    const rows = (await db.prepare(
      "SELECT id FROM participants WHERE kyb_status = 'verified' " +
      "AND id != ?" + (side === "buy" ? " AND role = 'dealer'" : "") +
      " ORDER BY id").bind(auth.actor).all()).results;
    return { invited: rows.map((r) => r.id) };
  }
  const raw = body.invited_dealers;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 50 ||
      raw.some((x) => typeof x !== "string" || !x.trim()))
    return { error: fail(422,
      "invited_dealers must be a non-empty array of participant ids",
      "invalid_invited_dealers") };
  const invited = [...new Set(raw.map((x) => x.trim().toLowerCase()))];
  if (invited.includes(auth.actor))
    return { error: fail(422,
      "the RFQ creator cannot invite themselves",
      "invalid_invited_dealers") };
  const ph = invited.map(() => "?").join(",");
  const rows = (await db.prepare(
    "SELECT id, role, kyb_status FROM participants WHERE id IN (" +
    ph + ")").bind(...invited).all()).results;
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const id of invited) {
    const p = byId.get(id);
    if (!p || p.kyb_status !== "verified")
      return { error: fail(422,
        "invited participant is not verified: " + id,
        "invalid_invited_dealers") };
    if (side === "buy" && p.role !== "dealer")
      return { error: fail(422,
        "Buy requests can invite dealers only. Remove buyer invitees " +
        "or switch the side to Sell.",
        "invalid_invited_dealers") };
  }
  return { invited };
}

async function handleCreateRfq(db, auth, body, env, opts = {}) {
  if (!body || typeof body !== "object")
    return fail(400, "JSON body required", "invalid_body");
  const side = String(body.side || "buy").toLowerCase();
  if (!["buy", "sell"].includes(side))
    return fail(422, "side must be buy|sell", "invalid_side");
  // Buy RFQ: a buyer solicits dealer quotes. Sell RFQ: any verified
  // holder (buyer or dealer) offers a fleet; other participants bid.
  if (side === "buy" && auth.role !== "buyer")
    return fail(403, "only a buyer can create a buy RFQ", "forbidden");
  if (auth.role === "market")
    return fail(403, "market role cannot create RFQs", "forbidden");
  const replay = await idemLookup(db, auth.actor, opts.idemKey,
    "POST /api/rfqs", opts.bodyText);
  if (replay) return replay;
  if (opts.entityId) {
    const existing = await getRfq(db, opts.entityId);
    if (existing) return json({ rfq: rfqView(existing, auth) }, 201);
  }
  const halted = await haltFail(db);
  if (halted) return halted;
  // Catalog wiring: catalog_sku (src/catalog.json slug) pins the exact
  // asset; gpu alone stays backward compatible (asset_type defaults
  // node). A sku derives gpu + asset_type; contradictions are rejected,
  // never silently remapped — comparability is the product.
  if (body.catalog_sku !== undefined && body.catalog_sku !== null &&
      typeof body.catalog_sku !== "string")
    return fail(422, "catalog_sku must be a slug from the hardware catalog",
      "invalid_catalog_sku", { catalog_skus: Object.keys(CATALOG_SKUS) });
  const catalogSku = body.catalog_sku
    ? body.catalog_sku.trim().toLowerCase() : null;
  if (catalogSku && (catalogSku.length > 64 ||
      !catalogSkuEntry(catalogSku)))
    return fail(422, "catalog_sku must be a slug from the hardware catalog",
      "invalid_catalog_sku", { catalog_skus: Object.keys(CATALOG_SKUS) });
  let assetType = body.asset_type
    ? String(body.asset_type).toLowerCase() : null;
  if (assetType && !ASSET_TYPES.includes(assetType))
    return fail(422, "asset_type must be bare|node|rack",
      "invalid_asset_type");
  let gpu = String(body.gpu || "").toUpperCase();
  if (catalogSku) {
    const [skuAsset, skuGpu] = catalogSkuEntry(catalogSku);
    if (assetType && assetType !== skuAsset)
      return fail(422, "asset_type " + assetType + " contradicts catalog_sku " +
        catalogSku + " (" + skuAsset + ")", "asset_type_mismatch");
    if (gpu && gpu !== skuGpu)
      return fail(422, "gpu " + gpu + " contradicts catalog_sku " +
        catalogSku + " (" + skuGpu + ")", "gpu_mismatch");
    assetType = skuAsset; gpu = skuGpu;
  }
  assetType = assetType || "node";
  if (!GPU_CATALOG.includes(gpu) &&
      !Object.values(CATALOG_SKUS).some(([, g]) => g === gpu))
    return fail(422, "gpu must be one of " + GPU_CATALOG.join(", ") +
      " (or pass catalog_sku)", "invalid_gpu");
  // Config axes (pinned comparability): all optional, validated hard.
  const ramGbMin = body.ram_gb_min ?? null;
  if (ramGbMin !== null && (!isInt(ramGbMin) || ramGbMin < 0 ||
      ramGbMin > 8192))
    return fail(422, "ram_gb_min must be an integer 0-8192",
      "invalid_ram_gb_min");
  const nicGbps = body.nic_gbps ?? null;
  if (nicGbps !== null && !NIC_GBPS.includes(nicGbps))
    return fail(422, "nic_gbps must be one of " + NIC_GBPS.join(", "),
      "invalid_nic_gbps");
  const cooling = body.cooling ? String(body.cooling).toLowerCase() : null;
  if (cooling && !COOLING_TYPES.includes(cooling))
    return fail(422, "cooling must be " + COOLING_TYPES.join("|"),
      "invalid_cooling");
  // Firm-quote deadline: default created+48h (the headline promise);
  // creator may set a future deadline up to 30 days out.
  let quoteDeadlineAt = null;
  if (body.quote_deadline_at !== undefined &&
      body.quote_deadline_at !== null) {
    if (typeof body.quote_deadline_at !== "string" ||
        Number.isNaN(Date.parse(body.quote_deadline_at)))
      return fail(422, "quote_deadline_at must be an ISO timestamp",
        "invalid_quote_deadline_at");
    quoteDeadlineAt = new Date(body.quote_deadline_at).toISOString();
    if (quoteDeadlineAt <= nowIso() ||
        Date.parse(quoteDeadlineAt) > Date.now() + 30 * 86400e3)
      return fail(422, "quote_deadline_at must be in the future, " +
        "within 30 days", "invalid_quote_deadline_at");
  }
  if (!isInt(body.quantity) || body.quantity < 1 || body.quantity > 1000)
    return fail(422, "quantity must be an integer 1-1000", "invalid_quantity");
  const conditionMinimum = normalizeCondition(
    body.grade_minimum ?? body.condition_minimum);
  if (!conditionMinimum)
    return fail(422, "grade_minimum must be NEW, REFURBISHED, USED or " +
      "AS_IS (legacy A, B, C, D also accepted)", "invalid_grade");
  if (!isInt(body.warranty_min_months) || body.warranty_min_months < 0 ||
      body.warranty_min_months > MAX_WARRANTY_MONTHS)
    return fail(422, "warranty_min_months must be an integer 0-" +
      MAX_WARRANTY_MONTHS, "invalid_warranty_min_months");
  if (!isInt(body.max_lead_days) || body.max_lead_days < 0 ||
      body.max_lead_days > MAX_LEAD_DAYS)
    return fail(422, "max_lead_days must be an integer 0-" + MAX_LEAD_DAYS,
      "invalid_max_lead_days");
  // Delivery location: delivery_country ISO2 (default US) +
  // delivery_region free text. US requires a USPS delivery_state;
  // non-US requires region text and a foreign code is never read as a
  // US state (Frankfurt DE is Germany, not Delaware).
  let deliveryCountry = body.delivery_country
    ? String(body.delivery_country).trim().toUpperCase() : null;
  let deliveryRegion = body.delivery_region
    ? String(body.delivery_region).trim() : null;
  let deliveryState = body.delivery_state
    ? String(body.delivery_state).trim().toUpperCase() : null;
  if (deliveryCountry && !ISO_COUNTRIES.has(deliveryCountry))
    return fail(422, "delivery_country must be an ISO 3166-1 alpha-2 code",
      "invalid_delivery_country");
  if (!deliveryCountry && deliveryState &&
      !USPS_STATES.has(deliveryState) && ISO_COUNTRIES.has(deliveryState)) {
    // e.g. delivery_state "HK"/"SG": that is a country, not a state.
    deliveryCountry = deliveryState; deliveryState = null;
  }
  deliveryCountry = deliveryCountry || "US";
  if (deliveryCountry === "US") {
    if (!deliveryState || !USPS_STATES.has(deliveryState))
      return fail(422, "delivery_state must be a USPS state code " +
        "for US delivery", "invalid_delivery_state");
    deliveryRegion = deliveryRegion || deliveryState;
  } else {
    if (!deliveryRegion)
      return fail(422, "delivery_region is required for non-US delivery " +
        "(state/province/territory text)", "invalid_delivery_region");
    if (deliveryRegion.length > 100 ||
        /[\u0000-\u001f\u007f]/.test(deliveryRegion))
      return fail(422, "delivery_region must be <=100 chars, no control chars",
        "invalid_delivery_region");
    // Legacy NOT NULL column mirrors the country code; the API never
    // presents it as a state (see rfqView).
    deliveryState = deliveryCountry;
  }
  for (const field of ["delivery_city", "delivery_street"]) {
    if (!body[field] || typeof body[field] !== "string" || !body[field].trim())
      return fail(422, field + " is required", "invalid_" + field);
  }
  if (body.delivery_city.trim().length > 100 ||
      !/^[\p{L}\p{N} .'-]+$/u.test(body.delivery_city.trim()))
    return fail(422, "delivery_city must be <=100 chars, letters/digits/space/.'-",
      "invalid_delivery_city");
  if (body.delivery_street.trim().length > 200 ||
      /[\u0000-\u001f\u007f]/.test(body.delivery_street))
    return fail(422, "delivery_street must be <=200 chars, no control chars",
      "invalid_delivery_street");
  const inviteRes = await resolveInvited(db, auth, side, body);
  if (inviteRes.error) return inviteRes.error;
  const rfq = {
    id: opts.entityId || uid("rfq"), buyer_id: auth.actor, side, gpu,
    invited_dealers: inviteRes.invited,
    quantity: body.quantity,
    grade_minimum: CONDITION_TO_LEGACY_GRADE[conditionMinimum],
    condition_minimum: conditionMinimum,
    warranty_min_months: body.warranty_min_months,
    max_lead_days: body.max_lead_days,
    delivery_city: body.delivery_city.trim(),
    delivery_state: deliveryState,
    delivery_country: deliveryCountry,
    delivery_region: deliveryRegion,
    delivery_street: body.delivery_street.trim(),
    status: "open", is_sample: 0, created_at: nowIso(),
    asset_type: assetType, catalog_sku: catalogSku,
    ram_gb_min: ramGbMin, nic_gbps: nicGbps, cooling,
  };
  rfq.quote_deadline_at = quoteDeadlineAt || new Date(
    Date.parse(rfq.created_at) + QUOTE_DEADLINE_HOURS * 3600e3).toISOString();
  const creator = await db.prepare(
    "SELECT name FROM participants WHERE id = ?")
    .bind(auth.actor).first();
  rfq.buyer_name = creator ? creator.name : null;
  const payload = { rfq: rfqView(rfq, auth) };
  // RFQ + audit + invite notifications + idempotent replay in ONE
  // batch: a commit-then-500 retry replays instead of duplicating
  // the RFQ or its notifications.
  const createStmts = [
    db.prepare(
      "INSERT INTO rfqs (id, buyer_id, side, invited_dealers, gpu, " +
      "quantity, grade_minimum, condition_minimum, " +
      "warranty_min_months, max_lead_days, delivery_city, delivery_state, " +
      "delivery_country, delivery_region, " +
      "delivery_street, status, is_sample, created_at, quote_deadline_at, " +
      "asset_type, catalog_sku, ram_gb_min, nic_gbps, cooling) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .bind(rfq.id, rfq.buyer_id, rfq.side,
        JSON.stringify(rfq.invited_dealers), rfq.gpu, rfq.quantity,
        rfq.grade_minimum, rfq.condition_minimum,
        rfq.warranty_min_months, rfq.max_lead_days, rfq.delivery_city,
        rfq.delivery_state, rfq.delivery_country, rfq.delivery_region,
        rfq.delivery_street, rfq.status, 0,
        rfq.created_at, rfq.quote_deadline_at, rfq.asset_type,
        rfq.catalog_sku, rfq.ram_gb_min, rfq.nic_gbps, rfq.cooling),
    auditStmt(db, rfq.id, "rfq", rfq.id, auth.actor, "rfq_created",
      { gpu, quantity: rfq.quantity, side, asset_type: assetType,
        catalog_sku: catalogSku, delivery_country: rfq.delivery_country,
        quote_deadline_at: rfq.quote_deadline_at },
      rfq.created_at),
  ];
  // Only invited bidders are notified — uninvited dealers learn
  // nothing about the request, not even that it exists.
  const recipients = rfq.invited_dealers.map((id) => ({ id }));
  for (const p of recipients) createStmts.push(
    notifyStmt(db, p.id, "rfq_published", rfq.id,
      { side, gpu, quantity: rfq.quantity,
        quote_deadline_at: rfq.quote_deadline_at }, rfq.created_at),
    notifyStmt(db, p.id, "quote_deadline", rfq.id,
      { side, gpu, due_at: rfq.quote_deadline_at }, rfq.created_at));
  const idem = await idemStoreStmtGated(db, auth.actor, opts.idemKey,
    "POST /api/rfqs", opts.bodyText, 201, payload,
    "EXISTS (SELECT 1 FROM rfqs WHERE id = ?)", [rfq.id]);
  if (idem) createStmts.push(idem);
  try {
    await db.batch(createStmts);
  } catch (err) {
    if (opts.entityId &&
        String(err && err.message).includes("UNIQUE")) {
      const existing = await getRfq(db, opts.entityId);
      if (existing) return json({ rfq: rfqView(existing, auth) }, 201);
    }
    throw err;
  }
  for (const p of recipients)
    await enqueueWebhooks(db, p.id, "rfq_published", rfq.id,
      { side, gpu, quantity: rfq.quantity,
        quote_deadline_at: rfq.quote_deadline_at }, rfq.created_at);
  await generateRfqWatchlistAlerts(db, rfq);
  await logAgentAction(db, auth, { action: "rfq:create",
    entity_type: "rfq", entity_id: rfq.id,
    payload: { side: rfq.side, gpu: rfq.gpu,
      quantity: rfq.quantity },
    confidence: 1, threshold_decision: "auto", outcome: "created" });
  return json(payload, 201);
}

async function handleGetRfq(db, auth, rfqId) {
  if (auth.role === "market")
    return fail(403, "market role cannot view RFQs", "forbidden");
  await expirePastDeadlineRfqs(db);
  const rfq = await getRfq(db, rfqId);
  // Uninvited = indistinguishable from nonexistent (404, no oracle).
  if (!rfq || !(await canSeeRfq(db, rfq, auth)))
    return fail(404, "RFQ not found", "not_found");
  return json(await rfqDetail(db, rfq, auth));
}

// GET /api/rfqs/:id/my-result — the caller's own post-award feedback:
// won/lost plus rank among firm compliant bids (cover = second), or
// unranked with reasons when indicative/withdrawn/non-compliant.
// Rank only: no rival price, identity or winner. Pre-award no rank.
async function handleMyResult(db, auth, rfqId) {
  if (auth.role === "market")
    return fail(403, "market role cannot view RFQs", "forbidden");
  const rfq = await getRfq(db, rfqId);
  if (!rfq || !(await canSeeRfq(db, rfq, auth)))
    return fail(404, "RFQ not found", "not_found");
  if (auth.actor === rfq.buyer_id)
    return fail(403,
      "the RFQ creator sees the full quote ladder, not a bidder rank",
      "not_a_bidder");
  const [quoteRes, tradeRow] = await Promise.all([
    db.prepare(QUOTE_SELECT + " WHERE q.rfq_id = ? ORDER BY q.rowid")
      .bind(rfqId).all(),
    getTradeForRfq(db, rfqId),
  ]);
  if (!quoteRes.results.some((q) => q.dealer_id === auth.actor))
    return fail(404, "you did not quote on this RFQ", "no_quote");
  const result = computeMyResult(rfq, quoteRes.results, auth.actor, tradeRow);
  if (!result)
    return fail(409, "this RFQ has not been awarded yet; ranks are " +
      "only revealed after award", "not_awarded", { my_result: null });
  return json({ my_result: result });
}

async function handleSubmitQuote(db, auth, rfqId, body, idemKey, bodyText, env, opts = {}) {
  if (auth.role === "market")
    return fail(403, "market role cannot submit quotes", "forbidden");
  const endpoint = "POST /api/rfqs/" + rfqId + "/quotes";
  const replay = await idemLookup(db, auth.actor, idemKey, endpoint, bodyText);
  if (replay) return replay;
  const rfq = await getRfq(db, rfqId);
  if (!rfq || !(await canSeeRfq(db, rfq, auth)))
    return fail(404, "RFQ not found", "not_found");
  const halted = await haltFail(db);
  if (halted) return halted;
  if (rfq.status !== "open")
    return fail(409, "RFQ is " + rfq.status + "; quotes are closed", "rfq_closed");
  if (rfq.quote_deadline_at && rfq.quote_deadline_at <= nowIso())
    return fail(409, "quote deadline " + rfq.quote_deadline_at +
      " has passed; quoting is closed", "quote_deadline_passed",
      { quote_deadline_at: rfq.quote_deadline_at });
  if ((rfq.side || "buy") === "buy" && auth.role !== "dealer")
    return fail(403, "only a dealer can quote on a buy RFQ", "forbidden");
  if (rfq.buyer_id === auth.actor)
    return fail(403, "the RFQ creator cannot bid on their own RFQ",
      "forbidden");
  if (!body || typeof body !== "object")
    return fail(400, "JSON body required", "invalid_body");
  if (!isInt(body.unit_cents) || body.unit_cents <= 0 ||
      body.unit_cents > MAX_CENTS)
    return fail(422, "unit_cents must be an integer 1-" + MAX_CENTS,
      "invalid_unit_cents");
  const shipping = body.shipping_cents === undefined ? 0 : body.shipping_cents;
  if (!isInt(shipping) || shipping < 0 || shipping > MAX_CENTS)
    return fail(422, "shipping_cents must be an integer 0-" + MAX_CENTS,
      "invalid_shipping_cents");
  if (!Number.isSafeInteger(body.unit_cents * rfq.quantity + shipping))
    return fail(422, "landed total exceeds safe integer range",
      "invalid_unit_cents");
  const condition = normalizeCondition(body.grade ?? body.condition);
  if (!condition)
    return fail(422, "grade must be NEW, REFURBISHED, USED or AS_IS " +
      "(legacy A, B, C, D also accepted)", "invalid_grade");
  if (!isInt(body.lead_days) || body.lead_days < 0 ||
      body.lead_days > MAX_LEAD_DAYS)
    return fail(422, "lead_days must be an integer 0-" + MAX_LEAD_DAYS,
      "invalid_lead_days");
  if (!isInt(body.warranty_months) || body.warranty_months < 0 ||
      body.warranty_months > MAX_WARRANTY_MONTHS)
    return fail(422, "warranty_months must be an integer 0-" +
      MAX_WARRANTY_MONTHS, "invalid_warranty_months");
  const quoteType = body.quote_type === undefined ? "firm"
    : String(body.quote_type).toLowerCase();
  if (!["firm", "indicative"].includes(quoteType))
    return fail(422, "quote_type must be firm or indicative",
      "invalid_quote_type");
  let expiresAt = null;
  if (body.expires_at !== undefined && body.expires_at !== null) {
    if (typeof body.expires_at !== "string" ||
        Number.isNaN(Date.parse(body.expires_at)))
      return fail(422, "expires_at must be an ISO timestamp",
        "invalid_expires_at");
    expiresAt = new Date(body.expires_at).toISOString();
    if (expiresAt <= nowIso())
      return fail(422, "expires_at must be in the future",
        "invalid_expires_at");
  }
  if (opts.entityId) {
    const prior = await db.prepare(
      "SELECT * FROM quotes WHERE id = ?").bind(opts.entityId).first();
    if (prior && prior.rfq_id === rfqId &&
        prior.dealer_id === auth.actor && prior.status === "submitted")
      return json({ quote: quoteView(rfq,
        { ...prior, dealer_name: auth.participant.name },
        { label: "Your quote", isOwn: true, revealIdentity: true }),
        price_collar: { status: prior.collar_status || "no_reference",
          flagged: false } }, 201);
  }
  // One row per bidder per RFQ. A withdrawn quote may be resubmitted:
  // same row reactivates with version+1 (terms/type may change). A live
  // quote cannot be amended in place — withdraw first, or convert an
  // indicative quote to firm via its convert endpoint.
  const existing = await db.prepare(
    "SELECT * FROM quotes WHERE rfq_id = ? AND dealer_id = ?")
    .bind(rfqId, auth.actor).first();
  if (existing && existing.status !== "withdrawn")
    return fail(409, "one live quote per bidder per RFQ; withdraw " +
      "your current quote before resubmitting", "duplicate_quote");
  // Price collar: a landed unit far from the cited median is almost
  // always a fat finger (extra/missing zero). Flag it and require an
  // explicit acknowledgement; the flag is stored on the quote so the
  // creator sees it in the ladder. No cited reference -> no block.
  const landedUnit = Math.round(
    (body.unit_cents * rfq.quantity + shipping) / rfq.quantity);
  const collar = await priceCollar(db, env, rfq, landedUnit);
  if (collar.flagged && body.price_collar_ack !== true)
    return collarFail(collar, "quote price");
  const quote = {
    id: existing ? existing.id : (opts.entityId || uid("quote")), rfq_id: rfqId,
    dealer_id: auth.actor,
    dealer_name: auth.participant.name, unit_cents: body.unit_cents,
    shipping_cents: shipping,
    grade: CONDITION_TO_LEGACY_GRADE[condition], condition,
    lead_days: body.lead_days,
    warranty_months: body.warranty_months, status: "submitted",
    quote_type: quoteType,
    version: existing ? (existing.version || 1) + 1 : 1,
    withdrawn_at: null,
    is_sample: 0, created_at: nowIso(), expires_at: expiresAt,
    collar_status: collar.status,
    collar_reference_cents: collar.reference_cents,
    collar_ratio: collar.ratio,
    collar_confirmed: collar.flagged ? 1 : 0,
  };
  const payload = { quote: quoteView(rfq, quote,
    { label: "Your quote", isOwn: true, revealIdentity: true }),
    price_collar: collar };
  const stmts = [
    existing
      ? db.prepare(
          "UPDATE quotes SET unit_cents = ?, shipping_cents = ?, " +
          "grade = ?, condition = ?, lead_days = ?, " +
          "warranty_months = ?, status = 'submitted', " +
          "quote_type = ?, version = ?, withdrawn_at = NULL, " +
          "collar_status = ?, collar_reference_cents = ?, " +
          "collar_ratio = ?, collar_confirmed = ?, " +
          "created_at = ?, expires_at = ? " +
          "WHERE id = ? AND status = 'withdrawn' " +
          "AND EXISTS (SELECT 1 FROM rfqs WHERE id = ? " +
          "AND status = 'open' AND (quote_deadline_at IS NULL " +
          "OR quote_deadline_at > ?)) " +
          "AND NOT EXISTS (SELECT 1 FROM risk_controls " +
          "WHERE id = 'global' AND trading_halted = 1)")
          .bind(quote.unit_cents, quote.shipping_cents, quote.grade,
            quote.condition, quote.lead_days, quote.warranty_months,
            quote.quote_type, quote.version, quote.collar_status,
            quote.collar_reference_cents, quote.collar_ratio,
            quote.collar_confirmed, quote.created_at,
            quote.expires_at, quote.id, rfqId, quote.created_at)
      : db.prepare(
          "INSERT INTO quotes (id, rfq_id, dealer_id, unit_cents, " +
          "shipping_cents, grade, condition, lead_days, " +
          "warranty_months, status, is_sample, created_at, " +
          "expires_at, quote_type, version, collar_status, " +
          "collar_reference_cents, collar_ratio, collar_confirmed) " +
          "SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS " +
          "(SELECT 1 FROM rfqs WHERE id = ? AND status = 'open' " +
          "AND (quote_deadline_at IS NULL OR quote_deadline_at > ?)) " +
          "AND NOT EXISTS (SELECT 1 FROM risk_controls " +
          "WHERE id = 'global' AND trading_halted = 1)")
          .bind(quote.id, quote.rfq_id, quote.dealer_id, quote.unit_cents,
            quote.shipping_cents, quote.grade, quote.condition,
            quote.lead_days, quote.warranty_months, quote.status, 0,
            quote.created_at, quote.expires_at, quote.quote_type,
            quote.version, quote.collar_status,
            quote.collar_reference_cents, quote.collar_ratio,
            quote.collar_confirmed, rfqId, quote.created_at),
    // Audit detail carries no price: rivals must never learn it.
    // Gated on our row landing at this version/timestamp with no
    // prior audit for that version, so a resubmit-race loser writes
    // no duplicate audit row.
    auditStmtGated(db, rfqId, "quote", quote.id, auth.actor,
      existing ? "quote_resubmitted" : "quote_submitted",
      { quote_type: quote.quote_type, version: quote.version,
        ...(collar.flagged ? { collar_status: collar.status,
          collar_confirmed: true } : {}) },
      quote.created_at,
      "EXISTS (SELECT 1 FROM quotes WHERE id = ? AND version = ? " +
      "AND created_at = ? AND status = 'submitted') AND NOT EXISTS " +
      "(SELECT 1 FROM audit_events WHERE entity_type = 'quote' " +
      "AND entity_id = ? AND event IN " +
      "('quote_submitted','quote_resubmitted') " +
      "AND json_extract(detail_json, '$.version') = ?)",
      [quote.id, quote.version, quote.created_at, quote.id,
        quote.version]),
  ];
  const idem = await idemStoreStmtGated(db, auth.actor, idemKey, endpoint,
    bodyText, 201, payload,
    "EXISTS (SELECT 1 FROM quotes WHERE id = ? AND version = ? " +
    "AND created_at = ? AND status = 'submitted')",
    [quote.id, quote.version, quote.created_at]);
  if (idem) stmts.push(idem);
  let batchOut;
  try {
    batchOut = await db.batch(stmts);
  } catch (err) {
    if (String(err && err.message).includes("UNIQUE"))
      return fail(409, "one live quote per bidder per RFQ; withdraw " +
        "your current quote before resubmitting", "duplicate_quote");
    throw err;
  }
  if (!batchOut[0].meta || batchOut[0].meta.changes !== 1) {
    // Conditional write matched nothing: RFQ closed/awarded, deadline
    // passed, trading halted, or a concurrent resubmit won. Never a
    // false 201 carrying this request's price.
    const fresh = await getRfq(db, rfqId);
    if (fresh && fresh.status !== "open")
      return fail(409, "RFQ is " + fresh.status +
        "; quotes are closed", "rfq_closed");
    const haltedNow = await haltFail(db);
    if (haltedNow) return haltedNow;
    if (fresh && fresh.quote_deadline_at &&
        fresh.quote_deadline_at <= nowIso())
      return fail(409, "quote deadline " + fresh.quote_deadline_at +
        " has passed; quoting is closed", "quote_deadline_passed",
        { quote_deadline_at: fresh.quote_deadline_at });
    return fail(409, "quote state changed concurrently; reload and " +
      "retry", "state_conflict");
  }
  await generateQuotePriceAlerts(db, rfq, quote);
  await logAgentAction(db, auth, { action: "quote:create",
    entity_type: "quote", entity_id: quote.id,
    payload: { rfq_id: rfqId }, confidence: 1,
    threshold_decision: "auto", outcome: "created" });
  return json(payload, 201);
}

// Shared gate for withdraw / convert-to-firm: own quote only (a rival's
// or the creator's view of someone else's quote is a plain 404), RFQ
// still open (pre-award), quote still live. Returns {rfq, quote} or a
// fail Response.
async function ownLiveQuote(db, auth, rfqId, quoteId) {
  if (auth.role === "market")
    return fail(403, "market role cannot change quotes", "forbidden");
  const rfq = await getRfq(db, rfqId);
  if (!rfq || !(await canSeeRfq(db, rfq, auth)))
    return fail(404, "RFQ not found", "not_found");
  const quote = await db.prepare(
    QUOTE_SELECT + " WHERE q.id = ? AND q.rfq_id = ? AND q.dealer_id = ?")
    .bind(quoteId, rfqId, auth.actor).first();
  if (!quote) return fail(404, "quote not found", "not_found");
  if (rfq.status !== "open")
    return fail(409, "RFQ is " + rfq.status +
      "; quotes can no longer change", "rfq_closed");
  if (quote.status !== "submitted")
    return fail(409, "quote is " + quote.status, "quote_not_live");
  return { rfq, quote };
}

async function handleWithdrawQuote(db, auth, rfqId, quoteId, idemKey,
    bodyText) {
  const endpoint = "POST /api/rfqs/" + rfqId + "/quotes/" + quoteId +
    "/withdraw";
  const replay = await idemLookup(db, auth.actor, idemKey, endpoint,
    bodyText);
  if (replay) return replay;
  const found = await ownLiveQuote(db, auth, rfqId, quoteId);
  if (found instanceof Response) return found;
  const { rfq, quote } = found;
  const when = nowIso();
  // Conditional update: only a still-live quote on a still-open RFQ can
  // be withdrawn, so a concurrent award/withdraw wins exactly once.
  let updated;
  try {
    updated = await db.prepare(
      "UPDATE quotes SET status = 'withdrawn', withdrawn_at = ? " +
      "WHERE id = ? AND dealer_id = ? AND status = 'submitted' " +
      "AND EXISTS (SELECT 1 FROM rfqs WHERE id = ? AND status = 'open')")
      .bind(when, quoteId, auth.actor, rfqId).run();
  } catch (err) {
    if (String(err && err.message).includes("CHECK"))
      return fail(503, "database migration for withdrawn quotes has " +
        "not completed yet; retry shortly", "migration_pending");
    throw err;
  }
  if (!updated.meta || updated.meta.changes !== 1)
    return fail(409, "quote state changed concurrently; reload and " +
      "retry", "state_conflict");
  await db.prepare(
    "UPDATE award_approvals SET status = 'expired' WHERE quote_id = ? " +
    "AND status IN ('pending','approved')").bind(quoteId).run();
  await auditStmt(db, rfqId, "quote", quoteId, auth.actor,
    "quote_withdrawn",
    { quote_type: quote.quote_type || "firm",
      version: quote.version || 1 }, when).run();
  await logAgentAction(db, auth, { action: "quote:withdraw",
    entity_type: "quote", entity_id: quoteId,
    payload: { rfq_id: rfqId }, confidence: 1,
    threshold_decision: "auto", outcome: "withdrawn" });
  const payload = { quote: quoteView(rfq,
    { ...quote, status: "withdrawn", withdrawn_at: when },
    { label: "Your quote", isOwn: true, revealIdentity: true }) };
  const idem = await idemStoreStmt(db, auth.actor, idemKey, endpoint, bodyText,
    200, payload);
  if (idem) await idem.run();
  return json(payload, 200);
}

async function handleConvertQuote(db, auth, rfqId, quoteId, idemKey,
    bodyText) {
  const endpoint = "POST /api/rfqs/" + rfqId + "/quotes/" + quoteId +
    "/convert-to-firm";
  const replay = await idemLookup(db, auth.actor, idemKey, endpoint,
    bodyText);
  if (replay) return replay;
  const found = await ownLiveQuote(db, auth, rfqId, quoteId);
  if (found instanceof Response) return found;
  const { rfq, quote } = found;
  if (quote.quote_type !== "indicative")
    return fail(409, "quote is already firm", "already_firm");
  if (quote.expires_at && quote.expires_at <= nowIso())
    return fail(409, "quote has expired and cannot convert to firm",
      "quote_expired");
  // Converting creates a firm quote, so the firm-quote deadline applies.
  if (rfq.quote_deadline_at && rfq.quote_deadline_at <= nowIso())
    return fail(409, "quote deadline " + rfq.quote_deadline_at +
      " has passed; quoting is closed", "quote_deadline_passed",
      { quote_deadline_at: rfq.quote_deadline_at });
  const landedUnit = Math.round((quote.unit_cents * rfq.quantity +
    quote.shipping_cents) / rfq.quantity);
  const collar = await priceCollar(db, {}, rfq, landedUnit,
    conditionOf(quote, "condition", "grade"));
  let ack = false; try { ack = JSON.parse(bodyText || "{}").price_collar_ack === true; } catch {}
  if (collar.flagged && !ack) return collarFail(collar, "converted firm quote");
  const when = nowIso();
  const version = (quote.version || 1) + 1;
  const updated = await db.prepare(
    "UPDATE quotes SET quote_type = 'firm', version = ?, " +
    "collar_status = ?, collar_reference_cents = ?, collar_ratio = ?, " +
    "collar_confirmed = ? " +
    "WHERE id = ? AND dealer_id = ? AND status = 'submitted' " +
    "AND quote_type = 'indicative' " +
    "AND (expires_at IS NULL OR expires_at > ?) " +
    "AND EXISTS (SELECT 1 FROM rfqs WHERE id = ? AND status = 'open' " +
    "AND (quote_deadline_at IS NULL OR quote_deadline_at > ?))")
    .bind(version, collar.status, collar.reference_cents, collar.ratio, ack ? 1 : 0, quoteId, auth.actor, when, rfqId, when).run();
  if (!updated.meta || updated.meta.changes !== 1)
    return fail(409, "quote state changed concurrently; reload and " +
      "retry", "state_conflict");
  await auditStmt(db, rfqId, "quote", quoteId, auth.actor,
    "quote_converted_to_firm", { version }, when).run();
  await logAgentAction(db, auth, { action: "quote:convert_to_firm",
    entity_type: "quote", entity_id: quoteId,
    payload: { rfq_id: rfqId }, confidence: 1,
    threshold_decision: "auto", outcome: "converted" });
  const payload = { quote: quoteView(rfq,
    { ...quote, quote_type: "firm", version },
    { label: "Your quote", isOwn: true, revealIdentity: true }) };
  const idem = await idemStoreStmt(db, auth.actor, idemKey, endpoint, bodyText,
    200, payload);
  if (idem) await idem.run();
  return json(payload, 200);
}

async function handleAward(db, env, auth, rfqId, body, idemKey, bodyText) {
  if (auth.role === "market")
    return fail(403, "market role cannot award", "forbidden");
  const endpoint = "POST /api/rfqs/" + rfqId + "/award";
  const replay = await idemLookup(db, auth.actor, idemKey, endpoint, bodyText);
  if (replay) return replay;
  if (!body || body.binding_ack !== true)
    return fail(400,
      "binding_ack:true is required: acceptance creates a binding trade",
      "binding_ack_required");
  const rfq = await getRfq(db, rfqId);
  if (!rfq || !(await canSeeRfq(db, rfq, auth)))
    return fail(404, "RFQ not found", "not_found");
  if (rfq.buyer_id !== auth.actor)
    return fail(403, "only the RFQ creator can award", "forbidden");
  if (rfq.status !== "open")
    return fail(409,
      "RFQ is already " + rfq.status +
      ". Exactly one award is possible — a second award is blocked.",
      "already_awarded");
  if (rfq.quote_deadline_at && rfq.quote_deadline_at <= nowIso())
    return fail(409, "quote deadline " + rfq.quote_deadline_at +
      " has passed; this request can no longer be awarded. " +
      "Extend the deadline or cancel the request.",
      "quote_deadline_passed",
      { quote_deadline_at: rfq.quote_deadline_at });
  const halted = await haltFail(db);
  if (halted) return halted;
  // Creator awards by the opaque alias from the anonymised view
  // (real id still accepted for own/winner/back-compat).
  const quote = await resolveQuoteForAward(db, rfqId, body.quote_id);
  if (!quote) return fail(404, "quote not found on this RFQ", "not_found");
  if (quote.status !== "submitted")
    return fail(409, "quote is " + quote.status +
      " and cannot be awarded", "quote_not_live");
  if (quote.quote_type === "indicative")
    return fail(422, "indicative quotes are price indications only " +
      "and cannot be awarded; the bidder must convert it to a firm " +
      "quote first", "indicative_not_awardable");
  const view = quoteView(rfq, quote);
  if (!view.compliant)
    return fail(422, "quote is non-compliant and cannot win",
      "non_compliant_quote", { reasons: view.reasons });
  // Collar re-checked at award against today's cited median, even for
  // quotes seeded/submitted before the collar existed. The awarder's
  // acknowledgement is separate from the quoter's.
  const collar = await priceCollar(db, env, rfq, view.landed_unit_cents);
  if (collar.flagged && body.price_collar_ack !== true)
    return collarFail(collar, "award price");
  const sellSide = (rfq.side || "buy") === "sell";
  const payer = sellSide ? quote.dealer_id : rfq.buyer_id;
  const payee = sellSide ? rfq.buyer_id : quote.dealer_id;
  // Credit/exposure: neither party may exceed their open
  // awarded-unsettled limit with this award.
  const exposureChecks = [];
  for (const pid of [payer, payee]) {
    const check = await exposureCheck(db, env, pid,
      view.landed_total_cents);
    exposureChecks.push(check);
    if (check.exceeded)
      return fail(409, pid === auth.actor
        ? "exposure limit exceeded for " + pid +
          ": open awarded-unsettled " + check.exposure_cents +
          " + this award " + check.award_total_cents +
          " exceeds limit " + check.limit_cents +
          " (all cents). Settle or cancel an open trade first."
        : "exposure limit exceeded for the counterparty to this " +
          "award (identity and figures hidden pre-award). Settle " +
          "or cancel an open trade first, or award another quote.",
        "exposure_limit_exceeded",
        { exposure: exposureView(check, auth.actor) });
  }
  // Four-eyes: large awards need a second approver (designated
  // participant or owner) before they can bind. First attempt creates
  // the pending approval and returns it; nothing binds yet.
  const cfg = riskConfig(env);
  let approval = null;
  if (view.landed_total_cents > cfg.four_eyes_threshold_cents) {
    const gate = await fourEyesGate(db, env, auth, rfq, quote,
      view.landed_total_cents, body.approver_id);
    if (gate.error) return gate.error;
    approval = gate.approval;
  }

  // Atomic single-winner award. The trade INSERT only fires while the RFQ
  // is still 'open'; UNIQUE(trades.rfq_id) is the second line of defence.
  // Everything else in the batch is gated on our trade row existing, so a
  // losing concurrent request changes nothing and gets a 409 below.
  const when = nowIso();
  const tradeId = uid("trade");
  const total = view.landed_total_cents;
  const payerId = payer;
  const payeeId = payee;
  const gate = "EXISTS (SELECT 1 FROM trades WHERE id = ?)";
  // Platform fee on executed trades: bps of landed total, server-derived,
  // charged to the payer, journalled fee-receivable -> fee-revenue.
  // Parties see it on the confirmation; losing dealers never do.
  const feeBps = platformFeeBps(env);
  const feeCents = Math.round(total * feeBps / 10000);
  const stmts = [
    db.prepare(
      "INSERT INTO trades (id, rfq_id, quote_id, buyer_id, dealer_id, " +
      "unit_cents, quantity, total_cents, status, created_at, " +
      "platform_fee_bps, platform_fee_cents) " +
      "SELECT ?,?,?,?,?,?,?,?,'confirmed',?,?,? WHERE EXISTS " +
      "(SELECT 1 FROM rfqs WHERE id = ? AND status = 'open' " +
      "AND (quote_deadline_at IS NULL OR quote_deadline_at > ?)) " +
      // Re-checked inside the atomic insert: a quote withdrawn (or
      // never converted from indicative) after the read above cannot
      // slip into a binding trade; kill switch, exposure and
      // four-eyes likewise, so a concurrent halt/award/approval-
      // consumption cannot slip past the pre-checks above.
      "AND EXISTS (SELECT 1 FROM quotes WHERE id = ? " +
      "AND status = 'submitted' AND quote_type = 'firm' " +
      "AND version = ? " +
      "AND (expires_at IS NULL OR expires_at > ?)) " +
      "AND NOT EXISTS (SELECT 1 FROM risk_controls " +
      " WHERE id = 'global' AND trading_halted = 1) " +
      "AND (SELECT COALESCE(SUM(total_cents),0) FROM trades " +
      " WHERE (buyer_id = ? OR dealer_id = ?) " +
      " AND status NOT IN ('settled','cancelled')) + ? <= ? " +
      "AND (SELECT COALESCE(SUM(total_cents),0) FROM trades " +
      " WHERE (buyer_id = ? OR dealer_id = ?) " +
      " AND status NOT IN ('settled','cancelled')) + ? <= ? " +
      (approval
        ? "AND EXISTS (SELECT 1 FROM award_approvals WHERE id = ? " +
          " AND status = 'approved' AND expires_at > ?) "
        : ""))
      .bind(tradeId, rfqId, quote.id, payerId, payeeId,
        view.landed_unit_cents, rfq.quantity, total, when, feeBps,
        feeCents, rfqId, when, quote.id, quote.version || 1, when,
        payerId, payerId, total, exposureChecks[0].limit_cents,
        payeeId, payeeId, total, exposureChecks[1].limit_cents,
        ...(approval ? [approval.id, when] : [])),
    db.prepare(
      "UPDATE quotes SET status = 'accepted' WHERE id = ? " +
      "AND status = 'submitted' AND quote_type = 'firm' AND " + gate)
      .bind(quote.id, tradeId),
    // Only live firm losers are rejected; indicative and withdrawn
    // quotes keep their status (they were never awardable).
    db.prepare(
      "UPDATE quotes SET status = 'rejected' WHERE rfq_id = ? " +
      "AND id != ? AND status = 'submitted' AND quote_type = 'firm' " +
      "AND " + gate)
      .bind(rfqId, quote.id, tradeId),
    db.prepare(
      "UPDATE rfqs SET status = 'awarded' WHERE id = ? AND status = 'open' " +
      "AND " + gate).bind(rfqId, tradeId),
  ];
  // Award journal: buyer owes the desk, desk owes the dealer. Rows are
  // gated on our trade existing so a concurrency loser writes none.
  const journalId = uid("jrnl");
  const awardLines = [
    ["buyer_receivable:" + payerId, total, 0],
    ["dealer_payable:" + payeeId, 0, total],
  ];
  if (feeCents > 0) awardLines.push(
    ["platform_fee_receivable:" + payerId, feeCents, 0],
    ["platform_fee_revenue", 0, feeCents]);
  for (const [account, debit, credit] of awardLines) {
    stmts.push(db.prepare(
      "INSERT INTO ledger_entries (journal_id, trade_id, account, " +
      "debit_cents, credit_cents, memo, created_at) " +
      "SELECT ?,?,?,?,?,?,? WHERE " + gate)
      .bind(journalId, tradeId, account, debit, credit, "award", when,
        tradeId));
  }
  stmts.push(db.prepare(
    "INSERT INTO audit_events (rfq_id, entity_type, entity_id, actor_id, " +
    "event, detail_json, created_at) SELECT ?,?,?,?,?,?,? WHERE " + gate)
    .bind(rfqId, "trade", tradeId, auth.actor, "quote_accepted",
      JSON.stringify({ quote_id: quote.id, dealer_id: quote.dealer_id,
        side: rfq.side || "buy", total_cents: total,
        collar_status: collar.status,
        platform_fee_bps: feeBps, platform_fee_cents: feeCents }),
      when, tradeId));
  stmts.push(db.prepare(
    "INSERT INTO audit_events (rfq_id, entity_type, entity_id, actor_id, " +
    "event, detail_json, created_at) SELECT ?,?,?,?,?,?,? WHERE " + gate)
    .bind(rfqId, "rfq", rfqId, "system", "rfq_awarded",
      JSON.stringify({ trade_id: tradeId }), when, tradeId));
  if (approval) {
    stmts.push(db.prepare(
      "UPDATE award_approvals SET status = 'consumed', trade_id = ? " +
      "WHERE id = ? AND status = 'approved' AND " + gate)
      .bind(tradeId, approval.id, tradeId));
    stmts.push(db.prepare(
      "INSERT INTO audit_events (rfq_id, entity_type, entity_id, " +
      "actor_id, event, detail_json, created_at) " +
      "SELECT ?,?,?,?,?,?,? WHERE " + gate)
      .bind(rfqId, "award_approval", approval.id, auth.actor,
        "award_approval_consumed",
        JSON.stringify({ approval_id: approval.id,
          decided_by: approval.decided_by, trade_id: tradeId }),
        when, tradeId));
  }

  await db.batch(stmts);
  const trade = await db.prepare(
    TRADE_SELECT + " WHERE t.id = ?").bind(tradeId).first();
  if (!trade) {
    const nowQuote = await db.prepare(
      "SELECT status, quote_type, expires_at FROM quotes WHERE id = ?")
      .bind(quote.id).first();
    if (nowQuote && nowQuote.status !== "submitted")
      return fail(409, "quote is " + nowQuote.status +
        " and cannot be awarded", "quote_not_live");
    if (nowQuote && nowQuote.quote_type === "indicative")
      return fail(422, "indicative quotes cannot be awarded",
        "indicative_not_awardable");
    if (nowQuote && nowQuote.expires_at &&
        nowQuote.expires_at <= nowIso())
      return fail(409, "quote has expired and cannot be awarded",
        "quote_expired");
    const nowHalted = await haltFail(db);
    if (nowHalted) return nowHalted;
    const fresh = await getRfq(db, rfqId);
    if (fresh && fresh.status === "open") {
      for (const pid of [payerId, payeeId]) {
        const check = await exposureCheck(db, env, pid, total);
        if (check.exceeded)
          return fail(409, "exposure limit exceeded" +
            (pid === auth.actor ? " for " + pid : " for the counterparty") +
            " (concurrent award).", "exposure_limit_exceeded",
            { exposure: exposureView(check, auth.actor) });
      }
      if (approval)
        return fail(409, "four-eyes approval is no longer valid " +
          "(expired or already used); request a new approval.",
          "four_eyes_approval_required",
          { approval: approvalView(approval, auth.actor) });
    }
    return fail(409,
      "RFQ was awarded concurrently. Exactly one award is possible.",
      "already_awarded");
  }
  const allQuotes = (await db.prepare(
    QUOTE_SELECT + " WHERE q.rfq_id = ? ORDER BY q.rowid")
    .bind(rfqId).all()).results;
  const rankFields = (actor) => {
    const r = computeMyResult(rfq, allQuotes, actor, trade);
    return r ? { rank: r.rank, label: r.label, tied: r.tied,
      compliant: r.compliant, reasons: r.reasons,
      quote_type: r.quote_type, ranked: r.ranked,
      exclusion: r.exclusion,
      } : {};
  };
  // Rejected firm losers plus still-live indicative bidders get the
  // award notice with their own rank/unranked feedback. Withdrawn
  // bidders opted out and get none (feedback still via my-result).
  const losers = allQuotes.filter((q) =>
    q.id !== quote.id && (q.status === "rejected" ||
      (q.status === "submitted" && q.quote_type === "indicative")));
  // Store the idempotent replay BEFORE notifications: if notify
  // fails after the award committed, a retry replays this payload
  // instead of hitting already_awarded.
  const payload = { trade: tradeView(trade, auth), price_collar: collar,
    exposure: exposureChecks.map((c) => exposureView(c, auth.actor)),
    four_eyes: approval ? { required: true,
      approval: { ...approvalView(approval, auth.actor),
        status: "consumed",
        trade_id: tradeId } }
      : { required: false,
        threshold_cents: cfg.four_eyes_threshold_cents } };
  const idem = await idemStoreStmt(db, auth.actor, idemKey, endpoint, bodyText,
    200, payload);
  if (idem) await idem.run();
  await db.batch([
    notifyStmt(db, quote.dealer_id, "award", rfqId,
      { outcome: "won", trade_id: tradeId,
        ...rankFields(quote.dealer_id) }, when),
    notifyStmt(db, rfq.buyer_id, "award", rfqId,
      { outcome: "awarded", trade_id: tradeId }, when),
    // Losers learn their own rank only — never who won or at what price.
    ...losers.map((l) => notifyStmt(db, l.dealer_id, "award", rfqId,
      { outcome: "awarded", result: "lost",
        ...rankFields(l.dealer_id) }, when)),
  ]);
  // Award webhooks carry the same rank-only detail as the in-app
  // notices. Fully caught: the award is committed and a receiver
  // failure must never turn it into an error response.
  try {
    await enqueueWebhooks(db, quote.dealer_id, "award", rfqId,
      { outcome: "won", trade_id: tradeId,
        ...rankFields(quote.dealer_id) }, when);
    await enqueueWebhooks(db, rfq.buyer_id, "award", rfqId,
      { outcome: "awarded", trade_id: tradeId }, when);
    for (const l of losers)
      await enqueueWebhooks(db, l.dealer_id, "award", rfqId,
        { outcome: "awarded", result: "lost",
          ...rankFields(l.dealer_id) }, when);
  } catch (err) {
    console.error(JSON.stringify({ level: "error",
      message: "award webhook enqueue failed (award stands): " +
        String(err && err.message || err) }));
  }
  return json(payload, 200);
}

async function handleTransition(db, auth, tradeId, body, idemKey, bodyText) {
  if (auth.role === "market")
    return fail(403, "market role cannot advance settlement", "forbidden");
  const trade = await db.prepare(
    TRADE_SELECT + " WHERE t.id = ?").bind(tradeId).first();
  if (!trade) return fail(404, "trade not found", "not_found");
  if (auth.actor !== trade.buyer_id && auth.actor !== trade.dealer_id)
    return fail(404, "trade not found", "not_found");
  const endpoint = "/api/trades/" + tradeId + "/transition";
  const replay = await idemLookup(db, auth.actor, idemKey, endpoint,
    bodyText);
  if (replay) return replay;
  if (trade.dispute_frozen)
    return fail(409, "trade is dispute-frozen: settlement transitions " +
      "are blocked until an operator/owner resolves the dispute",
      "dispute_frozen", { dispute_reason: trade.dispute_reason || null,
        dispute_frozen_at: trade.dispute_frozen_at || null });
  const to = body && body.to;
  const allowed = SETTLEMENT_TRANSITIONS[trade.status] || [];
  if (!allowed.includes(to))
    return fail(409,
      "illegal transition " + trade.status + " -> " + to +
      ". Settlement steps cannot be skipped.",
      "illegal_transition", { legal_next: allowed });
  // Actor rules (trade.buyer_id is the payer, trade.dealer_id the payee
  // on BOTH sides; sell-side award mirrors them). The payee can never
  // release its own escrow: payment, delivery confirmation, inspection
  // and settlement are payer acts. Shipping is the payee's act; in this
  // sample deployment the payer also acts as operations coordinator and
  // may record shipment, but never the reverse for money release.
  // Disputed exits only via cancelled/refund (see transition table).
  const payer = auth.actor === trade.buyer_id;
  const payee = auth.actor === trade.dealer_id;
  const payerOnly = ["payment_secured", "delivered", "inspection_passed",
    "inspection_failed", "settled"];
  if (payerOnly.includes(to) && !payer)
    return fail(403,
      "only the payer can confirm " + to +
      "; the payee cannot release its own escrow", "forbidden");
  if (to === "shipped" && !payee)
    return fail(403, "only the payee/seller can mark shipped", "forbidden");
  if (to === "shipped" && !(body && body.logistics &&
      body.logistics.carrier && body.logistics.tracking_number) &&
      !(trade.carrier && trade.tracking_number))
    return fail(422, "shipped requires carrier + tracking_number evidence",
      "logistics_evidence_required");
  // Payment evidence gate: a non-Sample trade may not enter
  // payment_secured on a bare click — the payer must record an
  // external payment/escrow reference (and optionally a same-trade
  // vault document). Sample/demo trades stay one-click and their
  // escrow is labelled sample/modelled in the owner view. The
  // reference is party-recorded metadata, not bank verification.
  const tradeIsSample = !!(trade.rfq_is_sample ||
    trade.buyer_is_sample || trade.dealer_is_sample);
  let paymentEvidence = null;
  if (to === "payment_secured" && !tradeIsSample) {
    const ev = body && body.payment_evidence;
    const reference = ev && typeof ev.reference === "string"
      ? ev.reference.trim() : "";
    if (reference.length < 3 || reference.length > 200 ||
        /[\u0000-\u001f\u007f]/.test(reference))
      return fail(422, "payment_secured for a non-Sample trade " +
        "requires payment_evidence.reference (external payment or " +
        "escrow reference, 3-200 chars)",
        "payment_evidence_required");
    let documentId = null;
    if (ev.document_id !== undefined && ev.document_id !== null) {
      if (typeof ev.document_id !== "string" || !ev.document_id)
        return fail(422, "payment_evidence.document_id must be a " +
          "trade document id", "invalid_payment_evidence");
      const doc = await db.prepare(
        "SELECT id FROM trade_documents WHERE id = ? AND trade_id = ?")
        .bind(ev.document_id, tradeId).first();
      if (!doc)
        return fail(422, "payment_evidence.document_id is not a " +
          "document on this trade", "invalid_payment_evidence");
      documentId = ev.document_id;
    }
    paymentEvidence = { reference, document_id: documentId };
  }
  if (to === "settled") {
    const latest = await db.prepare(
      "SELECT result FROM trade_inspections WHERE trade_id = ? " +
      "AND inspector_id = ? " +
      "ORDER BY created_at DESC, id DESC LIMIT 1")
      .bind(tradeId, trade.buyer_id).first();
    if (latest && latest.result !== "pass")
      return fail(422, "latest inspection result is fail; settlement " +
        "is blocked until a later pass inspection is recorded",
        "inspection_not_passed");
  }
  // Inspection evidence gate: inspection_passed requires a recorded
  // pass inspection (serial manifest + checklist) — inline in this
  // request (body.inspection) or posted earlier to
  // POST /api/trades/:id/inspection. No evidence, no pass.
  if (to === "inspection_passed") {
    if (body && body.inspection) {
      const rec = await recordInspection(db, auth, trade, body.inspection);
      if (rec instanceof Response) return rec;
      if (rec.result !== "pass")
        return fail(422, "inline inspection result is fail; cannot pass",
          "inspection_not_passed");
    } else {
      const latest = await db.prepare(
        "SELECT result FROM trade_inspections WHERE trade_id = ? " +
        "AND inspector_id = ? " +
        "ORDER BY created_at DESC, id DESC LIMIT 1")
        .bind(tradeId, trade.buyer_id).first();
      if (!latest || latest.result !== "pass")
        return fail(422, "inspection_passed requires inspection evidence " +
          "(serials + checklist) via POST /api/trades/:id/inspection",
          "inspection_evidence_required");
    }
  }

  // Optional logistics recorded with the shipped step (validated
  // before any state change; applied in the same batch below).
  let logisticsFields = null;
  if (body && body.logistics !== undefined) {
    if (to !== "shipped")
      return fail(422, "logistics may only accompany the shipped step; " +
        "use POST /api/trades/:id/logistics otherwise",
        "invalid_logistics");
    const v = await validateLogistics(db, trade, body.logistics);
    if (v instanceof Response) return v;
    logisticsFields = v;
  }
  const when = nowIso();
  const total = trade.total_cents;
  let issuedReceipt = null;
  // Atomic transition: ONE batch. Conditional status UPDATE first;
  // the settlement_transition audit insert is gated on the new status
  // with no prior audit for this target (the chain never revisits a
  // status) and carries a unique transition_id; every later insert
  // is gated on that audit row, so a concurrency loser writes
  // nothing and a mid-batch failure rolls the status flip back with
  // the ledger/receipt — no separate rollback that can be swallowed.
  const transitionId = uid("txn");
  const transitionDetail = JSON.stringify(
    { from: trade.status, to, transition_id: transitionId });
  const gate = "EXISTS (SELECT 1 FROM audit_events WHERE " +
    "entity_type = 'trade' AND entity_id = ? AND " +
    "event = 'settlement_transition' AND detail_json = ?)";
  const gateBinds = [tradeId, transitionDetail];
  const stmts = [
    db.prepare(
      "UPDATE trades SET status = ?, settled_at = ? WHERE id = ? " +
      "AND status = ? AND COALESCE(dispute_frozen, 0) = 0")
      .bind(to, to === "settled" ? when : trade.settled_at, tradeId,
        trade.status),
    db.prepare(
      "INSERT INTO audit_events (rfq_id, entity_type, entity_id, " +
      "actor_id, event, detail_json, created_at) " +
      "SELECT ?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM trades " +
      "WHERE id = ? AND status = ?) AND NOT EXISTS " +
      "(SELECT 1 FROM audit_events WHERE entity_type = 'trade' " +
      "AND entity_id = ? AND event = 'settlement_transition' " +
      "AND json_extract(detail_json, '$.to') = ?)")
      .bind(trade.rfq_id, "trade", tradeId, auth.actor,
        "settlement_transition", transitionDetail, when,
        tradeId, to, tradeId, to),
  ];
  if (logisticsFields)
    stmts.push(logisticsUpdateStmtGated(db, tradeId, logisticsFields,
      auth.actor, when, gate, gateBinds),
      auditStmtGated(db, trade.rfq_id, "trade", tradeId, auth.actor,
        "logistics_updated",
        { carrier: logisticsFields.carrier,
          tracking_number: logisticsFields.tracking_number,
          eta_at: logisticsFields.eta_at }, when, gate, gateBinds));
  if (to === "payment_secured") {
    if (paymentEvidence) {
      stmts.push(db.prepare(
        "UPDATE trades SET payment_reference = ?, " +
        "payment_evidence_document_id = ?, payment_evidence_at = ?, " +
        "payment_evidence_by = ? WHERE id = ? AND " + gate)
        .bind(paymentEvidence.reference, paymentEvidence.document_id,
          when, auth.actor, tradeId, ...gateBinds));
      stmts.push(auditStmtGated(db, trade.rfq_id, "trade", tradeId,
        auth.actor, "payment_evidence_recorded",
        { has_reference: true,
          document_id: paymentEvidence.document_id }, when,
        gate, gateBinds));
    }
    stmts.push(...journalStmtsGated(db, tradeId, "payment_secured", [
      ["escrow_cash", total, 0],
      ["buyer_receivable:" + trade.buyer_id, 0, total],
    ], when, gate, gateBinds));
  } else if (to === "settled") {
    if (ESCROW_STATUSES.includes(trade.status)) {
      stmts.push(...journalStmtsGated(db, tradeId, "settlement_release", [
        ["dealer_payable:" + trade.dealer_id, total, 0],
        ["escrow_cash", 0, total],
      ], when, gate, gateBinds));
    } else {
      // Settled from 'disputed' after a pre-payment dispute path cannot
      // occur in the legal chain (disputed is only reachable post-payment),
      // but keep the books balanced if the chain ever changes.
      stmts.push(...journalStmtsGated(db, tradeId, "settlement_direct", [
        ["dealer_payable:" + trade.dealer_id, total, 0],
        ["buyer_receivable:" + trade.buyer_id, 0, total],
      ], when, gate, gateBinds));
    }
    if ((trade.platform_fee_cents || 0) > 0)
      stmts.push(...journalStmtsGated(db, tradeId, "platform_fee_collection", [
        ["platform_fee_cash", trade.platform_fee_cents, 0],
        ["platform_fee_receivable:" + trade.buyer_id, 0,
          trade.platform_fee_cents],
      ], when, gate, gateBinds));
    // One anonymised price observation: no counterparty is recorded.
    // Source carries a one-way trade hash so two settled trades with the
    // same GPU/condition/day never collide on the observations UNIQUE
    // key (that collision 500'd settlement after the status flip and
    // broke escrow reconciliation at simulation scale).
    const rfq = await getRfq(db, trade.rfq_id);
    const winQ = await db.prepare("SELECT condition, grade FROM quotes WHERE id=?")
      .bind(trade.quote_id).first();
    const receiptCondition = winQ ? conditionOf(winQ,"condition","grade") : laneCondition(rfq);
    const isSample = rfq && rfq.is_sample ? 1 : 0;
    // Immutable settlement receipt, same batch as ledger/audit: one
    // per trade (partial unique index), hash over canonical payload.
    issuedReceipt = await buildReceipt({
      tradeId, gpu: rfq ? rfq.gpu : "H100",
      assetType: rfq && rfq.asset_type ? rfq.asset_type : "node",
      condition: receiptCondition,
      configuration: (rfq && rfq.catalog_sku) || laneConfiguration(rfq),
      unitCents: trade.unit_cents, quantity: trade.quantity, totalCents: trade.total_cents,
      isSample, settledAt: when, issuedAt: when });
    stmts.push(receiptInsertStmtGated(db, issuedReceipt, gate, gateBinds));
    const obsSource = "Settled trade (anonymised" +
      (isSample ? ", Sample scenario" : "") + ") #" +
      (await sha256Hex(tradeId)).slice(0, 16);
    stmts.push(db.prepare(
      "INSERT INTO market_observations (kind, source, source_url, metric, " +
      "gpu, configuration, condition, value_cents, value_low_cents, " +
      "value_high_cents, unit, observed_date, accessed_date, note, " +
      "is_sample, asset_type) " +
      "SELECT 'settled', ?, '', 'settled_trade', ?, ?, ?, ?, NULL, NULL, " +
      "?, ?, ?, ?, ?, ? WHERE " + gate)
      .bind(obsSource,
        rfq ? rfq.gpu : "H100",
        (rfq && rfq.catalog_sku) || laneConfiguration(rfq),
        receiptCondition,
        trade.unit_cents,
        receiptUnit(rfq && rfq.asset_type ? rfq.asset_type : "node"),
        when.slice(0, 10), when.slice(0, 10),
        "Landed unit price of a settled " +
          (isSample ? "Sample " : "") + "trade; counterparty withheld",
        isSample, rfq && rfq.asset_type ? rfq.asset_type : "node",
        ...gateBinds));
  } else if (to === "cancelled") {
    if ((trade.platform_fee_cents || 0) > 0)
      stmts.push(...journalStmtsGated(db, tradeId, "platform_fee_reversal", [
        ["platform_fee_revenue", trade.platform_fee_cents, 0],
        ["platform_fee_receivable:" + trade.buyer_id, 0,
          trade.platform_fee_cents],
      ], when, gate, gateBinds));
    if (ESCROW_STATUSES.includes(trade.status)) {
      // Escrow was funded: cancel the payable, refund the buyer.
      stmts.push(...journalStmtsGated(db, tradeId, "cancellation_obligation", [
        ["dealer_payable:" + trade.dealer_id, total, 0],
        ["buyer_refund_payable:" + trade.buyer_id, 0, total],
      ], when, gate, gateBinds));
      stmts.push(...journalStmtsGated(db, tradeId, "cancellation_refund", [
        ["buyer_refund_payable:" + trade.buyer_id, total, 0],
        ["escrow_cash", 0, total],
      ], when, gate, gateBinds));
    } else {
      // Cancelled before payment: unwind the award obligation.
      stmts.push(...journalStmtsGated(db, tradeId, "cancellation_unwind", [
        ["dealer_payable:" + trade.dealer_id, total, 0],
        ["buyer_receivable:" + trade.buyer_id, 0, total],
      ], when, gate, gateBinds));
    }
  }
  // Predicted payload for the idempotent replay, stored in the same
  // batch gated on the transition audit: commit-then-fail retries
  // replay instead of hitting illegal_transition.
  const predicted = { ...trade, status: to,
    settled_at: to === "settled" ? when : trade.settled_at,
    ...(logisticsFields ? { carrier: logisticsFields.carrier,
      tracking_number: logisticsFields.tracking_number,
      eta_at: logisticsFields.eta_at, logistics_updated_at: when,
      logistics_updated_by: auth.actor } : {}),
    ...(paymentEvidence ? {
      payment_reference: paymentEvidence.reference,
      payment_evidence_document_id: paymentEvidence.document_id,
      payment_evidence_at: when, payment_evidence_by: auth.actor }
      : {}) };
  const payload = { trade: tradeView(predicted),
    receipt: receiptView(issuedReceipt) };
  const idem = await idemStoreStmtGated(db, auth.actor, idemKey, endpoint,
    bodyText, 200, payload, gate, gateBinds);
  if (idem) stmts.push(idem);
  const batchOut = await db.batch(stmts);
  if (!batchOut[0].meta || batchOut[0].meta.changes !== 1)
    return fail(409, "trade state changed concurrently; reload and retry",
      "state_conflict");
  return json(payload);
}

// Core market gaps
// Dealer inbox: open RFQs the actor can still bid on, soonest firm-quote
// deadline first, own quote status only — blindness preserved (no rival
// quotes, counts, prices or ranks; delivery state only via rfqView).
async function handleDealerInbox(db, auth, url) {
  if (auth.role === "market")
    return fail(403, "market role has no dealer inbox", "forbidden");
  const limit = pageParam(url, "limit", 50, 1, 100);
  const offset = pageOffset(url);
  if (limit === null || offset === null)
    return fail(422, "limit must be an integer 1-100, offset >= 0",
      "invalid_limit");
  const rows = (await db.prepare(
    "SELECT r.*, p.name AS buyer_name, q.id AS _own_quote_id, " +
    "q.status AS _own_quote_status, q.unit_cents AS _own_unit_cents, " +
    "q.quote_type AS _own_quote_type, q.version AS _own_version, " +
    "q.expires_at AS _own_expires_at FROM rfqs r " +
    "JOIN participants p ON p.id = r.buyer_id " +
    "LEFT JOIN quotes q ON q.rfq_id = r.id AND q.dealer_id = ? " +
    "WHERE r.status = 'open' AND r.buyer_id != ? " +
    "AND (r.side = 'sell' OR ? = 'dealer') " +
    "AND " + INVITED_EXISTS_R + " " +
    "AND (r.quote_deadline_at IS NULL OR r.quote_deadline_at > ?) " +
    "ORDER BY r.quote_deadline_at IS NULL, r.quote_deadline_at, " +
    "r.created_at, r.id LIMIT ? OFFSET ?")
    .bind(auth.actor, auth.actor, auth.role, auth.actor, nowIso(),
      limit + 1, offset)
    .all()).results;
  const inboxHasMore = rows.length > limit;
  return json({ ...pageMeta(offset, limit,
      Math.min(rows.length, limit),
      inboxHasMore ? offset + limit + 1 : offset + rows.length),
    inbox: rows.slice(0, limit).map((r) => ({
    rfq: rfqView(r, auth),
    time_remaining_seconds: r.quote_deadline_at
      ? Math.floor((Date.parse(r.quote_deadline_at) - Date.now()) / 1000)
      : null,
    own_quote: r._own_quote_id ? { id: r._own_quote_id,
      status: r._own_quote_status, unit_cents: r._own_unit_cents,
      quote_type: r._own_quote_type || "firm",
      version: r._own_version || 1,
      expires_at: r._own_expires_at || null } : null,
    // A withdrawn quote can be resubmitted (version bumps server-side).
    can_bid: !r._own_quote_id || r._own_quote_status === "withdrawn",
  })) });
}

// Creator-only deadline extension, audited. Extension only: the new
// deadline must be later than the current one and in the future.
async function handleCancelRfq(db, auth, rfqId) {
  if (auth.role === "market")
    return fail(403, "market role cannot cancel RFQs", "forbidden");
  const rfq = await getRfq(db, rfqId);
  if (!rfq || !(await canSeeRfq(db, rfq, auth)))
    return fail(404, "RFQ not found", "not_found");
  if (rfq.buyer_id !== auth.actor)
    return fail(403, "only the RFQ creator can cancel the request",
      "forbidden");
  if (!["open", "expired"].includes(rfq.status))
    return fail(409, "RFQ is " + rfq.status +
      "; only an open request can be cancelled", "rfq_closed");
  const when = nowIso();
  const gate = "EXISTS (SELECT 1 FROM rfqs WHERE id = ? " +
    "AND status = 'cancelled')";
  const stmts = [
    db.prepare(
      "UPDATE rfqs SET status = 'cancelled' WHERE id = ? " +
      "AND status IN ('open','expired')").bind(rfqId),
    db.prepare(
      "UPDATE quotes SET status = 'expired' WHERE rfq_id = ? " +
      "AND status = 'submitted' AND " + gate).bind(rfqId, rfqId),
    db.prepare(
      "UPDATE award_approvals SET status = 'expired' WHERE rfq_id = ? " +
      "AND status IN ('pending','approved') AND " + gate)
      .bind(rfqId, rfqId),
    auditStmtGated(db, rfqId, "rfq", rfqId, auth.actor, "rfq_cancelled",
      { side: rfq.side || "buy", gpu: rfq.gpu }, when, gate, [rfqId]),
  ];
  const out = await db.batch(stmts);
  if (!out[0].meta || out[0].meta.changes !== 1)
    return fail(409, "RFQ state changed concurrently; reload and retry",
      "state_conflict");
  const saved = await getRfq(db, rfqId);
  return json({ rfq: rfqView(saved, auth) });
}

async function handleExtendDeadline(db, auth, rfqId, body) {
  if (auth.role === "market")
    return fail(403, "market role cannot extend deadlines", "forbidden");
  const rfq = await getRfq(db, rfqId);
  if (!rfq || !(await canSeeRfq(db, rfq, auth)))
    return fail(404, "RFQ not found", "not_found");
  if (rfq.buyer_id !== auth.actor)
    return fail(403, "only the RFQ creator can extend the quote deadline",
      "forbidden");
  if (!["open", "expired"].includes(rfq.status))
    return fail(409, "RFQ is " + rfq.status + "; deadline is closed",
      "rfq_closed");
  const raw = body && body.quote_deadline_at;
  if (typeof raw !== "string" || Number.isNaN(Date.parse(raw)))
    return fail(422, "quote_deadline_at must be an ISO timestamp",
      "invalid_quote_deadline_at");
  const next = new Date(raw).toISOString();
  if (next <= nowIso() || Date.parse(next) > Date.now() + 30 * 86400e3)
    return fail(422, "quote_deadline_at must be in the future, within 30 days",
      "invalid_quote_deadline_at");
  if (!rfq.quote_deadline_at)
    return fail(422, "RFQ has no quote deadline to extend",
      "deadline_not_extended");
  if (next <= rfq.quote_deadline_at)
    return fail(422, "extension must be later than the current deadline " +
      rfq.quote_deadline_at, "deadline_not_extended");
  const when = nowIso();
  // Deadline predicate in the UPDATE: a concurrent extension that
  // already moved it later wins; this write can never move it back.
  const updated = await db.prepare(
    "UPDATE rfqs SET quote_deadline_at = ?, status = 'open' " +
    "WHERE id = ? AND status IN ('open','expired') " +
    "AND quote_deadline_at IS NOT NULL AND quote_deadline_at < ?")
    .bind(next, rfqId, next).run();
  if (!updated.meta || updated.meta.changes !== 1)
    return fail(409, "RFQ state changed concurrently; reload and retry",
      "state_conflict");
  await auditStmt(db, rfqId, "rfq", rfqId, auth.actor,
    "rfq_deadline_extended",
    { from: rfq.quote_deadline_at || null, to: next }, when).run();
  const invited = invitedList(rfq);
  if (invited.length) await db.batch(invited.map((id) =>
    notifyStmt(db, id, "quote_deadline", rfqId,
      { side: rfq.side || "buy", gpu: rfq.gpu, due_at: next }, when)));
  try {
    for (const id of invited)
      await enqueueWebhooks(db, id, "quote_deadline", rfqId,
        { side: rfq.side || "buy", gpu: rfq.gpu, due_at: next }, when);
  } catch { /* extension stands; delivery failures are recorded */ }
  const saved = await getRfq(db, rfqId);
  return json({ rfq: rfqView(saved, auth) });
}

// Inspection evidence: serial manifest + checklist by a trade party.
// Serials format-validated, unique within the record and across the
// trade; notes PII-redacted before storage. Pass requires every
// checklist item true; fail requires at least one false.
const INSPECTION_CHECKS = ["power_on", "burn_in", "memory_test", "network"];
const SERIAL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{3,63}$/;
function inspectionView(row) {
  return { id: row.id, trade_id: row.trade_id,
    inspector_id: row.inspector_id,
    serials: JSON.parse(row.serials_json || "[]"),
    checklist: JSON.parse(row.checklist_json || "{}"),
    result: row.result, notes: row.notes_redacted,
    created_at: row.created_at };
}
// Batch guard: inserts a NOT NULL-violating audit row (rolling the
// whole batch back) unless every named serial is active on this
// trade at execution time. A released serial reactivated by a
// concurrent trade makes its conditional UPDATE match 0 rows; this
// turns that silent false success into an atomic failure.
// Serial-registry rows for a serial list, chunked under the D1
// 100-bind cap. extraWhere/extraBinds scope to one trade.
async function serialRegistryRows(db, normalized, cols,
    extraWhere = "", extraBinds = []) {
  const rows = [];
  for (const chunk of chunksOf(normalized, 50)) {
    const ph = chunk.map(() => "?").join(",");
    rows.push(...(await db.prepare(
      "SELECT " + cols + " FROM serial_registry WHERE " +
      extraWhere + "serial_normalized IN (" + ph + ")")
      .bind(...extraBinds, ...chunk).all()).results);
  }
  return rows;
}
// One guard statement per chunk of 50 serials (D1 100-bind cap:
// a large trade's serial list alone could exceed it). Each chunk
// must independently have every serial active on this trade.
function serialGuardStmts(db, tradeId, normalized) {
  return chunksOf(normalized, 50).map((chunk) => {
    const ph = chunk.map(() => "?").join(",");
    return db.prepare(
      "INSERT INTO audit_events (rfq_id, entity_type, entity_id, " +
      "actor_id, event, detail_json, created_at) " +
      "SELECT NULL, 'trade', ?, NULL, 'serial_guard', '{}', ? WHERE " +
      "(SELECT COUNT(*) FROM serial_registry WHERE trade_id = ? " +
      "AND status = 'active' AND serial_normalized IN (" + ph +
      ")) <> ?")
      .bind(tradeId, nowIso(), tradeId, ...chunk, chunk.length);
  });
}
async function recordInspection(db, auth, trade, body) {
  if (!body || typeof body !== "object")
    return fail(400, "JSON body required", "invalid_body");
  const serials = body.serials;
  if (!Array.isArray(serials) || serials.length < 1 ||
      serials.length > Math.max(trade.quantity * 9, 72))
    return fail(422, "serials must be an array of 1-" +
      Math.max(trade.quantity * 9, 72) + " serial numbers",
      "invalid_serials");
  const clean = serials.map((x) => String(x).trim());
  if (clean.some((x) => !SERIAL_RE.test(x)))
    return fail(422, "each serial must be 4-64 chars [A-Za-z0-9._-]",
      "invalid_serials");
  const normalized = clean.map((x) => x.toUpperCase());
  if (new Set(normalized).size !== normalized.length)
    return fail(422, "serials must be unique within the inspection",
      "duplicate_serial");
  const prior = (await db.prepare(
    "SELECT serials_json FROM trade_inspections WHERE trade_id = ?")
    .bind(trade.id).all()).results;
  const seen = new Set(prior.flatMap((r) =>
    JSON.parse(r.serials_json || "[]")).map((x) => String(x).toUpperCase()));
  if (normalized.some((x) => seen.has(x)))
    return fail(422, "serial already recorded on this trade",
      "duplicate_serial");
  // Global registry: a serial active on ANOTHER trade can never be
  // inspected in here (anti-duplicate / double-sale guard). The error
  // deliberately does not name the other trade or its parties.
  const registered = await serialRegistryRows(db, normalized,
    "serial_normalized, trade_id, status");
  const regBySerial = new Map(registered.map((r) =>
    [r.serial_normalized, r]));
  if (registered.some((r) => r.status === "active" &&
      r.trade_id !== trade.id))
    return fail(409, "a serial is already registered to another " +
      "active trade; duplicates across trades are blocked",
      "duplicate_serial_global");
  const checklist = {};
  for (const k of INSPECTION_CHECKS) {
    if (typeof (body.checklist || {})[k] !== "boolean")
      return fail(422, "checklist." + k + " must be boolean",
        "invalid_checklist");
    checklist[k] = body.checklist[k];
  }
  const result = String(body.result || "").toLowerCase();
  if (!["pass", "fail"].includes(result))
    return fail(422, "result must be pass|fail", "invalid_result");
  if (result === "pass" && INSPECTION_CHECKS.some((k) => !checklist[k]))
    return fail(422, "pass requires every checklist item true",
      "invalid_result");
  if (result === "fail" && INSPECTION_CHECKS.every((k) => checklist[k]))
    return fail(422, "fail requires at least one checklist item false",
      "invalid_result");
  const notes = redactPii(String(body.notes || "").slice(0, 2000)).redacted;
  const row = { id: uid("insp"), trade_id: trade.id,
    inspector_id: auth.actor, serials_json: JSON.stringify(clean),
    checklist_json: JSON.stringify(checklist), result,
    notes_redacted: notes, created_at: nowIso() };
  const stmts = [
    db.prepare(
      "INSERT INTO trade_inspections (id, trade_id, inspector_id, " +
      "serials_json, checklist_json, result, notes_redacted, created_at) " +
      "VALUES (?,?,?,?,?,?,?,?)")
      .bind(row.id, row.trade_id, row.inspector_id, row.serials_json,
        row.checklist_json, row.result, row.notes_redacted, row.created_at),
    auditStmt(db, trade.rfq_id, "trade", trade.id, auth.actor,
      "inspection_recorded",
      { inspection_id: row.id, result, serial_count: clean.length },
      row.created_at),
  ];
  // Register every serial globally in the same batch/transaction.
  // Plain INSERT for new serials: a concurrent registration of the
  // same serial rolls the whole inspection back on the PK. Released
  // rows are re-activated; rows already on this trade just link here.
  clean.forEach((serial, i) => {
    const existing = regBySerial.get(normalized[i]);
    if (!existing)
      stmts.push(db.prepare(
        "INSERT INTO serial_registry (serial_normalized, serial, " +
        "trade_id, inspection_id, registered_by, status, created_at, " +
        "updated_at) VALUES (?,?,?,?,?,'active',?,?)")
        .bind(normalized[i], serial, trade.id, row.id, auth.actor,
          row.created_at, row.created_at));
    else if (existing.status === "released")
      stmts.push(db.prepare(
        "UPDATE serial_registry SET serial = ?, trade_id = ?, " +
        "inspection_id = ?, registered_by = ?, status = 'active', " +
        "release_reason = NULL, released_by = NULL, " +
        "released_at = NULL, updated_at = ? " +
        "WHERE serial_normalized = ? AND status = 'released'")
        .bind(serial, trade.id, row.id, auth.actor, row.created_at,
          normalized[i]));
    else
      stmts.push(db.prepare(
        "UPDATE serial_registry SET inspection_id = ?, updated_at = ? " +
        "WHERE serial_normalized = ? AND trade_id = ? " +
        "AND status = 'active'")
        .bind(row.id, row.created_at, normalized[i], trade.id));
  });
  stmts.push(...serialGuardStmts(db, trade.id, normalized));
  try { await db.batch(stmts); } catch (err) {
    if (String(err && err.message).includes("NOT NULL"))
      return fail(409, "a serial was registered to another trade " +
        "concurrently; reload and retry", "duplicate_serial_global");
    throw err;
  }
  return inspectionView(row);
}
async function tradePartyOrFail(db, auth, tradeId) {
  if (auth.role === "market")
    return fail(403, "market role cannot access inspections", "forbidden");
  const trade = await db.prepare(TRADE_SELECT + " WHERE t.id = ?")
    .bind(tradeId).first();
  if (!trade) return fail(404, "trade not found", "not_found");
  if (auth.actor !== trade.buyer_id && auth.actor !== trade.dealer_id)
    return fail(404, "trade not found", "not_found");
  return trade;
}
async function handleCreateInspection(db, auth, tradeId, body) {
  const trade = await tradePartyOrFail(db, auth, tradeId);
  if (trade instanceof Response) return trade;
  if (!["delivered", "inspection_failed", "inspection_passed"]
      .includes(trade.status))
    return fail(409, "inspection evidence requires a delivered trade " +
      "(status is " + trade.status + ")", "inspection_too_early");
  const rec = await recordInspection(db, auth, trade, body);
  if (rec instanceof Response) return rec;
  return json({ inspection: rec }, 201);
}
async function handleListInspections(db, auth, tradeId) {
  const trade = await tradePartyOrFail(db, auth, tradeId);
  if (trade instanceof Response) return trade;
  const rows = (await db.prepare(
    "SELECT * FROM trade_inspections WHERE trade_id = ? " +
    "ORDER BY created_at, id").bind(tradeId).all()).results;
  return json({ inspections: rows.map(inspectionView) });
}
// Trust layer
// Contract/document vault stub, dispute freeze, logistics/insurance
// evidence, and the global serial registry. Honest stubs: documents
// are metadata + SHA-256 hash only (no file bytes stored/fetched),
// e-sign records an intent acknowledgement hash (not a legal
// signature), and insurance coverage is party-recorded, never
// verified with an insurer. Everything here is parties-only for
// participants; the owner/ops surface may view and resolve/release.
const DOC_TYPES = ["contract", "insurance", "logistics", "other"];
function trustText(value, max) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined; // invalid marker
  const v = value.trim();
  return v.length <= max ? v : undefined;
}
async function tradePartyOrFailTrust(db, auth, tradeId, what) {
  if (auth.role === "market")
    return fail(403, "market role cannot access " + what, "forbidden");
  const trade = await db.prepare(TRADE_SELECT + " WHERE t.id = ?")
    .bind(tradeId).first();
  if (!trade) return fail(404, "trade not found", "not_found");
  if (auth.actor !== trade.buyer_id && auth.actor !== trade.dealer_id)
    return fail(404, "trade not found", "not_found");
  return trade;
}
function documentView(row, signatures) {
  return {
    id: row.id, trade_id: row.trade_id, doc_type: row.doc_type,
    title: row.title, content_hash: row.content_hash,
    storage_ref: row.storage_ref || null,
    uploaded_by: row.uploaded_by, visibility: row.visibility,
    esign_status: row.esign_status,
    esign_stub_notice: ESIGN_STUB_NOTICE,
    vault_notice: DOC_VAULT_NOTICE,
    signatures: (signatures || []).map((s) => ({
      id: s.id, signer_id: s.signer_id, signer_role: s.signer_role,
      intent_ack: !!s.intent_ack, audit_hash: s.audit_hash,
      signed_at: s.signed_at, stub_notice: s.stub_notice })),
    created_at: row.created_at,
  };
}
async function documentsWithSignatures(db, tradeId) {
  const [docRes, sigRes] = await db.batch([
    db.prepare("SELECT * FROM trade_documents WHERE trade_id = ? " +
      "ORDER BY created_at, id").bind(tradeId),
    db.prepare("SELECT * FROM trade_document_signatures " +
      "WHERE trade_id = ? ORDER BY signed_at, id").bind(tradeId),
  ]);
  const byDoc = new Map();
  for (const s of sigRes.results) {
    if (!byDoc.has(s.document_id)) byDoc.set(s.document_id, []);
    byDoc.get(s.document_id).push(s);
  }
  return docRes.results.map((d) => documentView(d, byDoc.get(d.id)));
}
async function handleListDocuments(db, auth, tradeId) {
  const trade = await tradePartyOrFailTrust(db, auth, tradeId,
    "trade documents");
  if (trade instanceof Response) return trade;
  return json({ documents: await documentsWithSignatures(db, tradeId),
    vault_notice: DOC_VAULT_NOTICE,
    esign_stub_notice: ESIGN_STUB_NOTICE });
}
async function handleCreateDocument(db, auth, tradeId, body) {
  const trade = await tradePartyOrFailTrust(db, auth, tradeId,
    "trade documents");
  if (trade instanceof Response) return trade;
  if (!body || typeof body !== "object")
    return fail(400, "JSON body required", "invalid_body");
  const docType = String(body.doc_type || body.type || "").toLowerCase();
  if (!DOC_TYPES.includes(docType))
    return fail(422, "doc_type must be contract|insurance|logistics|other",
      "invalid_doc_type");
  const titleRaw = trustText(body.title, 200);
  if (!titleRaw)
    return fail(422, "title is required (1-200 chars)", "invalid_title");
  const title = redactPii(titleRaw).redacted;
  const storageRef = trustText(body.storage_ref, 500);
  if (storageRef === undefined)
    return fail(422, "storage_ref must be a string up to 500 chars",
      "invalid_storage_ref");
  // Hash only: accept a caller-computed SHA-256, or hash supplied text
  // server-side and discard the text (never stored).
  let contentHash = "";
  if (body.content_hash !== undefined && body.content_hash !== null) {
    contentHash = String(body.content_hash).trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(contentHash))
      return fail(422, "content_hash must be a 64-char SHA-256 hex digest",
        "invalid_content_hash");
  } else if (typeof body.content_text === "string" &&
      body.content_text.length > 0 && body.content_text.length <= 200000) {
    contentHash = await sha256Hex(body.content_text);
  } else {
    return fail(422, "content_hash (SHA-256 hex) or content_text " +
      "(hashed server-side, not stored) is required",
      "invalid_content_hash");
  }
  const dupe = await db.prepare(
    "SELECT id FROM trade_documents WHERE trade_id = ? " +
    "AND doc_type = ? AND content_hash = ?")
    .bind(tradeId, docType, contentHash).first();
  if (dupe)
    return fail(409, "this document hash is already in the vault " +
      "for this trade and type", "duplicate_document",
      { document_id: dupe.id });
  const row = { id: uid("doc"), trade_id: tradeId, doc_type: docType,
    title, content_hash: contentHash, storage_ref: storageRef || null,
    uploaded_by: auth.actor, visibility: "parties_only",
    esign_status: "unsigned", created_at: nowIso() };
  await db.batch([
    db.prepare(
      "INSERT INTO trade_documents (id, trade_id, doc_type, title, " +
      "content_hash, storage_ref, uploaded_by, visibility, " +
      "esign_status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .bind(row.id, row.trade_id, row.doc_type, row.title,
        row.content_hash, row.storage_ref, row.uploaded_by,
        row.visibility, row.esign_status, row.created_at),
    auditStmt(db, trade.rfq_id, "trade", tradeId, auth.actor,
      "document_added", { document_id: row.id, doc_type: docType,
        content_hash: contentHash }, row.created_at),
  ]);
  return json({ document: documentView(row, []) }, 201);
}
async function handleSignDocument(db, auth, tradeId, docId, body) {
  const trade = await tradePartyOrFailTrust(db, auth, tradeId,
    "trade documents");
  if (trade instanceof Response) return trade;
  if (!body || body.intent_ack !== true)
    return fail(422, "intent_ack:true is required: you acknowledge " +
      "intent to sign. " + ESIGN_STUB_NOTICE, "intent_ack_required");
  const doc = await db.prepare(
    "SELECT * FROM trade_documents WHERE id = ? AND trade_id = ?")
    .bind(docId, tradeId).first();
  if (!doc) return fail(404, "document not found", "not_found");
  if (doc.doc_type !== "contract")
    return fail(422, "only contract documents can be e-sign stubbed",
      "invalid_doc_type");
  const existing = (await db.prepare(
    "SELECT * FROM trade_document_signatures WHERE document_id = ? " +
    "ORDER BY signed_at, id").bind(docId).all()).results;
  if (existing.some((s) => s.signer_id === auth.actor))
    return fail(409, "you have already recorded an e-sign stub " +
      "acknowledgement for this document", "already_signed_stub");
  const signedAt = nowIso();
  const signerRole = auth.actor === trade.buyer_id ? "payer" : "payee";
  const auditHash = await sha256Hex(canonical({
    document_id: doc.id, trade_id: tradeId,
    content_hash: doc.content_hash, signer_id: auth.actor,
    signer_role: signerRole, intent_ack: true, signed_at: signedAt,
    stub: "esign_audit_stub_not_legal" }));
  const sig = { id: uid("sig"), document_id: doc.id, trade_id: tradeId,
    signer_id: auth.actor, signer_role: signerRole, intent_ack: 1,
    audit_hash: auditHash, stub_notice: ESIGN_STUB_NOTICE,
    signed_at: signedAt };
  // Status is computed in SQL from the signatures table after the
  // insert: two parties signing concurrently each read an empty
  // existing list, and a JS-computed status would leave the document
  // wedged at partially_signed_stub with both signatures recorded.
  const signOut = await db.batch([
    db.prepare(
      "INSERT INTO trade_document_signatures (id, document_id, " +
      "trade_id, signer_id, signer_role, intent_ack, audit_hash, " +
      "stub_notice, signed_at) SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS " +
      "(SELECT 1 FROM trade_document_signatures " +
      "WHERE document_id = ? AND signer_id = ?)")
      .bind(sig.id, sig.document_id, sig.trade_id, sig.signer_id,
        sig.signer_role, sig.intent_ack, sig.audit_hash,
        sig.stub_notice, sig.signed_at, doc.id, auth.actor),
    db.prepare(
      "UPDATE trade_documents SET esign_status = CASE WHEN " +
      "EXISTS (SELECT 1 FROM trade_document_signatures " +
      "WHERE document_id = ? AND signer_id = ?) AND " +
      "EXISTS (SELECT 1 FROM trade_document_signatures " +
      "WHERE document_id = ? AND signer_id = ?) " +
      "THEN 'fully_signed_stub' ELSE 'partially_signed_stub' END " +
      "WHERE id = ? AND EXISTS (SELECT 1 FROM " +
      "trade_document_signatures WHERE id = ?)")
      .bind(doc.id, trade.buyer_id, doc.id, trade.dealer_id, doc.id,
        sig.id),
    auditStmtGated(db, trade.rfq_id, "trade", tradeId, auth.actor,
      "document_esign_stub", { document_id: doc.id,
        audit_hash: auditHash }, signedAt,
      "EXISTS (SELECT 1 FROM trade_document_signatures WHERE id = ?)",
      [sig.id]),
  ]);
  if (!signOut[0].meta || signOut[0].meta.changes !== 1)
    return fail(409, "you have already recorded an e-sign stub " +
      "acknowledgement for this document", "already_signed_stub");
  const savedDoc = await db.prepare(
    "SELECT * FROM trade_documents WHERE id = ?").bind(doc.id).first();
  const savedSigs = (await db.prepare(
    "SELECT * FROM trade_document_signatures WHERE document_id = ? " +
    "ORDER BY signed_at, id").bind(docId).all()).results;
  return json({ document: documentView(savedDoc, savedSigs),
    esign_stub_notice: ESIGN_STUB_NOTICE }, 201);
}

// Logistics + insurance: partial update, merged with stored values.
// Returns merged fields, or a Response error. Evidence document, when
// given, must be an insurance document on this same trade.
async function validateLogistics(db, trade, body) {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return fail(400, "JSON body required", "invalid_body");
  const fields = {
    carrier: trade.carrier || null,
    tracking_number: trade.tracking_number || null,
    eta_at: trade.eta_at || null,
    insurance_provider: trade.insurance_provider || null,
    insurance_policy_ref: trade.insurance_policy_ref || null,
    insurance_coverage_cents: trade.insurance_coverage_cents ?? null,
    insurance_evidence_document_id:
      trade.insurance_evidence_document_id || null,
  };
  const textKeys = ["carrier", "tracking_number", "insurance_provider",
    "insurance_policy_ref"];
  for (const k of textKeys) {
    if (body[k] !== undefined) {
      const v = trustText(body[k], 200);
      if (v === undefined)
        return fail(422, k + " must be a string up to 200 chars",
          "invalid_logistics");
      fields[k] = v ? redactPii(v).redacted : null;
    }
  }
  if (fields.tracking_number &&
      !/^[A-Za-z0-9][A-Za-z0-9._\-/ ]{2,99}$/.test(fields.tracking_number))
    return fail(422, "tracking_number format is invalid",
      "invalid_logistics");
  if (body.eta_at !== undefined) {
    if (body.eta_at === null || body.eta_at === "") fields.eta_at = null;
    else {
      const t = Date.parse(body.eta_at);
      if (!Number.isFinite(t))
        return fail(422, "eta_at must be an ISO date/time",
          "invalid_logistics");
      fields.eta_at = new Date(t).toISOString();
    }
  }
  if (body.insurance_coverage_cents !== undefined) {
    const v = body.insurance_coverage_cents;
    if (v !== null && (!isInt(v) || v < 0 || v > MAX_CENTS))
      return fail(422, "insurance_coverage_cents must be an integer " +
        ">= 0 (cents) or null", "invalid_logistics");
    fields.insurance_coverage_cents = v;
  }
  if (body.insurance_evidence_document_id !== undefined) {
    const v = body.insurance_evidence_document_id;
    if (v === null || v === "") {
      fields.insurance_evidence_document_id = null;
    } else {
      const doc = await db.prepare(
        "SELECT id, doc_type FROM trade_documents WHERE id = ? " +
        "AND trade_id = ?").bind(String(v), trade.id).first();
      if (!doc || doc.doc_type !== "insurance")
        return fail(422, "insurance_evidence_document_id must be an " +
          "insurance document in this trade's vault",
          "invalid_insurance_evidence");
      fields.insurance_evidence_document_id = doc.id;
    }
  }
  return fields;
}
function logisticsUpdateStmt(db, tradeId, f, actor, when) {
  return db.prepare(
    "UPDATE trades SET carrier = ?, tracking_number = ?, eta_at = ?, " +
    "insurance_provider = ?, insurance_policy_ref = ?, " +
    "insurance_coverage_cents = ?, " +
    "insurance_evidence_document_id = ?, logistics_updated_at = ?, " +
    "logistics_updated_by = ? WHERE id = ? " +
    "AND status NOT IN ('settled','cancelled')")
    .bind(f.carrier, f.tracking_number, f.eta_at, f.insurance_provider,
      f.insurance_policy_ref, f.insurance_coverage_cents,
      f.insurance_evidence_document_id, when, actor, tradeId);
}
function logisticsUpdateStmtGated(db, tradeId, f, actor, when, gateSql,
    gateBinds = []) {
  return db.prepare(
    "UPDATE trades SET carrier = ?, tracking_number = ?, eta_at = ?, " +
    "insurance_provider = ?, insurance_policy_ref = ?, " +
    "insurance_coverage_cents = ?, " +
    "insurance_evidence_document_id = ?, logistics_updated_at = ?, " +
    "logistics_updated_by = ? WHERE id = ? AND " + gateSql)
    .bind(f.carrier, f.tracking_number, f.eta_at, f.insurance_provider,
      f.insurance_policy_ref, f.insurance_coverage_cents,
      f.insurance_evidence_document_id, when, actor, tradeId,
      ...gateBinds);
}
async function handleGetLogistics(db, auth, tradeId) {
  const trade = await tradePartyOrFailTrust(db, auth, tradeId,
    "logistics and insurance evidence");
  if (trade instanceof Response) return trade;
  const view = tradeView(trade);
  return json({ trade_id: tradeId, status: trade.status,
    dispute_frozen: view.dispute_frozen,
    logistics: view.logistics, insurance: view.insurance });
}
async function handleUpdateLogistics(db, auth, tradeId, body) {
  const trade = await tradePartyOrFailTrust(db, auth, tradeId,
    "logistics and insurance evidence");
  if (trade instanceof Response) return trade;
  if (["settled", "cancelled"].includes(trade.status))
    return fail(409, "logistics cannot be updated on a " +
      trade.status + " trade", "trade_terminal");
  const fields = await validateLogistics(db, trade, body);
  if (fields instanceof Response) return fields;
  const when = nowIso();
  const logOut = await db.batch([
    logisticsUpdateStmt(db, tradeId, fields, auth.actor, when),
    auditStmtGated(db, trade.rfq_id, "trade", tradeId, auth.actor,
      "logistics_updated", { carrier: fields.carrier,
        tracking_number: fields.tracking_number, eta_at: fields.eta_at,
        insurance_provider: fields.insurance_provider,
        insurance_evidence_document_id:
          fields.insurance_evidence_document_id }, when,
      "EXISTS (SELECT 1 FROM trades WHERE id = ? AND " +
      "logistics_updated_at = ? AND logistics_updated_by = ?)",
      [tradeId, when, auth.actor]),
  ]);
  if (!logOut[0].meta || logOut[0].meta.changes !== 1)
    return fail(409, "trade state changed concurrently; reload and retry",
      "state_conflict");
  const saved = await db.prepare(TRADE_SELECT + " WHERE t.id = ?")
    .bind(tradeId).first();
  const view = tradeView(saved);
  return json({ trade: view, logistics: view.logistics,
    insurance: view.insurance });
}

// Dispute freeze: either party may freeze a non-terminal trade. While
// frozen, handleTransition rejects every settlement move. Evidence
// (documents/logistics/inspection records) may still be added.
async function freezeDispute(db, trade, actor, reason) {
  const when = nowIso();
  const updated = await db.prepare(
    "UPDATE trades SET dispute_frozen = 1, dispute_reason = ?, " +
    "dispute_frozen_at = ?, dispute_frozen_by = ?, " +
    "dispute_resolved_at = NULL, dispute_resolved_by = NULL, " +
    "dispute_resolution_note = NULL WHERE id = ? " +
    "AND COALESCE(dispute_frozen, 0) = 0 " +
    "AND status NOT IN ('settled','cancelled')")
    .bind(reason, when, actor, trade.id).run();
  if (!updated.meta || updated.meta.changes !== 1) {
    const fresh = await db.prepare(
      "SELECT status, dispute_frozen FROM trades WHERE id = ?")
      .bind(trade.id).first();
    if (fresh && ["settled", "cancelled"].includes(fresh.status))
      return fail(409, "a " + fresh.status +
        " trade cannot be frozen", "trade_terminal");
    return fail(409, "trade is already dispute-frozen", "dispute_frozen");
  }
  await db.batch([auditStmt(db, trade.rfq_id, "trade", trade.id, actor,
    "dispute_frozen", { reason }, when)]);
  const saved = await db.prepare(TRADE_SELECT + " WHERE t.id = ?")
    .bind(trade.id).first();
  return json({ trade: tradeView(saved) });
}
async function handleFreezeDispute(db, auth, tradeId, body) {
  const trade = await tradePartyOrFailTrust(db, auth, tradeId,
    "dispute controls");
  if (trade instanceof Response) return trade;
  if (["settled", "cancelled"].includes(trade.status))
    return fail(409, "a " + trade.status + " trade cannot be frozen",
      "trade_terminal");
  const reasonRaw = trustText(body && body.reason, 500);
  if (!reasonRaw || reasonRaw.length < 3)
    return fail(422, "reason is required (3-500 chars)",
      "invalid_reason");
  return freezeDispute(db, trade, auth.actor,
    redactPii(reasonRaw).redacted);
}
// Resolve is operator/owner only and only clears the freeze; it never
// moves settlement or money (parties resume the state machine after).
async function resolveDispute(db, tradeId, actor, body) {
  const trade = await db.prepare(TRADE_SELECT + " WHERE t.id = ?")
    .bind(tradeId).first();
  if (!trade) return fail(404, "trade not found", "not_found");
  if (!trade.dispute_frozen)
    return fail(409, "trade is not dispute-frozen", "not_frozen");
  const noteRaw = trustText(body && body.resolution_note, 500);
  if (noteRaw === undefined)
    return fail(422, "resolution_note must be up to 500 chars",
      "invalid_reason");
  const when = nowIso();
  const updated = await db.prepare(
    "UPDATE trades SET dispute_frozen = 0, dispute_resolved_at = ?, " +
    "dispute_resolved_by = ?, dispute_resolution_note = ? " +
    "WHERE id = ? AND dispute_frozen = 1")
    .bind(when, actor, noteRaw ? redactPii(noteRaw).redacted : null,
      tradeId).run();
  if (!updated.meta || updated.meta.changes !== 1)
    return fail(409, "trade state changed concurrently; reload and retry",
      "state_conflict");
  await db.batch([auditStmt(db, trade.rfq_id, "trade", tradeId, actor,
    "dispute_resolved",
    { resolution_note: noteRaw || null }, when)]);
  const saved = await db.prepare(TRADE_SELECT + " WHERE t.id = ?")
    .bind(tradeId).first();
  return json({ trade: tradeView(saved) });
}

function serialView(row) {
  return { serial: row.serial, serial_normalized: row.serial_normalized,
    trade_id: row.trade_id, inspection_id: row.inspection_id || null,
    registered_by: row.registered_by, status: row.status,
    created_at: row.created_at, updated_at: row.updated_at };
}
async function handleListSerials(db, auth, tradeId) {
  const trade = await tradePartyOrFailTrust(db, auth, tradeId,
    "serial registry records");
  if (trade instanceof Response) return trade;
  const rows = (await db.prepare(
    "SELECT * FROM serial_registry WHERE trade_id = ? " +
    "ORDER BY serial_normalized").bind(tradeId).all()).results;
  return json({ serials: rows.map(serialView) });
}
async function handleRegisterSerials(db, auth, tradeId, body) {
  const trade = await tradePartyOrFailTrust(db, auth, tradeId,
    "serial registry records");
  if (trade instanceof Response) return trade;
  if (["settled", "cancelled"].includes(trade.status))
    return fail(409, "serials cannot be registered on a " +
      trade.status + " trade", "trade_terminal");
  const serials = body && body.serials;
  if (!Array.isArray(serials) || serials.length < 1 ||
      serials.length > Math.max(trade.quantity * 9, 72))
    return fail(422, "serials must be an array of 1-" +
      Math.max(trade.quantity * 9, 72) + " serial numbers",
      "invalid_serials");
  const clean = serials.map((x) => String(x).trim());
  if (clean.some((x) => !SERIAL_RE.test(x)))
    return fail(422, "each serial must be 4-64 chars [A-Za-z0-9._-]",
      "invalid_serials");
  const normalized = clean.map((x) => x.toUpperCase());
  if (new Set(normalized).size !== normalized.length)
    return fail(422, "serials must be unique in the request",
      "duplicate_serial");
  const registered = await serialRegistryRows(db, normalized, "*");
  const bySerial = new Map(registered.map((r) =>
    [r.serial_normalized, r]));
  if (registered.some((r) => r.status === "active" &&
      r.trade_id !== tradeId))
    return fail(409, "a serial is already registered to another " +
      "active trade; duplicates across trades are blocked",
      "duplicate_serial_global");
  const when = nowIso();
  const stmts = [];
  clean.forEach((serial, i) => {
    const existing = bySerial.get(normalized[i]);
    if (!existing)
      stmts.push(db.prepare(
        "INSERT INTO serial_registry (serial_normalized, serial, " +
        "trade_id, inspection_id, registered_by, status, created_at, " +
        "updated_at) VALUES (?,?,?,NULL,?,'active',?,?)")
        .bind(normalized[i], serial, tradeId, auth.actor, when, when));
    else if (existing.status === "released")
      stmts.push(db.prepare(
        "UPDATE serial_registry SET serial = ?, trade_id = ?, " +
        "inspection_id = NULL, registered_by = ?, status = 'active', " +
        "release_reason = NULL, released_by = NULL, " +
        "released_at = NULL, updated_at = ? " +
        "WHERE serial_normalized = ? AND status = 'released'")
        .bind(serial, tradeId, auth.actor, when, normalized[i]));
    // Already active on this trade: idempotent, no write.
  });
  stmts.push(auditStmt(db, trade.rfq_id, "trade", tradeId, auth.actor,
    "serials_registered", { serial_count: clean.length }, when));
  stmts.push(...serialGuardStmts(db, tradeId, normalized));
  try { await db.batch(stmts); } catch (err) {
    if (String(err && err.message).includes("NOT NULL") ||
        String(err && err.message).includes("UNIQUE"))
      return fail(409, "a serial was registered to another trade " +
        "concurrently; reload and retry", "duplicate_serial_global");
    throw err;
  }
  const rows = (await serialRegistryRows(db, normalized, "*",
    "trade_id = ? AND ", [tradeId]))
    .sort((a, b) => a.serial_normalized
      .localeCompare(b.serial_normalized));
  return json({ serials: rows.map(serialView) }, 201);
}

// KYB onboarding: application creates a pending participant. Pending
// participants fail authenticate() with 403 not_verified, so they
// cannot bid, award, or create agents until an operator approves.
// Contact email is stored for the operator, never in the public
// directory, and redacted in audit.
async function handleApplyParticipant(db, body) {
  if (!body || typeof body !== "object")
    return fail(400, "JSON body required", "invalid_body");
  const orgName = String(body.org_name || "").trim();
  if (orgName.length < 2 || orgName.length > 120 ||
      /[\u0000-\u001f\u007f]/.test(orgName))
    return fail(422, "org_name must be 2-120 chars", "invalid_org_name");
  const type = String(body.type || "").toLowerCase();
  if (!["buyer", "dealer"].includes(type))
    return fail(422, "type must be buyer|dealer", "invalid_type");
  const region = String(body.region || "").trim();
  if (region.length < 2 || region.length > 60 ||
      /[\u0000-\u001f\u007f]/.test(region))
    return fail(422, "region must be 2-60 chars", "invalid_region");
  const email = String(body.contact_email || "").trim().toLowerCase();
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(email) ||
      email.length > 200)
    return fail(422, "contact_email must be a valid email",
      "invalid_contact_email");
  const dup = await db.prepare(
    "SELECT p.id FROM participants p " +
    "JOIN participant_applications a ON a.participant_id = p.id " +
    "WHERE a.contact_email = ? AND p.kyb_status IN ('pending','verified') " +
    "UNION SELECT id FROM users WHERE email = ? " +
    "UNION SELECT id FROM owner_users WHERE email = ?")
    .bind(email, email, email).first();
  if (dup)
    // Anti-enumeration: an anonymous caller must not learn whether
    // this contact email already has a live application (or a login).
    // Return the identical 201 shape with a fresh, unstored id and
    // create nothing; the existing application stays the one on file.
    return json({ application: { participant_id: uid("org"),
      org_name: orgName, type, region, kyb_status: "pending",
      note: "KYB review pending; trading is disabled until approved." } },
      201);
  const id = uid("org");
  const when = nowIso();
  // Gated inserts: the dup predicate is re-checked at write time so
  // concurrent applies with one email create exactly one application;
  // the loser gets the same anti-enumeration fake-201 shape.
  const noDup = "NOT EXISTS (SELECT 1 FROM participants p " +
    "JOIN participant_applications a ON a.participant_id = p.id " +
    "WHERE a.contact_email = ? AND p.kyb_status IN ('pending','verified')) " +
    "AND NOT EXISTS (SELECT 1 FROM users WHERE email = ?) " +
    "AND NOT EXISTS (SELECT 1 FROM owner_users WHERE email = ?)";
  const out = await db.batch([
    db.prepare(
      "INSERT INTO participants (id, name, role, kyb_status, region, " +
      "joined_at) SELECT ?,?,?,'pending',?,? WHERE " + noDup)
      .bind(id, orgName, type, region, when, email, email, email),
    db.prepare(
      "INSERT INTO participant_applications (participant_id, region, " +
      "contact_email, applied_at) SELECT ?,?,?,? WHERE EXISTS " +
      "(SELECT 1 FROM participants WHERE id = ?)")
      .bind(id, region, email, when, id),
    // Audit redacts the contact email; rfq_id column carries the
    // participant id for application events (no RFQ exists yet).
    auditStmtGated(db, id, "participant", id, id,
      "kyb_application_submitted",
      { org_name: orgName, type, region,
        contact_email: redactPii(email).redacted }, when,
      "EXISTS (SELECT 1 FROM participants WHERE id = ?)", [id]),
  ]);
  if (!out[0].meta || out[0].meta.changes !== 1)
    return json({ application: { participant_id: uid("org"),
      org_name: orgName, type, region, kyb_status: "pending",
      note: "KYB review pending; trading is disabled until approved." } },
      201);
  return json({ application: { participant_id: id, org_name: orgName,
    type, region, kyb_status: "pending",
    note: "KYB review pending; trading is disabled until approved." } }, 201);
}
async function handleListApplications(db) {
  const rows = (await db.prepare(
    "SELECT p.id, p.name, p.role, p.kyb_status, " +
    "COALESCE(p.region, a.region) AS region, " +
    "a.contact_email, a.applied_at AS joined_at FROM participants p " +
    "JOIN participant_applications a ON a.participant_id = p.id " +
    "WHERE p.kyb_status IN ('pending','rejected') " +
    "ORDER BY a.applied_at, p.id").all()).results;
  return json({ applications: rows.map((r) => ({
    participant_id: r.id, org_name: r.name, type: r.role,
    kyb_status: r.kyb_status, region: r.region,
    contact_email: r.contact_email, applied_at: r.joined_at })) });
}
async function handleKybDecision(db, participantId, decision,
    actor = "operator") {
  const row = await db.prepare(
    "SELECT id, name, role, kyb_status FROM participants WHERE id = ?")
    .bind(participantId).first();
  if (!row) return fail(404, "participant not found", "not_found");
  if (row.kyb_status !== "pending")
    return fail(409, "participant is " + row.kyb_status +
      "; only pending applications can be decided", "kyb_not_pending");
  const next = decision === "approve" ? "verified" : "rejected";
  const when = nowIso();
  // Approval creates the company's login in the same batch: contact
  // email from the application + a generated temporary password,
  // stored only as a PBKDF2 hash and returned ONCE in this response
  // for the owner/operator to hand over securely. The company then
  // signs in normally and rotates it via POST /api/auth/change-password.
  // An existing users row (participant or email) is never overwritten.
  let login = null;
  // Atomic claim: participant flip + decision_token in one UPDATE;
  // every later statement is gated on that token, so an
  // approve/reject race loser creates no login, writes no audit,
  // and returns no temporary password.
  const decisionToken = uid("kybdec");
  const gate = "EXISTS (SELECT 1 FROM participant_applications " +
    "WHERE participant_id = ? AND decision_token = ?)";
  const gateBinds = [participantId, decisionToken];
  const stmts = [
    db.prepare("UPDATE participants SET kyb_status = ? WHERE id = ? " +
      "AND kyb_status = 'pending'").bind(next, participantId),
    db.prepare("UPDATE participant_applications SET decided_at = ?, " +
      "decision_token = ? WHERE participant_id = ? AND EXISTS " +
      "(SELECT 1 FROM participants WHERE id = ? AND kyb_status = ?)")
      .bind(when, decisionToken, participantId, participantId, next),
  ];
  if (decision === "approve") {
    const app = await db.prepare(
      "SELECT contact_email FROM participant_applications " +
      "WHERE participant_id = ?").bind(participantId).first();
    const email = app && app.contact_email
      ? String(app.contact_email).trim().toLowerCase() : null;
    const existing = email ? await db.prepare(
      "SELECT id, email FROM users WHERE participant_id = ? " +
      "OR email = ?").bind(participantId, email).first() : null;
    if (email && !existing) {
      const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ" +
        "abcdefghijkmnpqrstuvwxyz23456789";
      const rand = crypto.getRandomValues(new Uint8Array(20));
      const tempPassword = "Tmp-" +
        [...rand].map((b) => alphabet[b % alphabet.length]).join("") +
        "!7";
      const salt = bytesToHex(
        crypto.getRandomValues(new Uint8Array(16)));
      const hash = await pbkdf2Hex(tempPassword, salt, 100000);
      stmts.push(db.prepare(
        "INSERT INTO users (id, email, participant_id, " +
        "password_hash, password_salt, iterations, is_sample, " +
        "created_at) SELECT ?,?,?,?,?,?,0,? WHERE " + gate +
        " AND NOT EXISTS (SELECT 1 FROM users " +
        "WHERE participant_id = ? OR email = ?)")
        .bind(uid("user"), email, participantId, hash, salt, 100000,
          when, ...gateBinds, participantId, email));
      login = { email, temporary_password: tempPassword,
        note: "Shown once. Hand it to the company securely; they " +
          "sign in with this email + temporary password, then " +
          "change it via POST /api/auth/change-password." };
    } else {
      login = { email: existing ? existing.email : email,
        temporary_password: null,
        note: existing
          ? "A login already exists for this company/email; its " +
            "password was not changed."
          : "No contact email on the application; no login was " +
            "created." };
    }
  }
  stmts.push(auditStmtGated(db, participantId, "participant",
    participantId, actor,
    decision === "approve" ? "kyb_approved" : "kyb_rejected",
    { org_name: row.name, type: row.role,
      login_created: !!(login && login.temporary_password) }, when,
    gate, gateBinds));
  const batchOut = await db.batch(stmts);
  if (!batchOut[0].meta || batchOut[0].meta.changes !== 1) {
    const fresh = await db.prepare(
      "SELECT kyb_status FROM participants WHERE id = ?")
      .bind(participantId).first();
    return fail(409, "participant is " +
      (fresh ? fresh.kyb_status : "gone") +
      "; only pending applications can be decided", "kyb_not_pending");
  }
  const payload = { participant: { id: row.id, name: row.name,
    role: row.role, kyb_status: next,
    verified: next === "verified" } };
  if (login) payload.login = login;
  return json(payload);
}

async function handleActivity(db, auth, url) {
  if (auth.role === "market")
    return fail(403, "market role cannot view activity", "forbidden");
  const limit = pageParam(url, "limit", 50, 1, 200);
  if (limit === null)
    return fail(422, "limit must be an integer 1-200", "invalid_limit");
  // Cursor: "created_at|id" of the last row of the previous page.
  const rawBefore = url.searchParams.get("before") || "";
  let cursor = null;
  if (rawBefore) {
    const [at, idText] = rawBefore.split("|");
    const id = Number(idText);
    if (!at || !Number.isInteger(id) || id < 1)
      return fail(422, "before must be a cursor from next_before",
        "invalid_cursor");
    cursor = { at, id };
  }
  // Visibility is partly JS-side (auditRowVisible), so LIMIT in SQL
  // alone would return short/empty pages full of invisible rival
  // events. Overfetch in cursor chunks until limit+1 visible rows
  // (the +1 proves has_more) or the raw stream is exhausted.
  const visibleRows = [];
  let scanned = 0, lastRaw = null, exhausted = false;
  while (visibleRows.length <= limit && scanned < 5000) {
    const chunk = Math.min(500, (limit + 1) * 2);
    const rows = (await db.prepare(
      "SELECT a.*, t.buyer_id AS _trade_buyer, t.dealer_id AS _trade_dealer, " +
      "r.buyer_id AS _creator, wq.dealer_id AS _winner, " +
      "t.quote_id AS _winner_quote, ap.name AS _actor_name, " +
      "cp.name AS _creator_name, wp.name AS _winner_name " +
      "FROM audit_events a JOIN rfqs r ON r.id = a.rfq_id " +
      "LEFT JOIN participants ap ON ap.id = a.actor_id " +
      "LEFT JOIN participants cp ON cp.id = r.buyer_id " +
      "LEFT JOIN trades t ON t.rfq_id = a.rfq_id " +
      "LEFT JOIN quotes wq ON wq.id = t.quote_id " +
      "LEFT JOIN participants wp ON wp.id = wq.dealer_id " +
      // Visibility identical to canSeeRfq (creator / invited /
      // quoted): an activity row must never surface metadata for an
      // RFQ whose detail would 404 (e.g. a four-eyes approver who
      // acted on someone else's RFQ).
      "WHERE (r.buyer_id = ? OR " + INVITED_EXISTS_R + " OR EXISTS " +
      "  (SELECT 1 FROM quotes q WHERE q.rfq_id = a.rfq_id " +
      "   AND q.dealer_id = ?)) " +
      "AND NOT (r.buyer_id != ? AND a.actor_id != ? " +
      "  AND a.event IN ('quote_submitted','quote_withdrawn'," +
      "'quote_resubmitted','quote_converted_to_firm','intake_confirmed'," +
      "'award_approval_requested','award_approval_approved'," +
      "'award_approval_rejected','award_approval_consumed')) " +
      (cursor ? "AND (a.created_at < ? OR (a.created_at = ? AND a.id < ?)) "
        : "") +
      "ORDER BY a.created_at DESC, a.id DESC LIMIT ?")
      .bind(auth.actor, auth.actor, auth.actor, auth.actor, auth.actor,
        ...(cursor ? [cursor.at, cursor.at, cursor.id] : []), chunk)
      .all()).results;
    if (!rows.length) { exhausted = true; break; }
    scanned += rows.length;
    lastRaw = rows[rows.length - 1];
    cursor = { at: lastRaw.created_at, id: lastRaw.id };
    for (const row of rows) {
      if (auditRowVisible(row, auth,
          row._trade_buyer ? { buyer_id: row._trade_buyer,
            dealer_id: row._trade_dealer } : null, row._creator))
        visibleRows.push(row);
      if (visibleRows.length > limit) break;
    }
    if (rows.length < chunk) { exhausted = true; break; }
  }
  const hasMore = visibleRows.length > limit || !exhausted;
  const pageRows = visibleRows.slice(0, limit);
  const nextBefore = !hasMore ? null
    : visibleRows.length > limit && pageRows.length
      ? pageRows[pageRows.length - 1].created_at + "|" +
        pageRows[pageRows.length - 1].id
      : lastRaw ? lastRaw.created_at + "|" + lastRaw.id : null;
  // Quote labels for RFQs the caller created (their quote_submitted
  // actors are anonymised to "Quote N"); one extra hardcoded query.
  const ownRfqIds = [...new Set(pageRows
    .filter((r) => r._creator === auth.actor).map((r) => r.rfq_id))];
  const labelsByRfq = {};
  if (ownRfqIds.length) {
    // Chunked under the D1 100-bind cap (page limit is 200).
    const qs = [];
    for (const chunk of chunksOf(ownRfqIds, 50)) {
      const ph = chunk.map(() => "?").join(",");
      qs.push(...(await db.prepare(
        "SELECT id, rfq_id FROM quotes WHERE rfq_id IN (" + ph + ") " +
        "ORDER BY rfq_id, rowid").bind(...chunk).all()).results);
    }
    const counters = {};
    for (const q of qs) {
      counters[q.rfq_id] = (counters[q.rfq_id] || 0) + 1;
      (labelsByRfq[q.rfq_id] ||= {})[q.id] =
        "Quote " + counters[q.rfq_id];
    }
  }
  const visible = pageRows.map((row) => auditView(row, auth,
    row._trade_buyer ? { buyer_id: row._trade_buyer,
      dealer_id: row._trade_dealer, winner_id: row._winner,
      quote_id: row._winner_quote } : null,
    { creatorId: row._creator, winnerId: row._winner,
      quoteLabels: labelsByRfq[row.rfq_id] || {},
      actorNames: { [row.actor_id]: row._actor_name,
        [row._creator]: row._creator_name,
        ...(row._winner ? { [row._winner]: row._winner_name } : {}) } }));
  return json({ activity: visible, has_more: hasMore,
    next_before: nextBefore });
}
async function handleMarketHistory(db, url) {
  const gpu = url.searchParams.get("gpu");
  if (gpu && !ALL_GPUS.includes(gpu.toUpperCase()))
    return fail(422, "gpu must be one of " + ALL_GPUS.join(", "),
      "invalid_gpu");
  const rows = (await db.prepare(
    "SELECT kind, source, metric, gpu, configuration, condition, " +
    "value_cents, is_sample, asset_type, observed_date " +
    "FROM market_observations " +
    "WHERE value_cents IS NOT NULL AND unit = 'usd_per_node' " +
    (gpu ? "AND gpu = ? " : "") +
    "ORDER BY observed_date")
    .bind(...(gpu ? [gpu.toUpperCase()] : [])).all()).results;
  const groups = new Map();
  for (const r of rows) {
    const sourceType = r.kind === "cited" ? "real"
      : r.is_sample ? "sample-settled" : "settled";
    const condition = marketCondition(r.condition);
    // Lane = metric class + configuration too: an A100 appraisal
    // (reference_value) and an A100 median ask are different lanes
    // and must never form one series or a change %.
    const metric = r.metric || (r.kind === "cited" ? "cited" : "settled_trade");
    const key = [r.observed_date, r.gpu, r.asset_type || "node",
      condition, sourceType, metric, r.configuration || ""].join("|");
    if (!groups.has(key)) groups.set(key,
      { ...r, condition, sourceType, metric, values: [] });
    groups.get(key).values.push(r.value_cents);
  }
  const series = [...groups.values()].map((g) => ({
    date: g.observed_date,
    sku: g.gpu + " " + (g.asset_type || "node") + " " + g.condition,
    gpu: g.gpu, asset_type: g.asset_type || "node",
    condition: g.condition, configuration: g.configuration,
    metric: g.metric, source: g.source || null,
    lane: g.gpu + " " + (g.asset_type || "node") + " " + g.condition +
      " · " + g.metric + (g.configuration ? " · " + g.configuration : ""),
    // Settled values suppressed below n=3 (would republish one trade).
    mark_cents: g.sourceType !== "real" && g.values.length < 3
      ? null : medianCents(g.values),
    suppressed: g.sourceType !== "real" && g.values.length < 3,
    n: g.values.length,
    source_type: g.sourceType,
    label: g.sourceType === "real" ? "Real public data"
      : g.sourceType === "settled" ? "Settled trades only"
      : "Sample settled trades only",
  })).sort((a, b) => a.date.localeCompare(b.date) ||
    a.sku.localeCompare(b.sku));
  return json({ series });
}

async function handleTradeConfirmation(db, auth, tradeId) {
  if (auth.role === "market")
    return fail(403, "market role cannot view trade confirmations",
      "forbidden");
  const trade = await db.prepare(
    TRADE_SELECT + " WHERE t.id = ?").bind(tradeId).first();
  if (!trade) return fail(404, "trade not found", "not_found");
  if (auth.actor !== trade.buyer_id && auth.actor !== trade.dealer_id)
    return fail(404, "trade not found", "not_found");
  // One batch for rfq + quote + party names + audit refs.
  const [rfqRes, quoteRes, nameRes, auditRes, receiptRes, labelRes] =
    await db.batch([
    db.prepare(RFQ_SELECT + " WHERE r.id = ?").bind(trade.rfq_id),
    db.prepare(QUOTE_SELECT + " WHERE q.id = ?").bind(trade.quote_id),
    db.prepare(
      "SELECT p.id, p.name, " +
      "COALESCE(a.contact_email, u.email) AS contact_email " +
      "FROM participants p " +
      "LEFT JOIN participant_applications a " +
      " ON a.participant_id = p.id " +
      "LEFT JOIN users u ON u.participant_id = p.id " +
      "WHERE p.id IN (?, ?)")
      .bind(trade.buyer_id, trade.dealer_id),
    db.prepare(
      "SELECT id, rfq_id, entity_type, entity_id, event, actor_id, " +
      "detail_json, created_at FROM audit_events " +
      "WHERE rfq_id = ? ORDER BY id").bind(trade.rfq_id),
    db.prepare(
      "SELECT * FROM receipts WHERE trade_id = ? AND " +
      RECEIPT_HEAD_WHERE).bind(trade.id),
    db.prepare(
      "SELECT id FROM quotes WHERE rfq_id = ? ORDER BY rowid")
      .bind(trade.rfq_id),
  ]);
  const receipt = receiptRes.results[0] || null;
  const rfq = rfqRes.results[0] || null;
  const quote = quoteRes.results[0] || null;
  const names = Object.fromEntries(
    nameRes.results.map((r) => [r.id, r.name]));
  names[trade.buyer_id] = names[trade.buyer_id] || trade.buyer_id;
  names[trade.dealer_id] = names[trade.dealer_id] || trade.dealer_id;
  // Parties learn the winner only: losing bidders' audit actors
  // stay anonymised (labelled by quote) even on the confirmation.
  const confLabels = {};
  labelRes.results.forEach((q, i) => {
    confLabels[q.id] = "Quote " + (i + 1);
  });
  const auditRows = auditRes.results
    .filter((r) => auditRowVisible(r, auth, trade,
      rfq ? rfq.buyer_id : null))
    .map((r) => {
    const v = auditView({ ...r, detail_json: "{}" }, auth, trade,
      { creatorId: rfq ? rfq.buyer_id : null,
        winnerId: quote ? quote.dealer_id : null,
        quoteLabels: confLabels, actorNames: names });
    return { id: v.id, event: v.event, actor_id: v.actor_id,
      actor_label: v.actor_label,
      anonymised_actor: v.anonymised_actor, created_at: v.created_at };
  });
  const terms = {
    grade: quote ? conditionOf(quote, "condition", "grade") : null,
    condition: quote ? conditionOf(quote, "condition", "grade") : null,
    lead_days: quote ? quote.lead_days : null,
    warranty_months: quote ? quote.warranty_months : null,
    delivery_country: rfq ? (rfq.delivery_country || "US") : null,
    delivery_region: rfq ? (rfq.delivery_region ||
      ((rfq.delivery_country || "US") === "US"
        ? rfq.delivery_state : null)) : null,
    delivery_state: rfq && (rfq.delivery_country || "US") === "US"
      ? rfq.delivery_state : null,
  };
  if (rfq) {
    terms.delivery_city = rfq.delivery_city;
    terms.delivery_street = rfq.delivery_street;
  }
  const contactById = Object.fromEntries(nameRes.results.map(
    (r) => [r.id, r.contact_email || null]));
  return json({
    confirmation: {
      confirmation_id: "conf-" + trade.id,
      trade_id: trade.id, rfq_id: trade.rfq_id,
      side: rfq ? (rfq.side || "buy") : "buy",
      parties: {
        payer: { id: trade.buyer_id, name: names[trade.buyer_id],
          contact_email: contactById[trade.buyer_id] || null },
        payee: { id: trade.dealer_id, name: names[trade.dealer_id],
          contact_email: contactById[trade.dealer_id] || null },
        creator_id: rfq ? rfq.buyer_id : null,
        winner_id: quote ? quote.dealer_id : null,
        winner_name: quote ? (quote.dealer_name || null) : null,
      },
      asset: {
        gpu: rfq ? rfq.gpu : null, quantity: trade.quantity,
        asset_type: rfq ? (rfq.asset_type || "node") : "node",
        catalog_sku: rfq ? (rfq.catalog_sku || null) : null,
        config: rfq ? { ram_gb_min: rfq.ram_gb_min ?? null,
          nic_gbps: rfq.nic_gbps ?? null, cooling: rfq.cooling || null }
          : null,
        configuration: rfq && rfq.catalog_sku ? rfq.catalog_sku
          : "8-GPU node",
        grade_minimum: rfq ? conditionOf(rfq, "condition_minimum",
          "grade_minimum") : null,
        condition_minimum: rfq ? conditionOf(rfq, "condition_minimum",
          "grade_minimum") : null,
      },
      unit_cents: trade.unit_cents, total_cents: trade.total_cents,
      platform_fee: { bps: trade.platform_fee_bps ?? 0,
        fee_cents: trade.platform_fee_cents ?? 0,
        charged_to: trade.buyer_id,
        note: "Platform fee on executed trade, charged to payer; " +
          "escrow total excludes the fee." },
      currency: "USD", terms, status: trade.status,
      dispute_frozen: !!trade.dispute_frozen,
      logistics: tradeView(trade).logistics,
      insurance: tradeView(trade).insurance,
      created_at: trade.created_at, settled_at: trade.settled_at,
      audit_refs: auditRows,
      receipt: receipt ? { ...receiptView(receipt),
        is_current: true, chain_status: "current",
        superseded_by_receipt_id: null } : null,
      sample: !!(rfq && rfq.is_sample),
      note: "Trade confirmation record (stub document, not a legal contract).",
    },
  });
}

// Receipt chain payload shared by the party and owner views. The
// immutable receipt rows are never edited; chain_status/is_current
// are derived labels (head = current, every ancestor = superseded
// by its successor) so UIs cannot mislabel a corrected original as
// live. Fee/settled state ride alongside from the trade row — they
// are not part of the hashed receipt payload.
async function receiptChainPayload(db, trade) {
  const rows = (await db.prepare(
    "SELECT * FROM receipts WHERE trade_id = ? ORDER BY issued_at, id")
    .bind(trade.id).all()).results;
  const supersededBy = new Map(rows
    .filter((r) => r.supersedes_receipt_id)
    .map((r) => [r.supersedes_receipt_id, r.id]));
  const chain = rows.map((r) => ({ ...receiptView(r),
    is_current: !supersededBy.has(r.id),
    chain_status: supersededBy.has(r.id) ? "superseded" : "current",
    superseded_by_receipt_id: supersededBy.get(r.id) || null }));
  return {
    receipt: chain.find((r) => r.is_current) || null,
    chain,
    trade: {
      trade_id: trade.id, rfq_id: trade.rfq_id,
      status: trade.status, settled: trade.status === "settled",
      created_at: trade.created_at, settled_at: trade.settled_at,
      confirmation_id: "conf-" + trade.id,
      platform_fee: { bps: trade.platform_fee_bps ?? 0,
        fee_cents: trade.platform_fee_cents ?? 0,
        charged_to: trade.buyer_id },
    },
  };
}

// Party-only receipt chain for one trade (head + superseded history).
// Market gets 403; a non-party participant (incl. a losing dealer)
// gets the same 404 as a nonexistent trade, so receipt existence,
// winner and price never leak through enumeration.
async function handleGetReceipt(db, auth, tradeId) {
  if (auth.role === "market")
    return fail(403, "market role cannot view receipts", "forbidden");
  const trade = await db.prepare(
    TRADE_SELECT + " WHERE t.id = ?").bind(tradeId).first();
  if (!trade) return fail(404, "trade not found", "not_found");
  if (auth.actor !== trade.buyer_id && auth.actor !== trade.dealer_id)
    return fail(404, "trade not found", "not_found");
  return json(await receiptChainPayload(db, trade));
}

// Owner view of one trade's receipt chain. Reachable only through
// handleOwnerApi (requireOwner: owner session, header actors never
// qualify); participants use the party endpoint above.
async function handleOwnerTradeReceipt(db, tradeId) {
  const trade = await db.prepare(
    TRADE_SELECT + " WHERE t.id = ?").bind(tradeId).first();
  if (!trade) return fail(404, "trade not found", "not_found");
  return json(await receiptChainPayload(db, trade));
}

// Correction stub (operator-only, x-admin-token): appends a correction
// receipt superseding the current head; the original stays immutable
// and readable in the chain. No approval workflow yet — the operator
// token is the gate, parties can never rewrite their own mark input.
// settled_at stays the original settlement time, so a correction does
// not refresh the rolling window.
async function handleReceiptCorrection(db, tradeId, body) {
  const trade = await db.prepare(
    TRADE_SELECT + " WHERE t.id = ?").bind(tradeId).first();
  if (!trade) return fail(404, "trade not found", "not_found");
  const head = await db.prepare(
    "SELECT * FROM receipts WHERE trade_id = ? AND " +
    RECEIPT_HEAD_WHERE).bind(tradeId).first();
  if (!head)
    return fail(409, "no settlement receipt to correct",
      "no_settlement_receipt");
  const unitCents = body && body.unit_cents;
  const quantity = body && body.quantity !== undefined
    ? body.quantity : head.quantity;
  const reason = body && typeof body.reason === "string"
    ? body.reason.trim() : "";
  if (!Number.isInteger(unitCents) || unitCents <= 0 ||
      unitCents > 1000000000000)
    return fail(422, "unit_cents must be a positive integer",
      "invalid_unit_cents");
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000)
    return fail(422, "quantity must be an integer 1-1000",
      "invalid_quantity");
  if (!reason || reason.length > 500)
    return fail(422, "reason is required (max 500 chars)",
      "invalid_reason");
  const receipt = await buildReceipt({
    tradeId, kind: "correction", supersedes: head.id, reason,
    gpu: head.gpu, assetType: head.asset_type, condition: head.condition,
    configuration: head.configuration, unitCents, quantity,
    isSample: head.is_sample, settledAt: head.settled_at,
    issuedAt: nowIso() });
  try {
    await db.batch([
      receiptInsertStmt(db, receipt),
      auditStmt(db, trade.rfq_id, "receipt", receipt.receipt_id,
        "operator", "receipt_correction",
        { trade_id: tradeId, supersedes_receipt_id: head.id,
          reason }, receipt.issued_at),
    ]);
  } catch (err) {
    if (/unique|constraint/i.test(String(err && err.message || err)))
      return fail(409, "receipt was already corrected; reload and retry",
        "state_conflict");
    throw err;
  }
  return json({ receipt: receiptView(receipt) }, 201);
}

async function handleReset(db) {
  const when = nowIso();
  const r = SAMPLE.rfq;
  const stmts = [
    // Operator-only sample reseed: receipts are immutable in normal
    // operation, so the delete trigger is dropped and recreated
    // around the wipe, in this same transaction.
    db.prepare("DROP TRIGGER IF EXISTS receipts_no_delete"),
    db.prepare("DELETE FROM receipts"),
    db.prepare(
      "CREATE TRIGGER IF NOT EXISTS receipts_no_delete " +
      "BEFORE DELETE ON receipts " +
      "BEGIN SELECT RAISE(ABORT, 'receipts are immutable'); END"),
    db.prepare("DELETE FROM sessions"),
    db.prepare("DELETE FROM owner_sessions"),
    // Agents and the immutable agent_actions hash chain are NOT
    // touched: an operator reseed must never rewrite or erase the
    // audit log. Their owner participants (and logins, below) are
    // kept too, or the surviving rows would dangle.
    db.prepare("DELETE FROM participant_exposure_limits"),
    db.prepare("DELETE FROM webhook_deliveries"),
    db.prepare("DELETE FROM webhooks"),
    db.prepare("DELETE FROM api_keys"),
    db.prepare("DELETE FROM watchlists"),
    db.prepare("DELETE FROM rfq_templates"),
    db.prepare("DELETE FROM fleet_assets"),
    db.prepare("DELETE FROM notifications"),
    db.prepare("DELETE FROM ledger_entries"),
    db.prepare("DELETE FROM trade_document_signatures"),
    db.prepare("DELETE FROM trade_documents"),
    db.prepare("DELETE FROM serial_registry"),
    db.prepare("DELETE FROM trade_inspections"),
    db.prepare("DELETE FROM award_approvals"),
    db.prepare("UPDATE risk_controls SET trading_halted = 0, " +
      "halt_reason = '', updated_by = 'system', updated_at = ?")
      .bind(when),
    db.prepare("DELETE FROM audit_events"),
    db.prepare("DELETE FROM trades"),
    db.prepare("DELETE FROM quotes"),
    db.prepare("DELETE FROM rfqs"),
    // Intake/feedback reference participants: clear them before
    // the participant wipe below or D1 foreign keys reject it.
    db.prepare("DELETE FROM intake_submissions"),
    db.prepare("DELETE FROM feedback"),
    // Non-sample companies/logins/applications do not survive a
    // reseed; the 8 Sample participants and their logins stay, as
    // do any participants who own agents / agent log entries (the
    // registry and chain above survive, so their owners must).
    db.prepare("DELETE FROM participant_applications WHERE " +
      "participant_id NOT IN ('buyer-1','buyer-2','buyer-3'," +
      "'dealer-a','dealer-b','dealer-c','dealer-d','dealer-e') " +
      "AND participant_id NOT IN " +
      "(SELECT owner_participant_id FROM agents) " +
      "AND participant_id NOT IN (SELECT owner_id FROM agent_actions)"),
    db.prepare("DELETE FROM users WHERE is_sample = 0 " +
      "AND participant_id NOT IN " +
      "(SELECT owner_participant_id FROM agents) " +
      "AND participant_id NOT IN (SELECT owner_id FROM agent_actions)"),
    db.prepare("DELETE FROM participants WHERE id NOT IN " +
      "('buyer-1','buyer-2','buyer-3','dealer-a','dealer-b'," +
      "'dealer-c','dealer-d','dealer-e') " +
      "AND id NOT IN (SELECT owner_participant_id FROM agents) " +
      "AND id NOT IN (SELECT owner_id FROM agent_actions)"),
    db.prepare("DELETE FROM idempotency_keys"),
    db.prepare("DELETE FROM policy_decisions"),
    db.prepare("DELETE FROM market_observations WHERE kind = 'settled'"),
    db.prepare(
      "INSERT INTO rfqs (id, buyer_id, side, gpu, quantity, grade_minimum, " +
      "warranty_min_months, max_lead_days, delivery_city, delivery_state, " +
      "delivery_street, status, is_sample, created_at, quote_deadline_at, " +
      "asset_type, catalog_sku) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?,?,'open',1,?,?,'node','h100-sxm5-node-8')")
      .bind(r.id, r.buyer_id, "buy", r.gpu, r.quantity, r.grade_minimum,
        r.warranty_min_months, r.max_lead_days, r.delivery_city,
        r.delivery_state, r.delivery_street, when,
        new Date(Date.parse(when) + QUOTE_DEADLINE_HOURS * 3600e3)
          .toISOString()),
  ];
  for (const q of SAMPLE.quotes) {
    stmts.push(db.prepare(
      "INSERT INTO quotes (id, rfq_id, dealer_id, unit_cents, " +
      "shipping_cents, grade, lead_days, warranty_months, status, " +
      "is_sample, created_at) VALUES (?,?,?,?,?,?,?,?,'submitted',1,?)")
      .bind(q.id, r.id, q.dealer_id, q.unit_cents, q.shipping_cents,
        q.grade, q.lead_days, q.warranty_months, when));
  }
  const sr = SAMPLE.sellRfq;
  // Sell timeline relative to reset: request opened 26h ago, bids
  // placed 25h ago, the seeded expired bid expired 2h ago, and the
  // quote deadline is still ahead — no quote predates its request.
  const sellCreated = new Date(Date.parse(when) - 26 * 3600e3)
    .toISOString();
  const sellQuoteAt = new Date(Date.parse(when) - 25 * 3600e3)
    .toISOString();
  stmts.push(db.prepare(
    "INSERT INTO rfqs (id, buyer_id, side, gpu, quantity, grade_minimum, " +
    "warranty_min_months, max_lead_days, delivery_city, delivery_state, " +
    "delivery_street, status, is_sample, created_at, quote_deadline_at, " +
    "asset_type, catalog_sku) " +
    "VALUES (?,?,?,?,?,?,?,?,?,?,?,'open',1,?,?,'node','a100-80gb-node-8')")
    .bind(sr.id, sr.buyer_id, sr.side, sr.gpu, sr.quantity,
      sr.grade_minimum, sr.warranty_min_months, sr.max_lead_days,
      sr.delivery_city, sr.delivery_state, sr.delivery_street,
      sellCreated,
      new Date(Date.parse(when) + QUOTE_DEADLINE_HOURS * 3600e3)
        .toISOString()));
  for (const q of SAMPLE.sellQuotes) {
    stmts.push(db.prepare(
      "INSERT INTO quotes (id, rfq_id, dealer_id, unit_cents, " +
      "shipping_cents, grade, lead_days, warranty_months, status, " +
      "is_sample, created_at, expires_at) " +
      "VALUES (?,?,?,?,?,?,?,?,'submitted',1,?,?)")
      .bind(q.id, sr.id, q.dealer_id, q.unit_cents, q.shipping_cents,
        q.grade, q.lead_days, q.warranty_months, sellQuoteAt,
        q.expires_offset_hours === undefined ? null
          : new Date(Date.parse(when) +
              q.expires_offset_hours * 3600e3).toISOString()));
  }
  stmts.push(auditStmt(db, r.id, "rfq", r.id, "system", "scenario_reset",
    { sample: true }, when));
  stmts.push(auditStmt(db, sr.id, "rfq", sr.id, "system", "scenario_reset",
    { sample: true, side: "sell" }, when));
  stmts.push(db.prepare(SAMPLE_RFQS_TOPUP_SQL));
  stmts.push(db.prepare(SAMPLE_QUOTES_TOPUP_SQL));
  for (const stmt of SAMPLE_DISTRIBUTION_SQL)
    stmts.push(db.prepare(stmt));
  await db.batch(stmts);
  // Sample agents + chain survived the wipe above; Sample feedback
  // was deleted with all feedback, so reseed it (same fixed ids).
  // A revoked Sample agent stays revoked (see seed header).
  await seedSampleAgentsFeedback(db);
  return json({ ok: true, rfq_id: r.id, sell_rfq_id: sr.id,
    note: "Sample scenario reseeded; cited real observations, the " +
      "agent registry and the immutable agent action log kept; " +
      "Sample agents/feedback reseeded." });
}

async function handleIntakePdf(db, env, auth, body) {
  if (auth.role === "market")
    return fail(403, "market role cannot submit intake", "forbidden");
  if (!body || typeof body !== "object")
    return fail(400, "JSON body required", "invalid_body");
  const b64raw = body.content_base64;
  if (typeof b64raw !== "string" || !b64raw.trim())
    return fail(400, "content_base64 is required", "invalid_content");
  const b64 = b64raw.replace(/\s+/g, "");
  if (b64.length > Math.ceil(PDF_MAX_BYTES * 4 / 3) + 8)
    return fail(413, "PDF exceeds 5MB", "content_too_large");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 === 1)
    return fail(422, "content_base64 is not valid base64",
      "invalid_base64");
  let bytes;
  try {
    const bin = atob(b64);
    bytes = latin1ToBytes(bin);
  } catch {
    return fail(422, "content_base64 is not valid base64",
      "invalid_base64");
  }
  if (bytes.length > PDF_MAX_BYTES)
    return fail(413, "PDF exceeds 5MB", "content_too_large");
  const head = bytesToLatin1(bytes.subarray(0, 1024));
  if (!head.includes("%PDF-"))
    return fail(422, "file is not a PDF (%PDF header missing)",
      "not_a_pdf");
  const parsed = await extractPdfText(bytes);
  const ocrRequired = !parsed.text;
  const pdf = {
    pages: parsed.pages, streams: parsed.streams,
    chars_extracted: parsed.text.length,
    method: "hardcoded-pdf-reader",
    title: parsed.title ? redactPii(parsed.title).redacted : null,
    flags: parsed.flags,
    ocr_required: ocrRequired,
    // Scanned PDFs need OCR / LLM vision later; never faked here.
    ...(ocrRequired ? { ocr_note: "No extractable text layer. " +
      "Route to OCR or LLM vision when configured; nothing was " +
      "invented from the image." } : {}),
  };
  return handleIntakeCreate(db, env, auth, {
    source_type: "pdf_text", filename: body.filename || "document.pdf",
    intent: body.intent, content_text: parsed.text,
  }, { pdf, ocrRequired });
}

// Screenshot/photo intake: image bytes live only in request memory
// and the vision call. D1 stores extracted fields, guardrails,
// hash, filename, mime and size — never the image or its base64.
async function handleIntakeImage(db, env, auth, body) {
  if (auth.role === "market")
    return fail(403, "market role cannot submit intake", "forbidden");
  // Screenshot/photo quotes are a supplier workflow: dealers bid,
  // buyers do not. Enforced server-side, not just hidden in UI.
  if (auth.role !== "dealer")
    return fail(403, "screenshot/photo intake is for dealers " +
      "(suppliers) only", "dealer_only");
  if (!body || typeof body !== "object")
    return fail(400, "JSON body required", "invalid_body");
  const raw = typeof body.content_base64 === "string"
    ? body.content_base64
    : typeof body.image_data_url === "string" ? body.image_data_url : "";
  if (!raw.trim())
    return fail(400, "content_base64 is required", "invalid_content");
  const b64 = raw.replace(/^data:[^;,]+;base64,/i, "")
    .replace(/\s+/g, "");
  if (b64.length > Math.ceil(IMAGE_MAX_BYTES * 4 / 3) + 8)
    return fail(413, "image exceeds 5MB", "content_too_large");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 === 1)
    return fail(422, "content_base64 is not valid base64",
      "invalid_base64");
  let bytes;
  try { bytes = latin1ToBytes(atob(b64)); }
  catch {
    return fail(422, "content_base64 is not valid base64",
      "invalid_base64");
  }
  if (bytes.length > IMAGE_MAX_BYTES)
    return fail(413, "image exceeds 5MB", "content_too_large");
  const mime = detectImageMime(bytes);
  if (!mime)
    return fail(422, "file is not a PNG, JPEG or WebP image " +
      "(magic bytes do not match)", "not_an_image");
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const image = { mime, size_bytes: bytes.length,
    content_hash: bytesToHex(new Uint8Array(digest)),
    data_url: "data:" + mime + ";base64," + b64 };
  return handleIntakeCreate(db, env, auth, {
    source_type: "image",
    filename: body.filename || "screenshot",
    intent: body.intent, content_text: "",
  }, { image });
}

async function handleIntakeCreate(db, env, auth, body, opts = {}) {
  if (auth.role === "market")
    return fail(403, "market role cannot submit intake", "forbidden");
  if (!body || typeof body !== "object")
    return fail(400, "JSON body required", "invalid_body");
  const sourceType = String(body.source_type || "text").toLowerCase();
  if (!INTAKE_SOURCE_TYPES.includes(sourceType))
    return fail(422, "source_type must be one of " +
      INTAKE_SOURCE_TYPES.join(", "), "invalid_source_type");
  if (sourceType === "image" && !opts.image)
    return fail(422, "image intake must use POST /api/intake/image " +
      "with content_base64", "invalid_content");
  if (sourceType === "image" && auth.role !== "dealer")
    return fail(403, "screenshot/photo intake is for dealers " +
      "(suppliers) only", "dealer_only");
  const intent = String(body.intent || "auto").toLowerCase();
  if (!["rfq", "quote", "inventory", "auto"].includes(intent))
    return fail(422, "intent must be rfq|quote|inventory|auto",
      "invalid_intent");
  const content = body.content_text;
  if (typeof content !== "string" ||
      (!content.trim() && !opts.ocrRequired && !opts.image))
    return fail(400, "content_text is required", "invalid_content");
  const maxCharsRaw = envNum(env.INTAKE_MAX_CHARS || "");
  const maxChars = Number.isInteger(maxCharsRaw) && maxCharsRaw >= 1000 &&
    maxCharsRaw <= 2000000 ? maxCharsRaw : INTAKE_MAX_CHARS;
  if (content.length > maxChars)
    return fail(413, "content_text exceeds " + maxChars + " chars",
      "content_too_large");
  const filename = typeof body.filename === "string"
    ? body.filename.replace(/[^\w.\- ]/g, "").slice(0, 120) || null : null;
  const ctrl = (content.match(/[\x00-\x08\x0e-\x1f]/g) || []).length;
  const binaryRatio = content.length ? ctrl / content.length : 0;

  // Image path: vision first (transcription + fields), then the
  // exact text guardrails on the transcription. No key / LLM error
  // = honest ocr_required needs_review, nothing invented.
  let llmUsed = false, llmError = null, llmResult = null;
  const conflicts = [];
  let visibleText = content;
  if (opts.image) {
    if (env.OPENAI_API_KEY) {
      llmResult = await llmExtractImage(env, opts.image.data_url);
      if (llmResult.error) { llmError = llmResult.error; llmResult = null; }
      else visibleText = (llmResult.visible_text || "").slice(0, maxChars);
    }
    if (!llmResult) visibleText = "";
  }
  const pii = redactPii(visibleText);
  let redacted = pii.redacted;
  const redactions = pii.redactions, pii_found = pii.pii_found;
  if (opts.image && !llmResult)
    redacted = "[Image submitted" +
      (filename ? ": " + filename : "") + " (" + opts.image.mime +
      ", " + opts.image.size_bytes + " bytes). The image itself " +
      "is not stored. " + (env.OPENAI_API_KEY
        ? "AI vision failed (" + llmError + "); a human must read " +
          "the original or the dealer must paste the text."
        : "No AI vision key is configured on this site; a human " +
          "must read the original or the dealer must paste the " +
          "text.") + "]";
  const injectionFlags = scanInjection(visibleText);
  const extraction = extractDeterministic(
    opts.image && !llmResult ? "" : redacted, sourceType, intent);
  extraction.source = "deterministic";
  const mergeLlm = (llm) => {
    llmUsed = true;
    for (const [k, rawV] of Object.entries(llm.fields || {})) {
      if (rawV === null || rawV === undefined) continue;
      // String fields pass PII redaction before storage, like text.
      const v = typeof rawV === "string"
        ? redactPii(rawV).redacted : rawV;
      if (extraction.fields.currency &&
          extraction.fields.currency !== "USD" &&
          (k === "unit_cents" || k === "shipping_cents")) continue;
      if (extraction.fields.delivery_country &&
          extraction.fields.delivery_country !== "US" &&
          k === "delivery_state") continue;
      if (extraction.fields[k] === undefined) {
        extraction.fields[k] = v;
        extraction.confidence[k] = 0.8;
      } else if (String(extraction.fields[k]) !== String(v)) {
        conflicts.push({ field: k, deterministic: extraction.fields[k],
          llm: v });
      }
    }
    if (extraction.kind === "unknown" && llm.kind)
      extraction.kind = llm.kind;
    extraction.source = conflicts.length ? "merged_conflicts" : "merged";
  };
  if (opts.image) { if (llmResult) mergeLlm(llmResult); }
  else if (env.OPENAI_API_KEY) {
    const llm = await llmExtract(env, redacted);
    if (llm.error) llmError = llm.error;
    else mergeLlm(llm);
  }
  const policies = await loadActivePolicies(db);
  const v = await validateExtraction(db, extraction,
    policyRule(policies, "price_sanity"));
  const contentHash = opts.image ? opts.image.content_hash
    : await sha256Hex(redacted);
  const dup = await db.prepare(
    "SELECT id FROM intake_submissions WHERE actor_id = ? " +
    "AND content_hash = ? ORDER BY created_at LIMIT 1")
    .bind(auth.actor, contentHash).first();

  const schemaErrors = [...(extraction.schema_errors || []),
    ...v.schemaErrors];
  if (binaryRatio > 0.02) schemaErrors.push("binary_content_detected");
  if ((sourceType === "csv" || sourceType === "excel_csv") &&
      !/[,;\t]/.test(content)) schemaErrors.push("csv_delimiter_not_found");

  const reviewFlags = [...(v.reviewFlags || [])];
  if (opts.ocrRequired || (opts.image && !llmUsed))
    reviewFlags.push("ocr_required");
  if (opts.pdf && opts.pdf.flags && opts.pdf.flags.length)
    reviewFlags.push(...opts.pdf.flags);
  const destination = detectDestination(body, extraction.fields, redacted);
  const policyDecisions = evaluatePolicies(policies, {
    confidence: v.overall,
    price_flag: v.priceSanity ? v.priceSanity.flag : null,
    destination, pii_redacted: true,
    actor_is_agent: !!auth.agent, action: "intake:create" });
  const policyReview = policyDecisions.some((d) =>
    d.decision === "human_review" || d.decision === "block");
  if (destination && policyDecisions.some((d) =>
      d.policy === "export_control_review" &&
      d.decision === "human_review"))
    reviewFlags.push("export_control_review:" + destination);
  const threshold = thresholdFromPolicies(env, policies, v.overall);
  let status = "draft";
  if (!(opts.image && !llmUsed) && (binaryRatio > 0.02 ||
      (extraction.kind === "unknown" && !extraction.fields.gpu &&
       !extraction.fields.gpu_raw &&
       !reviewFlags.includes("invalid_json") &&
       !reviewFlags.includes("invalid_toml"))))
    status = "rejected";
  else if (injectionFlags.length || v.missing.length || v.priceSanity ||
           reviewFlags.length ||
           conflicts.length || dup || schemaErrors.length ||
           policyReview || v.overall < threshold.auto)
    status = "needs_review";
  if (opts.ocrRequired || (opts.image && !llmUsed))
    status = "needs_review";

  const guardrails = {
    pii_found, redactions_applied: redactions,
    injection_flags: injectionFlags, price_sanity: v.priceSanity,
    schema_errors: schemaErrors, conflicts,
    duplicate_of: dup ? dup.id : null,
    review_flags: reviewFlags, threshold,
    policy: { versions: policyVersions(policies),
      decisions: policyDecisions },
    ...(opts.pdf ? { pdf: opts.pdf } : {}),
    ...(opts.image ? { image: { mime: opts.image.mime,
      size_bytes: opts.image.size_bytes, stored: false } } : {}),
    llm_used: llmUsed, llm_error: llmError,
    llm_vision: !!(opts.image && llmUsed),
    llm_model: env.OPENAI_API_KEY
      ? (env.OPENAI_MODEL || "gpt-4o") : null,
    stages: [...(opts.pdf ? ["hardcoded_pdf_reader"] : []),
      ...(opts.image ? ["image_magic_bytes", "llm_vision"] : []),
      "size_type_limits", "pii_redaction", "injection_scan",
      "deterministic_extraction",
      llmUsed ? "llm_extraction" : "llm_skipped_or_fallback",
      "validation_price_sanity", "confidence_questions",
      "human_confirm_required"],
  };
  const extractionOut = {
    kind: extraction.kind, fields: extraction.fields,
    confidence: { ...extraction.confidence, overall: v.overall },
    missing_fields: v.missing, questions: v.questions,
    ocr_normalized: extraction.ocr_normalized || [],
    source: extraction.source,
  };
  const id = uid("intake");
  const when = nowIso();
  const auditDetail = { source_type: sourceType, status,
    ...(opts.pdf ? { pdf_pages: opts.pdf.pages,
      pdf_chars_extracted: opts.pdf.chars_extracted,
      pdf_method: opts.pdf.method,
      ocr_required: !!opts.ocrRequired } : {}),
    ...(opts.image ? { image_mime: opts.image.mime,
      image_size_bytes: opts.image.size_bytes,
      llm_vision: !!(opts.image && llmUsed) } : {}),
    pii_types: pii_found.map((p) => p.type),
    injection_flags: injectionFlags, kind: extraction.kind };
  await db.batch([
    db.prepare(
      "INSERT INTO intake_submissions (id, actor_id, source_type, " +
      "filename, content_hash, redacted_content, status, " +
      "extraction_json, guardrails_json, created_at) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?)")
      .bind(id, auth.actor, sourceType, filename, contentHash, redacted,
        status, JSON.stringify(extractionOut), JSON.stringify(guardrails),
        when),
    auditStmt(db, id, "intake", id, auth.actor, "intake_received",
      auditDetail, when),
    auditStmt(db, id, "intake", id, "system", "intake_guardrails_applied",
      { redactions_applied: redactions, schema_errors: schemaErrors,
        price_flag: v.priceSanity ? v.priceSanity.flag : null }, when),
    policyDecisionStmt(db, "intake", id, auth, policies,
      policyDecisions, when),
  ]);
  const row = await db.prepare(
    "SELECT * FROM intake_submissions WHERE id = ?").bind(id).first();
  await logAgentAction(db, auth, { action: "intake:create",
    entity_type: "intake", entity_id: id,
    payload: { source_type: sourceType, kind: extraction.kind,
      content_hash: contentHash },
    confidence: v.overall,
    threshold_decision: status === "rejected" ? "rejected"
      : threshold.decision,
    outcome: status });
  return json(intakeView(row, { full: true }), 201);
}

async function handleIntakeList(db, auth, url) {
  if (auth.role === "market")
    return fail(403, "market role cannot view intake", "forbidden");
  const limit = pageParam(url, "limit", 50, 1, 100);
  const offset = pageOffset(url);
  if (limit === null || offset === null)
    return fail(422, "limit must be an integer 1-100, offset >= 0",
      "invalid_limit");
  const rows = (await db.prepare(
    "SELECT * FROM intake_submissions WHERE actor_id = ? " +
    "ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?")
    .bind(auth.actor, limit + 1, offset).all()).results;
  const hasMore = rows.length > limit;
  const intakes = rows.slice(0, limit).map(intakeView);
  return json({ intakes, intake: intakes,
    ...pageMeta(offset, limit, intakes.length,
      hasMore ? offset + limit + 1 : offset + rows.length) });
}

async function getOwnIntake(db, auth, id) {
  const row = await db.prepare(
    "SELECT * FROM intake_submissions WHERE id = ?").bind(id).first();
  if (!row || row.actor_id !== auth.actor) return null;
  return row;
}

async function handleIntakeConfirm(db, env, auth, id, body, opts = {}) {
  if (auth.role === "market")
    return fail(403, "market role cannot confirm intake", "forbidden");
  const row = await getOwnIntake(db, auth, id);
  if (!row) return fail(404, "intake not found", "not_found");
  const endpoint = "/api/intake/" + id + "/confirm";
  const replay = await idemLookup(db, auth.actor, opts.idemKey,
    endpoint, opts.bodyText);
  if (replay) return replay;
  if (row.status === "confirmed")
    return fail(409, "intake already confirmed", "already_confirmed");
  if (row.status === "rejected")
    return fail(422, "rejected intake cannot be confirmed",
      "intake_rejected");
  const extraction = JSON.parse(row.extraction_json || "{}");
  const overall = extraction.confidence &&
    typeof extraction.confidence.overall === "number"
    ? extraction.confidence.overall : null;
  const policies = await loadActivePolicies(db);
  const threshold = thresholdFromPolicies(env, policies, overall);
  if (auth.agent && !threshold.agent_confirm_allowed) {
    await logAgentAction(db, auth, { action: "intake:confirm",
      entity_type: "intake", entity_id: id,
      payload: { overall }, confidence: overall,
      threshold_decision: "human_review",
      outcome: "human_review_required" });
    return fail(403, "confidence " + overall + " is below the auto " +
      "threshold " + threshold.auto + "; a human must review and confirm",
      "human_review_required", { threshold });
  }
  if (auth.agent) {
    const guard = parseJsonSafe(row.guardrails_json, {});
    const flags = guard.injection_flags || [];
    if (flags.length)
      return fail(403, "injection flags present; a human must review",
        "human_review_required");
    // Agents may fill MISSING fields only; changing an extracted
    // value or the kind is a human correction.
    const exFields = extraction.fields || {};
    const overrides = body && body.fields ? Object.entries(body.fields)
      .filter(([k, v]) => exFields[k] !== undefined &&
        exFields[k] !== null && exFields[k] !== "" &&
        JSON.stringify(exFields[k]) !== JSON.stringify(v)) : [];
    if ((body && body.kind && body.kind !== extraction.kind) ||
        overrides.length)
      return fail(403, "agents cannot override extracted fields or kind; " +
        "a human must confirm corrections", "agent_cannot_override");
  }
  const guardAll = parseJsonSafe(row.guardrails_json, {});
  if (guardAll.owner_approved !== true &&
      (guardAll.injection_flags || []).length)
    return fail(403, "owner approval required for flagged intake",
      "owner_approval_required");
  // Export-control-flagged intake: a human confirm is the review,
  // but an agent must never self-confirm a flagged destination.
  if (auth.agent && guardAll.owner_approved !== true &&
      (guardAll.review_flags || []).some((f) =>
        String(f).startsWith("export_control_review")))
    return fail(403, "export-control review required; a human must " +
      "confirm this intake", "export_control_review_required");
  const fields = { ...(extraction.fields || {}),
    ...((body && body.fields) || {}) };
  if (auth.agent) delete fields.price_collar_ack;
  delete fields.items; delete fields.row_count; delete fields.gpu_raw;
  delete fields.unknown_fields;
  // Human correction wins over extraction, including clearing a
  // foreign-currency price by supplying the USD unit_cents.
  if (fields.unit_cents !== undefined &&
      body && body.fields && body.fields.unit_cents !== undefined)
    fields.currency = "USD";
  const kind = (body && body.kind) || extraction.kind;
  const when = nowIso();
  if (kind === "quote" && !fields.rfq_id)
    return fail(422, "rfq_id is required to confirm a quote",
      "missing_rfq_id", { missing_fields: ["rfq_id"] });
  if (kind === "quote" && fields.currency &&
      fields.currency !== "USD" && fields.unit_cents === undefined)
    return fail(422, "price was given in " + fields.currency +
      "; supply the USD unit_cents to confirm (never converted " +
      "silently)", "currency_review",
      { missing_fields: ["unit_cents"], currency: fields.currency,
        foreign_unit_amount: fields.foreign_unit_amount ?? null });
  if (!["quote", "rfq", "inventory"].includes(kind))
    return fail(422, "cannot confirm unknown kind; set kind rfq|quote|inventory",
      "unknown_kind");
  // Atomic claim: exactly one concurrent confirm moves draft/needs_review
  // -> confirming and creates the entity; losers get 409 and create
  // nothing. A failed creation reverts the claim so correction can retry.
  // Claim carries a token + timestamp: a crashed confirm leaves a
  // stale claim (>10 min, or a legacy claim with no timestamp) that
  // a retry can take over; the deterministic entity id below makes
  // that retry return the already-created entity, never a duplicate.
  const claimToken = uid("claim");
  const staleBefore = new Date(Date.now() - 10 * 60e3).toISOString();
  const claim = await db.prepare(
    "UPDATE intake_submissions SET status = 'confirming', " +
    "confirm_claimed_at = ?, confirm_claim_token = ? WHERE id = ? " +
    "AND (status IN ('draft','needs_review') OR " +
    "(status = 'confirming' AND (confirm_claimed_at IS NULL OR " +
    "confirm_claimed_at < ?)))")
    .bind(when, claimToken, id, staleBefore).run();
  if (!claim.meta || claim.meta.changes !== 1)
    return fail(409, "intake already confirmed or being confirmed",
      "already_confirmed");
  const revertStatus = row.status === "confirming"
    ? "needs_review" : row.status;
  const revertClaim = () => db.prepare(
    "UPDATE intake_submissions SET status = ?, " +
    "confirm_claimed_at = NULL, confirm_claim_token = NULL " +
    "WHERE id = ? AND status = 'confirming' " +
    "AND confirm_claim_token = ?")
    .bind(revertStatus, id, claimToken).run();
  const entityId = (kind === "quote" ? "quote-intake-" : "rfq-intake-") +
    (await sha256Hex(id)).slice(0, 24);

  let result, entityType;
  try {
  if (kind === "quote") {
    if (!fields.rfq_id)
      return fail(422, "rfq_id is required to confirm a quote",
        "missing_rfq_id", { missing_fields: ["rfq_id"] });
    entityType = "quote";
    const quoteBody = {
      unit_cents: fields.unit_cents,
      shipping_cents: fields.shipping_cents || 0,
      grade: fields.grade,
      condition: fields.condition || fields.grade,
      quote_type: fields.quote_type || "firm",
      lead_days: fields.lead_days ??
        fields.max_lead_days, warranty_months: fields.warranty_months,
      expires_at: fields.expires_at || null,
      price_collar_ack: fields.price_collar_ack === true,
    };
    result = await handleSubmitQuote(db, auth, fields.rfq_id, quoteBody,
      "", JSON.stringify(quoteBody), env, { entityId });
  } else if (kind === "rfq" || kind === "inventory") {
    entityType = "rfq";
    const rfqBody = {
      side: fields.side || (kind === "inventory" ? "sell" : "buy"),
      gpu: fields.gpu, quantity: fields.quantity,
      grade_minimum: fields.grade_minimum || fields.condition_minimum ||
        fields.grade || fields.condition,
      condition_minimum: fields.condition_minimum ||
        fields.grade_minimum || fields.condition || fields.grade,
      warranty_min_months: fields.warranty_min_months ??
        fields.warranty_months,
      max_lead_days: fields.max_lead_days,
      delivery_city: fields.delivery_city,
      delivery_state: fields.delivery_state,
      delivery_country: fields.delivery_country,
      delivery_region: fields.delivery_region,
      delivery_street: fields.delivery_street,
      asset_type: fields.asset_type, catalog_sku: fields.catalog_sku,
      ram_gb_min: fields.ram_gb_min, nic_gbps: fields.nic_gbps,
      cooling: fields.cooling,
      quote_deadline_at: fields.quote_deadline_at,
      invited_dealers: fields.invited_dealers,
    };
    result = await handleCreateRfq(db, auth, rfqBody, env,
      { entityId });
  } else {
    return fail(422, "cannot confirm unknown kind; set kind rfq|quote|inventory",
      "unknown_kind");
  }
  } catch (e) { await revertClaim(); throw e; }
  const payload = await result.json();
  if (result.status >= 400) {
    await revertClaim();
    return json({ ...payload, intake_id: id,
      missing_fields: extraction.missing_fields || [] },
      result.status === 503 ? 503 : 422);
  }
  const entity = payload.rfq || payload.quote;
  const confirmPayload = { intake_id: id, status: "confirmed",
    threshold, policy_versions: policyVersions(policies),
    entity_type: entityType, entity,
    note: "Created via human-confirmed intake. Award still requires " +
      "the binding acknowledgement." };
  const gate = "EXISTS (SELECT 1 FROM intake_submissions " +
    "WHERE id = ? AND status = 'confirmed' " +
    "AND confirmed_entity_id = ?)";
  const gateBinds = [id, entity.id];
  const finalizeStmts = [
    db.prepare(
      "UPDATE intake_submissions SET status = 'confirmed', " +
      "confirmed_entity_type = ?, confirmed_entity_id = ?, " +
      "confirmed_at = ?, confirm_claimed_at = NULL, " +
      "confirm_claim_token = NULL WHERE id = ? " +
      "AND status = 'confirming' AND confirm_claim_token = ?")
      .bind(entityType, entity.id, when, id, claimToken),
    auditStmtGated(db, entityType === "rfq" ? entity.id : fields.rfq_id,
      "intake", id, auth.actor, "intake_confirmed",
      { entity_type: entityType, entity_id: entity.id }, when,
      gate, gateBinds),
    policyDecisionStmtGated(db, "intake", id, auth, policies,
      evaluatePolicies(policies, { confidence: overall,
        pii_redacted: true, actor_is_agent: !!auth.agent,
        action: "intake:confirm" }), when, gate, gateBinds),
  ];
  const idem = await idemStoreStmtGated(db, auth.actor, opts.idemKey,
    endpoint, opts.bodyText, 201, confirmPayload, gate, gateBinds);
  if (idem) finalizeStmts.push(idem);
  let finalizeOut;
  try { finalizeOut = await db.batch(finalizeStmts); }
  catch (e) { await revertClaim(); throw e; }
  if (!finalizeOut[0].meta || finalizeOut[0].meta.changes !== 1) {
    await revertClaim();
    return fail(409, "intake confirm state changed concurrently; " +
      "reload and retry", "state_conflict");
  }
  await logAgentAction(db, auth, { action: "intake:confirm",
    entity_type: entityType, entity_id: entity.id,
    payload: { intake_id: id, kind }, confidence: overall,
    threshold_decision: threshold.decision, outcome: "confirmed" });
  return json(confirmPayload, 201);
}

// Feedback
const FEEDBACK_ENTITY_TYPES = ["intake", "extraction", "quote", "rfq",
  "trade", "agent_action"];
const FEEDBACK_VERDICTS = ["correct", "corrected", "wrong",
  "policy_violation"];
function redactValue(v) {
  if (typeof v === "string") return redactPii(v).redacted;
  if (Array.isArray(v)) return v.map(redactValue);
  if (v && typeof v === "object")
    return Object.fromEntries(Object.entries(v)
      .map(([k, x]) => [redactPii(k).redacted, redactValue(x)]));
  return v;
}
function feedbackView(row) {
  return { id: row.id, actor_id: row.actor_id,
    agent_uid: row.agent_uid, entity_type: row.entity_type,
    entity_id: row.entity_id, verdict: row.verdict,
    corrected_fields: JSON.parse(row.corrected_fields_json || "{}"),
    note: row.note_redacted,
    policy_tags: JSON.parse(row.policy_tags_json || "[]"),
    confidence: row.confidence, kind: row.kind,
    source_type: row.source_type, policy_version: row.policy_version,
    sample: !!row.is_sample, created_at: row.created_at };
}
async function handleCreateFeedback(db, auth, body) {
  if (auth.role === "market")
    return fail(403, "market role cannot submit feedback", "forbidden");
  if (!body || typeof body !== "object")
    return fail(400, "JSON body required", "invalid_body");
  const entityType = String(body.entity_type || "");
  const entityId = typeof body.entity_id === "string"
    ? body.entity_id : (typeof body.entity_id === "number" &&
        Number.isInteger(body.entity_id)
        ? String(body.entity_id) : "");
  const verdict = String(body.verdict || "");
  if (!FEEDBACK_ENTITY_TYPES.includes(entityType))
    return fail(422, "entity_type must be " +
      FEEDBACK_ENTITY_TYPES.join("|"), "invalid_entity_type");
  if (!entityId || entityId.length > 128 ||
      /[\u0000-\u001f\u007f]/.test(entityId))
    return fail(422, "entity_id is required (<=128 chars)",
      "invalid_entity_id");
  if (!FEEDBACK_VERDICTS.includes(verdict))
    return fail(422, "verdict must be " + FEEDBACK_VERDICTS.join("|"),
      "invalid_verdict");
  const corrected = body.corrected_fields === undefined
    ? {} : body.corrected_fields;
  if (!corrected || typeof corrected !== "object" ||
      Array.isArray(corrected))
    return fail(422, "corrected_fields must be an object",
      "invalid_corrected_fields");
  // Bounds: <=20 scalar fields, safe keys, <=4000 chars total.
  // Nested/huge values would bloat storage, break stats maps
  // (__proto__ keys), and recurse redactValue without limit.
  const correctedEntries = Object.entries(corrected);
  const scalarOk = (v) => v === null || typeof v === "boolean" ||
    (typeof v === "number" && Number.isFinite(v)) ||
    (typeof v === "string" && v.length <= 500);
  if (correctedEntries.length > 20 ||
      correctedEntries.some(([k, v]) =>
        !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(k) ||
        !(scalarOk(v) || (Array.isArray(v) && v.length <= 20 &&
          v.every(scalarOk)))) ||
      JSON.stringify(corrected).length > 4000)
    return fail(422, "corrected_fields must be <=20 scalar fields " +
      "(safe keys, values <=500 chars, <=4000 chars total)",
      "invalid_corrected_fields");
  if (verdict === "corrected" && !correctedEntries.length)
    return fail(422, "corrected verdict needs corrected_fields",
      "missing_corrections");
  const tags = body.policy_tags === undefined ? [] : body.policy_tags;
  if (!Array.isArray(tags) || tags.length > 10 ||
      tags.some((t) => typeof t !== "string" || !t.trim() ||
        t.length > 60))
    return fail(422, "policy_tags must be <=10 strings of <=60 chars",
      "invalid_policy_tags");
  if (body.note !== undefined &&
      (typeof body.note !== "string" || body.note.length > 2000))
    return fail(422, "note must be a string of <=2000 chars",
      "invalid_note");
  if (body.confidence !== undefined && body.confidence !== null &&
      (typeof body.confidence !== "number" ||
        !Number.isFinite(body.confidence) ||
        body.confidence < 0 || body.confidence > 1))
    return fail(422, "confidence must be a number 0-1",
      "invalid_confidence");
  for (const field of ["kind", "source_type"]) {
    if (body[field] !== undefined && body[field] !== null &&
        (typeof body[field] !== "string" ||
          !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(body[field])))
      return fail(422, field + " must be a slug of <=40 chars",
        "invalid_" + field);
  }

  // Resolve the entity (own/involved only where privacy applies) and
  // capture confidence/kind/source for calibration when known.
  let confidence = typeof body.confidence === "number"
    ? body.confidence : null;
  let kind = typeof body.kind === "string" ? body.kind : null;
  let sourceType = typeof body.source_type === "string"
    ? body.source_type : null;
  if (entityType === "intake" || entityType === "extraction") {
    const row = await getOwnIntake(db, auth, entityId);
    if (!row) return fail(404, "intake not found", "not_found");
    const extraction = JSON.parse(row.extraction_json || "{}");
    if (confidence === null && extraction.confidence &&
        typeof extraction.confidence.overall === "number")
      confidence = extraction.confidence.overall;
    kind = kind || extraction.kind || null;
    sourceType = sourceType || row.source_type;
  } else if (entityType === "quote") {
    // Own quote by real id, or any quote the caller is entitled to
    // see by its opaque alias (the creator's anonymised view only
    // ever shows the alias). A guessed REAL id of a rival's quote
    // must not confirm existence/identity: seeded ids encode the
    // dealer, so creator + real id is an unmasking oracle. Anything
    // else is indistinguishable from nonexistent (no ID oracle).
    let q = null;
    if (isAnonQuoteId(entityId)) {
      const rows = (await db.prepare(
        "SELECT q.id, q.rfq_id FROM quotes q " +
        "JOIN rfqs r ON r.id = q.rfq_id " +
        "WHERE q.dealer_id = ? OR r.buyer_id = ? LIMIT 5000")
        .bind(auth.actor, auth.actor).all()).results;
      q = rows.find((row) =>
        anonQuoteId(row.rfq_id, row.id) === entityId) || null;
    } else {
      q = await db.prepare(
        "SELECT q.id FROM quotes q WHERE q.id = ? AND q.dealer_id = ?")
        .bind(entityId, auth.actor).first();
    }
    if (!q) return fail(404, "quote not found", "not_found");
  } else if (entityType === "rfq") {
    const rfq = await getRfq(db, entityId);
    if (!rfq || !(await canSeeRfq(db, rfq, auth)))
      return fail(404, "RFQ not found", "not_found");
  } else if (entityType === "trade") {
    const t = await db.prepare(
      "SELECT id FROM trades WHERE id = ? " +
      "AND (buyer_id = ? OR dealer_id = ?)")
      .bind(entityId, auth.actor, auth.actor).first();
    if (!t) return fail(404, "trade not found", "not_found");
  } else if (entityType === "agent_action") {
    const a = await db.prepare(
      "SELECT id FROM agent_actions WHERE id = ? AND owner_id = ?")
      .bind(entityId, auth.actor).first();
    if (!a) return fail(404, "agent action not found", "not_found");
  }
  const policies = await loadActivePolicies(db);
  const confPol = policies.find((p) => p.name === "confidence_threshold");
  const policyVersion = confPol
    ? "confidence_threshold@v" + confPol.version : null;
  const when = nowIso();
  const info = await db.prepare(
    "INSERT INTO feedback (actor_id, agent_uid, entity_type, entity_id, " +
    "verdict, corrected_fields_json, note_redacted, policy_tags_json, " +
    "confidence, kind, source_type, policy_version, created_at) " +
    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(auth.actor, auth.agent ? auth.agent.agent_uid : null,
      entityType, entityId, verdict,
      JSON.stringify(redactValue(corrected)),
      redactPii(String(body.note || "").slice(0, 2000)).redacted,
      JSON.stringify(tags.map((t) => redactPii(t.slice(0, 60)).redacted)),
      confidence, kind, sourceType, policyVersion, when).run();
  const row = await db.prepare("SELECT * FROM feedback WHERE id = ?")
    .bind(info.meta.last_row_id).first();
  await logAgentAction(db, auth, { action: "feedback:create",
    entity_type: entityType, entity_id: entityId,
    payload: { verdict }, confidence,
    threshold_decision: "human_review", outcome: verdict });
  return json({ feedback: feedbackView(row) }, 201);
}
async function handleListFeedback(db, auth, url) {
  if (auth.role === "market")
    return fail(403, "market role cannot view feedback", "forbidden");
  const limit = pageParam(url, "limit", 50, 1, 100);
  const offset = pageOffset(url);
  if (limit === null || offset === null)
    return fail(422, "limit must be an integer 1-100, offset >= 0",
      "invalid_limit");
  const rows = (await db.prepare(
    "SELECT * FROM feedback WHERE actor_id = ? " +
    "ORDER BY id DESC LIMIT ? OFFSET ?")
    .bind(auth.actor, limit + 1, offset).all()).results;
  const hasMore = rows.length > limit;
  return json({ feedback: rows.slice(0, limit).map(feedbackView),
    ...pageMeta(offset, limit, Math.min(rows.length, limit),
      hasMore ? offset + limit + 1 : offset + rows.length) });
}
const CALIBRATION_BUCKETS = [[0, 0.5], [0.5, 0.8], [0.8, 0.9],
  [0.9, 0.95], [0.95, 1.01]];
function calibrationBuckets(rows) {
  return CALIBRATION_BUCKETS.map(([lo, hi]) => {
    const inBucket = rows.filter((r) => typeof r.confidence === "number" &&
      r.confidence >= lo && r.confidence < hi);
    const correct = inBucket.filter((r) => r.verdict === "correct").length;
    const corrected = inBucket.filter((r) =>
      r.verdict === "corrected" || r.verdict === "wrong").length;
    const rate = (n) => inBucket.length
      ? Math.round(1000 * n / inBucket.length) / 1000 : null;
    return { bucket: lo.toFixed(2) + "-" + Math.min(hi, 1).toFixed(2),
      lo, hi: Math.min(hi, 1), n: inBucket.length, correct,
      correct_rate: rate(correct),
      corrected_or_wrong: corrected,
      correction_rate: rate(corrected) };
  });
}
// Shared calibration/drift computation for the participant
// (own-only) stats endpoint and the owner (whole-company) feedback
// view: same buckets, same recommendation logic, different row
// scope. actorId null = all feedback + all intakes (owner only;
// callers enforce that gate before passing null).
async function feedbackStatsPayload(db, rows, actorId) {
  const total = rows.length;
  const rate = (n, d) => d ? Math.round(1000 * n / d) / 1000 : null;
  const byField = Object.create(null), byKind = Object.create(null),
    bySource = Object.create(null), byVerdict = Object.create(null);
  for (const r of rows) {
    byVerdict[r.verdict] = (byVerdict[r.verdict] || 0) + 1;
    const bad = r.verdict === "corrected" || r.verdict === "wrong";
    for (const [map, key] of [[byKind, r.kind || "unknown"],
                              [bySource, r.source_type || "unknown"]]) {
      map[key] = map[key] || { n: 0, corrected_or_wrong: 0 };
      map[key].n++; if (bad) map[key].corrected_or_wrong++;
    }
    for (const f of Object.keys(
        JSON.parse(r.corrected_fields_json || "{}"))) {
      byField[f] = byField[f] || { corrected: 0 };
      byField[f].corrected++;
    }
  }
  for (const v of Object.values(byField)) {
    v.total = total; v.correction_rate = rate(v.corrected, total);
  }
  for (const map of [byKind, bySource])
    for (const v of Object.values(map))
      v.correction_rate = rate(v.corrected_or_wrong, v.n);
  const calibration = calibrationBuckets(rows);
  // Drift: daily buckets of own intake confidence + feedback corrections.
  const intakes = (await (actorId
    ? db.prepare(
        "SELECT extraction_json, created_at FROM intake_submissions " +
        "WHERE actor_id = ? ORDER BY created_at").bind(actorId)
    : db.prepare(
        "SELECT extraction_json, created_at FROM intake_submissions " +
        "ORDER BY created_at")).all()).results;
  const driftMap = Object.create(null);
  for (const i of intakes) {
    const day = String(i.created_at).slice(0, 10);
    const ex = JSON.parse(i.extraction_json || "{}");
    const c = ex.confidence && typeof ex.confidence.overall === "number"
      ? ex.confidence.overall : null;
    driftMap[day] = driftMap[day] ||
      { day, intakes: 0, confidence_sum: 0, confidence_n: 0,
        feedback: 0, corrected_or_wrong: 0 };
    driftMap[day].intakes++;
    if (c !== null) {
      driftMap[day].confidence_sum += c; driftMap[day].confidence_n++;
    }
  }
  for (const r of rows) {
    const day = String(r.created_at).slice(0, 10);
    driftMap[day] = driftMap[day] ||
      { day, intakes: 0, confidence_sum: 0, confidence_n: 0,
        feedback: 0, corrected_or_wrong: 0 };
    driftMap[day].feedback++;
    if (r.verdict === "corrected" || r.verdict === "wrong")
      driftMap[day].corrected_or_wrong++;
  }
  const drift = Object.values(driftMap).sort((a, b) =>
    a.day.localeCompare(b.day)).map((d) => ({ day: d.day,
      intakes: d.intakes,
      avg_confidence: d.confidence_n
        ? Math.round(1000 * d.confidence_sum / d.confidence_n) / 1000
        : null,
      feedback: d.feedback,
      correction_rate: rate(d.corrected_or_wrong, d.feedback) }));
  // Threshold recommendation only — a human approves any policy change
  // by creating a new policy version. Never auto-tuned.
  const policies = await loadActivePolicies(db);
  const rule = policyRule(policies, "confidence_threshold") || {};
  const auto = typeof rule.auto === "number" ? rule.auto : 0.95;
  const top = calibration[calibration.length - 1];
  const near = calibration[calibration.length - 2];
  let recommendation = { action: "keep", current_auto: auto,
    reason: "insufficient calibration data to recommend a change" };
  if (top.n >= 5 && top.correct_rate !== null && top.correct_rate < 0.95)
    recommendation = { action: "raise_auto_threshold",
      current_auto: auto, suggested_auto: 0.98,
      reason: "top bucket correct_rate " + top.correct_rate +
        " (n=" + top.n + ") below 0.95; auto decisions are over-trusted" };
  else if (near.n >= 10 && near.correct_rate !== null &&
           near.correct_rate >= 0.98)
    recommendation = { action: "consider_lowering_auto_threshold",
      current_auto: auto, suggested_auto: 0.90,
      reason: "0.90-0.95 bucket correct_rate " + near.correct_rate +
        " (n=" + near.n + "); human review there may be unnecessary" };
  return { total, by_verdict: byVerdict,
    correction_rate_by_field: byField,
    correction_rate_by_kind: byKind,
    correction_rate_by_source_type: bySource,
    calibration, drift, threshold_recommendation: recommendation,
    note: "Recommendation only. Policy changes require a human " +
      "publishing a new policy version; nothing auto-tunes." };
}
async function handleFeedbackStats(db, auth) {
  if (auth.role === "market")
    return fail(403, "market role cannot view feedback stats",
      "forbidden");
  const rows = (await db.prepare(
    "SELECT * FROM feedback WHERE actor_id = ? ORDER BY id")
    .bind(auth.actor).all()).results;
  return json(await feedbackStatsPayload(db, rows, auth.actor));
}
// Owner feedback loop view: whole-company recent feedback (stored
// redacted; re-redacted on the way out so a legacy row can never
// surface raw PII) + calibration/drift over every participant.
// Owner-session gate is requireOwner in handleOwnerApi.
function ownerFeedbackView(row) {
  const view = feedbackView(row);
  return { ...view,
    actor_name: row.actor_name || null,
    actor_role: row.actor_role || null,
    corrected_fields: redactValue(view.corrected_fields),
    note: redactPii(String(view.note || "")).redacted,
    policy_tags: (view.policy_tags || [])
      .map((t) => redactPii(String(t)).redacted) };
}
async function handleOwnerFeedback(db, url) {
  const limit = ownerLimit(url, 50);
  const offset = pageOffset(url);
  if (limit === null || offset === null)
    return fail(422, "limit must be an integer 1-500, offset >= 0",
      "invalid_limit");
  const [recent, all] = await db.batch([
    db.prepare(
      "SELECT f.*, p.name AS actor_name, p.role AS actor_role " +
      "FROM feedback f LEFT JOIN participants p ON p.id = f.actor_id " +
      "ORDER BY f.id DESC LIMIT ? OFFSET ?").bind(limit, offset),
    db.prepare("SELECT * FROM feedback ORDER BY id"),
  ]);
  const stats = await feedbackStatsPayload(db, all.results, null);
  return json({ feedback: recent.results.map(ownerFeedbackView),
    total_count: stats.total,
    ...pageMeta(offset, limit, recent.results.length, stats.total),
    ...stats });
}
// Owner-session policy publish: same versioned core as the
// ADMIN_TOKEN API, plus an audit row in the same atomic batch.
// Decisions after publish load the new active version
// (loadActivePolicies), so the change takes effect immediately
// and is replayable from policy_decisions + this audit event.
async function handleOwnerPublishPolicy(db, auth, body) {
  return publishPolicyVersion(db, { actor: auth.actor, body,
    extraStmts: ({ id, name, version, status, when, rule,
        superseded }) => [
      auditStmt(db, id, "policy", id, auth.actor, "policy_published",
        { name, version, status, rule,
          superseded_version: superseded ? superseded.version : null },
        when)] });
}
async function handleFeedbackEvalExport(db, auth) {
  if (auth.role === "market")
    return fail(403, "market role cannot export feedback", "forbidden");
  const rows = (await db.prepare(
    "SELECT * FROM feedback WHERE actor_id = ? AND verdict IN " +
    "('corrected','wrong') AND entity_type IN ('intake','extraction') " +
    "ORDER BY id").bind(auth.actor).all()).results;
  const cases = [];
  for (const r of rows) {
    const intake = await getOwnIntake(db, auth, r.entity_id);
    if (!intake) continue;
    const extraction = JSON.parse(intake.extraction_json || "{}");
    const corrected = JSON.parse(r.corrected_fields_json || "{}");
    cases.push({ id: "feedback-" + r.id, category: intake.source_type,
      source_type: intake.source_type, intent: "auto",
      actor: { role: auth.role, actor: auth.actor },
      input: intake.redacted_content,
      expected: { kind: extraction.kind || "unknown",
        fields: { ...(extraction.fields || {}), ...corrected },
        missing_fields: [], guardrails: {} } });
  }
  return json({ version: 1,
    note: "Eval cases exported from human corrections. Input is the " +
      "redacted intake text only; review before committing to " +
      "evals/intake_cases.json.",
    cases });
}

// Four-eyes + risk API
// Large-award gate shared by the award path and the explicit
// approval-request endpoint. Returns {approval} when an approved,
// unexpired approval exists; otherwise creates/reuses a pending
// approval and returns {error} (409) describing it. The designated
// approver is a verified participant other than the creator, the
// winning bidder, and any invited/actual bidder on the RFQ (a rival
// approver would learn the winning total pre-award and could
// withdraw/resubmit to undercut it); without one, the owner queue
// decides. approvalView withholds creator/approver ids and the
// total from participant viewers, so blindness is preserved.
async function fourEyesGate(db, env, auth, rfq, quote, totalCents,
    approverIdRaw) {
  const cfg = riskConfig(env);
  const when = nowIso();
  await db.prepare(
    "UPDATE award_approvals SET status = 'expired' WHERE rfq_id = ? " +
    "AND quote_id = ? AND status IN ('pending','approved') " +
    "AND expires_at <= ?").bind(rfq.id, quote.id, when).run();
  let approved = await db.prepare(
    "SELECT * FROM award_approvals WHERE rfq_id = ? AND quote_id = ? " +
    "AND status = 'approved' AND total_cents = ? AND expires_at > ?")
    .bind(rfq.id, quote.id, totalCents, when).first();
  // Approvals created before the bidder-approver ban (or whose
  // approver has since quoted) must not bind: expire, never reuse.
  const approverIsBidder = async (row) => !!(row && row.approver_id &&
    (isInvited(rfq, row.approver_id) ||
     await hasQuoted(db, rfq.id, row.approver_id)));
  if (await approverIsBidder(approved)) {
    await db.prepare(
      "UPDATE award_approvals SET status = 'expired' WHERE id = ? " +
      "AND status = 'approved'").bind(approved.id).run();
    approved = null;
  }
  if (approved) return { approval: approved };
  let approverId = null;
  if (approverIdRaw !== undefined && approverIdRaw !== null &&
      approverIdRaw !== "") {
    approverId = String(approverIdRaw);
    // One generic error for every ineligible approver: distinguishing
    // "is the winning bidder" would let the creator probe approver
    // ids to unmask the anonymised quote pre-award.
    const invalidApprover = () => ({ error: fail(422,
      "approver_id must be an eligible verified participant other " +
      "than the parties to this award", "invalid_approver") });
    if (approverId === auth.actor || approverId === quote.dealer_id)
      return invalidApprover();
    const p = await db.prepare(
      "SELECT id, kyb_status FROM participants WHERE id = ?")
      .bind(approverId).first();
    if (!p || p.kyb_status !== "verified")
      return invalidApprover();
    // A bidder (invited, or already quoted via a legacy row) can
    // never approve: the approval view carries the winning total,
    // so a rival approver could undercut it before the award binds.
    // Invited status is already known to the creator who set the
    // list, so this reveals nothing about who actually quoted.
    if (isInvited(rfq, approverId) ||
        await hasQuoted(db, rfq.id, approverId))
      return invalidApprover();
  }
  let pending = await db.prepare(
    "SELECT * FROM award_approvals WHERE rfq_id = ? AND quote_id = ? " +
    "AND status = 'pending'").bind(rfq.id, quote.id).first();
  if (pending && (pending.total_cents !== totalCents ||
      (approverId && pending.approver_id !== approverId) ||
      await approverIsBidder(pending))) {
    // Terms changed since the request: supersede, never silently reuse.
    await db.prepare(
      "UPDATE award_approvals SET status = 'expired' WHERE id = ? " +
      "AND status = 'pending'").bind(pending.id).run();
    pending = null;
  }
  if (!pending) {
    pending = { id: uid("approval"), rfq_id: rfq.id,
      quote_id: quote.id, requested_by: auth.actor,
      approver_id: approverId, total_cents: totalCents,
      threshold_cents: cfg.four_eyes_threshold_cents,
      status: "pending", decided_by: null, decided_at: null,
      trade_id: null, created_at: when,
      expires_at: new Date(Date.now() + 72 * 3600e3).toISOString() };
    try {
    await db.batch([
      db.prepare(
        "INSERT INTO award_approvals (id, rfq_id, quote_id, " +
        "requested_by, approver_id, total_cents, threshold_cents, " +
        "status, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .bind(pending.id, pending.rfq_id, pending.quote_id,
          pending.requested_by, pending.approver_id,
          pending.total_cents, pending.threshold_cents, "pending",
          pending.created_at, pending.expires_at),
      auditStmt(db, rfq.id, "award_approval", pending.id, auth.actor,
        "award_approval_requested",
        { approval_id: pending.id, quote_id: quote.id,
          approver_id: approverId, total_cents: totalCents,
          threshold_cents: cfg.four_eyes_threshold_cents }, when),
    ]);
    } catch (err) {
      // Concurrent request won the partial-unique index: reuse its
      // pending approval instead of surfacing a 500.
      if (!/unique|constraint/i.test(String(err && err.message || err)))
        throw err;
      const winner = await db.prepare(
        "SELECT * FROM award_approvals WHERE rfq_id = ? AND quote_id = ? " +
        "AND status = 'pending'").bind(rfq.id, quote.id).first();
      if (!winner) throw err;
      pending = winner;
    }
  }
  return { error: fail(409, "four-eyes approval required: the award " +
    "total is above the " + cfg.four_eyes_threshold_cents +
    "-cent threshold. A second approver (" +
    (pending.approver_id ? "designated participant" : "company owner") +
    ") must approve before this award can bind; approval " +
    pending.id + " is pending.", "four_eyes_approval_required",
    { approval: approvalView(pending, auth.actor),
      threshold_cents: cfg.four_eyes_threshold_cents }) };
}
// Explicit pre-request: creator asks for approval before awarding.
async function handleRequestApproval(db, env, auth, rfqId, body) {
  if (auth.role === "market")
    return fail(403, "market role cannot request approvals", "forbidden");
  const halted = await haltFail(db);
  if (halted) return halted;
  const rfq = await getRfq(db, rfqId);
  if (!rfq || !(await canSeeRfq(db, rfq, auth)))
    return fail(404, "RFQ not found", "not_found");
  if (rfq.buyer_id !== auth.actor)
    return fail(403, "only the RFQ creator can request award approval",
      "forbidden");
  if (rfq.status !== "open")
    return fail(409, "RFQ is " + rfq.status, "already_awarded");
  const quote = await resolveQuoteForAward(db, rfqId,
    body && body.quote_id);
  if (!quote) return fail(404, "quote not found on this RFQ", "not_found");
  if (quote.status !== "submitted")
    return fail(409, "quote is " + quote.status +
      " and cannot be awarded", "quote_not_live");
  if (quote.quote_type === "indicative")
    return fail(422, "indicative quotes are price indications only " +
      "and cannot be awarded; the bidder must convert it to a firm " +
      "quote first", "indicative_not_awardable");
  const view = quoteView(rfq, quote);
  if (!view.compliant)
    return fail(422, "quote is non-compliant and cannot win",
      "non_compliant_quote", { reasons: view.reasons });
  const cfg = riskConfig(env);
  if (view.landed_total_cents <= cfg.four_eyes_threshold_cents)
    return fail(422, "award total is at or below the four-eyes " +
      "threshold; no second approval is required",
      "approval_not_required",
      { threshold_cents: cfg.four_eyes_threshold_cents });
  const gate = await fourEyesGate(db, env, auth, rfq, quote,
    view.landed_total_cents, body && body.approver_id);
  if (gate.approval)
    return json({ approval: approvalView(gate.approval, auth.actor),
      note: "Already approved; award can bind." });
  // The gate's 409 carries the pending approval; surface it as 201
  // for the explicit request endpoint.
  const payload = await gate.error.json();
  if (payload.code !== "four_eyes_approval_required")
    return json(payload, gate.error.status);
  return json({ approval: payload.approval,
    threshold_cents: payload.threshold_cents,
    note: "Second approver must approve before the award can bind." },
    201);
}
async function decideApproval(db, approvalId, decision, deciderId,
    deciderKind) {
  const row = await db.prepare(
    "SELECT * FROM award_approvals WHERE id = ?")
    .bind(approvalId).first();
  if (!row) return fail(404, "approval not found", "not_found");
  if (deciderKind === "participant" && row.approver_id !== deciderId)
    return fail(404, "approval not found", "not_found");
  if (deciderKind === "participant" && row.status === "pending") {
    // A bidder approver (pre-ban row, or quoted since designation)
    // must not decide an award whose total they can see.
    const rfq = await getRfq(db, row.rfq_id);
    if (rfq && (isInvited(rfq, deciderId) ||
        await hasQuoted(db, row.rfq_id, deciderId))) {
      await db.prepare(
        "UPDATE award_approvals SET status = 'expired' WHERE id = ? " +
        "AND status = 'pending'").bind(row.id).run();
      return fail(403, "a bidder on this RFQ cannot approve its " +
        "award; the creator must request a new approval",
        "approver_is_bidder");
    }
  }
  const when = nowIso();
  if (row.status === "pending" && row.expires_at <= when) {
    await db.prepare(
      "UPDATE award_approvals SET status = 'expired' WHERE id = ? " +
      "AND status = 'pending' AND expires_at <= ?")
      .bind(row.id, when).run();
    return fail(409, "approval request has expired; the creator " +
      "must request a new one", "approval_expired");
  }
  if (row.status !== "pending")
    return fail(409, "approval is already " + row.status,
      "approval_decided");
  const status = decision === "approve" ? "approved" : "rejected";
  // Decision + audit in one batch; expiry is in the UPDATE predicate
  // so a decision landing after expiry cannot bind, and the audit
  // row is gated on this batch's decision actually landing.
  const out = await db.batch([
    db.prepare(
      "UPDATE award_approvals SET status = ?, decided_by = ?, " +
      "decided_at = ? WHERE id = ? AND status = 'pending' " +
      "AND expires_at > ?")
      .bind(status, deciderId, when, row.id, when),
    auditStmtGated(db, row.rfq_id, "award_approval", row.id, deciderId,
      decision === "approve" ? "award_approval_approved"
        : "award_approval_rejected",
      { approval_id: row.id, quote_id: row.quote_id,
        requested_by: row.requested_by, approver_kind: deciderKind,
        total_cents: row.total_cents }, when,
      "EXISTS (SELECT 1 FROM award_approvals WHERE id = ? " +
      "AND status = ? AND decided_by = ? AND decided_at = ?)",
      [row.id, status, deciderId, when]),
  ]);
  if (!out[0].meta || out[0].meta.changes !== 1)
    return fail(409, "approval was decided concurrently or expired",
      "approval_decided");
  const fresh = await db.prepare(
    "SELECT * FROM award_approvals WHERE id = ?").bind(row.id).first();
  return json({ approval: approvalView(fresh,
    deciderKind === "owner" ? true : deciderId) });
}
async function handleListApprovals(db, auth, url) {
  if (auth.role === "market" || !auth.actor)
    return fail(403, "login required", "forbidden");
  const limit = url ? pageParam(url, "limit", 100, 1, 500) : 100;
  const offset = url ? pageOffset(url) : 0;
  if (limit === null || offset === null)
    return fail(422, "limit must be an integer 1-500, offset >= 0",
      "invalid_limit");
  const rows = (await db.prepare(
    "SELECT * FROM award_approvals WHERE requested_by = ? " +
    "OR approver_id = ? ORDER BY created_at DESC, id DESC " +
    "LIMIT ? OFFSET ?")
    .bind(auth.actor, auth.actor, limit + 1, offset).all()).results;
  const hasMore = rows.length > limit;
  return json({ approvals: rows.slice(0, limit).map((r) =>
      approvalView(r, auth.actor)),
    ...pageMeta(offset, limit, Math.min(rows.length, limit),
      hasMore ? offset + limit + 1 : offset + rows.length) });
}
async function handleRiskStatus(db, env) {
  const risk = await riskControls(db);
  return json({ trading_halted: risk.trading_halted,
    halt_reason: risk.halt_reason,
    halt_updated_at: risk.halt_updated_at,
    config: riskConfig(env) });
}
async function handleRiskMe(db, env, auth) {
  if (auth.role === "market" || !auth.actor)
    return fail(403, "login required", "forbidden");
  const risk = await riskControls(db);
  const check = await exposureCheck(db, env, auth.actor, 0);
  return json({ trading_halted: risk.trading_halted,
    halt_reason: risk.halt_reason, config: riskConfig(env),
    exposure: { participant_id: auth.actor,
      open_exposure_cents: check.exposure_cents,
      limit_cents: check.limit_cents,
      headroom_cents: check.headroom_cents,
      ...(await exposureSplit(db, auth.actor)) } });
}

// Owner dashboard
// Company owner/controller surface (/api/owner/*), served to the
// separate owner dashboard site (owner/, wrangler.owner.jsonc). The
// owner sees the whole company — every request, quote, trade, ledger
// account, audit event, notification, policy and intake — because
// operating the venue (KYB decisions, stuck settlements, fee/escrow
// reconciliation, price-mark integrity, abuse) is impossible blind.
// Write powers are control-room only: KYB and intake approve/reject,
// intake field edit, dispute freeze/resolve, serial release, trading
// halt/resume, exposure limits, four-eyes decisions, agent revoke
// and policy-version publishing (Agents & feedback). The owner cannot
// award, quote, or move settlement; trading stays with the parties.
// Buyer/dealer
// sessions get 403, no session 401, header actors never qualify.
async function requireOwner(request, db) {
  const auth = await sessionAuth(request, db);
  if (!auth) return withDeadCookieCleared(request,
    fail(401, "owner login required", "unauthorized"));
  if (auth instanceof Response)
    return withDeadCookieCleared(request, auth);
  if (auth.role !== "owner")
    return fail(403, "owner account required", "owner_required");
  return auth;
}
function ownerLimit(url, fallback = 100) {
  return pageParam(url, "limit", fallback, 1, 500);
}
// Offset paging for list endpoints: ?offset=N (strict digits).
// Responses add has_more/next_offset so rows past the limit are
// reachable instead of silently truncated.
function pageOffset(url) {
  return pageParam(url, "offset", 0, 0, 1000000);
}
function pageMeta(offset, limit, returned, total) {
  const hasMore = total !== undefined && total !== null
    ? offset + returned < total : returned === limit;
  return { offset, has_more: hasMore,
    next_offset: hasMore ? offset + returned : null };
}
// A trade is Sample if its RFQ is seeded Sample OR either party is a
// Sample login — QA trades posted by sample accounts on fresh RFQs
// must not inflate "real" GMV/fees/escrow. KYB-approved companies
// have is_sample=0 logins, so real trades are never misclassified.
// `alias` is the trades table alias in the calling query.
function sampleTradeExpr(alias) {
  return "(EXISTS (SELECT 1 FROM rfqs _r WHERE _r.id = " + alias +
    ".rfq_id AND _r.is_sample = 1) OR EXISTS (SELECT 1 FROM users _u " +
    "WHERE _u.participant_id IN (" + alias + ".buyer_id, " + alias +
    ".dealer_id) AND _u.is_sample = 1))";
}
async function handleOwnerOverview(db, env) {
  const sampleTrade = sampleTradeExpr("trades");
  const escrowPh = ESCROW_STATUSES.map(() => "?").join(",");
  const [kpi, rfqStatus, quoteStatus, tradeStatus, partStatus,
    intakeStatus, notifStatus, recent] = await db.batch([
    db.prepare(
      "SELECT (SELECT COUNT(*) FROM rfqs) AS rfqs, " +
      "(SELECT COUNT(*) FROM rfqs WHERE status = 'open') AS rfqs_open, " +
      "(SELECT COUNT(*) FROM rfqs WHERE status = 'open' AND " +
      " quote_deadline_at IS NOT NULL AND quote_deadline_at <= ?) " +
      " AS rfqs_deadline_passed, " +
      "(SELECT COUNT(*) FROM quotes) AS quotes, " +
      "(SELECT COUNT(*) FROM trades) AS trades, " +
      "(SELECT COALESCE(SUM(total_cents),0) FROM trades " +
      " WHERE status != 'cancelled') AS gmv_cents, " +
      "(SELECT COALESCE(SUM(total_cents),0) FROM trades " +
      " WHERE status = 'settled') AS settled_gmv_cents, " +
      "(SELECT COALESCE(SUM(platform_fee_cents),0) FROM trades " +
      " WHERE status != 'cancelled') AS fees_cents, " +
      // Real (non-Sample) vs Sample split: headline money must not
      // silently be demo/QA volume.
      "(SELECT COALESCE(SUM(total_cents),0) FROM trades " +
      " WHERE status != 'cancelled' AND NOT " + sampleTrade +
      ") AS gmv_real_cents, " +
      "(SELECT COALESCE(SUM(total_cents),0) FROM trades " +
      " WHERE status != 'cancelled' AND " + sampleTrade +
      ") AS gmv_sample_cents, " +
      "(SELECT COALESCE(SUM(total_cents),0) FROM trades " +
      " WHERE status = 'settled' AND NOT " + sampleTrade +
      ") AS settled_gmv_real_cents, " +
      "(SELECT COALESCE(SUM(total_cents),0) FROM trades " +
      " WHERE status = 'settled' AND " + sampleTrade +
      ") AS settled_gmv_sample_cents, " +
      "(SELECT COALESCE(SUM(platform_fee_cents),0) FROM trades " +
      " WHERE status != 'cancelled' AND NOT " + sampleTrade +
      ") AS fees_real_cents, " +
      "(SELECT COALESCE(SUM(platform_fee_cents),0) FROM trades " +
      " WHERE status != 'cancelled' AND " + sampleTrade +
      ") AS fees_sample_cents, " +
      "(SELECT COUNT(*) FROM trades WHERE NOT " + sampleTrade +
      ") AS trades_real, " +
      "(SELECT COUNT(*) FROM trades WHERE " + sampleTrade +
      ") AS trades_sample, " +
      "(SELECT COUNT(*) FROM participants) AS participants, " +
      "(SELECT COUNT(*) FROM participants WHERE role = 'buyer' " +
      " AND kyb_status = 'verified') AS buyers, " +
      "(SELECT COUNT(*) FROM participants WHERE role = 'dealer' " +
      " AND kyb_status = 'verified') AS dealers, " +
      "(SELECT COUNT(*) FROM participants " +
      " WHERE kyb_status = 'pending') AS kyb_pending, " +
      "(SELECT COUNT(*) FROM market_observations " +
      " WHERE kind = 'cited') AS cited_observations, " +
      "(SELECT COUNT(*) FROM audit_events) AS audit_events, " +
      "(SELECT COUNT(*) FROM agents WHERE status = 'active') " +
      " AS agents_active, " +
      "(SELECT COUNT(*) FROM trades WHERE dispute_frozen = 1) " +
      " AS trades_dispute_frozen, " +
      "(SELECT COUNT(*) FROM trade_documents) AS trade_documents, " +
      "(SELECT COUNT(*) FROM serial_registry WHERE status = 'active') " +
      " AS serials_active, " +
      "(SELECT COUNT(*) FROM watchlists WHERE status = 'active') " +
      " AS watchlists_active, " +
      "(SELECT COUNT(*) FROM fleet_assets) AS fleet_assets, " +
      "(SELECT COUNT(*) FROM webhook_deliveries " +
      " WHERE status = 'pending') AS webhook_deliveries_pending, " +
      "(SELECT COUNT(*) FROM intake_submissions WHERE status='needs_review') AS intake_needs_review, " +
      "(SELECT COUNT(*) FROM quotes WHERE collar_status IN ('above','below')) AS collar_flagged, " +
      "(SELECT COUNT(*) FROM quotes WHERE collar_status IS NULL) AS collar_not_checked, " +
      "(SELECT COUNT(*) FROM quotes WHERE collar_status='no_reference') AS collar_no_reference, " +
      "(SELECT COUNT(*) FROM quotes WHERE collar_status='within') AS collar_within, " +
      // Checked = a cited reference existed and the quote was judged;
      // unchecked = no_reference or never stamped. "0 flagged" must
      // never imply every quote was checked.
      "(SELECT COUNT(*) FROM quotes WHERE collar_status IN " +
      "('within','above','below')) AS collar_checked, " +
      "(SELECT COUNT(*) FROM quotes WHERE collar_status IS NULL OR " +
      "collar_status='no_reference') AS collar_unchecked, " +
      "(SELECT COUNT(*) FROM trades WHERE status IN ('disputed','inspection_failed')) AS trades_attention, " +
      "(SELECT COUNT(*) FROM notifications WHERE status='failed') AS notifications_failed, " +
      "(SELECT COUNT(*) FROM award_approvals WHERE status='pending' AND expires_at > ?) AS approvals_pending_live, " +
      "(SELECT COALESCE(SUM(total_cents),0) FROM trades " +
      " WHERE status IN (" + escrowPh + ") AND NOT " + sampleTrade +
      ") AS escrow_real_cents, " +
      "(SELECT COALESCE(SUM(total_cents),0) FROM trades " +
      " WHERE status IN (" + escrowPh + ") AND " + sampleTrade +
      ") AS escrow_sample_cents")
      .bind(nowIso(), nowIso(), ...ESCROW_STATUSES,
        ...ESCROW_STATUSES),
    db.prepare("SELECT side, status, COUNT(*) AS n FROM rfqs " +
      "GROUP BY side, status ORDER BY side, status"),
    db.prepare("SELECT status, COUNT(*) AS n FROM quotes " +
      "GROUP BY status ORDER BY status"),
    db.prepare("SELECT status, COUNT(*) AS n, " +
      "COALESCE(SUM(total_cents),0) AS total_cents, " +
      "COALESCE(SUM(platform_fee_cents),0) AS fees_cents " +
      "FROM trades GROUP BY status ORDER BY status"),
    db.prepare("SELECT role, kyb_status, COUNT(*) AS n " +
      "FROM participants GROUP BY role, kyb_status " +
      "ORDER BY role, kyb_status"),
    db.prepare("SELECT status, COUNT(*) AS n FROM intake_submissions " +
      "GROUP BY status ORDER BY status"),
    db.prepare("SELECT channel, status, COUNT(*) AS n " +
      "FROM notifications GROUP BY channel, status " +
      "ORDER BY channel, status"),
    db.prepare("SELECT a.id, a.rfq_id, a.entity_type, a.entity_id, " +
      "a.actor_id, p.name AS actor_name, p.role AS actor_role, " +
      "a.event, a.detail_json, " +
      "a.created_at FROM audit_events a " +
      "LEFT JOIN participants p ON p.id = a.actor_id " +
      "ORDER BY a.created_at DESC, a.id DESC LIMIT 15"),
  ]);
  const rec = await reconciliation(db);
  return json({
    kpis: kpi.results[0],
    rfqs_by_side_status: rfqStatus.results,
    quotes_by_status: quoteStatus.results,
    settlement_pipeline: tradeStatus.results,
    participants_by_role_kyb: partStatus.results,
    intake_by_status: intakeStatus.results,
    notifications_by_channel_status: notifStatus.results,
    reconciliation: rec,
    platform_fee_bps: platformFeeBps(env),
    risk: { ...(await riskControls(db)), config: riskConfig(env),
      pending_approvals: (await db.prepare(
        "SELECT COUNT(*) AS n FROM award_approvals " +
        "WHERE status = 'pending' AND expires_at > ?").bind(nowIso()).first()).n },
    recent_activity: recent.results.map((r) => ({
      id: r.id, rfq_id: r.rfq_id, entity_type: r.entity_type,
      entity_id: r.entity_id, actor_id: r.actor_id,
      actor_name: r.actor_name || (r.actor_id === "system"
        ? "System" : r.actor_id),
      actor_role: r.actor_role ||
        (r.actor_id === "system" ? "system"
          : r.actor_id === "owner-1" ? "owner" : null),
      event: r.event,
      detail: parseJsonSafe(r.detail_json, {}),
      created_at: r.created_at })),
  });
}
async function handleOwnerRfqs(db, url) {
  const limit = ownerLimit(url);
  const offset = pageOffset(url);
  if (limit === null || offset === null)
    return fail(422, "limit must be an integer 1-500, offset >= 0",
      "invalid_limit");
  const partRows = (await db.prepare(
    "SELECT id, name, role FROM participants").all()).results;
  const partById = Object.fromEntries(partRows.map((p) => [p.id, p]));
  const rows = (await db.prepare(
    "SELECT r.*, p.name AS buyer_name, " +
    "(SELECT COUNT(*) FROM quotes q WHERE q.rfq_id = r.id) " +
    "AS quote_count FROM rfqs r " +
    "JOIN participants p ON p.id = r.buyer_id " +
    "ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?")
    .bind(limit, offset).all()).results;
  const total = (await db.prepare(
    "SELECT COUNT(*) AS n FROM rfqs").first()).n;
  return json({ total_count: total,
    ...pageMeta(offset, limit, rows.length, total),
    rfqs: rows.map((r) => {
    const view = rfqView(r, { actor: r.buyer_id });
    view.invited_participants = (view.invited_dealers || []).map((id) => ({
      id, name: (partById[id] || {}).name || id,
      role: (partById[id] || {}).role || null }));
    return { ...view, quote_count: r.quote_count };
  }) });
}
async function handleOwnerQuotes(db, url) {
  const limit = ownerLimit(url, 200);
  const offset = pageOffset(url);
  if (limit === null || offset === null)
    return fail(422, "limit must be an integer 1-500, offset >= 0",
      "invalid_limit");
  const rows = (await db.prepare(
    "SELECT q.*, p.name AS dealer_name, p.role AS dealer_role, " +
    "cp.role AS _creator_role, r.status AS _rfq_status, r.gpu AS _gpu, " +
    "r.quantity AS _quantity, r.grade_minimum AS _grade_minimum, " +
    "r.condition_minimum AS _condition_minimum, " +
    "r.max_lead_days AS _max_lead_days, " +
    "r.warranty_min_months AS _warranty_min_months, " +
    "r.side AS _side, r.buyer_id AS _creator_id, r.asset_type AS _asset_type FROM quotes q " +
    "JOIN participants p ON p.id = q.dealer_id " +
    "JOIN rfqs r ON r.id = q.rfq_id " +
    "JOIN participants cp ON cp.id = r.buyer_id " +
    "ORDER BY q.created_at DESC, q.id DESC LIMIT ? OFFSET ?")
    .bind(limit, offset).all()).results;
  const total = (await db.prepare(
    "SELECT COUNT(*) AS n FROM quotes").first()).n;
  return json({ total_count: total,
    ...pageMeta(offset, limit, rows.length, total),
    quotes: rows.map((q) => ({
    // Owner sees all identities, pre- and post-award.
    ...quoteView({ quantity: q._quantity, status: q._rfq_status,
      grade_minimum: q._grade_minimum,
      condition_minimum: q._condition_minimum,
      max_lead_days: q._max_lead_days,
      warranty_min_months: q._warranty_min_months }, q,
      { revealIdentity: true }),
    gpu: q._gpu, side: q._side, creator_id: q._creator_id,
    creator_role: q._creator_role, rfq_status: q._rfq_status,
    quantity: q._quantity, asset_type: q._asset_type,
  })) });
}
async function handleOwnerTrades(db, url) {
  const limit = ownerLimit(url);
  const offset = pageOffset(url);
  if (limit === null || offset === null)
    return fail(422, "limit must be an integer 1-500, offset >= 0",
      "invalid_limit");
  const rows = (await db.prepare(
    "SELECT t.*, d.name AS dealer_name, b.name AS buyer_name, " +
    "wq.dealer_id AS winner_id, wp.name AS winner_name, " +
    "r.gpu, r.side, r.is_sample AS rfq_is_sample, " +
    "ub.is_sample AS buyer_is_sample, " +
    "ud.is_sample AS dealer_is_sample FROM trades t " +
    "JOIN participants d ON d.id = t.dealer_id " +
    "JOIN participants b ON b.id = t.buyer_id " +
    "LEFT JOIN quotes wq ON wq.id = t.quote_id " +
    "LEFT JOIN participants wp ON wp.id = wq.dealer_id " +
    "LEFT JOIN users ub ON ub.participant_id = t.buyer_id " +
    "LEFT JOIN users ud ON ud.participant_id = t.dealer_id " +
    "JOIN rfqs r ON r.id = t.rfq_id " +
    "ORDER BY t.created_at DESC, t.id DESC LIMIT ? OFFSET ?")
    .bind(limit, offset).all()).results;
  const total = (await db.prepare(
    "SELECT COUNT(*) AS n FROM trades").first()).n;
  return json({ total_count: total,
    ...pageMeta(offset, limit, rows.length, total),
    trades: rows.map((t) => ({
    ...tradeView(t), buyer_name: t.buyer_name, gpu: t.gpu,
    side: t.side })) });
}
async function handleOwnerParticipants(db) {
  const sample = sampleTradeExpr("t");
  const openTrade = "FROM trades t WHERE t.status NOT IN " +
    "('settled','cancelled') AND ";
  const rows = (await db.prepare(
    "SELECT p.id, p.name, p.role, p.kyb_status, p.joined_at, " +
    "(SELECT exposure_limit_cents FROM participant_exposure_limits " +
    " WHERE participant_id = p.id) AS exposure_limit_cents, " +
    "COALESCE((SELECT SUM(t.total_cents) " + openTrade +
    "(t.buyer_id = p.id OR t.dealer_id = p.id)),0) " +
    "AS open_exposure_cents, " +
    "COALESCE((SELECT SUM(t.total_cents) " + openTrade +
    "t.buyer_id = p.id),0) AS buyer_exposure_cents, " +
    "COALESCE((SELECT SUM(t.total_cents) " + openTrade +
    "t.dealer_id = p.id),0) AS seller_exposure_cents, " +
    "COALESCE((SELECT SUM(t.total_cents) " + openTrade +
    "(t.buyer_id = p.id OR t.dealer_id = p.id) AND " + sample +
    "),0) AS open_exposure_sample_cents, " +
    "COALESCE((SELECT SUM(t.total_cents) " + openTrade +
    "(t.buyer_id = p.id OR t.dealer_id = p.id) AND NOT " + sample +
    "),0) AS open_exposure_real_cents, " +
    "COALESCE(p.region, a.region) AS region, " +
    "a.contact_email, a.applied_at, a.decided_at, " +
    "u.email AS login_email, u.last_login_at, u.is_sample AS login_is_sample, " +
    "(SELECT COUNT(*) FROM rfqs r WHERE r.buyer_id = p.id) " +
    " AS rfq_count, " +
    "(SELECT COUNT(*) FROM quotes q WHERE q.dealer_id = p.id) " +
    " AS quote_count, " +
    "(SELECT COUNT(*) FROM trades t WHERE t.buyer_id = p.id " +
    " OR t.dealer_id = p.id) AS trade_count " +
    "FROM participants p " +
    "LEFT JOIN participant_applications a " +
    " ON a.participant_id = p.id " +
    "LEFT JOIN users u ON u.participant_id = p.id " +
    "ORDER BY p.role, p.id").all()).results;
  return json({ participants: rows.map((r) => ({ ...r,
    payer_exposure_cents: r.buyer_exposure_cents,
    dealer_exposure_cents: r.seller_exposure_cents,
    payee_exposure_cents: r.seller_exposure_cents,
    exposure_sample_cents: r.open_exposure_sample_cents,
    exposure_real_cents: r.open_exposure_real_cents,
    sample: !!r.login_is_sample })) });
}
async function handleOwnerMarket(db) {
  const market = await marketData(db);
  return json({ ...market,
    cited_count: market.observations.length });
}
async function handleOwnerLedger(db, url) {
  const limit = ownerLimit(url, 100);
  const offset = pageOffset(url);
  if (limit === null || offset === null)
    return fail(422, "limit must be an integer 1-500, offset >= 0",
      "invalid_limit");
  const [balRes, entryRes] = await db.batch([
    db.prepare("SELECT account, " +
      "SUM(debit_cents) - SUM(credit_cents) AS balance_cents, " +
      "SUM(debit_cents) AS debit_cents, " +
      "SUM(credit_cents) AS credit_cents, COUNT(*) AS entries " +
      "FROM ledger_entries GROUP BY account ORDER BY account"),
    db.prepare("SELECT id, journal_id, trade_id, account, " +
      "debit_cents, credit_cents, memo, created_at " +
      "FROM ledger_entries ORDER BY id DESC LIMIT ? OFFSET ?")
      .bind(limit + 1, offset),
  ]);
  const entryRows = entryRes.results;
  const entryHasMore = entryRows.length > limit;
  return json({ balances: balRes.results,
    reconciliation: await reconciliation(db),
    ...pageMeta(offset, limit,
      Math.min(entryRows.length, limit),
      entryHasMore ? offset + limit + 1 : offset + entryRows.length),
    entries: entryRows.slice(0, limit) });
}
async function handleOwnerAudit(db, url) {
  const limit = ownerLimit(url, 100);
  if (limit === null)
    return fail(422, "limit must be an integer 1-500", "invalid_limit");
  // Newest by event time (created_at), id only as tie-break:
  // backfilled rows carry fresh ids with old timestamps, so an
  // id-only order/cursor interleaves dates. Cursor is the
  // composite "created_at|id"; a legacy bare id still works.
  const rawBefore = url.searchParams.get("before") || "";
  let cursorWhere = "", cursorBinds = [];
  if (rawBefore.includes("|")) {
    const [at, idText] = rawBefore.split("|");
    const id = Number(idText);
    if (!at || !Number.isInteger(id) || id < 1)
      return fail(422, "before must be a cursor from next_before",
        "invalid_cursor");
    cursorWhere = "WHERE (a.created_at < ? OR " +
      "(a.created_at = ? AND a.id < ?)) ";
    cursorBinds = [at, at, id];
  } else if (rawBefore) {
    const id = Number(rawBefore);
    if (!Number.isInteger(id) || id < 1)
      return fail(422, "before must be a cursor from next_before",
        "invalid_cursor");
    cursorWhere = "WHERE (a.created_at < (SELECT created_at FROM " +
      "audit_events WHERE id = ?) OR (a.created_at = (SELECT " +
      "created_at FROM audit_events WHERE id = ?) AND a.id < ?)) ";
    cursorBinds = [id, id, id];
  }
  const rows = (await db.prepare(
    "SELECT a.id, a.rfq_id, a.entity_type, a.entity_id, a.actor_id, " +
    "p.name AS actor_name, p.role AS actor_role, a.event, " +
    "a.detail_json, a.created_at " +
    "FROM audit_events a LEFT JOIN participants p ON p.id = a.actor_id " +
    cursorWhere +
    "ORDER BY a.created_at DESC, a.id DESC LIMIT ?")
    .bind(...cursorBinds, limit + 1).all()).results;
  const total = (await db.prepare(
    "SELECT COUNT(*) AS n FROM audit_events").first()).n;
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows[pageRows.length - 1];
  return json({ total, has_more: hasMore,
    next_before: hasMore && last
      ? last.created_at + "|" + last.id : null,
    audit: pageRows.map((r) => ({
    id: r.id, rfq_id: r.rfq_id, entity_type: r.entity_type,
    entity_id: r.entity_id, actor_id: r.actor_id,
    actor_name: r.actor_name || (r.actor_id === "system"
      ? "System" : r.actor_id),
    actor_role: r.actor_role ||
      (r.actor_id === "system" ? "system"
        : r.actor_id === "owner-1" ? "owner" : null),
    event: r.event,
    detail: parseJsonSafe(r.detail_json, {}),
    created_at: r.created_at })) });
}
async function handleOwnerNotifications(db, url) {
  const limit = ownerLimit(url, 100);
  const offset = pageOffset(url);
  if (limit === null || offset === null)
    return fail(422, "limit must be an integer 1-500, offset >= 0",
      "invalid_limit");
  const [rowsRes, countRes, totalRes] = await db.batch([
    db.prepare("SELECT n.id, n.recipient_id, p.name AS recipient_name, " +
      "p.role AS recipient_role, " +
      "n.event_type, n.rfq_id, n.detail_json, n.created_at, " +
      "n.read_at, n.channel, n.status, n.attempts, " +
      "n.next_attempt_at, n.sent_at, n.last_error " +
      "FROM notifications n " +
      "JOIN participants p ON p.id = n.recipient_id " +
      "ORDER BY n.created_at DESC, n.id DESC LIMIT ? OFFSET ?")
      .bind(limit, offset),
    db.prepare("SELECT channel, status, COUNT(*) AS n " +
      "FROM notifications GROUP BY channel, status " +
      "ORDER BY channel, status"),
    // Whole-table totals: the failed badge/KPI must never be
    // derived from the limit-truncated recent page above.
    db.prepare("SELECT COUNT(*) AS total, " +
      "SUM(status = 'failed') AS failed, " +
      "SUM(status = 'pending' AND channel <> 'in_app') " +
      "AS pending, " +
      "SUM(status = 'sent') AS sent, " +
      "SUM(channel = 'in_app') AS in_app, " +
      "SUM(channel = 'in_app' AND read_at IS NULL) AS in_app_unread, " +
      "SUM(read_at IS NULL) AS unread FROM notifications"),
  ]);
  const totals = totalRes.results[0] || {};
  return json({
    ...pageMeta(offset, limit, rowsRes.results.length,
      totals.total || 0),
    counts: countRes.results,
    totals: { total: totals.total || 0, failed: totals.failed || 0,
      pending: totals.pending || 0, sent: totals.sent || 0,
      in_app: totals.in_app || 0,
      in_app_unread: totals.in_app_unread || 0,
      unread: totals.unread || 0 },
    notifications: rowsRes.results.map((r) => {
      const detail = parseJsonSafe(r.detail_json, {});
      return { ...r, detail, detail_json: undefined,
        ...notificationDisplay(r, detail) };
    }),
  });
}
async function handleOwnerIntake(db, url) {
  const limit = ownerLimit(url, 100);
  const offset = pageOffset(url);
  if (limit === null || offset === null)
    return fail(422, "limit must be an integer 1-500, offset >= 0",
      "invalid_limit");
  const status = url.searchParams.get("status");
  if (status && !["draft", "needs_review", "rejected",
      "confirming", "confirmed"].includes(status))
    return fail(422, "unknown intake status", "invalid_status");
  const rows = (await db.prepare(
    "SELECT i.*, p.name AS actor_name, p.role AS actor_role " +
    "FROM intake_submissions i " +
    "JOIN participants p ON p.id = i.actor_id " +
    (status ? "WHERE i.status = ? " : "") +
    "ORDER BY i.created_at DESC, i.id DESC LIMIT ? OFFSET ?")
    .bind(...(status ? [status, limit, offset] : [limit, offset]))
    .all()).results;
  const total = (await db.prepare(
    "SELECT COUNT(*) AS n FROM intake_submissions" +
    (status ? " WHERE status = ?" : ""))
    .bind(...(status ? [status] : [])).first()).n;
  // Duplicate flag is global, not page-relative: earliest submission
  // per actor+content hash across the whole table is the original.
  const dupOf = new Map();
  if (rows.length) {
    const firsts = (await db.prepare(
      "SELECT actor_id, content_hash, MIN(created_at) AS first_at " +
      "FROM intake_submissions GROUP BY actor_id, content_hash " +
      "HAVING COUNT(*) > 1").all()).results;
    const firstByKey = new Map();
    for (const f of firsts) {
      const orig = await db.prepare(
        "SELECT id FROM intake_submissions WHERE actor_id = ? " +
        "AND content_hash = ? ORDER BY created_at, id LIMIT 1")
        .bind(f.actor_id, f.content_hash).first();
      if (orig) firstByKey.set(f.actor_id + "|" + f.content_hash, orig.id);
    }
    for (const r of rows) {
      const orig = firstByKey.get(r.actor_id + "|" + r.content_hash);
      if (orig && orig !== r.id) dupOf.set(r.id, orig);
    }
  }
  return json({ total_count: total,
    ...pageMeta(offset, limit, rows.length, total),
    intake: rows.map((r) => ({
    ...intakeView(r), actor_id: r.actor_id,
    actor_name: r.actor_name, actor_role: r.actor_role,
    duplicate_of: dupOf.get(r.id) || null })) });
}
async function handleOwnerIntakeDecision(db, auth, id, decision) {
  const row = await db.prepare(
    "SELECT * FROM intake_submissions WHERE id=?").bind(id).first();
  if (!row) return fail(404, "intake not found", "not_found");
  if (["confirmed","confirming"].includes(row.status))
    return fail(409, "intake already confirmed", "already_confirmed");
  const guard = parseJsonSafe(row.guardrails_json, {});
  guard.owner_approved = decision === "approve";
  guard.owner_decided_by = auth.actor; guard.owner_decided_at = nowIso();
  const status = decision === "approve" ? "draft" : "rejected";
  const decisionOut = await db.batch([
    db.prepare("UPDATE intake_submissions SET status=?, " +
      "guardrails_json=? WHERE id=? AND status NOT IN " +
      "('confirmed','confirming')")
      .bind(status, JSON.stringify(guard), id),
    auditStmtGated(db, id, "intake", id, auth.actor,
      decision === "approve" ? "intake_owner_approved" : "intake_owner_rejected",
      { submitter: row.actor_id }, guard.owner_decided_at,
      "EXISTS (SELECT 1 FROM intake_submissions WHERE id = ? " +
      "AND status = ? AND guardrails_json = ?)",
      [id, status, JSON.stringify(guard)])]);
  if (!decisionOut[0].meta || decisionOut[0].meta.changes !== 1)
    return fail(409, "intake already confirmed or being confirmed",
      "already_confirmed");
  const fresh = await db.prepare(
    "SELECT * FROM intake_submissions WHERE id=?").bind(id).first();
  return json({ intake: intakeView(fresh, { full: true }) });
}
// Owner edit-before-approve: correct extracted fields in place so a
// needs_review intake can be fixed instead of only approved as-is
// or rejected. Only known scalar extraction fields are editable;
// unknown_fields and secret-like keys are never writable here. The
// merged extraction is re-validated; invalid edits are refused and
// nothing is saved.
const OWNER_INTAKE_EDITABLE = new Set(["side", "gpu", "quantity",
  "grade", "grade_minimum", "condition_minimum", "warranty_months",
  "max_lead_days", "lead_days", "delivery_city", "delivery_state",
  "delivery_country", "delivery_region", "delivery_street",
  "unit_cents", "shipping_cents", "rfq_id", "asset_type",
  "catalog_sku", "currency", "quote_type", "condition"]);
async function handleOwnerIntakeEdit(db, auth, id, body) {
  const row = await db.prepare(
    "SELECT * FROM intake_submissions WHERE id=?").bind(id).first();
  if (!row) return fail(404, "intake not found", "not_found");
  if (["confirmed", "confirming"].includes(row.status))
    return fail(409, "intake already confirmed", "already_confirmed");
  const edits = body && body.fields;
  if (!edits || typeof edits !== "object" || Array.isArray(edits) ||
      !Object.keys(edits).length)
    return fail(422, "fields object with at least one edit required",
      "invalid_fields");
  for (const [k, v] of Object.entries(edits)) {
    if (!OWNER_INTAKE_EDITABLE.has(k) || SECRET_FIELD_RE.test(k))
      return fail(422, "field is not owner-editable: " + k,
        "field_not_editable");
    if (v !== null && typeof v === "object")
      return fail(422, "field must be a scalar: " + k,
        "invalid_field_value");
    if (typeof v === "string" &&
        (v.length > 500 || /[\u0000-\u001f\u007f]/.test(v)))
      return fail(422, "field value invalid: " + k,
        "invalid_field_value");
  }
  const extraction = parseJsonSafe(row.extraction_json, {});
  extraction.fields = { ...(extraction.fields || {}) };
  for (const [k, v] of Object.entries(edits)) {
    if (v === null || v === "") delete extraction.fields[k];
    else extraction.fields[k] = typeof v === "string"
      ? redactPii(v.trim()).redacted : v;
  }
  const v = await validateExtraction(db, extraction);
  if (v.schemaErrors.length)
    return fail(422, "edited extraction is invalid: " +
      v.schemaErrors.join(", "), "extraction_invalid",
      { schema_errors: v.schemaErrors });
  extraction.missing_fields = v.missing;
  extraction.questions = v.questions;
  const when = nowIso();
  const editOut = await db.batch([
    db.prepare("UPDATE intake_submissions SET extraction_json=? " +
      "WHERE id=? AND status NOT IN ('confirmed','confirming')")
      .bind(JSON.stringify(extraction), id),
    auditStmtGated(db, id, "intake", id, auth.actor,
      "intake_owner_edited",
      { submitter: row.actor_id,
        edited_fields: Object.keys(edits).sort() }, when,
      "EXISTS (SELECT 1 FROM intake_submissions WHERE id = ? " +
      "AND extraction_json = ?)",
      [id, JSON.stringify(extraction)])]);
  if (!editOut[0].meta || editOut[0].meta.changes !== 1)
    return fail(409, "intake already confirmed or being confirmed",
      "already_confirmed");
  const fresh = await db.prepare(
    "SELECT * FROM intake_submissions WHERE id=?").bind(id).first();
  return json({ intake: intakeView(fresh, { full: true }) });
}
async function handleOwnerHealth(db, env) {
  const counts = await db.prepare(
    "SELECT (SELECT COUNT(*) FROM participants) AS participants, " +
    "(SELECT COUNT(*) FROM users) AS users, " +
    "(SELECT COUNT(*) FROM sessions WHERE revoked_at IS NULL " +
    " AND expires_at > ?) AS sessions_active, " +
    "(SELECT COUNT(*) FROM owner_sessions WHERE revoked_at IS NULL " +
    " AND expires_at > ?) AS owner_sessions_active, " +
    "(SELECT COUNT(*) FROM owner_users) AS owner_users, " +
    "(SELECT COUNT(*) FROM notifications) AS notifications, " +
    "(SELECT COUNT(*) FROM rfqs) AS rfqs, " +
    "(SELECT COUNT(*) FROM quotes) AS quotes, " +
    "(SELECT COUNT(*) FROM trades) AS trades, " +
    "(SELECT COUNT(*) FROM audit_events) AS audit_events, " +
    "(SELECT COUNT(*) FROM ledger_entries) AS ledger_entries, " +
    "(SELECT COUNT(*) FROM market_observations) " +
    " AS market_observations, " +
    "(SELECT COUNT(*) FROM intake_submissions) " +
    " AS intake_submissions, " +
    "(SELECT COUNT(*) FROM notifications " +
    " WHERE status = 'pending' AND channel <> 'in_app') " +
    "AS notifications_pending, " +
    "(SELECT COUNT(*) FROM agents) AS agents")
    .bind(nowIso(), nowIso()).first();
  counts.sessions_active_total =
    (counts.sessions_active || 0) +
    (counts.owner_sessions_active || 0);
  const tables = {};
  for (const k of ["participants", "users", "owner_users",
      "rfqs", "quotes", "trades", "audit_events",
      "ledger_entries", "market_observations",
      "intake_submissions", "notifications", "agents"])
    tables[k] = counts[k];
  const sess = await db.prepare(
    "SELECT (SELECT COUNT(*) FROM sessions) AS sessions, " +
    "(SELECT COUNT(*) FROM owner_sessions) AS owner_sessions")
    .first();
  tables.sessions = sess.sessions;
  tables.owner_sessions = sess.owner_sessions;
  const rec = await reconciliation(db);
  return json({ ok: rec.ok, db: true, version: VERSION,
    started_at: startedAt(), uptime_seconds: uptimeSeconds(),
    counts, tables, reconciliation: rec,
    ensure_errors: _ensureErrors,
    config: { platform_fee_bps: platformFeeBps(env),
      risk: riskConfig(env),
      trading_halted: (await riskControls(db)).trading_halted,
      header_actors_allowed:
        !!(env && env.AUTH_ALLOW_HEADER_ACTORS === "1"),
      intake_llm_configured: !!(env && env.OPENAI_API_KEY),
      admin_token_configured: !!(env && env.ADMIN_TOKEN) } },
    rec.ok ? 200 : 503);
}
// Owner/ops trust surface: view frozen trades, documents and serials;
// freeze/resolve disputes and release serials. Resolving only clears
// the freeze — the owner still cannot move settlement or money.
async function handleOwnerTrust(db, url) {
  const limit = ownerLimit(url, 100);
  if (limit === null)
    return fail(422, "limit must be an integer 1-500", "invalid_limit");
  const [frozenRes, docRes, serialRes, countRes] = await db.batch([
    db.prepare(TRADE_SELECT +
      " WHERE t.dispute_frozen = 1 ORDER BY t.dispute_frozen_at, t.id"),
    db.prepare("SELECT * FROM trade_documents " +
      "ORDER BY created_at DESC, id DESC LIMIT ?").bind(limit),
    db.prepare("SELECT * FROM serial_registry " +
      "ORDER BY updated_at DESC, serial_normalized LIMIT ?").bind(limit),
    db.prepare(
      "SELECT (SELECT COUNT(*) FROM trades WHERE dispute_frozen = 1) " +
      "AS trades_dispute_frozen, " +
      "(SELECT COUNT(*) FROM trade_documents) AS trade_documents, " +
      "(SELECT COUNT(*) FROM trade_document_signatures) " +
      "AS esign_stub_signatures, " +
      "(SELECT COUNT(*) FROM serial_registry WHERE status = 'active') " +
      "AS serials_active, " +
      "(SELECT COUNT(*) FROM serial_registry WHERE status = 'released') " +
      "AS serials_released"),
  ]);
  return json({
    counts: countRes.results[0],
    frozen_trades: frozenRes.results.map(tradeView),
    documents: docRes.results.map((d) => documentView(d, [])),
    serials: serialRes.results.map(serialView),
    vault_notice: DOC_VAULT_NOTICE,
    esign_stub_notice: ESIGN_STUB_NOTICE,
  });
}
async function handleOwnerTradeDocuments(db, tradeId) {
  const trade = await db.prepare(TRADE_SELECT + " WHERE t.id = ?")
    .bind(tradeId).first();
  if (!trade) return fail(404, "trade not found", "not_found");
  return json({ trade: tradeView(trade),
    documents: await documentsWithSignatures(db, tradeId),
    vault_notice: DOC_VAULT_NOTICE,
    esign_stub_notice: ESIGN_STUB_NOTICE });
}
async function handleOwnerFreezeDispute(db, tradeId, body) {
  const trade = await db.prepare(TRADE_SELECT + " WHERE t.id = ?")
    .bind(tradeId).first();
  if (!trade) return fail(404, "trade not found", "not_found");
  if (["settled", "cancelled"].includes(trade.status))
    return fail(409, "a " + trade.status + " trade cannot be frozen",
      "trade_terminal");
  const reasonRaw = trustText(body && body.reason, 500);
  if (!reasonRaw || reasonRaw.length < 3)
    return fail(422, "reason is required (3-500 chars)",
      "invalid_reason");
  return freezeDispute(db, trade, "owner-1",
    redactPii(reasonRaw).redacted);
}
async function handleOwnerReleaseSerial(db, serial, body) {
  const normalized = String(serial || "").trim().toUpperCase();
  const row = await db.prepare(
    "SELECT * FROM serial_registry WHERE serial_normalized = ?")
    .bind(normalized).first();
  if (!row) return fail(404, "serial not found", "not_found");
  if (row.status !== "active")
    return fail(409, "serial is not active", "not_active");
  const reasonRaw = trustText(body && body.reason, 500);
  if (!reasonRaw || reasonRaw.length < 3)
    return fail(422, "reason is required (3-500 chars)",
      "invalid_reason");
  const trade = await db.prepare(
    "SELECT rfq_id FROM trades WHERE id = ?").bind(row.trade_id).first();
  const when = nowIso();
  const updated = await db.prepare(
    "UPDATE serial_registry SET status = 'released', " +
    "release_reason = ?, released_by = 'owner-1', released_at = ?, " +
    "updated_at = ? WHERE serial_normalized = ? AND status = 'active'")
    .bind(redactPii(reasonRaw).redacted, when, when, normalized).run();
  if (!updated.meta || updated.meta.changes !== 1)
    return fail(409, "serial state changed concurrently", "state_conflict");
  if (trade) await db.batch([auditStmt(db, trade.rfq_id, "trade",
    row.trade_id, "owner-1", "serial_released",
    { serial: row.serial, reason: redactPii(reasonRaw).redacted }, when)]);
  const saved = await db.prepare(
    "SELECT * FROM serial_registry WHERE serial_normalized = ?")
    .bind(normalized).first();
  return json({ serial: serialView(saved) });
}

async function handleOwnerRisk(db, env) {
  const risk = await riskControls(db);
  const cfg = riskConfig(env);
  const sample = sampleTradeExpr("t");
  const openTrade = "FROM trades t WHERE t.status NOT IN " +
    "('settled','cancelled') AND ";
  const [partRes, apprRes, flagRes] = await db.batch([
    db.prepare(
      "SELECT p.id, p.name, p.role, " +
      "(SELECT exposure_limit_cents FROM participant_exposure_limits " +
      " WHERE participant_id = p.id) AS exposure_limit_cents, " +
      "COALESCE((SELECT SUM(t.total_cents) " + openTrade +
      "(t.buyer_id = p.id OR t.dealer_id = p.id)),0) " +
      "AS open_exposure_cents, " +
      "COALESCE((SELECT SUM(t.total_cents) " + openTrade +
      "t.buyer_id = p.id),0) AS buyer_exposure_cents, " +
      "COALESCE((SELECT SUM(t.total_cents) " + openTrade +
      "t.dealer_id = p.id),0) AS seller_exposure_cents, " +
      "COALESCE((SELECT SUM(t.total_cents) " + openTrade +
      "(t.buyer_id = p.id OR t.dealer_id = p.id) AND " + sample +
      "),0) AS open_exposure_sample_cents, " +
      "COALESCE((SELECT SUM(t.total_cents) " + openTrade +
      "(t.buyer_id = p.id OR t.dealer_id = p.id) AND NOT " + sample +
      "),0) AS open_exposure_real_cents " +
      "FROM participants p ORDER BY p.role, p.id"),
    db.prepare(
      "SELECT * FROM award_approvals WHERE status IN " +
      "('pending','approved') ORDER BY created_at DESC LIMIT 100"),
    db.prepare(
      "SELECT q.id, q.rfq_id, q.dealer_id, q.collar_status, " +
      "q.collar_ratio, q.collar_reference_cents, q.collar_confirmed, " +
      "q.status, q.created_at, r.gpu FROM quotes q " +
      "JOIN rfqs r ON r.id = q.rfq_id " +
      "WHERE q.collar_status IN ('above','below') " +
      "ORDER BY q.created_at DESC LIMIT 100"),
  ]);
  return json({ trading_halted: risk.trading_halted,
    halt_reason: risk.halt_reason,
    halt_updated_by: risk.halt_updated_by,
    halt_updated_at: risk.halt_updated_at, config: cfg,
    exposure_basis: "Open awarded totals: buyer/payer side plus " +
      "seller/dealer/payee side; Sample = Sample request or Sample " +
      "login, real = everything else.",
    participants: partRes.results.map((p) => ({ ...p,
      payer_exposure_cents: p.buyer_exposure_cents,
      dealer_exposure_cents: p.seller_exposure_cents,
      payee_exposure_cents: p.seller_exposure_cents,
      exposure_sample_cents: p.open_exposure_sample_cents,
      exposure_real_cents: p.open_exposure_real_cents,
      effective_limit_cents: p.exposure_limit_cents ||
        cfg.exposure_limit_cents,
      headroom_cents: (p.exposure_limit_cents ||
        cfg.exposure_limit_cents) - p.open_exposure_cents })),
    pending_approvals: apprRes.results.map((r) => approvalView(r, true)),
    flagged_quotes: flagRes.results });
}
async function handleOwnerHalt(db, auth, body) {
  if (!body || typeof body.halted !== "boolean")
    return fail(422, "halted:true|false is required", "invalid_halted");
  const reason = body.reason === undefined || body.reason === null
    ? "" : String(body.reason).trim();
  if (reason.length > 200 || /[\u0000-\u001f\u007f]/.test(reason))
    return fail(422, "reason must be <=200 chars, no control chars",
      "invalid_reason");
  const when = nowIso();
  const before = await riskControls(db);
  await db.batch([
    db.prepare(
      "INSERT INTO risk_controls (id, trading_halted, halt_reason, " +
      "updated_by, updated_at) VALUES ('global', ?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET trading_halted = excluded." +
      "trading_halted, halt_reason = excluded.halt_reason, " +
      "updated_by = excluded.updated_by, " +
      "updated_at = excluded.updated_at")
      .bind(body.halted ? 1 : 0, body.halted ? redactPii(reason).redacted : "",
        auth.actor, when),
    auditStmt(db, "system", "risk_controls", "global", auth.actor,
      body.halted ? "trading_halted" : "trading_resumed",
      { halted: body.halted, reason: body.halted ? reason : "",
        was_halted: before.trading_halted }, when),
  ]);
  const risk = await riskControls(db);
  return json({ trading_halted: risk.trading_halted,
    halt_reason: risk.halt_reason, updated_by: auth.actor,
    updated_at: when,
    note: risk.trading_halted
      ? "New requests, quotes and awards are paused. Reads and " +
        "settlement of existing trades continue."
      : "Trading resumed." });
}
async function handleOwnerExposureLimit(db, participantId, body) {
  const p = await db.prepare(
    "SELECT p.id, (SELECT exposure_limit_cents FROM " +
    "participant_exposure_limits WHERE participant_id = p.id) " +
    "AS exposure_limit_cents FROM participants p WHERE p.id = ?")
    .bind(participantId).first();
  if (!p) return fail(404, "participant not found", "not_found");
  const v = body ? body.exposure_limit_cents : undefined;
  if (v !== null && (!Number.isSafeInteger(v) || v <= 0))
    return fail(422, "exposure_limit_cents must be a positive integer " +
      "of cents, or null to use the env/default limit",
      "invalid_exposure_limit");
  const when = nowIso();
  await db.batch([
    v === null
      ? db.prepare(
          "DELETE FROM participant_exposure_limits " +
          "WHERE participant_id = ?").bind(participantId)
      : db.prepare(
          "INSERT INTO participant_exposure_limits (participant_id, " +
          "exposure_limit_cents, updated_by, updated_at) " +
          "VALUES (?,?,?,?) ON CONFLICT(participant_id) DO UPDATE " +
          "SET exposure_limit_cents = excluded.exposure_limit_cents, " +
          "updated_by = excluded.updated_by, " +
          "updated_at = excluded.updated_at")
          .bind(participantId, v, "owner-1", when),
    auditStmt(db, participantId, "participant", participantId, "owner-1",
      "exposure_limit_updated",
      { exposure_limit_cents: v,
        previous_cents: p.exposure_limit_cents ?? null }, when),
  ]);
  return json({ participant_id: participantId,
    exposure_limit_cents: v,
    open_exposure_cents: await openExposure(db, participantId) });
}
async function handleOwnerWorkspace(db, url) {
  const limit = ownerLimit(url, 100);
  if (limit === null)
    return fail(422, "limit must be an integer 1-500", "invalid_limit");
  const [counts, fleet, deliveries, keys, watches, hooks, templates,
    alerts] = await db.batch([
      db.prepare(
        "SELECT (SELECT COUNT(*) FROM watchlists) AS watchlists, " +
        "(SELECT COUNT(*) FROM watchlists WHERE status = 'active') " +
        " AS watchlists_active, " +
        "(SELECT COUNT(*) FROM watchlists WHERE status = 'paused') " +
        " AS watchlists_paused, " +
        "(SELECT COUNT(*) FROM rfq_templates) AS rfq_templates, " +
        "(SELECT COUNT(*) FROM rfq_templates) AS templates, " +
        "(SELECT COUNT(*) FROM api_keys) AS api_keys, " +
        "(SELECT COUNT(*) FROM api_keys WHERE status = 'active' " +
        " AND (expires_at IS NULL OR expires_at > " +
        "strftime('%Y-%m-%dT%H:%M:%fZ','now'))) AS api_keys_active, " +
        "(SELECT COUNT(*) FROM api_keys WHERE status = 'revoked') " +
        " AS api_keys_revoked, " +
        "(SELECT COUNT(*) FROM api_keys WHERE status = 'active' " +
        " AND expires_at IS NOT NULL AND expires_at <= " +
        "strftime('%Y-%m-%dT%H:%M:%fZ','now')) AS api_keys_expired, " +
        "(SELECT COUNT(*) FROM webhooks) AS webhooks, " +
        "(SELECT COUNT(*) FROM webhooks WHERE status = 'active') " +
        " AS webhooks_active, " +
        "(SELECT COUNT(*) FROM webhooks WHERE status = 'disabled') " +
        " AS webhooks_disabled, " +
        "(SELECT COUNT(*) FROM webhook_deliveries) " +
        " AS webhook_deliveries, " +
        "(SELECT COUNT(*) FROM webhook_deliveries " +
        " WHERE status = 'pending') AS webhook_deliveries_pending, " +
        "(SELECT COUNT(*) FROM fleet_assets) AS fleet_assets, " +
        "(SELECT COUNT(*) FROM notifications WHERE event_type IN " +
        " ('watchlist_alert','price_alert')) AS alerts, " +
        "(SELECT COUNT(*) FROM notifications WHERE event_type IN " +
        " ('watchlist_alert','price_alert') AND read_at IS NULL) " +
        " AS alerts_unread, " +
        "(SELECT COUNT(*) FROM notifications WHERE event_type IN " +
        " ('watchlist_alert','price_alert') AND read_at IS NOT NULL) " +
        " AS alerts_read"),
      db.prepare("SELECT f.*, p.name AS participant_name " +
        "FROM fleet_assets f JOIN participants p " +
        "ON p.id = f.participant_id ORDER BY f.gpu, f.serial LIMIT ?")
        .bind(limit),
      db.prepare("SELECT d.id, d.webhook_id, d.participant_id, " +
        "p.name AS participant_name, d.event_type, d.rfq_id, " +
        "d.signature, d.status, d.attempts, d.created_at, " +
        "d.last_attempt_at, d.last_status_code, d.last_error, " +
        "d.next_attempt_at, d.sent_at " +
        "FROM webhook_deliveries d JOIN participants p " +
        "ON p.id = d.participant_id " +
        "ORDER BY d.created_at DESC, d.id DESC LIMIT ?").bind(limit),
      // Key metadata only: hashes/prefixes beyond the public prefix
      // and secrets never leave the database.
      db.prepare("SELECT k.id, k.participant_id, p.name AS " +
        "participant_name, p.role AS participant_role, k.name, " +
        "k.key_prefix, k.scopes_json, " +
        "k.status, k.created_at, k.last_used_at, k.expires_at, " +
        "k.revoked_at " +
        "FROM api_keys k JOIN participants p " +
        "ON p.id = k.participant_id ORDER BY k.created_at DESC LIMIT ?")
        .bind(limit),
      db.prepare("SELECT w.*, p.name AS participant_name, " +
        "p.role AS participant_role FROM watchlists w " +
        "JOIN participants p " +
        "ON p.id = w.participant_id ORDER BY w.created_at DESC LIMIT ?")
        .bind(limit),
      db.prepare("SELECT h.id, h.participant_id, p.name AS " +
        "participant_name, h.name, h.url, h.event_types_json, " +
        "h.status, h.created_at FROM webhooks h " +
        "JOIN participants p ON p.id = h.participant_id " +
        "ORDER BY h.created_at DESC LIMIT ?").bind(limit),
      db.prepare("SELECT t.id, t.participant_id, p.name AS " +
        "participant_name, p.role AS participant_role, t.name, " +
        "t.payload_json, t.created_at, t.updated_at " +
        "FROM rfq_templates t JOIN participants p " +
        "ON p.id = t.participant_id ORDER BY t.name, t.id LIMIT ?")
        .bind(limit),
      db.prepare("SELECT n.id, n.recipient_id, p.name AS " +
        "recipient_name, p.role AS recipient_role, n.event_type, " +
        "n.rfq_id, n.detail_json, n.created_at, n.read_at, " +
        "n.channel, n.status, n.attempts FROM notifications n " +
        "JOIN participants p ON p.id = n.recipient_id " +
        "WHERE n.event_type IN ('watchlist_alert','price_alert') " +
        "ORDER BY n.created_at DESC, n.id DESC LIMIT ?").bind(limit),
    ]);
  const assets = [];
  for (const r of fleet.results)
    assets.push({ ...(await fleetView(db, r)),
      participant_name: r.participant_name });
  return json({ counts: counts.results[0], fleet: assets,
    fleet_label: "Valuation is the cited median of real public " +
      "data per lane, not a settled trade price",
    webhook_deliveries: deliveries.results,
    webhook_note: "Signed deliveries are POSTed to each " +
      "participant's HTTPS URL on enqueue (5s timeout, up to " +
      WEBHOOK_MAX_ATTEMPTS + " attempts with backoff; retries " +
      "fire on the participant's next event or a manual retry — " +
      "no cron scheduler). Pending means awaiting retry, not " +
      "unsent-by-design",
    api_keys: keys.results.map((k) => {
      const view = apiKeyView(k);
      return { ...view, participant_name: k.participant_name,
        participant_role: k.participant_role };
    }),
    watchlists: watches.results.map((w) => ({
      ...watchlistView(w), participant_name: w.participant_name,
      participant_role: w.participant_role })),
    webhooks: hooks.results.map((h) => ({ ...h,
      event_types: parseJsonSafe(h.event_types_json, []),
      event_types_json: undefined })),
    templates: templates.results.map((t) => ({
      ...templateView(t), participant_name: t.participant_name,
      participant_role: t.participant_role })),
    alerts: alerts.results.map((r) => {
      const detail = parseJsonSafe(r.detail_json, {});
      return { id: r.id, recipient_id: r.recipient_id,
        recipient_name: r.recipient_name,
        recipient_role: r.recipient_role, event_type: r.event_type,
        rfq_id: r.rfq_id, detail, created_at: r.created_at,
        read_at: r.read_at, channel: r.channel, status: r.status,
        attempts: r.attempts, ...notificationDisplay(r, detail) };
    }) });
}

// Agents & feedback (owner): the agentic layer made visible and
// governable. Registered agents, hash-chain log + verify, the
// feedback -> calibration -> policy loop, and one human-in-the-loop
// queue directed to the owner: every item an agent or guardrail
// escalated for a human decision lands here, because agents can
// never confirm below the review floor, bind, or release.
async function handleOwnerAgentsFeedback(db, url) {
  const [agents, actions, feedback, intakes, approvals, escalations,
    chainCount] = await db.batch([
    db.prepare(
      "SELECT a.*, p.name AS owner_name, p.role AS owner_role " +
      "FROM agents a JOIN participants p " +
      "ON p.id = a.owner_participant_id " +
      "ORDER BY a.created_at DESC, a.agent_uid LIMIT 200"),
    db.prepare(
      "SELECT aa.*, ag.name AS agent_name, p.name AS owner_name " +
      "FROM agent_actions aa " +
      "LEFT JOIN agents ag ON ag.agent_uid = aa.agent_uid " +
      "LEFT JOIN participants p ON p.id = aa.owner_id " +
      "ORDER BY aa.id DESC LIMIT 50"),
    db.prepare(
      "SELECT f.*, p.name AS actor_name, p.role AS actor_role " +
      "FROM feedback f JOIN participants p ON p.id = f.actor_id " +
      "ORDER BY f.id DESC LIMIT 50"),
    db.prepare(
      "SELECT i.id, i.actor_id, p.name AS actor_name, " +
      "p.role AS actor_role, i.source_type, i.status, " +
      "i.extraction_json, i.created_at FROM intake_submissions i " +
      "JOIN participants p ON p.id = i.actor_id " +
      "WHERE i.status = 'needs_review' " +
      "ORDER BY i.created_at DESC LIMIT 50"),
    db.prepare(
      "SELECT * FROM award_approvals WHERE status = 'pending' " +
      "AND expires_at > ? ORDER BY created_at DESC LIMIT 50")
      .bind(nowIso()),
    db.prepare(
      "SELECT aa.*, ag.name AS agent_name, p.name AS owner_name " +
      "FROM agent_actions aa " +
      "LEFT JOIN agents ag ON ag.agent_uid = aa.agent_uid " +
      "LEFT JOIN participants p ON p.id = aa.owner_id " +
      "WHERE aa.threshold_decision = 'human_review' " +
      "OR aa.outcome = 'human_review_required' " +
      "ORDER BY aa.id DESC LIMIT 50"),
    db.prepare("SELECT COUNT(*) AS n FROM agent_actions"),
  ]);
  const policiesRes = await handleListPolicies(db,
    new URL(url.origin + "/api/policies?include_history=1"));
  const policies = (await policiesRes.json()).policies;
  const hitl = [
    ...intakes.results.map((r) => {
      const ex = parseJsonSafe(r.extraction_json, {});
      const conf = ex.confidence && typeof ex.confidence === "object"
        ? ex.confidence.overall : ex.confidence;
      return { type: "intake_review", id: r.id,
        title: "Intake needs human review (" +
          String(ex.kind || "unknown").toUpperCase() + ", " +
          r.source_type + ")",
        actor_id: r.actor_id, actor_name: r.actor_name,
        actor_role: r.actor_role,
        confidence: typeof conf === "number" ? conf : null,
        created_at: r.created_at, section: "intake",
        action: "Review, edit or approve in Intake review" };
    }),
    ...approvals.results.map((r) => ({
      type: "four_eyes_approval", id: r.id,
      title: "Large award needs four-eyes approval",
      actor_id: r.requested_by, rfq_id: r.rfq_id,
      total_cents: r.total_cents, expires_at: r.expires_at,
      created_at: r.created_at, section: "risk",
      action: r.approver_id
        ? "Designated participant approver decides; owner monitors"
        : "Owner decides in Risk controls" })),
    ...escalations.results.map((r) => ({
      type: "agent_escalation", id: String(r.id),
      title: "Agent escalated to a human: " + r.action +
        " (" + r.outcome + ")",
      actor_id: r.owner_id, actor_name: r.owner_name,
      agent_uid: r.agent_uid, agent_name: r.agent_name,
      entity_type: r.entity_type, entity_id: r.entity_id,
      confidence: r.confidence, created_at: r.created_at,
      section: "agents-feedback",
      action: "Owner reviews; agent cannot confirm or bind" })),
  ].sort((a, b) =>
    String(b.created_at).localeCompare(String(a.created_at)));
  for (const item of hitl) {
    const t = Date.parse(item.created_at || "");
    item.age_seconds = Number.isFinite(t)
      ? Math.max(0, Math.round((Date.now() - t) / 1000)) : null;
  }
  return json({
    agents: agents.results.map((r) => ({ ...agentView(r),
      owner_name: r.owner_name, owner_role: r.owner_role })),
    agent_actions: actions.results,
    chain: { count: chainCount.results[0].n },
    feedback: feedback.results.map((r) => ({ ...feedbackView(r),
      actor_name: r.actor_name, actor_role: r.actor_role })),
    feedback_stats: await feedbackStatsPayload(db, (await db.prepare(
      "SELECT * FROM feedback ORDER BY id").all()).results, null),
    policies, policy_names: POLICY_NAMES,
    hitl_queue: hitl,
    hitl_counts: {
      intake_review: intakes.results.length,
      four_eyes_approval: approvals.results.length,
      agent_escalation: escalations.results.length,
      total: hitl.length },
    note: "Human-in-the-loop is directed to the owner: agents " +
      "escalate, the owner (or the designated participant approver " +
      "for four-eyes) decides. Agents never confirm below the " +
      "review floor, bind awards, or release settlement.",
  });
}
async function handleOwnerRevokeAgent(db, auth, agentUid) {
  const row = await db.prepare(
    "SELECT * FROM agents WHERE agent_uid = ?").bind(agentUid).first();
  if (!row) return fail(404, "agent not found", "not_found");
  const when = nowIso();
  if (row.status !== "revoked")
    await db.batch([
      db.prepare(
        "UPDATE agents SET status = 'revoked', revoked_at = ? " +
        "WHERE agent_uid = ? AND status = 'active'")
        .bind(when, agentUid),
      auditStmtGated(db, "system", "agent", agentUid, auth.actor,
        "agent_revoked_by_owner",
        { owner_participant_id: row.owner_participant_id,
          name: row.name }, when,
        "EXISTS (SELECT 1 FROM agents WHERE agent_uid = ? " +
        "AND revoked_at = ?)", [agentUid, when]),
    ]);
  const after = await db.prepare(
    "SELECT * FROM agents WHERE agent_uid = ?").bind(agentUid).first();
  return json({ agent: agentView(after) });
}
async function handleOwnerApi(request, env, url, db, path, method, body) {
  const auth = await requireOwner(request, db);
  if (auth instanceof Response) return auth;
  if (path === "/api/owner/overview" && method === "GET")
    return await handleOwnerOverview(db, env);
  if (path === "/api/owner/rfqs" && method === "GET")
    return await handleOwnerRfqs(db, url);
  if (path === "/api/owner/quotes" && method === "GET")
    return await handleOwnerQuotes(db, url);
  if (path === "/api/owner/trades" && method === "GET")
    return await handleOwnerTrades(db, url);
  if (path === "/api/owner/participants" && method === "GET")
    return await handleOwnerParticipants(db);
  const km = path.match(
    /^\/api\/owner\/participants\/([^/]+)\/(approve|reject)$/);
  if (km && method === "POST")
    return await handleKybDecision(db,
      safeDecode(km[1]), km[2], "owner-1");
  if (path === "/api/owner/market" && method === "GET")
    return await handleOwnerMarket(db);
  if (path === "/api/owner/ledger" && method === "GET")
    return await handleOwnerLedger(db, url);
  if (path === "/api/owner/audit" && method === "GET")
    return await handleOwnerAudit(db, url);
  if (path === "/api/owner/notifications" && method === "GET")
    return await handleOwnerNotifications(db, url);
  if (path === "/api/owner/policies" && method === "GET")
    return await handleListPolicies(db,
      new URL(url.origin + "/api/policies?include_history=1"));
  if (path === "/api/owner/policies" && method === "POST")
    return await handleOwnerPublishPolicy(db, auth, body);
  if (path === "/api/owner/feedback" && method === "GET")
    return await handleOwnerFeedback(db, url);
  if (path === "/api/owner/intake" && method === "GET")
    return await handleOwnerIntake(db, url);
  const im = path.match(/^\/api\/owner\/intake\/([^/]+)\/(approve|reject)$/);
  if (im && method === "POST")
    return await handleOwnerIntakeDecision(db, auth, safeDecode(im[1]), im[2]);
  const iem = path.match(/^\/api\/owner\/intake\/([^/]+)\/edit$/);
  if (iem && method === "POST")
    return await handleOwnerIntakeEdit(db, auth, safeDecode(iem[1]), body);
  if (path === "/api/owner/agents-feedback" && method === "GET")
    return await handleOwnerAgentsFeedback(db, url);
  if (path === "/api/owner/agents-feedback/verify-chain" &&
      method === "POST")
    return json(await verifyAgentChain(db));
  let agm = path.match(/^\/api\/owner\/agents\/([^/]+)\/revoke$/);
  if (agm && method === "POST")
    return await handleOwnerRevokeAgent(db, auth, safeDecode(agm[1]));
  if (path === "/api/owner/workspace" && method === "GET")
    return await handleOwnerWorkspace(db, url);
  if (path === "/api/owner/health" && method === "GET")
    return await handleOwnerHealth(db, env);
  if (path === "/api/owner/trust" && method === "GET")
    return await handleOwnerTrust(db, url);
  let tm = path.match(/^\/api\/owner\/trades\/([^/]+)\/receipt$/);
  if (tm && method === "GET")
    return await handleOwnerTradeReceipt(db, safeDecode(tm[1]));
  tm = path.match(/^\/api\/owner\/trades\/([^/]+)\/documents$/);
  if (tm && method === "GET")
    return await handleOwnerTradeDocuments(db,
      safeDecode(tm[1]));
  tm = path.match(
    /^\/api\/owner\/trades\/([^/]+)\/dispute\/(freeze|resolve)$/);
  if (tm && method === "POST")
    return tm[2] === "freeze"
      ? await handleOwnerFreezeDispute(db, safeDecode(tm[1]), body)
      : await resolveDispute(db, safeDecode(tm[1]), "owner-1",
          body);
  tm = path.match(/^\/api\/owner\/serials\/([^/]+)\/release$/);
  if (tm && method === "POST")
    return await handleOwnerReleaseSerial(db,
      safeDecode(tm[1]), body);
  if (path === "/api/owner/risk" && method === "GET")
    return await handleOwnerRisk(db, env);
  if (path === "/api/owner/risk/halt" && method === "POST")
    return await handleOwnerHalt(db, auth, body);
  let rm = path.match(
    /^\/api\/owner\/participants\/([^/]+)\/exposure-limit$/);
  if (rm && method === "POST")
    return await handleOwnerExposureLimit(db,
      safeDecode(rm[1]), body);
  if (path === "/api/owner/award-approvals" && method === "GET") {
    const rows = (await db.prepare(
      "SELECT * FROM award_approvals ORDER BY created_at DESC, " +
      "id DESC LIMIT 200").all()).results;
    return json({ approvals: rows.map((r) => approvalView(r, true)) });
  }
  rm = path.match(
    /^\/api\/owner\/award-approvals\/([^/]+)\/(approve|reject)$/);
  if (rm && method === "POST")
    return await decideApproval(db, safeDecode(rm[1]), rm[2],
      auth.actor, "owner");
  return fail(404, "no such endpoint: " + method + " " + path,
    "not_found");
}

// Router. handleApi wraps handleApiInner so EVERY agent-authenticated
// request lands in the immutable agent_actions log: handlers that
// already recorded a rich entry (intake/rfq/quote/feedback, scope
// denials, bind/release refusals) are not double-logged; everything
// else — reads included, plus denied/failed writes no handler
// logged — gets a generic route entry with the HTTP outcome.
// Writes must log or fail (500); reads log best-effort (attempted
// always, a log failure does not break the read). Requests rejected
// before authentication (rate limit, CSRF, wrong site) never
// authenticated as an agent and are not in the chain; identifiable
// credential failures are logged in authenticateAgent.
function agentRouteAction(path, method) {
  if (method === "GET") return "read";
  if (/^\/api\/intake(\/(pdf|image))?$/.test(path)) return "intake:create";
  if (/^\/api\/intake\/[^/]+\/confirm$/.test(path)) return "intake:confirm";
  if (path === "/api/feedback") return "feedback:create";
  if (path === "/api/rfqs") return "rfq:create";
  if (/^\/api\/rfqs\/[^/]+\/deadline$/.test(path)) return "rfq:deadline";
  if (/^\/api\/rfqs\/[^/]+\/quotes$/.test(path)) return "quote:create";
  if (/\/withdraw$/.test(path)) return "quote:withdraw";
  if (/\/convert-to-firm$/.test(path)) return "quote:convert_to_firm";
  if (path === "/api/agents") return "agent:create";
  if (/^\/api\/agents\/[^/]+\/revoke$/.test(path)) return "agent:revoke";
  return "write";
}
async function handleApi(request, env, url) {
  const ctx = { agentAuth: null };
  const res = await handleApiInner(request, env, url, ctx);
  const auth = ctx.agentAuth;
  if (!auth || auth._agentLogCount > 0) return res;
  const path = url.pathname, method = request.method;
  try {
    await logAgentAction(env.DB, auth, {
      action: agentRouteAction(path, method),
      entity_type: "route", entity_id: path,
      payload: { method, path, status: res.status },
      threshold_decision: res.status < 400 ? "auto" : "rejected",
      outcome: "http_" + res.status });
  } catch (err) {
    console.error(JSON.stringify({ level: "error", path, method,
      message: "agent action log failed: " +
        String(err && err.message || err) }));
    if (method !== "GET")
      return fail(500, "internal error", "internal");
  }
  return res;
}
async function handleApiInner(request, env, url, ctx) {
  const db = env.DB;
  if (!db)
    return fail(503,
      "D1 binding DB is not configured yet (see docs/FULLSTACK.md)",
      "db_not_configured");
  const path = url.pathname;
  const method = request.method;
  // Host separation (env.SITE, set per wrangler config): owner API
  // exists only on the owner site; trading/workspace APIs only on
  // the main site. Shared: health, public market, risk status and
  // auth (login itself is role-gated per site in handleLogin).
  // Unset SITE allows both (local dev/tests); an unknown SITE value
  // fails closed above. Wrong-site routes are
  // a plain 404, indistinguishable from a nonexistent endpoint.
  const siteFail = siteConfigFail(env);
  if (siteFail) return siteFail;
  const site = siteOf(env);
  if (site) {
    const shared = path === "/api/health" ||
      path === "/api/risk/status" || path === "/api/market" ||
      path === "/api/market/history" ||
      path === "/api/auth/login" || path === "/api/auth/logout" ||
      path === "/api/auth/me" ||
      path === "/api/auth/change-password";
    const ownerPath = path.startsWith("/api/owner/");
    if ((site === "main" && ownerPath) ||
        (site === "owner" && !ownerPath && !shared))
      return fail(404, "no such endpoint: " + method + " " + path,
        "not_found");
  }
  const limited = rateLimit(request, env, path, method);
  if (limited) return limited;
  try { await ensureCoreSchema(db); } catch (err) {
    // Generic message only: raw DB errors leak schema internals to
    // anonymous callers. Detail stays in server logs.
    console.error(JSON.stringify({ level: "error", path, method,
      message: "schema bootstrap failed: " +
        String(err && err.message || err) }));
    return fail(503, "database schema not loaded yet",
      "schema_not_loaded");
  }
  const mutating = ["POST", "PUT", "PATCH", "DELETE"].includes(method);
  if (mutating) {
    // CSRF: every mutating method (DELETE included), not just POST.
    // A present Origin must be same-host — this also covers login
    // CSRF, where no cookie exists yet. Sec-Fetch-Site: cross-site
    // with a session cookie is blocked even if Origin is absent.
    const origin = request.headers.get("origin");
    if (origin) {
      try { if (new URL(origin).host !== url.host)
        return fail(403, "cross-origin request blocked", "csrf_blocked");
      } catch { return fail(403, "bad origin", "csrf_blocked"); }
    } else if (request.headers.get("sec-fetch-site") === "cross-site" &&
        hasSessionCookie(request)) {
      return fail(403, "cross-site cookie request blocked",
        "csrf_blocked");
    }
    const clen = Number(request.headers.get("content-length") || 0);
    if (clen > 10 * 1024 * 1024)
      return fail(413, "request body too large", "body_too_large");
  }
  const bodyText = mutating ? await request.text() : "";
  if (bodyText.length > 10 * 1024 * 1024)
    return fail(413, "request body too large", "body_too_large");
  // JSON content-type enforcement: a mutating request WITH a body
  // must declare application/json. Form/text-plain simple requests
  // (the classic CSRF shape, no preflight) are refused with 415.
  // Bodyless mutations (logout, approve, delete actions) stay legal.
  if (mutating && bodyText) {
    const ctype = (request.headers.get("content-type") || "")
      .split(";")[0].trim().toLowerCase();
    if (ctype !== "application/json" && !ctype.endsWith("+json"))
      return fail(415, "content-type must be application/json",
        "unsupported_media_type");
  }
  let body = null;
  if (bodyText) { try { body = JSON.parse(bodyText); } catch { body = null; } }
  const idemKey = request.headers.get("idempotency-key") || "";

  try {
    if (path === "/api/health" && method === "GET") {
      const healthAuth = await authenticate(request, db, env,
        { required: false });
      const health = await handleHealth(db,
        healthAuth instanceof Response ? null : healthAuth);
      // Dead cookie: health stays public and the cookie is cleared.
      if (healthAuth instanceof Response &&
          healthAuth.status === 401 && hasSessionCookie(request))
        health.headers.set("set-cookie",
          clearSessionCookie(request));
      return health;
    }
    if (path === "/api/risk/status" && method === "GET")
      return await handleRiskStatus(db, env);
    if (path === "/api/market" && method === "GET")
      return await jsonCached(request, await marketData(db));
    if (path === "/api/market/history" && method === "GET") {
      const hist = await handleMarketHistory(db, url);
      return hist.status === 200
        ? await jsonCached(request, await hist.json()) : hist;
    }
    if (path === "/api/participants/apply" && method === "POST")
      return await handleApplyParticipant(db, body);
    const kybAdmin = () => isAdminToken(request, env);
    if (path === "/api/participants/applications" && method === "GET") {
      if (!await kybAdmin())
        return fail(403, "applications are operator-only " +
          "(x-admin-token required)", "admin_required");
      return await handleListApplications(db);
    }
    let km = path.match(/^\/api\/participants\/([^/]+)\/(approve|reject)$/);
    if (km && method === "POST") {
      if (!await kybAdmin())
        return fail(403, "KYB decisions are operator-only " +
          "(x-admin-token required)", "admin_required");
      return await handleKybDecision(db, safeDecode(km[1]), km[2]);
    }
    // GET /api/participants is NOT public: it is routed below,
    // after authentication (see handleParticipants).
    if (path === "/api/reset" && method === "POST") {
      // Operator-only: requires x-admin-token matching env.ADMIN_TOKEN.
      // Unset secret = reset disabled entirely (403), never open.
      if (!await isAdminToken(request, env))
        return fail(403,
          "reset is operator-only (x-admin-token required)",
          "admin_required");
      return await handleReset(db);
    }

    const cm = path.match(
      /^\/api\/trades\/([^/]+)\/receipt\/correction$/);
    if (cm && method === "POST") {
      if (!await isAdminToken(request, env))
        return fail(403,
          "receipt corrections are operator-only (x-admin-token required)",
          "admin_required");
      return await handleReceiptCorrection(db,
        safeDecode(cm[1]), body);
    }
    // Operator dispute resolve via admin token (owner-session route
    // is POST /api/owner/trades/:id/dispute/resolve). Parties can
    // freeze but can never resolve their own freeze.
    const opsResolve = path.match(
      /^\/api\/trades\/([^/]+)\/dispute\/resolve$/);
    if (opsResolve && method === "POST" &&
        request.headers.get("x-admin-token")) {
      if (!await kybAdmin())
        return fail(403, "dispute resolve is operator-only " +
          "(x-admin-token or owner session required)", "admin_required");
      return await resolveDispute(db,
        safeDecode(opsResolve[1]), "operator", body);
    }
    if (path === "/api/auth/login" && method === "POST")
      return await handleLogin(db, env, request, body);
    if (path === "/api/auth/logout" && method === "POST")
      return await handleLogout(db, request);
    if (path === "/api/auth/me" && method === "GET")
      return await handleMe(db, request);
    if (path === "/api/auth/change-password" && method === "POST")
      return await handleChangePassword(db, env, request, body);

    if (path.startsWith("/api/owner/"))
      return await handleOwnerApi(request, env, url, db, path, method, body);

    let auth = await authenticateApiKey(request, db);
    if (auth instanceof Response) return auth;
    if (!auth) auth = await authenticateAgent(request, db, ctx);
    if (auth instanceof Response) return auth;
    let deadCookie = false;
    if (!auth) {
      auth = await authenticate(request, db, env,
        { required: path !== "/api/bootstrap" });
      if (auth instanceof Response) {
        // Expired/revoked cookie on the public bootstrap: serve the
        // public Market view (200) and clear the dead cookie,
        // instead of failing the page load with a 401. Explicit
        // bad credentials (Bearer/api-key/agent) still 401 above.
        if (path === "/api/bootstrap" && method === "GET" &&
            auth.status === 401 && hasSessionCookie(request)) {
          auth = { role: "market", actor: null };
          deadCookie = true;
        } else {
          return withDeadCookieCleared(request, auth);
        }
      }
    }
    if (auth.role === "owner")
      return fail(403, "owner account uses the owner dashboard " +
        "(/api/owner/*) and cannot trade", "owner_dashboard_only");
    const expectedActor = request.headers.get("x-expected-actor");
    if (expectedActor && expectedActor !== (auth.actor || "market"))
      return fail(409, "account changed in another tab; reload",
        "identity_changed");
    if (auth.api_key) {
      const scopes = auth.api_key.scopes;
      const canRead = scopes.includes("read") || scopes.includes("write");
      if (method === "GET" && !canRead)
        return fail(403, "api key scope does not allow read",
          "scope_denied", { required_scope: "read" });
      if (method !== "GET" && !scopes.includes("write"))
        return fail(403, "api key scope does not allow write",
          "scope_denied", { required_scope: "write" });
      // A key can trade within its scope but can never mint/revoke
      // credentials or bind money movement.
      if (/^\/api\/(api-keys|webhooks|agents)(\/|$)/.test(path) &&
          method !== "GET")
        return fail(403, "api keys cannot manage credentials; " +
          "log in as the company", "api_key_cannot_manage_credentials");
      if (/^\/api\/award-approvals\/[^/]+\/(approve|reject)$/
            .test(path) && method === "POST")
        return fail(403, "api keys cannot approve large awards; " +
          "four-eyes approval is human-only", "api_key_cannot_approve");
      if ((/^\/api\/rfqs\/[^/]+\/award$/.test(path) ||
          /^\/api\/trades\/[^/]+\/(transition|inspection)$/
            .test(path)) && method === "POST")
        return fail(403, "api keys cannot bind an award or move " +
          "settlement; a human must confirm", "api_key_cannot_bind");
      // E-signing and dispute freeze are human-only legal acts: a
      // scoped key may still create RFQs and submit quotes, but it
      // can never sign a contract or freeze a trade.
      if (/^\/api\/trades\/[^/]+\/documents\/[^/]+\/sign$/
            .test(path) && method === "POST")
        return fail(403, "api keys cannot e-sign documents; " +
          "signing is human-only", "api_key_cannot_sign");
      if (/^\/api\/trades\/[^/]+\/dispute\/freeze$/
            .test(path) && method === "POST")
        return fail(403, "api keys cannot freeze a dispute; " +
          "dispute freeze is human-only", "api_key_cannot_freeze");
    }
    if (auth.agent) {
      if (/^\/api\/(api-keys|webhooks|watchlists|rfq-templates|fleet)(\/|$)/
          .test(path) && method !== "GET")
        return fail(403, "agents cannot manage workspace credentials " +
          "or records", "agent_cannot_manage_workspace");
      // Agents never bind awards or move settlement. Human-only.
      if (/^\/api\/rfqs\/[^/]+\/award$/.test(path) && method === "POST") {
        await logAgentAction(db, auth, { action: "award:bind",
          entity_type: "rfq",
          entity_id: safeDecode(path.split("/")[3]),
          payload: body || {}, threshold_decision: "rejected",
          outcome: "agent_cannot_bind" });
        return fail(403, "agents cannot bind an award; a human must " +
          "give the binding acknowledgement", "agent_cannot_bind");
      }
      if (/^\/api\/award-approvals\/[^/]+\/(approve|reject)$/
            .test(path) && method === "POST")
        return fail(403, "agents cannot approve large awards; " +
          "four-eyes approval is human-only", "agent_cannot_approve");
      if (/^\/api\/trades\/[^/]+\/transition$/.test(path) &&
          method === "POST") {
        await logAgentAction(db, auth, { action: "settlement:transition",
          entity_type: "trade",
          entity_id: safeDecode(path.split("/")[3]),
          payload: body || {}, threshold_decision: "rejected",
          outcome: "agent_cannot_release" });
        return fail(403, "agents cannot move settlement; release is " +
          "human-only", "agent_cannot_release");
      }
      const needScope =
        (path === "/api/intake" || path === "/api/intake/pdf" ||
          path === "/api/intake/image") &&
          method === "POST" ? "intake:create" :
        /^\/api\/intake\/[^/]+\/confirm$/.test(path) ? "intake:confirm" :
        path === "/api/feedback" && method === "POST" ? "feedback:create" :
        path === "/api/rfqs" && method === "POST" ? "rfq:create" :
        /^\/api\/rfqs\/[^/]+\/deadline$/.test(path) ? "rfq:create" :
        /^\/api\/trades\/[^/]+\/(inspection|documents|logistics|dispute|serials)/.test(path) &&
          method === "POST" ? "settlement:release" :
        /^\/api\/rfqs\/[^/]+\/quotes(\/[^/]+\/(withdraw|convert-to-firm))?$/
          .test(path) ? "quote:create" :
        method === "GET" ? "read" :
        // Default-deny: any other agent write (award-approval
        // requests, watchlists, templates, fleet, ...) needs a scope
        // that cannot be granted. Agents act only via mapped scopes.
        "settlement:release";
      if (needScope && !auth.agent.scopes.includes(needScope)) {
        await logAgentAction(db, auth, { action: needScope,
          payload: { path, method }, threshold_decision: "rejected",
          outcome: "scope_denied" });
        return fail(403, "agent scope does not allow " + needScope,
          "scope_denied", { required_scope: needScope,
            agent_scopes: auth.agent.scopes });
      }
    }
    if (path === "/api/agents" && method === "POST")
      return await handleCreateAgent(db, auth, body);
    if (path === "/api/agents" && method === "GET")
      return await handleListAgents(db, auth);
    let am = path.match(/^\/api\/agents\/([^/]+)\/revoke$/);
    if (am && method === "POST")
      return await handleRevokeAgent(db, auth, safeDecode(am[1]));
    am = path.match(/^\/api\/agents\/([^/]+)\/actions$/);
    if (am && method === "GET")
      return await handleAgentActions(db, auth,
        safeDecode(am[1]), url);
    if (path === "/api/audit/verify" && method === "GET")
      return await handleAuditVerify(db, auth);
    if (path === "/api/review-queue" && method === "GET")
      return await handleReviewQueue(db, auth);
    if (path === "/api/policies" && method === "GET")
      return await handleListPolicies(db, url);
    if (path === "/api/policies" && method === "POST")
      return await handleCreatePolicy(db, env, request, auth, body);
    am = path.match(/^\/api\/policies\/([^/]+)\/activate$/);
    if (am && method === "POST")
      return await handleActivatePolicy(db, env, request, auth,
        safeDecode(am[1]));
    if (path === "/api/feedback" && method === "POST")
      return await handleCreateFeedback(db, auth, body);
    if (path === "/api/feedback" && method === "GET")
      return await handleListFeedback(db, auth, url);
    if (path === "/api/feedback/stats" && method === "GET")
      return await handleFeedbackStats(db, auth);
    if (path === "/api/feedback/eval-export" && method === "GET")
      return await handleFeedbackEvalExport(db, auth);

    if (path === "/api/risk/me" && method === "GET")
      return await handleRiskMe(db, env, auth);
    if (path === "/api/participants" && method === "GET")
      return await handleParticipants(db, auth);
    if (path === "/api/award-approvals" && method === "GET")
      return await handleListApprovals(db, auth, url);
    let apm = path.match(
      /^\/api\/award-approvals\/([^/]+)\/(approve|reject)$/);
    if (apm && method === "POST") {
      if (auth.role === "market" || !auth.actor)
        return fail(403, "login required", "forbidden");
      return await decideApproval(db, safeDecode(apm[1]),
        apm[2], auth.actor, "participant");
    }
    apm = path.match(/^\/api\/rfqs\/([^/]+)\/award-approvals$/);
    if (apm && method === "POST")
      return await handleRequestApproval(db, env, auth,
        safeDecode(apm[1]), body);
    if (path === "/api/watchlists" && method === "POST")
      return await handleCreateWatchlist(db, auth, body);
    if (path === "/api/watchlists" && method === "GET")
      return await handleListWatchlists(db, auth);
    if (path === "/api/watchlists/evaluate" && method === "POST")
      return await handleEvaluateWatchlists(db, auth);
    let wm = path.match(
      /^\/api\/watchlists\/([^/]+)\/(pause|resume|delete)$/);
    if (wm && (method === "POST" || method === "DELETE"))
      return await handleWatchlistAction(db, auth,
        safeDecode(wm[1]), wm[2]);
    if (path === "/api/rfq-templates" && method === "POST")
      return await handleCreateTemplate(db, auth, body);
    if (path === "/api/rfq-templates" && method === "GET")
      return await handleListTemplates(db, auth);
    wm = path.match(
      /^\/api\/rfq-templates\/([^/]+)(?:\/(instantiate|delete))?$/);
    if (wm && method === "GET" && !wm[2])
      return await handleTemplateAction(db, auth,
        safeDecode(wm[1]), "get", body);
    if (wm && wm[2] && (method === "POST" || method === "DELETE"))
      return await handleTemplateAction(db, auth,
        safeDecode(wm[1]), wm[2], body);
    if (path === "/api/api-keys" && method === "POST")
      return await handleCreateApiKey(db, auth, body);
    if (path === "/api/api-keys" && method === "GET")
      return await handleListApiKeys(db, auth);
    wm = path.match(/^\/api\/api-keys\/([^/]+)\/revoke$/);
    if (wm && (method === "POST" || method === "DELETE"))
      return await handleRevokeApiKey(db, auth,
        safeDecode(wm[1]));
    if (path === "/api/webhooks" && method === "POST")
      return await handleCreateWebhook(db, auth, body);
    if (path === "/api/webhooks" && method === "GET")
      return await handleListWebhooks(db, auth);
    if (path === "/api/webhooks/deliveries" && method === "GET")
      return await handleListWebhookDeliveries(db, auth, url);
    wm = path.match(
      /^\/api\/webhooks\/deliveries\/([^/]+)\/retry$/);
    if (wm && method === "POST")
      return await handleRetryWebhookDelivery(db, auth,
        safeDecode(wm[1]));
    wm = path.match(
      /^\/api\/webhooks\/([^/]+)\/(disable|revoke|enable|test)$/);
    if (wm && method === "POST")
      return await handleWebhookAction(db, auth,
        safeDecode(wm[1]), wm[2]);
    if (path === "/api/fleet" && method === "POST")
      return await handleCreateFleetAsset(db, auth, body);
    if (path === "/api/fleet" && method === "GET")
      return await handleListFleet(db, auth);
    wm = path.match(
      /^\/api\/fleet\/([^/]+)(?:\/(update|delete))?$/);
    if (wm && method === "GET" && !wm[2])
      return await handleFleetAction(db, auth,
        safeDecode(wm[1]), "get", body);
    if (wm && wm[2] && (method === "POST" || method === "DELETE"))
      return await handleFleetAction(db, auth,
        safeDecode(wm[1]), wm[2], body);

    if (path === "/api/bootstrap" && method === "GET") {
      const boot = await handleBootstrap(db, auth, url);
      if (deadCookie)
        boot.headers.set("set-cookie", clearSessionCookie(request));
      return boot;
    }
    if (path === "/api/rfqs" && method === "GET")
      return await handleListRfqs(db, auth, url);
    if (path === "/api/dealer/inbox" && method === "GET")
      return await handleDealerInbox(db, auth, url);
    if (path === "/api/activity" && method === "GET")
      return await handleActivity(db, auth, url);
    if (path === "/api/notifications/read" && method === "POST") {
      if (!auth.actor) return fail(403, "login required", "forbidden");
      // Same visibility predicate as the list/badge query: marking
      // read touches exactly the rows the badge counts.
      const visible =
        "(notifications.rfq_id IS NULL OR EXISTS (SELECT 1 FROM rfqs r " +
        "WHERE r.id = notifications.rfq_id AND (r.buyer_id = ? OR " +
        INVITED_EXISTS_R + " OR EXISTS (SELECT 1 FROM quotes q " +
        "WHERE q.rfq_id = r.id AND q.dealer_id = ?))))";
      const res = await db.prepare(
        "UPDATE notifications SET read_at = ? WHERE recipient_id = ? " +
        "AND read_at IS NULL AND " + visible)
        .bind(nowIso(), auth.actor, auth.actor, auth.actor,
          auth.actor).run();
      return json({ ok: true,
        marked_read: res.meta ? res.meta.changes : null });
    }
    if (path === "/api/notifications" && method === "GET")
      return await handleNotifications(db, auth, url);
    if (path === "/api/intake/image" && method === "POST")
      return await handleIntakeImage(db, env, auth, body);
    if (path === "/api/intake/pdf" && method === "POST")
      return await handleIntakePdf(db, env, auth, body);
    if (path === "/api/intake" && method === "POST")
      return await handleIntakeCreate(db, env, auth, body);
    if (path === "/api/intake" && method === "GET")
      return await handleIntakeList(db, auth, url);
    let im = path.match(/^\/api\/intake\/([^/]+)$/);
    if (im && method === "GET") {
      if (auth.role === "market")
        return fail(403, "market role cannot view intake", "forbidden");
      const row = await getOwnIntake(db, auth, safeDecode(im[1]));
      if (!row) return fail(404, "intake not found", "not_found");
      return json(intakeView(row, { full: true }));
    }
    im = path.match(/^\/api\/intake\/([^/]+)\/confirm$/);
    if (im && method === "POST")
      return await handleIntakeConfirm(db, env, auth,
        safeDecode(im[1]), body, { idemKey, bodyText });
    if (path === "/api/rfqs" && method === "POST")
      return await handleCreateRfq(db, auth, body, env,
        { idemKey, bodyText });
    if (path === "/api/ledger/balances" && method === "GET") {
      if (auth.role === "market")
        return fail(403, "market role cannot view the ledger", "forbidden");
      return json({ balances: await ledgerBalances(db, auth),
        reconciliation: await scopedReconciliation(db, auth) });
    }
    if (path === "/api/audit" && method === "GET") {
      if (auth.role === "market")
        return fail(403, "market role cannot view audit", "forbidden");
      const rfqId = url.searchParams.get("rfq_id");
      if (!rfqId)
        return fail(400, "rfq_id query parameter required", "invalid_query");
      const rfq = await getRfq(db, rfqId);
      if (!rfq || !(await canSeeRfq(db, rfq, auth)))
        return fail(404, "RFQ not found", "not_found");
      const trade = await getTradeForRfq(db, rfqId);
      const [rowsRes, labelRes, partRes] = await db.batch([
        db.prepare(
          "SELECT * FROM audit_events WHERE rfq_id = ? " +
          "ORDER BY created_at, id")
          .bind(rfqId),
        db.prepare(
          "SELECT id FROM quotes WHERE rfq_id = ? " +
          "ORDER BY rowid").bind(rfqId),
        db.prepare("SELECT id, name FROM participants " +
          "WHERE kyb_status = 'verified'"),
      ]);
      const actorNames = Object.fromEntries(
        partRes.results.map((p) => [p.id, p.name]));
      const quoteLabels = {};
      labelRes.results.forEach((q, i) => {
        quoteLabels[q.id] = "Quote " + (i + 1);
      });
      return json({ audit: rowsRes.results
        .filter((r) => auditRowVisible(r, auth, trade, rfq.buyer_id))
        .map((r) => auditView(r, auth, trade,
          { creatorId: rfq.buyer_id, quoteLabels, actorNames })) });
    }

    let m = path.match(/^\/api\/rfqs\/([^/]+)$/);
    if (m && method === "GET")
      return await handleGetRfq(db, auth, safeDecode(m[1]));
    m = path.match(/^\/api\/rfqs\/([^/]+)\/my-result$/);
    if (m && method === "GET")
      return await handleMyResult(db, auth, safeDecode(m[1]));
    m = path.match(/^\/api\/rfqs\/([^/]+)\/quotes$/);
    if (m && method === "POST")
      return await handleSubmitQuote(db, auth, safeDecode(m[1]),
        body, idemKey, bodyText, env);
    m = path.match(
      /^\/api\/rfqs\/([^/]+)\/quotes\/([^/]+)\/withdraw$/);
    if (m && method === "POST")
      return await handleWithdrawQuote(db, auth,
        safeDecode(m[1]), safeDecode(m[2]),
        idemKey, bodyText);
    m = path.match(
      /^\/api\/rfqs\/([^/]+)\/quotes\/([^/]+)\/convert-to-firm$/);
    if (m && method === "POST")
      return await handleConvertQuote(db, auth,
        safeDecode(m[1]), safeDecode(m[2]),
        idemKey, bodyText);
    m = path.match(/^\/api\/rfqs\/([^/]+)\/award$/);
    if (m && method === "POST")
      return await handleAward(db, env, auth, safeDecode(m[1]),
        body, idemKey, bodyText);
    m = path.match(/^\/api\/trades\/([^/]+)\/transition$/);
    if (m && method === "POST")
      return await handleTransition(db, auth, safeDecode(m[1]), body, idemKey, bodyText);
    m = path.match(/^\/api\/rfqs\/([^/]+)\/deadline$/);
    if (m && method === "POST")
      return await handleExtendDeadline(db, auth,
        safeDecode(m[1]), body);
    m = path.match(/^\/api\/rfqs\/([^/]+)\/cancel$/);
    if (m && method === "POST")
      return await handleCancelRfq(db, auth, safeDecode(m[1]));
    m = path.match(/^\/api\/trades\/([^/]+)\/inspection$/);
    if (m && method === "POST")
      return await handleCreateInspection(db, auth,
        safeDecode(m[1]), body);
    if (m && method === "GET")
      return await handleListInspections(db, auth,
        safeDecode(m[1]));
    m = path.match(/^\/api\/trades\/([^/]+)\/receipt$/);
    if (m && method === "GET")
      return await handleGetReceipt(db, auth,
        safeDecode(m[1]));
    m = path.match(/^\/api\/trades\/([^/]+)\/confirmation$/);
    if (m && method === "GET")
      return await handleTradeConfirmation(db, auth,
        safeDecode(m[1]));
    m = path.match(/^\/api\/trades\/([^/]+)\/documents$/);
    if (m && method === "GET")
      return await handleListDocuments(db, auth, safeDecode(m[1]));
    if (m && method === "POST")
      return await handleCreateDocument(db, auth,
        safeDecode(m[1]), body);
    m = path.match(
      /^\/api\/trades\/([^/]+)\/documents\/([^/]+)\/sign$/);
    if (m && method === "POST")
      return await handleSignDocument(db, auth,
        safeDecode(m[1]), safeDecode(m[2]), body);
    m = path.match(/^\/api\/trades\/([^/]+)\/logistics$/);
    if (m && method === "GET")
      return await handleGetLogistics(db, auth, safeDecode(m[1]));
    if (m && method === "POST")
      return await handleUpdateLogistics(db, auth,
        safeDecode(m[1]), body);
    m = path.match(/^\/api\/trades\/([^/]+)\/dispute\/freeze$/);
    if (m && method === "POST")
      return await handleFreezeDispute(db, auth,
        safeDecode(m[1]), body);
    m = path.match(/^\/api\/trades\/([^/]+)\/dispute\/resolve$/);
    if (m && method === "POST")
      return fail(403, "dispute resolve is operator/owner only; " +
        "trade parties cannot clear a freeze", "ops_required");
    m = path.match(/^\/api\/trades\/([^/]+)\/serials$/);
    if (m && method === "GET")
      return await handleListSerials(db, auth, safeDecode(m[1]));
    if (m && method === "POST")
      return await handleRegisterSerials(db, auth,
        safeDecode(m[1]), body);

    return fail(404, "no such endpoint: " + method + " " + path, "not_found");
  } catch (err) {
    console.error(JSON.stringify({
      level: "error", path, method,
      message: String(err && err.message || err),
    }));
    return fail(500, "internal error", "internal");
  }
}

// Branded owner-site 404 for unknown page paths. The requested path
// is never reflected (no info leakage, no XSS surface); API 404s stay
// JSON on both sites.
function ownerNotFound() {
  const html = "<!doctype html><html lang=\"en\"><head>" +
    "<meta charset=\"utf-8\"><meta name=\"viewport\" " +
    "content=\"width=device-width, initial-scale=1\">" +
    "<title>Page not found — Blind RFQ Owner</title><style>" +
    "body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;" +
    "display:grid;place-items:center;background:#fff7ed;color:#1f2937}" +
    "main{max-width:32rem;padding:2rem;text-align:center}" +
    "a{color:#c2410c;font-weight:600}</style></head><body><main>" +
    "<p><strong>Blind RFQ Award Desk — Owner</strong></p>" +
    "<h1>Page not found</h1>" +
    "<p>That page does not exist on the owner site.</p>" +
    "<p><a href=\"/\">Back to the owner dashboard</a></p>" +
    "</main></body></html>";
  return new Response(html, { status: 404,
    headers: { "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store" } });
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const siteFail = siteConfigFail(env);
    if (siteFail) return siteFail;
    if (url.pathname.startsWith("/api/")) return handleApi(request, env, url);
    if (env.ASSETS) {
      const res = await env.ASSETS.fetch(request);
      if (res.status === 404 && siteOf(env) === "owner")
        return ownerNotFound();
      return res;
    }
    if (siteOf(env) === "owner") return ownerNotFound();
    return fail(404, "not found", "not_found");
  },
};
