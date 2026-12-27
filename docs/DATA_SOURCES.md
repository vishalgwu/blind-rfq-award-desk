# Data sources — what is real, what is Sample

Access date for every source below: **2026-12-26**. Every "real" number in
this project was seen on the fetched page at the URL given. Anything that
could not be verified on a fetched page is listed under Exclusions and is
not used.

## Real public data used in the web app (Market view)

### Hardware reference values — American Compute

Appraisal/reference values from the October 2026 Rack Report, data through
August 2026. These are **not live quotes and not executed-trade marks**.

| Configuration | Condition | Value | Source |
|---|---|---|---|
| HGX A100 8×80GB node | Used | $95,200 | https://www.amcompute.com/appraisals/a100 |
| HGX H100 8×80GB node | Used | $195,000 | https://www.amcompute.com/appraisals/h100 |
| HGX H200 8×141GB node | Used | $348,500 (limited sample) | https://www.amcompute.com/appraisals/h200 |
| HGX B200 8-GPU node | New | $360,000–$470,000 (indicative range) | https://www.amcompute.com/appraisals/b200 |
| HGX B300 8-GPU node | New | $400,000–$450,000 volume / $490,000–$520,000 single-unit (indicative) | https://www.amcompute.com/appraisals/b300 |

### H100 asking prices — FastGPU

Median seller **asking** prices for an 8-H100-GPU server, listings read
2026-12-25/26. Asks are not transaction prices; tax and shipping are extra.

| Figure | Value | Source |
|---|---|---|
| New, median ask | $215,000 (range $183,000–$299,000) | https://fastgpu.co/gpu-server-prices/h100-sxm |
| Used, median ask | $196,000 (range $163,000–$215,000) | https://fastgpu.co/gpu-server-prices/h100-sxm |

### Rental list-price medians — gpucompare.com

USD per GPU-hour, list-price medians checked 2026-12-26 07:40 UTC.
Rental list prices — **not hardware values, not executed trades**. The
source does not distinguish on-demand/spot/reserved.

| GPU | Median | Providers |
|---|---|---|
| A100 80GB SXM4 | $2.24 / GPU-hour | 16 |
| H100 SXM5 | $4.48 / GPU-hour | 24 |
| H200 SXM5 | $5.40 / GPU-hour | 19 |
| B200 | $9.29 / GPU-hour | 13 |
| B300 | $10.55 / GPU-hour | 14 |

Source: https://gpucompare.com/price-index

## Hardware specifications — vendor pages

Accessed 2026-12-26. Used in the asset catalog validation
(`src/rfq_desk.py`) and the Market view hardware table. Only values seen
on the fetched vendor pages are claimed.

| GPU / system | Memory | Interconnect | Power | Source |
|---|---|---|---|---|
| A100 80GB SXM4 | 80 GB HBM2e | NVLink 3rd-gen, 600 GB/s | 400 W | https://www.nvidia.com/en-us/data-center/a100 |
| H100 SXM5 | 80 GB HBM3 | NVLink 4th-gen, 900 GB/s | up to 700 W | https://www.nvidia.com/en-us/data-center/h100.html |
| H200 SXM | 141 GB HBM3e | NVLink 900 GB/s | up to 700 W | https://www.nvidia.com/en-gb/data-center/h200 |
| B200 SXM6 (HGX) | 180 GB HBM3e per GPU | NVLink 5th-gen, 1.8 TB/s per GPU | up to 1,000 W per GPU | https://docs.nvidia.com/reference-architectures/hgx-ai-factory/components |
| GB200 NVL72 | 72 GPUs, one NVLink domain | 130 TB/s rack NVLink | 120 kW designed rack power, liquid-cooled | https://developer.nvidia.com/blog/nvidia-gb200-nvl72-delivers-trillion-parameter-llm-training-and-real-time-inference |

Form-factor rules derived from the same pages: HGX nodes carry 4 or 8
GPUs depending on generation; NVL72 is a 72-GPU rack-scale system, not a
node. Per-GPU memory for the HGX B300 module was not verified on a
fetched vendor page, so the catalog stores it as unknown rather than
assuming a figure.

## Sample data (seeded, not real)

Everything in the Buyer/Dealer flow is a seeded scenario, labelled "Sample"
in the UI:

- Buyer "Northwind AI (Sample buyer)", RFQ for 4 × H100 SXM5 8-GPU nodes,
  grade C minimum, 12-month warranty floor, max 45-day lead, delivery TX.
- Dealer A $205,000/node (90-day lead, no warranty — non-compliant),
  Dealer B $213,000/node (30-day, 12-month warranty — best compliant),
  Dealer C $218,000/node (grade B, 20-day, 12-month warranty).
- Award total $852,000 = 85,200,000 cents; settlement walkthrough; the
  resulting settled observation ($213,000, n=1) is a Sample
  observation; the published mark value is suppressed below n=3.

These Sample prices were chosen to exercise the compliance logic. They are
in a plausible range relative to the public data above, but they are not
quotes from any real dealer and must not be cited as market data.

## Exclusions — deliberately not used

- **Observation counts** behind any published index mark: not shown on the
  fetched index page, so none are claimed anywhere in this project.
- **Per-GPU prices derived by dividing node prices by 8**: arithmetic, not
  a published mark; not shown as if published.
- **A single "current" B200/B300/H200 price**: sources disagree by date,
  volume vs single-unit, and mark vs ask. Ranges with source and date are
  shown instead of silently picking one number.
- **Refurbished-grade reference values**: mentioned as a category by
  sources, but no values were shown on fetched pages.
- **Price inclusion/exclusion claims** (what a server price covers):
  seen only on a third-party comparison page, not on the primary source;
  not attributed.
- One additional published hardware price index (November 2026) was
  verified during research but is **not reproduced in the shipped files**
  under this project's naming constraint; the citable sources above are
  used instead.
- Search-result snippets were never treated as verified; only fetched
  pages count.
