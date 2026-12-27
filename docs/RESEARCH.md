# Research — the problem this product solves

Access date for sources below: **2026-12-26**. Evidence labels:
**Verified** = primary source or company filing. **Reported** = secondary
press/analysis. **Inferred** = our reasoning. Analyst market-size figures
conflict by definition (used-hardware sales vs financing volume vs total
data-center GPU spend are different denominators), so no single market-size
number is quoted as fact.

The in-product version of this page is **#/research**: the market board,
settled mark, history series and fleet calculator there are fetched live
from `GET /api/market` and `GET /api/market/history`, not hardcoded.

## The problem

AI hardware — bare GPUs, 8-GPU HGX nodes, rack-scale systems — is a
hundreds-of-billions asset class with no venue and no reference price.
It still changes hands through phone calls, forwarded spreadsheets and
long email threads. Same-looking nodes get quoted tens of thousands apart
because configuration (CPU/RAM/NIC/storage/cooling), condition, warranty
and delivery were never pinned, so quotes are not comparable.

Status-quo failure chain: invisible demand → free-text specs → indicative
quotes with no deadline or binding force → ad-hoc diligence → wire-and-trust
payment → settlement tracked in email → price information dies in inboxes,
so the next trade, lender and insurer restart price discovery from zero.

## Why now

- **Scale (Verified).** NVIDIA Data Center revenue was $107.6B in the
  quarter ended 2026-10-25 (earnings release 2026-11-17, via
  https://aimunin.com/en/data/nvidia-datacenter-revenue/). The installed
  base being financed, refreshed and resold is measured in hundreds of
  billions; 2023–24 fleets reach end of premium life as newer generations
  ramp, creating a secondary-supply wave (Inferred from generation cycle).
- **Hardware became collateral (Reported).** More than $20B of GPU-backed
  lending facilities have been announced; pricing follows the customer
  contract more than the chip because chip residual value has no
  observable market price
  (https://www.wing.vc/content/how-the-gpu-became-collateral).
  Lenders therefore advance against appraisals and claimed value.
- **Three numbers are routinely confused (Verified in our cited data).**
  A used H100 8-GPU node shows a $195,000 appraisal reference (American
  Compute, Oct 2026 Rack Report, data through Aug 2026,
  https://www.amcompute.com/appraisals/h100) and a $196,000 median seller
  ask (FastGPU listings read 2026-12-25/26,
  https://fastgpu.co/gpu-server-prices/h100-sxm). Neither is an executed
  price. Rental list medians (e.g. H100 $4.48/GPU-hour,
  https://gpucompare.com/price-index, checked 2026-12-26) price GPU-hours,
  not the asset. Full table and exclusions: docs/DATA_SOURCES.md.
- **Compliance pressure (Reported).** Export-control diversion through
  shell buyers makes counterparty verification and an audit trail a
  feature, not overhead.

## The idea, in one line

One pinned RFQ format → verified dealers quote **blind and firm** →
landed-cost comparison with non-compliance flagged → accepting a quote is
a **binding trade** → settlement tracked to inspection → the price mark is
computed from **settled trades only**, with observation count and
confidence, suppressed below n=3 so a single trade cannot republish a
counterparty's price. A quote is an opinion; a settled trade is a receipt.

## Pain → product map

| Pain | Product answer | Where |
|---|---|---|
| Phone/spreadsheet trading, incomparable specs | Messy intake (email, Excel, PDF, phone note, screenshot text) extracted, PII-redacted, injection-screened, pinned to one RFQ schema; human confirms | `#/intake`, docs/INTAKE_GUARDRAILS.md |
| Indicative quotes, cheapest headline hides bad terms | Blind firm quotes, server-side landed-cost ranking, non-compliant flagged with reasons | `#/rfqs` |
| No reference price; ask/appraisal/rental confused | Settled-only mark with n/confidence, n<3 suppression; cited data labelled by lane, never mixed | `#/market`, `#/research` |
| Collateral marked by appraisal | Fleet valuation from live cited marks with advance-rate haircut (arithmetic, not a lending offer) | `#/research` |
| Settlement on trust, disputes without record | Atomic single-winner binding award, settlement state machine, double-entry ledger, append-only audit | `#/activity` |
| Identity/inventory leakage | Dealers see delivery state only pre-award, never rival prices; verified participants | docs/SECURITY.md |
| Agents acting without accountability | Agent UID + scoped token, immutable hash-chained action log, 95/90 confidence threshold routing to human review, agents can never bind | docs/AGENT_IDENTITY.md |

## Data honesty rules

- Cited public values carry source + date and lane (appraisal / ask /
  rental list). They are context, never executed-trade evidence.
- Sample trades are labelled Sample and never mixed with real data.
- No per-GPU price is derived by dividing a node price; no single
  "current" price is claimed where sources disagree — ranges are shown.
- The settled mark publishes n and confidence with the value, and
  suppresses the value below n=3.
- Honest limits: no real KYB vendor, payments/escrow banking, contracts
  or shipping integration; escrow is a ledger model. See README.
