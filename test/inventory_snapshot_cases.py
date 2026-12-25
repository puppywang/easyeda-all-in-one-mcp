import copy
import json
import math
import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "inventory"))
from import_snapshot import (
    SCHEMA, ENDPOINT, SnapshotError, validate_snapshot, import_snapshot, file_hash
)

ORIGIN = "https://member.szlcsc.com"


def order(number, qty=2, code="C1", status="already_send"):
    return {
        "orderCode": "TEST-" + str(number), "uuid": "test-uuid-" + str(number),
        "orderTime": "2026-01-01 12:00:00", "orderStatus": status, "isArrive": True,
        "items": [{"productCode": code, "productModel": "TEST-R", "catalogName": "resistor",
                   "productName": "test resistor", "brandName": "test", "encapStandard": "0603",
                   "stockUnit": "pcs", "finalNumber": qty, "purchaseNumber": qty, "productPrice": 0.01}],
    }


def snapshot(orders=None, size=2):
    orders = orders if orders is not None else [order(1, 2), order(2, 3), order(3, 20, "C2", "canceled")]
    total_pages = max(1, math.ceil(len(orders) / size))
    pages = [{
        "origin": ORIGIN, "requestedPage": i,
        "page": {"currPage": i, "pageRow": size, "totalPage": total_pages, "totalRow": len(orders)},
        "orders": copy.deepcopy(orders[(i - 1) * size:i * size]),
    } for i in range(1, total_pages + 1)]
    stamp = datetime.now(timezone.utc).isoformat()
    return {"schema": SCHEMA, "source": {"origin": ORIGIN, "endpoint": ENDPOINT, "method": "GET"},
            "startedAt": stamp, "completedAt": stamp, "requestedPageSize": size,
            "pages": pages, "firstPageRecheck": copy.deepcopy(pages[0])}


class SnapshotCases(unittest.TestCase):
    def assert_error(self, code, fn):
        with self.assertRaises(SnapshotError) as caught:
            fn()
        self.assertEqual(caught.exception.code, code)

    def fixture(self, root, value=None):
        value = snapshot() if value is None else value
        capture = root / "capture.json"
        capture.write_text(json.dumps(value), encoding="utf-8")
        target = root / "inventory.json"
        target.write_text('{"C1":{"total_qty":2}}', encoding="utf-8")
        (root / "orders_raw.json").write_text(json.dumps([order(1)]), encoding="utf-8")
        (root / "boxes.json").write_text("old boxes", encoding="utf-8")
        (root / "inventory.html").write_text("old html", encoding="utf-8")
        return capture, target

    def test_complete_pages_and_cancelled_order_policy(self):
        orders, active, meta = validate_snapshot(snapshot())
        self.assertEqual(len(orders), 3)
        self.assertEqual(len(active), 2)
        self.assertEqual(meta["canceledOrders"], 1)

    def test_missing_page_rejected(self):
        value = snapshot()
        value["pages"].pop()
        self.assert_error("PAGES_INCOMPLETE", lambda: validate_snapshot(value))

    def test_empty_middle_or_partial_last_page_rejected(self):
        for i in [0, 1]:
            value = snapshot()
            value["pages"][i]["orders"] = []
            self.assert_error("PAGE_ROWS_INCOMPLETE", lambda: validate_snapshot(value))

    def test_totals_and_requested_page_cannot_drift(self):
        value = snapshot()
        value["pages"][1]["page"]["totalRow"] += 1
        self.assert_error("PAGINATION_CHANGED", lambda: validate_snapshot(value))
        value = snapshot()
        value["pages"][1]["page"]["currPage"] = 1
        self.assert_error("PAGE_NUMBER_MISMATCH", lambda: validate_snapshot(value))

    def test_repeated_orders_are_not_silently_deduplicated(self):
        value = snapshot()
        value["pages"][1]["orders"][0] = copy.deepcopy(value["pages"][0]["orders"][0])
        self.assert_error("DUPLICATE_ORDER", lambda: validate_snapshot(value))

    def test_first_page_recheck_must_match(self):
        value = snapshot()
        value["firstPageRecheck"]["orders"][0]["items"][0]["finalNumber"] += 1
        self.assert_error("CAPTURE_CHANGED", lambda: validate_snapshot(value))

    def test_expired_capture_rejected(self):
        value = snapshot()
        old = (datetime.now(timezone.utc) - timedelta(days=2)).isoformat()
        value["startedAt"] = value["completedAt"] = old
        self.assert_error("SNAPSHOT_EXPIRED", lambda: validate_snapshot(value))

    def test_unknown_status_and_malformed_quantities_rejected(self):
        self.assert_error("UNRECOGNIZED_ORDER_STATUS",
                          lambda: validate_snapshot(snapshot([order(1, status="new-unclassified-status")])))
        for qty in [-1, "NaN", 10**1000]:
            value = snapshot([order(1, qty=qty)])
            self.assert_error("INVALID_NUMBER", lambda: validate_snapshot(value))

    def test_credential_like_extra_fields_are_not_accepted(self):
        value = snapshot()
        value["cookies"] = "synthetic-forbidden-field"
        self.assert_error("SNAPSHOT_SCHEMA_INVALID", lambda: validate_snapshot(value))

    def test_shop_sku_prefixes_and_malformed_codes(self):
        orders, _, _ = validate_snapshot(snapshot([order(1, code="D12345"), order(2, code="C12345")]))
        self.assertEqual([o["items"][0]["productCode"] for o in orders], ["D12345", "C12345"])
        for code in [None, "D", "C12X", "d123", "X123", "D123\n", "C1/../D1"]:
            self.assert_error("PRODUCT_CODE_MISSING", lambda: validate_snapshot(snapshot([order(1, code=code)])))

    def test_validation_writes_nothing(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            capture, target = self.fixture(root)
            before = {p.name: p.read_bytes() for p in root.iterdir()}
            result = import_snapshot(capture, target)
            self.assertEqual(result["totalPcs"], 5)
            self.assertEqual(result["uniqueKinds"], 1)
            self.assertEqual(result["mode"], "validate")
            self.assertEqual(before, {p.name: p.read_bytes() for p in root.iterdir()})

    def test_previous_active_history_cannot_disappear(self):
        with tempfile.TemporaryDirectory() as temp:
            capture, target = self.fixture(Path(temp), snapshot([order(2)]))
            before = file_hash(target)
            self.assert_error("HISTORY_TRUNCATED", lambda: import_snapshot(capture, target))
            self.assertEqual(file_hash(target), before)

    def test_existing_inventory_requires_prior_order_archive(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            capture, target = self.fixture(root)
            (root / "orders_raw.json").unlink()
            before = file_hash(target)
            self.assert_error("HISTORY_BASELINE_REQUIRED", lambda: import_snapshot(capture, target))
            self.assertEqual(file_hash(target), before)

    def test_baseline_sha_is_required_for_publish(self):
        with tempfile.TemporaryDirectory() as temp:
            capture, target = self.fixture(Path(temp))
            before = file_hash(target)
            for expected in [None, "0" * 64]:
                self.assert_error("BASELINE_CHANGED", lambda: import_snapshot(capture, target, "publish", expected))
            self.assertEqual(file_hash(target), before)
            self.assertFalse((Path(temp) / "inventory-backups").exists())

    def test_successful_publish_preserves_backups_and_full_outputs(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            capture, target = self.fixture(root)
            before = target.read_bytes()
            checked = import_snapshot(capture, target)
            result = import_snapshot(capture, target, "publish", checked["currentInventorySha256"])
            self.assertEqual(json.loads(target.read_text(encoding="utf-8"))["C1"]["total_qty"], 5)
            self.assertEqual((Path(result["backupDir"]) / "inventory.json").read_bytes(), before)
            self.assertEqual(file_hash(target), checked["candidateInventorySha256"])
            manifest = json.loads((root / "inventory-refresh.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["outputs"]["inventory.json"], file_hash(target))
            self.assertFalse((root / ".inventory-import.lock").exists())
            self.assertEqual(len(json.loads((root / "orders_raw.json").read_text(encoding="utf-8"))), 3)

    def test_explicit_final_zero_does_not_use_purchase_quantity(self):
        with tempfile.TemporaryDirectory() as temp:
            value = snapshot([order(1, 0)])
            value["pages"][0]["orders"][0]["items"][0]["purchaseNumber"] = 10
            value["firstPageRecheck"] = copy.deepcopy(value["pages"][0])
            capture, target = self.fixture(Path(temp), value)
            result = import_snapshot(capture, target, "publish", file_hash(target))
            self.assertEqual(result["totalPcs"], 0)
            raw = json.loads((Path(temp) / "orders_raw.json").read_text(encoding="utf-8"))
            self.assertEqual(raw[0]["items"][0]["purchaseNumber"], 10)
            self.assertEqual(json.loads(target.read_text(encoding="utf-8"))["C1"]["total_qty"], 0)

    def test_partial_publication_error_restores_previous_files(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            capture, target = self.fixture(root)
            names = ["inventory.json", "orders_raw.json", "boxes.json", "inventory.html"]
            before = {name: (root / name).read_bytes() for name in names}
            def fail_at_inventory(source, destination):
                if Path(destination).name == "inventory.json":
                    raise OSError("simulated disk failure")
                os.replace(source, destination)
            self.assert_error("PUBLISH_FAILED", lambda:
                              import_snapshot(capture, target, "publish", file_hash(target), fail_at_inventory))
            self.assertEqual(before, {name: (root / name).read_bytes() for name in names})
            self.assertFalse((root / ".inventory-import.lock").exists())

    def test_replace_error_after_side_effect_is_reconciled_and_restored(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            capture, target = self.fixture(root)
            names = ["inventory.json", "orders_raw.json", "boxes.json", "inventory.html"]
            before = {name: (root / name).read_bytes() for name in names}
            def fail_after_replace(source, destination):
                os.replace(source, destination)
                if Path(destination).name == "inventory.json":
                    raise OSError("simulated lost response after rename")
            self.assert_error("PUBLISH_FAILED", lambda:
                              import_snapshot(capture, target, "publish", file_hash(target), fail_after_replace))
            self.assertEqual(before, {name: (root / name).read_bytes() for name in names})

    def test_existing_lock_is_not_removed_or_overridden(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            capture, target = self.fixture(root)
            lock = root / ".inventory-import.lock"
            lock.write_text("another importer")
            self.assert_error("IMPORT_BUSY", lambda: import_snapshot(capture, target, "publish", file_hash(target)))
            self.assertEqual(lock.read_text(), "another importer")


if __name__ == "__main__":
    unittest.main()
