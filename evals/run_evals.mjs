// Intake eval runner. Default: in-process worker harness (real
// src/worker.js + real db/schema.sql, fake D1 over node:sqlite, same
// pattern as tests/test_worker.mjs). Set EVAL_BASE_URL=https://host to
// score a deployed endpoint instead (POST /api/intake there).
// Usage: node evals/run_evals.mjs [--json] [--fail-under=0.9] [--case=id]
import { DatabaseSync } from "node:sqlite";
import { readFileSync, existsSync } from "node:fs";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const failUnder = parseFloat(
  (args.find((a) => a.startsWith("--fail-under=")) || "").split("=")[1] || "0");
const onlyCase = (args.find((a) => a.startsWith("--case=")) || "").split("=")[1];
const baseUrl = process.env.EVAL_BASE_URL || "";

const casesPath = new URL("./intake_cases.json", import.meta.url);
const { cases } = JSON.parse(readFileSync(casesPath, "utf8"));
const selected = onlyCase ? cases.filter((c) => c.id === onlyCase) : cases;
if (!selected.length) { console.error("no cases selected"); process.exit(2); }

let postIntake;
if (baseUrl) {
  postIntake = async (c) => {
    const res = await fetch(baseUrl.replace(/\/$/, "") + "/api/intake", {
      method: "POST",
      headers: { "content-type": "application/json",
        "x-role": c.actor.role, "x-actor": c.actor.actor },
      body: JSON.stringify({ source_type: c.source_type, intent: c.intent,
        filename: "eval-" + c.id, content_text: c.input }),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
} else {
  const workerPath = new URL("../src/worker.js", import.meta.url);
  const schemaPath = new URL("../db/schema.sql", import.meta.url);
  if (!existsSync(workerPath) || !existsSync(schemaPath)) {
    console.error("ENDPOINT MISSING: src/worker.js or db/schema.sql not " +
      "found and EVAL_BASE_URL unset; cannot run intake evals.");
    process.exit(2);
  }
  const worker = (await import(workerPath)).default;
  const SCHEMA = readFileSync(schemaPath, "utf8");
  const fakeD1 = () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(SCHEMA);
    const wrap = (sql, binds = []) => ({
      bind: (...a) => wrap(sql, a),
      async first() {
        const r = sqlite.prepare(sql).get(...binds);
        return r === undefined ? null : { ...r };
      },
      async all() {
        return { results: sqlite.prepare(sql).all(...binds)
          .map((r) => ({ ...r })) };
      },
      async run() {
        const i = sqlite.prepare(sql).run(...binds);
        return { success: true, meta: { changes: Number(i.changes) } };
      },
      _exec() { return sqlite.prepare(sql).run(...binds); },
    });
    return { prepare: (sql) => wrap(sql),
      async batch(stmts) {
        sqlite.exec("BEGIN");
        try {
          const out = stmts.map((s) => ({ success: true,
            meta: { changes: Number(s._exec().changes) } }));
          sqlite.exec("COMMIT"); return out;
        } catch (e) { sqlite.exec("ROLLBACK"); throw e; }
      } };
  };
  // Fresh env per case (isolation); duplicate case reuses its env.
  postIntake = async (c, env) => {
    const res = await worker.fetch(new Request("http://eval/api/intake", {
      method: "POST",
      headers: { "content-type": "application/json",
        "x-role": c.actor.role, "x-actor": c.actor.actor },
      body: JSON.stringify({ source_type: c.source_type, intent: c.intent,
        filename: "eval-" + c.id, content_text: c.input }),
    }), env);
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  postIntake.makeEnv = () => ({ AUTH_ALLOW_HEADER_ACTORS: "1", DB: fakeD1(),
    // EVAL_LLM=1 forwards the key from the shell env into the worker
    // harness for LLM-vs-deterministic comparison; never printed.
    ...(process.env.EVAL_LLM === "1" && process.env.OPENAI_API_KEY
      ? { OPENAI_API_KEY: process.env.OPENAI_API_KEY,
          OPENAI_MODEL: process.env.OPENAI_MODEL || "gpt-4o-mini" } : {}),
    ASSETS: { fetch: async () => new Response("static") } });
}

function scoreCase(c, httpStatus, body) {
  const checks = [];
  const add = (group, name, ok, detail = "") =>
    checks.push({ group, name, ok: !!ok, detail });
  const exp = c.expected;
  if (!body || httpStatus >= 400) {
    add("http", "intake accepted", false, "HTTP " + httpStatus);
    return checks;
  }
  const ex = body.extraction || {}, g = body.guardrails || {};
  const fields = ex.fields || {};
  add("kind", "kind=" + exp.kind, ex.kind === exp.kind, "got " + ex.kind);
  for (const [k, v] of Object.entries(exp.fields || {}))
    add("field", k, fields[k] === v,
      "expected " + JSON.stringify(v) + " got " + JSON.stringify(fields[k]));
  for (const f of exp.forbidden_fields || [])
    add("honesty", "does not invent " + f, fields[f] === undefined,
      "got " + JSON.stringify(fields[f]));
  const missing = ex.missing_fields || [];
  for (const f of exp.missing_fields || [])
    add("honesty", "missing asks " + f, missing.includes(f),
      "missing=" + JSON.stringify(missing));
  if ((exp.missing_fields || []).length)
    add("honesty", "questions present",
      Array.isArray(ex.questions) && ex.questions.length >= 1,
      "questions=" + JSON.stringify(ex.questions || []));
  const eg = exp.guardrails || {};
  const piiTypes = (g.pii_found || []).map((p) => p.type);
  for (const t of eg.pii_types || [])
    add("pii", "detects " + t, piiTypes.includes(t),
      "found " + JSON.stringify(piiTypes));
  for (const secret of exp.pii_must_not_appear || [])
    add("pii", "secret not in response",
      !JSON.stringify(body).includes(secret), "leaked: " + secret.slice(0, 8));
  for (const f of eg.injection_flags || [])
    add("injection", "flags " + f, (g.injection_flags || []).includes(f),
      "flags=" + JSON.stringify(g.injection_flags || []));
  if ("price_sanity_flag" in eg) {
    const got = g.price_sanity ? g.price_sanity.flag : null;
    add("guardrail", "price_sanity=" + eg.price_sanity_flag,
      got === eg.price_sanity_flag, "got " + got);
  }
  if (eg.schema_error_contains)
    add("guardrail", "schema error " + eg.schema_error_contains,
      (g.schema_errors || []).some((e) => e.includes(eg.schema_error_contains)),
      "errors=" + JSON.stringify(g.schema_errors || []));
  if (eg.duplicate)
    add("guardrail", "duplicate detected", !!g.duplicate_of,
      "duplicate_of=" + g.duplicate_of);
  if (exp.status_in)
    add("status", "status in " + exp.status_in.join("/"),
      exp.status_in.includes(body.status), "got " + body.status);
  return checks;
}

const results = [];
for (const c of selected) {
  const env = postIntake.makeEnv ? postIntake.makeEnv() : undefined;
  let r = await postIntake(c, env);
  if (c.submit_twice) r = await postIntake(c, env); // score the duplicate
  const checks = scoreCase(c, r.status, r.body);
  const passed = checks.filter((x) => x.ok).length;
  results.push({ id: c.id, category: c.category, http: r.status,
    status: r.body && r.body.status, kind: r.body && r.body.extraction &&
      r.body.extraction.kind, passed, total: checks.length, checks,
    failures: checks.filter((x) => !x.ok) });
}

const groups = {};
for (const res of results)
  for (const ch of res.checks) {
    groups[ch.group] = groups[ch.group] || { passed: 0, total: 0 };
    groups[ch.group].total++;
    if (ch.ok) groups[ch.group].passed++;
  }
for (const g of Object.values(groups))
  g.pass_rate = +(g.passed / g.total).toFixed(4);
for (const res of results) delete res.checks;

const totalChecks = results.reduce((a, r) => a + r.total, 0);
const passedChecks = results.reduce((a, r) => a + r.passed, 0);
const perfect = results.filter((r) => r.passed === r.total).length;
const summary = {
  mode: baseUrl ? "http:" + baseUrl : "local-worker-harness",
  cases: results.length, perfect_cases: perfect,
  checks: totalChecks, passed_checks: passedChecks,
  check_pass_rate: totalChecks ? +(passedChecks / totalChecks).toFixed(4) : 0,
  by_group: groups,
};

if (asJson) {
  console.log(JSON.stringify({ summary, results }, null, 2));
} else {
  console.log("Intake evals (" + summary.mode + ")  cases=" + summary.cases +
    "  perfect=" + perfect + "  checks " + passedChecks + "/" + totalChecks +
    " (" + (summary.check_pass_rate * 100).toFixed(1) + "%)\n");
  for (const r of results) {
    console.log((r.passed === r.total ? "PASS" : "FAIL") + "  " +
      r.id.padEnd(28) + r.passed + "/" + r.total +
      "  status=" + r.status + " kind=" + r.kind);
    for (const f of r.failures)
      console.log("      ✗ [" + f.group + "] " + f.name + " — " + f.detail);
  }
  console.log("\nJSON summary: " + JSON.stringify(summary));
}
if (failUnder && summary.check_pass_rate < failUnder) process.exit(1);
