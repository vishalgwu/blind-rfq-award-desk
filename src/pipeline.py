"""Market-data pipeline: ingest -> validate -> idempotent load -> reconcile.

Input is a JSON seed derived only from cited public sources
(docs/DATA_SOURCES.md). The pipeline refuses bad records instead of
repairing them silently, a rerun inserts no duplicates, and the
reconciliation report flags cross-source disagreement instead of
averaging it away.

Run:  python3 src/pipeline.py [--db market.db] [--seed src/market_seed.json]
"""
from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
from datetime import date

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from rfq_desk import CATALOG, normalize_condition  # noqa: E402

METRICS = {"reference_value", "median_ask", "rental_median"}
UNITS = {"usd_per_node", "usd_per_gpu_hour", "usd_per_gpu", "usd_per_rack"}


def _catalog_slugs() -> set[str]:
    """Observation slugs validate against the full hardware catalog
    (src/catalog.json: NVIDIA + AMD + Intel SKUs), not only the narrower
    tradeable set in rfq_desk.CATALOG — cited market data legitimately
    covers GPUs the desk does not yet trade. Unknown slugs still reject."""
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                        "catalog.json")
    try:
        with open(path, encoding="utf-8") as fh:
            slugs = {s["gpu_slug"] for s in json.load(fh)["skus"]}
    except (OSError, ValueError, KeyError, TypeError):
        slugs = set()
    return slugs | CATALOG


KNOWN_SLUGS = _catalog_slugs()
# Canonical condition terms; legacy lowercase words (new/used) and
# letter grades are accepted on input and normalised to canonical.
# Rental rows keep condition "n/a" (not a hardware condition lane).
CONDITIONS = {"NEW", "REFURBISHED", "USED", "AS_IS", "n/a"}


def canonical_condition(value) -> str | None:
    if isinstance(value, str) and value.strip().lower() == "n/a":
        return "n/a"
    return normalize_condition(value)
REQUIRED = ["source", "source_url", "metric", "gpu_slug", "configuration",
            "condition", "unit", "observed_date", "accessed_date"]
MAX_AGE_DAYS = 400  # older than this is stale and rejected, not loaded
DISAGREEMENT_THRESHOLD = 0.10  # >10% spread across sources gets flagged


class PipelineError(Exception):
    pass


def validate_observation(obs: dict, today: date | None = None) -> list[str]:
    today = today or date.today()
    errors = []
    for field in REQUIRED:
        if not obs.get(field):
            errors.append(f"missing {field}")
    if errors:
        return errors
    if obs["metric"] not in METRICS:
        errors.append(f"unknown metric {obs['metric']}")
    if obs["unit"] not in UNITS:
        errors.append(f"unknown unit {obs['unit']}")
    if canonical_condition(obs["condition"]) is None:
        errors.append(f"unknown condition {obs['condition']}")
    if obs["gpu_slug"] not in KNOWN_SLUGS:
        errors.append(f"unknown gpu_slug {obs['gpu_slug']}")
    if not str(obs["source_url"]).startswith("https://"):
        errors.append("source_url must be https")
    value, low, high = (obs.get("value_cents"), obs.get("value_low_cents"),
                        obs.get("value_high_cents"))
    if value is None and (low is None or high is None):
        errors.append("need value_cents or a low/high range")
    for name, v in [("value_cents", value), ("value_low_cents", low),
                    ("value_high_cents", high)]:
        if v is not None and (not isinstance(v, int) or isinstance(v, bool) or v <= 0):
            errors.append(f"{name} must be a positive integer (cents)")
    if low is not None and high is not None and low > high:
        errors.append("value_low_cents exceeds value_high_cents")
    if value is not None and low is not None and high is not None \
            and not low <= value <= high:
        errors.append("value_cents outside its own low/high range")
    # Unit sanity: a node price in cents is millions; a GPU-hour is hundreds.
    point = value if value is not None else low
    if point is not None and obs["unit"] == "usd_per_node" and point < 1_000_000:
        errors.append("usd_per_node value implausibly small; unit mismatch?")
    if point is not None and obs["unit"] == "usd_per_gpu_hour" and point > 100_000:
        errors.append("usd_per_gpu_hour value implausibly large; unit mismatch?")
    # Bare-card appraisals run thousands to tens of thousands of dollars;
    # a rack is millions. Same mismatch guard, per legitimate unit.
    if point is not None and obs["unit"] == "usd_per_gpu" \
            and not 100_000 <= point <= 10_000_000:
        errors.append("usd_per_gpu value outside bare-card range; unit mismatch?")
    if point is not None and obs["unit"] == "usd_per_rack" and point < 10_000_000:
        errors.append("usd_per_rack value implausibly small; unit mismatch?")
    try:
        observed = date.fromisoformat(obs["observed_date"])
        accessed = date.fromisoformat(obs["accessed_date"])
    except ValueError:
        errors.append("dates must be ISO YYYY-MM-DD")
        return errors
    if observed > today:
        errors.append("observed_date is in the future")
    if accessed < observed:
        errors.append("accessed_date before observed_date")
    if (today - observed).days > MAX_AGE_DAYS:
        errors.append(f"stale observation ({(today - observed).days} days old)")
    return errors


def load_observations(db: sqlite3.Connection, observations: list[dict],
                      today: date | None = None) -> dict:
    """Validate all, then load idempotently. Any invalid record aborts the
    whole batch: partial loads are how records drift across systems."""
    seen, problems = set(), []
    for i, obs in enumerate(observations):
        key = (obs.get("source"), obs.get("metric"), obs.get("gpu_slug"),
               obs.get("configuration"), obs.get("condition"),
               obs.get("observed_date"), obs.get("unit"))
        if key in seen:
            problems.append(f"record {i}: duplicate key in batch {key}")
        seen.add(key)
        for err in validate_observation(obs, today):
            problems.append(f"record {i} ({obs.get('gpu_slug')}): {err}")
    if problems:
        raise PipelineError("validation failed:\n  " + "\n  ".join(problems))

    inserted = 0
    with db:
        for obs in observations:
            cur = db.execute(
                "INSERT OR IGNORE INTO market_observations (source, source_url,"
                " metric, gpu_slug, configuration, condition, value_cents,"
                " value_low_cents, value_high_cents, unit, observed_date,"
                " accessed_date, note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (obs["source"], obs["source_url"], obs["metric"], obs["gpu_slug"],
                 obs["configuration"],
                 canonical_condition(obs["condition"]),
                 obs.get("value_cents"),
                 obs.get("value_low_cents"), obs.get("value_high_cents"),
                 obs["unit"], obs["observed_date"], obs["accessed_date"],
                 obs.get("note", "")))
            inserted += cur.rowcount
    return {"submitted": len(observations), "inserted": inserted,
            "already_present": len(observations) - inserted}


def reconciliation_report(db: sqlite3.Connection) -> dict:
    """Compare sources per GPU/condition/unit. Disagreement is reported,
    never averaged away. Ranges are compared by midpoint and labelled."""
    rows = db.execute(
        "SELECT gpu_slug, condition, unit, source, metric, value_cents,"
        " value_low_cents, value_high_cents, observed_date"
        " FROM market_observations ORDER BY gpu_slug, condition, source").fetchall()
    groups: dict[tuple, list[dict]] = {}
    for r in rows:
        point = r["value_cents"]
        if point is None:
            point = (r["value_low_cents"] + r["value_high_cents"]) // 2
        condition = canonical_condition(r["condition"]) or r["condition"]
        groups.setdefault((r["gpu_slug"], condition, r["unit"]), []).append({
            "source": r["source"], "metric": r["metric"],
            "point_cents": point, "is_range_midpoint": r["value_cents"] is None,
            "observed_date": r["observed_date"]})
    comparisons = []
    for (gpu, condition, unit), entries in sorted(groups.items()):
        points = [e["point_cents"] for e in entries]
        spread = (max(points) - min(points)) / min(points) if len(points) > 1 else 0.0
        comparisons.append({
            "gpu_slug": gpu, "condition": condition, "unit": unit,
            "sources": entries, "spread_pct": round(spread * 100, 2),
            "flag": ("DISAGREEMENT >10%: investigate before publishing a mark"
                     if spread > DISAGREEMENT_THRESHOLD else "consistent")})
    total = db.execute("SELECT COUNT(*) AS n FROM market_observations").fetchone()["n"]
    return {"observations_in_db": total, "comparisons": comparisons,
            "flagged": [c for c in comparisons if c["flag"].startswith("DISAGREE")]}


def run(db_path: str, seed_path: str) -> dict:
    with open(seed_path, encoding="utf-8") as fh:
        observations = json.load(fh)["observations"]
    db = sqlite3.connect(db_path)
    db.row_factory = sqlite3.Row
    schema = os.path.join(os.path.dirname(os.path.abspath(__file__)), "schema.sql")
    with open(schema, encoding="utf-8") as fh:
        db.executescript(fh.read())
    result = load_observations(db, observations)
    result["reconciliation"] = reconciliation_report(db)
    return result


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--db", default="market.db")
    ap.add_argument("--seed", default=os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "market_seed.json"))
    args = ap.parse_args()
    try:
        print(json.dumps(run(args.db, args.seed), indent=2))
    except PipelineError as e:
        print(str(e), file=sys.stderr)
        raise SystemExit(1)
