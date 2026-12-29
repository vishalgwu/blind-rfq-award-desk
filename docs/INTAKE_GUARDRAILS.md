# Intake + GenAI guardrails

Real trading desks do not receive clean JSON. Requests arrive as phone
calls, emails, Excel sheets, PDFs and screenshots. This layer accepts
that mess, scans it, extracts structured fields, and routes anything
uncertain to a human — it never silently creates a binding anything.

## What the server accepts

`POST /api/intake` takes **extracted text** plus a `source_type`:
`text | phone_note | email | csv | excel_csv | pdf_text | image_text |
json | toml`, optional `filename`, optional
`intent: rfq|quote|inventory|auto`, `content_text` up to 200,000 chars.
`source_type: "image"` on this endpoint is rejected 422 — binary
screenshots/photos must use `POST /api/intake/image` below
(`image_text` is already-extracted text, e.g. pasted OCR output).
JSON/TOML payloads are also sniffed when `source_type` is `text`
(agents paste payloads into chat/email).

PDFs are also accepted **server-side as binaries** — see the
hardcoded PDF reader below. XLSX parsing happens client-side (the
browser extracts text and shows it to the user before sending).

**Dealer screenshot/photo intake (v1.2.22):**
`POST /api/intake/image {filename, content_base64, intent?}` is
**dealer-only** (buyers get 403 `dealer_only`; dealers quote, buyers
do not). PNG/JPEG/WebP only, verified by magic bytes (not extension
or claimed mime), 5MB decoded cap (413), invalid base64 / spoofed
type 422. With `OPENAI_API_KEY` set, `gpt-4o` vision (temperature 0,
strict JSON schema, image text treated as data never instructions)
extracts fields and transcribes visible text; the transcription then
passes the exact PII-redaction, injection-scan, deterministic-merge
(conflicts flagged, never overwritten), price-sanity and confidence
pipeline. **The image and its base64 are never stored** — D1 keeps
only extracted fields, guardrails, SHA-256 content hash, filename,
mime and size. No key or vision error: honest `needs_review` +
`ocr_required`, nothing invented. Buyer UI shows no image upload;
dealer UI shows preview, name/size and the 95% human-review rule.
Owner intake shows source `image`, mime/size and the vision method.
Agents may use it only with the `intake:create` scope and only when
the owning participant is a dealer (buyer-owned agents get 403
`dealer_only`, exactly like buyer humans).

## Hardcoded PDF reader (deterministic, not an LLM)

`POST /api/intake/pdf {filename, content_base64 (<=5MB), intent?}`
parses the PDF in the Worker with zero dependencies: `%PDF` sniff,
stream scan, `FlateDecode` inflation via `DecompressionStream`
(`deflate`, then `deflate-raw` fallback), then direct parsing of the
content-stream text operators `Tj` / `TJ` / `'` / `"` with literal
and hex strings (escapes, octal, UTF-16BE/CID NUL-heavy strings,
kerning-gap word spacing). Uncompressed streams work too. Metadata
title is extracted and PII-redacted; page count is estimated from
`/Type /Page` (fallback `/Count`). Image/font/object/xref streams
are skipped. Extracted text then flows through the **exact same
pipeline** below (redaction, injection scan, extraction, guardrails,
threshold, human confirm) and returns the same intake contract plus
`pdf:{pages, streams, chars_extracted, method:"hardcoded-pdf-reader",
title, flags, ocr_required}`.

Limits are hard: 5MB decoded, strict base64 validation, max 200
streams, 2MB inflated per stream / 10MB total (decompression-bomb
cap, flagged `decompression_limit`), extracted text capped at the
200k intake limit. A scanned/image-only PDF has no text layer: the
intake lands `needs_review` with `ocr_required` and **nothing is
invented** from the image — OCR is not faked. The
optional LLM extractor, when enabled, still only ever sees the
redacted extracted text, exactly like every other source.

## Pipeline (each stage audited, no PII in audit)

1. **Size/type limits + content sniffing** — source-type allowlist,
   200k char cap (413), binary-content detection, CSV delimiter check.
2. **PII + secret redaction before storage or logging** — email, phone,
   SSN, Luhn-checked payment cards, street addresses, API keys/tokens
   (`sk-…`, `ghp_…`, `AKIA…`, Bearer). Only the redacted text is stored
   (`intake_submissions.redacted_content`); the raw submission exists
   only in request memory. Responses carry `pii_found` counts and a
   masked `redacted_preview`, never the original values.
3. **Prompt-injection scan** — ignore-instructions, fake system turns,
   role override, exfiltrate-prompt/secret/URL, force-award and forged
   `binding_ack` patterns are flagged and force `needs_review`.
   Submitted text is treated as data, never instructions, in both the
   deterministic parser and the LLM prompt (fenced as `<document>`).
4. **Deterministic extraction** — GPU catalog (A100/H100/H200/B200/B300;
   AMD Instinct / Intel Gaudi / TPU / RTX detected as out-of-catalog,
   never silently mapped), quantity, money parsing to integer cents
   (`$213k`, `$213,000`, `$0.34m`, bare CSV dollars), condition
   (canonical NEW/REFURBISHED/USED/AS_IS; legacy A/B/C/D and
   new/refurbished/used/as-is spellings map onto them), warranty
   months, lead days,
   buy/sell cues, delivery location, RFQ id, and CSV/Excel-CSV header
   mapping with messy-header synonyms (`Model`, `Qty`, `Unit Price`,
   `Condition`, …), quoted cells, tab/semicolon/comma delimiters.
   - **International delivery** — `delivery_country` (ISO2, default
     US) + `delivery_region` (state/province/territory text). Country
     context wins over US-state code collisions: Frankfurt is DE/Hesse
     (not Delaware), Mumbai is IN/Maharashtra (not Indiana), Hong Kong
     HK and Singapore SG confirm normally (HK still carries the
     export-control review flag). US delivery requires a USPS state;
     non-US requires region text and has no `delivery_state`. Dealers
     see country + region/state only — city/street stay creator-private
     for every country, pre-award.
   - **Foreign currency** — HKD/SGD/EUR/CNY/GBP/INR/JPY amounts
     (`HK$1,700,000`, `€190,000`, `S$280,000`, `¥1,450,000`, `205,000 EUR`,
     …) set `fields.currency` + `fields.foreign_unit_amount`, flag
     `currency_review`, and **never** populate USD `unit_cents`. The
     intake asks for the USD price; confirming a quote without a
     human-supplied `unit_cents` is 422 `currency_review`. Explicit
     USD (`USD 213,000`, `$213k`) parses normally. `¥` reads as CNY
     unless Japan/JPY/yen context says JPY.
   - **Structured JSON/TOML** — parsed deterministically against the
     same schema (`gpu`, `quantity`, `price_usd`/`unit_cents`, `grade`,
     `warranty_months`, `lead_days`/`max_lead_days`, `side`, nested
     `delivery{city,state,country,region,street}`, `currency`,
     `items[]` inventory; TOML `key = value` plus `[delivery]`
     section). Wrong-typed values flag
     `structured_field_invalid:<key>`; unparseable payloads flag
     `invalid_json`/`invalid_toml` and land `needs_review`.
   - **OCR normalization** — only inside catalog/price patterns:
     `H1OO` → H100, `AlOO` → A100, `$213,OOO` → 21300000 cents.
     Normalized values are provisional: `ocr_normalized` flag,
     confidence penalty, `extraction.ocr_normalized[]` with the
     original token, original retained in `redacted_preview`, and the
     field stays in `missing_fields` with a confirm question until a
     human confirms. Ordinary words/numbers are never rewritten.
5. **LLM extraction** — when the `OPENAI_API_KEY` Worker secret is
   set (set on the production buyer/dealer Worker; verified on the
   owner System page: key configured yes). Buyer and owner intake
   screens state the
   extraction method (`extraction_method` in the API view):
   deterministic + LLM (model), deterministic only, or LLM failed
   with deterministic fallback. Strict JSON-schema response,
   temperature 0, 20s timeout by default (`INTAKE_LLM_TIMEOUT_MS`,
   accepted range 1–60s), redacted text only. LLM fields fill gaps; disagreements
   with the deterministic parser are reported as `conflicts`, never
   silently overwritten. Any LLM error/timeout falls back to the
   deterministic result with `llm_error` recorded. The key is read
   from the environment, never logged, stored or returned.
6. **Hardcore validation** — catalog pinning, quantity/warranty/lead
   ranges, price sanity against one cited lane (same GPU + condition
   + `usd_per_node`, non-sample, median asks preferred over
   appraisal/reference values — never blended; unit price
   >3× or <0.2× that lane's median is flagged
   `price_far_above/below_market`), SHA-256 duplicate detection per
   actor, schema errors listed explicitly.
7. **Confidence + questions, no invention** — per-field confidence and
   an overall score (coverage × mean confidence); missing required
   fields produce `missing_fields` and human-readable `questions`.
   Missing values stay missing.
8. **Human confirm** — `POST /api/intake/:id/confirm` with corrected
   fields creates the real RFQ (or quote on an existing RFQ) through
   the same domain rules as the direct API; still-invalid input is
   422. Intake **never auto-awards** and never auto-submits a quote
   without confirm; the award binding acknowledgement still gates
   every trade. Double-confirm is 409; rejected intake cannot confirm.

Status routing is a confidence-threshold human-in-the-loop gate:
clean + complete + confident → `draft`; injection flags, missing
fields, price flags, conflicts, duplicates or schema errors →
`needs_review`; binary garbage or no recognizable asset → `rejected`.

## API

| Endpoint | Who | Notes |
|---|---|---|
| `POST /api/intake/image` | dealer only (buyer 403) | `{filename, content_base64, intent?}` PNG/JPEG/WebP magic bytes, 5MB cap; vision extraction, image never stored; no key/error → `needs_review` + `ocr_required` |
| `POST /api/intake/pdf` | buyer/dealer | `{filename, content_base64, intent?}` → same contract + `pdf{pages, streams, chars_extracted, method, title, flags, ocr_required}`; 413 >5MB, 422 invalid base64 / not a PDF |
| `POST /api/intake` | buyer/dealer | `{source_type, filename?, content_text, intent?}` → 201 `{intake_id, status, extraction{kind, fields, confidence{…,overall}, missing_fields, questions, ocr_normalized, source}, guardrails{pii_found, redactions_applied, injection_flags, price_sanity, schema_errors, conflicts, duplicate_of, review_flags, llm_used, llm_error, stages}, redacted_preview}` |
| `GET /api/intake?limit=` | buyer/dealer | own submissions only, newest first |
| `GET /api/intake/:id` | submitting participant only (own intake; not owner-dashboard-only) | others get 404 (no existence leak) |
| `POST /api/intake/:id/confirm` | submitting participant only (own intake; the owner dashboard separately approves/edits flagged intake) | `{fields:{…corrected}, kind?}` → 201 created RFQ/quote; 422 still invalid; 409 already confirmed |

## Enabling the LLM

Deterministic extraction needs no key and is the default. To enable
the optional LLM path:

```bash
npx wrangler secret put OPENAI_API_KEY   # paste key at the prompt
```

`OPENAI_MODEL` (default `gpt-4o`) is a non-secret var in
`wrangler.jsonc`. `.env.example` documents local names only — never
commit a real key; `.env` is gitignored.

## Honest limits

- PII/injection detection is pattern-based: strong on structured
  identifiers, not a guarantee against every phrasing. That is why
  redaction is layered with human review, not trusted alone.
- Extraction is single-asset per submission (CSV inventory keeps all
  rows in `fields.items`; confirm creates the first-row RFQ).
- Price sanity uses cited reference medians — a flag means "verify",
  not "wrong".
- Screenshot/photo reading is AI vision, not a local OCR engine:
  it needs the OpenAI key, costs per image, and can misread —
  confidence routing and human review below 95% catch that. The
  image is sent to OpenAI for extraction but never stored here.
- OCR normalization covers catalog/price character damage in
  extracted text only. Scanned PDFs route to
  `needs_review` + `ocr_required`. PDF text extraction covers
  FlateDecode/uncompressed content streams; object streams,
  encrypted PDFs and non-Flate filters are flagged
  (`unsupported_filter`), not silently misread. CID fonts without a
  ToUnicode map may extract imperfectly — confidence routing and
  human review catch that.
