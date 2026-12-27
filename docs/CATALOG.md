# Hardware catalog and price-reference methodology

Catalog: `src/catalog.json` (21 SKUs, accessed 2026-12-26). Policy:
**unknown = `null` with a note, never invented.** Vendor official pages
preferred; where secondary sources conflict (B300 per-GPU TDP 1,100 vs
1,400 W; GB200 per-GPU memory; GB300 rack power), the field is `null`
and the conflict is recorded in `notes`, not averaged away.

## Coverage

- Bare modules + 8-GPU nodes: A100 80GB, H100, H200, B200, B300,
  AMD MI300X / MI325X / MI355X, Intel Gaudi 3 (OAM + PCIe bare).
- Racks: GB200 NVL72 and GB300 NVL72 (72 GPUs, one NVLink domain,
  liquid-cooled, Grace hosts). A rack is not 9 nodes: the 72-GPU
  coherent domain is the product, so racks get their own SKUs and
  never enter node price marks.
- Every SKU carries `sources[]` (vendor URLs) and `accessed_date`.

## Config axes — what makes quotes comparable

Two quotes for "8× H100" can differ by tens of thousands of dollars on
axes the headline hides. The catalog defines axes with comparability
rules (`config_axes` in JSON): system RAM (pinned minimum), NIC speed
per GPU (pinned exact — 400 vs 800 Gbps is a different cluster), NIC
count, NVMe storage, cooling (pinned exact — liquid-only assets cannot
deploy to air-only facilities), host CPU (recorded; x86 vs Grace
changes the software stack), form factor (pinned exact; SXM/OAM/PCIe
are not interchangeable), warranty months, lead days, condition
(NEW / REFURBISHED / USED / AS_IS).
A quote that does not state a pinned axis is non-comparable, not
assumed compliant.

## Price-reference dataset design

### Observation schema

One row per observation, never a blended number:

| Field | Rule |
|---|---|
| `sku` | Catalog SKU; bare/node/rack never mixed |
| `condition` | Canonical `NEW` / `REFURBISHED` / `USED` / `AS_IS` (legacy A/B/C/D and lowercase spellings map onto these); marks computed per condition lane, never across |
| `metric` | `settled_trade` / `firm_quote` / `median_ask` / `reference_value` / `rental_median` — different metrics, different series, never averaged together |
| `value_cents` (+ optional low/high) | Integer cents; ranges stored as ranges, no silent midpoint |
| `unit` | `usd_per_node` / `usd_per_gpu` / `usd_per_rack` / `usd_per_gpu_hour` |
| `observed_date`, `accessed_date` | Both required; staleness judged on observed date |
| `source`, `source_url` | Required; no source, no observation |
| `n` | Observation count behind the figure, or `null` if the source does not publish it — never assumed |
| `config` | Config-axis values when known; unknown axes recorded as unknown |

### Methodology

- **Settled trades are the index.** Quotes are opinions, asks are
  wishes, appraisals are models. The headline mark for a SKU/condition
  is the median of settled trades only; firm quotes and asks are
  published as separate, clearly labelled series.
- **Median, not mean**, so one distressed or related-party trade cannot
  drag the mark. Even-n median is the mean of the two middle values,
  rounded to cents.
- **Confidence by n:** n=0 no mark published; n=1–2 `low` (shown with
  n, never as "the price"); n=3–9 `medium`; n≥10 `normal`. Every mark
  displays n and the observation window.
- **Staleness:** observations older than 400 days are excluded from
  marks (kept in the dataset, flagged stale). Marks show the newest
  observation date; a mark whose newest input is >90 days old is
  labelled stale in the UI.
- **Outlier rejection:** within a SKU/condition/metric series, values
  outside 0.2×–3× the series median are quarantined for human review,
  not silently dropped and not silently included. Cross-source
  disagreement >10% on the same SKU/condition/metric is flagged,
  never averaged (see pipeline reconciliation).
- **No derived marks:** per-GPU prices are not computed by dividing
  node prices by 8 and presented as published data; if shown, they are
  labelled arithmetic. Rental $/GPU-hour is a different asset (time,
  not hardware) and never converts into a hardware mark.
- **Anonymity:** settled observations carry SKU/condition/price/date
  only — no counterparty, no delivery location.

## Reconciliation with existing data files

`src/market_seed.json` (19-observation catalog-GPU subset for the
Python pipeline; the full 56 cited observations live in
`db/schema.sql`) and `docs/DATA_SOURCES.md`
were read against this design. Consistent: integer cents, source +
accessed date on every row, ranges kept as ranges, rental separated
from hardware, no per-GPU division, observation counts not claimed.

Inconsistencies / gaps flagged (not edited here):

1. Seed `gpu_slug` values (`a100-80gb`, `h100-sxm5`, `b200-sxm6`, …)
   match catalog `gpu_slug`, but seed rows have no catalog `sku` and
   no `asset_type`; `configuration` is free text ("HGX 8x80GB node").
   Migration: add `sku` (e.g. `h100-sxm5-node-8`) and keep
   `configuration` as display text.
2. Seed rental rows use `condition: "n/a"`; schema above should allow
   `condition: null` for rental metrics explicitly.
3. Seed has no `n` field; provider counts for rental medians exist in
   DATA_SOURCES.md (13–24) but are not in the JSON. Add `n` where the
   source publishes it, `null` elsewhere.
4. DATA_SOURCES.md says HGX B300 per-GPU memory was unverified; the
   official DGX B300 guide now states 8×288 GB, so catalog records
   288 GB with that source. DATA_SOURCES.md hardware table should be
   updated by its owner.
5. DATA_SOURCES.md demo section says UI labels say "Demo"; current UI
   wording is "Sample". Doc drift, owner to fix.
6. No AMD/Intel price observations exist in the seed — catalog covers
   the hardware, price series start empty (n=0, no mark) until cited
   observations are added. Empty is honest; do not backfill estimates.
