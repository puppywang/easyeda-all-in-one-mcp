#!/usr/bin/env python3
"""Validate or publish a complete, credential-free LCSC browser order snapshot.
No networking, cookie file, browser or login-state access occurs in this module.
"""
import argparse
import copy
import hashlib
import json
import math
import os
import re
import shutil
import sys
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path

from sync_orders import ORDER_FIELDS, ITEM_FIELDS, build_inventory, build_boxes, render_html

SCHEMA = "lcsc-orders-from-chrome/v1"
ENDPOINT = "https://order-api.szlcsc.com/member/order/list"
ORIGINS = {"https://member.szlcsc.com", "https://order.szlcsc.com",
           "https://www.szlcsc.com", "https://szlcsc.com"}
MAX_PAGES = 200
MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024


class SnapshotError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def fail(code, message):
    raise SnapshotError(code, message)


def integer(value, name, minimum=0, maximum=9007199254740991):
    if isinstance(value, bool):
        fail("INVALID_NUMBER", name + " must be an integer.")
    if isinstance(value, str):
        if not re.fullmatch(r"[0-9]+", value):
            fail("INVALID_NUMBER", name + " must be an integer.")
        value = int(value)
    if not isinstance(value, (int, float)) or (isinstance(value, float) and (not math.isfinite(value) or int(value) != value)):
        fail("INVALID_NUMBER", name + " must be a finite integer.")
    value = int(value)
    if not minimum <= value <= maximum:
        fail("INVALID_NUMBER", name + " is outside the supported range.")
    return value


def pick_scalars(value, fields):
    if not isinstance(value, dict):
        fail("INVALID_ORDER", "An order or item is not an object.")
    result = {}
    for field in fields:
        item = value.get(field)
        if item is not None and not isinstance(item, (str, int, float, bool)):
            fail("INVALID_ORDER", "An order field has an unexpected structured value.")
        if isinstance(item, float) and not math.isfinite(item):
            fail("INVALID_ORDER", "An order field is not finite.")
        result[field] = item
    return result


def normalize_order(value):
    order = pick_scalars(value, ORDER_FIELDS)
    if not isinstance(order["orderCode"], str) or not order["orderCode"].strip():
        fail("ORDER_ID_MISSING", "Every order needs an orderCode.")
    if order["orderTime"] is not None and not isinstance(order["orderTime"], str):
        fail("INVALID_ORDER", "Order time must be a string.")
    if order["uuid"] is not None and not isinstance(order["uuid"], str):
        fail("INVALID_ORDER", "Order UUID must be a string.")
    if order["orderStatus"] not in {"already_send", "canceled"}:
        fail("UNRECOGNIZED_ORDER_STATUS", "Classify the newly observed order status before publishing inventory.")
    if not isinstance(value.get("items"), list):
        fail("ITEMS_MISSING", "An order is missing its inline item list.")
    if not value["items"] and order["orderStatus"] != "canceled":
        fail("ITEMS_MISSING", "A non-canceled order has no inline items.")
    items = []
    for raw in value["items"]:
        item = pick_scalars(raw, ITEM_FIELDS)
        for field in ["productModel", "encapStandard", "brandName", "catalogName", "productName", "stockUnit", "breviaryImageUrl"]:
            if item[field] is not None and not isinstance(item[field], str):
                fail("INVALID_ORDER", "A descriptive item field must be a string.")
        # Real shop histories include both C- and D-prefixed items, including older shipments.
        if not isinstance(item["productCode"], str) or not re.fullmatch(r"[CD][0-9]+", item["productCode"]):
            fail("PRODUCT_CODE_MISSING", "Expected an LCSC productCode with C or D followed by digits.")
        # An explicit finalNumber=0 must not fall back to a positive purchaseNumber.
        qty = item["finalNumber"]
        if qty is None or qty == "":
            qty = item["purchaseNumber"]
        item["finalNumber"] = integer(qty, "item quantity")
        if item["purchaseNumber"] is not None and item["purchaseNumber"] != "":
            item["purchaseNumber"] = integer(item["purchaseNumber"], "purchase quantity")
        items.append(item)
    order["items"] = items
    return order


def normalize_page(value, origin, requested_size):
    if not isinstance(value, dict) or value.get("origin") != origin:
        fail("PAGE_ORIGIN_CHANGED", "A page did not come from the selected shared origin.")
    page = value.get("page")
    if not isinstance(page, dict) or not isinstance(value.get("orders"), list):
        fail("PAGE_SCHEMA_INVALID", "Order pagination or inline order list is missing.")
    meta = {
        "currPage": integer(page.get("currPage"), "currPage", 1, MAX_PAGES),
        "pageRow": integer(page.get("pageRow"), "pageRow", 1, requested_size),
        "totalPage": integer(page.get("totalPage"), "totalPage", 0, MAX_PAGES),
        "totalRow": integer(page.get("totalRow"), "totalRow", 0, MAX_PAGES * requested_size),
    }
    requested = integer(value.get("requestedPage"), "requestedPage", 1, MAX_PAGES)
    if requested != meta["currPage"]:
        fail("PAGE_NUMBER_MISMATCH", "The response does not match the requested page.")
    return {"origin": origin, "requestedPage": requested, "page": meta,
            "orders": [normalize_order(order) for order in value["orders"]]}


def parse_time(value):
    try:
        if not isinstance(value, str):
            raise ValueError()
        result = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if result.tzinfo is None:
            raise ValueError()
        return result.astimezone(timezone.utc)
    except (ValueError, TypeError):
        fail("INVALID_CAPTURE_TIME", "Snapshot capture times must include a timezone.")


def validate_snapshot(snapshot, now=None):
    allowed = {"schema", "source", "startedAt", "completedAt", "requestedPageSize", "pages", "firstPageRecheck"}
    if not isinstance(snapshot, dict) or snapshot.get("schema") != SCHEMA or set(snapshot) - allowed:
        fail("SNAPSHOT_SCHEMA_INVALID", "Expected a versioned browser order snapshot without extra top-level fields.")
    source = snapshot.get("source")
    if not isinstance(source, dict) or set(source) != {"origin", "endpoint", "method"}:
        fail("SNAPSHOT_SOURCE_INVALID", "Snapshot source must contain only origin, endpoint and method.")
    if source["origin"] not in ORIGINS or source["endpoint"] != ENDPOINT or source["method"] != "GET":
        fail("SNAPSHOT_SOURCE_INVALID", "Snapshot source is outside the permitted order endpoint.")
    started, completed = parse_time(snapshot.get("startedAt")), parse_time(snapshot.get("completedAt"))
    now = now or datetime.now(timezone.utc)
    age = (now - completed).total_seconds()
    if completed < started or (completed - started).total_seconds() > 1800 or age < -60 or age > 86400:
        fail("SNAPSHOT_EXPIRED", "Capture must be complete within 30 minutes and less than 24 hours old.")
    requested_size = integer(snapshot.get("requestedPageSize"), "requestedPageSize", 1, 100)
    raw_pages = snapshot.get("pages")
    if not isinstance(raw_pages, list) or not raw_pages or len(raw_pages) > MAX_PAGES:
        fail("PAGES_INCOMPLETE", "A bounded set of all order pages is required.")
    pages = [normalize_page(page, source["origin"], requested_size) for page in raw_pages]
    first = pages[0]["page"]
    size, total = first["pageRow"], first["totalRow"]
    expected_pages = math.ceil(total / size) if total else 1
    if (total and first["totalPage"] != expected_pages) or (not total and first["totalPage"] not in {0, 1}):
        fail("PAGE_TOTAL_MISMATCH", "totalPage does not agree with totalRow and pageRow.")
    if len(pages) != expected_pages:
        fail("PAGES_INCOMPLETE", "At least one order page is missing.")
    orders, ids, uuids = [], set(), set()
    for index, value in enumerate(pages, 1):
        meta = value["page"]
        if value["requestedPage"] != index or any(meta[key] != first[key] for key in ["pageRow", "totalPage", "totalRow"]):
            fail("PAGINATION_CHANGED", "Pagination shifted during capture.")
        expected_rows = min(size, max(0, total - (index - 1) * size))
        if len(value["orders"]) != expected_rows:
            fail("PAGE_ROWS_INCOMPLETE", "An empty or partial page cannot replace the full inventory.")
        for order in value["orders"]:
            if order["orderCode"] in ids or (order["uuid"] and order["uuid"] in uuids):
                fail("DUPLICATE_ORDER", "An order was repeated across pages.")
            ids.add(order["orderCode"])
            if order["uuid"]:
                uuids.add(order["uuid"])
            orders.append(order)
    recheck = normalize_page(snapshot.get("firstPageRecheck"), source["origin"], requested_size)
    if recheck != pages[0]:
        fail("CAPTURE_CHANGED", "The first-page bookend changed; collect a new consistent snapshot.")
    active = [order for order in orders if order["orderStatus"] == "already_send"]
    meta = {"source": source, "capturedAt": snapshot["completedAt"], "pages": len(pages),
            "rawOrders": len(orders), "activeOrders": len(active),
            "canceledOrders": len(orders) - len(active),
            "unreceivedOrders": sum(order["isArrive"] is not True for order in active)}
    return orders, active, meta


def file_hash(path):
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else "absent"


def read_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (ValueError, OSError):
        fail("JSON_UNREADABLE", "A required JSON document could not be read.")


def check_retained_history(directory, orders, inventory_path):
    raw = directory / "orders_raw.json"
    if not raw.exists():
        if inventory_path.exists() and read_json(inventory_path):
            fail("HISTORY_BASELINE_REQUIRED", "Existing inventory needs its prior order archive before a full-history refresh.")
        return
    previous = read_json(raw)
    if not isinstance(previous, list):
        fail("HISTORY_INVALID", "Existing order history is not an order list.")
    old_ids = set()
    for order in previous:
        if not isinstance(order, dict) or not order.get("orderCode"):
            fail("HISTORY_INVALID", "Existing history contains an unidentified order.")
        if order.get("orderStatus") != "canceled":
            old_ids.add(order["orderCode"])
    if not old_ids.issubset({order["orderCode"] for order in orders}):
        fail("HISTORY_TRUNCATED", "Previously active orders are absent; keep the current inventory.")


def prepare(snapshot, inventory_path):
    orders, active, meta = validate_snapshot(snapshot)
    check_retained_history(inventory_path.parent, orders, inventory_path)
    # Preserve purchaseNumber in the raw archive, but make the legacy builders honor finalNumber=0.
    build_orders = copy.deepcopy(active)
    for order in build_orders:
        for item in order["items"]:
            item["purchaseNumber"] = item["finalNumber"]
    inventory, boxes = build_inventory(build_orders), build_boxes(build_orders)
    inventory_bytes = json.dumps(inventory, ensure_ascii=False, indent=1).encode("utf-8")
    return orders, inventory, boxes, inventory_bytes, {
        **meta, "uniqueKinds": len(inventory),
        "totalPcs": sum(item["total_qty"] for item in inventory.values()),
        "candidateInventorySha256": hashlib.sha256(inventory_bytes).hexdigest(),
        "currentInventorySha256": file_hash(inventory_path),
    }


def import_snapshot(snapshot_path, inventory_path, mode="validate", expected_sha=None, replace_file=os.replace):
    with Path(snapshot_path).open("rb") as stream:
        return import_stream(stream, inventory_path, mode, expected_sha, replace_file)


def import_stream(stream, inventory_path, mode="validate", expected_sha=None, replace_file=os.replace):
    """Both file imports and browser refreshes use the same validation and publication path."""
    inventory_path = Path(inventory_path).resolve()
    if mode not in {"validate", "publish"}:
        fail("MODE_INVALID", "Choose validate or publish.")
    snapshot_bytes = stream.read(MAX_SNAPSHOT_BYTES + 1)
    if len(snapshot_bytes) > MAX_SNAPSHOT_BYTES:
        fail("SNAPSHOT_TOO_LARGE", "Snapshot is larger than the bounded import size.")
    directory = inventory_path.parent
    reserved = {"orders_raw.json", "boxes.json", "inventory.html", "inventory-refresh.json"}
    if inventory_path.name.lower() in reserved or inventory_path.suffix.lower() != ".json":
        fail("INVENTORY_PATH_INVALID", "Inventory filename conflicts with a companion output.")
    try:
        snapshot = json.loads(snapshot_bytes.decode("utf-8"))
    except (ValueError, UnicodeError):
        fail("JSON_UNREADABLE", "The snapshot is not a readable JSON document.")
    orders, inventory, boxes, inventory_bytes, result = prepare(snapshot, inventory_path)
    result = {**result, "ok": True, "mode": mode, "inventoryPath": str(inventory_path),
              "inventoryHtmlUri": (directory / "inventory.html").as_uri(),
              "snapshotSha256": hashlib.sha256(snapshot_bytes).hexdigest()}
    if mode == "validate":
        return result
    if not expected_sha or expected_sha != result["currentInventorySha256"]:
        fail("BASELINE_CHANGED", "Publish requires the current inventory SHA returned by validate.")
    directory.mkdir(parents=True, exist_ok=True)
    lock = directory / ".inventory-import.lock"
    try:
        descriptor = os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        fail("IMPORT_BUSY", "Another inventory import holds the lock.")
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            stream.write(json.dumps({"pid": os.getpid(), "startedAt": datetime.now(timezone.utc).isoformat()}))
        if file_hash(inventory_path) != expected_sha:
            fail("BASELINE_CHANGED", "Inventory changed while waiting for the import lock.")
        check_retained_history(directory, orders, inventory_path)
        with tempfile.TemporaryDirectory(prefix=".inventory-stage-", dir=directory) as temp:
            stage = Path(temp)
            (stage / "orders_raw.json").write_text(json.dumps(orders, ensure_ascii=False, indent=1), encoding="utf-8")
            (stage / "boxes.json").write_text(json.dumps(boxes, ensure_ascii=False, indent=1), encoding="utf-8")
            render_html(inventory, boxes, stage / "inventory.html")
            (stage / inventory_path.name).write_bytes(inventory_bytes)
            names = ["orders_raw.json", "boxes.json", "inventory.html", inventory_path.name, "inventory-refresh.json"]
            stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ") + "-" + uuid.uuid4().hex[:8]
            backup = directory / "inventory-backups" / stamp
            backup.mkdir(parents=True)
            before = {name: file_hash(directory / name) for name in names}
            for name in names:
                if before[name] != "absent":
                    shutil.copy2(directory / name, backup / name)
                    if file_hash(backup / name) != before[name]:
                        fail("BASELINE_CHANGED", "A companion output changed while being backed up.")
            manifest = {**result, "publishedAt": datetime.now(timezone.utc).isoformat(),
                        "backupDir": str(backup),
                        "outputs": {name: file_hash(stage / name) for name in names[:-1]},
                        "previous": before}
            (stage / "inventory-refresh.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
            after = {name: file_hash(stage / name) for name in names}
            try:
                if file_hash(inventory_path) != expected_sha:
                    fail("BASELINE_CHANGED", "Inventory changed before publication.")
                for name in names:
                    if file_hash(directory / name) != before[name]:
                        fail("BASELINE_CHANGED", "A companion output changed before publication.")
                    replace_file(stage / name, directory / name)
            except Exception:
                rollback_errors = []
                # Reconcile actual hashes even if a replace raised after its effect became visible.
                for name in reversed(names):
                    try:
                        target = directory / name
                        current = file_hash(target)
                        if current == before[name]:
                            continue
                        if current != after[name]:
                            rollback_errors.append(name)
                            continue
                        if before[name] == "absent":
                            target.unlink(missing_ok=True)
                        else:
                            restore = stage / ("restore-" + name)
                            shutil.copy2(backup / name, restore)
                            os.replace(restore, target)
                    except OSError:
                        rollback_errors.append(name)
                if rollback_errors:
                    fail("ROLLBACK_INCOMPLETE", "Publication failed; inspect the retained backup before any further import.")
                fail("PUBLISH_FAILED", "Publication failed; previous files were restored.")
            return {**result, "backupDir": str(backup), "publishedInventorySha256": file_hash(inventory_path),
                    "manifestPath": str(directory / "inventory-refresh.json")}
    finally:
        lock.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--snapshot")
    source.add_argument("--snapshot-stdin", action="store_true")
    parser.add_argument("--inventory", required=True)
    parser.add_argument("--mode", choices=["validate", "publish"], default="validate")
    parser.add_argument("--expected-sha256")
    args = parser.parse_args()
    try:
        if args.snapshot_stdin:
            result = import_stream(sys.stdin.buffer, args.inventory, args.mode, args.expected_sha256)
        else:
            result = import_snapshot(args.snapshot, args.inventory, args.mode, args.expected_sha256)
    except SnapshotError as error:
        print(json.dumps({"ok": False, "error": {"code": error.code, "message": str(error)}}))
        return 2
    except (OSError, ValueError):
        print(json.dumps({"ok": False, "error": {"code": "IMPORT_IO_FAILED", "message": "Inventory import could not complete its local file operation."}}))
        return 2
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
