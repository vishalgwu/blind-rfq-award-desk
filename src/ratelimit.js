// In-memory fixed-window rate limiting (per isolate).

import { fail } from "./http.js";
import { envNum } from "./util.js";

// Not a distributed quota — platform rate-limit rules are the hard
// ceiling). Intake/PDF parsing is the expensive path, so it gets the
// tighter cap. Caps are env-tunable; defaults suit free-tier CPU.
// Login stays 120/min per IP so rapid Sample-account demo cycling
// (logout -> login as another portal) never trips it; credential
// stuffing is throttled per account on FAILURES only (see
// loginFailure* below), so successful demo logins are unaffected.
const _rateBuckets = new Map();
function clientIp(request) {
  return request.headers.get("cf-connecting-ip") ||
    (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    "unknown";
}
function rateBucket(key, windowMs = 60000) {
  const now = Date.now();
  let b = _rateBuckets.get(key);
  if (!b || now - b.start >= windowMs) {
    b = { start: now, count: 0 };
    _rateBuckets.set(key, b);
    if (_rateBuckets.size > 10000) // bound memory under IP churn
      for (const [k, v] of _rateBuckets)
        if (now - v.start >= windowMs) _rateBuckets.delete(k);
  }
  return b;
}
function rateLimitedFail(bucket, windowMs = 60000) {
  return fail(429, "rate limit exceeded; retry shortly", "rate_limited",
    { retry_after_seconds: Math.max(1,
      Math.ceil((bucket.start + windowMs - Date.now()) / 1000)) });
}
export function rateLimit(request, env, path, method) {
  const mutating = ["POST", "PUT", "PATCH", "DELETE"].includes(method);
  // Expensive GETs: audit/verify re-hashes the whole agent-action
  // chain; feedback stats/eval-export scan all of the caller's rows,
  // owner feedback scans every participant's feedback + intakes.
  const expensiveGet = method === "GET" &&
    (path === "/api/audit/verify" || path === "/api/feedback/stats" ||
     path === "/api/feedback/eval-export" ||
     path === "/api/owner/feedback");
  if (!mutating && !expensiveGet) return null;
  const intake = path === "/api/intake" || path === "/api/intake/pdf";
  const login = path === "/api/auth/login";
  // Public KYB application: unauthenticated and creates a pending
  // row, so it gets the tightest cap.
  const apply = path === "/api/participants/apply";
  const capEnv = envNum(env && (expensiveGet
    ? env.RATE_LIMIT_EXPENSIVE_GET_PER_MIN : intake
    ? env.RATE_LIMIT_INTAKE_PER_MIN : login
    ? env.RATE_LIMIT_LOGIN_PER_MIN : apply
    ? env.RATE_LIMIT_APPLY_PER_MIN : env.RATE_LIMIT_WRITE_PER_MIN));
  const cap = Number.isInteger(capEnv) && capEnv > 0 && capEnv <= 100000
    ? capEnv : (expensiveGet
      ? (path === "/api/audit/verify" ? 30 : 60)
      : intake ? 120 : login ? 120 : apply ? 10 : 300);
  const key = (expensiveGet ? "expensive-get:" + path + ":"
    : intake ? "intake:" : login ? "login:" : apply ? "apply:"
    : "write:") +
    clientIp(request);
  const b = rateBucket(key);
  b.count += 1;
  return b.count <= cap ? null : rateLimitedFail(b);
}
// Per-account login throttle: failed attempts only. 20 failures/min
// for one email from one IP, 60/min for one email from anywhere
// (distributed stuffing), then 429 until the window rolls. Keyed by
// the PRESENTED email whether or not the account exists, so the 429
// is not an account-existence oracle. A successful login clears the
// email+IP bucket; demo cycling (all successes) never accumulates.
const LOGIN_FAIL_PER_IP_CAP = 20;
const LOGIN_FAIL_PER_ACCOUNT_CAP = 60;
export function loginFailureGate(request, email) {
  const perIp = rateBucket("login-fail-ip:" + email + ":" +
    clientIp(request));
  if (perIp.count >= LOGIN_FAIL_PER_IP_CAP)
    return rateLimitedFail(perIp);
  const perAccount = rateBucket("login-fail-acct:" + email);
  if (perAccount.count >= LOGIN_FAIL_PER_ACCOUNT_CAP)
    return rateLimitedFail(perAccount);
  return null;
}
export function loginFailureRecord(request, email) {
  rateBucket("login-fail-ip:" + email + ":" + clientIp(request)).count++;
  rateBucket("login-fail-acct:" + email).count++;
}
export function loginFailureClear(request, email) {
  _rateBuckets.delete("login-fail-ip:" + email + ":" +
    clientIp(request));
}
