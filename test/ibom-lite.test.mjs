import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  normalizePadShape,
  resolveComponentValue,
  parseOutlinePolygons,
  normalizeIbomData,
  renderIbomHtml,
} from "../src/ibom-lite.mjs";

test("normalizePadShape repairs EasyEDA Pro mm/mil getter quirk on holed pads", () => {
  assert.deepEqual(normalizePadShape(["ELLIPSE", 4.5, 177.2], ["ROUND", 86.61]), ["ELLIPSE", 177.2, 177.2]);
  assert.deepEqual(normalizePadShape(["ELLIPSE", 2.125, 83.7], ["ROUND", 83.66]), ["ELLIPSE", 83.7, 83.7]);
  const slotPad = normalizePadShape(["OVAL", 1.1, 74.8], ["SLOT", 23.622, 51.181]);
  assert.equal(slotPad[0], "OVAL");
  assert.ok(Math.abs(slotPad[1] - 43.307) < 0.05, JSON.stringify(slotPad));
  assert.equal(slotPad[2], 74.8);
  assert.deepEqual(normalizePadShape(["RECT", 21.7, 43.3, 0], null), ["RECT", 21.7, 43.3, 0]);
  assert.deepEqual(normalizePadShape(["ELLIPSE", 9.8, 9.8], null), ["ELLIPSE", 9.8, 9.8]);
});

test("resolveComponentValue skips unresolved EasyEDA templates", () => {
  assert.equal(resolveComponentValue({ name: "={Value}", otherProperty: { Value: "100nF" } }), "100nF");
  assert.equal(resolveComponentValue({ name: "={Manufacturer Part}", manufacturerId: "SS54", otherProperty: {} }), "SS54");
  assert.equal(resolveComponentValue({ name: "={Value}", manufacturerId: "-", otherProperty: { Value: "={Value}" } }), "");
});

test("parseOutlinePolygons decodes Layer 11 line polylines and rectangles", () => {
  const polys = parseOutlinePolygons([
    { layer: 11, polygon: { polygon: [0, 0, "L", 1000, 0, 1000, 500, 0, 500, 0, 0] } },
    { layer: 11, polygon: ["R", 10, 20, 100, 50] },
  ]);
  assert.equal(polys.length, 2);
  assert.equal(polys[0].length, 5);
  assert.deepEqual(polys[0][1], [1000, 0]);
  assert.equal(polys[1].length, 5);
});

test("normalizeIbomData + renderIbomHtml produce compact, valid, XSS-safe HTML", () => {
  const raw = {
    meta: { project: "Test<Board>", pcb: "PCB1" },
    outlinePolylines: [
      { layer: 11, polygon: { polygon: [0, 0, "L", 2362.2, 0, 2362.2, 1968.5, 0, 1968.5, 0, 0] } },
    ],
    comps: [
      {
        des: "C10", fp: "C0603", layer: 2, x: 500, y: 500, rot: 0,
        supplierId: "C6119867", addIntoBom: true,
        otherProperty: { Value: "100nF" },
        pads: [
          { n: "1", x: 472, y: 500, rot: 0, layer: 2, pad: ["RECT", 31.5, 35.4, 0], hole: null, net: "VCC" },
          { n: "2", x: 528, y: 500, rot: 0, layer: 2, pad: ["RECT", 31.5, 35.4, 0], hole: null, net: "GND" },
        ],
      },
      {
        des: "C2", fp: "C0603", layer: 2, x: 700, y: 500, rot: 0,
        supplierId: "C6119867", addIntoBom: true,
        otherProperty: { Value: "100nF" },
        pads: [
          { n: "1", x: 672, y: 500, rot: 0, layer: 2, pad: ["RECT", 31.5, 35.4, 0], hole: null, net: "VCC" },
          { n: "2", x: 728, y: 500, rot: 0, layer: 2, pad: ["RECT", 31.5, 35.4, 0], hole: null, net: "GND" },
        ],
      },
      {
        des: "U1", fp: "FBGA-153", layer: 1, x: 1200, y: 1000, rot: 0,
        supplierId: "", addIntoBom: true,
        otherProperty: { Value: "UFS</script><script>alert(1)" },
        pads: [
          { n: "A1", x: 1200, y: 1000, rot: 0, layer: 1, pad: ["ELLIPSE", 9.8, 9.8], hole: null, net: "" },
        ],
      },
    ],
    holes: [
      { n: "SKT1", x: 827.24, y: 984.17, pad: ["ELLIPSE", 2.125, 83.7], hole: ["ROUND", 83.66], plated: false },
      { n: "SKT5", x: 1280, y: 954.65, pad: ["ELLIPSE", 4.5, 177.2], hole: ["ROUND", 86.61], plated: true },
    ],
    silk: [{ layer: 3, x: 100, y: 100, text: "Hello", fs: 32, rot: 0, mir: false }],
    tracks: [[1, 4, 100, 100, 500, 100]],
    vias: [[500, 100, 10, 6]],
  };

  const norm = normalizeIbomData(raw, { dnp: ["U1"], title: "Test<Board>" });
  assert.deepEqual(norm.comps.map(c => c.des), ["C2", "C10", "U1"]); // natural sort
  assert.equal(norm.summary.front, 1);
  assert.equal(norm.summary.back, 2);
  assert.equal(norm.summary.dnp, 1);
  assert.equal(norm.summary.groups, 2);
  assert.equal(norm.summary.holes, 2);
  assert.equal(norm.holes[0].pd, 2.13);
  assert.equal(norm.holes[1].pd, 4.5);

  const html = renderIbomHtml(norm);
  const size = Buffer.byteLength(html, "utf8");
  assert.ok(size < 60000, `expected < 60KB, got ${size}`);
  assert.ok(!html.includes("</script><script>alert(1)"), "script break-out must be escaped");
  assert.ok(html.includes("\\u003c/script\\u003e"), "escaped closing script tag expected");

  // Validate embedded JavaScript compiles cleanly with zero syntax errors.
  const scripts = [...html.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/g)];
  const jsScripts = scripts.filter(m => !/type="application\/json"/.test(m[0]));
  assert.equal(jsScripts.length, 1);
  new vm.Script(jsScripts[0][1], { filename: "ibom-inline.js" });

  // Validate embedded JSON parses cleanly.
  const jsonMatch = html.match(/<script id="ibom-data" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(jsonMatch);
  const parsed = JSON.parse(jsonMatch[1]);
  assert.equal(parsed.comps.length, 3);
});

async function withMockMcp(fn) {
  const pcb = { uuid: "b", parentProjectUuid: "p", documentType: 3, name: "PCB1" };
  const r = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => pcb },
    dmt_Project: { getCurrentProjectInfo: async () => ({ friendlyName: "DemoProj" }) },
    dmt_Pcb: { getCurrentPcbInfo: async () => pcb },
    sys_FileManager: { getDocumentSource: async () => '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"b"}|' },
    pcb_PrimitivePolyline: { getAll: async () => [{ layer: 11, polygon: { polygon: [0, 0, "L", 1000, 0, 1000, 800, 0, 800, 0, 0] } }] },
    pcb_PrimitiveComponent: {
      getAll: async () => [{
        primitiveId: "c1", designator: "R1", layer: 1, x: 500, y: 400, rotation: 0,
        footprint: { name: "R0603" }, supplierId: "C22356629", addIntoBom: true,
        otherProperty: { Value: "22R" },
      }],
      getAllPinsByPrimitiveId: async () => [],
    },
    pcb_PrimitivePad: {
      getAll: async () => [
        { primitiveId: "c1e1", parentPrimitiveId: "c1", padNumber: "1", x: 472, y: 400, rotation: 0, layer: 1, pad: ["RECT", 30, 30, 0], hole: null, net: "SIG" },
        { primitiveId: "h1", padNumber: "MH1", x: 100, y: 100, rotation: 0, layer: 12, pad: ["ELLIPSE", 3, 118.1], hole: ["ROUND", 118.1], net: "", metallization: false },
      ],
    },
    pcb_Primitive: { getPrimitivesBBox: async () => ({ minX: 440, minY: 370, maxX: 560, maxY: 430 }) },
    pcb_PrimitiveString: { getAll: async () => [{ layer: 3, x: 100, y: 700, text: "DEMO", fontSize: 30, rotation: 0, mirror: false }] },
    pcb_PrimitiveLine: { getAll: async () => [[1, 6, 100, 400, 472, 400]].map(([layer, lineWidth, startX, startY, endX, endY]) => ({ layer, lineWidth, startX, startY, endX, endY })) },
    pcb_PrimitiveVia: { getAll: async () => [{ x: 300, y: 400, diameter: 18, holeDiameter: 10 }] },
    pcb_ManufactureData: {
      getGerberFile: async () => new Blob(["G"]),
      getBomFile: async () => new Blob(["B"]),
      getPickAndPlaceFile: async () => new Blob(["C"]),
      getInteractiveBomFile: async () => { throw new Error("native iBOM should not be called in lite/none modes"); },
    },
  };
  const window = { _EXTAPI_ROOT_: r };
  const context = { window, document: { visibilityState: "visible" }, crypto: globalThis.crypto, TextEncoder, btoa };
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
  const client = new Client({ name: "ibom-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, env, stderr: "pipe",
      args: [fileURLToPath(new URL("../src/index.js", import.meta.url))] }));
    const call = async (name, args) => {
      const resp = await client.callTool({ name, arguments: args });
      assert.equal(Boolean(resp.isError), false, resp.content[0].text);
      return JSON.parse(resp.content[0].text);
    };
    await fn({ call });
  } finally {
    await client.close();
    ws.close();
    await new Promise(resolve => http.close(resolve));
  }
}

test("MCP tools pcb_export_ibom and pcb_export_fab lite/skip-gerber modes", () => withMockMcp(async ({ call }) => {
  const outDir = mkdtempSync(join(tmpdir(), "eda-ibom-"));
  try {
    const standalone = await call("pcb_export_ibom", { outDir, prefix: "Solo", dnp: ["R1"] });
    assert.equal(standalone.file.mode, "lite");
    assert.equal(standalone.summary.totalComponents, 1);
    assert.equal(standalone.summary.dnp, 1);
    assert.equal(standalone.summary.holes, 1);
    assert.ok(existsSync(standalone.file.path));
    assert.ok(standalone.file.size < 60000);

    const fabLite = await call("pcb_export_fab", { outDir, prefix: "Lite", ibom: "lite", includeGerber: false });
    assert.deepEqual(fabLite.errors, []);
    assert.equal(fabLite.audit.status, "skipped");
    assert.equal(fabLite.files.some(f => f.kind === "gerber"), false);
    assert.equal(fabLite.files.find(f => f.kind === "ibom")?.mode, "lite");

    const fabNone = await call("pcb_export_fab", { outDir, prefix: "NoIbom", ibom: "none", includeGerber: false });
    assert.deepEqual(fabNone.errors, []);
    assert.equal(fabNone.files.some(f => f.kind === "ibom"), false);
    assert.equal(fabNone.files.some(f => f.kind === "gerber"), false);
  } finally {
    for (const entry of readdirSync(outDir, { withFileTypes: true })) {
      assert.ok(entry.isFile());
      unlinkSync(join(outDir, entry.name));
    }
    rmdirSync(outDir);
  }
}));
