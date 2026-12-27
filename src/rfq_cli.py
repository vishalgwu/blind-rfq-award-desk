"""Internal ops tool: messy RFQ text -> validated structured draft.

Design rule (agent-safe): software may draft and validate; a human binds.
The deterministic parser runs first and NEVER invents a missing field —
missing fields come back as questions. An optional language-model adapter
interface is defined for enrichment, but the shipped adapter is a stub
that works with no API key and makes no network calls; even with a real
adapter, its output must pass the same validation and a human must supply
binding_ack before any binding action. This CLI can create an RFQ (not a
binding trade); it has no award command at all.

Examples:
  python3 src/rfq_cli.py draft "need 4x H100 nodes used, 12mo warranty, \
      delivery TX within 45 days, 400G NIC, 2TB RAM"
  python3 src/rfq_cli.py draft "..." --submit --buyer buyer-1 \
      --db rfq_desk.db --binding-ack
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from rfq_desk import ASSET_CATALOG, DeskError, RFQDesk  # noqa: E402

GPU_PATTERNS = [
    (r"\ba100\b", "a100-80gb"), (r"\bh100\b", "h100-sxm5"),
    (r"\bh200\b", "h200-sxm5"), (r"\bb200\b", "b200-sxm6"),
    (r"\bb300\b", "b300-sxm6"),
]
US_STATES = {"TX": "Texas", "CA": "California", "VA": "Virginia", "NY": "New York",
             "WA": "Washington", "OR": "Oregon", "AZ": "Arizona", "NV": "Nevada",
             "IL": "Illinois", "GA": "Georgia", "NC": "North Carolina",
             "OH": "Ohio", "PA": "Pennsylvania", "CO": "Colorado", "UT": "Utah"}


class LLMAdapter:
    """Optional enrichment interface. Implementations must return a dict of
    candidate fields or None; output is validated exactly like parser
    output and can never set binding_ack."""

    def enrich(self, text: str, draft: dict) -> dict | None:
        raise NotImplementedError


class StubLLMAdapter(LLMAdapter):
    """Shipped default: no key, no network, no enrichment. Clearly a stub."""

    def enrich(self, text: str, draft: dict) -> None:
        return None


def parse_rfq_text(text: str) -> dict:
    """Deterministic extraction. Absent information stays absent."""
    t = " " + text.lower().strip() + " "
    spec: dict = {"config": {}}
    found: dict[str, str] = {}

    for pattern, slug in GPU_PATTERNS:
        if re.search(pattern, t):
            spec["gpu_slug"] = slug
            found["gpu_slug"] = slug
            break
    if re.search(r"\bnvl72\b|\brack\b", t):
        spec["asset_type"], spec["gpu_count_per_node"] = "rack", 72
    elif re.search(r"\bnode|server|hgx\b", t):
        spec["asset_type"], spec["gpu_count_per_node"] = "node", 8
    elif re.search(r"\bbare\b|\bcard\b|\bsxm\b", t):
        spec["asset_type"], spec["gpu_count_per_node"] = "bare", 1
    if "asset_type" in spec:
        found["asset_type"] = spec["asset_type"]

    m = re.search(r"(\d+)\s*(?:x|×|units?|nodes?|servers?|racks?|cards?)\b", t)
    if m:
        spec["quantity"] = int(m.group(1))
        found["quantity"] = m.group(0).strip()
    grade_letter = re.search(r"\bgrade\s*[:=]?\s*([abcd])\b", t)
    if grade_letter:
        spec["grade_minimum"] = {"a": "NEW", "b": "REFURBISHED",
                                 "c": "USED", "d": "AS_IS"}[
                                     grade_letter.group(1)]
    elif re.search(r"\bas[-_ ]is\b", t):
        spec["grade_minimum"] = "AS_IS"
    elif re.search(r"\brefurbished\b|\blike[- ]new\b", t):
        spec["grade_minimum"] = "REFURBISHED"
    elif re.search(r"\bused\b|\bpre[- ]owned\b", t):
        spec["grade_minimum"] = "USED"
    elif re.search(r"\bnew\b|\bsealed\b", t):
        spec["grade_minimum"] = "NEW"
    if "grade_minimum" in spec:
        found["grade_minimum"] = spec["grade_minimum"]

    m = re.search(r"(\d+)\s*(?:mo|months?)\s*(?:of\s*)?warranty|warranty\D{0,12}(\d+)\s*(?:mo|months?)", t)
    if m:
        spec["warranty_min_months"] = int(m.group(1) or m.group(2))
        found["warranty_min_months"] = str(spec["warranty_min_months"])
    m = re.search(r"(?:within|max(?:imum)?|lead(?: time)?\D{0,8})\s*(\d+)\s*days?", t)
    if m:
        spec["max_lead_time_days"] = int(m.group(1))
        found["max_lead_time_days"] = str(spec["max_lead_time_days"])
    for code, name in US_STATES.items():
        if re.search(rf"\b{code.lower()}\b", t) or name.lower() in t:
            spec["delivery_state"] = code
            found["delivery_state"] = code
            break
    m = re.search(r"(\d+)\s*(?:g|gbps)\s*(?:nic|network|ethernet|infiniband)", t)
    if m:
        spec["config"]["nic_speed_gbps"] = int(m.group(1))
        spec.setdefault("exact_axes", []).append("nic_speed_gbps")
    m = re.search(r"(\d+(?:\.\d+)?)\s*tb\s*(?:ram|system memory|memory)", t)
    if m:
        spec["config"]["system_memory_gb"] = int(float(m.group(1)) * 1024)
    m = re.search(r"(\d+)\s*gb\s*(?:ram|system memory)", t)
    if m:
        spec["config"]["system_memory_gb"] = int(m.group(1))
    if not spec["config"]:
        del spec["config"]
    return {"spec": spec, "extracted": found}


QUESTIONS = {
    "gpu_slug": "Which GPU model? (a100-80gb, h100-sxm5, h200-sxm5, b200-sxm6, b300-sxm6)",
    "asset_type": "Asset type: bare card, 8-GPU node, or 72-GPU rack?",
    "quantity": "How many units?",
    "grade_minimum": "Minimum condition? NEW, REFURBISHED, USED or AS_IS",
    "delivery_state": "Delivery state? (dealers see state only, pre-award)",
    "warranty_min_months": "Minimum warranty in months? (0 if none required)",
    "max_lead_time_days": "Maximum lead time in days?",
}
REQUIRED_FIELDS = ["gpu_slug", "asset_type", "quantity", "grade_minimum",
                   "delivery_state"]


def draft_rfq(text: str, adapter: LLMAdapter | None = None) -> dict:
    parsed = parse_rfq_text(text)
    spec = parsed["spec"]
    enrichment = (adapter or StubLLMAdapter()).enrich(text, spec)
    if enrichment:  # validated below like everything else; never trusted raw
        for k, v in enrichment.items():
            spec.setdefault(k, v)
    missing = [f for f in REQUIRED_FIELDS if f not in spec]
    questions = [QUESTIONS[f] for f in missing]
    questions += [QUESTIONS[f] for f in ("warranty_min_months", "max_lead_time_days")
                  if f not in spec]
    catalog = ASSET_CATALOG.get(spec.get("gpu_slug", ""), {})
    warnings = []
    claimed = (spec.get("config") or {}).get("gpu_memory_gb")
    if claimed and catalog.get("gpu_memory_gb") and claimed != catalog["gpu_memory_gb"]:
        warnings.append(f"gpu_memory_gb {claimed} != catalog {catalog['gpu_memory_gb']}")
    # Stable idempotency key: same text -> same key -> safe retry.
    key = "cli-" + hashlib.sha256(text.strip().lower().encode()).hexdigest()[:16]
    return {"draft_spec": spec, "extracted": parsed["extracted"],
            "missing_required": missing, "questions_for_human": questions,
            "warnings": warnings, "idempotency_key": key,
            "ready_to_submit": not missing and not warnings,
            "binding": False,
            "note": "Draft only. A human must answer the questions and "
                    "confirm before submission; awarding always requires "
                    "binding_ack from the buyer."}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)
    d = sub.add_parser("draft", help="draft + dry-run validate (default, no writes)")
    d.add_argument("text")
    d.add_argument("--submit", action="store_true",
                   help="create the RFQ after human confirmation")
    d.add_argument("--buyer", default="buyer-1")
    d.add_argument("--db", default="rfq_desk.db")
    d.add_argument("--binding-ack", action="store_true",
                   help="human confirms this draft is correct and complete")
    args = ap.parse_args(argv)

    result = draft_rfq(args.text)
    if not args.submit:
        print(json.dumps(result, indent=2))
        return 0 if result["ready_to_submit"] else 2
    if not args.binding_ack:
        print(json.dumps({**result, "error":
              "refusing to submit without --binding-ack (human confirmation)"},
              indent=2))
        return 2
    if not result["ready_to_submit"]:
        print(json.dumps({**result, "error":
              "draft is incomplete; answer questions_for_human first"}, indent=2))
        return 2
    desk = RFQDesk(args.db)
    desk.seed_demo()
    try:
        created = desk.create_rfq(args.buyer, result["draft_spec"],
                                  result["idempotency_key"])
    except DeskError as e:
        print(json.dumps({"error": e.message, "status": e.status}, indent=2))
        return 1
    print(json.dumps({"submitted": created,
                      "idempotency_key": result["idempotency_key"]}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
