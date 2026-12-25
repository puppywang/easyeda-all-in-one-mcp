#!/usr/bin/env node
// Deliberately separate from the EDA connection. No cookie, storage or request-header export.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { writeFile, link, unlink } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

export const SNAPSHOT_SCHEMA = "lcsc-orders-from-chrome/v1";
export const ORDER_ENDPOINT = "https://order-api.szlcsc.com/member/order/list";
export const SHOP_ORIGINS = new Set(["https://member.szlcsc.com", "https://order.szlcsc.com",
  "https://www.szlcsc.com", "https://szlcsc.com"]);

export class CaptureError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Self-contained so its exact source can execute in the authorized page's main world.
export async function collectOrderPage({ expectedOrigin, page, pageSize = 50, timeoutMs = 15000 }) {
  const allowed = ["https://member.szlcsc.com", "https://order.szlcsc.com", "https://www.szlcsc.com", "https://szlcsc.com"];
  const endpoint = "https://order-api.szlcsc.com/member/order/list";
  const error = code => ({ ok: false, error: { code } });
  if (!allowed.includes(expectedOrigin) || location.origin !== expectedOrigin) return error("PAGE_ORIGIN_CHANGED");
  if (!Number.isInteger(page) || page < 1 || page > 200 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100 ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 20000) return error("INVALID_CAPTURE_OPTIONS");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(endpoint + "?currentPage=" + page + "&pageSize=" + pageSize, {
      method: "GET", credentials: "include", mode: "cors", redirect: "error", cache: "no-store",
      headers: { Accept: "application/json" }, signal: controller.signal,
    });
    if (response.status === 401 || response.status === 403) return error("SESSION_EXPIRED");
    if (!response.ok) return error(response.status === 429 ? "RATE_LIMITED" : "HTTP_ERROR");
    const actual = new URL(response.url);
    if (actual.origin + actual.pathname !== endpoint || response.redirected) return error("UNEXPECTED_RESPONSE_ORIGIN");
    if (!/application\/(?:[A-Za-z0-9.+-]*\+)?json/i.test(response.headers.get("content-type") || "")) {
      return error("SESSION_OR_RESPONSE_INVALID");
    }
    const text = await response.text();
    if (text.length > 20000000) return error("RESPONSE_TOO_LARGE");
    let value;
    try { value = JSON.parse(text); } catch { return error("INVALID_JSON"); }
    if (value?.code !== 200) {
      const msg = typeof value?.msg === "string" ? value.msg : "";
      return error(value?.code === 401 || value?.code === 403 || /登录|登陆|login|session|token.*(?:expired|invalid)/i.test(msg)
        ? "SESSION_EXPIRED" : "API_REJECTED");
    }
    const result = value.result, pg = result?.page;
    const list = result?.customerOrderList ?? pg?.dataList;
    if (!pg || !Array.isArray(list)) return error("PAGE_SCHEMA_INVALID");
    const orderFields = ["orderCode", "uuid", "orderTime", "orderStatus", "deliverType", "achieveDate", "isArrive", "onlineDefrayStatus"];
    const itemFields = ["productCode", "productModel", "encapStandard", "brandName", "catalogName", "catalogId",
      "productName", "productDesc", "stockUnit", "finalNumber", "purchaseNumber", "productPrice", "productTotalMoney",
      "breviaryImageUrl", "placeOfOrigin", "gradeLevelName", "smtMaterialCode"];
    const pick = (item, fields) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("schema");
      return Object.fromEntries(fields.map(key => {
        const v = item[key] ?? null;
        if (v !== null && !["string", "number", "boolean"].includes(typeof v)) throw new Error("schema");
        return [key, v];
      }));
    };
    let orders;
    try {
      orders = list.map(order => {
        if (!Array.isArray(order.orderDetailVOList)) throw new Error("schema");
        return { ...pick(order, orderFields), items: order.orderDetailVOList.map(item => pick(item, itemFields)) };
      });
    } catch { return error("PAGE_SCHEMA_INVALID"); }
    if (location.origin !== expectedOrigin) return error("PAGE_ORIGIN_CHANGED");
    return { ok: true, snapshot: { origin: expectedOrigin, requestedPage: page,
      page: { currPage: pg.currPage, pageRow: pg.pageRow, totalPage: pg.totalPage, totalRow: pg.totalRow }, orders } };
  } catch (failure) {
    return error(failure?.name === "AbortError" ? "REQUEST_TIMEOUT" : "FETCH_FAILED");
  } finally { clearTimeout(timer); }
}

function count(value, key, minimum = 0, maximum = 20000) {
  if (typeof value === "string" && /^[0-9]+$/.test(value)) value = Number(value);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new CaptureError("PAGE_SCHEMA_INVALID", "Invalid pagination counter: " + key);
  }
  return value;
}

function normalizePage(value, origin, requestedPageSize) {
  if (value?.origin !== origin || !value.page || !Array.isArray(value.orders)) {
    throw new CaptureError("PAGE_SCHEMA_INVALID", "Missing page metadata or selected origin.");
  }
  const page = {
    currPage: count(value.page.currPage, "currPage", 1, 200),
    pageRow: count(value.page.pageRow, "pageRow", 1, requestedPageSize),
    totalPage: count(value.page.totalPage, "totalPage", 0, 200),
    totalRow: count(value.page.totalRow, "totalRow", 0, 200 * requestedPageSize),
  };
  if (value.requestedPage !== page.currPage) throw new CaptureError("PAGE_NUMBER_MISMATCH", "Response page differs from the request.");
  return { ...value, page };
}

export async function captureSnapshot(fetchPage, { origin, pageSize = 50, maxPages = 200, maxDurationMs = 600000,
  now = () => Date.now() }) {
  if (!SHOP_ORIGINS.has(origin) || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100 ||
      !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 200 ||
      !Number.isInteger(maxDurationMs) || maxDurationMs < 1 || maxDurationMs > 1800000) {
    throw new CaptureError("INVALID_CAPTURE_OPTIONS", "Capture bounds or shop origin are invalid.");
  }
  const started = now();
  const read = async page => {
    if (now() - started > maxDurationMs) throw new CaptureError("CAPTURE_TIMEOUT", "The bounded capture time was exceeded.");
    const value = await fetchPage(page);
    if (!value?.ok) throw new CaptureError(value?.error?.code || "PAGE_READ_FAILED", "The order page could not be captured.");
    const result = normalizePage(value.snapshot, origin, pageSize);
    if (result.requestedPage !== page) throw new CaptureError("PAGE_NUMBER_MISMATCH", "The API returned another page.");
    return result;
  };
  const first = await read(1);
  const { totalRow, totalPage, pageRow } = first.page;
  const pagesExpected = totalRow ? Math.ceil(totalRow / pageRow) : 1;
  if ((totalRow ? totalPage !== pagesExpected : ![0, 1].includes(totalPage)) || pagesExpected > maxPages) {
    throw new CaptureError("PAGE_TOTAL_MISMATCH", "Pagination totals disagree or exceed the configured capture bound.");
  }
  const pages = [first];
  for (let page = 2; page <= pagesExpected; page++) pages.push(await read(page));
  const ids = new Set(), uuids = new Set();
  for (let index = 0; index < pages.length; index++) {
    const value = pages[index];
    if (["totalRow", "totalPage", "pageRow"].some(key => value.page[key] !== first.page[key])) {
      throw new CaptureError("PAGINATION_CHANGED", "Pagination shifted while collecting orders.");
    }
    if (value.orders.length !== Math.min(pageRow, Math.max(0, totalRow - index * pageRow))) {
      throw new CaptureError("PAGE_ROWS_INCOMPLETE", "An empty or partial page cannot become an inventory snapshot.");
    }
    for (const order of value.orders) {
      if (typeof order.orderCode !== "string" || !order.orderCode) throw new CaptureError("ORDER_ID_MISSING", "An order has no ID.");
      if (ids.has(order.orderCode) || (order.uuid && uuids.has(order.uuid))) {
        throw new CaptureError("DUPLICATE_ORDER", "Repeated orders indicate an unstable or incomplete page sequence.");
      }
      ids.add(order.orderCode);
      if (order.uuid) uuids.add(order.uuid);
    }
  }
  const firstPageRecheck = await read(1);
  if (JSON.stringify(firstPageRecheck) !== JSON.stringify(first)) {
    throw new CaptureError("CAPTURE_CHANGED", "The first-page bookend changed; discard this capture.");
  }
  if (now() - started > maxDurationMs) throw new CaptureError("CAPTURE_TIMEOUT", "The bounded capture time was exceeded.");
  return { schema: SNAPSHOT_SCHEMA, source: { origin, endpoint: ORDER_ENDPOINT, method: "GET" },
    startedAt: new Date(started).toISOString(), completedAt: new Date(now()).toISOString(),
    requestedPageSize: pageSize, pages, firstPageRecheck };
}

export async function captureFromChrome({ bridge, profileId, tabId, pageSize = 50, maxPages = 200, signal }) {
  if (!bridge || !profileId || !Number.isSafeInteger(tabId) || tabId < 0) {
    throw new CaptureError("EXPLICIT_TAB_REQUIRED", "Provide a bridge entry, profile ID and shared tab ID.");
  }
  const client = new Client({ name: "lcsc-inventory-collector", version: "1" });
  let session, snapshot, failure;
  const cleanup = { focusDisabled: false, detached: false };
  const checkCanceled = () => {
    if (signal?.aborted) throw new CaptureError("REFRESH_CANCELED", "Canceled before import.");
  };
  const call = async (name, args, timeout = 30000) => {
    const response = await client.callTool({ name, arguments: args }, undefined, { timeout });
    if (response.isError || typeof response.content?.[0]?.text !== "string") {
      throw new CaptureError("CHROME_REQUEST_FAILED", "The selected shared-tab request failed.");
    }
    return JSON.parse(response.content[0].text);
  };
  const cdp = (method, params, timeout = 25000) =>
    call("send_cdp", { session_id: session, method, params, timeout_ms: timeout }, timeout + 5000);
  try {
    checkCanceled();
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ["--v8-pool-size=1", resolve(bridge)], stderr: "ignore",
    }));
    checkCanceled();
    const { tabs } = await call("list_tabs", { profile_id: profileId });
    const tab = tabs?.find(value => value.tab_id === tabId);
    if (!tab || !URL.canParse(tab.url) || !SHOP_ORIGINS.has(new URL(tab.url).origin)) {
      throw new CaptureError("SHOP_TAB_REQUIRED", "The explicit tab must be a shared HTTPS LCSC shop/member tab.");
    }
    const origin = new URL(tab.url).origin;
    checkCanceled();
    const attached = await call("attach_tab", { profile_id: profileId, tab_id: tabId, ttl_seconds: 120, network: false });
    session = attached.session_id;
    await cdp("Emulation.setFocusEmulationEnabled", { enabled: true }, 5000);
    snapshot = await captureSnapshot(async page => {
      checkCanceled();
      const expression = "(" + collectOrderPage.toString() + ")(" +
        JSON.stringify({ expectedOrigin: origin, page, pageSize, timeoutMs: 15000 }) + ")";
      const result = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, timeout: 20000 });
      if (result.exceptionDetails) throw new CaptureError("PAGE_EVALUATION_FAILED", "The page context changed or failed during collection.");
      return result.result?.value;
    }, { origin, pageSize, maxPages });
  } catch (error) { failure = error; }
  finally {
    if (session) {
      try { await cdp("Emulation.setFocusEmulationEnabled", { enabled: false }, 5000); cleanup.focusDisabled = true; } catch {}
      try { await call("detach_tab", { session_id: session }, 7000); cleanup.detached = true; } catch {}
    }
    await client.close().catch(() => {});
  }
  if (failure) throw failure;
  if (!cleanup.focusDisabled && !cleanup.detached) throw new CaptureError("CLEANUP_UNCONFIRMED", "Shared-tab cleanup could not be confirmed.");
  return { snapshot, cleanup };
}

async function main() {
  const args = process.argv.slice(2), options = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!["--bridge", "--profile-id", "--tab-id", "--output", "--page-size", "--max-pages"].includes(args[i]) || args[i + 1] === undefined) {
      throw new CaptureError("ARGUMENTS_INVALID", "Use --bridge --profile-id --tab-id --output [--page-size] [--max-pages].");
    }
    options[args[i]] = args[i + 1];
  }
  if (!options["--output"]) throw new CaptureError("OUTPUT_REQUIRED", "Choose a private output path outside the repository.");
  const output = resolve(options["--output"]);
  const result = await captureFromChrome({
    bridge: options["--bridge"] || process.env.EASYEDA_CHROME_TABS_MCP,
    profileId: options["--profile-id"], tabId: Number(options["--tab-id"]),
    pageSize: Number(options["--page-size"] || 50), maxPages: Number(options["--max-pages"] || 200),
  });
  // The completed capture is published exclusively; never replace an older capture or inventory file.
  const temp = resolve(dirname(output), ".lcsc-capture-" + randomUUID() + ".tmp");
  try {
    await writeFile(temp, JSON.stringify(result.snapshot, null, 2), { encoding: "utf8", flag: "wx" });
    await link(temp, output);
  } finally { await unlink(temp).catch(() => {}); }
  console.log(JSON.stringify({ ok: true, snapshotPath: output,
    pages: result.snapshot.pages.length, orders: result.snapshot.pages[0].page.totalRow, cleanup: result.cleanup }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(JSON.stringify({ ok: false, error: { code: error instanceof CaptureError ? error.code : "CHROME_CAPTURE_FAILED",
      message: error instanceof CaptureError ? error.message : "The bounded browser capture could not complete." } }));
    process.exitCode = 1;
  });
}
