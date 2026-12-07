#!/usr/bin/env node
// easyeda-all-in-one-mcp — drive EasyEDA Pro (eda.* / window._EXTAPI_ROOT_) over Chrome DevTools Protocol.
// Supports both Chrome --remote-debugging-port and shared chrome-tabs extension bridge, plus LCSC inventory & pcb-flow.

import WebSocket from "ws";
import { existsSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { makeFlow } from "../pcb-flow/flow.mjs";
import { sharedEditor } from "./shared-editor.mjs";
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
    ws.on("error", (e) => { if (conn === state) conn = null; reject(e); });
    ws.on("close", () => { if (conn === state) conn = null; });
  });
}

async function getConn() {
  if (sharedTab) return sharedTab;
  if (conn && conn.ws.readyState === WebSocket.OPEN) return conn;
  const wsUrl = await findEditorWsUrl();
  conn = await connect(wsUrl);
  return conn;
}

function send(state, method, params) {
  if (sharedTab && state === sharedTab) return sharedTab.send(method, params);
  const id = state.nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      state.pending.delete(id);
      reject(new Error(`CDP timeout: ${method}`));
    }, 120000);
    state.pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    state.ws.send(JSON.stringify({ id, method, params }));
  });
}

// Evaluate an async-function source string in the page; returns its (returnByValue) result.
// docKind ('sch'|'pcb'): if the in-page op reports {__error}, re-open that kind's document and retry
// once — EasyEDA ops act on the ACTIVE doc, which silently switches (e.g. after importChanges -> PCB).
async function cdpEval(asyncFnSrc, docKind) {
  const expression = `(${asyncFnSrc})()`;
  const doEval = async () => {
    const c = await getConn();
    const r = await send(c, "Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`Page exception: ${d.exception?.description || d.text || JSON.stringify(d)}`);
    }
    return r.result?.value;
  };
  const run = async () => {
    if (sharedTab) return await doEval();
    try { return await doEval(); }
    catch (e) { conn = null; return await doEval(); } // one reconnect retry (socket dropped / navigated)
  };
  let val = await run();
  if (docKind && val && typeof val === "object" && "__error" in val) {
    if (await reopenForKind(docKind)) { const v2 = await run(); if (v2 && typeof v2 === "object") v2._docRetried = true; val = v2; }
  }
  return val;
}

// Call eda.* : window._EXTAPI_ROOT_[ns][method](...args)  (raw, no doc-retry)
async function edaCallRaw(namespace, method, args = []) {
  const src = `async () => {
    const r = window._EXTAPI_ROOT_;
    if (!r) return { __error: "no _EXTAPI_ROOT_ (open an EasyEDA editor doc)" };
    const ns = r[${JSON.stringify(namespace)}];
    if (!ns) return { __error: "unknown namespace: " + ${JSON.stringify(namespace)} };
    const fn = ns[${JSON.stringify(method)}];
    if (typeof fn !== "function") return { __error: "unknown method: " + ${JSON.stringify(namespace)} + "." + ${JSON.stringify(method)} };
    try { const result = await fn.apply(ns, ${JSON.stringify(args)}); return { __ok: true, result }; }
    catch (e) { return { __error: (e && e.name ? e.name + ": " : "") + (e && e.message ? e.message : String(e)) }; }
  }`;
  return await cdpEval(src);
}

// ---- Active-document tracking + auto-recovery.
// EasyEDA ops act on the ACTIVE document, which silently switches (e.g. importChanges activates the
// PCB), so a following sch_/pcb_ op hits the wrong/stale doc and fails. We remember the last schematic
// page + PCB opened; on a failed sch_/pcb_ op we re-open the right doc and retry ONCE. The retry only
// fires on an in-page {__error} (the op threw → nothing was created), so creates can't duplicate.
let lastSchPage = null, lastPcb = null;
async function resolveProjectDocs() {
  const info = await edaCallRaw("dmt_Project", "getCurrentProjectInfo");
  const proj = info && info.__ok ? info.result : info;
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
  try { const { pcbs } = await resolveProjectDocs(); if (pcbs.includes(uuid)) lastPcb = uuid; else lastSchPage = uuid; } catch {}
}
async function reopenForKind(kind) {
  let target = kind === "pcb" ? lastPcb : lastSchPage;
  if (!target) { try { const d = await resolveProjectDocs(); target = kind === "pcb" ? d.pcbs[0] : d.schPages[0]; } catch {} }
  if (!target) return false;
  await edaCallRaw("dmt_EditorControl", "openDocument", [target]);
  await new Promise((z) => setTimeout(z, 350));
  return true;
}
// Run fn(); if it returns an in-page {__error}, re-open the kind's doc and retry once.
async function withDocRetry(kind, fn) {
  let r = await fn();
  if (r && typeof r === "object" && "__error" in r && (kind === "sch" || kind === "pcb")) {
    if (await reopenForKind(kind)) { const r2 = await fn(); if (r2 && typeof r2 === "object") r2._docRetried = true; r = r2; }
  }
  return r;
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
const server = new McpServer({ name: "easyeda-all-in-one-mcp", version: "0.6.0" });

// Generic escape hatch: any of the ~700 eda.* methods.
server.registerTool(
  "eda_call",
  {
    title: "Call any eda.* method",
    description:
      "Invoke any EasyEDA Pro extension API method: window._EXTAPI_ROOT_[namespace][method](...args). " +
      "Covers all ~700 methods (sch_*, pcb_*, lib_*, dmt_*, sys_*). Use eda_list_api to discover. " +
      "args must be a JSON array of the method's positional arguments.",
    inputSchema: {
      namespace: z.string().describe('e.g. "sch_PrimitiveComponent", "dmt_Project", "pcb_Net"'),
      method: z.string().describe('e.g. "getAll", "create", "getCurrentProjectInfo"'),
      args: z.array(z.any()).optional().describe("positional args array (default [])"),
    },
  },
  async ({ namespace, method, args }) => text(await edaCall(namespace, method, args || []))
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
server.registerTool("project_info", { title: "Current project info", description: "dmt_Project.getCurrentProjectInfo()", inputSchema: {} },
  async () => text(unwrap(await edaCall("dmt_Project", "getCurrentProjectInfo"))));

server.registerTool(
  "project_create",
  { title: "Create + open project", description: "Create a new project and open it. Returns new projectUuid + current project info.",
    inputSchema: { friendlyName: z.string(), name: z.string().describe("a-zA-Z0-9- only"), description: z.string().optional() } },
  async ({ friendlyName, name, description }) => {
    const src = `async () => {
      const r = window._EXTAPI_ROOT_;
      try {
        const uuid = await r.dmt_Project.createProject(${JSON.stringify(friendlyName)}, ${JSON.stringify(name)}, undefined, undefined, ${JSON.stringify(description || "")});
        if (uuid) { await r.dmt_Project.openProject(uuid); await new Promise(z=>setTimeout(z,800)); }
        const info = await r.dmt_Project.getCurrentProjectInfo();
        return { __ok: true, result: { projectUuid: uuid, current: info } };
      } catch(e){ return { __error: e.name+": "+e.message }; }
    }`;
    return text(unwrap(await cdpEval(src)));
  }
);

server.registerTool("open_document", { title: "Open a document (schematic page / PCB)", description: "dmt_EditorControl.openDocument(documentUuid)",
  inputSchema: { documentUuid: z.string() } },
  async ({ documentUuid }) => { const res = await edaCall("dmt_EditorControl", "openDocument", [documentUuid]); await rememberOpenedDoc(documentUuid); return text(unwrap(res)); });

// Library
server.registerTool("lib_get_by_lcsc", { title: "Resolve devices by LCSC id", description: "lib_Device.getByLcscIds([...]) -> device descriptors (uuid, libraryUuid, symbol/footprint).",
  inputSchema: { lcscIds: z.array(z.string()) } },
  async ({ lcscIds }) => text(unwrap(await edaCall("lib_Device", "getByLcscIds", [lcscIds]))));

server.registerTool("lib_inspect_pinout", {
  title: "Inspect exact symbol pinout & polarity from library",
  description: "Fetch a device by LCSC ID, unpack its .elibu symbol file in-browser, and return exact pins (num, name, x, y, rot, type), footprint, manufacturer, datasheet, and diode/LED polarity hint.",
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
            if (kPin && aPin) diodeHint = { cathodePin: kPin.num, anodePin: aPin.num };
          }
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
  { title: "Place a component on the schematic", description: "Resolve device by LCSC id, place at (x,y), set designator. For multi-part symbols pass subPartName (e.g. 'MCU.1'). Returns {primitiveId, designator}.",
    inputSchema: { lcsc: z.string(), x: z.number(), y: z.number(), designator: z.string().optional(), subPartName: z.string().optional(), rotation: z.number().optional() } },
  async ({ lcsc, x, y, designator, subPartName, rotation }) => {
    const src = `async () => { const r=window._EXTAPI_ROOT_; try {
      const dev=(await r.lib_Device.getByLcscIds([${JSON.stringify(lcsc)}]))[0];
      if(!dev) return {__error:"LCSC not resolved: ${lcsc}"};
      const c=await r.sch_PrimitiveComponent.create(dev, ${x}, ${y}, ${subPartName?JSON.stringify(subPartName):"undefined"}, ${rotation||0}, false, true, true);
      if(!c||!c.primitiveId) return {__error:"create returned "+JSON.stringify(c)};
      ${designator?`await r.sch_PrimitiveComponent.modify(c.primitiveId,{designator:${JSON.stringify(designator)}});`:""}
      return {__ok:true,result:{primitiveId:c.primitiveId, designator:${designator?JSON.stringify(designator):"c.designator"}, x:${x}, y:${y}}};
    } catch(e){ return {__error:e.name+": "+e.message}; } }`;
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

// NC audit: which pins carry a no-connect mark, and which are still bare (no wire, no NC).
server.registerTool("sch_nc_audit", { title: "Audit no-connect (NC) marks", description: "Reads pin.noConnected across all components. Returns pins WITH an NC mark, and a count, per component. (Read-only: placing/removing NC marks is a UI-only action; this verifies them.)", inputSchema: {} },
  async () => {
    const src = `async () => { const r=window._EXTAPI_ROOT_; try {
      const all=await r.sch_PrimitiveComponent.getAll(); const parts=(Array.isArray(all)?all:[]).filter(c=>c.componentType==='part');
      const withNC={}; let total=0;
      for(const c of parts){ const pins=await r.sch_PrimitiveComponent.getAllPinsByPrimitiveId(c.primitiveId);
        const nc=(Array.isArray(pins)?pins:[]).filter(p=>p.noConnected).map(p=>(p.pinNumber??p.number));
        if(nc.length){ const key=c.subPartName ? c.designator+'('+c.subPartName+')' : c.designator; withNC[key]=nc; total+=nc.length; }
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

server.registerTool("sch_create_net_flag", { title: "Create a net flag (power/ground)", description: "createNetFlag(type, net, x, y). type: 'Ground' | 'Power' | 'AnalogGround' | 'ProtectGround'. Same-named flags merge into one net globally. Place at a pin/wire endpoint to bond.",
  inputSchema: { type: z.enum(["Ground", "Power", "AnalogGround", "ProtectGround"]), net: z.string(), x: z.number(), y: z.number() } },
  async ({ type, net, x, y }) => text(unwrap(await edaCall("sch_PrimitiveComponent", "createNetFlag", [type, net, x, y]))));

server.registerTool("sch_create_net_port", { title: "Create a net port (named signal)", description: "createNetPort(direction, net, x, y). direction: 'BI'|'IN'|'OUT'. Same-named ports merge into one net globally. Place at a pin/wire endpoint to bond.",
  inputSchema: { direction: z.enum(["BI", "IN", "OUT"]), net: z.string(), x: z.number(), y: z.number() } },
  async ({ direction, net, x, y }) => text(unwrap(await edaCall("sch_PrimitiveComponent", "createNetPort", [direction, net, x, y]))));

server.registerTool("sch_delete", { title: "Delete a schematic primitive", description: "Delete by primitiveId. kind: 'component' (default), 'wire', 'rectangle', or 'text'.",
  inputSchema: { primitiveId: z.string(), kind: z.enum(["component", "wire", "rectangle", "text"]).optional() } },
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

server.registerTool("sch_wire_batch", {
  title: "Batch create wires + net flags/ports with segment overlap guard",
  description: "Validate all wire segments [px,py -> ex,ey] have zero distinct-net intersections/overlaps, then create all wires and Ground/Power/BI-port attachments in one in-page batch (much faster than sequential calls).",
  inputSchema: {
    items: z.array(z.object({
      px: z.number(),
      py: z.number(),
      ex: z.number(),
      ey: z.number(),
      net: z.string(),
      kind: z.enum(["ground", "power", "port"]).optional(),
    })),
  },
}, async ({ items }) => {
  const round = (v) => Math.round(v * 100) / 100;
  const ptKey = (x, y) => `${round(x)},${round(y)}`;
  const segPts = new Map();
  const conflicts = [];
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    const steps = Math.max(1, Math.round(Math.hypot(it.ex - it.px, it.ey - it.py) / 5));
    for (let s = 0; s <= steps; s++) {
      const sx = it.px + ((it.ex - it.px) * s) / steps;
      const sy = it.py + ((it.ey - it.py) * s) / steps;
      const k = ptKey(sx, sy);
      if (!segPts.has(k)) segPts.set(k, { net: it.net, idx });
      else {
        const prev = segPts.get(k);
        if (prev.net !== it.net) {
          conflicts.push({ coord: k, a: { idx: prev.idx, net: prev.net }, b: { idx, net: it.net } });
          if (conflicts.length >= 10) break;
        }
      }
    }
    if (conflicts.length >= 10) break;
  }
  if (conflicts.length > 0) {
    throw new Error(`Segment collision between distinct nets: ${JSON.stringify(conflicts)}`);
  }
  const normalized = items.map(it => ({
    ...it,
    kind: it.kind || (it.net === "GND" ? "ground" : (/^[+-]\d|^VCORE$|^VBUS|^VDD|^VCC|^IGN_/.test(it.net) ? "power" : "port")),
  }));
  const src = `async () => {
    const r = window._EXTAPI_ROOT_;
    if (!r) return { __error: "no _EXTAPI_ROOT_" };
    const items = ${JSON.stringify(normalized)};
    const errors = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      try {
        await r.sch_PrimitiveWire.create([it.px, it.py, it.ex, it.ey], it.net);
        if (it.kind === "ground") await r.sch_PrimitiveComponent.createNetFlag("Ground", it.net, it.ex, it.ey);
        else if (it.kind === "power") await r.sch_PrimitiveComponent.createNetFlag("Power", it.net, it.ex, it.ey);
        else await r.sch_PrimitiveComponent.createNetPort("BI", it.net, it.ex, it.ey);
      } catch (e) { errors.push({ idx: i, net: it.net, error: e?.message || String(e) }); }
    }
    return { __ok: true, result: { created: items.length - errors.length, errors } };
  }`;
  return text(unwrap(await cdpEval(src, "sch")));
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
      }).optional(),
    })).optional(),
    clearExistingWires: z.boolean().optional(),
  },
}, async ({ connections = [], rails = [], clearExistingWires = false }) => {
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
    const vertexNets = new Map();
    const interiorPts = new Map();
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
              if (isVertex) return false;
              if (!allowPerpCross || oax.includes(ax)) return false;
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

    const emitPoly = async (pts, net) => {
      const clean = simplifyPoly(pts);
      let count = 0;
      for (let i = 0; i + 1 < clean.length; i++) {
        const [x1, y1] = clean[i], [x2, y2] = clean[i + 1];
        if (Math.hypot(x2 - x1, y2 - y1) < 1e-6) continue;
        await r.sch_PrimitiveWire.create([x1, y1, x2, y2], net);
        registerSeg(x1, y1, x2, y2, net);
        count++;
      }
      return count;
    };

    let createdWires = 0, createdFlags = 0, createdPorts = 0;
    const errors = [];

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
        for (let k = 0; k + 1 < sortedPts.length; k++) {
          if (sortedPts[k + 1] - sortedPts[k] < 1e-6) continue;
          const b0 = rail.axis === "y" ? [sortedPts[k], rail.coord] : [rail.coord, sortedPts[k]];
          const b1 = rail.axis === "y" ? [sortedPts[k + 1], rail.coord] : [rail.coord, sortedPts[k + 1]];
          railSegs.push([b0, b1]);
        }
        for (const poly of railSegs) {
          if (!canPlacePoly(poly, rail.net, true)) {
            errors.push({ kind: "rail", net: rail.net, poly, error: "Rail segment collides with existing net/pin" });
            continue;
          }
          createdWires += await emitPoly(poly, rail.net);
        }
        if (rail.flag) {
          const atVal = rail.flag.at === "start" ? minC : (typeof rail.flag.at === "number" ? rail.flag.at : maxC);
          const fx = rail.axis === "y" ? atVal : rail.coord;
          const fy = rail.axis === "y" ? rail.coord : atVal;
          if (rail.flag.type === "Port") {
            await r.sch_PrimitiveComponent.createNetPort(rail.flag.direction || "BI", rail.net, fx, fy);
            createdPorts++;
          } else {
            await r.sch_PrimitiveComponent.createNetFlag(rail.flag.type, rail.net, fx, fy);
            createdFlags++;
          }
          addVertex(ptKey(fx, fy), rail.net);
        }
      }
    }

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
      createdWires += await emitPoly(chosen, conn.net);
    }

    if (errors.length) {
      return { __error: "sch_connect_pins failed with " + errors.length + " errors: " + JSON.stringify(errors.slice(0, 8)) };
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
      let rectRes = null;
      try {
        rectRes = await r.sch_PrimitiveRectangle.create(minX, maxY, w, h, rx, 0, strokeColor, fillColor, strokeWidth, strokeStyle);
      } catch (e) {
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

server.registerTool("sch_update_to_pcb", {
  title: "Update schematic changes to PCB (headless with UI confirmation handling)",
  description: "Saves the active schematic, opens the project's PCB, calls pcb_Document.importChanges(), auto-clicks the '应用修改 / Apply Changes' modal confirmation if shown, waits for pads to load, saves the PCB, and returns pad/net summary.",
  inputSchema: {
    autoConfirm: z.boolean().optional(),
    waitMs: z.number().optional(),
  },
}, async ({ autoConfirm, waitMs } = {}) => {
  const doConfirm = autoConfirm !== false;
  const settleMs = waitMs ?? 3500;
  await edaCall("sch_Document", "save", []);
  const info = unwrap(await edaCall("dmt_Project", "getCurrentProjectInfo"));
  let pcbUuid = null;
  for (const b of (info?.data || [])) {
    if (b?.pcb?.uuid) { pcbUuid = b.pcb.uuid; break; }
  }
  if (!pcbUuid) throw new Error("No PCB document found in current project");
  await edaCall("dmt_EditorControl", "openDocument", [pcbUuid]);
  await rememberOpenedDoc(pcbUuid);
  await new Promise(z => setTimeout(z, 800));
  const importRes = unwrap(await edaCall("pcb_Document", "importChanges", []));
  const confirmSrc = `async () => {
    const r = window._EXTAPI_ROOT_;
    const sleep = (ms) => new Promise(z => setTimeout(z, ms));
    let modalConfirmed = false;
    if (${doConfirm}) {
      for (let i = 0; i < 15; i++) {
        const btns = [...document.querySelectorAll('.lc_modal_dialog_box_5wCN6 button, [class*="lc_modal_dialog"] button, [role="dialog"] button, button')];
        const applyBtn = btns.find(b => b.offsetParent !== null && /^(应用修改|Apply Changes|确认|确定)$/.test((b.innerText || "").trim()));
        if (applyBtn) {
          applyBtn.click();
          modalConfirmed = true;
          break;
        }
        await sleep(200);
      }
    }
    const t0 = Date.now();
    let prev = -1, pads = [];
    while (Date.now() - t0 < ${settleMs}) {
      await sleep(500);
      pads = (await r.pcb_PrimitivePad.getAll().catch(() => [])) || [];
      if (pads.length > 0 && pads.length === prev) break;
      prev = pads.length;
    }
    const comps = (await r.pcb_PrimitiveComponent.getAll().catch(() => [])) || [];
    const cnt = {}; let un = 0;
    for (const p of pads) { if (p.net) cnt[p.net] = (cnt[p.net] || 0) + 1; else un++; }
    const saved = await r.pcb_Document.save().catch(() => false);
    return {
      __ok: true,
      result: {
        pcbUuid: ${JSON.stringify(pcbUuid)},
        importReturned: ${JSON.stringify(importRes)},
        modalConfirmed,
        pcbComps: comps.length,
        totalPads: pads.length,
        nets: Object.keys(cnt).length,
        unconnectedPads: un,
        saved: saved === true,
      }
    };
  }`;
  return text(unwrap(await cdpEval(confirmSrc)));
});

server.registerTool("pcb_net_summary", { title: "PCB net summary (connectivity ground-truth)", description: "Opens the project's PCB, then counts pads per net via pcb_PrimitivePad.getAll(). Best way to verify schematic connectivity after 'update to PCB'.", inputSchema: {} },
  async () => {
    const src = `async () => { const r=window._EXTAPI_ROOT_; try {
      const proj=await r.dmt_Project.getCurrentProjectInfo();
      let pcbUuid=null; for(const b of (proj.data||[])){ if(b.pcb&&b.pcb.uuid){ pcbUuid=b.pcb.uuid; break; } }
      if(pcbUuid){ await r.dmt_EditorControl.openDocument(pcbUuid); await new Promise(z=>setTimeout(z,700)); }
      const pads=await r.pcb_PrimitivePad.getAll(); const a=Array.isArray(pads)?pads:[]; const cnt={}; let un=0;
      for(const p of a){ if(p.net) cnt[p.net]=(cnt[p.net]||0)+1; else un++; }
      return {__ok:true,result:{pcbUuid, nets:Object.keys(cnt).length, padsByNet:cnt, totalPads:a.length, unconnectedPads:un}};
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
  description: "Reconstruct connectivity WITHOUT sch_Netlist.getNetlist (which hangs) or sch_Net.getAllNets (returns []). Reads wires (.net + polyline), net labels/ports/flags (components with .net + coord) and pins, union-finds coincident coordinates, and merges same-named nets globally. Returns { summary, nets: {net:[designator.pin]}, localNets: unnamed-but-wired pin groups, floatingPins: isolated pins }. Set includePins=false for counts only. Open the schematic page first (works on the active doc).",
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
      const wires=await r.sch_PrimitiveWire.getAll(); const W=Array.isArray(wires)?wires:[];
      const wireNetAt=[];
      for(const w of W){ const L=w.line||[]; const ks=[]; for(let i=0;i+1<L.length;i+=2) ks.push(key(L[i],L[i+1])); ks.forEach(makeSet); for(let i=1;i<ks.length;i++) union(ks[0],ks[i]); if(w.net && ks.length) wireNetAt.push({k:ks[0],net:w.net}); }
      const comps=await r.sch_PrimitiveComponent.getAll(); const C=Array.isArray(comps)?comps:[];
      const pinsAt=[], labelAt=[];
      for(const c of C){
        if(c.componentType==='part'){ const pins=await r.sch_PrimitiveComponent.getAllPinsByPrimitiveId(c.primitiveId); for(const p of (Array.isArray(pins)?pins:[])){ const k=key(p.x,p.y); makeSet(k); pinsAt.push({k, pin:(c.designator||'?')+'.'+(p.pinNumber??p.number)}); } }
        else if(c.net){ const k=key(c.x,c.y); makeSet(k); labelAt.push({k,net:c.net}); }
      }
      const groupNet={};
      const addNet=(k,net)=>{ const rt=find(k); (groupNet[rt]=groupNet[rt]||[]).push(net); };
      for(const w of wireNetAt) addNet(w.k,w.net);
      for(const l of labelAt) addNet(l.k,l.net);
      const netPins={}, unnamedByRoot={};
      for(const it of pinsAt){ const rt=find(it.k); const nets=groupNet[rt]; if(nets && nets.length){ for(const n of new Set(nets)) (netPins[n]=netPins[n]||new Set()).add(it.pin); } else { (unnamedByRoot[rt]=unnamedByRoot[rt]||new Set()).add(it.pin); } }
      const nets={}; for(const n of Object.keys(netPins)) nets[n]=[...netPins[n]].sort();
      const localNets=[], floatingPins=[];
      for(const rt of Object.keys(unnamedByRoot)){ const arr=[...unnamedByRoot[rt]].sort(); if(arr.length>=2) localNets.push(arr); else floatingPins.push(arr[0]); }
      const netNames=Object.keys(nets).sort((a,b)=>nets[b].length-nets[a].length);
      const byNet={}; for(const n of netNames) byNet[n]= ${withPins} ? nets[n] : nets[n].length;
      const summary={ nets:netNames.length, pinsTotal:pinsAt.length, wires:W.length, netLabels:labelAt.length, localNets:localNets.length, floatingPins:floatingPins.length };
      const result={ summary, nets:byNet, localNets: ${withPins} ? localNets : localNets.map(a=>a.length), floatingPins };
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
  description: "Runs inventory/sync_orders.py (or --reprocess) to refresh inventory.json and boxes.json, clears the MCP cache, and returns the updated inventory counts.",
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

server.registerTool("pcb_setup_board", {
  title: "Configure PCB layers, board outline, net classes, and differential pairs",
  description: "Configure copper layer count (2, 4, 6...), draw/replace Board Outline (Layer 11) in mm (centered or bottom-left origin, optional corner radius), create/update DRC net classes and differential pairs, and save the active PCB.",
  inputSchema: {
    widthMm: z.number().optional(),
    heightMm: z.number().optional(),
    cornerRadiusMm: z.number().optional(),
    origin: z.enum(["center", "bottom_left"]).optional(),
    layers: z.number().int().optional(),
    netClasses: z.array(z.object({
      name: z.string(),
      nets: z.array(z.string()),
      color: z.string().optional(),
    })).optional(),
    diffPairs: z.array(z.object({
      name: z.string(),
      pos: z.string(),
      neg: z.string(),
    })).optional(),
    save: z.boolean().optional(),
  },
}, async (cfg) => {
  const src = `async () => {
    const r = window._EXTAPI_ROOT_;
    if (!r) return { __error: "no _EXTAPI_ROOT_" };
    const cfg = ${JSON.stringify(cfg)};
    const out = {};
    try {
      if (cfg.layers !== undefined) {
        const okLayers = await r.pcb_Layer.setTheNumberOfCopperLayers(cfg.layers);
        out.setCopperLayersOk = okLayers;
      }
      out.copperLayers = await r.pcb_Layer.getTheNumberOfCopperLayers();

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
          if (ids.length) await r[ns].delete(ids);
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
          const res = await r.pcb_PrimitivePolyline.create(undefined, 11, poly, 10, false);
          createdOutline = {
            kind: cr > 0 ? "chamfered_polyline" : "rect_polyline",
            id: res?.getState_PrimitiveId?.() ?? res?.primitiveId ?? !!res,
          };
        }
        out.outline = { widthMm: cfg.widthMm, heightMm: cfg.heightMm, cornerRadiusMm: cfg.cornerRadiusMm || 0, x0, y0, x1, y1, removedPrev: removed, createdOutline };
      }

      if (Array.isArray(cfg.netClasses)) {
        const existingNC = (await r.pcb_Drc.getAllNetClasses().catch(() => [])) || [];
        const ncNames = new Set(existingNC.map(c => c.netClassName || c.name || c).filter(Boolean));
        out.netClasses = [];
        for (const nc of cfg.netClasses) {
          try {
            if (!ncNames.has(nc.name)) {
              const res = await r.pcb_Drc.createNetClass(nc.name, nc.nets, nc.color || "#4EA8DE");
              ncNames.add(nc.name);
              out.netClasses.push({ name: nc.name, action: "created", res, nets: nc.nets.length });
            } else {
              const added = [];
              for (const n of nc.nets) {
                const ar = await r.pcb_Drc.addNetToNetClass(nc.name, n);
                added.push({ net: n, ok: ar });
              }
              out.netClasses.push({ name: nc.name, action: "updated", added });
            }
          } catch (e) {
            out.netClasses.push({ name: nc.name, error: e?.message || String(e) });
          }
        }
      }

      if (Array.isArray(cfg.diffPairs)) {
        const existingDP = (await r.pcb_Drc.getAllDifferentialPairs().catch(() => [])) || [];
        const dpNames = new Set(existingDP.map(d => d.differentialPairName || d.name || d).filter(Boolean));
        out.diffPairs = [];
        for (const dp of cfg.diffPairs) {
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

      out.allNetClasses = await r.pcb_Drc.getAllNetClasses().catch(() => null);
      out.allDiffPairs = await r.pcb_Drc.getAllDifferentialPairs().catch(() => null);
      if (cfg.save !== false) {
        out.saved = (await r.pcb_Document.save()) === true;
      }
      return { __ok: true, result: out };
    } catch (e) {
      return { __error: (e?.name ? e.name + ": " : "") + (e?.message || String(e)) };
    }
  }`;
  return text(unwrap(await cdpEval(src, "pcb")));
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
// Coarse steps instead of primitive-by-primitive drawing: the SA placer and Freerouting solve geometry,
// the editor only receives finished results. Each step works in `workDir` (must hold floorplan.json).
const flow = makeFlow({ evalFn: (src) => cdpEval(src), cdpSend: async (m, p) => send(await getConn(), m, p) });
const workDir = z.string().describe("board work directory containing floorplan.json; outputs go to <workDir>/work/");
const flowTool = (name, title, description, inputSchema, fn) =>
  server.registerTool(name, { title, description, inputSchema }, async (a) => {
    try { return text(await fn(a)); } catch (e) { return text({ error: e.message }); }
  });

flowTool("pcb_flow_read_board", "Snapshot PCB components",
  "Write <workDir>/work/board.json: every component's designator, footprint, pose, bbox and pins (with nets). Open the PCB first.",
  { workDir }, ({ workDir }) => flow.readBoard(workDir));

flowTool("pcb_flow_place_optimize", "Optimise placement (simulated annealing)",
  "Run the isolation-aware SA placer on board.json + floorplan.json for several seeds. Cost = HPWL + ratsnest crossings, " +
  "hard limits for overlap, board edge and domain side of the barrier. Writes work/candidates.json; returns top candidates' costs. Does NOT touch the editor.",
  { workDir, seeds: z.number().optional(), iters: z.number().optional(), top: z.number().optional() },
  ({ workDir, ...o }) => flow.placeOptimize(workDir, o));

flowTool("pcb_flow_apply_placement", "Apply a placement candidate",
  "Delete all tracks/vias/pours, then move components to candidate `seed` from work/candidates.json.",
  { workDir, seed: z.number() }, ({ workDir, seed }) => flow.applyPlacement(workDir, seed));

flowTool("pcb_flow_autoroute", "Autoroute with Freerouting",
  "Export Specctra DSN, inject floorplan net_rules + barrier keepout, run Freerouting headless, import the SES and re-apply net widths. " +
  "Returns unrouted count, vias, clearance violations. Set doImport=false to only score.",
  { workDir, passes: z.number().optional(), timeoutSec: z.number().optional(), doImport: z.boolean().optional() },
  ({ workDir, ...o }) => flow.autoroute(workDir, o));

flowTool("pcb_flow_explore", "Route all placement candidates, keep the best",
  "For every candidate in work/candidates.json: apply, route `trials` times (Freerouting is randomised), keep the best run; " +
  "rank candidates by (unrouted, vias, HPWL); re-apply the winner and import its winning SES (deterministic).",
  { workDir, passes: z.number().optional(), timeoutSec: z.number().optional(), trials: z.number().optional().describe("routing runs per candidate (default 3)") }, ({ workDir, ...o }) => flow.explore(workDir, o));

flowTool("pcb_flow_pours", "Create domain pours + rebuild",
  "Replace all pours with floorplan.pours (each on top+bottom, clipped by board outline), then rebuild copper (Shift+B) and wait for fills.",
  { workDir }, ({ workDir }) => flow.pours(workDir));

flowTool("pcb_flow_rebuild_pours", "Rebuild all copper pours",
  "No API exists for this: focuses the PCB canvas and sends the Shift+B hotkey, then waits until every pour has a fill.",
  {}, () => flow.rebuildPours());

flowTool("pcb_flow_silk", "Auto-place silkscreen labels",
  "Normalise designators + free top-silk strings to 0°, measure real text extents, and place each so it never covers a pad or another label " +
  "(bottom silk as fallback for connector pin labels, see floorplan.silk.pin_label_connector).",
  { workDir }, ({ workDir }) => flow.silk(workDir));

flowTool("pcb_flow_stitch", "Add stitching vias",
  "Place floorplan.stitch vias for each pour net at legal sites nearest that net's pads (clear of pads/tracks/vias/bodies/edge).",
  { workDir }, ({ workDir }) => flow.stitch(workDir));

flowTool("pcb_flow_drc", "DRC summary", "Run pcb_Drc.check and return error categories with counts and example messages.",
  {}, () => flow.drc());

flowTool("pcb_flow_metrics", "Routing metrics", "Track segments, length per layer (mm), width histogram, vias per net.",
  {}, () => flow.metrics());

flowTool("pcb_flow_snapshot", "Render PCB view to PNG",
  "Save the current editor view to <workDir>/img/<name>.png. hideLayers temporarily hides layer ids (1 top cu, 3 top silk, 5/7/9 top mask/paste/assembly).",
  { workDir, name: z.string().optional(), hideLayers: z.array(z.number()).optional() }, ({ workDir, ...o }) => flow.snapshot(workDir, o));

flowTool("pcb_flow_save", "Save the active PCB", "pcb_Document.save() on the active PCB document.", {}, () => flow.save());

flowTool("pcb_flow_native_autoroute", "Autoroute using EasyEDA Pro built-in engine (no Java required)",
  "Run EasyEDA Pro V4.1+ pcb_Document.startAutoRouting (ultraFast in-browser or balanced/quality server job) and poll until done.",
  {
    mode: z.enum(["ultraFast", "balanced", "quality"]).optional().describe("Routing engine mode (default ultraFast)"),
    keepExisting: z.boolean().optional().describe("Keep existing tracks/vias (default false)"),
    timeoutSec: z.number().optional().describe("Timeout seconds (default 180)"),
    layers: z.array(z.number()).optional().describe("Optional copper layer IDs e.g. [1,2,15,16]"),
  },
  (o) => flow.nativeAutoroute(o));

const transport = new StdioServerTransport();
if (sharedTab) {
  let closed = false;
  const cleanup = async (exitAfter = false) => {
    if (!closed) {
      closed = true;
      await sharedTab.close().catch(() => {});
    }
    if (exitAfter) process.exit(0);
  };
  process.stdin.once("end", () => { void cleanup(true); });
  process.once("SIGINT", () => { void cleanup(true); });
  process.once("SIGTERM", () => { void cleanup(true); });
}
await server.connect(transport);
