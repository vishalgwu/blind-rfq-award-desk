# ADR 0003 — Price mark from settled trades only

Status: accepted. Context: quotes are opinions, asks are hopes,
appraisals are estimates. A mark used for collateral or diligence
must be defensible: what actually traded, and how much evidence
stands behind it.

Decision: settling issues one immutable receipt (SHA-256 over its
canonical payload; corrections supersede, never edit). The published
mark is the quantity-weighted median of receipt unit prices per lane
(GPU + asset type + condition) over a rolling 90-day window, with
`n`, total quantity, unit and IQR/range dispersion. Below n=3 the
value is suppressed so a single trade cannot republish a
counterparty's price; Sample receipts never enter the real mark.
Quotes, asks, appraisals and rental medians live in separate,
labelled surfaces and are never mixed into the mark.
Counterparties are never exposed.

Alternatives: quote-weighted mark (rejected: gameable, mixes opinion
with receipts); mean (rejected: one outlier trade moves it).
Revisit when: settled volume supports trimmed means and age decay —
with the same n/suppression honesty.
