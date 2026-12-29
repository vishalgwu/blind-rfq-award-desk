// Shared constants and pure domain helpers. Money is integer cents
// everywhere; condition terms are canonical NEW/REFURBISHED/USED/AS_IS
// (legacy grades A/B/C/D are accepted on input and mapped).

import { envNum } from "./util.js";

export const VERSION = "1.2.21";
// Workers freeze Date at module scope (epoch); stamp lazily on
// first request in this isolate instead.
let _startedAt = null;
export function startedAt() {
  if (!_startedAt) _startedAt = new Date().toISOString();
  return _startedAt;
}
export function uptimeSeconds() {
  return Math.max(0, Math.floor((Date.now() -
    Date.parse(startedAt())) / 1000));
}
export const GPU_CATALOG = ["A100", "H100", "H200", "B200", "B300"];
// Catalog wiring (src/catalog.json slugs, embedded so the Worker stays
// dependency-free; keep in sync with catalog.json — tests check slugs).
// sku -> [asset_type, gpu label]. Bare/node/rack across NVIDIA/AMD/Intel:
// comparability starts with naming the exact asset being quoted.
export const CATALOG_SKUS = {
  "a100-80gb-bare": ["bare", "A100"], "a100-80gb-node-8": ["node", "A100"],
  "h100-sxm5-bare": ["bare", "H100"], "h100-sxm5-node-8": ["node", "H100"],
  "h200-sxm5-bare": ["bare", "H200"], "h200-sxm5-node-8": ["node", "H200"],
  "b200-sxm6-bare": ["bare", "B200"], "b200-sxm6-node-8": ["node", "B200"],
  "b300-sxm6-bare": ["bare", "B300"], "b300-sxm6-node-8": ["node", "B300"],
  "mi300x-bare": ["bare", "MI300X"], "mi300x-node-8": ["node", "MI300X"],
  "mi325x-bare": ["bare", "MI325X"], "mi325x-node-8": ["node", "MI325X"],
  "mi355x-bare": ["bare", "MI355X"], "mi355x-node-8": ["node", "MI355X"],
  "gaudi-3-bare": ["bare", "GAUDI3"], "gaudi-3-node-8": ["node", "GAUDI3"],
  "gaudi-3-pcie-bare": ["bare", "GAUDI3"],
  "gb200-nvl72-rack": ["rack", "B200"],
  "gb300-nvl72-rack": ["rack", "B300"],
};
// Own-property lookup only: CATALOG_SKUS["__proto__"] / ["constructor"]
// would otherwise return inherited objects (truthy, non-iterable) and
// crash destructuring with a 500 instead of a clean 422.
export function catalogSkuEntry(sku) {
  return typeof sku === "string" && Object.hasOwn(CATALOG_SKUS, sku)
    ? CATALOG_SKUS[sku] : null;
}
export const ASSET_TYPES = ["bare", "node", "rack"];
export const COOLING_TYPES = ["air", "liquid_direct", "liquid_rear_door", "hybrid"];
export const NIC_GBPS = [25, 50, 100, 200, 400, 800, 1600];
export const QUOTE_DEADLINE_HOURS = 48; // firm quotes within 48 hours
export function platformFeeBps(env) {
  const n = envNum(env && env.PLATFORM_FEE_BPS);
  return Number.isInteger(n) && n >= 0 && n <= 1000 ? n : 100; // 1%
}

// Hard bounds (mirrored in db/schema.sql CHECKs): money caps keep every
// total inside JS safe-integer and SQLite int64 range at quantity 1000.
export const MAX_CENTS = 1e12; // $10B per node / shipping line, far above catalog
export const MAX_WARRANTY_MONTHS = 120;
export const MAX_LEAD_DAYS = 730;
export const USPS_STATES = new Set(("AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN " +
  "IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA " +
  "RI SC SD TN TX UT VT VA WA WV WI WY").split(" "));
// ISO 3166-1 alpha-2 codes (delivery_country). DE/IN etc. are countries
// here; a US state is only ever read as a state in a US context.
export const ISO_COUNTRIES = new Set(("AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX " +
  "AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC " +
  "CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC " +
  "EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP " +
  "GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE " +
  "JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV " +
  "LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ " +
  "NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS " +
  "PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR " +
  "SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG " +
  "UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW").split(" "));

// Canonical condition terminology: NEW > REFURBISHED > USED > AS_IS.
// The API and UI only ever display these terms. Legacy letter grades
// are accepted on every input path and mapped (A=NEW, B=REFURBISHED,
// C=USED, D=AS_IS); stored legacy grade columns are a mirror only --
// the canonical condition_minimum/condition columns are authoritative
// (AS_IS mirrors to 'C', the closest legacy lane, because databases
// created before AS_IS existed CHECK grade IN ('A','B','C') and a
// table rebuild is not safe to run lazily on D1; fresh schemas widen
// the CHECK). Reads fall back to mapping the legacy letter, so rows
// written before the canonical columns existed display correctly.
export const CONDITION_RANK = { NEW: 4, REFURBISHED: 3, USED: 2, AS_IS: 1 };
const LEGACY_GRADE_TO_CONDITION = {
  A: "NEW", B: "REFURBISHED", C: "USED", D: "AS_IS" };
export const CONDITION_TO_LEGACY_GRADE = {
  NEW: "A", REFURBISHED: "B", USED: "C", AS_IS: "C" };
const CONDITION_ALIASES = {
  NEW: "NEW", SEALED: "NEW", NEW_SEALED: "NEW",
  REFURBISHED: "REFURBISHED", REFURB: "REFURBISHED",
  LIKE_NEW: "REFURBISHED",
  USED: "USED", PRE_OWNED: "USED", USED_TESTED: "USED",
  AS_IS: "AS_IS",
};
export function normalizeCondition(value) {
  if (typeof value !== "string") return null;
  const v = value.trim().toUpperCase().replace(/[\s-]+/g, "_");
  return LEGACY_GRADE_TO_CONDITION[v] || CONDITION_ALIASES[v] || null;
}
// Effective canonical condition of a stored row: canonical column
// first, legacy letter mapped as fallback (pre-migration rows).
export function conditionOf(row, canonicalKey, legacyKey) {
  if (!row) return null;
  return normalizeCondition(row[canonicalKey]) ||
    normalizeCondition(row[legacyKey]);
}
// Market-observation condition: canonical term, except rental rows
// whose condition is genuinely not applicable ('n/a' is kept as-is).
export function marketCondition(value) {
  return normalizeCondition(value) ||
    (typeof value === "string" && value.trim() ? value.trim() : null);
}
export const SETTLEMENT_TRANSITIONS = {
  confirmed: ["payment_secured", "cancelled"],
  payment_secured: ["shipped", "cancelled", "disputed"],
  shipped: ["delivered", "disputed"],
  delivered: ["inspection_passed", "inspection_failed", "disputed"],
  inspection_passed: ["settled", "disputed"],
  inspection_failed: ["disputed", "cancelled"],
  // Disputed trades can never settle-release escrow directly; the only
  // exit is cancellation/refund (arbitration is an operator process).
  disputed: ["cancelled"],
  settled: [],
  cancelled: [],
};
// Statuses where buyer funds sit in escrow (paid, not yet released/refunded).
export const ESCROW_STATUSES = [
  "payment_secured", "shipped", "delivered",
  "inspection_passed", "inspection_failed", "disputed",
];
