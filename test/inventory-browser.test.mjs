import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { collectOrderPage, captureSnapshot, captureFromChrome, ORDER_ENDPOINT } from "../inventory/capture_from_chrome.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const origin = "https://member.szlcsc.com";
const clone = value => JSON.parse(JSON.stringify(value));
const order = n => ({ orderCode: "TEST-" + n, uuid: "test-" + n, orderStatus: "already_send",
  orderTime: "2026-01-01 12:00:00", isArrive: true,
  items: [{ productCode: "C1", productModel: "test part", finalNumber: n, purchaseNumber: n }] });
const page = n => ({ origin, requestedPage: n, page: { currPage: n, pageRow: 2, totalPage: 2, totalRow: 3 },
  orders: n === 1 ? [order(1), order(2)] : [order(3)] });
const ok = value => ({ ok: true, snapshot: value });

async function browserProbe({ status = 200, type = "application/json", api, failFetch, abort, pageOrigin = origin } = {}) {
  const requests = [];
  api ??= { code: 200, result: { page: { currPage: 1, pageRow: 50, totalPage: 1, totalRow: 1 },
    customerOrderList: [{ ...order(1), address: "synthetic-private-field", accessToken: "synthetic-private-field",
      orderDetailVOList: order(1).items.map(item => ({ ...item, productVO: { secret: "synthetic-private-field" } })) }],
    cookies: "synthetic-private-field" } };
  const fetch = async (url, options) => {
    requests.push({ url, options });
    if (failFetch) throw new TypeError("simulated CORS");
    if (abort) return await new Promise((_, reject) => options.signal.addEventListener("abort", () => {
      const error = new Error("aborted"); error.name = "AbortError"; reject(error);
    }, { once: true }));
    return { status, ok: status >= 200 && status < 300, url, redirected: false,
      headers: { get: () => type }, text: async () => JSON.stringify(api) };
  };
  const result = await runInNewContext("(" + collectOrderPage.toString() + ")(" +
    JSON.stringify({ expectedOrigin: origin, page: 1, pageSize: 50, timeoutMs: abort ? 5 : 100 }) + ")",
    { location: { origin: pageOrigin }, fetch, AbortController, setTimeout, clearTimeout, URL });
  return { result: clone(result), requests };
}

test("page collector uses only the fixed GET endpoint and browser-managed credentials, returning whitelisted fields", async () => {
  const { result, requests } = await browserProbe();
  assert.equal(result.ok, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, ORDER_ENDPOINT + "?currentPage=1&pageSize=50");
  assert.equal(requests[0].options.method, "GET");
  assert.equal(requests[0].options.credentials, "include");
  assert.equal(requests[0].options.redirect, "error");
  assert.deepEqual(Object.keys(requests[0].options.headers), ["Accept"]);
  assert.ok(!JSON.stringify(result).includes("synthetic-private-field"));
  assert.equal(result.snapshot.orders[0].items[0].productCode, "C1");
});

test("expired HTTP or API sessions and login HTML produce errors without returning the response body", async () => {
  for (const options of [
    { status: 401 }, { status: 403 },
    { api: { code: 401, msg: "登录已过期 synthetic-private-field" } },
    { type: "text/html" },
  ]) {
    const { result } = await browserProbe(options);
    assert.equal(result.ok, false);
    assert.match(result.error.code, /SESSION/);
    assert.ok(!JSON.stringify(result).includes("synthetic-private-field"));
  }
});

test("CORS failure, bounded request timeout and origin changes cannot produce a snapshot", async () => {
  assert.equal((await browserProbe({ failFetch: true })).result.error.code, "FETCH_FAILED");
  assert.equal((await browserProbe({ abort: true })).result.error.code, "REQUEST_TIMEOUT");
  const moved = await browserProbe({ pageOrigin: "https://example.org" });
  assert.equal(moved.result.error.code, "PAGE_ORIGIN_CHANGED");
  assert.equal(moved.requests.length, 0);
});

test("capture performs serial pagination and a first-page bookend", async () => {
  const calls = [];
  const value = await captureSnapshot(async n => { calls.push(n); return ok(page(n)); }, { origin, pageSize: 2 });
  assert.deepEqual(calls, [1, 2, 1]);
  assert.equal(value.pages.length, 2);
  assert.equal(value.source.endpoint, ORDER_ENDPOINT);
});

test("expired later page and partial pagination are rejected before publication", async () => {
  await assert.rejects(captureSnapshot(async n => n === 1 ? ok(page(n)) : { ok: false, error: { code: "SESSION_EXPIRED" } },
    { origin, pageSize: 2 }), { code: "SESSION_EXPIRED" });
  await assert.rejects(captureSnapshot(async n => ok({ ...page(n), ...(n === 2 ? { orders: [] } : {}) }),
    { origin, pageSize: 2 }), { code: "PAGE_ROWS_INCOMPLETE" });
});

test("duplicate orders, changed counts and changed bookend are rejected", async () => {
  await assert.rejects(captureSnapshot(async n => ok({ ...page(n), ...(n === 2 ? { orders: [order(1)] } : {}) }),
    { origin, pageSize: 2 }), { code: "DUPLICATE_ORDER" });
  await assert.rejects(captureSnapshot(async n => {
    const value = page(n); if (n === 2) value.page.totalRow++; return ok(value);
  }, { origin, pageSize: 2 }), { code: "PAGINATION_CHANGED" });
  let calls = 0;
  await assert.rejects(captureSnapshot(async n => {
    const value = page(n); if (++calls === 3) value.orders[0].items[0].finalNumber++; return ok(value);
  }, { origin, pageSize: 2 }), { code: "CAPTURE_CHANGED" });
});

test("capture bounds reject excessive page counts and elapsed time", async () => {
  await assert.rejects(captureSnapshot(async n => ok(page(n)), { origin, pageSize: 2, maxPages: 1 }), { code: "PAGE_TOTAL_MISMATCH" });
  let clock = 0;
  await assert.rejects(captureSnapshot(async n => { clock += 200; return ok(page(n)); },
    { origin, pageSize: 2, maxDurationMs: 100, now: () => clock }), { code: "CAPTURE_TIMEOUT" });
});

function fakeBridge(results) {
  const directory = mkdtempSync(join(tmpdir(), "lcsc-browser-fixture-"));
  const state = join(directory, "state.json"), entry = join(directory, "bridge.mjs");
  const fake = pathToFileURL(fileURLToPath(new URL("./fixtures/fake-chrome-tab-mcp.mjs", import.meta.url))).href;
  writeFileSync(state, JSON.stringify({ tabs: [{ tab_id: 7, url: origin + "/orders" }],
    sendResults: results.map(value => ({ value })), log: [] }));
  writeFileSync(entry, "process.env.FAKE_STATE = " + JSON.stringify(state) + "; await import(" + JSON.stringify(fake) + ");");
  return { directory, entry, log: () => JSON.parse(readFileSync(state, "utf8")).log,
    cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

test("Chrome bridge binds the explicit tab, disables network recording and brackets capture with focus cleanup", async () => {
  const f = fakeBridge([ok(page(1)), ok(page(2)), ok(page(1))]);
  try {
    const result = await captureFromChrome({ bridge: f.entry, profileId: "p1", tabId: 7, pageSize: 2 });
    assert.deepEqual(result.cleanup, { focusDisabled: true, detached: true });
    const log = f.log(), attach = log.find(e => e.name === "attach_tab");
    assert.equal(attach.args.tab_id, 7);
    assert.equal(attach.args.profile_id, "p1");
    assert.equal(attach.args.network, false);
    const commands = log.filter(e => e.name === "send_cdp");
    assert.deepEqual(commands.map(e => e.args.method), [
      "Emulation.setFocusEmulationEnabled", "Runtime.evaluate", "Runtime.evaluate",
      "Runtime.evaluate", "Emulation.setFocusEmulationEnabled",
    ]);
    assert.equal(commands[0].args.params.enabled, true);
    assert.equal(commands.at(-1).args.params.enabled, false);
    assert.ok(log.some(e => e.name === "detach_tab"));
  } finally { f.cleanup(); }
});

test("bridge capture failure cleans up and does not retry an expired page", async () => {
  const f = fakeBridge([ok(page(1)), { ok: false, error: { code: "SESSION_EXPIRED" } }]);
  try {
    await assert.rejects(captureFromChrome({ bridge: f.entry, profileId: "p1", tabId: 7, pageSize: 2 }), { code: "SESSION_EXPIRED" });
    assert.equal(f.log().filter(e => e.name === "send_cdp" && e.args.method === "Runtime.evaluate").length, 2);
    assert.ok(f.log().some(e => e.name === "detach_tab"));
  } finally { f.cleanup(); }
});

test("MCP Chrome refresh preserves the local HTML address, verifies history and backs up before publishing", { timeout: 30000 }, async () => {
  const part = order(5);
  Object.assign(part.items[0], { productCode: "D123", productModel: "模拟 & 型号", breviaryImageUrl: "https://example.org/breviary/sample.jpg" });
  const good = ok({ origin, requestedPage: 1, page: { currPage: 1, pageRow: 50, totalPage: 1, totalRow: 1 }, orders: [part] });
  const f = fakeBridge([good, good, good, good, { ok: false, error: { code: "SESSION_EXPIRED" } }]);
  const local = name => join(f.directory, name);
  const inventory = local("inventory.json"), html = local("inventory.html");
  writeFileSync(inventory, JSON.stringify({ D123: { lcsc: "D123", total_qty: 2, boxes: [] } }));
  writeFileSync(local("orders_raw.json"), JSON.stringify([part]));
  writeFileSync(html, "original page");
  const originalNames = readdirSync(f.directory).sort();
  const client = new Client({ name: "inventory-refresh-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL("../src/index.js", import.meta.url))],
    env: { LCSC_INVENTORY: inventory, LCSC_SYNC_SCRIPT: local("must-not-run.py"),
      EASYEDA_CHROME_TABS_MCP: f.entry, PYTHONDONTWRITEBYTECODE: "1" }, stderr: "pipe",
  });
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return JSON.parse(result.content[0].text);
  };
  const refresh = args => call("inventory_refresh_from_chrome", { profileId: "p1", tabId: 7, ...args });
  try {
    await client.connect(transport);
    const before = await call("inventory_status");
    assert.equal(before.totalPcs, 2);
    assert.equal(before.inventoryHtmlUri, pathToFileURL(html).href);
    assert.equal((await call("inventory_check", { lcsc: "D123" })).owned_qty, 2);
    assert.equal((await refresh({ mode: "publish", expectedInventorySha256: "0".repeat(64) })).error.code, "BASELINE_CHANGED");
    assert.equal(f.log().length, 0);
    const preview = await refresh({});
    assert.equal(preview.mode, "validate");
    assert.equal(preview.totalPcs, 5);
    assert.equal(preview.currentInventorySha256, before.currentInventorySha256);
    assert.deepEqual(readdirSync(f.directory).sort(), originalNames);
    assert.equal(readFileSync(html, "utf8"), "original page");
    assert.doesNotMatch(JSON.stringify(preview), /TEST-5|D123/);
    const published = await refresh({ mode: "publish" });
    assert.equal(published.ok, true);
    assert.equal(published.inventoryHtmlUri, before.inventoryHtmlUri);
    assert.equal(readFileSync(join(published.backupDir, "inventory.html"), "utf8"), "original page");
    const page = readFileSync(html, "utf8");
    for (const value of ["模拟 &amp; 型号", "TEST-5", "D123", "function flt()", "function srt(", "data-zoom="]) {
      assert.ok(page.includes(value), value);
    }
    assert.equal((await call("inventory_check", { lcsc: "D123" })).owned_qty, 5);
    assert.equal((await call("inventory_status")).currentInventorySha256, preview.candidateInventorySha256);
    assert.equal((await refresh({ mode: "publish" })).error.code, "SESSION_EXPIRED");
    assert.equal(readFileSync(html, "utf8"), page);
    assert.equal(f.log().filter(e => e.name === "detach_tab").length, 3);
    assert.deepEqual(readdirSync(f.directory).sort(), [...originalNames, "boxes.json", "inventory-backups", "inventory-refresh.json"].sort());
  } finally {
    await client.close();
    f.cleanup();
  }
});
