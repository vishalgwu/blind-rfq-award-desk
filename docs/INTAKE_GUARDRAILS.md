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
JSON/TOML payloads are also sniffed when `source_type` is `text`
(agents paste payloads into chat/email).

PDFs are also accepted **server-side as binaries** — see the
hardcoded PDF reader below. XLSX/image parsing still happens
client-side (the browser extracts text and shows it to the user
before sending) or, later, via an LLM vision call. The server does
not pretend to parse binaries it never received.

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
invented** from the image — OCR or an LLM vision call (only when a
key is configured) is the documented next step, never faked. The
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
5. **Optional LLM extraction** — only when the `OPENAI_API_KEY` Worker
   secret is set. Strict JSON-schema response, temperature 0, 8s
   timeout, redacted text only. LLM fields fill gaps; disagreements
   with the deterministic parser are reported as `conflicts`, never
   silently overwritten. Any LLM error/timeout falls back to the
   deterministic result with `llm_error` recorded. The key is read
   from the environment, never logged, stored or returned.
6. **Hardcore validation** — catalog pinning, quantity/warranty/lead
   ranges, price sanity against cited market observations (unit price
   >3× or <0.2× the cited reference median is flagged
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

## Design lineage

The patterns are standard enterprise GenAI practice, applied here to
hardware trading: deterministic approval guardrails around a
probabilistic extractor, schema-validated structured outputs,
confidence-threshold routing to human reviewers, source attribution
(every field carries confidence; extraction `source` says
deterministic/merged), idempotent downstream payloads, append-only
audit logging of every stage, data-quality validation and
reconciliation against cited reference data, and abstaining
(`needs_review`/`rejected`) instead of fabricating values when
evidence is insufficient.

## API

| Endpoint | Who | Notes |
|---|---|---|
| `POST /api/intake/pdf` | buyer/dealer | `{filename, content_base64, intent?}` → same contract + `pdf{pages, streams, chars_extracted, method, title, flags, ocr_required}`; 413 >5MB, 422 invalid base64 / not a PDF |
| `POST /api/intake` | buyer/dealer | `{source_type, filename?, content_text, intent?}` → 201 `{intake_id, status, extraction{kind, fields, confidence{…,overall}, missing_fields, questions, ocr_normalized, source}, guardrails{pii_found, redactions_applied, injection_flags, price_sanity, schema_errors, conflicts, duplicate_of, review_flags, llm_used, llm_error, stages}, redacted_preview}` |
| `GET /api/intake?limit=` | buyer/dealer | own submissions only, newest first |
| `GET /api/intake/:id` | owner only | others get 404 (no existence leak) |
| `POST /api/intake/:id/confirm` | owner only | `{fields:{…corrected}, kind?}` → 201 created RFQ/quote; 422 still invalid; 409 already confirmed |

## Enabling the LLM (optional)

Deterministic extraction needs no key and is the default. To enable
the strong-model path later:

```bash
npx wrangler secret put OPENAI_API_KEY   # paste key at the prompt
```

`OPENAI_MODEL` (default `gpt-4o-mini`) is a non-secret var in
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
- OCR normalization covers catalog/price character damage in
  extracted text only; it is not an OCR engine. Scanned PDFs route to
  `needs_review` + `ocr_required`. PDF text extraction covers
  FlateDecode/uncompressed content streams; object streams,
  encrypted PDFs and non-Flate filters are flagged
  (`unsupported_filter`), not silently misread. CID fonts without a
  ToUnicode map may extract imperfectly — confidence routing and
  human review catch that.
