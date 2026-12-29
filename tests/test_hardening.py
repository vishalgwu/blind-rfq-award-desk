"""Concurrency, ledger, pipeline, CLI and monitoring tests.

These prove the failure-mode claims in docs/ARCHITECTURE.md: concurrent
double-award yields exactly one trade, journals always balance, escrow
reconciles, the data pipeline rejects bad records and is idempotent, and
the ops CLI never invents fields or binds without a human.
"""
import json
import os
import sqlite3
import sys
import tempfile
import threading
import unittest
from datetime import date

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
from rfq_desk import RFQDesk, DeskError          # noqa: E402
import pipeline                                  # noqa: E402
import rfq_cli                                   # noqa: E402

CFG = {"system_memory_gb": 2048, "nic_speed_gbps": 400}
SPEC = {
    "asset_type": "node", "gpu_slug": "h100-sxm5", "gpu_count_per_node": 8,
    "quantity": 4, "grade_minimum": "C", "warranty_min_months": 12,
    "max_lead_time_days": 45, "delivery_state": "TX", "config": CFG,
    "exact_axes": ["nic_speed_gbps"],
}


def quote(price, **kw):
    return {"unit_price_cents": price, "grade_offered": "C",
            "lead_time_days": 30, "warranty_months": 12, "config": CFG, **kw}


def awarded_desk():
    d = RFQDesk()
    d.seed_demo()
    rid = d.create_rfq("buyer-1", SPEC, "k1")["id"]
    b = d.submit_quote(rid, "dealer-b", quote(21_300_000))
    trade = d.accept_quote(rid, "buyer-1", b["id"], binding_ack=True)
    return d, rid, trade["trade_id"]


class ConcurrencyTest(unittest.TestCase):
    def test_concurrent_double_award_exactly_one_trade(self):
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "desk.db")
            setup = RFQDesk(path)
            setup.seed_demo()
            rid = setup.create_rfq("buyer-1", SPEC, "k1")["id"]
            qa = setup.submit_quote(rid, "dealer-a", quote(21_800_000))["id"]
            qb = setup.submit_quote(rid, "dealer-b", quote(21_300_000))["id"]
            setup.db.close()

            barrier = threading.Barrier(2)
            results = []

            def attempt(quote_id):
                desk = RFQDesk(path)  # separate connection, like two requests
                barrier.wait(timeout=10)
                try:
                    results.append(("ok", desk.accept_quote(
                        rid, "buyer-1", quote_id, binding_ack=True)))
                except DeskError as e:
                    results.append(("err", e.status))
                finally:
                    desk.db.close()

            threads = [threading.Thread(target=attempt, args=(q,))
                       for q in (qa, qb)]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=30)

            self.assertEqual(sorted(r[0] for r in results), ["err", "ok"])
            check = RFQDesk(path)
            n_trades = check.db.execute(
                "SELECT COUNT(*) AS n FROM trades").fetchone()["n"]
            self.assertEqual(n_trades, 1)
            self.assertTrue(check.reconcile()["ok"])

    def test_cancelled_rfq_award_rejected_and_quote_retry_safe(self):
        d = RFQDesk()
        d.seed_demo()
        rid = d.create_rfq("buyer-1", SPEC, "k1")["id"]
        q1 = d.submit_quote(rid, "dealer-b", quote(21_300_000), "qk")
        q2 = d.submit_quote(rid, "dealer-b", quote(21_300_000), "qk")  # retry
        self.assertEqual(q1["id"], q2["id"])
        d.cancel_rfq(rid, "buyer-1")
        with self.assertRaises(DeskError) as cm:
            d.accept_quote(rid, "buyer-1", q1["id"], binding_ack=True)
        self.assertEqual(cm.exception.status, 409)


class LedgerTest(unittest.TestCase):
    def test_journals_balance_and_escrow_lifecycle(self):
        d, _, tid = awarded_desk()
        balances = d.ledger_balances()
        self.assertEqual(balances["buyer_receivable:buyer-1"], 85_200_000)
        self.assertEqual(balances["dealer_payable:dealer-b"], -85_200_000)
        self.assertTrue(d.reconcile()["ok"])

        d.transition_trade(tid, "ops-1", "payment_secured")
        self.assertEqual(d.ledger_balances()["escrow_cash"], 85_200_000)
        self.assertTrue(d.reconcile()["ok"])

        for step in ["shipped", "delivered", "inspection_passed", "settled"]:
            d.transition_trade(tid, "ops-1", step)
        self.assertTrue(all(v == 0 for v in d.ledger_balances().values()))
        self.assertTrue(d.reconcile()["ok"])

    def test_cancel_after_payment_refunds_and_reconciles(self):
        d, _, tid = awarded_desk()
        d.transition_trade(tid, "ops-1", "payment_secured")
        d.transition_trade(tid, "ops-1", "cancelled")
        self.assertTrue(all(v == 0 for v in d.ledger_balances().values()))
        self.assertTrue(d.reconcile()["ok"])

    def test_metrics_snapshot(self):
        d, _, tid = awarded_desk()
        m = d.metrics()
        self.assertEqual(m["trades_by_status"], {"confirmed": 1})
        self.assertEqual(m["audit_gap_trades"], 0)
        self.assertTrue(m["reconciliation_ok"])


class CatalogTest(unittest.TestCase):
    def test_form_factor_and_memory_validation(self):
        d = RFQDesk()
        d.seed_demo()
        with self.assertRaises(DeskError):  # rack is 72 GPUs, not 8
            d.create_rfq("buyer-1", {**SPEC, "asset_type": "rack"})
        with self.assertRaises(DeskError):  # H100 is 80 GB, not 141
            d.create_rfq("buyer-1", {**SPEC, "config": {"gpu_memory_gb": 141}})


class PipelineTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        schema = os.path.join(os.path.dirname(__file__), "..", "src", "schema.sql")
        with open(schema, encoding="utf-8") as fh:
            self.db.executescript(fh.read())
        seed = os.path.join(os.path.dirname(__file__), "..", "src",
                            "market_seed.json")
        with open(seed, encoding="utf-8") as fh:
            self.observations = json.load(fh)["observations"]
        self.today = date(2026, 12, 26)

    def test_load_and_idempotent_rerun(self):
        first = pipeline.load_observations(self.db, self.observations, self.today)
        second = pipeline.load_observations(self.db, self.observations, self.today)
        self.assertEqual(first["inserted"], len(self.observations))
        self.assertEqual(second["inserted"], 0)
        report = pipeline.reconciliation_report(self.db)
        self.assertEqual(report["observations_in_db"], len(self.observations))
        h100_used = [c for c in report["comparisons"]
                     if c["gpu_slug"] == "h100-sxm5" and c["condition"] == "USED"
                     and c["unit"] == "usd_per_node"][0]
        self.assertEqual(len(h100_used["sources"]), 2)  # reference + ask
        self.assertLess(h100_used["spread_pct"], 1.0)   # $195k vs $196k

    def test_validation_rejects_bad_records_atomically(self):
        good = dict(self.observations[0])
        for mutate in [
                lambda o: o.update(value_cents=-5),
                lambda o: o.update(value_cents=195000),        # dollars, not cents
                lambda o: o.update(observed_date="2020-01-01"),  # stale
                lambda o: o.update(source_url="http://insecure.example"),
                lambda o: o.update(gpu_slug="unknown-gpu"),
                lambda o: o.pop("source")]:
            bad = dict(good)
            mutate(bad)
            with self.assertRaises(pipeline.PipelineError):
                pipeline.load_observations(self.db, [bad], self.today)
        n = self.db.execute(
            "SELECT COUNT(*) AS n FROM market_observations").fetchone()["n"]
        self.assertEqual(n, 0)  # nothing partially loaded

    def test_disagreement_flagged_not_averaged(self):
        rows = [dict(self.observations[1]),  # H100 used reference $195k
                {**self.observations[1], "source": "Other Source",
                 "source_url": "https://example.com/prices",
                 "value_cents": 30_000_000}]  # $300k: >50% away
        pipeline.load_observations(self.db, rows, self.today)
        report = pipeline.reconciliation_report(self.db)
        self.assertEqual(len(report["flagged"]), 1)


class CliTest(unittest.TestCase):
    def test_parser_extracts_and_never_invents(self):
        result = rfq_cli.draft_rfq(
            "need 4x H100 nodes used, 12mo warranty, delivery TX "
            "within 45 days, 400G NIC, 2TB RAM")
        spec = result["draft_spec"]
        self.assertEqual(spec["gpu_slug"], "h100-sxm5")
        self.assertEqual(spec["quantity"], 4)
        self.assertEqual(spec["max_lead_time_days"], 45)
        self.assertTrue(result["ready_to_submit"])
        self.assertFalse(result["binding"])

        vague = rfq_cli.draft_rfq("looking for some GPUs soon")
        self.assertEqual(vague["draft_spec"], {})
        self.assertFalse(vague["ready_to_submit"])
        self.assertTrue(vague["questions_for_human"])

    def test_submit_requires_human_ack(self):
        text = "need 4x H100 nodes used, delivery TX"
        self.assertEqual(rfq_cli.main(["draft", text, "--submit"]), 2)


class P2PythonCoreTest(unittest.TestCase):
    def setUp(self):
        self.d = RFQDesk()
        self.d.seed_demo()

    def test_bool_is_not_an_int(self):
        with self.assertRaises(DeskError):
            self.d.create_rfq("buyer-1", {**SPEC, "quantity": True})
        rid = self.d.create_rfq("buyer-1", SPEC)["id"]
        with self.assertRaises(DeskError):
            self.d.submit_quote(rid, "dealer-a", quote(True))
        with self.assertRaises(DeskError):
            self.d.submit_quote(
                rid, "dealer-a", quote(100, shipping_cents=True))

    def test_negative_shipping_is_422_not_duplicate_409(self):
        rid = self.d.create_rfq("buyer-1", SPEC)["id"]
        with self.assertRaises(DeskError) as ctx:
            self.d.submit_quote(
                rid, "dealer-a", quote(100, shipping_cents=-1))
        self.assertEqual(ctx.exception.status, 422)
        with self.assertRaises(DeskError):
            self.d.submit_quote(rid, "dealer-a", quote(100, lead_time_days=-1))

    def test_dealer_cannot_settle_own_trade(self):
        d, _rid, tid = awarded_desk()
        with self.assertRaises(DeskError) as ctx:
            d.transition_trade(tid, "dealer-b", "payment_secured")
        self.assertEqual(ctx.exception.status, 403)
        d.transition_trade(tid, "buyer-1", "payment_secured")
        with self.assertRaises(DeskError):
            d.transition_trade(tid, "buyer-1", "shipped")
        d.transition_trade(tid, "dealer-b", "shipped")
        d.transition_trade(tid, "buyer-1", "delivered")
        d.transition_trade(tid, "buyer-1", "inspection_passed")
        with self.assertRaises(DeskError):
            d.transition_trade(tid, "dealer-b", "settled")
        d.transition_trade(tid, "buyer-1", "settled")

    def test_non_dict_spec_and_quote_rejected(self):
        with self.assertRaises(DeskError):
            self.d.create_rfq("buyer-1", ["not", "a", "dict"])
        rid = self.d.create_rfq("buyer-1", SPEC)["id"]
        with self.assertRaises(DeskError):
            self.d.submit_quote(rid, "dealer-a", "nope")


if __name__ == "__main__":
    unittest.main()
