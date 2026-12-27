#!/usr/bin/env node
// easyeda-all-in-one-mcp — drive EasyEDA Pro (eda.* / window._EXTAPI_ROOT_) over Chrome DevTools Protocol.
// Supports both Chrome --remote-debugging-port and shared chrome-tabs extension bridge, plus LCSC inventory & pcb-flow.

import WebSocket from "ws";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { checkFab, fabSnapshot } from "./fab-check.mjs";
import { exportLiteIbom } from "./ibom-lite.mjs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { netClassColor, normalizeColor, setupNetClasses } from "./net-classes.mjs";
import { classifyNoConnect } from "./nc-report.mjs";
import { makeWireJobs } from "./wire-jobs.mjs";
import { makeFlow } from "../pcb-flow/flow.mjs";
import { compactQualityPlan } from "../pcb-flow/quality-inputs.mjs";
import { FREE_TIER, chargeBlockMessage, crossesFreeLine, freeCheck, guardPaidProcess, raiseViaRules, viaMinimaMm } from "../pcb-flow/free-tier.mjs";
import { sharedEditor, FOCUS_EMULATION_METHOD } from "./shared-editor.mjs";
import { makePageJobs, sleep } from "./page-jobs.mjs";
import { makeProjectJobs } from "./project-jobs.mjs";
import { MULTI_PRESET, layerCoverage, layerRules, verifyLayerRules } from "./layer-rules.mjs";
import { makeSchematicUpdater } from "./schematic-update.mjs";
import { placeSchematicComponent } from "./schematic-place.mjs";
import { registerInventoryRefresh } from "../inventory/tools.mjs";
const sharedTab = process.env.EASYEDA_CHROME_TABS_MCP ? sharedEditor(process.env.EASYEDA_CHROME_TABS_MCP) : null;

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT_INV_JSON = join(REPO_ROOT, "inventory", "inventory.json");
const SAMPLE_INV_JSON = join(REPO_ROOT, "inventory", "inventory.sample.json");

// ---- LCSC owned-parts inventory (from inventory/sync_orders.py) ----
const INVENTORY_PATH = process.env.LCSC_INVENTORY || (existsSync(DEFAULT_INV_JSON) ? DEFAULT_INV_JSON : SAMPLE_INV_JSON);
const SYNC_SCRIPT_PATH = process.env.LCSC_SYNC_SCRIPT || join(REPO_ROOT, "inventory", "sync_orders.py");
let _invCache = { mtime: 0, data: null };
function loadInventory() {
  try {
    const m = statSync(INVENTORY_PATH).mtimeMs;
    if (!_invCache.data || m !== _invCache.mtime) {
      _invCache = { mtime: m, data: JSON.parse(readFileSync(INVENTORY_PATH, "utf-8")) };
    }
    return _invCache.data; // { lcsc: {lcsc,model,category,brand,package,desc,unit,total_qty,order_count,boxes:[...]} }
  } catch (e) {
    return { __error: `inventory not loaded (${INVENTORY_PATH}): ${e.message}. Run sync_orders.py first.` };
  }
}
function invEntrySummary(e) {
  return { lcsc: e.lcsc, model: e.model, category: e.category, brand: e.brand, package: e.package,
    desc: e.desc, unit: e.unit, owned_qty: e.total_qty, from_boxes: e.order_count,
    boxes: (e.boxes || []).map(b => `${b.order}(${(b.date||"").slice(0,10)})x${b.qty}`) };
}
function invTermAliases(term) {
  const t = term.toUpperCase();
  const out = [t];
  const rMatch = t.match(/^(\d+(?:\.\d+)?)R$/);
  if (rMatch) {
    const v = rMatch[1];
    out.push(`${v}Ω`, `${v}OHM`, `${v}R`);
    return out;
  }
  const kmMatch = t.match(/^(\d+(?:\.\d+)?)([KM])(?:OHM|Ω)?$/);
  if (kmMatch) {
    const [, v, u] = kmMatch;
    out.push(`${v}${u}Ω`, `${v}${u}OHM`, `${v}${u}`);
    return out;
  }
  const cMatch = t.match(/^(\d+(?:\.\d+)?)(PF|NF|UF)$/);
  if (cMatch) {
    const num = parseFloat(cMatch[1]);
    const u = cMatch[2];
    if (u === "NF") {
      if (num === 100) out.push("0.1UF", "100NF", "104");
      else if (num >= 1000) out.push(`${+(num / 1000).toPrecision(4)}UF`);
    } else if (u === "UF") {
      if (num < 1) out.push(`${+(num * 1000).toPrecision(4)}NF`);
      if (num === 1) out.push("105");
      if (num === 2.2) out.push("225");
      if (num === 4.7) out.push("475");
      if (num === 10) out.push("106");
    }
  }
  return [...new Set(out)];
}
function matchesInvTerm(hay, term) {
  const aliases = invTermAliases(term);
  return aliases.some(a => {
    // Prevent '22Ω' or '22R' from matching '220Ω' / '22KΩ' when alias ends with Ω/R/K/M/F
    if (/^\d+(?:\.\d+)?(?:[RKMPNU]?[ΩF]?|OHM)$/.test(a)) {
      const esc = a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?<![0-9.])${esc}(?![0-9.])`).test(hay);
    }
    return hay.includes(a);
  });
}

const CDP_PORT = process.env.EASYEDA_CDP_PORT || "9222";
const CDP_HOST = process.env.EASYEDA_CDP_HOST || "127.0.0.1";
const PAGE_MATCH = process.env.EASYEDA_PAGE_MATCH || "lceda.cn/editor";

// ---------- CDP connection ----------
let conn = null; // { ws, url, nextId, pending }
let nativeConnecting, nativeClosing;

async function findEditorWsUrl() {
  const res = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/list`);
  const targets = await res.json();
  const pages = targets.filter((t) => t.type === "page" && typeof t.url === "string");
  const editor = pages.find((t) => t.url.includes(PAGE_MATCH) && t.webSocketDebuggerUrl);
  if (!editor) {
    throw new Error(
      `No EasyEDA editor page found on CDP ${CDP_HOST}:${CDP_PORT}. ` +
        `Open https://pro.lceda.cn/editor in the debugged Chrome. ` +
        `Pages: ${pages.map((p) => p.url.slice(0, 60)).join(" | ") || "(none)"}`
    );
  }
  return editor.webSocketDebuggerUrl;
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    const state = { ws, url: wsUrl, nextId: 1, pending: new Map() };
    ws.on("open", () => resolve(state));
    ws.on("message", (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg.id && state.pending.has(msg.id)) {
        const { resolve: res, reject: rej } = state.pending.get(msg.id);
        state.pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        else res(msg.result);
      }
    });
    const disconnected = (error) => {
      if (conn === state) conn = null;
      for (const pending of state.pending.values()) pending.reject(error);
      state.pending.clear();
    };
    ws.on("error", (e) => { disconnected(e); reject(e); });
    ws.on("close", () => disconnected(new Error("CDP connection closed; operation outcome may be unknown")));
  });
}

async function closeNativeConnection(state = conn) {
  if (!state) return;
  if (state.closing) return await state.closing;
  if (conn === state) conn = null;
  state.closing = (async () => {
    if (state.ws.readyState === WebSocket.OPEN) {
      try { await send(state, FOCUS_EMULATION_METHOD, { enabled: false }, 5000); }
      catch (error) { console.error("[native-editor] Focus disable was not acknowledged before disconnect: " + error.message); }
    }
    state.ws.terminate();
  })();
  nativeClosing = state.closing;
  try { await state.closing; }
  finally { if (nativeClosing === state.closing) nativeClosing = undefined; }
}

async function getConn() {
  if (sharedTab) return sharedTab;
  if (nativeClosing) await nativeClosing;
  if (nativeConnecting) return await nativeConnecting;
  if (conn && conn.ws.readyState === WebSocket.OPEN) return conn;
  nativeConnecting = (async () => {
    const state = await connect(await findEditorWsUrl());
    try { await send(state, FOCUS_EMULATION_METHOD, { enabled: true }, 5000); }
    catch (error) {
      await closeNativeConnection(state);
      throw new Error("Could not enable EDA focus emulation; SDK request was not sent: " + error.message);
    }
    conn = state;
    return state;
  })().finally(() => { nativeConnecting = undefined; });
  return await nativeConnecting;
}

function send(state, method, params, timeoutMs = 120000) {
  if (sharedTab && state === sharedTab) return sharedTab.send(method, params, timeoutMs);
  const id = state.nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pending.delete(id);
      reject(new Error(`CDP timeout: ${method}`));
    }, timeoutMs);
    state.pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    state.ws.send(JSON.stringify({ id, method, params }), (error) => {
      if (!error || !state.pending.has(id)) return;
      const pending = state.pending.get(id);
      state.pending.delete(id);
      pending.reject(error);
    });
  });
}

// Evaluate an async-function source string in the page; returns its (returnByValue) result.
// docKind recovery is allowed only for an explicit pre-dispatch failure. An exception can follow a partial write.
async function cdpEval(asyncFnSrc, docKind, timeoutMs) {
  const expression = `(${asyncFnSrc})()`;
  let activeConnection;
  const doEval = async () => {
    try { activeConnection = await getConn(); }
    catch (error) { error.notDispatched = true; throw error; }
    const c = activeConnection;
    const r = await send(c, "Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    }, timeoutMs);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`Page exception: ${d.exception?.description || d.text || JSON.stringify(d)}`);
    }
    return r.result?.value;
  };
  const run = async () => {
    try { return await doEval(); }
    catch (e) { if (!sharedTab) await closeNativeConnection(activeConnection); throw e; } // outcome may be unknown: clean up, never replay
  };
  let val = await run();
  if (docKind && val && typeof val === "object" && val.__notDispatched === true && "__error" in val) {
    if (await reopenForKind(docKind)) { const v2 = await run(); if (v2 && typeof v2 === "object") v2._docRetried = true; val = v2; }
  }
  return val;
}

// Call eda.* : window._EXTAPI_ROOT_[ns][method](...args)  (raw, no doc-retry)
async function edaCallRaw(namespace, method, args = []) {
  const src = `async () => {
    const r = window._EXTAPI_ROOT_;
    if (!r) return { __error: "no _EXTAPI_ROOT_ (open an EasyEDA editor doc)", __notDispatched: true };
    const ns = r[${JSON.stringify(namespace)}];
    if (!ns) return { __error: "unknown namespace: " + ${JSON.stringify(namespace)}, __notDispatched: true };
    const fn = ns[${JSON.stringify(method)}];
    if (typeof fn !== "function") return { __error: "unknown method: " + ${JSON.stringify(namespace)} + "." + ${JSON.stringify(method)}, __notDispatched: true };
    try { const result = await fn.apply(ns, ${JSON.stringify(args)}); return { __ok: true, result }; }
    catch (e) { return { __error: (e && e.name ? e.name + ": " : "") + (e && e.message ? e.message : String(e)) }; }
  }`;
  return await cdpEval(src);
}

// ---- Active-document tracking + auto-recovery.
// EasyEDA ops act on the ACTIVE document, which silently switches (e.g. importChanges activates the
// PCB), so a following sch_/pcb_ op can target a stale doc. Recovery uses only an explicitly remembered
// or unambiguous document, and retries only errors marked before the requested operation was dispatched.
let lastSchPage = null, lastPcb = null;
const projects = makeProjectJobs((src, timeoutMs) => cdpEval(src, undefined, timeoutMs));
async function resolveProjectDocs(timeoutMs) {
  const proj = await projects.info({ timeoutMs });
  const pcbs = [], schPages = [];
  try {
    for (const it of (proj && proj.data) || []) {
      if (it && it.pcb && it.pcb.uuid) pcbs.push(it.pcb.uuid);
      for (const pg of (it && it.schematic && it.schematic.page) || []) if (pg && pg.uuid) schPages.push(pg.uuid);
    }
  } catch {}
  return { pcbs, schPages };
}
async function rememberOpenedDoc(uuid) {
  try {
    const { pcbs, schPages } = await resolveProjectDocs(5000);
    if (pcbs.includes(uuid)) lastPcb = uuid;
    else if (schPages.includes(uuid)) lastSchPage = uuid;
  } catch {} // Best-effort hint only. The document is already open.
}
async function reopenForKind(kind) {
  let target = kind === "pcb" ? lastPcb : lastSchPage;
  try {
    const d = await resolveProjectDocs(), candidates = kind === "pcb" ? d.pcbs : d.schPages;
    if (!candidates.includes(target)) target = candidates.length === 1 ? candidates[0] : null;
  } catch { return false; }
  if (!target) return false; // never silently select the first board or schematic page
  try { await openDocumentWait(target, { timeoutMs: 30000 }); } catch { return false; } // keep the caller's original error
  await sleep(350);
  return true;
}
// An in-page exception alone does not establish that no mutation happened.
async function withDocRetry(kind, fn) {
  let r = await fn();
  if (r && typeof r === "object" && r.__notDispatched === true && "__error" in r && (kind === "sch" || kind === "pcb")) {
    if (await reopenForKind(kind)) { const r2 = await fn(); if (r2 && typeof r2 === "object") r2._docRetried = true; r = r2; }
  }
  return r;
}

// ---- Slow editor operations (opening a document, importChanges) run as polled page jobs: see page-jobs.mjs.
const { pollPageJob, pageJobPending, runPageJob } = makePageJobs((src) => cdpEval(src));

// Open a schematic page / PCB and wait until EasyEDA reports it open. Returns { value, joined, seconds }.
async function openDocumentWait(uuid, { timeoutMs = 45000, context = "" } = {}) {
  return await runPageJob(`open:${uuid}`, `(r) => r.dmt_EditorControl.openDocument(${JSON.stringify(uuid)})`,
    { timeoutMs, what: `opening document ${uuid}`, context });
}

// Resolve an active/explicitly opened PCB, or the sole PCB. Multiple boards require an explicit selection.
async function currentPcbUuid() {
  const { pcbs } = await resolveProjectDocs();
  const current = await edaCallRaw("dmt_SelectControl", "getCurrentDocumentInfo");
  const active = current?.__ok ? current.result : null;
  if (active?.documentType === 3 && pcbs.includes(active.uuid)) return active.uuid;
  if (lastPcb && pcbs.includes(lastPcb)) return lastPcb;
  if (pcbs.length > 1) throw new Error("This project has several PCBs. Open the intended PCB with open_document first.");
  return pcbs[0] || null;
}

// eda.* call with auto doc-retry inferred from the namespace prefix (sch_/pcb_).
async function edaCall(namespace, method, args = []) {
  const kind = namespace.startsWith("pcb_") ? "pcb" : namespace.startsWith("sch_") ? "sch" : null;
  if (!kind) return await edaCallRaw(namespace, method, args);
  return await withDocRetry(kind, () => edaCallRaw(namespace, method, args));
}

function text(obj) {
  if (obj === undefined) return { content: [{ type: "text", text: "null" }] };
  return { content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] };
}
function unwrap(v) {
  // v is {__ok,result} | {__error} | raw
  if (v && typeof v === "object" && "__error" in v) throw new Error(v.__error);
  if (v && typeof v === "object" && "__ok" in v) return v.result;
  return v;
}

// Read-merge-write guard for eda.* modify(). The underlying EasyEDA modify() re-derives some
// identity/BOM fields from the device when they are OMITTED from props — notably supplierId, which
// silently reverts to the device default (subPartName.1), wiping any LCSC override. So a partial
// update like modify(id,{name}) destroys the part's LCSC code. Here we first get() the component,
// carry over the sticky fields the caller didn't specify, and send the merged set — making modify a
// true partial update. Caller props always win; omitted sticky fields keep their current value.
const STICKY_FIELDS = ["supplierId", "supplier", "manufacturer", "manufacturerId", "name", "designator", "uniqueId"];
async function edaModifyMerged(namespace, primitiveId, props) {
  const src = `async () => { const r=window._EXTAPI_ROOT_;
    if(!r) return {__error:"no _EXTAPI_ROOT_ (open an EasyEDA editor doc)"};
    const ns=r[${JSON.stringify(namespace)}];
    if(!ns||typeof ns.get!=="function"||typeof ns.modify!=="function") return {__error:"namespace lacks get/modify: ${namespace}"};
    try {
      const cur=await ns.get(${JSON.stringify(primitiveId)});
      if(!cur) return {__error:"primitive not found (is the right document active?): ${primitiveId}"};
      const sticky=${JSON.stringify(STICKY_FIELDS)};
      const userProps=${JSON.stringify(props)};
      const merged={}; const carried=[];
      for(const k of sticky){ if(!(k in userProps) && cur[k]!==undefined && cur[k]!==null && cur[k]!==""){ merged[k]=cur[k]; carried.push(k); } }
      Object.assign(merged, userProps);
      const res=await ns.modify(${JSON.stringify(primitiveId)}, merged);
      return {__ok:true, result:res, _autoCarried:carried};
    } catch(e){ return {__error:(e&&e.name?e.name+": ":"")+(e&&e.message?e.message:String(e))}; }
  }`;
  return await cdpEval(src);
}

// ---------- MCP server ----------
const packageInfo = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
const server = new McpServer({ name: packageInfo.name, version: packageInfo.version });

// Generic escape hatch: any of the ~700 eda.* methods.
const edaCallArgLeaf = () => z.union([z.string(), z.number(), z.boolean(), z.null(), z.record(z.any())]);
const paidProcessApproval = z.string().optional().describe("Only after the user explicitly accepted extra fab charges: quote their words. " +
  `Needed to allow vias below ${FREE_TIER.limits.holeMm.min}/${FREE_TIER.limits.viaOuterMm.min} mm; never fill it in on your own judgement.`);
const edaCallArg = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.record(z.any()),
  z.array(edaCallArgLeaf()),
]);
server.registerTool(
  "eda_call",
  {
    title: "Call any eda.* method",
    description:
      "Invoke any EasyEDA Pro extension API method: window._EXTAPI_ROOT_[namespace][method](...args). " +
      "Covers all ~700 methods (sch_*, pcb_*, lib_*, dmt_*, sys_*). Use eda_list_api to discover. " +
      "args must be a JSON array of the method's positional arguments. " +
      `DRC rule writes and vias that go below the no-surcharge via size (${FREE_TIER.limits.holeMm.min}/${FREE_TIER.limits.viaOuterMm.min} mm) are refused before dispatch without paidProcessApproval.`,
    inputSchema: {
      namespace: z.string().describe('e.g. "sch_PrimitiveComponent", "dmt_Project", "pcb_Net"'),
      method: z.string().describe('e.g. "getAll", "create", "getCurrentProjectInfo"'),
      args: z.array(edaCallArg).optional().describe("positional args array (default [])"),
      paidProcessApproval,
    },
  },
  async ({ namespace, method, args, paidProcessApproval: approval }) => {
    await guardPaidProcess({ namespace, method, args, approval,
      readRules: async () => unwrap(await edaCall("pcb_Drc", "getCurrentRuleConfiguration")) });
    return text(await edaCall(namespace, method, args || []));
  }
);

// Discover the API surface.
server.registerTool(
  "eda_list_api",
  {
    title: "List eda.* namespaces and methods",
    description: "Introspect the eda.* API. Without namespace: lists all namespaces + method counts. With namespace: lists that namespace's method names.",
    inputSchema: { namespace: z.string().optional() },
  },
  async ({ namespace }) => {
    const src = `async () => {
      const r = window._EXTAPI_ROOT_;
      if (!r) return { __error: "no _EXTAPI_ROOT_" };
      const methodsOf = (o) => { try { return [...new Set([...Object.getOwnPropertyNames(o), ...Object.getOwnPropertyNames(Object.getPrototypeOf(o)||{})])].filter(k => { try { return typeof o[k] === "function" && k !== "constructor"; } catch { return false; } }).sort(); } catch { return []; } };
      const ns = ${JSON.stringify(namespace || "")};
      if (ns) { if (!r[ns]) return { __error: "unknown namespace: " + ns }; return { __ok: true, result: { namespace: ns, methods: methodsOf(r[ns]) } }; }
      const out = {}; for (const k of Object.keys(r)) { if (r[k] && typeof r[k] === "object") out[k] = methodsOf(r[k]).length; }
      return { __ok: true, result: { namespaces: out } };
    }`;
    return text(unwrap(await cdpEval(src)));
  }
);

// Project
server.registerTool("project_info", { title: "Current project info",
  description: "Read the current project after its tree is ready. Returns null if no project is loaded. Optional projectUuid verifies the active project without switching.",
  inputSchema: {
    projectUuid: z.string().min(1).optional(),
    timeoutMs: z.number().int().min(1).max(50000).optional().describe("Project readiness and read timeout (default 30000 ms)"),
  } }, async args => text(await projects.info(args)));

server.registerTool(
  "project_create",
  { title: "Create + open project",
    description: "Create and open once per name. Returns projectUuid + verified current project. On timeout keep the same server and repeat the same name, friendlyName and description to check the job. After a restart and page reload check recent projects first.",
    inputSchema: { friendlyName: z.string(), name: z.string().min(1).describe("a-zA-Z0-9- only"), description: z.string().optional(),
      timeoutMs: z.number().int().min(1).max(50000).optional().describe("Wait budget for creation and readback (default 45000 ms)") } },
  async args => text(await projects.create(args))
);

server.registerTool("open_document", { title: "Open a document (schematic page / PCB)",
  description: "dmt_EditorControl.openDocument(documentUuid), waiting until the editor reports it open. The first open of a new " +
    "project's PCB can take tens of seconds; past timeoutMs the call fails with 'still running' while the editor keeps " +
    "loading, and calling it again joins that open instead of starting another.",
  inputSchema: { documentUuid: z.string(),
    timeoutMs: z.number().optional().describe("how long to wait for the document to open (default 45000 ms)") } },
  async ({ documentUuid, timeoutMs }) => {
    const res = await openDocumentWait(documentUuid, { timeoutMs: timeoutMs ?? 45000 });
    await rememberOpenedDoc(documentUuid);
    return text(res.value);
  });

// Library
server.registerTool("lib_get_by_lcsc", { title: "Resolve devices by LCSC id", description: "lib_Device.getByLcscIds([...]) -> device descriptors (uuid, libraryUuid, symbol/footprint).",
  inputSchema: { lcscIds: z.array(z.string()) } },
  async ({ lcscIds }) => text(unwrap(await edaCall("lib_Device", "getByLcscIds", [lcscIds]))));

server.registerTool("lib_inspect_pinout", {
  title: "Inspect exact symbol pinout & polarity from library",
  description: "Fetch a device by LCSC ID, unpack its .elibu symbol file in-browser, and return exact pins (num, name, x, y, rot, type), footprint, manufacturer, datasheet, and diode/LED polarity hint. diodeHint {anodePin, cathodePin, source} comes from the symbol's triangle (source 'symbol') " +
    "or, failing that, from pin names such as +/-, A/K, Anode/Cathode (source 'pinName'); null when neither identifies the polarity.",
  inputSchema: { lcsc: z.string() },
}, async ({ lcsc }) => {
  const src = `async () => {
    const r = window._EXTAPI_ROOT_;
    if (!r) return { __error: "no _EXTAPI_ROOT_" };
    try {
      const devs = await r.lib_Device.getByLcscIds([${JSON.stringify(lcsc)}]);
      const d = Array.isArray(devs) ? devs.find(Boolean) : null;
      if (!d) return { __error: "LCSC not found in library: " + ${JSON.stringify(lcsc)} };
      const symUuid = d.symbolUuid || d.symbol?.uuid;
      const f = await r.sys_FileManager.getSymbolFileBySymbolUuid(symUuid, d.libraryUuid);
      if (!f) return { __error: "symbol file unavailable for " + ${JSON.stringify(lcsc)} };
      const buf = await f.arrayBuffer();
      const u8 = new Uint8Array(buf), dv = new DataView(buf), entries = {};
      let off = 0;
      while (off + 30 <= u8.length && dv.getUint32(off, true) === 0x04034b50) {
        const comp = dv.getUint16(off + 8, true), csz = dv.getUint32(off + 18, true);
        const nlen = dv.getUint16(off + 26, true), xlen = dv.getUint16(off + 28, true);
        const name = new TextDecoder().decode(u8.subarray(off + 30, off + 30 + nlen));
        const dataStart = off + 30 + nlen + xlen, slice = u8.subarray(dataStart, dataStart + csz);
        let txt = "";
        if (comp === 0) txt = new TextDecoder().decode(slice);
        else if (comp === 8) txt = await new Response(new Blob([slice]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
        entries[name] = txt;
        off = dataStart + csz;
      }
      const symTxt = Object.entries(entries).find(([k]) => k !== "symbol2.json")?.[1] || "";
      const rawPins = {}, attrs = [], polys = [];
      for (const ln of symTxt.split(/\\r?\\n/)) {
        if (!ln.includes("||")) continue;
        const [h, b] = ln.split("||", 2);
        const hdr = JSON.parse(h), body = b ? JSON.parse(b.split("|")[0]) : {};
        if (hdr.type === "PIN") rawPins[hdr.id] = body;
        else if (hdr.type === "ATTR") attrs.push([body.parentId, body.key, body.value]);
        else if (hdr.type === "POLY") polys.push(body.points || []);
      }
      const pins = Object.entries(rawPins).map(([id, b]) => {
        const amap = Object.fromEntries(attrs.filter(([p]) => p === id).map(([, k, v]) => [k, v]));
        return { num: amap["Pin Number"], name: amap["Pin Name"], type: amap["Pin Type"], x: b.x, y: b.y, symRot: b.rotation };
      });
      const xs = pins.map(p => p.x), ys = pins.map(p => p.y);
      const bbox = pins.length ? { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) } : null;
      let diodeHint = null;
      if (pins.length === 2) {
        const tri = polys.find(pts => pts.length >= 4 && new Set(pts.map(p => p.x + "," + p.y)).size === 3);
        if (tri) {
          const ux = [...new Set(tri.map(p => p.x))].sort((a, b) => a - b);
          if (ux.length === 2) {
            const leftCnt = tri.filter(p => p.x === ux[0]).length;
            const rightCnt = tri.filter(p => p.x === ux[1]).length;
            const tipLeft = leftCnt < rightCnt;
            const kSide = tipLeft ? Math.min(...xs) : Math.max(...xs);
            const kPin = pins.find(p => p.x === kSide), aPin = pins.find(p => p.x !== kSide);
            if (kPin && aPin) diodeHint = { cathodePin: kPin.num, anodePin: aPin.num, source: "symbol" };
          }
        }
        // no triangle found (e.g. LED symbols drawn with other shapes): fall back to the pin names (+/- , A/K, Anode/Cathode)
        if (!diodeHint) {
          const isA = (n) => /^(\\+|A|AN|ANODE)$/i.test(String(n || "").trim());
          const isK = (n) => /^(-|K|C|KA|CATHODE)$/i.test(String(n || "").trim());
          const aPin = pins.find(p => isA(p.name)), kPin = pins.find(p => isK(p.name));
          if (aPin && kPin && aPin !== kPin) diodeHint = { cathodePin: kPin.num, anodePin: aPin.num, source: "pinName" };
        }
      }
      return {
        __ok: true,
        result: {
          lcsc: d.otherProperty?.["Supplier Part"] || d.supplierId || ${JSON.stringify(lcsc)},
          name: d.name,
          manufacturer: d.otherProperty?.Manufacturer,
          footprint: d.footprintName || d.otherProperty?.["Supplier Footprint"],
          datasheet: d.otherProperty?.Datasheet,
          description: d.description,
          pinCount: pins.length,
          bbox,
          diodeHint,
          pins,
        }
      };
    } catch (e) { return { __error: e.name + ": " + e.message }; }
  }`;
  return text(unwrap(await cdpEval(src)));
});

server.registerTool("lib_search", { title: "Search device library", description: "lib_Device.search(term). Returns up to `limit` candidates (name, lcsc, footprint, uuid).",
  inputSchema: { term: z.string(), limit: z.number().optional() } },
  async ({ term, limit }) => {
    const src = `async () => { const r=window._EXTAPI_ROOT_; try { const s=await r.lib_Device.search(${JSON.stringify(term)}); const a=Array.isArray(s)?s:[]; return {__ok:true,result:a.slice(0,${limit||8}).map(x=>({name:x.name,lcsc:x.supplierId||x.lcscId,footprint:x.footprintName,uuid:x.uuid,libraryUuid:x.libraryUuid}))}; } catch(e){ return {__error:e.name+": "+e.message}; } }`;
    return text(unwrap(await cdpEval(src)));
  }
);

// Schematic: components
server.registerTool(
  "sch_place_component",
  { title: "Place a component on the schematic",
    description: "Resolve an LCSC device, create it, then explicitly normalize x/y/rotation/mirror with modify and verify a fresh get. " +
      "This compensates for SDK builds whose create and modify rotation directions differ, while preserving the new device BOM/uniqueId. " +
      "For multi-part symbols pass subPartName. Returns actual pose, device/footprint refs, BOM fields and poseVerified.",
    inputSchema: { lcsc: z.string(), x: z.number(), y: z.number(), designator: z.string().optional(),
      subPartName: z.string().optional(), rotation: z.number().optional(), mirror: z.boolean().optional() } },
  async args => {
    const src = 'async () => { const r=window._EXTAPI_ROOT_; try { return { __ok: true, result: await (' +
      placeSchematicComponent.toString() + ')(r, ' + JSON.stringify(args) + ') }; } catch(e) { return { __error: e.name + ": " + e.message }; } }';
    return text(unwrap(await cdpEval(src)));
  }
);

server.registerTool(
  "sch_get_components",
  { title: "List schematic components + pins", description: "All placed components (componentType 'part') with designator, subPartName, and pins (num,name,x,y,rotation). Set withPins=false for a lighter list.",
    inputSchema: { withPins: z.boolean().optional() } },
  async ({ withPins }) => {
    const wp = withPins !== false;
    const src = `async () => { const r=window._EXTAPI_ROOT_; try {
      const all=await r.sch_PrimitiveComponent.getAll();
      const parts=(Array.isArray(all)?all:[]).filter(c=>c.componentType==='part');
      const out=[];
      for(const c of parts){ const o={id:c.primitiveId,designator:c.designator,name:c.name,subPartName:c.subPartName,x:c.x,y:c.y,lcsc:c.supplierId};
        if(${wp}){ const pins=await r.sch_PrimitiveComponent.getAllPinsByPrimitiveId(c.primitiveId); o.pins=(Array.isArray(pins)?pins:[]).map(p=>({num:p.pinNumber??p.number,name:p.pinName??p.name,x:p.x,y:p.y,rot:p.rotation,nc:!!p.noConnected})); }
        out.push(o); }
      return {__ok:true,result:out};
    } catch(e){ return {__error:e.name+": "+e.message}; } }`;
    return text(unwrap(await cdpEval(src, "sch")));
  }
);

server.registerTool("sch_get_pins", { title: "Get a component's pins", description: "getAllPinsByPrimitiveId(primitiveId) -> [{num,name,x,y,rot}]",
  inputSchema: { primitiveId: z.string() } },
  async ({ primitiveId }) => {
    const src = `async () => { const r=window._EXTAPI_ROOT_; try { const p=await r.sch_PrimitiveComponent.getAllPinsByPrimitiveId(${JSON.stringify(primitiveId)}); return {__ok:true,result:(Array.isArray(p)?p:[]).map(x=>({num:x.pinNumber??x.number,name:x.pinName??x.name,x:x.x,y:x.y,rot:x.rotation,nc:!!x.noConnected}))}; } catch(e){ return {__error:e.name+": "+e.message}; } }`;
    return text(unwrap(await cdpEval(src, "sch")));
  }
);

// NC audit groups all symbol units by their physical reference.
server.registerTool("sch_nc_audit", { title: "Audit no-connect (NC) marks", description: "Reads pin.noConnected across all components. Returns pins WITH an NC mark, and a count, per component. (This audit does not change marks.)", inputSchema: {} },
  async () => {
    const src = `async () => { const r=window._EXTAPI_ROOT_; try {
      const parts=(await r.sch_PrimitiveComponent.getAll()).filter(c=>c.componentType==='part');
      const withNC=Object.create(null); let total=0;
      for(const c of parts){
        const pins=await r.sch_PrimitiveComponent.getAllPinsByPrimitiveId(c.primitiveId);
        const nc=pins.filter(p=>p.noConnected ?? p.getState_NoConnected?.()).map(p=>p.pinNumber??p.number);
        if(nc.length){
          (withNC[c.designator] ??= []).push(...nc);
          total+=nc.length;
        }
      }
      return {__ok:true,result:{ncPinCount: total, ncByComponent: withNC}};
    } catch(e){ return {__error:e.name+": "+e.message}; } }`;
    return text(unwrap(await cdpEval(src, "sch")));
  }
);

server.registerTool("sch_modify_component", { title: "Modify a schematic component (safe partial update)", description: "sch_PrimitiveComponent.modify with READ-MERGE-WRITE: omitted identity/BOM fields (supplierId,supplier,manufacturer,manufacturerId,name,designator,uniqueId) are read back from the component and re-sent, so a partial update never lets the API re-derive/wipe them (e.g. supplierId reverting to the device default when you only change name). Caller props win. The result includes _autoCarried listing the fields auto-preserved. props may include x,y,rotation,mirror,designator,name,uniqueId,manufacturer,manufacturerId,supplier,supplierId.",
  inputSchema: { primitiveId: z.string(), props: z.record(z.any()) } },
  async ({ primitiveId, props }) => text(unwrap(await withDocRetry("sch", () => edaModifyMerged("sch_PrimitiveComponent", primitiveId, props)))));

server.registerTool("pcb_modify_component", { title: "Modify a PCB component (safe partial update)", description: "pcb_PrimitiveComponent.modify with the same READ-MERGE-WRITE supplierId-preserving guard as sch_modify_component. Activate the PCB document first (open_document). props may include x,y,rotation,layer,designator,name,manufacturer,manufacturerId,supplier,supplierId.",
  inputSchema: { primitiveId: z.string(), props: z.record(z.any()) } },
  async ({ primitiveId, props }) => text(unwrap(await withDocRetry("pcb", () => edaModifyMerged("pcb_PrimitiveComponent", primitiveId, props)))));

// Schematic: connectivity
server.registerTool("sch_create_wire", { title: "Create a wire", description: "sch_PrimitiveWire.create(line, net?). line = flat [x1,y1,x2,y2,...]. Endpoints touching a pin bond to it. Optional net name.",
  inputSchema: { line: z.array(z.number()), net: z.string().optional() } },
  async ({ line, net }) => text(unwrap(await edaCall("sch_PrimitiveWire", "create", net ? [line, net] : [line]))));

server.registerTool("sch_create_net_flag", { title: "Create a net flag (power/ground)", description: "createNetFlag(type, net, x, y, rotation?, mirror?). type: 'Ground' | 'Power' | 'AnalogGround' | 'ProtectGround'. Same-named flags merge into one net globally. Place at a pin/wire endpoint to bond.",
  inputSchema: { type: z.enum(["Ground", "Power", "AnalogGround", "ProtectGround"]), net: z.string(), x: z.number(), y: z.number(), rotation: z.number().optional(), mirror: z.boolean().optional() } },
  async ({ type, net, x, y, rotation = 0, mirror = false }) => text(unwrap(await edaCall("sch_PrimitiveComponent", "createNetFlag", [type, net, x, y, rotation, mirror]))));

server.registerTool("sch_create_net_port", { title: "Create a net port (named signal)", description: "createNetPort(direction, net, x, y, rotation?, mirror?). direction: 'BI'|'IN'|'OUT'. Use rotation=180 for leftward stubs so the flag/label extends left cleanly. Place at a pin/wire endpoint to bond.",
  inputSchema: { direction: z.enum(["BI", "IN", "OUT"]), net: z.string(), x: z.number(), y: z.number(), rotation: z.number().optional(), mirror: z.boolean().optional() } },
  async ({ direction, net, x, y, rotation = 0, mirror = false }) => text(unwrap(await edaCall("sch_PrimitiveComponent", "createNetPort", [direction, net, x, y, rotation, mirror]))));

server.registerTool("sch_delete", { title: "Delete schematic primitives", description: "Delete one primitive ID or a nonempty array of IDs of the same kind in one SDK call. kind: 'component' (default, also flags/ports), 'wire', 'rectangle', or 'text'. Acts on the active schematic page. For wires, pass WIRE primitive IDs from getAll/getState_PrimitiveId, never source LINE IDs; source geometry is only for readback verification. A timeout does not cancel in-page async work. After an uncertain outcome, inspect the running operation and remaining IDs before another deletion.",
  inputSchema: { primitiveId: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]), kind: z.enum(["component", "wire", "rectangle", "text"]).optional() } },
  async ({ primitiveId, kind }) => {
    const ns = kind === "wire" ? "sch_PrimitiveWire" : kind === "rectangle" ? "sch_PrimitiveRectangle" : kind === "text" ? "sch_PrimitiveText" : "sch_PrimitiveComponent";
    return text(unwrap(await edaCall(ns, "delete", [primitiveId])));
  });

server.registerTool("sch_save", {
  title: "Save the active schematic document",
  description: "Call sch_Document.save() on the active schematic.",
  inputSchema: {},
}, async () => {
  const res = unwrap(await edaCall("sch_Document", "save", []));
  return text({ saved: res === true });
});

const wireJobs = makeWireJobs(cdpEval);
const wireResult = result => ({ ...text(result), ...(result.state === "done" && !result.errors?.length ? {} : { isError: true }) });

server.registerTool("sch_wire_batch_status", {
  title: "Read schematic wire job status without starting any operation",
  description: "Read a job in the same editor tab. Missing means unknown outcome. Inspect the schematic before any new submission.",
  inputSchema: { jobId: z.string().regex(/^[a-f0-9]{64}$/), waitMs: z.number().int().min(0).max(45000).optional() },
}, async ({ jobId, waitMs }) => wireResult(await wireJobs.status(jobId, waitMs)));

server.registerTool("sch_wire_batch", {
  title: "Batch create wires + net flags/ports with orientation & 2D overlap guard",
  description: "Create wires and labels with overlap checks in a polled job. Identical requests on this page reuse the outcome. Supply a fresh batchId only for intentional new work after checking existing wires. On timeout query sch_wire_batch_status with jobId. Do not switch pages while pending.",
  inputSchema: {
    items: z.array(z.object({
      px: z.number(),
      py: z.number(),
      ex: z.number(),
      ey: z.number(),
      net: z.string().min(1),
      kind: z.enum(["ground", "power", "port"]).optional(),
      rotation: z.number().optional(),
      mirror: z.boolean().optional(),
      showWireNet: z.boolean().optional(),
    })),
    showWireNet: z.boolean().optional(),
    avoidOverlaps: z.boolean().optional(),
    batchId: z.string().min(1).max(128).optional(),
    waitMs: z.number().int().min(0).max(45000).optional(),
  },
}, async ({ items, showWireNet = false, avoidOverlaps = true, batchId, waitMs }) => {
  const normalized = items.map(it => ({
    ...it,
    kind: it.kind || (it.net === "GND" ? "ground" : (/^[+-]\d|^VCORE$|^VBUS|^VDD|^VCC|^IGN_/.test(it.net) ? "power" : "port")),
    showWireNet: it.showWireNet ?? showWireNet,
  }));
  const src = `async (r, job, target) => {
    const guard = async () => {
      const doc = await r.dmt_SelectControl.getCurrentDocumentInfo();
      if (doc?.uuid !== target.pageUuid || doc.parentProjectUuid !== target.projectUuid || doc.documentType !== 1)
        throw new Error("Active schematic changed; inspect the recorded progress before continuing");
    };
    const progress = Object.assign(job.flags, target, { total: ${items.length}, completed: [], current: null });
    await guard();
    const rawItems = ${JSON.stringify(normalized)};
    const avoidOverlaps = ${JSON.stringify(avoidOverlaps)};
    const round = (v) => Math.round(v * 100) / 100;
    const ptKey = (x, y) => round(x) + "," + round(y);

    const boxesOverlap = (a, b) => a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
    const symbolBox = (kind, net, ex, ey, rot) => {
      const labelW = Math.max(36, net.length * 10 + 18);
      if (kind === "port") {
        if (rot === 180) return { x1: ex - labelW - 14, x2: ex - 2, y1: ey - 8, y2: ey + 8, net };
        if (rot === 90) return { x1: ex - 8, x2: ex + 8, y1: ey + 2, y2: ey + labelW + 14, net };
        if (rot === 270) return { x1: ex - 8, x2: ex + 8, y1: ey - labelW - 14, y2: ey - 2, net };
        return { x1: ex + 2, x2: ex + labelW + 14, y1: ey - 8, y2: ey + 8, net };
      }
      const hw = kind === "ground" ? 14 : Math.max(16, net.length * 3.8 + 4);
      if (kind === "ground") {
        // Default rot=0 puts pin at top and plates+GND text hanging DOWN (-42..0)
        if (rot === 180) return { x1: ex - hw, x2: ex + hw, y1: ey + 2, y2: ey + 42, net };
        if (rot === 90) return { x1: ex - 42, x2: ex - 2, y1: ey - hw, y2: ey + hw, net };
        if (rot === 270) return { x1: ex + 2, x2: ex + 42, y1: ey - hw, y2: ey + hw, net };
        return { x1: ex - hw, x2: ex + hw, y1: ey - 42, y2: ey - 2, net };
      }
      // Power flag: rot=0 extends UP (0..+36), CW rotation gives 90=RIGHT, 180=DOWN, 270=LEFT
      if (rot === 180) return { x1: ex - hw, x2: ex + hw, y1: ey - 36, y2: ey - 2, net };
      if (rot === 90) return { x1: ex + 2, x2: ex + 38, y1: ey - hw, y2: ey + hw, net };
      if (rot === 270) return { x1: ex - 38, x2: ex - 2, y1: ey - hw, y2: ey + hw, net };
      return { x1: ex - hw, x2: ex + hw, y1: ey + 2, y2: ey + 36, net };
    };

    // Seed occupancy from existing canvas pins, component footprints, and existing wires
    const segPts = new Map();
    const occupiedBoxes = [];
    const wireBoxes = [];
    const pinBoxes = [];
    const existingComps = await r.sch_PrimitiveComponent.getAll();
    if (!Array.isArray(existingComps)) throw new Error("Cannot read component occupancy");
    for (const c of existingComps) {
      const ctype = c.getState_ComponentType?.() ?? c.componentType;
      const cid = c.getState_PrimitiveId?.() ?? c.primitiveId;
      if (!cid) throw new Error("Missing component ID");
      if (ctype === "netport" || ctype === "netflag") {
        const cx = round(c.getState_X?.() ?? c.x), cy = round(c.getState_Y?.() ?? c.y);
        const rot = ((c.getState_Rotation?.() ?? c.rotation ?? 0) % 360 + 360) % 360;
        const cnet = c.getState_Net?.() ?? c.net ?? "";
        const isGnd = ctype === "netflag" && (cnet === "GND" || /gnd|ground/i.test(c.getState_Component?.()?.name || ""));
        occupiedBoxes.push(symbolBox(ctype === "netport" ? "port" : (isGnd ? "ground" : "power"), cnet, cx, cy, rot));
        continue;
      }
      const pins = await r.sch_PrimitiveComponent.getAllPinsByPrimitiveId(cid);
      if (pins.length) {
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const p of pins) {
          minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
          minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
          pinBoxes.push({ x1: p.x - 10, x2: p.x + 10, y1: p.y - 7, y2: p.y + 7, x: p.x, y: p.y });
        }
        // Approximate symbol body box slightly inset inside outer pin tips
        if (pins.length >= 2) {
          occupiedBoxes.push({ x1: minX + 12, x2: maxX - 12, y1: minY + 4, y2: maxY - 4, net: "__COMP__" });
        }
      }
    }
    const existingWires = await r.sch_PrimitiveWire.getAll();
    if (!Array.isArray(existingWires)) throw new Error("Cannot read wire occupancy");
    for (const w of existingWires) {
      const rawLine = w.getState_Line?.() ?? w.line;
      const wnet = w.getState_Net?.() || w.net || "__EXISTING__";
      if (!Array.isArray(rawLine) || !rawLine.length) throw new Error("Cannot read wire geometry");
      for (const line of Array.isArray(rawLine[0]) ? rawLine : [rawLine]) {
        if (line.length < 4 || line.length % 2 || !line.every(Number.isFinite)) throw new Error("Invalid wire polyline");
        // Flat merged wires encode independent endpoint pairs. Never bridge unrelated segments.
        const stride = line.length % 4 === 0 ? 4 : 2;
        for (let i = 0; i + 3 < line.length; i += stride) {
          const [x1, y1, x2, y2] = [line[i], line[i + 1], line[i + 2], line[i + 3]];
          wireBoxes.push({ x1: Math.min(x1, x2) - 2, x2: Math.max(x1, x2) + 2, y1: Math.min(y1, y2) - 2, y2: Math.max(y1, y2) + 2, net: wnet });
          const steps = Math.max(1, Math.round(Math.hypot(x2 - x1, y2 - y1) / 5));
          for (let s = 0; s <= steps; s++) {
            const k = ptKey(x1 + ((x2 - x1) * s) / steps, y1 + ((y2 - y1) * s) / steps);
            if (!segPts.has(k)) segPts.set(k, wnet);
          }
        }
      }
    }

    const wireElectricalOk = (poly, net, pinPt, itemIdx = -1, checkFuture = false) => {
      for (let i = 0; i + 1 < poly.length; i++) {
        const [x1, y1] = poly[i], [x2, y2] = poly[i + 1];
        const wBox = { x1: Math.min(x1, x2) - 2, x2: Math.max(x1, x2) + 2, y1: Math.min(y1, y2) - 2, y2: Math.max(y1, y2) + 2 };
        for (const wb of wireBoxes) {
          if (wb.net !== net && boxesOverlap(wBox, wb)) return false;
        }
        if (checkFuture) {
          for (const fw of futureWireBoxes) {
            if (!fw.done && fw.idx !== itemIdx && boxesOverlap(wBox, fw)) return false;
          }
        }
        const steps = Math.max(1, Math.round(Math.hypot(x2 - x1, y2 - y1) / 5));
        for (let s = 0; s <= steps; s++) {
          const sx = round(x1 + ((x2 - x1) * s) / steps);
          const sy = round(y1 + ((y2 - y1) * s) / steps);
          // Do not run across other pins
          if (!(Math.abs(sx - pinPt[0]) < 1 && Math.abs(sy - pinPt[1]) < 1)) {
            for (const pb of pinBoxes) {
              if (Math.abs(pb.x - pinPt[0]) < 0.5 && Math.abs(pb.y - pinPt[1]) < 0.5) continue;
              if (sx >= pb.x - 4 && sx <= pb.x + 4 && sy >= pb.y - 4 && sy <= pb.y + 4) return false;
            }
          }
          const k = ptKey(sx, sy);
          const owner = segPts.get(k);
          if (owner && owner !== net) return false;
        }
      }
      return true;
    };

    const wireVisualOk = (poly) => {
      for (let i = 0; i + 1 < poly.length; i++) {
        const [x1, y1] = poly[i], [x2, y2] = poly[i + 1];
        const wBox = { x1: Math.min(x1, x2) - 2, x2: Math.max(x1, x2) + 2, y1: Math.min(y1, y2) - 2, y2: Math.max(y1, y2) + 2 };
        for (const ob of occupiedBoxes) {
          if (ob.net === "__COMP__") continue;
          if (boxesOverlap(wBox, ob)) return false;
        }
      }
      return true;
    };

    const recordPoly = (poly, net) => {
      for (let i = 0; i + 1 < poly.length; i++) {
        const [x1, y1] = poly[i], [x2, y2] = poly[i + 1];
        wireBoxes.push({ x1: Math.min(x1, x2) - 2, x2: Math.max(x1, x2) + 2, y1: Math.min(y1, y2) - 2, y2: Math.max(y1, y2) + 2, net });
        const steps = Math.max(1, Math.round(Math.hypot(x2 - x1, y2 - y1) / 5));
        for (let s = 0; s <= steps; s++) {
          const k = ptKey(x1 + ((x2 - x1) * s) / steps, y1 + ((y2 - y1) * s) / steps);
          if (!segPts.has(k)) segPts.set(k, net);
        }
      }
    };

    // Reserve future item stub corridors so earlier tall Ground/Power flags do not drop over later sibling wires
    const futureWireBoxes = rawItems.map((it, idx) => ({
      idx,
      x1: Math.min(it.px, it.ex) - 2,
      x2: Math.max(it.px, it.ex) + 2,
      y1: Math.min(it.py, it.ey) - 2,
      y2: Math.max(it.py, it.ey) + 2,
    }));

    const boxFree = (box, pinPt, itemIdx) => {
      for (const pb of pinBoxes) {
        if (Math.abs(pb.x - pinPt[0]) < 0.5 && Math.abs(pb.y - pinPt[1]) < 0.5) continue;
        if (boxesOverlap(box, pb)) return false;
      }
      for (const ob of occupiedBoxes) {
        if (boxesOverlap(box, ob)) return false;
      }
      for (const wb of wireBoxes) {
        if (boxesOverlap(box, wb)) return false;
      }
      for (const fw of futureWireBoxes) {
        if (!fw.done && fw.idx !== itemIdx && boxesOverlap(box, fw)) return false;
      }
      return true;
    };

    const inferDefaultRot = (it, dx, dy) => {
      if (typeof it.rotation === "number") return it.rotation;
      if (it.kind === "port") {
        if (Math.abs(dx) >= Math.abs(dy)) return dx < 0 ? 180 : 0;
        return dy >= 0 ? 90 : 270;
      }
      if (it.kind === "ground") return dy > Math.abs(dx) ? 180 : 0;
      // power
      return -dy > Math.abs(dx) ? 180 : 0;
    };

    const errors = progress.errors = [];
    let adjustedCount = 0;
    const batchStart = occupiedBoxes.length;
    // Place compact signal ports first so tall power/ground flags cleanly step past them
    const order = rawItems.map((it, idx) => ({ it, idx }))
      .sort((a, b) => (a.it.kind === "port" ? 0 : 1) - (b.it.kind === "port" ? 0 : 1));
    for (const { it, idx: i } of order) {
      const dx = it.ex - it.px, dy = it.ey - it.py;
      const dirX = dx === 0 ? 0 : (dx > 0 ? 1 : -1);
      const baseRot = inferDefaultRot(it, dx, dy);
      const sideRot = dirX !== 0 ? [it.kind === "power" ? (dirX < 0 ? 270 : 90) : (dirX < 0 ? 90 : 270)] : [];
      const rotCands = typeof it.rotation === "number"
        ? [it.rotation]
        : (it.kind === "port" ? [baseRot] : [baseRot, (baseRot + 180) % 360, ...sideRot]);

      let chosen = null;
      const basePoly = [[it.px, it.py], [it.ex, it.ey]];
      if (!avoidOverlaps) {
        if (!wireElectricalOk(basePoly, it.net, [it.px, it.py])) {
          errors.push({ idx: i, net: it.net, error: "Segment collision" });
          continue;
        }
        chosen = { poly: basePoly, ex: it.ex, ey: it.ey, rot: baseRot, box: symbolBox(it.kind, it.net, it.ex, it.ey, baseRot) };
      } else {
        // Phase 1: try all straight horizontal extensions (dyJog=0) before any vertical jog
        // Phase 2: only if needed, allow vertical jogs guarded against future sibling corridors
        const attempts = [];
        for (const ext of (dirX !== 0 ? [0, 40, 80, 120, 160, 200, 240, 280] : [0])) attempts.push([ext, 0]);
        if (dirX !== 0) {
          for (const dyJog of [20, -20, 40, -40]) {
            for (const ext of [40, 80, 120, 160, 200, 240]) attempts.push([ext, dyJog]);
          }
        }
        outer:
        for (const [ext, dyJog] of attempts) {
          const candX = round(it.ex + dirX * ext);
          const candY = round(it.ey + dyJog);
          const midX = Math.round((it.px + dx * 0.5 + (ext > 0 ? dirX * 20 : 0)) / 5) * 5;
          const poly = dyJog === 0
            ? [[it.px, it.py], [candX, candY]]
            : [[it.px, it.py], [midX, it.py], [midX, candY], [candX, candY]];
          if (!wireElectricalOk(poly, it.net, [it.px, it.py], i, dyJog !== 0) || !wireVisualOk(poly)) continue;
          for (const rot of rotCands) {
            const box = symbolBox(it.kind, it.net, candX, candY, rot);
            if (boxFree(box, [it.px, it.py], i)) {
              chosen = { poly, ex: candX, ey: candY, rot, box };
              if (ext > 0 || dyJog !== 0 || rot !== baseRot) adjustedCount++;
              break outer;
            }
          }
        }
        // Fallback: keep baseline orientation as long as wire is electrically valid
        if (!chosen) {
          if (!wireElectricalOk(basePoly, it.net, [it.px, it.py])) {
            errors.push({ idx: i, net: it.net, error: "Segment collision between distinct nets" });
            continue;
          }
          chosen = { poly: basePoly, ex: it.ex, ey: it.ey, rot: baseRot, box: symbolBox(it.kind, it.net, it.ex, it.ey, baseRot) };
        }
      }

      const step = progress.current = { idx: i, net: it.net, segments: 0, stage: "wire", x: chosen.ex, y: chosen.ey };
      try {
        for (let k = 0; k + 1 < chosen.poly.length; k++) {
          const [x1, y1] = chosen.poly[k], [x2, y2] = chosen.poly[k + 1];
          if (Math.hypot(x2 - x1, y2 - y1) < 1e-6) continue;
          await guard();
          const args = [[x1, y1, x2, y2]];
          if (it.showWireNet) args.push(it.net);
          if (!await r.sch_PrimitiveWire.create(...args)) throw new Error("No wire returned");
          step.segments++;
        }
        recordPoly(chosen.poly, it.net);
        occupiedBoxes.push(chosen.box);
        if (futureWireBoxes[i]) futureWireBoxes[i].done = true;
        step.stage = "label";
        await guard();
        const args = [it.net, chosen.ex, chosen.ey, chosen.rot, Boolean(it.mirror)];
        const label = it.kind === "port" ? await r.sch_PrimitiveComponent.createNetPort("BI", ...args)
          : await r.sch_PrimitiveComponent.createNetFlag(it.kind === "ground" ? "Ground" : "Power", ...args);
        if (!label) throw new Error("No net label returned");
        progress.completed.push(i);
        progress.current = null;
      } catch (e) {
        errors.push({ ...step, error: e?.message || String(e) });
        throw e; // A segment can already exist. Stop before further writes.
      }
    }
    await guard();
    return { created: progress.completed.length, adjustedCount, placedBoxes: occupiedBoxes.length - batchStart, errors };
  }`;
  return wireResult(await wireJobs.submit({ items: normalized, avoidOverlaps }, batchId, src, waitMs));
});

server.registerTool("sch_connect_pins", {
  title: "Connect schematic pins with collision-checked orthogonal direct wires and shared rails",
  description: "Route direct orthogonal point-to-point wires between Ref.Pin pairs and/or build shared X/Y power/ground rails with optional single flag/port, checking 5-unit segment occupancy so distinct nets never overlap or short.",
  inputSchema: {
    connections: z.array(z.object({
      from: z.string().describe("Source pin as Ref.Pin e.g. 'D5.1'"),
      to: z.string().describe("Target pin as Ref.Pin e.g. 'U7.1'"),
      net: z.string().describe("Net name"),
      style: z.enum(["auto", "HV", "VH", "HVH", "VHV"]).optional(),
      jogOffset: z.number().optional(),
      stubLen: z.number().optional(),
    })).optional(),
    rails: z.array(z.object({
      net: z.string(),
      axis: z.enum(["x", "y"]).describe("'y' for horizontal rail at y=coord, 'x' for vertical rail at x=coord"),
      coord: z.number().describe("Fixed X (if axis='x') or Y (if axis='y') rail coordinate"),
      pins: z.array(z.string()).describe("List of Ref.Pin attached to this rail"),
      spanExtra: z.array(z.number()).optional().describe("Optional extra coordinate(s) along the rail axis to extend backbone to"),
      flag: z.object({
        type: z.enum(["Ground", "Power", "Port"]),
        direction: z.enum(["BI", "IN", "OUT"]).optional(),
        at: z.union([z.enum(["start", "end"]), z.number()]).optional(),
        rotation: z.number().optional(),
        mirror: z.boolean().optional(),
      }).optional(),
      showWireNet: z.boolean().optional(),
    })).optional(),
    clearExistingWires: z.boolean().optional(),
    showWireNet: z.boolean().optional(),
  },
}, async ({ connections = [], rails = [], clearExistingWires = false, showWireNet = false }) => {
  const src = `async () => {
    const r = window._EXTAPI_ROOT_;
    if (!r) return { __error: "no _EXTAPI_ROOT_" };
    const clearWires = ${JSON.stringify(clearExistingWires)};
    if (clearWires) {
      const oldW = (await r.sch_PrimitiveWire.getAll().catch(() => [])) || [];
      for (const w of oldW) { if (w?.primitiveId) await r.sch_PrimitiveWire.delete(w.primitiveId).catch(() => {}); }
    }
    const comps = (await r.sch_PrimitiveComponent.getAll()) || [];
    const existingWires = (await r.sch_PrimitiveWire.getAll().catch(() => [])) || [];
    const pinMap = new Map();
    const round = (v) => Math.round(v * 100) / 100;
    const ptKey = (x, y) => round(x) + "," + round(y);
    const vertexNets = new Map(); // coordKey -> Set(netOrPin)
    const interiorPts = new Map(); // coordKey -> { net, dir: 'H'|'V' }
    const addVertex = (k, tag) => {
      if (!vertexNets.has(k)) vertexNets.set(k, new Set());
      vertexNets.get(k).add(tag);
    };

    for (const c of comps) {
      if (c.componentType === "part") {
        const pins = (await r.sch_PrimitiveComponent.getAllPinsByPrimitiveId(c.primitiveId)) || [];
        for (const p of pins) {
          const pnum = String(p.pinNumber ?? p.number);
          const rp = c.designator + "." + pnum;
          const pObj = { ref: c.designator, pin: pnum, x: round(p.x), y: round(p.y), rot: Number(p.rotation ?? p.rot ?? 0) };
          pinMap.set(rp, pObj);
          addVertex(ptKey(pObj.x, pObj.y), "PIN:" + rp);
        }
      } else if (c.net) {
        addVertex(ptKey(c.x, c.y), c.net);
      }
    }

    const dirVec = (rot) => rot === 0 ? [1, 0] : rot === 90 ? [0, 1] : rot === 180 ? [-1, 0] : [0, -1];
    const registerSeg = (x1, y1, x2, y2, net) => {
      addVertex(ptKey(x1, y1), net);
      addVertex(ptKey(x2, y2), net);
      const ax = Math.abs(x2 - x1) >= Math.abs(y2 - y1) ? "H" : "V";
      const steps = Math.max(1, Math.round(Math.hypot(x2 - x1, y2 - y1) / 5));
      for (let s = 1; s < steps; s++) {
        const sx = round(x1 + ((x2 - x1) * s) / steps);
        const sy = round(y1 + ((y2 - y1) * s) / steps);
        const k = ptKey(sx, sy);
        if (!interiorPts.has(k)) interiorPts.set(k, new Map());
        interiorPts.get(k).set(net, (interiorPts.get(k).get(net) || "") + ax);
      }
    };

    for (const w of existingWires) {
      const L = w.line || [];
      const wnet = w.net || "__existing__";
      for (let i = 0; i + 3 < L.length; i += 2) registerSeg(L[i], L[i + 1], L[i + 2], L[i + 3], wnet);
    }

    // Bind explicit pin ownership from rails & connections so endpoint pins don't block their own net
    const pinOwner = new Map();
    for (const rail of ${JSON.stringify(rails)}) {
      for (const rp of rail.pins) pinOwner.set(rp, rail.net);
    }
    for (const conn of ${JSON.stringify(connections)}) {
      pinOwner.set(conn.from, conn.net);
      pinOwner.set(conn.to, conn.net);
    }

    const canPlacePoly = (pts, net, allowPerpCross) => {
      const tol = 4;
      const pointOnSeg = (px, py, x1, y1, x2, y2) =>
        px >= Math.min(x1, x2) - tol && px <= Math.max(x1, x2) + tol &&
        py >= Math.min(y1, y2) - tol && py <= Math.max(y1, y2) + tol &&
        (Math.abs(x1 - x2) <= tol || Math.abs(y1 - y2) <= tol);

      for (let i = 0; i + 1 < pts.length; i++) {
        const [x1, y1] = pts[i], [x2, y2] = pts[i + 1];
        if (Math.hypot(x2 - x1, y2 - y1) < 1e-6) continue;
        // Exact check against every component pin so fractional segment lengths can never step over a pin
        for (const [rp, pObj] of pinMap.entries()) {
          if (!pointOnSeg(pObj.x, pObj.y, x1, y1, x2, y2)) continue;
          const isStartPin = Math.abs(pObj.x - pts[0][0]) < 0.1 && Math.abs(pObj.y - pts[0][1]) < 0.1;
          const isEndPin = Math.abs(pObj.x - pts[pts.length - 1][0]) < 0.1 && Math.abs(pObj.y - pts[pts.length - 1][1]) < 0.1;
          const owner = pinOwner.get(rp);
          if (owner !== net || (!isStartPin && !isEndPin)) return false;
        }
        const ax = Math.abs(x2 - x1) >= Math.abs(y2 - y1) ? "H" : "V";
        const steps = Math.max(1, Math.round(Math.hypot(x2 - x1, y2 - y1) / 5));
        for (let s = 0; s <= steps; s++) {
          const sx = round(x1 + ((x2 - x1) * s) / steps);
          const sy = round(y1 + ((y2 - y1) * s) / steps);
          const k = ptKey(sx, sy);
          const isVertex = (s === 0 || s === steps);
          const vset = vertexNets.get(k);
          if (vset) {
            for (const tag of vset) {
              if (tag.startsWith("PIN:")) {
                const owner = pinOwner.get(tag.slice(4));
                if (owner !== net || !isVertex) return false;
              } else if (tag !== net) {
                return false;
              }
            }
          }
          const imap = interiorPts.get(k);
          if (imap) {
            for (const [onet, oax] of imap.entries()) {
              if (onet === net) continue;
              if (isVertex) return false; // never end a wire onto another net's segment
              if (!allowPerpCross || oax.includes(ax)) return false; // never run collinearly over another net
            }
          }
        }
      }
      return true;
    };

    const simplifyPoly = (pts) => {
      const clean = [];
      for (const p of pts) {
        const rp = [round(p[0]), round(p[1])];
        if (clean.length && clean[clean.length - 1][0] === rp[0] && clean[clean.length - 1][1] === rp[1]) continue;
        clean.push(rp);
        while (clean.length >= 3) {
          const a = clean[clean.length - 3], b = clean[clean.length - 2], c = clean[clean.length - 1];
          if ((a[0] === b[0] && b[0] === c[0]) || (a[1] === b[1] && b[1] === c[1])) {
            clean.splice(clean.length - 2, 1);
          } else break;
        }
      }
      return clean;
    };

    const plannedSegs = [];
    const flaggedPts = new Set();
    const plannedFlags = [];
    const stagePoly = (pts, net, isRail, wantNetLabel) => {
      const clean = simplifyPoly(pts);
      for (let i = 0; i + 1 < clean.length; i++) {
        const [x1, y1] = clean[i], [x2, y2] = clean[i + 1];
        const len = Math.hypot(x2 - x1, y2 - y1);
        if (len < 1e-6) continue;
        plannedSegs.push({ net, x1, y1, x2, y2, len, isRail, wantNetLabel });
        registerSeg(x1, y1, x2, y2, net);
      }
    };

    const errors = [];
    const globalShowWireNet = ${JSON.stringify(showWireNet)};

    // 1. Plan rails
    for (const rail of ${JSON.stringify(rails)}) {
      const coordsOnAxis = [...(rail.spanExtra || [])];
      const railSegs = [];
      for (const rp of rail.pins) {
        const p = pinMap.get(rp);
        if (!p) { errors.push({ kind: "rail", net: rail.net, pin: rp, error: "Pin not found" }); continue; }
        const tx = rail.axis === "y" ? p.x : rail.coord;
        const ty = rail.axis === "y" ? rail.coord : p.y;
        coordsOnAxis.push(rail.axis === "y" ? p.x : p.y);
        if (Math.hypot(tx - p.x, ty - p.y) >= 1e-6) {
          railSegs.push([[p.x, p.y], [tx, ty]]);
        }
      }
      if (coordsOnAxis.length > 0) {
        const sortedPts = [...new Set(coordsOnAxis.map(round))].sort((a, b) => a - b);
        const minC = sortedPts[0], maxC = sortedPts[sortedPts.length - 1];
        // Split the rail backbone at every T-junction attachment point so EasyEDA and sch_build_netlist share explicit vertices
        for (let k = 0; k + 1 < sortedPts.length; k++) {
          if (sortedPts[k + 1] - sortedPts[k] < 1e-6) continue;
          const b0 = rail.axis === "y" ? [sortedPts[k], rail.coord] : [rail.coord, sortedPts[k]];
          const b1 = rail.axis === "y" ? [sortedPts[k + 1], rail.coord] : [rail.coord, sortedPts[k + 1]];
          railSegs.push([b0, b1]);
        }
        const railShowNet = rail.showWireNet ?? !rail.flag;
        for (const poly of railSegs) {
          if (!canPlacePoly(poly, rail.net, true)) {
            errors.push({ kind: "rail", net: rail.net, poly, error: "Rail segment collides with existing net/pin" });
            continue;
          }
          stagePoly(poly, rail.net, true, railShowNet);
        }
        if (rail.flag) {
          const atVal = rail.flag.at === "start" ? minC : (typeof rail.flag.at === "number" ? rail.flag.at : maxC);
          const fx = rail.axis === "y" ? atVal : rail.coord;
          const fy = rail.axis === "y" ? rail.coord : atVal;
          const frot = rail.flag.rotation ?? 0;
          const fmir = rail.flag.mirror ?? false;
          plannedFlags.push({ flag: rail.flag, net: rail.net, fx, fy, frot, fmir });
          flaggedPts.add(rail.net + "@" + ptKey(fx, fy));
          addVertex(ptKey(fx, fy), rail.net);
        }
      }
    }

    // 2. Plan direct point-to-point connections
    for (const conn of ${JSON.stringify(connections)}) {
      const p1 = pinMap.get(conn.from), p2 = pinMap.get(conn.to);
      if (!p1 || !p2) {
        errors.push({ kind: "conn", from: conn.from, to: conn.to, net: conn.net, error: "Missing pin: " + (!p1 ? conn.from : conn.to) });
        continue;
      }
      const [d1x, d1y] = dirVec(p1.rot);
      const [d2x, d2y] = dirVec(p2.rot);
      const stub = conn.stubLen ?? 15;
      const a1 = [p1.x, p1.y], a2 = [round(p1.x + d1x * stub), round(p1.y + d1y * stub)];
      const b1 = [p2.x, p2.y], b2 = [round(p2.x + d2x * stub), round(p2.y + d2y * stub)];
      const style = conn.style || "auto";
      const candidates = [];
      if (p1.x === p2.x || p1.y === p2.y) candidates.push([a1, b1]);
      const jList = conn.jogOffset !== undefined ? [conn.jogOffset] : [0, 20, -20, 40, -40, 60, -60, 80, -80];
      const addHV = (s, e) => candidates.push([s, [e[0], s[1]], e]);
      const addVH = (s, e) => candidates.push([s, [s[0], e[1]], e]);
      if (style === "auto" || style === "HV") addHV(a1, b1);
      if (style === "auto" || style === "VH") addVH(a1, b1);
      for (const j of jList) {
        const mx = Math.round((a2[0] + b2[0]) / 2 / 5) * 5 + j;
        const my = Math.round((a2[1] + b2[1]) / 2 / 5) * 5 + j;
        if (style === "auto" || style === "HVH") candidates.push([a1, a2, [mx, a2[1]], [mx, b2[1]], b2, b1]);
        if (style === "auto" || style === "VHV") candidates.push([a1, a2, [a2[0], my], [b2[0], my], b2, b1]);
      }
      let chosen = null;
      for (const allowCross of [false, true]) {
        for (const cand of candidates) {
          const simp = simplifyPoly(cand);
          if (canPlacePoly(simp, conn.net, allowCross)) { chosen = simp; break; }
        }
        if (chosen) break;
      }
      if (!chosen) {
        errors.push({ kind: "conn", from: conn.from, to: conn.to, net: conn.net, error: "No collision-free orthogonal path" });
        continue;
      }
      stagePoly(chosen, conn.net, false, true);
    }

    if (errors.length) {
      return { __error: "sch_connect_pins failed with " + errors.length + " errors: " + JSON.stringify(errors.slice(0, 8)) };
    }

    // 3. Emit each connected wire island with at most ONE net label (0 labels when anchored by a NetFlag/NetPort)
    const ptSegs = new Map();
    plannedSegs.forEach((s, idx) => {
      const k1 = s.net + "@" + ptKey(s.x1, s.y1);
      const k2 = s.net + "@" + ptKey(s.x2, s.y2);
      if (!ptSegs.has(k1)) ptSegs.set(k1, []);
      if (!ptSegs.has(k2)) ptSegs.set(k2, []);
      ptSegs.get(k1).push(idx);
      ptSegs.get(k2).push(idx);
    });
    const emitLabelIdx = new Set();
    const visited = new Uint8Array(plannedSegs.length);
    for (let i = 0; i < plannedSegs.length; i++) {
      if (visited[i]) continue;
      const comp = [];
      const queue = [i];
      visited[i] = 1;
      let hasFlag = false;
      let hasConn = false;
      let forceLabel = false;
      while (queue.length) {
        const cur = queue.shift();
        comp.push(cur);
        const s = plannedSegs[cur];
        if (!s.isRail) hasConn = true;
        if (s.isRail && s.wantNetLabel) forceLabel = true;
        const k1 = s.net + "@" + ptKey(s.x1, s.y1);
        const k2 = s.net + "@" + ptKey(s.x2, s.y2);
        if (flaggedPts.has(k1) || flaggedPts.has(k2)) hasFlag = true;
        for (const k of [k1, k2]) {
          for (const nb of ptSegs.get(k) || []) {
            if (!visited[nb]) { visited[nb] = 1; queue.push(nb); }
          }
        }
      }
      if ((!hasFlag && hasConn) || forceLabel || globalShowWireNet) {
        let bestIdx = comp[0];
        for (const cIdx of comp) {
          if (plannedSegs[cIdx].len > plannedSegs[bestIdx].len) bestIdx = cIdx;
        }
        emitLabelIdx.add(bestIdx);
      }
    }

    let createdWires = 0, createdFlags = 0, createdPorts = 0;
    for (let i = 0; i < plannedSegs.length; i++) {
      const s = plannedSegs[i];
      if (emitLabelIdx.has(i)) await r.sch_PrimitiveWire.create([s.x1, s.y1, s.x2, s.y2], s.net);
      else await r.sch_PrimitiveWire.create([s.x1, s.y1, s.x2, s.y2]);
      createdWires++;
    }
    for (const pf of plannedFlags) {
      if (pf.flag.type === "Port") {
        await r.sch_PrimitiveComponent.createNetPort(pf.flag.direction || "BI", pf.net, pf.fx, pf.fy, pf.frot, pf.fmir);
        createdPorts++;
      } else {
        await r.sch_PrimitiveComponent.createNetFlag(pf.flag.type, pf.net, pf.fx, pf.fy, pf.frot, pf.fmir);
        createdFlags++;
      }
    }

    return {
      __ok: true,
      result: {
        createdWires,
        createdFlags,
        createdPorts,
        railCount: ${JSON.stringify(rails.length)},
        connectionCount: ${JSON.stringify(connections.length)},
      }
    };
  }`;
  return text(unwrap(await cdpEval(src, "sch")));
});

server.registerTool("sch_draw_section", {
  title: "Draw schematic section boxes and titles",
  description: "Draw framed module boxes and title labels on the active schematic using sch_PrimitiveRectangle and sch_PrimitiveText. Coordinates use EasyEDA schematic Y-up space (x1 < x2, y1 < y2).",
  inputSchema: {
    sections: z.array(z.object({
      title: z.string(),
      x1: z.number(),
      y1: z.number(),
      x2: z.number(),
      y2: z.number(),
      strokeColor: z.string().optional(),
      fillColor: z.string().optional(),
      strokeWidth: z.number().optional(),
      strokeStyle: z.number().optional().describe("0=solid, 1=dashed (default 1)"),
      cornerRadius: z.number().optional(),
      fontSize: z.number().optional(),
      titleColor: z.string().optional(),
    })),
    clearExisting: z.boolean().optional().describe("Delete existing sch_PrimitiveRectangle and sch_PrimitiveText primitives first"),
  },
}, async ({ sections, clearExisting = false }) => {
  const src = `async () => {
    const r = window._EXTAPI_ROOT_;
    if (!r) return { __error: "no _EXTAPI_ROOT_" };
    if (${JSON.stringify(clearExisting)}) {
      for (const rect of ((await r.sch_PrimitiveRectangle.getAll().catch(() => [])) || [])) {
        if (rect?.primitiveId) await r.sch_PrimitiveRectangle.delete(rect.primitiveId).catch(() => {});
      }
      for (const txt of ((await r.sch_PrimitiveText.getAll().catch(() => [])) || [])) {
        if (txt?.primitiveId) await r.sch_PrimitiveText.delete(txt.primitiveId).catch(() => {});
      }
    }
    const created = [];
    for (const s of ${JSON.stringify(sections)}) {
      const minX = Math.min(s.x1, s.x2), maxX = Math.max(s.x1, s.x2);
      const minY = Math.min(s.y1, s.y2), maxY = Math.max(s.y1, s.y2);
      const w = maxX - minX, h = maxY - minY;
      const strokeColor = s.strokeColor || "#4A78A8";
      const fillColor = s.fillColor ?? "none";
      const strokeWidth = s.strokeWidth ?? 1;
      const strokeStyle = s.strokeStyle ?? 1;
      const rx = s.cornerRadius ?? 8;
      // sch_PrimitiveRectangle.create(x, yTop, width, height, rx, rotation, strokeColor, fillColor, strokeWidth, strokeStyle)
      let rectRes = null;
      try {
        rectRes = await r.sch_PrimitiveRectangle.create(minX, maxY, w, h, rx, 0, strokeColor, fillColor, strokeWidth, strokeStyle);
      } catch (e) {
        // Retry with null fillColor if string 'none' rejected
        rectRes = await r.sch_PrimitiveRectangle.create(minX, maxY, w, h, rx, 0, strokeColor, null, strokeWidth, strokeStyle);
      }
      const fontSize = s.fontSize ?? 26;
      const titleColor = s.titleColor || strokeColor;
      const txtRes = await r.sch_PrimitiveText.create(minX + 18, maxY - 30, s.title, 0, titleColor, null, fontSize, true, false, false, 0);
      created.push({ title: s.title, rectId: rectRes?.primitiveId || null, textId: txtRes?.primitiveId || null });
    }
    return { __ok: true, result: { count: created.length, created } };
  }`;
  return text(unwrap(await cdpEval(src, "sch")));
});

// Verify
server.registerTool("sch_run_drc", {
  title: "Run schematic DRC",
  description: "sch_Drc.check(strict, false, verbose). Defaults strict=false, verbose=true so detailed rule violations/warnings return directly over MCP.",
  inputSchema: {
    strict: z.boolean().optional(),
    verbose: z.boolean().optional(),
  },
}, async ({ strict, verbose } = {}) => {
  const s = strict ?? false;
  const v = verbose !== false;
  const raw = unwrap(await edaCall("sch_Drc", "check", [s, false, v]));
  if (Array.isArray(raw)) {
    const grouped = new Map();
    let errorCount = 0, warnCount = 0;
    for (const item of raw) {
      const rule = item.rule || "UNKNOWN";
      const type = item.type || "warn";
      const prims = Array.isArray(item.primitives) ? item.primitives : [];
      if (type === "error") errorCount += prims.length;
      else warnCount += prims.length;
      const gk = `${rule}::${type}`;
      if (!grouped.has(gk)) grouped.set(gk, { rule, type, count: 0, samples: [] });
      const g = grouped.get(gk);
      g.count += prims.length;
      for (const p of prims) {
        if (g.samples.length < 5) g.samples.push(p);
      }
    }
    return text({ passed: errorCount === 0, strict: s, errorCount, warnCount, rules: [...grouped.values()] });
  }
  return text({ passed: raw === true, strict: s, raw });
});

const updateSchematicToPcb = makeSchematicUpdater({
  evalFn: cdpEval, openDocumentWait, pageJobs: { pollPageJob, pageJobPending, runPageJob }, sleep,
  onPcbOpened: uuid => { lastPcb = uuid; },
});
server.registerTool("sch_update_to_pcb", {
  title: "Update schematic changes to an exact PCB",
  description: "Resolve the PCB paired with the active schematic/PCB, or validate explicit projectUuid and pcbUuid. " +
    "Reject a source from another board. Save the active source schematic when present, open the exact PCB, verify " +
    "its identity before importChanges, Apply Changes confirmation and save, then return pad/net summary. " +
    "When the PCB is already active, the board's previously saved schematic is used. Pending calls join the same " +
    "page job; inspect the editor before repeating a call whose outcome is uncertain.",
  inputSchema: {
    projectUuid: z.string().optional().describe("expected project UUID; mismatch stops before any save/import"),
    pcbUuid: z.string().optional().describe("exact target PCB UUID, recommended in projects with several boards"),
    autoConfirm: z.boolean().optional(),
    waitMs: z.number().min(0).optional().describe("after import, wait up to this long for pad count to settle (default 3500 ms)"),
    openTimeoutMs: z.number().positive().optional().describe("wait budget for opening the PCB and again for importChanges (default 45000 ms each)"),
  },
}, async args => text(await updateSchematicToPcb(args)));

server.registerTool("pcb_net_summary", { title: "PCB net summary (connectivity ground-truth)", description: "Opens the project's PCB, then counts pads per net via pcb_PrimitivePad.getAll(). Best way to verify schematic connectivity after 'update to PCB'.", inputSchema: {} },
  async () => {
    const pcbUuid = await currentPcbUuid();
    if (pcbUuid) {
      await openDocumentWait(pcbUuid, { context: "pcb_net_summary: " });
      lastPcb = pcbUuid;
      await sleep(700);
    }
    const src = `async () => { const r=window._EXTAPI_ROOT_; try {
      const pads=await r.pcb_PrimitivePad.getAll(); const a=Array.isArray(pads)?pads:[]; const cnt={}; let un=0;
      for(const p of a){ if(p.net) cnt[p.net]=(cnt[p.net]||0)+1; else un++; }
      return {__ok:true,result:{pcbUuid:${JSON.stringify(pcbUuid)}, nets:Object.keys(cnt).length, padsByNet:cnt, totalPads:a.length, unconnectedPads:un}};
    } catch(e){ return {__error:e.name+": "+e.message}; } }`;
    return text(unwrap(await cdpEval(src)));
  }
);

// Reconstruct the schematic netlist from primitives — the reliable replacement for the broken
// sch_Netlist.getNetlist (that RPC hangs indefinitely in this CDP context, and sch_Net.getAllNets
// returns []). Connectivity data actually lives on the primitives: every wire carries .net + a
// polyline, every net label/port/flag is a component with .net + a coordinate, and pins expose
// coordinates. We union-find coincident coordinates (same rounded coord == same node, so touching
// pins/wires/labels bond automatically), union each wire's own vertices, tag groups with the net
// names from wires/labels, then merge same-named nets globally (EasyEDA's rule). Read-only, fast,
// no PCB import needed. Operates on the ACTIVE schematic page.
server.registerTool("sch_build_netlist", {
  title: "Build schematic netlist from primitives (replaces broken getNetlist)",
  description: "Reconstruct schematic connectivity from wires, flags and pins. floatingPins retains all unnamed singleton pins. ncPins are intentionally isolated, unresolvedPins have no NC mark, ncConflicts have an NC mark plus a wire or a connection. includePins=false omits lists.",
  inputSchema: { includePins: z.boolean().optional().describe("include full pin lists (default true); false = counts only") },
},
  async ({ includePins }) => {
    const withPins = includePins !== false;
    const src = `async () => { const r=window._EXTAPI_ROOT_; if(!r) return {__error:"no _EXTAPI_ROOT_ (open an EasyEDA schematic)"}; try {
      const round=(v)=>Math.round(v*100)/100, key=(x,y)=>round(x)+","+round(y);
      const parent={};
      const makeSet=(a)=>{ if(!(a in parent)) parent[a]=a; };
      const find=(a)=>{ while(parent[a]!==a){ parent[a]=parent[parent[a]]; a=parent[a]; } return a; };
      const union=(a,b)=>{ makeSet(a); makeSet(b); parent[find(a)]=find(b); };
      const W=await r.sch_PrimitiveWire.getAll();
      const C=await r.sch_PrimitiveComponent.getAll();
      if(!Array.isArray(W) || !Array.isArray(C)) throw new Error("Unreadable schematic primitives");
      const wireNetAt=[], wirePoints=new Set();
      for(const w of W){
        const raw=w.line ?? w.getState_Line?.(), net=w.net ?? w.getState_Net?.();
        if (!Array.isArray(raw) || !raw.length) throw new Error("Missing wire geometry");
        for (const line of Array.isArray(raw[0]) ? raw : [raw]) {
          if (line.length < 4 || line.length % 2 || !line.every(Number.isFinite)) throw new Error("Invalid wire polyline");
          const start=key(line[0],line[1]);
          for(let i=0;i<line.length;i+=2) {
            const k=key(line[i],line[i+1]);
            wirePoints.add(k);
            union(start,k);
          }
          if(net) wireNetAt.push({k:start, net});
        }
      }
      const pinsAt=[], labelAt=[];
      for(const c of C){
        if(c.componentType==='part'){
          const pins=await r.sch_PrimitiveComponent.getAllPinsByPrimitiveId(c.primitiveId);
          if(!Array.isArray(pins)) throw new Error("Cannot read pins for " + c.designator);
          for(const p of pins) {
            const k=key(p.x,p.y);
            makeSet(k);
            pinsAt.push({k, nc:Boolean(p.noConnected ?? p.getState_NoConnected?.()), pin:(c.designator||'?')+'.'+(p.pinNumber??p.number)});
          }
        }
        else if(c.net){ const k=key(c.x,c.y); makeSet(k); labelAt.push({k,net:c.net}); }
      }
      const groupNet={};
      const addNet=(k,net)=>{ const rt=find(k); (groupNet[rt]=groupNet[rt]||[]).push(net); };
      for(const w of wireNetAt) addNet(w.k,w.net);
      for(const l of labelAt) addNet(l.k,l.net);
      const netPins=Object.create(null), unnamedByRoot={};
      for(const it of pinsAt){ const rt=find(it.k); const nets=groupNet[rt]; if(nets && nets.length){ for(const n of new Set(nets)) (netPins[n]=netPins[n]||new Set()).add(it.pin); } else { (unnamedByRoot[rt]=unnamedByRoot[rt]||new Set()).add(it.pin); } }
      const nets=Object.create(null); for(const n of Object.keys(netPins)) nets[n]=[...netPins[n]].sort();
      const localNets=[], floatingPins=[];
      for(const rt of Object.keys(unnamedByRoot)){ const arr=[...unnamedByRoot[rt]].sort(); if(arr.length>=2) localNets.push(arr); else floatingPins.push(arr[0]); }
      const netNames=Object.keys(nets).sort((a,b)=>nets[b].length-nets[a].length);
      const byNet=Object.create(null); for(const n of netNames) byNet[n]= ${withPins} ? nets[n] : nets[n].length;
      const summary={ nets:netNames.length, pinsTotal:pinsAt.length, wires:W.length, netLabels:labelAt.length, localNets:localNets.length, floatingPins:floatingPins.length };
      const result={ summary, nets:byNet, localNets: ${withPins} ? localNets : localNets.map(a=>a.length) };
      const groups = (${classifyNoConnect.toString()})(pinsAt, find, wirePoints, floatingPins);
      for (const [name, list] of Object.entries({floatingPins, ...groups})) {
        summary[name]=list.length;
        if (${withPins}) result[name]=list.sort();
      }
      if(pinsAt.length===0 && W.length===0) result.hint="no schematic primitives found — open the schematic page first (active doc may be a PCB)";
      return {__ok:true, result};
    } catch(e){ return {__error:(e&&e.name?e.name+": ":"")+(e&&e.message?e.message:String(e))}; } }`;
    return text(unwrap(await cdpEval(src, "sch")));
  }
);

// ---------- Inventory tools (prefer parts I already own when designing) ----------
server.registerTool("inventory_check", {
  title: "Check if an LCSC part is in my inventory",
  description: "Look up an LCSC code in my owned-parts inventory (synced from szlcsc orders). Returns owned qty + which shipment boxes (SO order codes) contain it. Use BEFORE choosing a part, to prefer what I already have.",
  inputSchema: { lcsc: z.string().describe("LCSC code, e.g. C56742") },
}, async ({ lcsc }) => {
  const inv = loadInventory();
  if (inv.__error) return text(inv);
  const e = inv[lcsc] || inv[lcsc?.toUpperCase()];
  return text(e ? { owned: true, ...invEntrySummary(e) } : { owned: false, lcsc });
});

server.registerTool("inventory_search", {
  title: "Search my owned parts",
  description: "Fuzzy-search the owned-parts inventory by space-separated terms matched (AND) with value/unit normalization (e.g. '0603 22R' matches 22Ω, '0603 100nF' matches 0.1uF/104, 'LDO 3.3', 'USB-C'). Returns owned candidates with qty + boxes.",
  inputSchema: { query: z.string(), limit: z.number().optional() },
}, async ({ query, limit }) => {
  const inv = loadInventory();
  if (inv.__error) return text(inv);
  const terms = String(query).toUpperCase().split(/\s+/).filter(Boolean);
  const hits = Object.values(inv).filter(e => {
    const hay = `${e.lcsc} ${e.model} ${e.category} ${e.package} ${e.brand} ${e.desc}`.toUpperCase();
    return terms.every(t => matchesInvTerm(hay, t));
  }).sort((a, b) => b.total_qty - a.total_qty).slice(0, limit || 20).map(invEntrySummary);
  return text({ matched: hits.length, results: hits });
});

server.registerTool("inventory_sync", {
  title: "Sync LCSC order history into owned-parts inventory",
  description: "Legacy static-cookie synchronizer using cookies.json. reprocessOnly rebuilds the saved order archive offline. For a shared signed-in shop tab prefer inventory_refresh_from_chrome. Legacy synchronization clears the MCP cache and returns inventory counts.",
  inputSchema: { reprocessOnly: z.boolean().optional() },
}, async ({ reprocessOnly } = {}) => {
  const py = process.env.PYTHON || "python";
  const args = [SYNC_SCRIPT_PATH, ...(reprocessOnly ? ["--reprocess"] : [])];
  const p = spawnSync(py, args, {
    encoding: "utf-8",
    timeout: 120000,
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  });
  _invCache = { mtime: 0, data: null };
  const inv = loadInventory();
  const vals = inv.__error ? [] : Object.values(inv);
  const totalPcs = vals.reduce((s, e) => s + (e.total_qty || 0), 0);
  const out = ((p.stdout || "") + "\n" + (p.stderr || "")).trim();
  const tail = out.split(/\r?\n/).slice(-8).join("\n");
  return text({ ok: p.status === 0, exitCode: p.status, uniqueKinds: vals.length, totalPcs, stdoutTail: tail, error: inv.__error || undefined });
});

registerInventoryRefresh(server, {
  inventoryPath: INVENTORY_PATH, samplePath: SAMPLE_INV_JSON,
  invalidate: () => { _invCache = { mtime: 0, data: null }; },
});

server.registerTool("pcb_setup_board", {
  title: "Configure PCB layers, board outline, net classes, and differential pairs",
  description: "Configure copper layer count (2, 4, 6...), draw/replace Board Outline (Layer 11) in mm (centered or bottom-left origin, optional corner radius), create/update DRC net classes and differential pairs, and save the active PCB. " +
    "On 4+ layers, layers or costTarget also merges multilayer routing limits into recognized factory rules. Preview first with previewLayerRules. " +
    "Set costTarget 'jlc_free' for a prototype unless the user accepts extra fab charges.",
  inputSchema: {
    widthMm: z.number().optional(),
    heightMm: z.number().optional(),
    cornerRadiusMm: z.number().optional(),
    origin: z.enum(["center", "bottom_left"]).optional(),
    layers: z.number().int().min(1).optional(),
    netClasses: z.array(z.object({
      name: z.string().min(1),
      nets: z.array(z.string().min(1)),
      color: netClassColor.optional(),
    })).optional(),
    diffPairs: z.array(z.object({
      name: z.string(),
      pos: z.string(),
      neg: z.string(),
    })).optional(),
    rulePreset: z.string().optional().describe("On 4+ layers, 'JLCPCB Capability(Multiple Layers Board)' opts custom rules into the conservative routing merge. Other presets are cloned only with diffPairLenToleranceMm."),
    previewLayerRules: z.boolean().optional().describe("Read-only preview of layer rules for the requested or current layer count. Does not change or save the PCB."),
    viaMinimumMm: z.object({
      holeMm: z.number().finite().positive(), outerMm: z.number().finite().positive(),
    }).optional().describe("Optional stricter via minimum/default for costTarget='jlc_free', in mm. Preserve the prototype floor and ring allowance. For 12/24 mil use 0.3048/0.6096. Preview first. Does not resize existing vias."),
    ruleName: z.string().optional().describe("Custom DRC rule configuration name when updating DRC parameters (default 'Custom-MCP-DRC')."),
    diffPairLenToleranceMm: z.number().optional().describe("Update active DRC differential pair length tolerance max (mm), e.g. 60 for CAN-FD / USB-FS."),
    costTarget: z.enum(["jlc_free"]).optional().describe("Design for JLCPCB free prototyping: refuse a size or layer count outside the free range, and raise the DRC via " +
      `minimum / default to ${FREE_TIER.limits.holeMm.min}/${FREE_TIER.limits.viaOuterMm.min} mm (never loosens; existing smaller vias become DRC errors). Read back before saving.`),
    paidProcessApproval,
    save: z.boolean().optional(),
  },
}, async ({ paidProcessApproval: approval, ...cfg }) => {
  const limits = FREE_TIER.limits;
  if (cfg.viaMinimumMm) {
    const { holeMm, outerMm } = cfg.viaMinimumMm;
    if (!cfg.costTarget || (cfg.rulePreset && cfg.rulePreset !== MULTI_PRESET))
      throw new Error("viaMinimumMm requires costTarget='jlc_free' and cannot be combined with a replacement rule preset");
    if (holeMm < limits.holeMm.min || outerMm < limits.viaOuterMm.min ||
        outerMm - holeMm + 1e-9 < limits.viaOuterMm.min - limits.holeMm.min)
      throw new Error("viaMinimumMm must preserve the prototype minima and outer-minus-hole allowance");
  }
  if (cfg.costTarget) {
    const over = [["widthMm", cfg.widthMm], ["heightMm", cfg.heightMm]].filter(([, v]) => v !== undefined && (v < limits.sideMm.min || v > limits.sideMm.max))
      .map(([k, v]) => `${k} ${v} (free: ${limits.sideMm.min}-${limits.sideMm.max})`);
    if (cfg.layers > limits.copperLayers.max) over.push(`layers ${cfg.layers} (free: up to ${limits.copperLayers.max})`);
    if (over.length) throw new Error("Nothing changed: outside the JLCPCB free range: " + over.join(", ") + ". Ask the user before dropping costTarget.");
  }
  if (cfg.rulePreset && cfg.rulePreset !== MULTI_PRESET && !cfg.previewLayerRules &&
      cfg.diffPairLenToleranceMm !== undefined && !cfg.costTarget && !approval?.trim()) {
    // The preset replaces the whole rule set, including its via sizes.
    const want = viaMinimaMm(await edaCall("pcb_Drc", "getRuleConfiguration", [cfg.rulePreset]).then(unwrap).catch(() => null));
    const have = want && viaMinimaMm(unwrap(await edaCall("pcb_Drc", "getCurrentRuleConfiguration")));
    if (crossesFreeLine(want, have)) throw new Error(chargeBlockMessage(want, have));
  }
  if (cfg.netClasses) {
    if (new Set(cfg.netClasses.map(c => c.name)).size !== cfg.netClasses.length) throw new Error("Duplicate net class name");
    cfg.netClasses = cfg.netClasses.map(c => ({ ...c, nets: [...new Set(c.nets)], color: normalizeColor(c.color) }));
  }
  const src = `async () => {
    const r = window._EXTAPI_ROOT_;
    if (!r) return { __error: "no _EXTAPI_ROOT_" };
    const cfg = ${JSON.stringify(cfg)};
    const out = {};
    try {
      let verifyClasses;
      const multi = ${JSON.stringify(MULTI_PRESET)};
      const target = { ...await r.dmt_SelectControl.getCurrentDocumentInfo() };
      const guard = async () => {
        const current = await r.dmt_SelectControl.getCurrentDocumentInfo();
        if (!target?.uuid || !target.parentProjectUuid || target.documentType !== 3 || current?.documentType !== 3 ||
            current.uuid !== target.uuid || current.parentProjectUuid !== target.parentProjectUuid)
          throw new Error("Active PCB changed during board setup");
      };
      const currentLayers = await r.pcb_Layer.getTheNumberOfCopperLayers();
      const layers = cfg.layers ?? currentLayers;
      if (!Number.isInteger(layers) || layers < 1 || (layers > 1 && layers % 2)) throw new Error("Invalid copper layer count");
      if (cfg.costTarget && layers > ${limits.copperLayers.max}) throw new Error("Outside the JLCPCB free layer range");
      if (cfg.rulePreset === multi && layers < 4) throw new Error("Multilayer rules require at least four copper layers");
      const auto = layers >= 4 && (!cfg.rulePreset || cfg.rulePreset === multi) &&
        (cfg.previewLayerRules || cfg.layers !== undefined || cfg.costTarget || cfg.rulePreset === multi);
      const readRules = async () => {
        const live = await r.pcb_Drc.getCurrentRuleConfiguration();
        return live?.config ?? live;
      };
      const coverage = ${layerCoverage}, verifyRules = ${verifyLayerRules};
      const hole = cfg.viaMinimumMm?.holeMm ?? ${limits.holeMm.min};
      const outer = cfg.viaMinimumMm?.outerMm ?? ${limits.viaOuterMm.min}, minima = ${viaMinimaMm};
      const prepareVias = root => ({
        target: cfg.costTarget, requestedMm: {holeMm: hole, outerMm: outer},
        viaRuleBeforeMm: minima(root), changedValues: (${raiseViaRules})(root, hole, outer,
          cfg.viaMinimumMm ? ${limits.viaOuterMm.min - limits.holeMm.min} : 0)
      });
      const plan = auto ? await (${layerRules})(r.pcb_Drc, layers, multi, cfg.rulePreset === multi) : null;
      if (plan) {
        out.layerRules = plan.report;
        out.layerRules.coverage = coverage(plan.original ?? await readRules(), layers);
        if (cfg.costTarget && plan.config) out.costTarget = prepareVias(plan.config);
      }
      await guard();
      if (cfg.previewLayerRules) {
        out.layerRules ??= { layers, mode: "not_applicable" };
        if (cfg.costTarget && !out.costTarget) out.costTarget = prepareVias(JSON.parse(JSON.stringify(await readRules())));
        await guard();
        return { __ok: true, result: { ...out, preview: true, copperLayers: currentLayers } };
      }
      if (cfg.layers !== undefined && currentLayers !== layers) {
        out.setCopperLayersOk = await r.pcb_Layer.setTheNumberOfCopperLayers(layers);
      }
      out.copperLayers = await r.pcb_Layer.getTheNumberOfCopperLayers();
      if (out.copperLayers !== layers || out.setCopperLayersOk === false)
        throw new Error("Copper layer change failed. Inspect the PCB before retrying.");
      if (plan?.config) {
        if (plan.report.mode === "merge" || out.costTarget?.changedValues) {
          const live = await readRules();
          if (JSON.stringify(plan.original) !== JSON.stringify(live) ||
              await r.pcb_Drc.getCurrentRuleConfigurationName() !== plan.report.active)
            throw new Error("PCB rules changed during setup. Preview the active rules before retrying.");
          await guard();
          if (!await r.pcb_Drc.overwriteCurrentRuleConfiguration(plan.config))
            throw new Error("Multilayer rule update rejected. Inspect the PCB before retrying.");
          if (out.costTarget?.changedValues && cfg.ruleName) {
            await guard();
            await r.pcb_Drc.saveRuleConfiguration(plan.config, cfg.ruleName, true);
          }
        }
        verifyRules(plan.config, await readRules(), true);
        out.layerRules.verified = true;
      }
      await guard();

      if (cfg.widthMm && cfg.heightMm) {
        const MM2MIL = 39.37007874;
        const w = +(cfg.widthMm * MM2MIL).toFixed(2);
        const h = +(cfg.heightMm * MM2MIL).toFixed(2);
        const cr = +((cfg.cornerRadiusMm || 0) * MM2MIL).toFixed(2);
        const x0 = cfg.origin === "bottom_left" ? 0 : +(-w / 2).toFixed(2);
        const y0 = cfg.origin === "bottom_left" ? 0 : +(-h / 2).toFixed(2);
        const x1 = +(x0 + w).toFixed(2);
        const y1 = +(y0 + h).toFixed(2);

        const delLayer11 = async (ns) => {
          if (!r[ns]?.getAll || !r[ns]?.delete) return 0;
          const all = (await r[ns].getAll().catch(() => [])) || [];
          const ids = all
            .filter(p => p && (p.getState_Layer?.() ?? p.layerId ?? p.layer) === 11)
            .map(p => p.getState_PrimitiveId?.() ?? p.primitiveId)
            .filter(Boolean);
          if (ids.length) {
            await guard();
            await r[ns].delete(ids);
          }
          return ids.length;
        };
        const removed = (await delLayer11("pcb_PrimitiveLine")) + (await delLayer11("pcb_PrimitivePolyline")) + (await delLayer11("pcb_PrimitiveArc"));

        let createdOutline = null;
        if (r.pcb_PrimitivePolyline?.create && r.pcb_MathPolygon?.createPolygon) {
          // If cornerRadiusMm > 0, generate an 8-point chamfered closed loop (clean & 100% Specctra DSN compatible); else 4-point rectangle.
          const pts = cr > 0
            ? [
                x0 + cr, y0, "L",
                x1 - cr, y0, x1, y0 + cr,
                x1, y1 - cr, x1 - cr, y1,
                x0 + cr, y1, x0, y1 - cr,
                x0, y0 + cr, x0 + cr, y0,
              ]
            : [x0, y0, "L", x0, y1, x1, y1, x1, y0, x0, y0];
          const poly = r.pcb_MathPolygon.createPolygon(pts);
          await guard();
          const res = await r.pcb_PrimitivePolyline.create(undefined, 11, poly, 10, false);
          createdOutline = {
            kind: cr > 0 ? "chamfered_polyline" : "rect_polyline",
            id: res?.getState_PrimitiveId?.() ?? res?.primitiveId ?? !!res,
          };
        }
        out.outline = { widthMm: cfg.widthMm, heightMm: cfg.heightMm, cornerRadiusMm: cfg.cornerRadiusMm || 0, x0, y0, x1, y1, removedPrev: removed, createdOutline };
      }

      if (cfg.netClasses?.length) {
        verifyClasses = await (${setupNetClasses.toString()})(r.pcb_Drc, cfg.netClasses, guard);
        Object.assign(out, await verifyClasses());
        if (!out.netClassesVerified) {
          out.saved = false;
          out.error = "Net class setup failed. Inspect readback before saving or retrying.";
          return { __ok: true, result: out };
        }
      }

      if (Array.isArray(cfg.diffPairs)) {
        const existingDP = (await r.pcb_Drc.getAllDifferentialPairs().catch(() => [])) || [];
        const dpNames = new Set(existingDP.map(d => d.differentialPairName || d.name || d).filter(Boolean));
        out.diffPairs = [];
        for (const dp of cfg.diffPairs) {
          await guard();
          try {
            if (!dpNames.has(dp.name)) {
              const res = await r.pcb_Drc.createDifferentialPair(dp.name, dp.pos, dp.neg);
              dpNames.add(dp.name);
              out.diffPairs.push({ name: dp.name, action: "created", res });
            } else {
              out.diffPairs.push({ name: dp.name, action: "exists" });
            }
          } catch (e) {
            out.diffPairs.push({ name: dp.name, error: e?.message || String(e) });
          }
        }
      }

      if (cfg.diffPairLenToleranceMm !== undefined) {
        let baseCfg = null;
        if (cfg.rulePreset && cfg.rulePreset !== multi) {
          const preset = await r.pcb_Drc.getRuleConfiguration(cfg.rulePreset).catch(() => null);
          const pForm = (preset?.config || preset)?.Physics?.["Differential Pair"]?.differentialPair?.form;
          if (pForm?.strokeWidthTables && pForm?.diffPairSpacingTables) {
            baseCfg = preset;
          }
        }
        if (!baseCfg) {
          baseCfg = await r.pcb_Drc.getCurrentRuleConfiguration();
        }
        const rootCfg = baseCfg?.config ? baseCfg.config : baseCfg;
        const dpForm = rootCfg?.Physics?.["Differential Pair"]?.differentialPair?.form;
        if (!dpForm) throw new Error("Differential Pair rule form not found in DRC config");
        dpForm.differentailPairLenTolerMax = cfg.diffPairLenToleranceMm;
        dpForm.toleranceUnit = "mm";
        await guard();
        const ovw = await r.pcb_Drc.overwriteCurrentRuleConfiguration(rootCfg).catch(() => false);
        if (cfg.ruleName) await guard();
        const savedRule = cfg.ruleName
          ? await r.pcb_Drc.saveRuleConfiguration(rootCfg, cfg.ruleName, true).catch(() => false)
          : false;
        const liveName = await r.pcb_Drc.getCurrentRuleConfigurationName().catch(() => null);
        const liveCfg = await r.pcb_Drc.getCurrentRuleConfiguration().catch(() => null);
        const liveTol = (liveCfg?.config || liveCfg)?.Physics?.["Differential Pair"]?.differentialPair?.form?.differentailPairLenTolerMax ?? null;
        out.diffPairLenToleranceUpdated = typeof liveTol === "number" && Math.abs(liveTol - cfg.diffPairLenToleranceMm) < 1e-3;
        out.overwriteRule = ovw;
        out.savedRule = savedRule;
        out.currentRuleName = liveName;
        out.diffPairLenToleranceMm = liveTol;
      }

      if (cfg.costTarget) {
        if (!out.costTarget) {
          const root = await readRules();
          out.costTarget = prepareVias(root);
          if (out.costTarget.changedValues) {
            await guard();
            await r.pcb_Drc.overwriteCurrentRuleConfiguration(root);
            if (cfg.ruleName) {
              await guard();
              await r.pcb_Drc.saveRuleConfiguration(root, cfg.ruleName, true);
            }
          }
        }
        const after = minima(await r.pcb_Drc.getCurrentRuleConfiguration());
        out.costTarget.viaRuleMm = after;
        if (!after || after.holeMm < hole - 0.001 || after.outerMm < outer - 0.001)
          throw new Error("The editor did not take the free via rule (reads back " + JSON.stringify(after) + "). PCB not saved.");
      }

      if (!verifyClasses) out.allNetClasses = await r.pcb_Drc.getAllNetClasses().catch(() => null);
      out.allDiffPairs = await r.pcb_Drc.getAllDifferentialPairs().catch(() => null);
      if (plan) {
        await guard();
        const finalRules = await readRules();
        if (plan.config) verifyRules(plan.config, finalRules);
        out.layerRules.coverage = coverage(finalRules, layers);
        out.layerRules.current = await r.pcb_Drc.getCurrentRuleConfigurationName();
        if (await r.pcb_Layer.getTheNumberOfCopperLayers() !== layers)
          throw new Error("Copper layer count changed during setup. Inspect the PCB before retrying.");
        await guard();
      }
      if (cfg.save !== false) {
        await guard();
        out.saved = (await r.pcb_Document.save()) === true;
        if (verifyClasses) Object.assign(out, await verifyClasses());
        if (!out.saved) out.error = "PCB save failed. Check the editor before retrying.";
        else if (out.netClassesVerified === false) out.error = "Net classes differ after saving. Check the saved PCB.";
      }
      return { __ok: true, result: out };
    } catch (e) {
      return { __error: (e?.name ? e.name + ": " : "") + (e?.message || String(e)) };
    }
  }`;
  const result = unwrap(await cdpEval(src, "pcb"));
  return { ...text(result), ...(result?.error ? { isError: true } : {}) };
});

server.registerTool("inventory_check_bom", {
  title: "Annotate a BOM (LCSC list) with what I own",
  description: "Given a list of LCSC codes, mark each as owned/not and show owned qty + boxes. Use to see how much of a board's BOM I can build from stock and where the parts are.",
  inputSchema: { lcscList: z.array(z.string()) },
}, async ({ lcscList }) => {
  const inv = loadInventory();
  if (inv.__error) return text(inv);
  let ownedKinds = 0;
  const rows = lcscList.map(code => {
    const e = inv[code] || inv[code?.toUpperCase()];
    if (e) ownedKinds++;
    return e ? { lcsc: code, owned: true, owned_qty: e.total_qty, model: e.model, package: e.package,
      boxes: (e.boxes||[]).map(b => `${b.order}x${b.qty}`) } : { lcsc: code, owned: false };
  });
  return text({ total: lcscList.length, owned: ownedKinds, not_owned: lcscList.length - ownedKinds, rows });
});

// ---------- pcb-flow: engine-driven placement / routing (see pcb-flow/flow.mjs) ----------
// Coarse steps instead of primitive-by-primitive drawing: the SA placer and the autorouter solve geometry,
// the editor only receives finished results. Each step works in `workDir` (must hold floorplan.json).
const flow = makeFlow({ evalFn: (src) => cdpEval(src), cdpSend: async (m, p) => send(await getConn(), m, p), openDocumentWait });
const workDir = z.string().describe("board work directory holding floorplan.json (written with defaults from the board outline if missing); outputs go to <workDir>/work/");
const flowTool = (name, title, description, inputSchema, fn) =>
  server.registerTool(name, { title, description, inputSchema }, async (a) => {
    try { return text(await fn(a)); } catch (e) { return text({ error: e.message }); }
  });

flowTool("pcb_flow_read_board", "Snapshot PCB components",
  "Write <workDir>/work/board.json: every component's designator, footprint, pose, bbox and pins (with nets). Open the PCB first.",
  { workDir }, ({ workDir }) => flow.readBoard(workDir));

flowTool("pcb_flow_place_optimize", "Optimise placement (simulated annealing)",
  "Re-read work/board.json from the PCB, then run the isolation-aware SA placer on it + floorplan.json for several seeds. Cost = HPWL + ratsnest crossings, " +
  "hard limits for overlap, board edge and domain side of the barrier. Writes work/candidates.json; returns top candidates' costs. Moves nothing in the editor. " +
  "If floorplan.json is missing, a default one is written from the board outline and returned as floorplanCreated; if board.json cannot be re-read, " +
  "the existing one is used and a warning says so (with either, the result is { floorplanCreated?, warning?, candidates }).",
  { workDir, seeds: z.number().optional(), iters: z.number().optional(), top: z.number().optional() },
  ({ workDir, ...o }) => flow.placeOptimize(workDir, o));

flowTool("pcb_flow_clear_routing", "Clear routing copper on an exact PCB",
  "Save the complete live PCB source, validate the project/PCB/design fingerprint, then remove top-level copper tracks/arcs/vias/fills/normal polylines. " +
  "Verify no selected source copper remains and all protected source bodies are unchanged. Preserve Regions, footprint primitives, outline and silk. " +
  "Pours stay unless removePours=true. Exact projectUuid/documentUuid may instead be supplied by floorplan.target. No automatic replay.",
  { workDir, projectUuid: z.string().optional(), documentUuid: z.string().optional(), removePours: z.boolean().optional() },
  ({ workDir, ...o }) => flow.clearRouting(workDir, o));

flowTool("pcb_flow_apply_placement", "Apply a placement candidate",
  "Back up the live PCB and clear source-verified routing copper/pours, then move components to candidate `seed` from work/candidates.json, and re-read work/board.json " +
  "so it holds the new placement (returned as board).",
  { workDir, seed: z.number() }, ({ workDir, seed }) => flow.applyPlacement(workDir, seed));

const engine = z.enum(["freerouting", "fastroute", "freerouting-cli"]).optional()
  .describe("autorouter: freerouting = Freerouting 2.6 native CLI (default, no Java), fastroute = Rust port (optional); " +
    "freerouting-cli is an old alias of freerouting. Default: floorplan.json \"router\", env PCB_FLOW_ROUTER, else freerouting. " +
    "The pinned release is downloaded from GitHub and SHA256-checked on first use (see pcb_flow_router_setup).");
const routeOpts = {
  passes: z.number().optional().describe("max autorouter passes (default 30)"),
  timeoutSec: z.number().optional().describe("time budget; the router stops and keeps its best result (default 150)"),
  optimize: z.boolean().optional().describe("run the optimizer within timeoutSec (default true); false = route only, ~1 min on RC4, deterministic"),
  engine,
  seeds: z.number().int().min(1).max(16).optional().describe("freerouting: try this many routing orders and keep the best (default 1). " +
    "Seeds run serially unless jobs is explicitly increased. autoroute/explore use free-router scores; route_dsn uses unrouted / violations / vias"),
  jobs: z.number().int().min(1).max(16).optional().describe("maximum concurrent router jobs (default 1)"),
  optimizerThreads: z.number().int().min(1).max(16).optional().describe("optimizer threads per router job (default 1); autorouting is single-threaded"),
  routerParams: z.record(z.union([z.string(), z.number(), z.boolean()])).optional().describe("extra Freerouting 2.6 settings, " +
    "passed as --router.<key>=<value>, e.g. {\"scoring.via_costs\": 50, \"autorouter.priority_net_classes\": \"USB_DP,USB_DM\"} " +
    "(dsn_prep gives every net its own class). Defaults: scoring.default_undesired_direction_trace_cost=1.25, automatic_neckdown=false; floorplan.json " +
    "\"router_params\" applies first"),
};

flowTool("pcb_flow_router_setup", "Install / check the autorouters",
  "Download (first use only) and verify the pinned autorouter release, then report version and path for each router. " +
  "Freerouting 2.6 native CLI is the default (installed by this call); fastroute only when engine='fastroute'. " +
  "Install dir: %LOCALAPPDATA%/easyeda-mcp/routers (Windows) or ~/.local/share/easyeda-mcp/routers; override a binary with " +
  "FREEROUTING_CLI / FASTROUTE. No editor needed. Other autoroute tools install on demand too, so calling this is optional.",
  { engine, download: z.boolean().optional().describe("false = only report, never download (default true)") },
  (o) => flow.routerSetup(o));

flowTool("pcb_flow_route_dsn", "Route a Specctra DSN file (no editor)",
  "Run the autorouter on any Specctra .dsn (EasyEDA, KiCad, ...) and write the .ses next to it (or to `ses`). " +
  "Returns unrouted connections, vias, raw clearance totals, verified added violations, importGate and DSN/SES-bound evidence with its file path. " +
  "Nonzero baselines require complete physical violation sets; raw count subtraction cannot pass the gate. " +
  "Declare power/ground pours as (plane ...) in the DSN, or they are routed as traces.",
  { dsn: z.string().describe("absolute path of the .dsn"), ses: z.string().optional().describe("output .ses path (default <dsn>.ses)"), ...routeOpts },
  (o) => flow.routeDsn(o));

flowTool("pcb_flow_import_routing", "Import a previously verified routing job",
  "Import the original job returned by pcb_flow_autoroute(doImport:false), without rerouting. Requires its original jobPath and jobSha256. " +
  "Revalidate the saved job, full source backup, original project/PCB/design fingerprint, DSN/SES hashes and physical violation difference. " +
  "A job with a frozen floorplan.route_validation policy also requires its reviewed validation sidecar and report hashes; endpoint lengths/types are recomputed before dispatch. " +
  "Preserves per-segment widths and pour definitions; refuses changed or incomplete jobs before editor mutation.",
  { jobPath: z.string().describe("the returned job.file"), jobSha256: z.string().regex(/^[a-f0-9]{64}$/).describe("the original returned job.sha256"),
    validationPath: z.string().min(1).optional().describe("immutable USB route-validation sidecar for a job that requires independent audits"),
    validationSha256: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("original reviewed sidecar SHA-256"),
    keepExisting: z.boolean().optional() },
  (o) => flow.importRouting(o));

flowTool("pcb_flow_autoroute", "Autoroute (Freerouting 2.6 / fastroute)",
  "Export Specctra DSN, inject floorplan net_rules, barrier keepout and the pours as planes (floorplan dsn_planes: solid | shared | off), " +
  "run the autorouter headless and import the SES with its per-segment widths preserved. " +
  "Returns unrouted count, vias, clearance violations; with seeds > 1 (or score=true) also the free-router quality score " +
  "(lower is better; same metrics as `free-router bench`) and every run. doImport=false keeps failed/unknown evidence as diagnostics with importGate, " +
  "and saves the original PCB source/fingerprint plus immutable routing artifacts in job.file/job.sha256 for pcb_flow_import_routing. " +
  "Physical clearance uses a complete input/output identity set difference bound to both artifact SHA-256 hashes; nonzero counts without proof block import. " +
  "An explicit floorplan.route_validation policy is frozen with board/schematic/rules/mapping inputs into the new job and blocks automatic import until independent audits are supplied. " +
  "Before importing, saves the full live PCB source + input DSN, checks the routing gate, and verifies the same project, PCB and unchanged content. " +
  "Importing first deletes source-verified free copper tracks/arcs/vias/fills/normal polylines and checks for residual copper and protected-record changes. " +
  "Pour definitions, Regions, footprint primitives, outline and silkscreen stay. " +
  "imported.cleared counts what was removed. Re-run pcb_flow_stitch / pcb_flow_pours afterwards if you used them.",
  { workDir, doImport: z.boolean().optional(),
    keepExisting: z.boolean().optional().describe("true = import on top of the existing tracks/vias without deleting them (default false)"),
    score: z.boolean().optional().describe("score a single run with free-router too (needs free-router; reads the board first)"),
    ...routeOpts },
  ({ workDir, ...o }) => flow.autoroute(workDir, o));

flowTool("pcb_flow_explore", "Route all placement candidates, keep the best",
  "For every candidate in work/candidates.json: apply, route `trials` times, keep the best run; " +
  "rank candidates by (unrouted, free-router score, vias, HPWL; the score only if free-router is installed); re-apply the winner " +
  "and import its winning SES. Tip: optimize=false for fast ranking.",
  { workDir, trials: z.number().optional().describe("routing runs per candidate (default 1; the router is deterministic without the optimizer)"), ...routeOpts },
  ({ workDir, ...o }) => flow.explore(workDir, o));

flowTool("pcb_flow_pours", "Create domain pours + rebuild",
  "Replace all pours with floorplan.pours (each on top+bottom, clipped by board outline), then rebuild copper (Shift+B) and wait for fills.",
  { workDir }, ({ workDir }) => flow.pours(workDir));

flowTool("pcb_flow_rebuild_pours", "Rebuild all copper pours",
  "No API exists for this: focuses the PCB canvas and sends the Shift+B hotkey, then waits until every pour has a fill.",
  {}, () => flow.rebuildPours());

flowTool("pcb_flow_silk", "Auto-place silkscreen labels",
  "Back up the active PCB, measure without edits, check DSN pad placement, and apply a complete silk plan. " +
  "Returns a backup path and any body overlaps. On failure check rollback and active board before retrying.",
  { workDir, dryRun: z.boolean().optional().describe("Preview the plan without modifying the PCB (default false)") },
  ({ workDir, dryRun }) => flow.silk(workDir, { dryRun }));

flowTool("pcb_flow_stitch", "Plan or apply connected return vias",
  "Default dryRun:true reads the actual PCB, footprint geometry, native manufacturing limits and filled planes; " +
  "plans floorplan.stitch explicit ref/pad or current nearViaId targets with optional short pad-to-via connections. " +
  "Returns state:planned, executed:false, per-target results, planPath and planSha256. " +
  "Apply with dryRun:false plus that planPath/hash; the current source, pads, footprints, rules and poured geometry must still match. " +
  "Every target must pass. A target throughPad permission requires reviewed candidates and the exact current undrilled GND SMD pad; " +
  "it exempts only that pad and its explicitly permitted owner body, with the complete via copper contained in the pad. " +
  "Execution records only its own IDs, rebuilds pours, requires zero geometric DRC and no new connectivity identities, " +
  "and rolls back its own primitives on failure. A running transaction is not completion: poll with transactionId; " +
  "rollback:true plus transactionId/planSha256 explicitly rolls back an applied unchanged transaction. No write is replayed. " +
  "All coordinates and dimensions are mil. Legacy count/x_range placement is not supported.",
  { workDir, dryRun: z.boolean().optional(), planPath: z.string().optional(), planSha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    transactionId: z.string().optional(), rollback: z.boolean().optional() },
  ({ workDir, ...options }) => flow.stitch(workDir, options));

flowTool("pcb_flow_drc", "DRC summary", "Run pcb_Drc.check and return error categories with counts and up to 3 example messages each, with the real values filled in: " +
  "objects (type, net, id), actual vs required distance, position in mil, layer and the primitive ids, " +
  "e.g. 'Track(+5V): e188 to Slot Region: e1e40 distance is 0.5mil, should be >= 11.8mil @ (-397.2, 51.4) mil, Top Layer [ids …]'.",
  {}, () => flow.drc());

flowTool("pcb_flow_drc_gate", "DRC gate (pass / fail)",
  "Rebuild the pours, run the editor DRC and gate on it. baseline 'save' stores the current error categories as " +
  "<workDir>/work/drc_baseline.json (run it once on the board before routing, so errors that were already there, " +
  "such as a copied project's netlist mismatch, do not fail the gate); 'compare' (default) passes when no category " +
  "has more errors than the baseline (no baseline file = zero errors allowed); 'none' allows zero errors. " +
  "Returns pass, new [{category, count, baseline, examples}], known, fixed. rules (default true): saves the editor's " +
  "DRC rule configuration to work/drc_rules.json and checks it against the fab parameters (free-router fab check): " +
  "rules.limits are the widths / gaps routing must keep (the stricter of fab and editor), rules.looser / warning list " +
  "editor rules looser than what the fab can make. free-router rules gen --work picks up drc_rules.json. " +
  "These limits are what the fab CAN make, not what is free: rules.freeLine is the via size without a surcharge, and freeTier " +
  "is the pcb_free_check result (cost never changes pass). Do not loosen rules towards the fab limit without asking the user.",
  { workDir, baseline: z.enum(["compare", "save", "none"]).optional(),
    rebuild: z.boolean().optional().describe("rebuild all pours first (default true)"),
    rules: z.boolean().optional().describe("save and check the editor's DRC rules (default true)") },
  ({ workDir, baseline, rebuild, rules }) => flow.drcGate(workDir, { baseline, rebuild, rules }));

server.registerTool("pcb_free_check", {
  title: "Will this board cost extra? (JLCPCB free prototyping)",
  description: "Read-only check of the active PCB against the JLCPCB free-prototype range: board size, layers, via and pad holes, via rule. " +
    "verdict: over_free_limits | may_charge | unknown | no_charge_found, with the offending sizes and counts, how well each limit is " +
    "documented, and confirmOnOrderPage (what the board file cannot show: coupon, thickness, colour, finish, options). " +
    "Uploads nothing and reads no price. Run it before routing and again before pcb_order_jlc.",
  inputSchema: {},
}, async () => {
  const result = await freeCheck((src) => cdpEval(src, "pcb"));
  return { ...text(result), ...(result.error ? { isError: true } : {}) };
});

flowTool("pcb_flow_metrics", "Routing metrics", "Track segments, length per layer (mm), width histogram, vias per net.",
  {}, () => flow.metrics());

flowTool("pcb_flow_snapshot", "Render PCB view to PNG",
  "Save the current editor view to <workDir>/img/<name>.png. hideLayers temporarily hides layer ids (1 top cu, 3 top silk, 5/7/9 top mask/paste/assembly).",
  { workDir, name: z.string().optional(), hideLayers: z.array(z.number()).optional() }, ({ workDir, ...o }) => flow.snapshot(workDir, o));

flowTool("pcb_flow_save", "Save the active PCB", "pcb_Document.save() on the active PCB document.", {}, () => flow.save());

const flowMove = z.object({ ref: z.string(), x: z.number(), y: z.number(), rot: z.number().optional() });

server.registerTool("pcb_flow_analyze", {
  title: "Routability feedback for placement (free-router)",
  description: "Snapshot the live PCB (board, tracks, DSN), read every page in its exact schematic group and restore the original document. " +
    "Atomically replace work/sch.json only after full page/part/source identity checks; partial reads preserve the old file and report schematicComplete=false. " +
    "Every schematic part retains pageUuid and page-local coordinates. Run the " +
    "free-router analyser (with its global router). Returns a Markdown summary for the placement agent: metrics (crossings, vias, " +
    "unrouted, congestion, global-route estimate, decap/crystal distance, diff-pair skew) and issues with region, nets, blamed " +
    "components + why, and suggested moves (from pose -> to {ref,x,y,rot}) whose gain was verified on a copy (proxy screen, then " +
    "incremental global routing; negative gain = better; conflicts across issues are flagged), a recommended bundle of moves that " +
    "are jointly legal (JSON array, pass it straight to `moves` / pcb_flow_apply_moves), plus proposed persistent rules (near, " +
    "orient, keepout, reserve_channel, diff_pair, plane_fanout) to fold into floorplan.json. Decap ownership comes from the " +
    "schematic when work/sch.json exists. Loop: analyze -> pick moves -> analyze with `moves` (offline what-if, " +
    "nothing written to the editor) -> pcb_flow_apply_moves -> re-route -> analyze with compareTo='previous'. " +
    "Units: mil, board centre origin, y up. Report files go to <workDir>/work/analysis/<run>/ (report.json, summary.md, overlay.png).",
  inputSchema: {
    workDir,
    refresh: z.boolean().optional().describe("re-read board/tracks/DSN from the editor first (default true; false = reuse work/ files, no editor needed)"),
    preroute: z.boolean().optional().describe("ignore existing tracks: placement-only analysis"),
    moves: z.array(flowMove).optional().describe("hypothetical moves applied offline before analysis (always pre-route; omitted rot = keep)"),
    compareTo: z.string().optional().describe("'previous' or a run directory: append a diff (resolved/new/worse issues, metric deltas)"),
    top: z.number().optional().describe("issues in the summary (default 12)"),
    whatif: z.boolean().optional().describe("evaluate move suggestions (default true; false is faster)"),
    qualityPlan: z.object({
      maxMoves: z.number().int().min(1).max(100).optional(),
      compact: z.boolean().optional().describe("Return just the plan ID, file links, move counts and quality metrics. Full moves remain on disk for pcb_flow_verify_moves.fromPlan. Default false."),
      repackNeighbors: z.boolean().optional().describe("Also try a bounded joint assignment for crowded supply pins. May reposition unlocked surface-mount R/C neighbors, crystal groups and small ICs. Offline candidate only."),
      alignInterfaces: z.boolean().optional().describe("Try aligning matched series resistors by their IC and a recognized ESD array by its connector. With repackNeighbors and balanceSpacing, also try arranging the pair with nearby bypass capacitors. Reroute before use."),
      balanceSpacing: z.boolean().optional().describe("Try small translations within the move set. With repackNeighbors, also try reorienting tight passives and including supply capacitors within the remaining move budget."),
      startMoves: z.array(flowMove).max(100).optional().describe("Refine an offline candidate such as bestMoves. Included in maxMoves. The current PCB remains the baseline."),
      returnFeedbackRun: z.string().optional().describe("Offline only. Recheck a previous routing run and refine its verified winner near recurring return-path gaps. Requires at least two seeds. Do not combine with startMoves or refresh=true. Reroute the returnFit candidate."),
      lock: z.array(z.string().min(1)).optional(),
    }).optional().describe("Read-only supply, crystal/load and return-path candidates. Requires a routed snapshot, floorplan and schematic. Pin assignments are held fixed for comparison. Reroute and verify before applying."),
  },
}, async ({ workDir, ...o }) => {
  try {
    const r = await flow.analyze(workDir, o);
    if (o.qualityPlan?.compact) {
      const compact = { out: r.out, files: r.files, schematicComplete: r.schematicComplete, warnings: r.warnings,
        diffAgainst: r.diffAgainst, qualityPlan: compactQualityPlan(r.qualityPlan) };
      return text((r.diff ? r.diff + "\n\n" : "") + "```json\n" + JSON.stringify(compact) + "\n```\n");
    }
    const brief = { out: r.out, files: r.files, issues: r.issues, rules: r.rules, diffAgainst: r.diffAgainst,
      bundle: r.bundle, schematic: r.schematic, schSnapshot: r.schSnapshot, qualityPlan: r.qualityPlan };
    return text(r.summary + (r.diff ? "\n\n" + r.diff : "") + "\n\n```json\n" + JSON.stringify(brief, null, 1) + "\n```\n");
  } catch (e) { return text({ error: e.message }); }
});

flowTool("pcb_flow_apply_moves", "Apply component moves in the editor",
  "Move components by designator to absolute {x, y, rot} (mil, as in pcb_flow_analyze suggestions; omitted rot keeps the current " +
  "rotation). Wipes tracks/vias/pours " +
  "(routing is invalid after a placement change) and refreshes work/board.json. Re-route afterwards.",
  { workDir, moves: z.array(flowMove) }, ({ workDir, moves }) => flow.applyMoves(workDir, moves));

const qualityReview = z.boolean().optional().describe("Review each routed SES and prepared DSN. winner is relative to the base. qualityReview.withinPairBudget lists improving layouts with comparable differential copper lengths within budget across every seed. routingWinner retains the routing-only result.");
const routingJobs = z.number().int().min(1).max(8).optional().describe("Maximum concurrent Freerouting jobs (default 8). Reduce this on a shared or memory-limited machine.");
const seedTimeoutSec = z.number().int().min(15).max(7200).optional().describe("Freerouting budget per layout and seed in seconds (default 300). timeoutSec still caps the entire routing job.");
server.registerTool("pcb_flow_optimize", {
  title: "Optimise placement for routing (free-router, verified with Freerouting)",
  description: "Search better placements headless and verify them with the real router. Snapshots the live board (refresh=true), " +
    "then free-router: (1) simulated annealing on a fast routability proxy (air-wire length + crossings), half the chains free, " +
    "half limited to `maxMoves` moved parts; decaps / crystal / TVS-to-connector / inductor / diff-pair series parts may not get " +
    "farther apart, fixed parts, connectors, keys, LEDs, holes and test points stay put (floorplan optimize.lock / optimize.free " +
    "adjust that); (2) global-router screening; (3) the base and the best candidates (plus the pcb_flow_analyze bundle) routed with " +
    "Freerouting over several seeds. A candidate wins only if its mean routed score beats the base by more than the seed noise " +
    "(5 points) with the gate held. Nothing is written to the editor: apply `bestMoves` (best overall) or `bestMovesSmall` (best within maxMoves parts) " +
    "with pcb_flow_apply_moves, then re-route. " +
    "Takes minutes (about 4-6 on a 4-layer board with ~90 parts). Results in <workDir>/work/optimize/<run>/ (summary.md, optimize.json).",
  inputSchema: {
    workDir,
    refresh: z.boolean().optional().describe("re-read board, raw DSN and schematic from the editor first (default true)"),
    maxMoves: z.number().optional().describe("move limit of the limited chains (default 8; 0 = all chains unlimited)"),
    iters: z.number().optional().describe("annealing steps per chain (default 4000)"),
    chains: z.number().optional().describe("search chains (default 8)"),
    finalists: z.number().optional().describe("candidates of each kind (free / limited) routed with Freerouting (default 2)"),
    seeds: z.number().int().positive().optional().describe("routing-order seeds per routed layout (default 4)"),
    jobs: routingJobs,
    seedTimeoutSec,
    qualityReview,
    lock: z.array(z.string()).optional().describe("designators the search must not move"),
    moveUi: z.boolean().optional().describe("allow moving keys, LEDs, holes, test points (default false)"),
    timeoutSec: z.number().optional().describe("hard limit for the whole run (default 1800)"),
  },
}, async ({ workDir, ...o }) => {
  try {
    const r = await flow.optimize(workDir, o);
    return text(r.summary + "\n\n```json\n" + JSON.stringify({ out: r.out, winner: r.winner, bestMoves: r.bestMoves, winnerSmall: r.winnerSmall,
      bestMovesSmall: r.bestMovesSmall, qualityReview: r.qualityReview }, null, 1) + "\n```\n");
  } catch (e) { return text({ error: e.message }); }
});

server.registerTool("pcb_flow_verify_moves", {
  title: "Verify move sets with Freerouting (several seeds)",
  description: "Route the current layout and each candidate move set headless with Freerouting over several routing-order seeds " +
    "and compare mean routed scores (free-router bench metrics). A set counts as better only beyond the seed noise (5 points) " +
    "and with the gate held. Use before applying moves that only the estimate has seen (e.g. the pcb_flow_analyze bundle: on " +
    "the RC4 boards it routed worse). Nothing is written to the editor. Takes minutes.",
  inputSchema: {
    workDir,
    candidates: z.record(z.array(flowMove)).optional().describe("{name: [{ref, x, y, rot}]}: give these moves, fromPlan, or reviewRun"),
    fromPlan: z.object({
      run: z.string(), variants: z.array(z.string().min(1)).min(1).optional(),
    }).optional().describe("Use pcb_flow_analyze qualityPlan.run and optional candidate names. Checks the snapshot, reroutes offline and includes qualityReview. Omit refresh and candidates."),
    retainPairs: z.object({
      run: z.string().regex(/^\d{8}-\d{6}-verify$/),
      positiveNets: z.array(z.string().min(1)).min(1),
    }).optional().describe("Only with fromPlan. Recheck an original verification of these layouts. Retain whole, within-budget outer-layer pairs (by positive net name) from one via-free pair routing per layout. Requires identical prepared DSNs. Reroute other nets and verify the retained copper in every SES."),
    qualityReview,
    reviewRun: z.string().optional().describe("Offline review of an existing optimize run ID like 20261227-121030-verify. Omit candidates and seeds. Does not access the editor or reroute."),
    refresh: z.boolean().optional().describe("re-read board, raw DSN and schematic from the editor first (default true)"),
    seeds: z.number().int().positive().optional().describe("routing-order seeds per layout (default 4)"),
    jobs: routingJobs,
    seedTimeoutSec,
    timeoutSec: z.number().optional().describe("hard limit for the whole run (default 1800)"),
  },
}, async ({ workDir, ...o }) => {
  try {
    const r = await flow.verifyMoves(workDir, o);
    return text(r.summary + "\n\n```json\n" + JSON.stringify({ out: r.out, winner: r.winner, decision: r.decision, qualityReview: r.qualityReview }, null, 1) + "\n```\n");
  } catch (e) { return text({ error: e.message }); }
});

flowTool("pcb_flow_accept_rules", "Accept proposed placement rules (free-router constraints)",
  "Copy rules from the latest pcb_flow_analyze report (rules_proposed, ids R1, R2 ...) into floorplan.json \"constraints\" " +
  "(a .bak is written first; duplicates of accepted rules are skipped). From then on pcb_flow_analyze reports violations as " +
  "`constraint` issues and drops move suggestions that would break them, and pcb_flow_optimize never makes them worse. " +
  "dryRun=true only lists what would be added.",
  {
    workDir,
    ids: z.array(z.string()).optional().describe("rule ids from rules_proposed, e.g. ['R1','R4']"),
    types: z.array(z.enum(["near", "orient", "keepout", "reserve_channel", "diff_pair", "plane_fanout"])).optional()
      .describe("accept every proposed rule of these types"),
    report: z.string().optional().describe("analysis run dir or report.json (default: the latest real-board analysis)"),
    dryRun: z.boolean().optional(),
  },
  ({ workDir, ...o }) => flow.acceptRules(workDir, o));

flowTool("pcb_flow_native_autoroute", "Autoroute using the EasyEDA Pro built-in engine",
  "Run EasyEDA Pro V4.1+ pcb_Document.startAutoRouting (ultraFast in-browser or balanced/quality server job) and poll until done.",
  {
    mode: z.enum(["ultraFast", "balanced", "quality"]).optional().describe("Routing engine mode (default ultraFast)"),
    keepExisting: z.boolean().optional().describe("Keep existing tracks/vias (default false)"),
    timeoutSec: z.number().optional().describe("Timeout seconds (default 180)"),
    layers: z.array(z.number()).optional().describe("Optional copper layer IDs e.g. [1,2,15,16]"),
  },
  (o) => flow.nativeAutoroute(o));

server.registerTool("pcb_export_ibom", {
  title: "Export lightweight offline 2D interactive BOM (HTML)",
  description: "Generate a self-contained ~40-150 KB offline 2D Interactive HTML BOM directly from the active PCB (no Gerber export, avoids EasyEDA's 90+ MB native 3D/WASM HTML). Supports F/FB/B views (mirrored Back), search, DNP/TH badges, bidirectional highlight, and localStorage soldering progress.",
  inputSchema: {
    outDir: z.string().describe("Output directory where <prefix>_iBOM.html will be saved."),
    prefix: z.string().optional().describe("Filename prefix (default 'PCB_Fab')."),
    dnp: z.array(z.string().min(1)).optional().describe("Optional list of DNP component designators to badge in the BOM."),
    includeTracks: z.boolean().optional().describe("Include copper tracks and vias preview (default true)."),
    includeSilk: z.boolean().optional().describe("Include free silkscreen text overlay (default true)."),
  },
}, async ({ outDir, prefix = "PCB_Fab", dnp = [], includeTracks = true, includeSilk = true }) => {
  try {
    const res = await exportLiteIbom(cdpEval, { outDir, prefix, dnp, includeTracks, includeSilk });
    return text(res);
  } catch (e) {
    return { ...text({ error: e?.message || String(e) }), isError: true };
  }
});

server.registerTool("pcb_export_fab", {
  title: "Export PCB fabrication files (Gerber ZIP, BOM, CPL, lite/native iBOM, optional STEP)",
  description: "Export native PCB files for archive, external fabs, or stencil/assembly auditing. For direct JLCPCB ordering, prefer pcb_order_jlc (plus pcb_export_ibom for hand-soldering) without exporting Gerber. Uses lightweight ~40-150 KB 2D iBOM by default (ibom: 'lite' | 'native' | 'none'). Only explicit assembly options create a separate assembly-only ZIP.",
  inputSchema: {
    outDir: z.string().describe("Output directory path where exported manufacturing files will be saved."),
    prefix: z.string().optional().describe("Filename prefix (default 'PCB_Fab')."),
    ibom: z.enum(["lite", "native", "none"]).optional().describe("Interactive BOM mode: 'lite' (default, fast offline 2D HTML <150 KB), 'native' (EasyEDA 90+ MB 3D/WASM HTML), or 'none'."),
    includeGerber: z.boolean().optional().describe("Export Gerber ZIP (default true). Always exported when assembly is specified."),
    includeStep: z.boolean().optional().describe("Also export 3D STEP model (best-effort, default false)."),
    assembly: z.object({
      dnp: z.array(z.string().min(1)).describe("All unpopulated references. Must equal PCB minus BOM, use [] if none."),
      manual: z.array(z.string().min(1)).optional().describe("Hand-soldered parts in BOM. Exclude from paste and CPL only."),
    }).strict().optional(),
  },
}, async ({ outDir, prefix = "PCB_Fab", ibom = "lite", includeGerber = true, includeStep = false, assembly }) => {
  const initial = await fabSnapshot(cdpEval, Boolean(assembly));
  const sources = {};
  const slot = JSON.stringify("__easyedaFab_" + randomUUID());
  const safePrefix = String(prefix || "PCB_Fab").replace(/[^\w.-]+/g, "_");
  const needGerber = Boolean(assembly) || includeGerber !== false;
  const jobs = [];
  if (needGerber) {
    jobs.push({ kind: "gerber", filename: `${safePrefix}_Gerber.zip`, expr: `m.getGerberFile(${JSON.stringify(safePrefix + "_Gerber")})` });
  }
  jobs.push(
    { kind: "bom", filename: `${safePrefix}_BOM.csv`, expr: `m.getBomFile(${JSON.stringify(safePrefix + "_BOM")}, "csv")` },
    { kind: "cpl", filename: `${safePrefix}_CPL.csv`, expr: `m.getPickAndPlaceFile(${JSON.stringify(safePrefix + "_CPL")}, "csv", "mm")` },
  );
  if (ibom === "native") {
    jobs.push({ kind: "ibom", filename: `${safePrefix}_iBOM.html`, expr: `m.getInteractiveBomFile(${JSON.stringify(safePrefix + "_iBOM")})` });
  }
  if (includeStep) {
    jobs.push({ kind: "step", filename: `${safePrefix}.step`, expr: `m.get3DFile(${JSON.stringify(safePrefix)}, "step")` });
  }
  mkdirSync(outDir, { recursive: true });
  const FAB_CHUNK_BYTES = 256 * 1024;
  const encodeSliceJs = `(bytes, start, end) => {
    const sub = bytes.subarray(start, end);
    let bin = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < sub.length; i += CHUNK) {
      bin += String.fromCharCode(...sub.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  }`;
  const written = [];
  const errors = [];
  for (const j of jobs) {
    const stageSrc = `async () => {
      const r = window._EXTAPI_ROOT_;
      const guard = async () => {
        const doc = await r.dmt_SelectControl.getCurrentDocumentInfo();
        const expected = ${JSON.stringify(initial.identity)};
        if (doc?.documentType !== 3 || doc.uuid !== expected.documentUuid || doc.parentProjectUuid !== expected.projectUuid)
          throw new Error("Active PCB changed during export");
      };
      await guard();
      const m = r?.pcb_ManufactureData;
      if (!m) return { __error: "pcb_ManufactureData unavailable" };
      const f = await ${j.expr};
      await guard();
      if (!f || typeof f.arrayBuffer !== "function") return { __error: "empty or null File returned" };
      const bytes = new Uint8Array(await f.arrayBuffer());
      if (bytes.length <= ${FAB_CHUNK_BYTES}) {
        const enc = ${encodeSliceJs};
        return { __ok: true, result: { size: bytes.length, b64: enc(bytes, 0, bytes.length), origName: f.name || "" } };
      }
      window[${slot}] = bytes;
      return { __ok: true, result: { size: bytes.length, chunked: true, origName: f.name || "" } };
    }`;
    try {
      const res = unwrap(await cdpEval(stageSrc, "pcb"));
      if (res?.__error || res?.error) {
        errors.push({ kind: j.kind, error: res?.__error || res?.error });
        continue;
      }
      let buf;
      let chunkCount = 0;
      if (res?.chunked) {
        const parts = [];
        try {
          for (let offset = 0; offset < res.size; offset += FAB_CHUNK_BYTES) {
            const end = Math.min(offset + FAB_CHUNK_BYTES, res.size);
            const pullSrc = `async () => {
              const bytes = window[${slot}];
              if (!bytes) return { __error: "missing __easyedaFabTmp" };
              const enc = ${encodeSliceJs};
              return { __ok: true, result: { b64: enc(bytes, ${offset}, ${end}) } };
            }`;
            const chunk = unwrap(await cdpEval(pullSrc, "pcb"));
            if (!chunk?.b64) throw new Error(`empty chunk at ${offset}..${end}`);
            parts.push(Buffer.from(chunk.b64, "base64"));
            chunkCount++;
          }
        } finally {
          await cdpEval(`async () => { delete window[${slot}]; return { __ok: true, result: true }; }`, "pcb").catch(() => {});
        }
        buf = Buffer.concat(parts);
        if (buf.length !== res.size) {
          throw new Error(`chunked byte mismatch: expected ${res.size}, got ${buf.length}`);
        }
      } else {
        if (!res?.b64) {
          errors.push({ kind: j.kind, error: "empty response" });
          continue;
        }
        buf = Buffer.from(res.b64, "base64");
      }
      if (buf.length !== res.size) throw new Error("Export size mismatch");
      const outPath = join(outDir, j.filename);
      writeFileSync(outPath, buf);
      if (["bom", "cpl", "gerber"].includes(j.kind))
        sources[j.kind] = { path: outPath, sha256: createHash("sha256").update(buf).digest("hex") };
      written.push({ kind: j.kind, name: j.filename, path: outPath, size: buf.length, ...(chunkCount ? { chunks: chunkCount } : {}) });
    } catch (e) {
      errors.push({ kind: j.kind, error: e?.message || String(e) });
    }
  }
  if (ibom === "lite") {
    try {
      const liteRes = await exportLiteIbom(cdpEval, { outDir, prefix: safePrefix, dnp: assembly?.dnp ?? [] });
      written.push(liteRes.file);
    } catch (e) {
      errors.push({ kind: "ibom", mode: "lite", error: e?.message || String(e) });
    }
  }
  let audit;
  if (!needGerber) {
    audit = { status: "skipped", reason: "includeGerber=false" };
  } else {
    try {
      const after = await fabSnapshot(cdpEval, Boolean(assembly), initial.identity);
      if (assembly && initial.fingerprint.sha256 !== after.fingerprint.sha256) throw new Error("PCB changed during export");
      audit = await checkFab(sources, outDir, safePrefix, assembly);
    } catch (e) {
      audit = { status: "blocked", error: e.message };
    }
  }
  const failed = assembly && audit.status !== "derived";
  if (failed) errors.push({ kind: "assembly", error: audit.error });
  return { ...text({ outDir, files: written, errors, audit }), ...(failed ? { isError: true } : {}) };
});

server.registerTool("pcb_order_jlc", {
  title: "Generate one-click JLCPCB / LCSC order transfer links (free PCB / SMT / BOM)",
  description: "Generate direct EasyEDA Pro -> JLCPCB PCB order URL (supports monthly JLCPCB free PCB prototyping coupons), JLCPCB SMT BOM URL, and LCSC component BOM URL via pcb_ManufactureData. freeCheck (see pcb_free_check) comes first in the result: show the user its charged, unknown and unconfirmed items together with the links. Optionally trigger EasyEDA Pro's native placePcbOrder() checkout dialog.",
  inputSchema: {
    openPcbOrder: z.boolean().optional().describe("Also open JLCPCB PCB order page in EasyEDA Pro via placePcbOrder() (default false)."),
  },
}, async ({ openPcbOrder = false } = {}) => {
  const freeTier = await freeCheck((s) => cdpEval(s, "pcb"));
  const src = `async () => {
    const m = window._EXTAPI_ROOT_?.pcb_ManufactureData;
    if (!m) return { __error: "pcb_ManufactureData unavailable" };
    const out = { pcbOrderUrl: null, smtOrderUrl: null, lcscBomOrderUrl: null, openedPcbOrder: false, errors: [] };
    const grab = async (key, fnName) => {
      try {
        if (typeof m[fnName] === "function") out[key] = await m[fnName]();
      } catch (e) {
        out.errors.push(fnName + ": " + (e?.message || String(e)));
      }
    };
    await grab("pcbOrderUrl", "getPcbOrderUrl");
    await grab("smtOrderUrl", "getSmtComponentsOrderUrl");
    await grab("lcscBomOrderUrl", "getComponentsOrderUrl");
    if (${JSON.stringify(Boolean(openPcbOrder))}) {
      try {
        if (typeof m.placePcbOrder === "function") {
          await m.placePcbOrder();
          out.openedPcbOrder = true;
        }
      } catch (e) {
        out.errors.push("placePcbOrder: " + (e?.message || String(e)));
      }
    }
    return { __ok: true, result: out };
  }`;
  const res = unwrap(await cdpEval(src, "pcb"));
  if (res?.__error || res?.error) return text({ error: res.__error || res.error });
  return text({ freeCheck: freeTier, ...res });
});

const transport = new StdioServerTransport();
let cleanupPromise;
const cleanup = async () => {
  cleanupPromise ??= (sharedTab ? sharedTab.close() : closeNativeConnection()).catch((error) => {
    console.error("[easyeda-mcp] Editor connection cleanup failed: " + error.message);
  });
  await cleanupPromise;
  process.exit(0);
};
process.stdin.once("end", () => { void cleanup(); });
process.once("SIGINT", () => { void cleanup(); });
process.once("SIGTERM", () => { void cleanup(); });
await server.connect(transport);
