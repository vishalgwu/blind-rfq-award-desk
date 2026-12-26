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
import sqlite3
import statistics
import uuid
from datetime import datetime, timedelta, timezone

GRADES = {"A": 3, "B": 2, "C": 1}  # A new/sealed, B refurbished, C used
CATALOG = {"a100-80gb", "h100-sxm5", "h200-sxm5", "b200-sxm6", "b300-sxm6"}
ASSET_TYPES = {"bare", "node", "rack"}

SETTLEMENT_TRANSITIONS = {
    "confirmed": {"payment_secured", "cancelled"},
    "payment_secured": {"shipped", "cancelled", "disputed"},
    "shipped": {"delivered", "disputed"},
    "delivered": {"inspection_passed", "inspection_failed", "disputed"},
    "inspection_passed": {"settled", "disputed"},
    "inspection_failed": {"disputed", "cancelled"},
    "disputed": {"cancelled", "settled"},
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


class RFQDesk:
    def __init__(self, db_path: str = ":memory:"):
        self.db = sqlite3.connect(db_path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys = ON")
        self._schema()

    # -- schema ---------------------------------------------------------
    def _schema(self) -> None:
        self.db.executescript(
            """
            CREATE TABLE IF NOT EXISTS organizations (
                id TEXT PRIMARY KEY, name TEXT NOT NULL,
                type TEXT NOT NULL CHECK (type IN ('buyer','dealer','ops')),
                kyb_status TEXT NOT NULL CHECK (kyb_status IN ('verified','pending','rejected'))
            );
            CREATE TABLE IF NOT EXISTS rfqs (
                id TEXT PRIMARY KEY, buyer_org_id TEXT NOT NULL,
                direction TEXT NOT NULL DEFAULT 'BUY',
                asset_type TEXT NOT NULL, gpu_slug TEXT NOT NULL,
                gpu_count_per_node INTEGER NOT NULL, quantity INTEGER NOT NULL,
                grade_minimum TEXT NOT NULL, grade_is_exact INTEGER NOT NULL DEFAULT 0,
                config_json TEXT NOT NULL DEFAULT '{}',
                exact_axes_json TEXT NOT NULL DEFAULT '[]',
                delivery_state TEXT NOT NULL,
                delivery_city_private TEXT, delivery_street_private TEXT,
                delivery_deadline TEXT, max_lead_time_days INTEGER,
                quote_deadline_at TEXT NOT NULL, warranty_min_months INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'open',
                version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS quotes (
                id TEXT PRIMARY KEY, rfq_id TEXT NOT NULL, dealer_org_id TEXT NOT NULL,
                unit_price_cents INTEGER NOT NULL, shipping_cents INTEGER NOT NULL DEFAULT 0,
                quantity_offered INTEGER NOT NULL, grade_offered TEXT NOT NULL,
                lead_time_days INTEGER NOT NULL, warranty_months INTEGER NOT NULL,
                config_json TEXT NOT NULL DEFAULT '{}',
                status TEXT NOT NULL DEFAULT 'submitted',
                expires_at TEXT NOT NULL, created_at TEXT NOT NULL,
                UNIQUE (rfq_id, dealer_org_id)
            );
            CREATE TABLE IF NOT EXISTS trades (
                id TEXT PRIMARY KEY, rfq_id TEXT NOT NULL UNIQUE,
                accepted_quote_id TEXT NOT NULL UNIQUE,
                buyer_org_id TEXT NOT NULL, dealer_org_id TEXT NOT NULL,
                unit_price_cents INTEGER NOT NULL, quantity INTEGER NOT NULL,
                total_price_cents INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'confirmed',
                version INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL, settled_at TEXT
            );
            CREATE TABLE IF NOT EXISTS audit_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
                actor_org_id TEXT, event_type TEXT NOT NULL,
                old_status TEXT, new_status TEXT,
                payload_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS idempotency_keys (
                org_id TEXT NOT NULL, key TEXT NOT NULL, endpoint TEXT NOT NULL,
                request_hash TEXT NOT NULL, response_json TEXT NOT NULL,
                PRIMARY KEY (org_id, key, endpoint)
            );
            """
        )
        self.db.commit()

    # -- helpers --------------------------------------------------------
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

    # -- seed -----------------------------------------------------------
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

    # -- RFQ ------------------------------------------------------------
    def create_rfq(self, buyer_org_id: str, spec: dict,
                   idempotency_key: str | None = None) -> dict:
        replay = self._idem_replay(buyer_org_id, idempotency_key, "create_rfq", spec)
        if replay is not None:
            return replay
        self._require_verified(buyer_org_id, "buyer")
        errors = []
        if spec.get("asset_type") not in ASSET_TYPES:
            errors.append("asset_type must be bare, node or rack")
        if spec.get("gpu_slug") not in CATALOG:
            errors.append("unknown gpu_slug")
        if not isinstance(spec.get("quantity"), int) or not 1 <= spec["quantity"] <= 1000:
            errors.append("quantity must be 1..1000")
        if spec.get("grade_minimum") not in GRADES:
            errors.append("grade_minimum must be A, B or C")
        if not spec.get("delivery_state"):
            errors.append("delivery_state is required")
        deadline = spec.get("delivery_deadline")
        if deadline and deadline < _now().date().isoformat():
            errors.append("delivery_deadline is in the past")
        if errors:
            raise DeskError(422, "; ".join(errors))

        rfq_id = f"rfq-{uuid.uuid4().hex[:10]}"
        quote_days = int(spec.get("quote_deadline_days", 3))
        with self.db:
            self.db.execute(
                "INSERT INTO rfqs (id, buyer_org_id, asset_type, gpu_slug,"
                " gpu_count_per_node, quantity, grade_minimum, grade_is_exact,"
                " config_json, exact_axes_json, delivery_state,"
                " delivery_city_private, delivery_street_private, delivery_deadline,"
                " max_lead_time_days, quote_deadline_at, warranty_min_months, created_at)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (rfq_id, buyer_org_id, spec["asset_type"], spec["gpu_slug"],
                 int(spec.get("gpu_count_per_node", 8)), spec["quantity"],
                 spec["grade_minimum"], int(bool(spec.get("grade_is_exact"))),
                 json.dumps(spec.get("config", {})),
                 json.dumps(spec.get("exact_axes", [])),
                 spec["delivery_state"], spec.get("delivery_city"),
                 spec.get("delivery_street"), deadline,
                 spec.get("max_lead_time_days"),
                 _iso(_now() + timedelta(days=quote_days)),
                 int(spec.get("warranty_min_months", 0)), _iso(_now())))
            self._audit("rfq", rfq_id, buyer_org_id, "rfq_created", None, "open")
            result = {"id": rfq_id, "status": "open"}
            self._idem_store(buyer_org_id, idempotency_key, "create_rfq", spec, result)
        return result

    def get_rfq(self, rfq_id: str, viewer_org_id: str) -> dict:
        row = self.db.execute("SELECT * FROM rfqs WHERE id=?", (rfq_id,)).fetchone()
        if row is None:
            raise DeskError(404, "rfq not found")
        out = {k: row[k] for k in row.keys()}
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

    # -- quotes ---------------------------------------------------------
    def submit_quote(self, rfq_id: str, dealer_org_id: str, quote: dict,
                     idempotency_key: str | None = None) -> dict:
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
        price = quote.get("unit_price_cents")
        if not isinstance(price, int) or price <= 0:
            raise DeskError(422, "unit_price_cents must be a positive integer (cents)")
        if quote.get("grade_offered") not in GRADES:
            raise DeskError(422, "grade_offered must be A, B or C")
        quote_id = f"q-{uuid.uuid4().hex[:10]}"
        expires = _now() + timedelta(days=float(quote.get("expires_in_days", 2)))
        try:
            with self.db:
                self.db.execute(
                    "INSERT INTO quotes (id, rfq_id, dealer_org_id, unit_price_cents,"
                    " shipping_cents, quantity_offered, grade_offered, lead_time_days,"
                    " warranty_months, config_json, expires_at, created_at)"
                    " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                    (quote_id, rfq_id, dealer_org_id, price,
                     int(quote.get("shipping_cents", 0)),
                     int(quote.get("quantity_offered", rfq["quantity"])),
                     quote["grade_offered"], int(quote["lead_time_days"]),
                     int(quote["warranty_months"]),
                     json.dumps(quote.get("config", {})), _iso(expires), _iso(_now())))
                self._audit("quote", quote_id, dealer_org_id, "quote_submitted", None, "submitted")
                result = {"id": quote_id, "status": "submitted"}
                self._idem_store(dealer_org_id, idempotency_key, "submit_quote", payload, result)
        except sqlite3.IntegrityError:
            raise DeskError(409, "dealer already has an active quote on this RFQ")
        return result

    def _quote_view(self, rfq: sqlite3.Row, q: sqlite3.Row) -> dict:
        """Normalise a quote to a comparable landed cost and flag compliance."""
        reasons = []
        if GRADES[q["grade_offered"]] < GRADES[rfq["grade_minimum"]]:
            reasons.append("grade below minimum")
        if rfq["grade_is_exact"] and q["grade_offered"] != rfq["grade_minimum"]:
            reasons.append("grade is not exact")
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
        landed_unit = q["unit_price_cents"] + (
            q["shipping_cents"] // max(q["quantity_offered"], 1))
        return {
            "id": q["id"], "dealer_org_id": q["dealer_org_id"],
            "unit_price_cents": q["unit_price_cents"],
            "landed_unit_cents": landed_unit,
            "landed_total_cents": landed_unit * rfq["quantity"],
            "grade_offered": q["grade_offered"],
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

    # -- award ----------------------------------------------------------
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
            self.db.commit()
        except BaseException:
            self.db.rollback()
            raise
        return {"trade_id": trade_id, "status": "confirmed",
                "total_price_cents": total}

    # -- settlement -----------------------------------------------------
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
            settled_at = _iso(_now()) if to_status == "settled" else trade["settled_at"]
            self.db.execute(
                "UPDATE trades SET status=?, version=version+1, settled_at=? WHERE id=?",
                (to_status, settled_at, trade_id))
            self._audit("trade", trade_id, actor_org_id, "settlement_transition",
                        trade["status"], to_status, {"note": note})
        return {"trade_id": trade_id, "status": to_status}

    def trade_timeline(self, trade_id: str) -> list[dict]:
        rows = self.db.execute(
            "SELECT * FROM audit_events WHERE entity_id=? OR entity_id IN"
            " (SELECT rfq_id FROM trades WHERE id=?) ORDER BY id",
            (trade_id, trade_id)).fetchall()
        return [{k: r[k] for k in r.keys()} for r in rows]

    # -- pricing --------------------------------------------------------
    def price_mark(self, gpu_slug: str, asset_type: str = "node",
                   grade: str = "C") -> dict:
        """Median settled-trade mark. Quotes never enter the settled mark."""
        rows = self.db.execute(
            "SELECT t.unit_price_cents FROM trades t"
            " JOIN rfqs r ON r.id = t.rfq_id"
            " JOIN quotes q ON q.id = t.accepted_quote_id"
            " WHERE t.status='settled' AND r.gpu_slug=? AND r.asset_type=?"
            " AND q.grade_offered=?",
            (gpu_slug, asset_type, grade)).fetchall()
        prices = [r["unit_price_cents"] for r in rows]
        if not prices:
            return {"gpu_slug": gpu_slug, "asset_type": asset_type, "grade": grade,
                    "mark_cents": None, "n": 0, "confidence": "no_data",
                    "as_of": _iso(_now())}
        return {"gpu_slug": gpu_slug, "asset_type": asset_type, "grade": grade,
                "mark_cents": int(statistics.median(prices)), "n": len(prices),
                "confidence": "low" if len(prices) < 3 else "normal",
                "as_of": _iso(_now())}
