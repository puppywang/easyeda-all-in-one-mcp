import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("pure snapshot parser and publisher pass the Python regression cases", () => {
  const entry = fileURLToPath(new URL("./inventory_snapshot_cases.py", import.meta.url));
  const result = spawnSync(process.env.PYTHON || "python", [entry], {
    encoding: "utf8", timeout: 20000, windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
  assert.match(result.stderr, /Ran 18 tests/);
});

test("MCP snapshot import defaults to validation and publishes only with the matching baseline", { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "lcsc-import-mcp-"));
  const inventory = join(dir, "inventory.json"), capture = join(dir, "capture.json");
  const origin = "https://member.szlcsc.com";
  const order = { orderCode: "TEST-1", uuid: "test-1", orderTime: "2026-01-01", orderStatus: "already_send", isArrive: true,
    items: [{ productCode: "C1", productModel: "test part", finalNumber: 5, purchaseNumber: 5 }] };
  const page = { origin, requestedPage: 1, page: { currPage: 1, pageRow: 50, totalPage: 1, totalRow: 1 }, orders: [order] };
  const now = new Date().toISOString();
  writeFileSync(capture, JSON.stringify({ schema: "lcsc-orders-from-chrome/v1",
    source: { origin, endpoint: "https://order-api.szlcsc.com/member/order/list", method: "GET" },
    startedAt: now, completedAt: now, requestedPageSize: 50, pages: [page], firstPageRecheck: page }));
  writeFileSync(inventory, JSON.stringify({ C1: { lcsc: "C1", model: "test part", total_qty: 2, boxes: [] } }));
  writeFileSync(join(dir, "orders_raw.json"), JSON.stringify([order]));
  const before = readFileSync(inventory, "utf8");
  const client = new Client({ name: "inventory-import-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["--v8-pool-size=1", fileURLToPath(new URL("../src/index.js", import.meta.url))],
    env: { ...process.env, LCSC_INVENTORY: inventory, LCSC_SYNC_SCRIPT: join(dir, "must-not-run.py"),
      EASYEDA_CHROME_TABS_MCP: join(dir, "must-not-connect.mjs"), PYTHONDONTWRITEBYTECODE: "1" },
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    const tool = (await client.listTools()).tools.find(value => value.name === "inventory_import_snapshot");
    assert.ok(tool.inputSchema.properties.snapshotPath);
    const checked = await client.callTool({ name: "inventory_import_snapshot", arguments: { snapshotPath: capture } });
    assert.notEqual(checked.isError, true);
    const preview = JSON.parse(checked.content[0].text);
    assert.equal(preview.mode, "validate");
    assert.equal(preview.totalPcs, 5);
    assert.equal(readFileSync(inventory, "utf8"), before);
    const wrong = await client.callTool({ name: "inventory_import_snapshot",
      arguments: { snapshotPath: capture, mode: "publish", expectedInventorySha256: "0".repeat(64) } });
    assert.equal(wrong.isError, true);
    assert.equal(JSON.parse(wrong.content[0].text).error.code, "BASELINE_CHANGED");
    assert.equal(readFileSync(inventory, "utf8"), before);
    const published = await client.callTool({ name: "inventory_import_snapshot",
      arguments: { snapshotPath: capture, mode: "publish", expectedInventorySha256: preview.currentInventorySha256 } });
    assert.notEqual(published.isError, true);
    assert.equal(JSON.parse(published.content[0].text).ok, true);
    assert.equal(JSON.parse(readFileSync(inventory, "utf8")).C1.total_qty, 5);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
