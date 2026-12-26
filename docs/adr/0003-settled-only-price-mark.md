# ADR 0003 — Price mark from settled trades only

Status: accepted. Context: quotes are opinions, asks are hopes, appraisals
are estimates. A mark used for collateral or diligence must be defensible:
what actually traded, and how much evidence stands behind it.

Decision: the mark is the SQL median of settled trades only, filtered by
GPU, asset type and grade, always returned with observation count `n`,
confidence (`no_data`/`low`/`normal`) and `as_of`. Firm quotes, asks and
reference values live in separate, labelled surfaces and are never mixed
into the mark. Counterparties are never exposed.

Alternatives: quote-weighted mark (rejected: gameable, mixes opinion with
receipts); mean (rejected: one outlier trade moves it). Revisit when:
settled volume supports trimmed means, age decay and condition splits —
with the same n/confidence honesty.
