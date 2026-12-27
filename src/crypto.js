// WebCrypto helpers: hashing, password KDF, constant-time compares.

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++)
    out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
export function bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export async function pbkdf2Hex(password, saltHex, iterations) {
  const key = await crypto.subtle.importKey("raw",
    new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: hexToBytes(saltHex),
      iterations }, key, 256);
  return bytesToHex(new Uint8Array(bits));
}
export function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" ||
      a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
// Constant-time compare for arbitrary-length secrets (admin token):
// hash both sides first so length/content never short-circuit.
async function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b)
    return false;
  const [ha, hb] = await Promise.all(
    [sha256Hex(a), sha256Hex(b)]);
  return timingSafeEqualHex(ha, hb);
}
export async function isAdminToken(request, env) {
  return !!(env && env.ADMIN_TOKEN) &&
    await timingSafeEqualStr(
      request.headers.get("x-admin-token") || "", env.ADMIN_TOKEN);
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(digest));
}

export function canonical(obj) {
  if (obj === null || typeof obj !== "object") return JSON.stringify(obj);
  if (Array.isArray(obj)) return "[" + obj.map(canonical).join(",") + "]";
  return "{" + Object.keys(obj).sort()
    .map((k) => JSON.stringify(k) + ":" + canonical(obj[k])).join(",") + "}";
}

export function hashOf(text) { // FNV-1a; only used to detect idempotency-key reuse
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}

export async function hmacHex(keyHex, text) {
  const key = await crypto.subtle.importKey("raw", hexToBytes(keyHex),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key,
    new TextEncoder().encode(text));
  return bytesToHex(new Uint8Array(sig));
}
