import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
from rfq_desk import RFQDesk, DeskError  # noqa: E402

CFG = {"system_memory_gb": 2048, "nic_speed_gbps": 400}
SPEC = {
    "asset_type": "node", "gpu_slug": "h100-sxm5", "gpu_count_per_node": 8,
    "quantity": 4, "grade_minimum": "C", "warranty_min_months": 12,
    "max_lead_time_days": 45, "delivery_state": "TX",
    "delivery_city": "Dallas", "delivery_street": "1 Example Way",
    "config": CFG, "exact_axes": ["nic_speed_gbps"],
}


def quote(price, lead=30, warranty=12, grade="C", cfg=None, **kw):
    return {"unit_price_cents": price, "grade_offered": grade,
            "lead_time_days": lead, "warranty_months": warranty,
            "config": cfg or CFG, **kw}


class DeskTest(unittest.TestCase):
    def setUp(self):
        self.d = RFQDesk()
        self.d.seed_demo()
        self.rid = self.d.create_rfq("buyer-1", SPEC, "k-rfq")["id"]

    def test_unverified_dealer_cannot_quote(self):
        with self.assertRaises(DeskError) as cm:
            self.d.submit_quote(self.rid, "dealer-pending", quote(21_300_000))
        self.assertEqual(cm.exception.status, 403)

    def test_invalid_rfq_rejected(self):
        with self.assertRaises(DeskError) as cm:
            self.d.create_rfq("buyer-1", {**SPEC, "quantity": 0})
        self.assertEqual(cm.exception.status, 422)

    def test_blind_bidding_and_delivery_privacy(self):
        self.d.submit_quote(self.rid, "dealer-a", quote(20_500_000, lead=90, warranty=0))
        self.d.submit_quote(self.rid, "dealer-b", quote(21_300_000))
        seen = self.d.list_quotes(self.rid, "dealer-a")
        self.assertEqual([q["dealer_org_id"] for q in seen], ["dealer-a"])
        dealer_view = self.d.get_rfq(self.rid, "dealer-a")
        self.assertNotIn("delivery_street_private", dealer_view)
        self.assertEqual(dealer_view["delivery_state"], "TX")

    def test_cheapest_headline_can_be_non_compliant(self):
        self.d.submit_quote(self.rid, "dealer-a", quote(20_500_000, lead=90, warranty=0))
        self.d.submit_quote(self.rid, "dealer-b", quote(21_300_000))
        ranked = self.d.list_quotes(self.rid, "buyer-1")
        self.assertEqual(ranked[0]["dealer_org_id"], "dealer-b")
        self.assertFalse(ranked[1]["compliant"])

    def test_config_minimum_vs_exact(self):
        bad = {**CFG, "nic_speed_gbps": 200}
        self.d.submit_quote(self.rid, "dealer-a", quote(21_000_000, cfg=bad))
        view = self.d.list_quotes(self.rid, "buyer-1")[0]
        self.assertFalse(view["compliant"])

    def test_idempotent_create_and_conflict(self):
        again = self.d.create_rfq("buyer-1", SPEC, "k-rfq")
        self.assertEqual(again["id"], self.rid)
        with self.assertRaises(DeskError) as cm:
            self.d.create_rfq("buyer-1", {**SPEC, "quantity": 8}, "k-rfq")
        self.assertEqual(cm.exception.status, 409)

    def test_atomic_single_winner_and_cents_math(self):
        a = self.d.submit_quote(self.rid, "dealer-a", quote(21_800_000))
        b = self.d.submit_quote(self.rid, "dealer-b", quote(21_300_000))
        with self.assertRaises(DeskError):  # no binding acknowledgement
            self.d.accept_quote(self.rid, "buyer-1", b["id"])
        trade = self.d.accept_quote(self.rid, "buyer-1", b["id"], binding_ack=True)
        self.assertEqual(trade["total_price_cents"], 85_200_000)  # $213k x 4
        with self.assertRaises(DeskError) as cm:  # second award must fail
            self.d.accept_quote(self.rid, "buyer-1", a["id"], binding_ack=True)
        self.assertEqual(cm.exception.status, 409)

    def test_only_owner_accepts_and_expired_quote_dies(self):
        q = self.d.submit_quote(self.rid, "dealer-b",
                                quote(21_300_000, expires_in_days=-1))
        with self.assertRaises(DeskError) as cm:
            self.d.accept_quote(self.rid, "buyer-2", q["id"], binding_ack=True)
        self.assertEqual(cm.exception.status, 403)
        with self.assertRaises(DeskError) as cm:
            self.d.accept_quote(self.rid, "buyer-1", q["id"], binding_ack=True)
        self.assertEqual(cm.exception.status, 409)

    def test_settlement_state_machine_and_inspection_failure(self):
        b = self.d.submit_quote(self.rid, "dealer-b", quote(21_300_000))
        trade = self.d.accept_quote(self.rid, "buyer-1", b["id"], binding_ack=True)
        tid = trade["trade_id"]
        with self.assertRaises(DeskError):  # cannot skip to settled
            self.d.transition_trade(tid, "ops-1", "settled")
        for step in ["payment_secured", "shipped", "delivered", "inspection_failed"]:
            self.d.transition_trade(tid, "ops-1", step)
        with self.assertRaises(DeskError):  # inspection failure blocks settle
            self.d.transition_trade(tid, "ops-1", "settled")
        self.assertTrue(self.d.trade_timeline(tid))

    def test_condition_terminology_canonical_and_legacy(self):
        # Legacy SPEC grade C displays canonically.
        rfq = self.d.get_rfq(self.rid, "buyer-1")
        self.assertEqual(rfq["grade_minimum"], "USED")
        self.assertEqual(rfq["condition_minimum"], "USED")
        # Every legacy letter + canonical term maps and displays.
        for given, canonical in [("A", "NEW"), ("B", "REFURBISHED"),
                                 ("C", "USED"), ("D", "AS_IS"),
                                 ("AS_IS", "AS_IS"), ("as-is", "AS_IS")]:
            rid = self.d.create_rfq(
                "buyer-1", {**SPEC, "grade_minimum": given})["id"]
            self.assertEqual(
                self.d.get_rfq(rid, "buyer-1")["condition_minimum"],
                canonical)
        with self.assertRaises(DeskError):
            self.d.create_rfq("buyer-1", {**SPEC, "grade_minimum": "E"})
        # AS_IS quote: compliant vs AS_IS minimum, not vs USED.
        as_is = self.d.create_rfq(
            "buyer-1", {**SPEC, "grade_minimum": "AS_IS"})["id"]
        self.d.submit_quote(as_is, "dealer-a",
                            quote(10_000_000, grade="D"))
        view = self.d.list_quotes(as_is, "buyer-1")[0]
        self.assertEqual(view["condition"], "AS_IS")
        self.assertEqual(view["grade_offered"], "AS_IS")
        self.assertTrue(view["compliant"])
        self.d.submit_quote(self.rid, "dealer-a",
                            quote(9_000_000, grade="AS_IS"))
        low = self.d.list_quotes(self.rid, "buyer-1")[0]
        self.assertFalse(low["compliant"])
        self.assertIn("condition below minimum",
                      low["non_compliant_reasons"])

    def test_mark_uses_settled_trades_only(self):
        b = self.d.submit_quote(self.rid, "dealer-b", quote(21_300_000))
        self.d.submit_quote(self.rid, "dealer-a", quote(15_000_000, lead=90, warranty=0))
        trade = self.d.accept_quote(self.rid, "buyer-1", b["id"], binding_ack=True)
        for step in ["payment_secured", "shipped", "delivered",
                     "inspection_passed", "settled"]:
            self.d.transition_trade(trade["trade_id"], "ops-1", step)
        mark = self.d.price_mark("h100-sxm5", "node", "C")  # legacy input
        self.assertEqual(mark["condition"], "USED")
        self.assertEqual(mark["grade"], "USED")
        self.assertEqual(mark["mark_cents"], 21_300_000)  # $150k quote ignored
        self.assertEqual(mark["n"], 1)
        self.assertEqual(mark["confidence"], "low")


if __name__ == "__main__":
    unittest.main()
