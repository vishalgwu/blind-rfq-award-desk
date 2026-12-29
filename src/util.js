// Small pure helpers with no domain knowledge.

export const nowIso = () => new Date().toISOString();
export const uid = (prefix) =>
  prefix + "-" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
export const isInt = (v) => Number.isInteger(v);

// Strict pagination: digits only, no parseInt coercion of "1.5"/"1e9".
export function pageParam(url, name, fallback, min, max) {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw)) return null;
  const v = Number(raw);
  return v >= min && v <= max ? v : null;
}

// Strict env number: full-string numeric only ("12abc" is invalid,
// not 12), so a typo'd var falls back instead of silently coercing.
export function envNum(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  if (typeof v !== "string" || !/^-?\d+(\.\d+)?$/.test(v.trim()))
    return NaN;
  return Number(v.trim());
}

export function medianCents(values) {
  const v = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : Math.round((v[mid - 1] + v[mid]) / 2);
}

export function safeDecode(v) {
  try { return decodeURIComponent(v); } catch { return v; }
}

export function parseJsonSafe(text, fallback) {
  try { return JSON.parse(text || ""); } catch { return fallback; }
}
