// Exercise the actual stdio schemas, CDP expressions and the jobs retained in the page.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { makeWireJobs } from "../src/wire-jobs.mjs";
import { fabSnapshot, checkFab } from "../src/fab-check.mjs";

const page = { uuid: "s", parentProjectUuid: "p", documentType: 1 };
const pcb = { ...page, uuid: "b", documentType: 3 };
const item = { px: 0, py: 0, ex: 50, ey: 0, net: "A" };

function editor() {
  const r = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => page },
    sch_PrimitiveComponent: { getAll: async () => [], createNetPort: async () => ({}) },
    sch_PrimitiveWire: { getAll: async () => [], create: async () => ({}) },
  };
  const window = { _EXTAPI_ROOT_: r };
  const context = { window, document: { visibilityState: "visible" }, crypto: globalThis.crypto, TextEncoder, btoa,
    setTimeout, clearTimeout };
  const evaluate = async src => JSON.parse(JSON.stringify(await runInNewContext("(" + src + ")()", context)));
  return { r, window, context, evaluate };
}

async function withClient(fn) {
  const { r, window, context } = editor();
  const http = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify([{ type: "page", url: "https://pro.lceda.cn/editor",
      webSocketDebuggerUrl: "ws://127.0.0.1:" + http.address().port }]));
  });
  const ws = new WebSocketServer({ server: http });
  ws.on("connection", socket => socket.on("message", async data => {
    const { id, method, params } = JSON.parse(data);
    try {
      const value = method === "Runtime.evaluate" ? await runInNewContext(params.expression, context) : true;
      socket.send(JSON.stringify({ id, result: { result: { value } } }));
    } catch (e) {
      socket.send(JSON.stringify({ id, result: { exceptionDetails: { text: String(e) } } }));
    }
  }));
  await new Promise(resolve => http.listen(0, "127.0.0.1", resolve));
  const env = { ...process.env, EASYEDA_CDP_HOST: "127.0.0.1", EASYEDA_CDP_PORT: String(http.address().port) };
  delete env.EASYEDA_CHROME_TABS_MCP;
  const client = new Client({ name: "editor-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, env, stderr: "pipe",
      args: [fileURLToPath(new URL("../src/index.js", import.meta.url))] }));
    const call = async (name, args, error = false) => {
      const response = await client.callTool({ name, arguments: args });
      const raw = response.content[0].text;
      assert.equal(Boolean(response.isError), error, raw);
      try { return JSON.parse(raw); } catch { return raw; }
    };
    await fn({ r, window, call, client });
  } finally {
    await client.close();
    for (const socket of ws.clients) socket.terminate();
    await new Promise(resolve => ws.close(resolve));
    await new Promise(resolve => http.close(resolve));
  }
}

test("stdio project tools wait, resume, reject an identity change and resolve the PCB from the same project", () =>
  withClient(async ({ r, call, client }) => {
    const { tools } = await client.listTools();
    for (const name of ["project_info", "project_create"]) {
      assert.equal(tools.find(t => t.name === name).inputSchema.properties.timeoutMs.maximum, 50000);
    }
    const project = { uuid: "p", data: [{ pcb: { uuid: "b" } }] };
    let writes = 0, release, current;
    r.dmt_Project = {
      createProject: async () => { writes++; return "p"; },
      openProject: () => new Promise(resolve => { release = () => { current = project; resolve(true); }; }),
      getReadyState: async () => current ? "ready" : "notLoaded",
      waitForReady: async uuid => !uuid || uuid === current?.uuid,
      getCurrentProjectInfo: async () => current,
    };
    assert.equal(await call("project_info", {}), null);
    const args = { name: "demo", friendlyName: "Fixture" };
    assert.match(await call("project_create", { ...args, timeoutMs: 25 }, true), /PROJECT_PENDING.*projectUuid=p/);
    release();
    assert.deepEqual(await call("project_create", args), { projectUuid: "p", current: project });
    assert.deepEqual(await call("project_info", { projectUuid: "p" }), project);
    r.dmt_EditorControl = { openDocument: async id => id + "@p" };
    r.dmt_SelectControl.getCurrentDocumentInfo = async () => pcb;
    r.pcb_PrimitivePad = { getAll: async () => [{ net: "GND" }] };
    assert.equal((await call("pcb_net_summary", {})).pcbUuid, "b");
    current = { uuid: "other" };
    assert.match(await call("project_create", args, true), /Created projectUuid=p.*PROJECT_NOT_READY/);
    assert.equal(writes, 1);
  }));

test("wire batch stays queryable across a timeout, refuses concurrent writes and never replays", () => withClient(async ({ r, window, call }) => {
  let resolveWire, writes = 0, flags = 0;
  r.sch_PrimitiveWire.create = async () => { writes++; return new Promise(resolve => { resolveWire = resolve; }); };
  r.sch_PrimitiveComponent.createNetPort = async () => { flags++; return {}; };
  const args = { items: [item], batchId: "a", waitMs: 0 };
  const pending = await call("sch_wire_batch", args, true);
  assert.equal(pending.state, "pending");
  assert.equal(pending.current.stage, "wire");
  assert.equal((await call("sch_wire_batch", args, true)).jobId, pending.jobId);
  assert.match(await call("sch_wire_batch", { ...args, batchId: "b" }, true), /still running/);
  assert.match(await call("sch_wire_batch", { ...args, items: [{ ...item, net: "B" }] }, true), /already used/);
  resolveWire({});
  const done = await call("sch_wire_batch_status", { jobId: pending.jobId, waitMs: 1000 });
  assert.equal(done.state, "done");
  assert.deepEqual(done.completed, [0]);
  assert.equal(done.created, 1);
  assert.equal((await call("sch_wire_batch", args)).state, "done");
  window.__mcpJobs = {};
  assert.equal((await call("sch_wire_batch", args, true)).state, "missing");
  assert.deepEqual([writes, flags], [1, 1]);
}));

test("wire partial failure records the original item index and stops before the next write", () => withClient(async ({ r, call }) => {
  let calls = 0, active = page;
  r.dmt_SelectControl.getCurrentDocumentInfo = async () => active;
  r.sch_PrimitiveWire.create = async () => { calls++; active = pcb; return {}; };
  const items = [{ ...item, net: "GND", py: 100, ey: 100 }, item];
  const first = await call("sch_wire_batch", { items, waitMs: 1000 }, true);
  assert.equal(first.state, "error");
  assert.match(first.error, /Active schematic changed/);
  assert.equal(first.current.idx, 1);
  assert.equal(first.current.segments, 1);
  assert.equal(first.current.stage, "label");
  active = page;
  const second = await call("sch_wire_batch", { items }, true);
  assert.equal(second.jobId, first.jobId);
  assert.equal(calls, 1);
  r.sch_PrimitiveWire.create = async () => undefined;
  const third = await call("sch_wire_batch", { items, batchId: "fresh", waitMs: 1000 }, true);
  assert.match(third.error, /No wire returned/);
}));

test("ambiguous dispatch then process reconnect reuses the page job", async () => {
  const { window, evaluate } = editor();
  window.counter = 0;
  const jobs = makeWireJobs(async src => {
    const result = await evaluate(src);
    if (src.includes("jobs = ")) throw new Error("transport timeout");
    return result;
  });
  const fn = "() => ++window.counter";
  const started = await jobs.submit([item], "a", fn);
  assert.equal(started.state, "unknown");
  const reconnected = makeWireJobs(evaluate);
  assert.equal((await reconnected.submit([item], "a", fn)).state, "done");
  assert.equal(window.counter, 1);
  await assert.rejects(reconnected.submit([], "a", fn), /already used/);
});

test("net classes validate color, mutation, member readback and save independently", () => withClient(async ({ r, call }) => {
  let classes = [], saves = 0;
  r.pcb_Layer = { getTheNumberOfCopperLayers: async () => 4 };
  r.dmt_SelectControl.getCurrentDocumentInfo = async () => pcb;
  r.pcb_Document = { save: async () => { saves++; return true; } };
  const drc = r.pcb_Drc = { getAllNetClasses: async () => classes, getAllDifferentialPairs: async () => [],
    createNetClass: async () => undefined };
  const args = { netClasses: [{ name: "POWER", nets: ["VCC", "GND"], color: "#4ad" }] };
  const failed = await call("pcb_setup_board", args, true);
  assert.equal(failed.netClasses?.[0].action, "failed", JSON.stringify(failed));
  drc.createNetClass = async () => true;
  assert.equal((await call("pcb_setup_board", args, true)).netClassesVerified, false);
  assert.equal(saves, 0);
  drc.createNetClass = async (name, nets, color) => { classes.push({ name, nets, color }); return true; };
  const pass = await call("pcb_setup_board", args);
  assert.equal(pass.netClasses[0].action, "created");
  assert.deepEqual(pass.allNetClasses[0].color, { r: 68, g: 170, b: 221, alpha: 1 });
  assert.equal((await call("pcb_setup_board", args)).netClasses[0].action, "unchanged");
  classes[0].nets = ["VCC"];
  drc.addNetToNetClass = async () => true;
  assert.deepEqual((await call("pcb_setup_board", args, true)).netClasses[0].missing, ["GND"]);
  drc.addNetToNetClass = async (_, net) => { classes[0].nets.push(net); return true; };
  r.pcb_Document.save = async () => { classes = []; return true; };
  const lost = await call("pcb_setup_board", args, true);
  assert.equal(lost.saved, true);
  assert.equal(lost.netClassesVerified, false);
  assert.equal(lost.netClasses[0].action, "failed");
  assert.match(await call("pcb_setup_board", { netClasses: [{ ...args.netClasses[0], color: "#zz0" }] }, true), /[Ii]nvalid/);
}));

test("netlist separates NC, actual float and NC on named, local and dangling wires", () => withClient(async ({ r, call, client }) => {
  const tools = (await client.listTools()).tools;
  assert.ok(tools.find(t => t.name === "pcb_export_fab").inputSchema.properties.assembly);
  const pins = [0, 10, 20, 30, 40, 50].map((x, i) => ({ x, y: 0, pinNumber: i + 1, noConnected: ![1, 5].includes(i) }));
  r.sch_PrimitiveComponent.getAll = async () => [{ componentType: "part", designator: "U1", primitiveId: "p" }];
  r.sch_PrimitiveComponent.getAllPinsByPrimitiveId = async () => pins;
  r.sch_PrimitiveWire.getAll = async () => [{ line: [20, 0, 20, 10], net: "VCC" }, { line: [[30, 0, 30, 10], [40, 0, 50, 0]] }];
  const result = await call("sch_build_netlist", {});
  assert.deepEqual(result.floatingPins, ["U1.1", "U1.2", "U1.4"]);
  assert.deepEqual(result.ncPins, ["U1.1"]);
  assert.deepEqual(result.unresolvedPins, ["U1.2"]);
  assert.deepEqual(result.ncConflicts, ["U1.3", "U1.4", "U1.5"]);
  const marks = await call("sch_nc_audit", {});
  assert.equal(marks.ncPinCount, 4);
  assert.deepEqual(marks.ncByComponent, { U1: [1, 3, 4, 5] });
  const compact = await call("sch_build_netlist", { includePins: false });
  assert.deepEqual(compact.summary, result.summary);
  assert.equal(compact.ncPins, undefined);
}));

test("fab export binds to the PCB and never uses missing files from a previous export", async () => {
  const { r, evaluate } = editor();
  r.dmt_SelectControl.getCurrentDocumentInfo = async () => pcb;
  r.dmt_Pcb = { getCurrentPcbInfo: async () => pcb };
  r.sys_FileManager = { getDocumentSource: async () => '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"b"}|' };
  const before = await fabSnapshot(evaluate, true);
  assert.match(before.fingerprint.sha256, /^[0-9a-f]{64}$/);
  await assert.rejects(fabSnapshot(evaluate, false, { ...before.identity, documentUuid: "other" }), /changed/);
  assert.equal((await checkFab({}, ".", "a", { dnp: ["R3"] })).status, "blocked");
});

const python = (...args) => execFileSync(process.env.PYTHON || "python", ["-B", "-X", "utf8", ...args],
  { encoding: "utf8", timeout: 15000, windowsHide: true, stdio: "pipe" });
const fileCases = fileURLToPath(new URL("eda_file_cases.py", import.meta.url));

test("DSN transforms and manufacturing file cases", () => {
  python(fileCases);
});

test("actual export keeps original bytes, filters in a separate ZIP, and blocks a stale or changed board", () => withClient(async ({ r, call }) => {
  const files = JSON.parse(python(fileCases, "--fixture"));
  const outDir = mkdtempSync(join(tmpdir(), "eda-fab-"));
  const file = k => async () => new Blob([Buffer.from(files[k], "base64")]);
  const args = { outDir, ibom: "native", assembly: { dnp: ["R2"] } };
  r.dmt_SelectControl.getCurrentDocumentInfo = async () => pcb;
  r.dmt_Pcb = { getCurrentPcbInfo: async () => pcb };
  let version = 0;
  r.sys_FileManager = { getDocumentSource: async () => '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"b"}|\n' + version };
  const m = r.pcb_ManufactureData = { getGerberFile: file("gerber"), getBomFile: file("bom"), getPickAndPlaceFile: file("cpl"),
    getInteractiveBomFile: async () => new Blob(["x".repeat(300000)]) };
  try {
    const raw = await call("pcb_export_fab", { outDir, ibom: "native" });
    assert.equal(raw.audit.status, "review", JSON.stringify(raw));
    assert.equal(raw.audit.bundle, undefined);
    assert.equal(raw.files.find(f => f.kind === "ibom").chunks, 2);
    const result = await call("pcb_export_fab", args);
    assert.deepEqual(result.errors, []);
    assert.equal(result.audit.status, "derived");
    for (const f of result.files.filter(f => f.kind !== "ibom"))
      assert.equal(readFileSync(f.path).toString("base64"), files[f.kind]);
    python("-c", "import sys, zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None and len(z.namelist())==5 and 'R2' not in z.read('CPL.csv').decode('utf-16')", result.audit.bundle);
    m.getBomFile = async () => undefined;
    assert.match((await call("pcb_export_fab", args, true)).audit.error, /Missing from current export/);
    m.getBomFile = async () => { version++; return file("bom")(); };
    assert.match((await call("pcb_export_fab", args, true)).audit.error, /changed during export/);
    assert.equal(readdirSync(outDir).filter(f => f.includes("assembly-only")).length, 1);
  } finally {
    for (const entry of readdirSync(outDir, { withFileTypes: true })) {
      assert.ok(entry.isFile() && entry.name.startsWith("PCB_Fab_"));
      unlinkSync(join(outDir, entry.name));
    }
    rmdirSync(outDir);
  }
}));
