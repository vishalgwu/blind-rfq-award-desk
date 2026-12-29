// Login, sessions, and actor derivation. The actor/role always come
// from the server-side session, never from client role headers
// (test-only AUTH_ALLOW_HEADER_ACTORS=1 aside).

import { fail, json } from "./http.js";
import { bytesToHex, pbkdf2Hex, sha256Hex, timingSafeEqualHex } from "./crypto.js";
import {
  loginFailureClear, loginFailureGate, loginFailureRecord,
} from "./ratelimit.js";
import { nowIso, safeDecode, envNum } from "./util.js";

// Passwords verified with PBKDF2-HMAC-SHA256 against salted hashes;
// sessions are random tokens stored only as SHA-256 hashes, sent as
// an HttpOnly cookie (browser) or Bearer token (API clients).
// Market (public prices) needs no login.
const SESSION_COOKIE = "rfq_session";
function sessionTtlMs(env) {
  const h = envNum(env && env.SESSION_TTL_HOURS);
  // Floor of 0.25h: a near-zero TTL would log everyone out instantly.
  return (Number.isFinite(h) && h >= 0.25 && h <= 720 ? h : 12) * 3600e3;
}

// Host separation: SITE=main (buyer/dealer site) or SITE=owner
// (owner dashboard site), set in the two wrangler configs. Unset /
// empty = both surfaces (local dev + the test suites). A set but
// unknown value fails closed ("invalid"): a typo must never merge
// the owner and marketplace surfaces.
export function siteOf(env) {
  const s = env && env.SITE;
  if (s === undefined || s === null || s === "") return null;
  return s === "main" || s === "owner" ? s : "invalid";
}
export function siteConfigFail(env) {
  return siteOf(env) === "invalid"
    ? fail(503, "SITE is not configured correctly (must be main " +
        "or owner)", "site_not_configured")
    : null;
}
function sessionTokenFrom(request) {
  const authz = request.headers.get("authorization") || "";
  const m = authz.match(/^Bearer\s+(.+)$/i);
  if (m) return m[1].trim();
  const cookie = request.headers.get("cookie") || "";
  for (const part of cookie.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === SESSION_COOKIE) {
      return safeDecode(part.slice(eq + 1).trim());
      // malformed cookie decodes to itself = no session, never a 500
    }
  }
  return "";
}
function sessionCookie(token, env, request) {
  const secure = new URL(request.url).protocol === "https:";
  return SESSION_COOKIE + "=" + encodeURIComponent(token) +
    "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" +
    Math.floor(sessionTtlMs(env) / 1000) + (secure ? "; Secure" : "");
}
export function clearSessionCookie(request) {
  const secure = new URL(request.url).protocol === "https:";
  return SESSION_COOKIE + "=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0" +
    (secure ? "; Secure" : "");
}
// True when the session credential arrived as a cookie (not Bearer):
// only then is clearing the cookie on a 401 correct — a bad Bearer
// token must not log the browser out.
export function hasSessionCookie(request) {
  if (/^Bearer\s+/i.test(request.headers.get("authorization") || ""))
    return false;
  return new RegExp("(^|;)\\s*" + SESSION_COOKIE + "=")
    .test(request.headers.get("cookie") || "");
}
export function withDeadCookieCleared(request, res) {
  if (res && res.status === 401 && hasSessionCookie(request))
    res.headers.set("set-cookie", clearSessionCookie(request));
  return res;
}
// A browser fetch POST always carries Origin and/or Sec-Fetch-*;
// non-browser API clients (curl, tests, agents) carry neither.
// Browser logins are cookie-only: the token is never echoed into
// JSON where page JS (or an XSS) could read it past HttpOnly.
function isBrowserRequest(request) {
  return !!(request.headers.get("origin") ||
    request.headers.get("sec-fetch-site") ||
    request.headers.get("sec-fetch-mode"));
}
function userView(row) {
  return { id: row.user_id, email: row.email,
    participant_id: row.participant_id ?? null,
    name: row.name || row.display_name || null,
    role: row.role || "owner",
    sample_account: !!row.is_sample };
}
export async function sessionAuth(request, db) {
  const token = sessionTokenFrom(request);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  // Owner/controller session: role 'owner', actor 'owner-1', no
  // participant row. Router restricts it to /api/owner/* (+ auth/me,
  // health, market); it can never trade.
  const ownerRow = await db.prepare(
    "SELECT s.expires_at, s.revoked_at, u.id AS user_id, u.email, " +
    "u.display_name, u.is_sample FROM owner_sessions s " +
    "JOIN owner_users u ON u.id = s.user_id WHERE s.token_hash = ?")
    .bind(tokenHash).first();
  if (ownerRow) {
    if (ownerRow.revoked_at ||
        !(Date.parse(ownerRow.expires_at) > Date.now()))
      return fail(401, "session expired or invalid; log in again",
        "session_invalid");
    return { role: "owner", actor: "owner-1", participant: null,
      user: userView(ownerRow),
      session_expires_at: ownerRow.expires_at };
  }
  const row = await db.prepare(
    "SELECT s.expires_at, s.revoked_at, u.id AS user_id, u.email, " +
    "u.participant_id, u.is_sample, p.name, p.role, p.kyb_status " +
    "FROM sessions s JOIN users u ON u.id = s.user_id " +
    "JOIN participants p ON p.id = u.participant_id " +
    "WHERE s.token_hash = ?")
    .bind(tokenHash).first();
  if (!row || row.revoked_at ||
      !(Date.parse(row.expires_at) > Date.now()))
    return fail(401, "session expired or invalid; log in again",
      "session_invalid");
  if (row.kyb_status !== "verified")
    return fail(403, "participant is not KYB-verified", "not_verified");
  return { role: row.role, actor: row.participant_id,
    participant: { id: row.participant_id, name: row.name,
      role: row.role, kyb_status: row.kyb_status },
    user: userView(row), session_expires_at: row.expires_at };
}
// Test-only header actors (existing suites/sim/bench). Never enable in
// production: anyone could then impersonate any participant.
async function headerAuth(request, db, { required = true } = {}) {
  const role = (request.headers.get("x-role") || "").toLowerCase();
  const actor = request.headers.get("x-actor") || "";
  if (!role) {
    if (!required) return { role: "market", actor: null };
    return fail(401, "login required", "unauthorized");
  }
  if (!["buyer", "dealer", "market"].includes(role))
    return fail(401, "unknown role: " + role, "unauthorized");
  if (role === "market") return { role, actor: null };
  if (!actor)
    return fail(401, "x-actor header required for role " + role, "unauthorized");
  const p = await db.prepare(
    "SELECT id, name, role, kyb_status FROM participants WHERE id = ?")
    .bind(actor).first();
  if (!p || p.role !== role)
    return fail(401, "unknown " + role + " actor: " + actor, "unauthorized");
  if (p.kyb_status !== "verified")
    return fail(403, "participant is not KYB-verified", "not_verified");
  return { role, actor, participant: p };
}
export async function authenticate(request, db, env, { required = true } = {}) {
  const fromSession = await sessionAuth(request, db);
  if (fromSession) return fromSession; // auth object or 401/403 Response
  if (env && env.AUTH_ALLOW_HEADER_ACTORS === "1")
    return headerAuth(request, db, { required });
  // No session: public Market view only. x-role/x-actor are ignored —
  // they cannot impersonate a buyer or dealer.
  if (!required) return { role: "market", actor: null };
  return fail(401, "login required", "unauthorized");
}
export async function handleLogin(db, env, request, body) {
  const siteFail = siteConfigFail(env);
  if (siteFail) return siteFail;
  const email = String((body && body.email) || "").trim().toLowerCase();
  const password = String((body && body.password) || "");
  if (!email || !password || email.length > 254 || password.length > 512)
    return fail(401, "invalid email or password", "invalid_credentials");
  const throttled = loginFailureGate(request, email);
  if (throttled) return throttled;
  let row = await db.prepare(
    "SELECT u.id AS user_id, u.email, u.participant_id, u.is_sample, " +
    "u.password_hash, u.password_salt, u.iterations, p.name, p.role, " +
    "p.kyb_status FROM users u JOIN participants p " +
    "ON p.id = u.participant_id WHERE u.email = ?")
    .bind(email).first();
  let isOwner = false;
  if (!row) {
    row = await db.prepare(
      "SELECT id AS user_id, email, display_name, is_sample, " +
      "password_hash, password_salt, iterations FROM owner_users " +
      "WHERE email = ?").bind(email).first();
    isOwner = !!row;
  }
  // Always run PBKDF2 (dummy salt for unknown email) so response time
  // does not reveal whether the account exists.
  const presented = await pbkdf2Hex(password,
    row ? row.password_salt : "00000000000000000000000000000000",
    row ? row.iterations : 100000);
  if (!row || !timingSafeEqualHex(presented, row.password_hash)) {
    loginFailureRecord(request, email);
    return fail(401, "invalid email or password", "invalid_credentials");
  }
  loginFailureClear(request, email);
  if (!isOwner && row.kyb_status !== "verified")
    return fail(403, "participant is not KYB-verified", "not_verified");
  // Host separation: the owner account only signs in on the owner
  // site, buyer/dealer accounts only on the main site (when SITE is
  // set; unset = both, for local dev/tests).
  const site = siteOf(env);
  if (site === "main" && isOwner)
    return fail(403, "owner account signs in on the owner dashboard " +
      "site, not the marketplace site", "wrong_site");
  if (site === "owner" && !isOwner)
    return fail(403, "buyer/dealer accounts sign in on the " +
      "marketplace site, not the owner dashboard site", "wrong_site");
  const token = "ses_" + crypto.randomUUID().replace(/-/g, "") +
    crypto.randomUUID().replace(/-/g, "");
  const when = nowIso();
  const expires = new Date(Date.now() + sessionTtlMs(env)).toISOString();
  const sessTable = isOwner ? "owner_sessions" : "sessions";
  const userTable = isOwner ? "owner_users" : "users";
  await db.batch([
    db.prepare("DELETE FROM " + sessTable + " WHERE expires_at <= ?")
      .bind(when),
    // One live session per user: a new login revokes every prior
    // session for the same account (other devices/tokens die here).
    // Sample-account switching is logout-first and different users,
    // so demo cycling is unaffected.
    db.prepare("UPDATE " + sessTable +
      " SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
      .bind(when, row.user_id),
    db.prepare("INSERT INTO " + sessTable +
      " (token_hash, user_id, created_at, expires_at, last_seen_at) " +
      "VALUES (?,?,?,?,?)")
      .bind(await sha256Hex(token), row.user_id, when, expires, when),
    db.prepare("UPDATE " + userTable +
      " SET last_login_at = ? WHERE id = ?").bind(when, row.user_id),
  ]);
  // Browser cookie logins never see the token in JSON (HttpOnly
  // would be pointless otherwise). Non-browser API clients get it
  // for Authorization-header use; x-return-session-token: 1 is the
  // explicit opt-in spelling, ignored for browser requests.
  const browser = isBrowserRequest(request);
  const payload = { user: userView(row), expires_at: expires,
    note: browser
      ? "Signed in via the HttpOnly session cookie."
      : "API clients may send session_token in the Authorization " +
        "header; browser sessions use the HttpOnly cookie and " +
        "never receive the token in JSON." };
  if (!browser) payload.session_token = token;
  const res = json(payload);
  res.headers.set("set-cookie", sessionCookie(token, env, request));
  return res;
}
export async function handleLogout(db, request) {
  const token = sessionTokenFrom(request);
  if (token) {
    const tokenHash = await sha256Hex(token);
    await db.batch([
      db.prepare("UPDATE sessions SET revoked_at = ? " +
        "WHERE token_hash = ? AND revoked_at IS NULL")
        .bind(nowIso(), tokenHash),
      db.prepare("UPDATE owner_sessions SET revoked_at = ? " +
        "WHERE token_hash = ? AND revoked_at IS NULL")
        .bind(nowIso(), tokenHash),
    ]);
  }
  const res = json({ ok: true });
  res.headers.set("set-cookie", clearSessionCookie(request));
  return res;
}
export async function handleMe(db, request) {
  const auth = await sessionAuth(request, db);
  if (!auth)
    return withDeadCookieCleared(request,
      fail(401, "login required", "unauthorized"));
  if (auth instanceof Response)
    return withDeadCookieCleared(request, auth);
  return json({ user: auth.user, expires_at: auth.session_expires_at });
}
// Change password (makes a KYB temporary password actually
// temporary). Session required; Sample accounts are locked so the
// public prefilled demo logins keep working. Other sessions for
// the account are revoked; the current session stays signed in.
export async function handleChangePassword(db, env, request, body) {
  const siteFail = siteConfigFail(env);
  if (siteFail) return siteFail;
  const auth = await sessionAuth(request, db);
  if (!auth) return withDeadCookieCleared(request,
    fail(401, "login required", "unauthorized"));
  if (auth instanceof Response)
    return withDeadCookieCleared(request, auth);
  const site = siteOf(env);
  if ((site === "main" && auth.role === "owner") ||
      (site === "owner" && auth.role !== "owner"))
    return fail(403, "this account signs in on the other site",
      "wrong_site");
  if (auth.user.sample_account)
    return fail(403, "Sample account passwords are public demo " +
      "credentials and cannot be changed", "sample_account_locked");
  const current = String((body && body.current_password) || "");
  const next = String((body && body.new_password) || "");
  if (next.length < 12 || next.length > 512)
    return fail(422, "new_password must be 12-512 chars",
      "invalid_password");
  if (next === current)
    return fail(422, "new_password must differ from current_password",
      "invalid_password");
  const isOwner = auth.role === "owner";
  const userTable = isOwner ? "owner_users" : "users";
  const sessTable = isOwner ? "owner_sessions" : "sessions";
  const row = await db.prepare(
    "SELECT password_hash, password_salt, iterations FROM " +
    userTable + " WHERE id = ?").bind(auth.user.id).first();
  if (!row) return fail(401, "login required", "unauthorized");
  const presented = await pbkdf2Hex(current, row.password_salt,
    row.iterations);
  if (!timingSafeEqualHex(presented, row.password_hash))
    return fail(401, "current password is incorrect",
      "invalid_credentials");
  const salt = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  const hash = await pbkdf2Hex(next, salt, 100000);
  const currentHash = await sha256Hex(sessionTokenFrom(request));
  await db.batch([
    db.prepare("UPDATE " + userTable +
      " SET password_hash = ?, password_salt = ?, iterations = ? " +
      "WHERE id = ?").bind(hash, salt, 100000, auth.user.id),
    db.prepare("UPDATE " + sessTable +
      " SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL " +
      "AND token_hash != ?")
      .bind(nowIso(), auth.user.id, currentHash),
  ]);
  return json({ ok: true,
    note: "Password changed; other sessions for this account " +
      "were revoked." });
}
