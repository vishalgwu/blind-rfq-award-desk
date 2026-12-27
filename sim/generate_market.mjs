// Deterministic Sample market generator for the scale simulation.
//
// Everything in this file is invented Sample data: 50 buyers and
// 50 sellers/dealers, their regions, company types, KYB states, trade
// plans and the messy documents they submit through. No real company,
// person, price quote or trade is represented. Reference prices below
// only anchor price dispersion around the cited public values already
// seeded in db/schema.sql (docs/DATA_SOURCES.md); simulated quotes are
// Sample data, never market data.
//
// Pure module: no I/O, no Date/Math.random. Same seed => same market.

// ------------------------------------------------------------------ RNG
// mulberry32: small, fast, seedable PRNG. Deterministic across runs.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];
export const intIn = (rng, lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));
// Roughly-normal multiplier around 1 (mean of 3 uniforms), clamped.
export function spread(rng, sigma = 0.09) {
  const z = (rng() + rng() + rng()) / 3; // 0..1, centred 0.5
  const mult = 1 + (z - 0.5) * 2 * sigma * 1.7;
  return Math.min(1.35, Math.max(0.68, mult));
}

// -------------------------------------------------------------- reference
// Cited public reference anchors (USD cents per 8-GPU node), mirroring
// db/schema.sql market_observations: A100/H100/H200 used reference
// values; B200/B300 midpoints of the cited ranges. Used ONLY to centre
// simulated Sample quote dispersion.
export const REFERENCE_CENTS = {
  A100: 9520000,    // $95,200 used reference
  H100: 19500000,   // $195,000 used reference
  H200: 34850000,   // $348,500 used reference (limited sample)
  B200: 41500000,   // midpoint of cited $360k-$470k new range
  B300: 46000000,   // midpoint of cited $400k-$520k new range
};
export const GPUS = Object.keys(REFERENCE_CENTS);
const GRADE_MULT = { A: 1.12, B: 1.0, C: 0.9 };

// ---------------------------------------------------------------- places
// delivery_state is the API's two-letter field; for non-US regions the
// simulation's human confirmer supplies the ISO country code there
// (the create-RFQ API accepts any non-empty string and uppercases it).
export const REGIONS = [
  { city: "Hong Kong", state: "HK", country: "Hong Kong", tz: "HKT" },
  { city: "Singapore", state: "SG", country: "Singapore", tz: "SGT" },
  { city: "Tokyo", state: "JP", country: "Japan", tz: "JST" },
  { city: "Frankfurt", state: "DE", country: "Germany", tz: "CET" },
  { city: "London", state: "GB", country: "United Kingdom", tz: "GMT" },
  { city: "Ashburn", state: "VA", country: "United States", tz: "ET" },
  { city: "Austin", state: "TX", country: "United States", tz: "CT" },
  { city: "Mumbai", state: "IN", country: "India", tz: "IST" },
];
// Product constraint discovered by simulation: RFQ delivery_state
// must be a USPS state code, so global participants deliver to US
// data-centre hubs. Home-region delivery (HK/SG/DE/IN...) is tested
// explicitly as an edge case in run_simulation.mjs.
export const DELIVERY_HUBS = [
  { city: "Ashburn", state: "VA" }, { city: "Austin", state: "TX" },
  { city: "Dallas", state: "TX" }, { city: "Phoenix", state: "AZ" },
  { city: "Chicago", state: "IL" }, { city: "Atlanta", state: "GA" },
  { city: "Boardman", state: "OR" }, { city: "New York", state: "NY" },
];
export const COMPANY_TYPES = [
  "neocloud", "enterprise", "fund", "university", "miner-exit", "lender",
];

// Submission channels. `source_type` is what the intake API accepts;
// JSON/TOML/WhatsApp/Hinglish/Cantonese notes have no dedicated
// source_type today and must ride in as text/phone_note (a measured gap).
export const CHANNELS = [
  { id: "excel_csv", source_type: "excel_csv", filename: "inventory.xlsx.csv" },
  { id: "pdf_text", source_type: "pdf_text", filename: "rfq.pdf" },
  { id: "json", source_type: "text", filename: "payload.json" },
  { id: "email", source_type: "email", filename: "message.eml" },
  { id: "phone_note", source_type: "phone_note", filename: null },
  { id: "image_ocr", source_type: "image_text", filename: "screenshot.png" },
  { id: "toml", source_type: "text", filename: "rfq.toml" },
  { id: "whatsapp", source_type: "phone_note", filename: null },
  { id: "hinglish", source_type: "phone_note", filename: null },
  { id: "cantonese_mix", source_type: "phone_note", filename: null },
];

const NAME_A = ["Harbour", "Meridian", "NorthPeak", "BlueRail", "Cinder",
  "Vector", "Atlas", "Kite", "Summit", "Orchid", "Granite", "Lagoon",
  "Pinnacle", "Quartz", "Sable", "Tundra", "Umbra", "Vertex", "Willow",
  "Zephyr"];
const NAME_B = ["Compute", "Systems", "Capital", "Cloud", "Labs",
  "Infrastructure", "Technologies", "Networks", "Holdings", "Works"];

// ------------------------------------------------------------ participants
// 50 buyers (role=buyer) + 50 sellers/dealers (role=dealer).
// KYB: 44 verified + 6 unverified per side (pending/rejected mix).
export function generateParticipants(seed = 20261226) {
  const rng = mulberry32(seed);
  const make = (prefix, role, i) => {
    const region = REGIONS[i % REGIONS.length];
    const type = COMPANY_TYPES[i % COMPANY_TYPES.length];
    // Deterministic unverified slots: every 8th-ish participant.
    const unverified = i % 8 === 3; // 6 per side
    return {
      id: `${prefix}-${String(i + 1).padStart(2, "0")}`,
      name: `${NAME_A[(i * 7 + (role === "dealer" ? 3 : 0)) % NAME_A.length]} ` +
        `${NAME_B[(i * 3 + (role === "dealer" ? 1 : 0)) % NAME_B.length]} ` +
        `${prefix.toUpperCase()}${i + 1} (Sample)`,
      index: i, role, // buyer | dealer (API roles)
      side: role === "buyer" ? "buy" : "sell",
      region, company_type: type,
      kyb_status: unverified ? (i % 16 === 3 ? "rejected" : "pending")
        : "verified",
      channel: CHANNELS[i % CHANNELS.length],
      joined_at: `2026-${String(1 + (i % 11)).padStart(2, "0")}-` +
        `${String(1 + (i % 27)).padStart(2, "0")}T00:00:00.000Z`,
      // Invented Sample contact details, used only inside PII test cases.
      contact_email: `desk${i + 1}@sample-${prefix}${i + 1}.example`,
      contact_phone: `+1 415-555-${String(100 + i)}`,
      street: `${100 + i * 7} Sample ${prefix.toUpperCase()}${i + 1} ${region.city} Industrial Road`,
      _rng_hint: rng(), // keeps stream alignment obvious; not used later
    };
  };
  const buyers = Array.from({ length: 50 }, (_, i) => make("buyer", "buyer", i));
  const sellers = Array.from({ length: 50 }, (_, i) => make("seller", "dealer", i));
  return { buyers, sellers, all: [...buyers, ...sellers] };
}

// --------------------------------------------------------------- trade plan
// One primary RFQ plan per participant: buyers buy, sellers sell.
export function planFor(participant, rng) {
  const gpu = pick(rng, GPUS);
  const grade = pick(rng, ["A", "B", "B", "C", "C"]);
  const quantity = pick(rng, [1, 2, 2, 4, 4, 6, 8, 8, 12, 16, 24, 32]);
  const warranty = pick(rng, [0, 6, 12, 12, 24, 36]);
  const lead = pick(rng, [14, 21, 30, 30, 45, 45, 60, 90]);
  const unit = Math.round(
    REFERENCE_CENTS[gpu] * GRADE_MULT[grade] * spread(rng, 0.07) / 1000) * 1000;
  return {
    side: participant.side, gpu, quantity, grade,
    warranty_months: warranty, max_lead_days: lead,
    unit_cents: unit, // asking/target anchor; quotes disperse around it
    delivery_city: DELIVERY_HUBS[participant.index % DELIVERY_HUBS.length].city,
    delivery_state: DELIVERY_HUBS[participant.index % DELIVERY_HUBS.length].state,
    delivery_street: participant.street,
  };
}

const dollars = (cents) => Math.round(cents / 100).toLocaleString("en-US");
const gradeWord = (g) => ({ A: "new sealed", B: "refurbished", C: "used" })[g];
const verb = (plan) => plan.side === "buy" ? "buy" : "sell";

// ------------------------------------------------------- document builders
// Each returns { content_text, expected } where expected is the ground
// truth the extractor should ideally recover. Deliberately messy:
// channels differ in structure, shorthand and OCR damage.
export function buildSubmission(participant, plan, rng) {
  const ch = participant.channel.id;
  const p = plan;
  const expected = {
    kind: p.side === "sell" && ch === "excel_csv" ? "inventory" : "rfq",
    side: p.side, gpu: p.gpu, quantity: p.quantity, grade: p.grade,
    warranty_months: p.warranty_months, max_lead_days: p.max_lead_days,
    unit_cents: p.unit_cents,
  };
  const cityState = `${p.delivery_city}, ${p.delivery_state}`;
  let content;
  switch (ch) {
    case "excel_csv": {
      // Excel export with messy headers + 2 extra inventory rows.
      const rows = [p,
        { ...p, gpu: pick(rng, GPUS), quantity: intIn(rng, 1, 16) },
        { ...p, gpu: pick(rng, GPUS), quantity: intIn(rng, 1, 8) }];
      content = "Model,Qty,Unit Price (USD),Condition,Warranty (months)," +
        "Lead Days,Location,Type\n" + rows.map((r) =>
          `${r.gpu},${r.quantity},${Math.round(r.unit_cents / 100)},` +
          `${r.grade},${r.warranty_months},${r.max_lead_days},` +
          `${r.delivery_state},${r.side}`).join("\n");
      expected.row_count = 3;
      break;
    }
    case "pdf_text":
      content = [
        `${participant.name}`, `Request for Quotation — AI Hardware`,
        ``, `We wish to ${verb(p)} ${p.quantity} x 8-GPU ${p.gpu} nodes.`,
        `Condition: grade ${p.grade} (${gradeWord(p.grade)}).`,
        `Warranty: ${p.warranty_months} months.`,
        `Lead time: ${p.max_lead_days} days maximum.`,
        `Unit price: $${dollars(p.unit_cents)} per node.`,
        `Delivery to ${cityState}.`,
        `Page 1 of 1 — extracted text, Sample document.`,
      ].join("\n");
      break;
    case "json":
      content = JSON.stringify({
        side: p.side, gpu: p.gpu, quantity: p.quantity, grade: p.grade,
        warranty_months: p.warranty_months,
        max_lead_days: p.max_lead_days, unit_cents: p.unit_cents,
        delivery_city: p.delivery_city, delivery_state: p.delivery_state,
      }, null, 2);
      break;
    case "email":
      content = [
        `From: ${participant.contact_email}`,
        `Subject: ${p.side === "buy" ? "RFQ" : "Fleet for sale"} — ` +
          `${p.quantity}x ${p.gpu}`,
        ``, `Hi team,`,
        p.side === "buy"
          ? `We are looking to buy ${p.quantity} nodes of ${p.gpu} ` +
            `(${gradeWord(p.grade)}, grade ${p.grade}).`
          : `We are selling ${p.quantity} nodes of ${p.gpu} ` +
            `(${gradeWord(p.grade)}, grade ${p.grade}) from our fleet.`,
        `Asking $${dollars(p.unit_cents)} per node, ` +
          `${p.warranty_months} months warranty, ` +
          `delivery in ${p.max_lead_days} days to ${cityState}.`,
        `Call me on ${participant.contact_phone}.`,
        `Regards, ${participant.name}`,
      ].join("\n");
      break;
    case "phone_note":
      content = `Phone note ${participant.region.tz}: caller wants to ` +
        `${verb(p)} ${p.quantity} x ${p.gpu} nodes, ${gradeWord(p.grade)}, ` +
        `warranty ${p.warranty_months} months, lead time ` +
        `${p.max_lead_days} days, around $${dollars(p.unit_cents)} a node, ` +
        `deliver to ${cityState}. Callback ${participant.contact_phone}.`;
      break;
    case "image_ocr": {
      // Screenshot OCR with classic character damage: 0->O, 1->l, $->S.
      const gpuOcr = p.gpu.replace(/0/g, "O");
      const priceOcr = "$" + dollars(p.unit_cents).replace(/0/g, "O");
      content = `[screenshot] ${verb(p).toUpperCase()} ${p.quantity}x ` +
        `${gpuOcr} nodes | ${gradeWord(p.grade)} | warranty ` +
        `${p.warranty_months} months | lead time ${p.max_lead_days} days | ` +
        `${priceOcr} / node | ship to ${cityState}`;
      break;
    }
    case "toml":
      content = [
        `# Sample RFQ file`, `side = "${p.side}"`, `gpu = "${p.gpu}"`,
        `quantity = ${p.quantity}`, `grade = "${p.grade}"`,
        `warranty_months = ${p.warranty_months}`,
        `max_lead_days = ${p.max_lead_days}`,
        `unit_price_usd = ${Math.round(p.unit_cents / 100)}`,
        `delivery_city = "${p.delivery_city}"`,
        `delivery_state = "${p.delivery_state}"`,
      ].join("\n");
      break;
    case "whatsapp":
      content = `hi, ${p.side === "buy" ? "need" : "selling"} ` +
        `${p.quantity}x ${p.gpu} ${gradeWord(p.grade)} pls, ` +
        `${p.warranty_months}mo warranty, delivery ${p.delivery_state} ` +
        `in ${p.max_lead_days} days, budget $${Math.round(p.unit_cents / 100000)}k/node 🙏`;
      break;
    case "hinglish":
      content = `bhai ${p.quantity} node ${p.gpu} ` +
        `${p.side === "buy" ? "chahiye" : "bechna hai"}, ` +
        `${gradeWord(p.grade)} wala, warranty ${p.warranty_months} months, ` +
        `${p.delivery_city} delivery ${p.max_lead_days} days mein, ` +
        `rate approx $${dollars(p.unit_cents)} per node chalega`;
      break;
    case "cantonese_mix":
      content = `${p.side === "buy" ? "想買" : "想賣"} ${p.quantity}x ` +
        `${p.gpu} ${gradeWord(p.grade)}, warranty ${p.warranty_months} ` +
        `months, ship to ${p.delivery_city}, lead time ` +
        `${p.max_lead_days} days, price $${dollars(p.unit_cents)} per node, ` +
        `唔該晒`;
      break;
    default:
      content = `${verb(p)} ${p.quantity} x ${p.gpu}`;
  }
  return {
    channel: ch, source_type: participant.channel.source_type,
    filename: participant.channel.filename, content_text: content,
    intent: "auto", expected,
  };
}

// Quote terms for a bidder on an RFQ: dispersed price, mostly compliant,
// a realistic minority breaking lead/warranty/grade or already expired.
export function quoteTerms(rng, rfqPlan, { forceCompliant = false } = {}) {
  const base = REFERENCE_CENTS[rfqPlan.gpu] * GRADE_MULT[rfqPlan.grade];
  const unit = Math.round(base * spread(rng, 0.10) / 1000) * 1000 + intIn(rng, 1, 999);
  const terms = {
    unit_cents: unit,
    shipping_cents: pick(rng, [0, 0, 150000, 400000, 900000]),
    grade: rfqPlan.grade,
    lead_days: Math.max(3, rfqPlan.max_lead_days - intIn(rng, 0, 14)),
    warranty_months: rfqPlan.warranty_months + pick(rng, [0, 0, 6, 12]),
    expires_at: null,
  };
  if (!forceCompliant) {
    const flaw = rng();
    if (flaw < 0.10) terms.lead_days = rfqPlan.max_lead_days + intIn(rng, 7, 60);
    else if (flaw < 0.18) terms.warranty_months =
      Math.max(0, rfqPlan.warranty_months - pick(rng, [6, 12]));
    else if (flaw < 0.23 && rfqPlan.grade !== "C")
      terms.grade = rfqPlan.grade === "A" ? "B" : "C";
    else if (flaw < 0.27) terms.expires_at = "2026-12-01T00:00:00.000Z";
  }
  return terms;
}
