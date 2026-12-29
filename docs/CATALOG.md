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
- **Quantity-weighted median, not mean**, of settlement receipts per
  lane (GPU + asset type + condition) over a rolling 90-day window,
  published with `n`, total quantity, unit and IQR/range dispersion.
  Below n=3 receipts the value and dispersion are suppressed (n and
  unit still publish), so one trade cannot republish a counterparty
  price. Sample receipts publish only in separate labelled Sample
  lanes (`sampleSettledMark`), never in the real mark.
- **Disagreement is flagged, never averaged:** cross-source
  disagreement >10% on the same SKU/condition/metric is reported by
  the pipeline; quote prices outside 0.2×–3× the cited median trip
  the price collar (`docs/RISK_CONTROLS.md`).
- **No derived marks:** per-GPU prices are not computed by dividing
  node prices by 8 and presented as published data; if shown, they are
  labelled arithmetic. Rental $/GPU-hour is a different asset (time,
  not hardware) and never converts into a hardware mark.
- **Anonymity:** settled observations carry SKU/condition/price/date
  only — no counterparty, no delivery location.

