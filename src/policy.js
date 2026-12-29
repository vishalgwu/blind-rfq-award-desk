// Versioned policy engine and confidence thresholds. Policies are
// never edited in place; evaluatePolicies is pure and replayable.
// See docs/FEEDBACK_POLICY.md.

import { isAdminToken } from "./crypto.js";
import { fail, json } from "./http.js";
import { nowIso, envNum } from "./util.js";

export function thresholds(env) {
  const num = (v, d) => {
    const n = envNum(v);
    return Number.isFinite(n) && n > 0 && n <= 1 ? n : d;
  };
  const auto = num(env && env.CONFIDENCE_AUTO_THRESHOLD, 0.95);
  const floor = Math.min(num(env && env.CONFIDENCE_REVIEW_FLOOR, 0.90), auto);
  return { auto, floor };
}
function thresholdDecision(env, confidence) {
  const t = thresholds(env);
  const decision = confidence === null || confidence === undefined
    ? "human_review"
    : confidence >= t.auto ? "auto" : "human_review";
  return { ...t, decision,
    agent_confirm_allowed: confidence !== null &&
      confidence !== undefined && confidence >= t.auto };
}

// Policies are versioned rows, never edited in place. evaluatePolicies
// is pure: same policies + same context = same decisions, so it is
// unit-testable through the API and safe to replay for audit. Every
// intake decision records the policy versions applied. Feedback
// corrections feed calibration/drift/eval export — a learning loop
// with humans approving policy changes, never silent auto-tuning.
// See docs/FEEDBACK_POLICY.md.
export const POLICY_NAMES = ["confidence_threshold", "price_sanity",
  "export_control_review", "pii_redaction", "agent_cannot_bind",
  "mark_suppression"];
const DESTINATION_NAMES = { "hong kong": "HK", china: "CN", russia: "RU",
  belarus: "BY", iran: "IR", "north korea": "KP", syria: "SY",
  cuba: "CU", myanmar: "MM", burma: "MM" };

export function evaluatePolicies(policies, ctx = {}) {
  const decisions = [];
  for (const pol of policies) {
    let rule = {};
    try { rule = JSON.parse(pol.rule_json || "{}"); } catch { rule = {}; }
    const base = { policy: pol.name, version: pol.version };
    if (pol.name === "confidence_threshold") {
      const auto = typeof rule.auto === "number" ? rule.auto : 0.95;
      const floor = typeof rule.review_floor === "number"
        ? Math.min(rule.review_floor, auto) : 0.90;
      const c = ctx.confidence;
      if (c === null || c === undefined)
        decisions.push({ ...base, decision: "human_review",
          reason: "no confidence score" });
      else if (c >= auto)
        decisions.push({ ...base, decision: "allow",
          reason: "confidence " + c + " >= auto threshold " + auto });
      else if (c >= floor)
        decisions.push({ ...base, decision: "human_review",
          reason: "confidence " + c + " below auto threshold " + auto });
      else
        decisions.push({ ...base, decision: "human_review",
          mandatory: true,
          reason: "confidence " + c + " below review floor " + floor +
            "; human review mandatory, agent cannot confirm" });
    } else if (pol.name === "price_sanity") {
      const min = typeof rule.min_ratio === "number" ? rule.min_ratio : 0.2;
      const max = typeof rule.max_ratio === "number" ? rule.max_ratio : 3;
      if (ctx.price_flag)
        decisions.push({ ...base, decision: "human_review",
          reason: ctx.price_flag + " outside " + min + "x-" + max +
            "x cited reference band" });
      else if (typeof ctx.price_ratio === "number" &&
               (ctx.price_ratio < min || ctx.price_ratio > max))
        decisions.push({ ...base, decision: "human_review",
          reason: "price ratio " + ctx.price_ratio + " outside " +
            min + "x-" + max + "x cited reference band" });
      else decisions.push({ ...base, decision: "allow",
        reason: "price within cited reference band or no price" });
    } else if (pol.name === "export_control_review") {
      const dests = Array.isArray(rule.destinations)
        ? rule.destinations : [];
      const dest = ctx.destination
        ? String(ctx.destination).toUpperCase() : null;
      if (dest && dests.includes(dest))
        decisions.push({ ...base, decision: "human_review",
          reason: "destination " + dest +
            " requires export-control review before proceeding" });
      else decisions.push({ ...base, decision: "allow",
        reason: "destination not on export-control review list" });
    } else if (pol.name === "pii_redaction") {
      if (rule.mandatory && ctx.pii_redacted === false)
        decisions.push({ ...base, decision: "block",
          reason: "PII redaction is mandatory before storage" });
      else decisions.push({ ...base, decision: "allow",
        reason: "content redacted before storage" });
    } else if (pol.name === "agent_cannot_bind") {
      if (!rule.agent_can_bind && ctx.actor_is_agent &&
          (ctx.action === "award:bind" ||
           ctx.action === "settlement:release"))
        decisions.push({ ...base, decision: "block",
          reason: "agents can never bind an award or release " +
            "settlement; human-only" });
      else decisions.push({ ...base, decision: "allow",
        reason: "not an agent binding action" });
    } else if (pol.name === "mark_suppression") {
      const minN = typeof rule.min_n === "number" ? rule.min_n : 3;
      if (typeof ctx.mark_n === "number" && ctx.mark_n < minN)
        decisions.push({ ...base, decision: "suppress",
          reason: "settled mark n=" + ctx.mark_n + " below min_n " +
            minN + "; suppress to avoid republishing a winner price" });
      else decisions.push({ ...base, decision: "allow",
        reason: "mark sample size sufficient or no mark" });
    }
  }
  return decisions;
}

export async function loadActivePolicies(db) {
  try {
    return (await db.prepare(
      "SELECT * FROM policies WHERE status = 'active' ORDER BY name")
      .all()).results;
  } catch (err) {
    // Fail closed: only a genuinely pre-policy database (no table)
    // falls back to env thresholds. Any other DB error must not
    // silently drop export-control/confidence policy enforcement.
    if (/no such table/i.test(String(err && err.message || err)))
      return [];
    throw err;
  }
}
export function policyVersions(policies) {
  return Object.fromEntries(policies.map((p) => [p.name, p.version]));
}
export function policyRule(policies, name) {
  const pol = policies.find((p) => p.name === name);
  if (!pol) return null;
  try { return JSON.parse(pol.rule_json || "{}"); } catch { return {}; }
}
// Active confidence policy overrides env thresholds; env is the fallback
// when no policy row exists yet.
export function thresholdFromPolicies(env, policies, confidence) {
  const rule = policyRule(policies, "confidence_threshold");
  if (!rule || typeof rule.auto !== "number")
    return thresholdDecision(env, confidence);
  const auto = rule.auto;
  const floor = typeof rule.review_floor === "number"
    ? Math.min(rule.review_floor, auto) : 0.90;
  return { auto, floor,
    decision: confidence !== null && confidence !== undefined &&
      confidence >= auto ? "auto" : "human_review",
    agent_confirm_allowed: confidence !== null &&
      confidence !== undefined && confidence >= auto };
}
export function policyDecisionStmt(db, entityType, entityId, auth, policies,
    decisions, when) {
  return db.prepare(
    "INSERT INTO policy_decisions (entity_type, entity_id, actor_id, " +
    "agent_uid, policy_versions_json, decision_json, created_at) " +
    "VALUES (?,?,?,?,?,?,?)")
    .bind(entityType, entityId, auth ? auth.actor : null,
      auth && auth.agent ? auth.agent.agent_uid : null,
      JSON.stringify(policyVersions(policies)),
      JSON.stringify(decisions), when);
}
export function policyDecisionStmtGated(db, entityType, entityId, auth,
    policies, decisions, when, gateSql, gateBinds = []) {
  return db.prepare(
    "INSERT INTO policy_decisions (entity_type, entity_id, actor_id, " +
    "agent_uid, policy_versions_json, decision_json, created_at) " +
    "SELECT ?,?,?,?,?,?,? WHERE " + gateSql)
    .bind(entityType, entityId, auth ? auth.actor : null,
      auth && auth.agent ? auth.agent.agent_uid : null,
      JSON.stringify(policyVersions(policies)),
      JSON.stringify(decisions), when, ...gateBinds);
}
export function detectDestination(body, fields, redactedText) {
  const explicit = (body && body.destination_country) ||
    (fields && fields.delivery_country) || null;
  if (explicit) return String(explicit).toUpperCase().slice(0, 2);
  const lower = String(redactedText || "").toLowerCase();
  for (const [name, code] of Object.entries(DESTINATION_NAMES))
    if (lower.includes(name)) return code;
  return null;
}

function policyView(row) {
  let rule = {};
  try { rule = JSON.parse(row.rule_json || "{}"); } catch { rule = {}; }
  return { id: row.id, name: row.name, rule, version: row.version,
    status: row.status, created_by: row.created_by,
    created_at: row.created_at };
}
export async function handleListPolicies(db, url) {
  const history = url.searchParams.get("include_history") === "1";
  const rows = (await db.prepare(
    "SELECT * FROM policies " +
    (history ? "" : "WHERE status = 'active' ") +
    "ORDER BY name, version DESC").all()).results;
  return json({ policies: rows.map(policyView) });
}
// Strict per-policy rule shapes: unknown keys, stringly numbers,
// duplicates and hard-guardrail weakening are all rejected, so a
// published version can never silently change semantics the
// evaluator does not implement. pii_redaction.mandatory and
// agent_cannot_bind are invariants, not tunables.
const POLICY_RULE_KEYS = {
  confidence_threshold: ["auto", "review_floor"],
  price_sanity: ["min_ratio", "max_ratio"],
  export_control_review: ["destinations", "action"],
  pii_redaction: ["mandatory"],
  agent_cannot_bind: ["agent_can_bind"],
  mark_suppression: ["min_n"],
};
function validatePolicyRule(name, rule) {
  if (!rule || typeof rule !== "object" || Array.isArray(rule))
    return "rule must be a JSON object";
  const allowed = POLICY_RULE_KEYS[name] || [];
  const extra = Object.keys(rule).filter((k) => !allowed.includes(k));
  if (extra.length)
    return name + " rule has unknown key(s): " + extra.join(", ");
  if (JSON.stringify(rule).length > 2000)
    return "rule JSON must be <=2000 chars";
  const num01 = (v) => typeof v === "number" && Number.isFinite(v) &&
    v > 0 && v <= 1;
  if (name === "confidence_threshold" &&
      (!num01(rule.auto) || !num01(rule.review_floor) ||
       rule.review_floor > rule.auto))
    return "confidence_threshold needs numeric " +
      "0 < review_floor <= auto <= 1";
  if (name === "price_sanity" &&
      (typeof rule.min_ratio !== "number" ||
       typeof rule.max_ratio !== "number" ||
       !Number.isFinite(rule.min_ratio) ||
       !Number.isFinite(rule.max_ratio) ||
       !(rule.min_ratio > 0) || !(rule.max_ratio > rule.min_ratio) ||
       rule.max_ratio > 100))
    return "price_sanity needs numeric 0 < min_ratio < max_ratio <= 100";
  if (name === "export_control_review" &&
      (!Array.isArray(rule.destinations) ||
       rule.destinations.length < 1 ||
       rule.destinations.length > 50 ||
       new Set(rule.destinations).size !== rule.destinations.length ||
       rule.destinations.some((d) =>
         typeof d !== "string" || !/^[A-Z]{2}$/.test(d)) ||
       (rule.action !== undefined && rule.action !== "human_review")))
    return "export_control_review needs 1-50 unique ISO2 " +
      "destinations and action human_review";
  if (name === "pii_redaction" && rule.mandatory !== true)
    return "pii_redaction.mandatory must stay true (hard guardrail)";
  if (name === "agent_cannot_bind" && rule.agent_can_bind !== false)
    return "agent_cannot_bind.agent_can_bind must stay false " +
      "(hard guardrail)";
  if (name === "mark_suppression" &&
      (!Number.isInteger(rule.min_n) || rule.min_n < 1 ||
       rule.min_n > 1000))
    return "mark_suppression needs integer min_n 1-1000";
  return null;
}
// Shared publish core for the ADMIN_TOKEN API and the owner-session
// endpoint: validate, then ONE batch supersedes the previous active
// version and inserts the new version row (never edited in place),
// plus any caller statements (the owner audit row) in the same
// atomic batch. Concurrent publishers race on UNIQUE(name,version):
// the loser gets 409 and its batch (incl. supersede) rolls back.
export async function publishPolicyVersion(db, { actor, body,
    extraStmts } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return fail(400, "JSON body required", "invalid_body");
  const extraKeys = Object.keys(body)
    .filter((k) => !["name", "rule", "status"].includes(k));
  if (extraKeys.length)
    return fail(422, "unknown field(s): " + extraKeys.join(", "),
      "invalid_body");
  const name = typeof body.name === "string" ? body.name : "";
  if (!POLICY_NAMES.includes(name))
    return fail(422, "name must be one of " + POLICY_NAMES.join(", "),
      "invalid_policy_name");
  const ruleErr = validatePolicyRule(name, body.rule);
  if (ruleErr) return fail(422, ruleErr, "invalid_policy_rule");
  if (body.status !== undefined &&
      !["draft", "active"].includes(body.status))
    return fail(422, "status must be draft|active",
      "invalid_policy_status");
  const status = body.status === "draft" ? "draft" : "active";
  const [prev, prevActive] = await db.batch([
    db.prepare("SELECT MAX(version) AS v FROM policies WHERE name = ?")
      .bind(name),
    db.prepare("SELECT id, version FROM policies " +
      "WHERE name = ? AND status = 'active'").bind(name),
  ]);
  const version = (prev.results[0] && prev.results[0].v
    ? prev.results[0].v : 0) + 1;
  const id = "pol-" + name.replace(/_/g, "-") + "-v" + version;
  const when = nowIso();
  const superseded = status === "active" && prevActive.results[0]
    ? prevActive.results[0] : null;
  const stmts = [];
  if (status === "active")
    stmts.push(db.prepare(
      "UPDATE policies SET status = 'superseded' " +
      "WHERE name = ? AND status = 'active'").bind(name));
  stmts.push(db.prepare(
    "INSERT INTO policies (id, name, rule_json, version, status, " +
    "created_by, created_at) VALUES (?,?,?,?,?,?,?)")
    .bind(id, name, JSON.stringify(body.rule), version, status,
      actor, when));
  if (extraStmts)
    stmts.push(...extraStmts({ id, name, version, status, when,
      rule: body.rule, superseded }));
  try { await db.batch(stmts); } catch (err) {
    if (/unique|constraint/i.test(String(err && err.message || err)))
      return fail(409, "policy version was created concurrently; retry",
        "policy_version_conflict");
    throw err;
  }
  const row = await db.prepare("SELECT * FROM policies WHERE id = ?")
    .bind(id).first();
  return json({ policy: policyView(row),
    superseded: superseded
      ? { id: superseded.id, version: superseded.version } : null,
    note: "New version created; previous active version retained " +
      "as superseded, never edited in place." }, 201);
}
export async function handleCreatePolicy(db, env, request, auth, body) {
  if (auth.api_key)
    return fail(403, "api keys cannot change policy; a human " +
      "operator session is required", "api_key_cannot_change_policy");
  if (auth.agent)
    return fail(403, "agents cannot change policy", "forbidden");
  if (!await isAdminToken(request, env))
    return fail(403, "policy changes are operator-only " +
      "(x-admin-token required)", "admin_required");
  return publishPolicyVersion(db, { actor: auth.actor, body });
}

export async function handleActivatePolicy(db, env, request, auth, id) {
  if (auth.api_key || auth.agent)
    return fail(403, "policy changes are operator-only", "forbidden");
  if (!await isAdminToken(request, env))
    return fail(403, "policy changes are operator-only " +
      "(x-admin-token required)", "admin_required");
  const row = await db.prepare("SELECT * FROM policies WHERE id = ?")
    .bind(id).first();
  if (!row) return fail(404, "policy not found", "not_found");
  if (row.status === "active")
    return json({ policy: policyView(row), note: "Already active." });
  if (row.status !== "draft")
    return fail(409, "only a draft policy can be activated; create a " +
      "new version instead", "policy_not_draft");
  // Supersede current active + activate draft atomically; the
  // activate UPDATE is status-guarded so a concurrent decision wins.
  const out = await db.batch([
    db.prepare("UPDATE policies SET status = 'superseded' " +
      "WHERE name = ? AND status = 'active' AND id != ?")
      .bind(row.name, id),
    db.prepare("UPDATE policies SET status = 'active' " +
      "WHERE id = ? AND status = 'draft'").bind(id),
  ]);
  if (!out[1].meta || out[1].meta.changes !== 1)
    return fail(409, "policy state changed concurrently; reload",
      "policy_state_conflict");
  const fresh = await db.prepare("SELECT * FROM policies WHERE id = ?")
    .bind(id).first();
  return json({ policy: policyView(fresh),
    note: "Draft activated; previous active version superseded." });
}
