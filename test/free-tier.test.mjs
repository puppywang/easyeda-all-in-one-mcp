import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { makeFlow } from "../pcb-flow/flow.mjs";
import { FREE_TIER, crossesFreeLine, evaluateFreeTier, guardPaidProcess, raiseViaRules, viaMinimaMm } from "../pcb-flow/free-tier.mjs";

const clone = (x) => JSON.parse(JSON.stringify(x));
const rules = (hole, outer, unit = "mm") => ({ Physics: { "Via Size": { viaSize: { unit, isSetDefault: true, form: {
  viaInnerdiameterMin: hole, viaInnerdiameterDefault: hole, viaInnerdiameterMax: unit === "mm" ? 6.3 : 248,
  viaOuterdiameterMin: outer, viaOuterdiameterDefault: outer, viaOuterdiameterMax: unit === "mm" ? 10 : 393.7 } } },
  "Differential Pair": { differentialPair: { form: { strokeWidthTables: {}, diffPairSpacingTables: {}, differentailPairLenTolerMax: 1 } } } } });
const via = (hole, outer) => ({ holeDiameter: hole / 0.0254, diameter: outer / 0.0254 });
const facts = (o = {}) => ({ boardMm: { width: 60, height: 50 }, copperLayers: 4, vias: [{ holeMm: 0.3, outerMm: 0.5, count: 40 }],
  padHoles: [{ holeMm: 1, count: 30 }], viaRule: { holeMm: 0.2999994, outerMm: 0.499999 }, errors: {}, ...o });
const now = new Date(FREE_TIER.checkedOn);

function board({ w = 60, h = 50, layers = 4, vias = [via(0.3, 0.5)], hole = 0.2999994, outer = 0.499999 } = {}) {
  const calls = { overwrite: 0, save: 0, via: 0, links: 0 }, state = { rules: rules(hole, outer), layers, calls };
  const mil = 1 / 0.0254, stroke = 10;
  state.r = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: "b", parentProjectUuid: "p", documentType: 3 }) },
    pcb_Layer: { getTheNumberOfCopperLayers: async () => state.layers, setTheNumberOfCopperLayers: async (n) => { state.layers = n; return true; } },
    pcb_PrimitiveLine: { getAll: async () => [{ layer: 1, primitiveId: "track", lineWidth: 900 }] },
    pcb_PrimitiveArc: { getAll: async () => [] },
    pcb_PrimitivePolyline: { getAll: async () => [{ layer: 11, primitiveId: "edge", lineWidth: stroke }] },
    pcb_Primitive: { getPrimitivesBBox: async (ids) => { assert.equal(ids.join(), "edge");
      return { minX: -stroke / 2, minY: -stroke / 2, maxX: w * mil + stroke / 2, maxY: h * mil + stroke / 2 }; } },
    pcb_PrimitiveVia: { getAll: async () => vias, create: async () => { calls.via++; return {}; } },
    pcb_PrimitivePad: { getAll: async () => [{ primitiveId: "u1p1", hole: ["ROUND", 40, 40] }, { primitiveId: "smd", hole: null }] },
    pcb_PrimitiveComponent: { getAll: async () => [{ primitiveId: "u1" }],
      getAllPinsByPrimitiveId: async () => [{ primitiveId: "u1p1", hole: ["ROUND", 40, 40] }, { primitiveId: "u1p2", hole: ["SLOT", 23.6, 51.2] }] },
    pcb_Drc: { getCurrentRuleConfiguration: async () => clone(state.rules), getCurrentRuleConfigurationName: async () => "custom",
      getRuleConfiguration: async () => rules(0.15, 0.25),
      overwriteCurrentRuleConfiguration: async (c) => { calls.overwrite++; state.rules = clone(c.config || c); return true; },
      saveRuleConfiguration: async () => true, getAllNetClasses: async () => [], getAllDifferentialPairs: async () => [], check: async () => [] },
    pcb_Document: { save: async () => { calls.save++; return true; } },
    pcb_ManufactureData: { getPcbOrderUrl: async () => { calls.links++; return "https://example.invalid/pcb"; } },
  };
  return state;
}

async function withServer(state, fn) {
  const context = { window: { _EXTAPI_ROOT_: state.r }, document: { visibilityState: "visible" } };
  const http = createServer((req, res) => res.end(JSON.stringify([{ type: "page", url: "https://pro.lceda.cn/editor",
    webSocketDebuggerUrl: "ws://127.0.0.1:" + http.address().port }])));
  const ws = new WebSocketServer({ server: http });
  ws.on("connection", (socket) => socket.on("message", async (data) => {
    const { id, method, params } = JSON.parse(data);
    try {
      const value = method === "Runtime.evaluate" ? await runInNewContext(params.expression, context) : true;
      socket.send(JSON.stringify({ id, result: { result: { value } } }));
    } catch (e) { socket.send(JSON.stringify({ id, result: { exceptionDetails: { text: String(e) } } })); }
  }));
  await new Promise((done) => http.listen(0, "127.0.0.1", done));
  const env = { ...process.env, EASYEDA_CDP_HOST: "127.0.0.1", EASYEDA_CDP_PORT: String(http.address().port) };
  delete env.EASYEDA_CHROME_TABS_MCP;
  const client = new Client({ name: "free-tier-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, env, stderr: "pipe",
      args: [fileURLToPath(new URL("../src/index.js", import.meta.url))] }));
    await fn(async (name, args = {}, error = false) => {
      const response = await client.callTool({ name, arguments: args }), raw = response.content[0].text;
      assert.equal(Boolean(response.isError), error, raw);
      try { return JSON.parse(raw); } catch { return raw; }
    });
  } finally {
    await client.close();
    for (const socket of ws.clients) socket.terminate();
    await new Promise((done) => ws.close(done));
    await new Promise((done) => http.close(done));
  }
}

test("verdicts separate documented limits, possible charges and unread data", () => {
  const run = (o) => evaluateFreeTier(facts(o), { now });
  const free = run();
  assert.equal(free.verdict, "no_charge_found");
  assert.deepEqual([free.overLimit, free.mayCharge, free.unknown, free.warnings], [[], [], [], []]);
  assert.match(free.note, /not a promise/);
  assert.ok(free.confirmOnOrderPage.includes("thickness 1.6 mm"));

  const small = run({ vias: [{ holeMm: 0.15, outerMm: 0.25, count: 65 }, { holeMm: 0.3, outerMm: 0.5, count: 2 }] });
  assert.equal(small.verdict, "may_charge");
  assert.deepEqual(small.mayCharge.map((x) => [x.item, x.count, x.sizes]), [["via holes", 65, ["65 x 0.15/0.25 mm"]]]);
  assert.equal(run({ vias: [{ holeMm: 0.3, outerMm: 0.45, count: 1 }] }).mayCharge[0].item, "via outer diameter");
  assert.equal(run({ padHoles: [{ holeMm: 0.2, count: 3 }] }).mayCharge[0].item, "pad holes");

  assert.equal(run({ boardMm: { width: 100.01, height: 10 } }).verdict, "no_charge_found");
  assert.equal(run({ boardMm: { width: 100.1, height: 50 } }).verdict, "over_free_limits");
  assert.equal(run({ boardMm: { width: 9.5, height: 50 } }).verdict, "over_free_limits");
  assert.equal(run({ copperLayers: 8 }).overLimit[0].item, "copper layers");

  const blind = run({ vias: undefined, errors: { vias: "boom" } });
  assert.equal(blind.verdict, "unknown");
  assert.deepEqual(blind.unknown, [{ item: "via holes", error: "boom" }]);
  assert.match(run({ viaRule: { holeMm: 0.15, outerMm: 0.25 } }).warnings[0], /below the free line/);
  assert.match(evaluateFreeTier(facts(), { now: new Date(+now + 91 * 86400000) }).warnings[0], /91 days ago/);
});

test("via rules: units, tighten only, and the line can be crossed only once with approval", async () => {
  assert.ok(Math.abs(viaMinimaMm(rules(7, 15, "mil")).holeMm - 0.1778) < 1e-9);
  assert.equal(viaMinimaMm({ config: rules(0.2, 0.4) }).holeMm, 0.2);
  assert.equal(viaMinimaMm({ CopperAnalysis: null }), null);
  assert.throws(() => viaMinimaMm(rules(1, 2, "inch")), /Unreadable/);
  const mil = rules(7, 15, "mil");
  assert.equal(raiseViaRules(mil, 0.3, 0.5), 4);
  assert.ok(Math.abs(viaMinimaMm(mil).holeMm - 0.3) < 1e-9);
  const already = rules(0.2999994, 0.6);
  assert.equal(raiseViaRules(already, 0.3, 0.5), 0);
  assert.equal(viaMinimaMm(already).outerMm, 0.6);

  const free = { holeMm: 0.2999994, outerMm: 0.499999 }, paid = { holeMm: 0.15, outerMm: 0.25 };
  assert.equal(crossesFreeLine(paid, free), true);
  assert.equal(crossesFreeLine(paid, null), true);
  assert.equal(crossesFreeLine(paid, paid), false);
  assert.equal(crossesFreeLine({ holeMm: 0.2, outerMm: 0.4 }, paid), false);
  assert.equal(crossesFreeLine(free, { holeMm: 0.4, outerMm: 0.8 }), false);

  const write = { namespace: "pcb_Drc", method: "overwriteCurrentRuleConfiguration", args: [rules(0.15, 0.25)] };
  let reads = 0;
  const readRules = async () => { reads++; return rules(0.3, 0.5); };
  await assert.rejects(guardPaidProcess({ ...write, readRules }), /Not executed[\s\S]*ask the user/);
  await assert.rejects(guardPaidProcess({ ...write, approval: "  ", readRules }), /Not executed/);
  await assert.rejects(guardPaidProcess({ ...write, readRules: async () => { throw new Error("x"); } }), /unreadable/);
  await guardPaidProcess({ ...write, approval: "user: pay for it", readRules });
  assert.equal(reads, 2);
  await guardPaidProcess({ namespace: "pcb_Drc", method: "check", args: [], readRules });
  await guardPaidProcess({ ...write, args: [rules(0.3, 0.5)], readRules });
  await assert.rejects(guardPaidProcess({ namespace: "pcb_PrimitiveVia", method: "modify", args: ["v", { holeDiameter: 8 }], readRules }), /0\.203\/\(unchanged\)/);
  assert.equal(reads, 3);
});

test("the live check reads the board without writing, and reports what it cannot read", async () => {
  const state = board({ vias: [via(0.15, 0.25), via(0.15, 0.25), via(0.3, 0.5)] });
  await withServer(state, async (call) => {
    const paid = await call("pcb_free_check");
    assert.equal(paid.verdict, "may_charge");
    assert.deepEqual(paid.mayCharge[0].sizes, ["2 x 0.15/0.25 mm"]);
    assert.ok(paid.ok.includes("board size 60 x 50 mm"), JSON.stringify(paid.ok));
    assert.ok(paid.ok.includes("pad holes: all >= 0.3 mm"));
    const order = await call("pcb_order_jlc");
    assert.equal(order.freeCheck.verdict, "may_charge");
    assert.equal(Object.keys(order)[0], "freeCheck");
    assert.equal(order.pcbOrderUrl, "https://example.invalid/pcb");
    state.r.pcb_PrimitiveVia.getAll = async () => { throw new Error("via read failed"); };
    assert.equal((await call("pcb_free_check")).verdict, "unknown");
    state.r.dmt_SelectControl.getCurrentDocumentInfo = async () => ({ documentType: 1 });
    assert.match((await call("pcb_free_check", {}, true)).error, /No active PCB/);
    assert.deepEqual(state.calls, { overwrite: 0, save: 0, via: 0, links: 1 });
  });
});

test("generic calls cannot loosen vias below the free line without the user's words", async () => {
  const state = board();
  await withServer(state, async (call) => {
    const write = { namespace: "pcb_Drc", method: "overwriteCurrentRuleConfiguration", args: [rules(0.15, 0.25)] };
    assert.match(await call("eda_call", write, true), /Not executed/);
    assert.match(await call("eda_call", { namespace: "pcb_PrimitiveVia", method: "create", args: ["GND", 0, 0, 5.9, 9.84] }, true), /Not executed/);
    assert.deepEqual([state.calls.overwrite, state.calls.via], [0, 0]);
    await call("eda_call", { namespace: "pcb_PrimitiveVia", method: "create", args: ["GND", 0, 0, 11.811, 19.685] });
    await call("eda_call", { ...write, paidProcessApproval: "user: small holes are fine, I will pay" });
    await call("eda_call", { namespace: "pcb_PrimitiveVia", method: "create", args: ["GND", 0, 0, 5, 9.843] }, true); // smaller than what was approved
    await call("eda_call", { namespace: "pcb_PrimitiveVia", method: "create", args: ["GND", 0, 0, 5.906, 9.843] });
    assert.deepEqual([state.calls.overwrite, state.calls.via], [1, 2]);
  });
});

test("costTarget tightens the via rule, verifies it before saving and refuses boards outside the range", async () => {
  const state = board({ hole: 0.15, outer: 0.25 });
  await withServer(state, async (call) => {
    assert.match(await call("pcb_setup_board", { costTarget: "jlc_free", widthMm: 120, heightMm: 50, layers: 8 }, true), /Nothing changed.*widthMm 120.*layers 8/);
    assert.equal(state.layers, 4);
    const done = await call("pcb_setup_board", { costTarget: "jlc_free" });
    assert.equal(done.costTarget.changedValues, 4);
    assert.deepEqual(done.costTarget.viaRuleMm, { holeMm: 0.3, outerMm: 0.5 });
    assert.equal(done.saved, true);
    assert.equal((await call("pcb_setup_board", { costTarget: "jlc_free" })).costTarget.changedValues, 0);
    assert.deepEqual([state.calls.overwrite, state.calls.save], [1, 2]);
    // A cloned preset carries its own, smaller via sizes.
    const preset = { rulePreset: "capability", diffPairLenToleranceMm: 60 };
    assert.match(await call("pcb_setup_board", preset, true), /Not executed/);
    assert.equal(state.calls.overwrite, 1);
    await call("pcb_setup_board", { ...preset, costTarget: "jlc_free" });
    assert.equal(viaMinimaMm(state.rules).holeMm, 0.3);
    state.rules = rules(0.15, 0.25);
    state.r.pcb_Drc.overwriteCurrentRuleConfiguration = async () => false;
    const saves = state.calls.save;
    assert.match(await call("pcb_setup_board", { costTarget: "jlc_free" }, true), /did not take/);
    assert.equal(state.calls.save, saves);
  });
});

test("the DRC gate reports cost beside the fab limits without changing pass", async () => {
  const state = board({ vias: [via(0.15, 0.25)] }), dir = mkdtempSync(join(tmpdir(), "eda-free-"));
  const evalFn = async (src) => clone(await runInNewContext(`(${src})()`, { window: { _EXTAPI_ROOT_: state.r } }));
  try {
    const flow = makeFlow({ evalFn });
    const gate = await flow.drcGate(dir, { baseline: "none", rebuild: false });
    assert.equal(gate.pass, true);
    assert.equal(gate.freeTier.verdict, "may_charge");
    if (!gate.rules.error) assert.equal(gate.rules.freeLine.viaHoleMm, 0.3); // needs free-router
    state.r.pcb_PrimitiveVia.getAll = async () => undefined;
    assert.equal((await flow.drcGate(dir, { baseline: "none", rebuild: false, rules: false })).freeTier.verdict, "unknown");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
