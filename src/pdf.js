// Deterministic, dependency-free PDF text extraction (not an LLM).
// Extracted text flows through the same intake pipeline as any other
// source; scanned-image PDFs yield no text, never invented text.

import { INTAKE_MAX_CHARS } from "./intake.js";

// FlateDecode streams are inflated with DecompressionStream, then the
// content-stream text operators Tj / TJ / ' / " are parsed directly.
// Scanned-image PDFs yield no text -> ocr_required + needs_review.
export const PDF_MAX_BYTES = 5 * 1024 * 1024;
const PDF_MAX_STREAMS = 200;
const PDF_MAX_INFLATED_PER_STREAM = 2 * 1024 * 1024;
const PDF_MAX_INFLATED_TOTAL = 10 * 1024 * 1024;

export function bytesToLatin1(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 32768)
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
  return out;
}
export function latin1ToBytes(s) {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
  return b;
}
// PDF string bytes -> JS string: UTF-16BE when BOM or NUL-heavy (CID
// fonts), else WinAnsi/latin1 with common punctuation mapped.
function pdfBytesToText(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2)
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    return out;
  }
  let nuls = 0;
  for (const b of bytes) if (b === 0) nuls++;
  if (bytes.length >= 4 && nuls > bytes.length / 4) {
    let out = "";
    for (let i = 0; i + 1 < bytes.length; i += 2)
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    return out;
  }
  const WINANSI = { 0x91: "'", 0x92: "'", 0x93: '"', 0x94: '"',
    0x96: "-", 0x97: "-", 0x95: "*", 0xa0: " " };
  let out = "";
  for (const b of bytes) out += WINANSI[b] || String.fromCharCode(b);
  return out;
}
// Parse a PDF literal string starting at s[i] === '('. Returns
// {bytes, next} with escapes/octal/line-continuation resolved.
function parsePdfLiteral(s, i) {
  const bytes = [];
  let depth = 1;
  i++;
  while (i < s.length && depth > 0) {
    const c = s[i];
    if (c === "\\") {
      const n = s[i + 1];
      if (n === "n") { bytes.push(10); i += 2; }
      else if (n === "r") { bytes.push(13); i += 2; }
      else if (n === "t") { bytes.push(9); i += 2; }
      else if (n === "b") { bytes.push(8); i += 2; }
      else if (n === "f") { bytes.push(12); i += 2; }
      else if (n === "(" || n === ")" || n === "\\") {
        bytes.push(n.charCodeAt(0)); i += 2;
      } else if (n >= "0" && n <= "7") {
        let oct = "", j = i + 1;
        while (j < s.length && oct.length < 3 &&
               s[j] >= "0" && s[j] <= "7") oct += s[j++];
        bytes.push(parseInt(oct, 8) & 0xff);
        i = j;
      } else if (n === "\r" || n === "\n") {
        i += 2;
        if (n === "\r" && s[i] === "\n") i++;
      } else if (n === undefined) i++;
      else { bytes.push(n.charCodeAt(0) & 0xff); i += 2; }
    } else if (c === "(") { depth++; bytes.push(40); i++; }
    else if (c === ")") { depth--; if (depth > 0) bytes.push(41); i++; }
    else { bytes.push(c.charCodeAt(0) & 0xff); i++; }
  }
  return { bytes: new Uint8Array(bytes), next: i };
}
function parsePdfHex(s, i) {
  // s[i] === '<', single angle bracket hex string
  const end = s.indexOf(">", i + 1);
  if (end < 0) return { bytes: new Uint8Array(0), next: s.length };
  let hex = s.slice(i + 1, end).replace(/[^0-9a-fA-F]/g, "");
  if (hex.length % 2) hex += "0";
  const bytes = new Uint8Array(hex.length / 2);
  for (let k = 0; k < bytes.length; k++)
    bytes[k] = parseInt(hex.slice(k * 2, k * 2 + 2), 16);
  return { bytes, next: end + 1 };
}
// Extract shown text from one content stream (latin1 string).
function pdfContentText(s) {
  let out = "", lastString = null, lastArray = null;
  let i = 0;
  const pushLine = () => { if (out && !out.endsWith("\n")) out += "\n"; };
  while (i < s.length) {
    const c = s[i];
    if (c === "%") { // comment
      const e = s.indexOf("\n", i);
      i = e < 0 ? s.length : e + 1;
    } else if (c === "(") {
      const r = parsePdfLiteral(s, i);
      lastString = pdfBytesToText(r.bytes); lastArray = null; i = r.next;
    } else if (c === "<" && s[i + 1] !== "<") {
      const r = parsePdfHex(s, i);
      lastString = pdfBytesToText(r.bytes); lastArray = null; i = r.next;
    } else if (c === "[") {
      // TJ array: strings + kerning numbers (large negative = word gap)
      const parts = [];
      i++;
      while (i < s.length && s[i] !== "]") {
        if (s[i] === "(") {
          const r = parsePdfLiteral(s, i);
          parts.push(pdfBytesToText(r.bytes)); i = r.next;
        } else if (s[i] === "<" && s[i + 1] !== "<") {
          const r = parsePdfHex(s, i);
          parts.push(pdfBytesToText(r.bytes)); i = r.next;
        } else {
          const m = s.slice(i).match(/^-?\d+(?:\.\d+)?/);
          if (m) {
            if (parseFloat(m[0]) < -120) parts.push(" ");
            i += m[0].length;
          } else i++;
        }
      }
      i++; // closing ]
      lastArray = parts.join(""); lastString = null;
    } else if (/[A-Za-z'"*]/.test(c)) {
      const m = s.slice(i).match(/^[A-Za-z'"*]{1,3}/);
      const op = m[0];
      i += op.length;
      if (op === "Tj" || op === "'" || op === '"') {
        if (op !== "Tj") pushLine();
        if (lastString !== null) out += lastString;
        if (op !== "Tj") pushLine();
        lastString = null;
      } else if (op === "TJ") {
        if (lastArray !== null) out += lastArray;
        lastArray = null;
      } else if (op === "Td" || op === "TD" || op === "T*" ||
                 op === "ET") {
        pushLine();
      }
    } else i++;
  }
  return out;
}
async function inflateCapped(bytes, cap) {
  for (const fmt of ["deflate", "deflate-raw"]) {
    try {
      const stream = new Blob([bytes]).stream()
        .pipeThrough(new DecompressionStream(fmt));
      const reader = stream.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > cap) {
          try { await reader.cancel(); } catch { /* capped */ }
          return { error: "decompression_limit" };
        }
        chunks.push(value);
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (const ch of chunks) { out.set(ch, off); off += ch.length; }
      return { bytes: out };
    } catch { /* try next format */ }
  }
  return { error: "inflate_failed" };
}
// Parse a whole PDF. Returns {text, pages, streams, title, flags[]}.
export async function extractPdfText(bytes) {
  const raw = bytesToLatin1(bytes);
  const flags = [];
  const pageMatches = raw.match(/\/Type\s*\/Page(?![a-zA-Z])/g);
  let pages = pageMatches ? pageMatches.length : 0;
  if (!pages) {
    const counts = [...raw.matchAll(/\/Count\s+(\d+)/g)]
      .map((m) => parseInt(m[1], 10));
    pages = counts.length ? Math.max(...counts) : 0;
  }
  let title = null;
  const tm = raw.match(/\/Title\s*(\(|<(?!!<))/);
  if (tm) {
    const at = raw.indexOf(tm[1], tm.index);
    const r = tm[1] === "(" ? parsePdfLiteral(raw, at)
      : parsePdfHex(raw, at);
    title = pdfBytesToText(r.bytes).trim() || null;
  }
  let streams = 0, inflatedTotal = 0;
  const texts = [];
  let pos = 0;
  while (streams < PDF_MAX_STREAMS) {
    const si = raw.indexOf("stream", pos);
    if (si < 0) break;
    // 'stream' must be a keyword, not part of 'endstream' or a word
    const before = raw[si - 1] || "";
    if (/[A-Za-z]/.test(before)) { pos = si + 6; continue; }
    let dataStart = si + 6;
    if (raw.startsWith("\r\n", dataStart)) dataStart += 2;
    else if (raw[dataStart] === "\n" || raw[dataStart] === "\r")
      dataStart += 1;
    const ei = raw.indexOf("endstream", dataStart);
    if (ei < 0) break;
    let dataEnd = ei;
    if (raw[dataEnd - 1] === "\n") dataEnd--;
    if (raw[dataEnd - 1] === "\r") dataEnd--;
    const dictStart = raw.lastIndexOf("<<", si);
    const dict = dictStart >= 0 ? raw.slice(dictStart, si) : "";
    pos = ei + 9;
    streams++;
    if (/\/Subtype\s*\/Image/.test(dict) ||
        /\/Type\s*\/(ObjStm|XRef|Metadata)/.test(dict) ||
        /\/FontFile/.test(dict)) continue;
    const data = bytes.subarray(dataStart, dataEnd);
    let content = null;
    if (/FlateDecode|\/Fl(?![a-zA-Z])/.test(dict)) {
      const cap = Math.min(PDF_MAX_INFLATED_PER_STREAM,
        PDF_MAX_INFLATED_TOTAL - inflatedTotal);
      if (cap <= 0) { flags.push("decompression_limit"); break; }
      const r = await inflateCapped(data, cap);
      if (r.error) { flags.push(r.error); continue; }
      inflatedTotal += r.bytes.length;
      content = bytesToLatin1(r.bytes);
    } else if (/\/Filter/.test(dict)) {
      flags.push("unsupported_filter");
      continue;
    } else {
      content = bytesToLatin1(data);
    }
    if (content && /(Tj|TJ|BT)/.test(content))
      texts.push(pdfContentText(content));
  }
  if (streams >= PDF_MAX_STREAMS) flags.push("stream_limit");
  const text = texts.join("\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, INTAKE_MAX_CHARS);
  return { text, pages, streams, title, flags };
}
