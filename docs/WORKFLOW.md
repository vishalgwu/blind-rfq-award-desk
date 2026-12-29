# Workflow — request to settled price

The trading workflow, end to end. Product scope: `docs/PRODUCT.md`;
system design: `docs/ARCHITECTURE.md`; API contract: `docs/FULLSTACK.md`.

## Ground rules

1. **No invented facts.** Every real-world number comes from a fetched
   source recorded in `docs/DATA_SOURCES.md` with URL and access date.
   Anything unverifiable is excluded or labelled Sample.
2. **Real vs Sample is always labelled** in database, API and UI.
   Seeded quotes/trades are scenario data, never real market activity.
3. **Money is integer cents**; dollars are display-only; totals are
   derived server-side.
4. **Server decides.** Blindness, compliance, award atomicity and
   settlement legality are enforced in the API/database, never only
   in the browser.
5. **Human binds.** Software and agents may draft, extract and
   validate; only a human binding acknowledgement creates a trade.
   No automated surface has an award command.
6. **Docs match code.** Designed or unbuilt surfaces are labelled as
   such; nothing unbuilt is described as shipped.

## Steps

1. **Request.** A verified buyer posts a pinned-spec buy RFQ (GPU/SKU,
   quantity, condition minimum, warranty floor, lead-time cap, delivery,
   invited dealers, 48-hour quote deadline), or a verified holder posts
   a sell listing. Messy files enter through intake
   (`docs/INTAKE_GUARDRAILS.md`) and become a request only after human
   confirmation.
2. **Blind firm quotes.** Only invited dealers see the request. Each
   quotes firm (or indicative, never awardable) without seeing any
   rival price, identity or terms, or the delivery city/street.
   Quotes are anonymised to the creator as "Quote 1", "Quote 2", …
3. **Compare.** The server normalises every quote to landed cost
   (unit × quantity + shipping, integer cents) and flags
   non-compliant quotes (condition, lead time, warranty, expiry)
   with reasons; they cannot win.
4. **Award.** The creator gives the binding acknowledgement for one
   compliant firm quote. The award is atomic: exactly one winner,
   even under concurrent clicks. Risk controls (price collar,
   exposure limits, four-eyes, kill switch — `docs/RISK_CONTROLS.md`)
   gate this step. Losers learn only their own rank; only the winner
   is named, to the trade parties.
5. **Settle.** Confirmed → payment secured → shipped → delivered →
   inspection passed → settled, with inspection-failed, disputed and
   cancelled branches. Inspection evidence (serials + checklist)
   gates the pass; a dispute freeze blocks settlement until the
   owner resolves it (`docs/TRUST.md`). Every step writes balanced
   double-entry ledger journals and append-only audit rows.
6. **Price mark.** Settlement issues an immutable receipt. The
   published mark is the quantity-weighted median of receipts per
   lane (GPU + asset type + condition) over 90 days, suppressed
   below three trades; Sample receipts publish only in separate
   labelled Sample lanes, never in the real mark. Quotes, asks and
   cited reference data never enter it.
