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
import { MULTI_PRESET, layerCoverage, layerRules, verifyLayerRules } from "../src/layer-rules.mjs";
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

const twoLayer = "JLCPCB Capability(Two Layers Board)";
const innerWidth = "copperThickness0.5oz", innerClearance = "copperThicknessInner0.5oz";

function factoryBoard(options = {}) {
  const state = board({ layers: 2, ...options });
  const preset = rules(0.2, 0.3);
  const axes = { row: ["Track", "Via"], column: ["Track", "Via"], unit: "mm" };
  state.rules.Physics.Track = { copperThickness1oz: { unit: "mm", isSetDefault: true,
    form: { data: { 1: { minValue: 0.127, defaultValue: 0.254, maxValue: 2.54 } } } } };
  state.rules.Spacing = { "Safe Spacing": { copperThickness1oz: { ...axes, isSetDefault: true,
    tables: { 1: { content: [[0.1], [0.16, 0.25]] } } } } };
  state.rules.Analysis = { enabled: true };
  preset.Physics.Track = {
    [innerWidth]: { unit: "mm", form: { strokeWidthMin: 0.089 } },
    copperThickness1oz: { unit: "mm", form: { strokeWidthMin: 0.102 } },
  };
  preset.Spacing = { "Safe Spacing": {
    [innerClearance]: { ...axes, table: [[0.089], [0.2, 0.3]] },
    copperThickness1oz: { ...axes, table: [[0.102], [0.14, 0.3]] },
  } };
  state.preset = clone(preset);
  state.name = twoLayer;
  state.r.pcb_Drc.getCurrentRuleConfigurationName = async () => state.name;
  state.r.pcb_Drc.getRuleConfiguration = async name => {
    assert.equal(name, MULTI_PRESET);
    return { config: clone(state.preset) };
  };
  return state;
}

test("stricter via targets preserve the factory floor, preview the delta and persist exactly once", async () => {
  const state = factoryBoard({ layers: 4 });
  const viaMinimumMm = { holeMm: 0.3048, outerMm: 0.6096 };
  const args = { costTarget: "jlc_free", viaMinimumMm };
  const before = clone(state.rules);
  await withServer(state, async call => {
    assert.match(await call("pcb_setup_board", { viaMinimumMm }, true), /requires costTarget/);
    for (const [holeMm, outerMm] of [[0.2, 0.6], [0.35, 0.5], [0.3, 0.49]]) {
      assert.match(await call("pcb_setup_board", { ...args, viaMinimumMm: { holeMm, outerMm } }, true), /prototype minima/);
    }
    const preview = await call("pcb_setup_board", { ...args, previewLayerRules: true });
    assert.deepEqual(preview.costTarget.requestedMm, viaMinimumMm);
    assert.equal(preview.costTarget.changedValues, 4);
    assert.deepEqual(state.rules, before);
    assert.equal(state.calls.save, 0);
    const done = await call("pcb_setup_board", args);
    assert.deepEqual(done.costTarget.viaRuleMm, viaMinimumMm);
    assert.equal(done.costTarget.changedValues, 4);
    assert.equal(done.saved, true);
    assert.equal((await call("pcb_setup_board", { ...args, previewLayerRules: true })).costTarget.changedValues, 0);
    assert.equal(state.calls.overwrite, 1);
    assert.equal(state.calls.save, 1);
  });
});

test("invalid second via row leaves the entire rules object unchanged", () => {
  const config = rules(11, 19, "mil");
  const vias = config.Physics["Via Size"];
  vias.other = rules(0.48, 0.55).Physics["Via Size"].viaSize;
  const initial = clone(config);
  assert.throws(() => raiseViaRules(config, 0.3048, 0.6096, 0.2), /allowance/);
  assert.deepEqual(config, initial);
  vias.other.form.viaInnerdiameterMax = 0.28;
  assert.throws(() => raiseViaRules(config, 0.3048, 0.6096), /maximum/);
  assert.deepEqual(vias.viaSize, initial.Physics["Via Size"].viaSize);
});

test("preview of factory rules changes nothing, even with save, layers and via upgrades requested", async () => {
  const state = factoryBoard({ hole: 0.2, outer: 0.3 }), original = clone(state.rules);
  await withServer(state, async call => {
    const view = await call("pcb_setup_board", { previewLayerRules: true, layers: 4, costTarget: "jlc_free", save: true });
    assert.equal(view.copperLayers, 2);
    assert.equal(view.layerRules.mode, "merge");
    assert.deepEqual(view.layerRules.added, [innerWidth, innerClearance]);
    assert.equal(view.costTarget.changedValues, 4);
    assert.equal(state.layers, 2);
    assert.deepEqual(state.rules, original);
    assert.deepEqual([state.calls.overwrite, state.calls.save], [0, 0]);
    assert.equal((await call("pcb_setup_board", { previewLayerRules: true })).layerRules.mode, "not_applicable");
  });
});

test("two to four layers combines free vias and factory tables in one write and is repeatable", async () => {
  const state = factoryBoard({ hole: 0.2, outer: 0.3 });
  await withServer(state, async call => {
    const args = { layers: 4, costTarget: "jlc_free" };
    const out = await call("pcb_setup_board", args);
    assert.equal(out.layerRules.verified, true);
    assert.equal(out.layerRules.tightened, 4);
    assert.equal(out.saved, true);
    assert.equal(state.layers, 4);
    assert.equal(state.rules.Physics.Track[innerWidth].isSetDefault, false);
    assert.equal(state.rules.Physics.Track[innerWidth].form.data[1].minValue, 0.127);
    assert.deepEqual(state.rules.Spacing["Safe Spacing"][innerClearance].tables[1].content, [[0.1], [0.2, 0.3]]);
    assert.deepEqual(state.rules.Spacing["Safe Spacing"].copperThickness1oz.tables[1].content, [[0.102], [0.16, 0.3]]);
    assert.deepEqual(viaMinimaMm(state.rules), { holeMm: 0.3, outerMm: 0.5 });
    assert.equal((await call("pcb_setup_board", args)).layerRules.mode, "already_compatible");
    assert.equal(state.calls.overwrite, 1);
  });
});

test("custom rules are preserved by default, and explicit multilayer use keeps stricter vias and tolerances", async () => {
  const state = factoryBoard({ layers: 4, hole: 0.4, outer: 0.65 });
  state.name = "custom";
  await withServer(state, async call => {
    const first = await call("pcb_setup_board", { layers: 4, save: false });
    assert.equal(first.layerRules.mode, "preserved");
    assert.deepEqual([state.calls.overwrite, state.calls.save], [0, 0]);
    const merged = await call("pcb_setup_board", { rulePreset: MULTI_PRESET, diffPairLenToleranceMm: 60 });
    assert.equal(merged.diffPairLenToleranceUpdated, true);
    assert.equal(merged.layerRules.verified, true);
    assert.deepEqual(viaMinimaMm(state.rules), { holeMm: 0.4, outerMm: 0.65 });
    const again = await call("pcb_setup_board", { previewLayerRules: true });
    assert.equal(again.layerRules.mode, "preserved");
    assert.deepEqual(again.layerRules.coverage, { innerTrack: true, innerSpacing: true });
  });
});

test("custom board preview reports pending via changes without opting into a routing merge", async () => {
  const state = board({ layers: 4, hole: 0.2, outer: 0.3 });
  state.r.pcb_Drc.getCurrentRuleConfiguration = async () => state.rules;
  await withServer(state, async call => {
    const preview = await call("pcb_setup_board", { costTarget: "jlc_free", previewLayerRules: true });
    assert.equal(preview.layerRules.mode, "preserved");
    assert.equal(preview.costTarget.changedValues, 4);
    assert.deepEqual(viaMinimaMm(state.rules), { holeMm: 0.2, outerMm: 0.3 });
    assert.deepEqual([state.calls.overwrite, state.calls.save], [0, 0]);
  });
});

test("existing single-layer and two-layer boards skip routing changes, invalid requests fail early", async () => {
  const state = factoryBoard({ layers: 1 });
  await withServer(state, async call => {
    assert.equal((await call("pcb_setup_board", { save: false })).copperLayers, 1);
    assert.equal((await call("pcb_setup_board", { layers: 2 })).copperLayers, 2);
    assert.match(await call("pcb_setup_board", { layers: 3 }, true), /Invalid copper layer count/);
    assert.match(await call("pcb_setup_board", { rulePreset: MULTI_PRESET }, true), /at least four/);
    assert.deepEqual([state.calls.overwrite, state.calls.save], [0, 1]);
  });
});

test("readback checks the actual rule name and detects damage outside routing before save", async () => {
  const state = factoryBoard(), write = state.r.pcb_Drc.overwriteCurrentRuleConfiguration;
  state.r.pcb_Drc.overwriteCurrentRuleConfiguration = async c => { state.name = "custom 4"; return write(c); };
  await withServer(state, async call => {
    const result = await call("pcb_setup_board", { layers: 4 });
    assert.equal(result.layerRules.active, twoLayer);
    assert.equal(result.layerRules.current, "custom 4");
    delete state.rules.Physics.Track[innerWidth];
    state.r.pcb_Drc.overwriteCurrentRuleConfiguration = async c => { await write(c); delete state.rules.Analysis; return true; };
    assert.match(await call("pcb_setup_board", { rulePreset: MULTI_PRESET }, true), /readback mismatch.*Analysis/);
    assert.equal(state.calls.save, 1);
  });
});

test("changed PCB, failed layer switch, stale rules and refused overwrites stop before saving", async () => {
  const state = factoryBoard(), r = state.r;
  await withServer(state, async call => {
    const run = () => call("pcb_setup_board", { layers: 4 }, true);
    const current = r.dmt_SelectControl.getCurrentDocumentInfo;
    let n = 0;
    r.dmt_SelectControl.getCurrentDocumentInfo = async () => ({ ...await current(), uuid: String(n++) });
    assert.match(await run(), /Active PCB changed/);
    assert.equal(state.layers, 2);
    r.dmt_SelectControl.getCurrentDocumentInfo = current;
    r.pcb_Layer.setTheNumberOfCopperLayers = async () => true;
    assert.match(await run(), /Copper layer change failed/);
    r.pcb_Layer.setTheNumberOfCopperLayers = async () => { state.layers = 4; state.rules.Analysis.enabled = false; return true; };
    assert.match(await run(), /rules changed during setup/);
    assert.equal(state.calls.overwrite, 0);
    r.pcb_Drc.overwriteCurrentRuleConfiguration = async () => false;
    assert.match(await run(), /update rejected/);
    assert.equal(state.calls.save, 0);
  });
});

test("legacy and table presets convert units and preserve distinct per-layer overrides", async () => {
  const state = factoryBoard(), original = clone(state.rules);
  state.preset.Physics.Track[innerWidth] = { unit: "mil", form: { data: { 1: { minValue: 12 } } } };
  const gap = state.preset.Spacing["Safe Spacing"][innerClearance];
  gap.unit = "mil";
  gap.tables = { 1: { content: [[6], [8, 10]] } };
  delete gap.table;
  state.rules.Physics.Track.copperThickness1oz.form.data[2] = { minValue: 0.4, defaultValue: 0.5, maxValue: 1 };
  const { config } = await layerRules(state.r.pcb_Drc, 6, MULTI_PRESET);
  assert.equal(config.Physics.Track[innerWidth].form.data[1].defaultValue, 12 * 0.0254);
  assert.equal(config.Physics.Track[innerWidth].form.data[2].minValue, 0.4);
  assert.equal(config.Spacing["Safe Spacing"][innerClearance].tables[1].content[0][0], 6 * 0.0254);
  assert.equal(layerCoverage(config, 2), null);
  assert.deepEqual(layerCoverage(original, 4), { innerTrack: false, innerSpacing: false });
  assert.deepEqual(layerCoverage(config, 6), { innerTrack: true, innerSpacing: true });
  assert.throws(() => verifyLayerRules(config, original), /readback mismatch/);
});

test("unsafe units, missing presets, axes and conflicting track maximums fail preflight", async () => {
  const state = factoryBoard(), plan = () => layerRules(state.r.pcb_Drc, 4, MULTI_PRESET);
  const gap = state.preset.Spacing["Safe Spacing"][innerClearance];
  gap.unit = "inch";
  await assert.rejects(plan(), /Unsupported rule unit/);
  gap.unit = "mm";
  gap.column.reverse();
  await assert.rejects(plan(), /Incompatible spacing axes/);
  gap.column.reverse();
  state.preset.Physics.Track[innerWidth].form.strokeWidthMin = 4;
  await assert.rejects(plan(), /track maximum/);
  delete state.preset.Physics.Track[innerWidth];
  await assert.rejects(plan(), /Missing multilayer/);
});

test("missing axes or an unreadable spacing cell cannot report complete inner tables", async () => {
  const state = factoryBoard();
  const { config } = await layerRules(state.r.pcb_Drc, 4, MULTI_PRESET);
  const gap = config.Spacing["Safe Spacing"][innerClearance];
  gap.tables[1].content[1][1] = null;
  assert.equal(layerCoverage(config, 4).innerSpacing, false);
  gap.tables[1].content[1][1] = 0.3;
  delete gap.row;
  assert.equal(layerCoverage(config, 4).innerSpacing, false);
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
