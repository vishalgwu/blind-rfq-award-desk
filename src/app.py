"""Thin HTTP API over rfq_desk.RFQDesk. Standard library only.

REFERENCE ONLY - NOT DEPLOYED. This Python core (src/*.py) is a
localhost reference model of a subset of the rules; the deployed
product is the Cloudflare Worker (src/worker.js). It has ZERO real
authentication: identity is just the X-Org-Id header, so anyone who
can reach the port can act as any seeded organisation. It binds
127.0.0.1 only - never expose it on a network, never deploy it.

Run:  python3 src/app.py            (http://127.0.0.1:8000)
Demo: python3 src/app.py --demo     (prints the award-desk walkthrough)

Every authorisation rule below the identity stub is real.
"""
from __future__ import annotations

import json
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse, parse_qs

from rfq_desk import RFQDesk, DeskError

desk = RFQDesk("rfq_desk.db")
desk.seed_demo()


def demo() -> None:
    d = RFQDesk()
    d.seed_demo()
    rfq = d.create_rfq("buyer-1", {
        "asset_type": "node", "gpu_slug": "h100-sxm5", "gpu_count_per_node": 8,
        "quantity": 4, "grade_minimum": "USED", "warranty_min_months": 12,
        "max_lead_time_days": 45, "delivery_state": "TX",
        "delivery_city": "Dallas", "delivery_street": "1 Example Way",
        "config": {"system_memory_gb": 2048, "nic_speed_gbps": 400},
        "exact_axes": ["nic_speed_gbps"],
    }, idempotency_key="demo-rfq-1")
    rid = rfq["id"]
    cfg = {"system_memory_gb": 2048, "nic_speed_gbps": 400}
    d.submit_quote(rid, "dealer-a", {"unit_price_cents": 20_500_000,
                   "grade_offered": "USED", "lead_time_days": 90,
                   "warranty_months": 0, "config": cfg})
    b = d.submit_quote(rid, "dealer-b", {"unit_price_cents": 21_300_000,
                       "grade_offered": "USED", "lead_time_days": 30,
                       "warranty_months": 12, "config": cfg})
    d.submit_quote(rid, "dealer-c", {"unit_price_cents": 21_800_000,
                   "grade_offered": "REFURBISHED", "lead_time_days": 20,
                   "warranty_months": 12, "config": cfg})
    print("Buyer comparison (landed cost, compliant first):")
    for q in d.list_quotes(rid, "buyer-1"):
        print(f"  {q['dealer_org_id']}: ${q['landed_unit_cents']/100:,.0f}/node"
              f" compliant={q['compliant']} {q['non_compliant_reasons']}")
    print("Dealer A sees only:", [q["dealer_org_id"] for q in d.list_quotes(rid, "dealer-a")])
    trade = d.accept_quote(rid, "buyer-1", b["id"], binding_ack=True)
    print("Awarded:", trade)
    for step in ["payment_secured", "shipped", "delivered",
                 "inspection_passed", "settled"]:
        print(" ", d.transition_trade(trade["trade_id"], "ops-1", step))
    print("H100 USED node mark:", d.price_mark("h100-sxm5", "node", "USED"))
    print("Ledger balances:", d.ledger_balances())
    print("Reconciliation:", d.reconcile()["checks"], "ok =", d.reconcile()["ok"])
    print("Metrics:", {k: d.metrics()[k] for k in
          ("trades_by_status", "settled_value_cents", "audit_gap_trades")})


class Handler(BaseHTTPRequestHandler):
    def _send(self, status, obj):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        length = int(self.headers.get("Content-Length") or 0)
        parsed = json.loads(self.rfile.read(length) or b"{}")
        if not isinstance(parsed, dict):
            raise DeskError(422, "JSON body must be an object")
        return parsed

    def _route(self, method):
        org = self.headers.get("X-Org-Id", "")
        idem = self.headers.get("Idempotency-Key")
        parts = [p for p in urlparse(self.path).path.split("/") if p]
        query = {k: v[0] for k, v in parse_qs(urlparse(self.path).query).items()}
        try:
            if method == "GET" and parts == ["health"]:
                rec = desk.reconcile()
                return (200 if rec["ok"] else 503), {
                    "ok": rec["ok"], "reconciliation": rec["checks"]}
            if method == "GET" and parts == ["metrics"]:
                return 200, desk.metrics()
            if method == "GET" and parts == ["ledger", "balances"]:
                return 200, {"balances_cents": desk.ledger_balances(),
                             "reconciliation": desk.reconcile()}
            if method == "POST" and parts == ["rfqs"]:
                return 201, desk.create_rfq(org, self._body(), idem)
            if method == "GET" and len(parts) == 2 and parts[0] == "rfqs":
                return 200, desk.get_rfq(parts[1], org)
            if method == "POST" and len(parts) == 3 and parts[0] == "rfqs" and parts[2] == "quotes":
                return 201, desk.submit_quote(parts[1], org, self._body(), idem)
            if method == "GET" and len(parts) == 3 and parts[0] == "rfqs" and parts[2] == "quotes":
                return 200, {"quotes": desk.list_quotes(parts[1], org)}
            if method == "POST" and len(parts) == 3 and parts[0] == "rfqs" and parts[2] == "accept-quote":
                body = self._body()
                return 200, desk.accept_quote(parts[1], org, body["quote_id"],
                                              bool(body.get("binding_ack")))
            if method == "POST" and len(parts) == 3 and parts[0] == "rfqs" and parts[2] == "cancel":
                return 200, desk.cancel_rfq(parts[1], org)
            if method == "POST" and len(parts) == 3 and parts[0] == "trades" and parts[2] == "transition":
                body = self._body()
                return 200, desk.transition_trade(parts[1], org, body["to_status"],
                                                  body.get("note", ""))
            if method == "GET" and len(parts) == 3 and parts[0] == "trades" and parts[2] == "timeline":
                return 200, {"events": desk.trade_timeline(parts[1])}
            if method == "GET" and parts == ["pricing", "mark"]:
                return 200, desk.price_mark(query.get("gpu_slug", "h100-sxm5"),
                                            query.get("asset_type", "node"),
                                            query.get("grade", "USED"))
            return 404, {"error": "not found"}
        except DeskError as e:
            return e.status, {"error": e.message}
        except (KeyError, ValueError, TypeError, AttributeError) as e:
            return 422, {"error": str(e)}

    def do_GET(self):
        self._handle("GET")

    def do_POST(self):
        self._handle("POST")

    def log_message(self, *args):
        pass  # structured access log is emitted in _handle instead

    def _handle(self, method):
        started = time.time()
        status, obj = self._route(method)
        # One structured JSON log line per request: greppable, alertable.
        print(json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                          "method": method, "path": self.path,
                          "org": self.headers.get("X-Org-Id", ""),
                          "status": status,
                          "ms": round((time.time() - started) * 1000, 1)}),
              file=sys.stderr, flush=True)
        self._send(status, obj)


if __name__ == "__main__":
    if "--demo" in sys.argv:
        demo()
    else:
        print("Blind RFQ Award Desk on http://127.0.0.1:8000  (X-Org-Id: buyer-1)")
        HTTPServer(("127.0.0.1", 8000), Handler).serve_forever()
