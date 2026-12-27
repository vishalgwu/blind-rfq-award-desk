// Regenerates src/schema_sql.js from db/schema.sql.
//
// db/schema.sql is the readable source of truth (schema + seed). The
// Worker cannot read files at runtime, so it bootstraps an empty D1
// database from the SCHEMA_STATEMENTS array in src/schema_sql.js.
// Run this after every db/schema.sql change:
//
//   node scripts/generate_schema_sql.mjs           # rewrite the file
//   node scripts/generate_schema_sql.mjs --check   # fail if stale
//
// Generation is deterministic and idempotent: comments are stripped
// (code only), statements are split on top-level semicolons, and each
// statement is emitted verbatim as one JSON string, in file order.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = join(root, "db", "schema.sql");
const targetPath = join(root, "src", "schema_sql.js");

// Remove `--` line comments that sit outside single-quoted strings.
// The newline ending each comment is kept, so statement text (and its
// line structure) is otherwise byte-for-byte the source.
function stripComments(sql) {
  let out = "";
  let inString = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (inString) {
      out += ch;
      if (ch === "'") {
        if (sql[i + 1] === "'") { out += sql[++i]; } // '' escape
        else inString = false;
      }
    } else if (ch === "'") {
      inString = true;
      out += ch;
    } else if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      if (i < sql.length) out += "\n";
    } else {
      out += ch;
    }
  }
  if (inString) throw new Error("unterminated string literal in db/schema.sql");
  return out;
}

// Split on semicolons outside single-quoted strings. A CREATE TRIGGER
// body contains its own semicolons (BEGIN ...; END;), so a trigger
// statement only ends at the semicolon after its closing END.
function splitStatements(code) {
  const statements = [];
  let buf = "";
  let inString = false;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    buf += ch;
    if (inString) {
      if (ch === "'") {
        if (code[i + 1] === "'") { buf += code[++i]; } // '' escape
        else inString = false;
      }
      continue;
    }
    if (ch === "'") { inString = true; continue; }
    if (ch !== ";") continue;
    const statement = buf.trim();
    const isTrigger = /^CREATE\s+TRIGGER\b/i.test(statement);
    if (isTrigger && !/\bEND\s*;$/i.test(statement)) continue;
    if (statement) statements.push(statement);
    buf = "";
  }
  if (buf.trim()) {
    throw new Error(
      "trailing SQL without a terminating semicolon: " +
      JSON.stringify(buf.trim().slice(0, 80)));
  }
  return statements;
}

const statements = splitStatements(stripComments(
  readFileSync(sourcePath, "utf8")));
if (statements.length === 0) {
  throw new Error("no statements found in db/schema.sql");
}

const generated =
  "// Generated from db/schema.sql by scripts/generate_schema_sql.mjs\n" +
  "// (code only; do not edit by hand). Worker auto-bootstraps\n" +
  "// an empty D1 database on first API request; idempotent statements.\n" +
  "export const SCHEMA_STATEMENTS = [\n" +
  statements
    .map((s, i) => " " + JSON.stringify(s) +
      (i < statements.length - 1 ? "," : ""))
    .join("\n") +
  "\n];\n";

if (process.argv.includes("--check")) {
  let current = "";
  try { current = readFileSync(targetPath, "utf8"); } catch { /* missing */ }
  if (current !== generated) {
    console.error(
      "src/schema_sql.js is stale; run: node scripts/generate_schema_sql.mjs");
    process.exit(1);
  }
  console.log(`src/schema_sql.js is up to date (${statements.length} statements)`);
} else {
  writeFileSync(targetPath, generated);
  console.log(
    `wrote src/schema_sql.js (${statements.length} statements from db/schema.sql)`);
}
