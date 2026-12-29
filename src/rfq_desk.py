"""Blind RFQ Award Desk: a small trading system that cannot lie.

Core invariants enforced here (not in the UI):
- Money is integer cents; totals are derived server-side.
- Only KYB-verified organisations can trade.
- Dealers see only their own quote; buyer city/street stay private pre-award.
- Exactly one quote can be accepted, atomically; acceptance creates one
  binding trade and rejects every other quote.
- Expired quotes and cancelled/expired RFQs cannot be awarded.
- Settlement moves only through legal transitions; inspection failure
  blocks settlement.
- Every state change writes an append-only audit event in the same
  transaction.
- The price mark uses settled trades only, shows its observation count,
  and never exposes a counterparty.
"""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import uuid
from datetime import datetime, timedelta, timezone

# Canonical condition terminology: NEW > REFURBISHED > USED > AS_IS.
# API/UI display only these terms. Legacy letter grades are accepted
# on input and mapped (A=NEW, B=REFURBISHED, C=USED, D=AS_IS); the
# stored legacy grade columns are a mirror only (AS_IS mirrors to
# 'C', the closest legacy lane, for databases created before AS_IS
# existed) and the canonical condition columns are authoritative.
CONDITION_RANK = {"NEW": 4, "REFURBISHED": 3, "USED": 2, "AS_IS": 1}
LEGACY_GRADE_TO_CONDITION = {"A": "NEW", "B": "REFURBISHED",
                             "C": "USED", "D": "AS_IS"}
CONDITION_TO_LEGACY_GRADE = {"NEW": "A", "REFURBISHED": "B",
                             "USED": "C", "AS_IS": "C"}
_CONDITION_ALIASES = {"SEALED": "NEW", "NEW_SEALED": "NEW",
                      "REFURB": "REFURBISHED", "LIKE_NEW": "REFURBISHED",
                      "PRE_OWNED": "USED", "USED_TESTED": "USED"}


def normalize_condition(value) -> str | None:
    """Map any accepted condition input to its canonical term."""
    if not isinstance(value, str):
        return None
    v = value.strip().upper().replace("-", "_").replace(" ", "_")
    if v in CONDITION_RANK:
        return v
    return LEGACY_GRADE_TO_CONDITION.get(v) or _CONDITION_ALIASES.get(v)


def _condition_of(row, canonical_key: str, legacy_key: str) -> str | None:
    keys = row.keys() if hasattr(row, "keys") else row
    if canonical_key in keys:
        condition = normalize_condition(row[canonical_key])
        if condition:
            return condition
    return normalize_condition(row[legacy_key])
CATALOG = {"a100-80gb", "h100-sxm5", "h200-sxm5", "b200-sxm6", "b300-sxm6"}
ASSET_TYPES = {"bare", "node", "rack"}
# GPUs per asset by form factor. HGX nodes are 4 or 8 GPUs depending on
# generation; NVL72 is a 72-GPU rack-scale NVLink domain, not a node.
# Specs below are cited in docs/DATA_SOURCES.md (vendor pages, 2026-12-26).
GPU_COUNTS_BY_ASSET = {"bare": {1}, "node": {4, 8}, "rack": {72}}
ASSET_CATALOG = {
    "a100-80gb": {"gpu_memory_gb": 80, "memory_type": "HBM2e",
                  "nvlink_gbps": 600, "max_tdp_w": 400, "form_factor": "SXM4"},
    "h100-sxm5": {"gpu_memory_gb": 80, "memory_type": "HBM3",
                  "nvlink_gbps": 900, "max_tdp_w": 700, "form_factor": "SXM5"},
    "h200-sxm5": {"gpu_memory_gb": 141, "memory_type": "HBM3e",
                  "nvlink_gbps": 900, "max_tdp_w": 700, "form_factor": "SXM"},
    "b200-sxm6": {"gpu_memory_gb": 180, "memory_type": "HBM3e",
                  "nvlink_gbps": 1800, "max_tdp_w": 1000, "form_factor": "SXM6"},
    # Per-GPU memory for the HGX B300 module was not verified on a fetched
    # vendor page, so it is deliberately None rather than assumed.
    "b300-sxm6": {"gpu_memory_gb": None, "memory_type": "HBM3e",
                  "nvlink_gbps": 1800, "max_tdp_w": None, "form_factor": "SXM6"},
}

SETTLEMENT_TRANSITIONS = {
    "confirmed": {"payment_secured", "cancelled"},
    "payment_secured": {"shipped", "cancelled", "disputed"},
    "shipped": {"delivered", "disputed"},
    "delivered": {"inspection_passed", "inspection_failed", "disputed"},
    "inspection_passed": {"settled", "disputed"},
    "inspection_failed": {"disputed", "cancelled"},
    "disputed": {"cancelled"},
    "settled": set(),
    "cancelled": set(),
}


class DeskError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.isoformat()


def _is_int(value) -> bool:
    # bool is an int subclass: True must never pass as quantity/price.
    return isinstance(value, int) and not isinstance(value, bool)


def _require_int(value, field: str, lo: int, hi: int) -> int:
    if not _is_int(value) or not lo <= value <= hi:
        raise DeskError(422, f"{field} must be an integer {lo}..{hi}")
    return value


class RFQDesk:
    def __init__(self, db_path: str = ":memory:"):
        self.db = sqlite3.connect(db_path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.execute("PRAGMA busy_timeout = 5000")
        if db_path != ":memory:":
            self.db.execute("PRAGMA journal_mode = WAL")
        self._schema()

    # -- schema
    def _schema(self) -> None:
        schema_path = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                   "schema.sql")
        with open(schema_path, encoding="utf-8") as fh:
            self.db.executescript(fh.read())
        # Lazy terminology migration for databases created before the
        # canonical condition columns existed: additive columns, then
        # backfill from the legacy grade letters (NULLs only, so AS_IS
        # rows are never overwritten back to USED).
        for table, column in (("rfqs", "condition_minimum"),
                              ("quotes", "condition")):
            cols = {r[1] for r in
                    self.db.execute(f"PRAGMA table_info({table})")}
            if cols and column not in cols:
                self.db.execute(
                    f"ALTER TABLE {table} ADD COLUMN {column} TEXT")
        self.db.execute(
            "UPDATE rfqs SET condition_minimum = CASE grade_minimum"
            " WHEN 'A' THEN 'NEW' WHEN 'B' THEN 'REFURBISHED'"
            " WHEN 'D' THEN 'AS_IS' ELSE 'USED' END"
            " WHERE condition_minimum IS NULL")
        self.db.execute(
            "UPDATE quotes SET condition = CASE grade_offered"
            " WHEN 'A' THEN 'NEW' WHEN 'B' THEN 'REFURBISHED'"
            " WHEN 'D' THEN 'AS_IS' ELSE 'USED' END"
            " WHERE condition IS NULL")
        self.db.commit()

    # -- helpers
    def _audit(self, entity, entity_id, actor, event, old, new, payload=None):
        self.db.execute(
            "INSERT INTO audit_events (entity_type, entity_id, actor_org_id,"
            " event_type, old_status, new_status, payload_json, created_at)"
            " VALUES (?,?,?,?,?,?,?,?)",
            (entity, entity_id, actor, event, old, new,
             json.dumps(payload or {}), _iso(_now())),
        )

    def _org(self, org_id: str) -> sqlite3.Row:
        row = self.db.execute(
            "SELECT * FROM organizations WHERE id = ?", (org_id,)).fetchone()
        if row is None:
            raise DeskError(404, f"unknown organisation {org_id}")
        return row

    def _require_verified(self, org_id: str, *types: str) -> sqlite3.Row:
        org = self._org(org_id)
        if types and org["type"] not in types:
            raise DeskError(403, f"organisation type {org['type']} cannot do this")
        if org["kyb_status"] != "verified":
            raise DeskError(403, "organisation is not KYB-verified")
        return org

    def _idem_replay(self, org_id, key, endpoint, payload):
        """Return stored response for a replay, raise on key reuse with a
        different payload, or return None for a first request."""
        if not key:
            return None
        digest = hashlib.sha256(
            json.dumps(payload, sort_keys=True).encode()).hexdigest()
        row = self.db.execute(
            "SELECT * FROM idempotency_keys WHERE org_id=? AND key=? AND endpoint=?",
            (org_id, key, endpoint)).fetchone()
        if row is None:
            return None
        if row["request_hash"] != digest:
            raise DeskError(409, "idempotency key reused with a different payload")
        return json.loads(row["response_json"])

    def _idem_store(self, org_id, key, endpoint, payload, response):
        if not key:
            return
        digest = hashlib.sha256(
            json.dumps(payload, sort_keys=True).encode()).hexdigest()
        self.db.execute(
            "INSERT INTO idempotency_keys VALUES (?,?,?,?,?)",
            (org_id, key, endpoint, digest, json.dumps(response)))

    # -- seed
    def seed_demo(self) -> None:
        orgs = [
            ("buyer-1", "Northwind AI (buyer)", "buyer", "verified"),
            ("buyer-2", "Other Buyer", "buyer", "verified"),
            ("dealer-a", "Dealer A", "dealer", "verified"),
            ("dealer-b", "Dealer B", "dealer", "verified"),
            ("dealer-c", "Dealer C", "dealer", "verified"),
            ("dealer-pending", "Unverified Dealer", "dealer", "pending"),
            ("ops-1", "Market Operations", "ops", "verified"),
        ]
        self.db.executemany(
            "INSERT OR IGNORE INTO organizations VALUES (?,?,?,?)", orgs)
        self.db.commit()

    # -- RFQ
    def create_rfq(self, buyer_org_id: str, spec: dict,
                   idempotency_key: str | None = None) -> dict:
        if not isinstance(spec, dict):
            raise DeskError(422, "spec must be a JSON object")
        replay = self._idem_replay(buyer_org_id, idempotency_key, "create_rfq", spec)
        if replay is not None:
            return replay
        self._require_verified(buyer_org_id, "buyer")
        errors = []
        if spec.get("asset_type") not in ASSET_TYPES:
            errors.append("asset_type must be bare, node or rack")
        elif not _is_int(spec.get("gpu_count_per_node", 8)) \
                or spec.get("gpu_count_per_node", 8) \
                not in GPU_COUNTS_BY_ASSET[spec["asset_type"]]:
            errors.append(
                f"gpu_count_per_node is incompatible with a "
                f"{spec['asset_type']} form factor "
                f"(allowed: {sorted(GPU_COUNTS_BY_ASSET[spec['asset_type']])})")
        catalog = ASSET_CATALOG.get(spec.get("gpu_slug"), {})
        claimed_memory = (spec.get("config") or {}).get("gpu_memory_gb")
        if (claimed_memory is not None and catalog.get("gpu_memory_gb")
                and claimed_memory != catalog["gpu_memory_gb"]):
            errors.append(
                f"gpu_memory_gb {claimed_memory} does not match the "
                f"{spec['gpu_slug']} catalog value {catalog['gpu_memory_gb']} GB")
        if spec.get("gpu_slug") not in CATALOG:
            errors.append("unknown gpu_slug")
        if not _is_int(spec.get("quantity")) or not 1 <= spec["quantity"] <= 1000:
            errors.append("quantity must be 1..1000")
        condition_minimum = normalize_condition(
            spec.get("grade_minimum", spec.get("condition_minimum")))
        if condition_minimum is None:
            errors.append("grade_minimum must be NEW, REFURBISHED, USED"
                          " or AS_IS (legacy A, B, C, D also accepted)")
        if not spec.get("delivery_state"):
            errors.append("delivery_state is required")
        deadline = spec.get("delivery_deadline")
        if deadline and deadline < _now().date().isoformat():
            errors.append("delivery_deadline is in the past")
        for field, lo, hi in (("quote_deadline_days", 1, 365),
                              ("warranty_min_months", 0, 120),
                              ("max_lead_time_days", 0, 730)):
            v = spec.get(field)
            if v is not None and (not _is_int(v) or not lo <= v <= hi):
                errors.append(f"{field} must be an integer {lo}..{hi}")
        if errors:
            raise DeskError(422, "; ".join(errors))

        rfq_id = f"rfq-{uuid.uuid4().hex[:10]}"
        quote_days = spec.get("quote_deadline_days", 3)
        with self.db:
            self.db.execute(
                "INSERT INTO rfqs (id, buyer_org_id, asset_type, gpu_slug,"
                " gpu_count_per_node, quantity, grade_minimum,"
                " condition_minimum, grade_is_exact,"
                " config_json, exact_axes_json, delivery_state,"
                " delivery_city_private, delivery_street_private, delivery_deadline,"
                " max_lead_time_days, quote_deadline_at, warranty_min_months, created_at)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (rfq_id, buyer_org_id, spec["asset_type"], spec["gpu_slug"],
                 spec.get("gpu_count_per_node", 8), spec["quantity"],
                 CONDITION_TO_LEGACY_GRADE[condition_minimum],
                 condition_minimum,
                 int(bool(spec.get("grade_is_exact"))),
                 json.dumps(spec.get("config", {})),
                 json.dumps(spec.get("exact_axes", [])),
                 spec["delivery_state"], spec.get("delivery_city"),
                 spec.get("delivery_street"), deadline,
                 spec.get("max_lead_time_days"),
                 _iso(_now() + timedelta(days=quote_days)),
                 spec.get("warranty_min_months", 0), _iso(_now())))
            self._audit("rfq", rfq_id, buyer_org_id, "rfq_created", None, "open")
            result = {"id": rfq_id, "status": "open",
                      "grade_minimum": condition_minimum,
                      "condition_minimum": condition_minimum}
            self._idem_store(buyer_org_id, idempotency_key, "create_rfq", spec, result)
        return result

    def get_rfq(self, rfq_id: str, viewer_org_id: str) -> dict:
        row = self.db.execute("SELECT * FROM rfqs WHERE id=?", (rfq_id,)).fetchone()
        if row is None:
            raise DeskError(404, "rfq not found")
        out = {k: row[k] for k in row.keys()}
        condition_minimum = _condition_of(
            row, "condition_minimum", "grade_minimum")
        out["grade_minimum"] = condition_minimum
        out["condition_minimum"] = condition_minimum
        if viewer_org_id != row["buyer_org_id"]:
            # Blind market: dealers see the state, never city/street.
            out.pop("delivery_city_private", None)
            out.pop("delivery_street_private", None)
        return out

    def cancel_rfq(self, rfq_id: str, buyer_org_id: str) -> dict:
        with self.db:
            row = self.db.execute("SELECT * FROM rfqs WHERE id=?", (rfq_id,)).fetchone()
            if row is None:
                raise DeskError(404, "rfq not found")
            if row["buyer_org_id"] != buyer_org_id:
                raise DeskError(403, "only the RFQ owner can cancel")
            if row["status"] != "open":
                raise DeskError(409, f"cannot cancel an RFQ in state {row['status']}")
            self.db.execute("UPDATE rfqs SET status='cancelled', version=version+1 WHERE id=?",
                            (rfq_id,))
            self._audit("rfq", rfq_id, buyer_org_id, "rfq_cancelled", "open", "cancelled")
        return {"id": rfq_id, "status": "cancelled"}

    # -- quotes
    def submit_quote(self, rfq_id: str, dealer_org_id: str, quote: dict,
                     idempotency_key: str | None = None) -> dict:
        if not isinstance(quote, dict):
            raise DeskError(422, "quote must be a JSON object")
        payload = {"rfq_id": rfq_id, **quote}
        replay = self._idem_replay(dealer_org_id, idempotency_key, "submit_quote", payload)
        if replay is not None:
            return replay
        self._require_verified(dealer_org_id, "dealer")
        rfq = self.db.execute("SELECT * FROM rfqs WHERE id=?", (rfq_id,)).fetchone()
        if rfq is None:
            raise DeskError(404, "rfq not found")
        if rfq["status"] != "open":
            raise DeskError(409, "rfq is not open for quotes")
        price = _require_int(quote.get("unit_price_cents"),
                             "unit_price_cents", 1, 10**12)
        shipping = _require_int(quote.get("shipping_cents", 0),
                                "shipping_cents", 0, 10**12)
        quantity_offered = _require_int(
            quote.get("quantity_offered", rfq["quantity"]),
            "quantity_offered", 1, 1000)
        lead_days = _require_int(quote.get("lead_time_days"),
                                 "lead_time_days", 0, 730)
        warranty = _require_int(quote.get("warranty_months"),
                                "warranty_months", 0, 120)
        expires_days = quote.get("expires_in_days", 2)
        if isinstance(expires_days, bool) or \
                not isinstance(expires_days, (int, float)) or \
                not -365 <= expires_days <= 365 or expires_days == 0:
            raise DeskError(422, "expires_in_days must be a number 0..365")
        condition = normalize_condition(
            quote.get("grade_offered", quote.get("condition")))
        if condition is None:
            raise DeskError(422, "grade_offered must be NEW, REFURBISHED,"
                                 " USED or AS_IS (legacy A, B, C, D also"
                                 " accepted)")
        quote_id = f"q-{uuid.uuid4().hex[:10]}"
        expires = _now() + timedelta(days=float(expires_days))
        try:
            with self.db:
                self.db.execute(
                    "INSERT INTO quotes (id, rfq_id, dealer_org_id, unit_price_cents,"
                    " shipping_cents, quantity_offered, grade_offered,"
                    " condition, lead_time_days,"
                    " warranty_months, config_json, expires_at, created_at)"
                    " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (quote_id, rfq_id, dealer_org_id, price,
                     shipping, quantity_offered,
                     CONDITION_TO_LEGACY_GRADE[condition], condition,
                     lead_days, warranty,
                     json.dumps(quote.get("config", {})), _iso(expires), _iso(_now())))
                self._audit("quote", quote_id, dealer_org_id, "quote_submitted", None, "submitted")
                result = {"id": quote_id, "status": "submitted",
                          "grade_offered": condition,
                          "condition": condition}
                self._idem_store(dealer_org_id, idempotency_key, "submit_quote", payload, result)
        except sqlite3.IntegrityError as exc:
            # Only the active-quote unique index is a 409; other
            # constraint failures are validation errors, not duplicates.
            if "UNIQUE" in str(exc):
                raise DeskError(
                    409, "dealer already has an active quote on this RFQ")
            raise DeskError(422, f"quote rejected by schema: {exc}")
        return result

    def _quote_view(self, rfq: sqlite3.Row, q: sqlite3.Row) -> dict:
        """Normalise a quote to a comparable landed cost and flag compliance."""
        reasons = []
        condition = _condition_of(q, "condition", "grade_offered")
        condition_minimum = _condition_of(
            rfq, "condition_minimum", "grade_minimum")
        if CONDITION_RANK[condition] < CONDITION_RANK[condition_minimum]:
            reasons.append("condition below minimum")
        if rfq["grade_is_exact"] and condition != condition_minimum:
            reasons.append("condition is not exact")
        if rfq["max_lead_time_days"] and q["lead_time_days"] > rfq["max_lead_time_days"]:
            reasons.append("lead time exceeds maximum")
        if q["warranty_months"] < rfq["warranty_min_months"]:
            reasons.append("warranty below minimum")
        if q["quantity_offered"] < rfq["quantity"]:
            reasons.append("quantity below requested")
        required = json.loads(rfq["config_json"] or "{}")
        offered = json.loads(q["config_json"] or "{}")
        exact = set(json.loads(rfq["exact_axes_json"] or "[]"))
        for axis, need in required.items():
            got = offered.get(axis)
            if got is None:
                reasons.append(f"missing config {axis}")
            elif axis in exact and got != need:
                reasons.append(f"{axis} must be exactly {need}")
            elif isinstance(need, (int, float)) and got < need:
                reasons.append(f"{axis} below minimum {need}")
        landed_total = q["unit_price_cents"] * rfq["quantity"] + q["shipping_cents"]
        landed_unit = round(landed_total / max(rfq["quantity"], 1))
        return {
            "id": q["id"], "dealer_org_id": q["dealer_org_id"],
            "unit_price_cents": q["unit_price_cents"],
            "landed_unit_cents": landed_unit,
            "landed_total_cents": landed_total,
            "grade_offered": condition, "condition": condition,
            "lead_time_days": q["lead_time_days"],
            "warranty_months": q["warranty_months"],
            "status": q["status"], "expires_at": q["expires_at"],
            "compliant": not reasons, "non_compliant_reasons": reasons,
        }

    def list_quotes(self, rfq_id: str, viewer_org_id: str) -> list[dict]:
        rfq = self.db.execute("SELECT * FROM rfqs WHERE id=?", (rfq_id,)).fetchone()
        if rfq is None:
            raise DeskError(404, "rfq not found")
        if viewer_org_id == rfq["buyer_org_id"]:
            rows = self.db.execute(
                "SELECT * FROM quotes WHERE rfq_id=?", (rfq_id,)).fetchall()
        else:
            # Blind bidding: a dealer only ever sees their own quote.
            rows = self.db.execute(
                "SELECT * FROM quotes WHERE rfq_id=? AND dealer_org_id=?",
                (rfq_id, viewer_org_id)).fetchall()
        views = [self._quote_view(rfq, q) for q in rows]
        views.sort(key=lambda v: (not v["compliant"], v["landed_unit_cents"]))
        return views

    # -- award
    def accept_quote(self, rfq_id: str, buyer_org_id: str, quote_id: str,
                     binding_ack: bool = False) -> dict:
        if not binding_ack:
            raise DeskError(422, "binding_ack=true is required: acceptance creates a binding trade")
        self._require_verified(buyer_org_id, "buyer")
        # One immediate transaction: check-and-award cannot interleave.
        self.db.execute("BEGIN IMMEDIATE")
        try:
            rfq = self.db.execute("SELECT * FROM rfqs WHERE id=?", (rfq_id,)).fetchone()
            if rfq is None:
                raise DeskError(404, "rfq not found")
            if rfq["buyer_org_id"] != buyer_org_id:
                raise DeskError(403, "only the RFQ-owning buyer can accept a quote")
            if rfq["status"] != "open":
                raise DeskError(409, f"rfq is {rfq['status']}, cannot award")
            if _iso(_now()) > rfq["quote_deadline_at"]:
                raise DeskError(409, "quote deadline has passed")
            quote = self.db.execute(
                "SELECT * FROM quotes WHERE id=? AND rfq_id=?", (quote_id, rfq_id)).fetchone()
            if quote is None:
                raise DeskError(404, "quote not found on this RFQ")
            if quote["status"] != "submitted":
                raise DeskError(409, f"quote is {quote['status']}")
            if _iso(_now()) > quote["expires_at"]:
                raise DeskError(409, "quote has expired")
            view = self._quote_view(rfq, quote)
            if not view["compliant"]:
                raise DeskError(409, "quote is non-compliant: "
                                + ", ".join(view["non_compliant_reasons"]))

            trade_id = f"trade-{uuid.uuid4().hex[:10]}"
            total = view["landed_total_cents"]
            self.db.execute(
                "UPDATE quotes SET status='accepted' WHERE id=?", (quote_id,))
            self.db.execute(
                "UPDATE quotes SET status='rejected' WHERE rfq_id=? AND id<>? AND status='submitted'",
                (rfq_id, quote_id))
            self.db.execute(
                "UPDATE rfqs SET status='awarded', version=version+1 WHERE id=?", (rfq_id,))
            self.db.execute(
                "INSERT INTO trades (id, rfq_id, accepted_quote_id, buyer_org_id,"
                " dealer_org_id, unit_price_cents, quantity, total_price_cents, created_at)"
                " VALUES (?,?,?,?,?,?,?,?,?)",
                (trade_id, rfq_id, quote_id, buyer_org_id, quote["dealer_org_id"],
                 view["landed_unit_cents"], rfq["quantity"], total, _iso(_now())))
            self._audit("quote", quote_id, buyer_org_id, "quote_accepted", "submitted", "accepted")
            self._audit("rfq", rfq_id, buyer_org_id, "rfq_awarded", "open", "awarded")
            self._audit("trade", trade_id, buyer_org_id, "trade_created", None, "confirmed",
                        {"total_price_cents": total})
            self._ledger(trade_id, "award", [
                (f"buyer_receivable:{buyer_org_id}", total, 0),
                (f"dealer_payable:{quote['dealer_org_id']}", 0, total),
            ])
            self.db.commit()
        except BaseException:
            self.db.rollback()
            raise
        return {"trade_id": trade_id, "status": "confirmed",
                "total_price_cents": total}

    # -- settlement
    def transition_trade(self, trade_id: str, actor_org_id: str,
                         to_status: str, note: str = "") -> dict:
        with self.db:
            trade = self.db.execute(
                "SELECT * FROM trades WHERE id=?", (trade_id,)).fetchone()
            if trade is None:
                raise DeskError(404, "trade not found")
            parties = {trade["buyer_org_id"], trade["dealer_org_id"]}
            actor = self._org(actor_org_id)
            if actor_org_id not in parties and actor["type"] != "ops":
                raise DeskError(403, "only trade parties or ops can advance settlement")
            allowed = SETTLEMENT_TRANSITIONS.get(trade["status"], set())
            if to_status not in allowed:
                raise DeskError(409, f"illegal transition {trade['status']} -> {to_status}")
            # Actor matrix (mirrors the Worker): payer-only money/
            # inspection acts, payee-only shipped; ops may act for
            # either side. The payee can never settle its own trade.
            if actor["type"] != "ops":
                payer_only = {"payment_secured", "delivered",
                              "inspection_passed", "inspection_failed",
                              "settled"}
                if to_status in payer_only and \
                        actor_org_id != trade["buyer_org_id"]:
                    raise DeskError(
                        403, "only the payer can confirm "
                        f"{to_status}; the payee cannot release its "
                        "own escrow")
                if to_status == "shipped" and \
                        actor_org_id != trade["dealer_org_id"]:
                    raise DeskError(
                        403, "only the payee/seller can mark shipped")
            settled_at = _iso(_now()) if to_status == "settled" else trade["settled_at"]
            self.db.execute(
                "UPDATE trades SET status=?, version=version+1, settled_at=? WHERE id=?",
                (to_status, settled_at, trade_id))
            self._audit("trade", trade_id, actor_org_id, "settlement_transition",
                        trade["status"], to_status, {"note": note})
            total = trade["total_price_cents"]
            if to_status == "payment_secured":
                # Buyer funds land in escrow; receivable is cleared.
                self._ledger(trade_id, "payment_secured", [
                    ("escrow_cash", total, 0),
                    (f"buyer_receivable:{trade['buyer_org_id']}", 0, total),
                ])
            elif to_status == "cancelled" and trade["status"] in (
                    "payment_secured", "shipped", "delivered",
                    "inspection_passed", "inspection_failed", "disputed"):
                # Escrow was funded: cancel the dealer payable and refund
                # the buyer from escrow. Two balanced journals.
                self._ledger(trade_id, "cancellation_obligation", [
                    (f"dealer_payable:{trade['dealer_org_id']}", total, 0),
                    (f"buyer_refund_payable:{trade['buyer_org_id']}", 0, total),
                ])
                self._ledger(trade_id, "cancellation_refund", [
                    (f"buyer_refund_payable:{trade['buyer_org_id']}", total, 0),
                    ("escrow_cash", 0, total),
                ])
            elif to_status == "cancelled":
                # Cancelled before payment: unwind award obligation.
                self._ledger(trade_id, "cancellation_unwind", [
                    (f"dealer_payable:{trade['dealer_org_id']}", total, 0),
                    (f"buyer_receivable:{trade['buyer_org_id']}", 0, total),
                ])
            elif to_status == "settled":
                # Escrow releases to the dealer; payable is cleared.
                self._ledger(trade_id, "settlement_release", [
                    (f"dealer_payable:{trade['dealer_org_id']}", total, 0),
                    ("escrow_cash", 0, total),
                ])
        return {"trade_id": trade_id, "status": to_status}

    def trade_timeline(self, trade_id: str) -> list[dict]:
        rows = self.db.execute(
            "SELECT * FROM audit_events WHERE entity_id=? OR entity_id IN"
            " (SELECT rfq_id FROM trades WHERE id=?) ORDER BY id",
            (trade_id, trade_id)).fetchall()
        return [{k: r[k] for k in r.keys()} for r in rows]


    # -- ledger / reconciliation / metrics
    def _ledger(self, trade_id: str, memo: str, lines: list[tuple]) -> str:
        """Write one balanced double-entry journal. Caller owns transaction."""
        debits = sum(d for _, d, _ in lines)
        credits = sum(c for _, _, c in lines)
        if debits != credits or debits <= 0:
            raise DeskError(500, f"unbalanced journal {memo}: {debits} != {credits}")
        journal_id = f"jrnl-{uuid.uuid4().hex[:10]}"
        for account, debit, credit in lines:
            self.db.execute(
                "INSERT INTO ledger_entries (journal_id, trade_id, account,"
                " debit_cents, credit_cents, memo, created_at)"
                " VALUES (?,?,?,?,?,?,?)",
                (journal_id, trade_id, account, debit, credit, memo, _iso(_now())))
        return journal_id

    def ledger_balances(self) -> dict:
        rows = self.db.execute(
            "SELECT account, SUM(debit_cents) - SUM(credit_cents) AS balance_cents"
            " FROM ledger_entries GROUP BY account ORDER BY account").fetchall()
        return {r["account"]: r["balance_cents"] for r in rows}

    def reconcile(self) -> dict:
        """Consistency checks across trades, ledger and audit. All SQL."""
        unbalanced = self.db.execute(
            "SELECT journal_id FROM ledger_entries GROUP BY journal_id"
            " HAVING SUM(debit_cents) != SUM(credit_cents)").fetchall()
        escrow = self.db.execute(
            "SELECT COALESCE(SUM(debit_cents) - SUM(credit_cents), 0) AS bal"
            " FROM ledger_entries WHERE account = 'escrow_cash'").fetchone()["bal"]
        # Escrow must equal totals of trades paid but not yet settled/cancelled.
        expected_escrow = self.db.execute(
            "SELECT COALESCE(SUM(total_price_cents), 0) AS t FROM trades"
            " WHERE status IN ('payment_secured','shipped','delivered',"
            " 'inspection_passed','inspection_failed','disputed')").fetchone()["t"]
        trades_without_audit = self.db.execute(
            "SELECT t.id FROM trades t LEFT JOIN audit_events a"
            " ON a.entity_type='trade' AND a.entity_id=t.id"
            " WHERE a.id IS NULL").fetchall()
        awarded_without_trade = self.db.execute(
            "SELECT r.id FROM rfqs r LEFT JOIN trades t ON t.rfq_id=r.id"
            " WHERE r.status='awarded' AND t.id IS NULL").fetchall()
        checks = {
            "all_journals_balanced": len(unbalanced) == 0,
            "escrow_matches_open_trades": escrow == expected_escrow,
            "every_trade_has_audit": len(trades_without_audit) == 0,
            "every_award_has_trade": len(awarded_without_trade) == 0,
        }
        return {"ok": all(checks.values()), "checks": checks,
                "escrow_cents": escrow, "expected_escrow_cents": expected_escrow,
                "balances": self.ledger_balances()}

    def metrics(self, stuck_after_days: int = 14) -> dict:
        """Operational snapshot for /metrics and the runbook."""
        def counts(table):
            return {r["status"]: r["n"] for r in self.db.execute(
                f"SELECT status, COUNT(*) AS n FROM {table} GROUP BY status")}
        cutoff = _iso(_now() - timedelta(days=stuck_after_days))
        stuck = [r["id"] for r in self.db.execute(
            "SELECT id FROM trades WHERE status NOT IN ('settled','cancelled')"
            " AND created_at < ?", (cutoff,))]
        audit_gaps = self.db.execute(
            "SELECT COUNT(*) AS n FROM trades t WHERE NOT EXISTS"
            " (SELECT 1 FROM audit_events a WHERE a.entity_type='trade'"
            "  AND a.entity_id=t.id AND a.event_type='trade_created')"
        ).fetchone()["n"]
        settled_value = self.db.execute(
            "SELECT COALESCE(SUM(total_price_cents),0) AS t FROM trades"
            " WHERE status='settled'").fetchone()["t"]
        return {"rfqs_by_status": counts("rfqs"),
                "quotes_by_status": counts("quotes"),
                "trades_by_status": counts("trades"),
                "stuck_trade_ids": stuck,
                "audit_gap_trades": audit_gaps,
                "settled_value_cents": settled_value,
                "reconciliation_ok": self.reconcile()["ok"],
                "as_of": _iso(_now())}

    # -- pricing
    def price_mark(self, gpu_slug: str, asset_type: str = "node",
                   grade: str = "USED") -> dict:
        """Median settled-trade mark per condition lane, computed in
        SQL. Quotes never enter. Legacy grades map to canonical."""
        condition = normalize_condition(grade)
        if condition is None:
            raise DeskError(422, "grade must be NEW, REFURBISHED, USED"
                                 " or AS_IS (legacy A, B, C, D also"
                                 " accepted)")
        base = (" FROM trades t JOIN rfqs r ON r.id = t.rfq_id"
                " JOIN quotes q ON q.id = t.accepted_quote_id"
                " WHERE t.status='settled' AND r.gpu_slug=?"
                " AND r.asset_type=? AND COALESCE(q.condition,"
                " CASE q.grade_offered WHEN 'A' THEN 'NEW'"
                " WHEN 'B' THEN 'REFURBISHED' WHEN 'D' THEN 'AS_IS'"
                " ELSE 'USED' END)=?")
        params = (gpu_slug, asset_type, condition)
        n = self.db.execute("SELECT COUNT(*) AS n" + base, params).fetchone()["n"]
        if n == 0:
            return {"gpu_slug": gpu_slug, "asset_type": asset_type,
                    "grade": condition, "condition": condition,
                    "mark_cents": None, "n": 0, "confidence": "no_data",
                    "as_of": _iso(_now())}
        # Median via ordered window: middle row, or mean of two middle rows.
        rows = self.db.execute(
            "SELECT t.unit_price_cents AS p" + base +
            " ORDER BY t.unit_price_cents LIMIT ? OFFSET ?",
            (*params, 2 - (n % 2), (n - 1) // 2)).fetchall()
        mark = sum(r["p"] for r in rows) // len(rows)
        return {"gpu_slug": gpu_slug, "asset_type": asset_type,
                "grade": condition, "condition": condition,
                "mark_cents": int(mark), "n": n,
                "confidence": "low" if n < 3 else "normal",
                "as_of": _iso(_now())}
