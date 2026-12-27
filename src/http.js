// JSON responses and security headers for the API.

import { sha256Hex } from "./crypto.js";

// Security headers for every API (JSON) response. Static HTML assets
// carry their own set via web/_headers + owner/_headers; API JSON is
// never a document, so CSP denies everything and framing is denied
// outright. HSTS matches the asset headers (no preload: workers.dev
// subdomain; browsers ignore it over plain http).
const API_SECURITY_HEADERS = {
  "content-security-policy": "default-src 'none'; sandbox",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
};
export function json(body, status = 200) {
  // Default: private, never shared-cached. The session decides what a
  // response contains, so Vary on it and no-store by default;
  // only explicitly public GETs use jsonCached() below.
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8",
      "cache-control": "private, no-store",
      vary: "authorization, cookie, x-role, x-actor, x-agent-uid",
      ...API_SECURITY_HEADERS },
  });
}
// Public, actor-independent GETs (market, history, participants):
// strong ETag from the exact body + shared-cache freshness with
// stale-while-revalidate. If-None-Match short-circuits to 304 with no
// body. Never use for dealer/buyer-private data.
export async function jsonCached(request, body) {
  const text = JSON.stringify(body);
  const etag = '"' + await sha256Hex(text) + '"';
  const headers = { "content-type": "application/json; charset=utf-8",
    "cache-control": "public, max-age=60, s-maxage=300, " +
      "stale-while-revalidate=600",
    etag, ...API_SECURITY_HEADERS };
  const inm = request.headers.get("if-none-match") || "";
  if (inm.split(",").map((t) => t.trim()).includes(etag) || inm.trim() === "*")
    return new Response(null, { status: 304, headers });
  return new Response(text, { status: 200, headers });
}
export function fail(status, error, code, extra = {}) {
  return json({ error, code, ...extra }, status);
}
