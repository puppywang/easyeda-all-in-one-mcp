import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { normalizePcbSource, SOURCE_FINGERPRINT_STRATEGY } from "../pcb-flow/source-fingerprint.mjs";
import { parsePcbSourceRecords } from "../pcb-flow/routing-clear.mjs";
import { makeStitchPlan, buildStitchScene } from "../pcb-flow/stitch-plan.mjs";
import { stitchRules, geometryDigest, sha256, footprintRecords, footprintSourceFromExport } from "../pcb-flow/stitch-data.mjs";
import { pathRings, pathSegments, polygon, inside, containsCapsule, padHole, pointShapeDistance } from "../pcb-flow/stitch-geometry.mjs";
import { dispatchStitchExecution, summarizeStitchDrc, verifyStitchDrc } from "../pcb-flow/stitch-execution.mjs";
import { STITCH_PRELUDE } from "../pcb-flow/stitch-flow.mjs";

globalThis.crypto ??= webcrypto;
const identity = { projectUuid: "project-1", documentUuid: "pcb-1" };
const line = (type, id, body) => JSON.stringify({ type, ...(id === null ? {} : { id }), ticket: 1 }) + "||" + JSON.stringify(body) + "|";
const serialize = records => records.map(r => line(r.type, r.id, r.body)).join("\n");
const fingerprint = source => ({ strategy: SOURCE_FINGERPRINT_STRATEGY, sha256: sha256(normalizePcbSource(source, identity.documentUuid)) });
const fpHead = line("DOCHEAD", null, { docType: "FOOTPRINT", uuid: "fp-1" });
const footprint = fpHead + "\n" + [
  line("PAD", "p1", { layerId: 1, num: "1", centerX: 0, centerY: 0, padAngle: 0, defaultPad: { padType: "RECT", width: 10, height: 10 } }),
  line("PAD", "p2", { layerId: 1, num: "2", centerX: 40, centerY: 0, padAngle: 0, defaultPad: { padType: "RECT", width: 10, height: 10 } }),
  line("POLY", "body", { layerId: 48, width: 0.2, polyType: "NORMAL", path: ["R", -8, 8, 16, 16, 0, 0] })
].join("\n");
const names = ["Track", "SMD Pad", "TH Pad", "Via", "Hole", "Slot Region", "Fill Region/Teardrop", "Copper/Plane Zone", "Board Outline"];
const nativeRules = () => ({ config: { Physics: {
  Track: { default: { isSetDefault: true, unit: "mil", form: { data: { 1: { minValue: 5, defaultValue: 10, maxValue: 100, status: 1 } } } } },
  "Via Size": { default: { isSetDefault: true, unit: "mil", form: { viaOuterdiameterDefault: 18, viaOuterdiameterMin: 15,
    viaOuterdiameterMax: 200, viaInnerdiameterDefault: 8, viaInnerdiameterMin: 7, viaInnerdiameterMax: 100 } } },
  Spacing: { default: { isSetDefault: true, unit: "mil", row: names, column: names,
    tables: { 1: { status: 1, content: names.map(() => names.map(() => 6)) } } } }
}, Spacing: { "Other Spacing": { other: { isSetDefault: true, unit: "mil", form: { hole2Hole: 11.8 } } } } } });
function fixture() {
  const records = [
    { type: "DOCHEAD", id: null, body: { docType: "PCB", uuid: identity.documentUuid, client: "v1", updateTime: 1, version: 1, unknown: "protected" } },
    { type: "LAYER", id: "layer1", body: { layerId: 1, layerType: "TOP", show: true } },
    { type: "POLY", id: "outline", body: { layerId: 11, width: 8, polyType: "BOARD_OUTLINE", path: ["R", 800, -800, 600, 600, 0, 0] } },
    { type: "COMPONENT", id: "c1", body: { layerId: 1, x: 1000, y: -1000, angle: 0 } },
    ...[15, 16].map(layer => ({ type: "POUR", id: "plane-" + layer,
      body: { layerId: layer, netName: "GND", path: ["R", 810, -810, 580, 580, 0, 0] } }))
  ];
  const source = serialize(records);
  const pad = (n, x, net) => ({ primitiveId: "c1p" + n, padNumber: String(n), x, y: -1000, net, layer: 1,
    rotation: 0, pad: ["RECT", 10, 10], hole: null, specialPad: [] });
  const snapshot = { identity, source, fingerprint: fingerprint(source),
    components: [{ raw: { primitiveId: "c1", designator: "CV1", footprint: { uuid: "fp-1" }, x: 1000, y: -1000, rotation: 0, layer: 1 },
      bbox: { minX: 992, maxX: 1008, minY: -1008, maxY: -992 }, pins: [pad(1, 1000, "GND"), pad(2, 1040, "VCC_1V")] }],
    footprintSources: [{ footprintUuid: "fp-1", documentSource: footprint }], rules: nativeRules(),
    poured: [15, 16].map(layer => ({ id: "poured-" + layer, parent: "plane-" + layer, layer, net: "GND",
      fills: [{ fill: true, lineWidth: 0, path: [["R", 81, -81, 58, 58, 0, 0]] }] })) };
  const spec = { board_center_x: 1100, board_center_y: -1100, board_half_x: 300, board_half_y: 300, clearance: 6.05,
    net_rules: { GND: { width: 10, clearance: 6.05 } },
    stitch: { net: "GND", planeLayers: [15, 16], viaDiameter: 18, holeDiameter: 8, maxDistance: 60,
      targets: [{ id: "CV1-return", ref: "CV1", pad: "1", connectPad: true, candidates: [{ x: 965, y: -1000 }] }] } };
  const refresh = () => { snapshot.source = serialize(records); snapshot.fingerprint = fingerprint(snapshot.source); };
  return { snapshot, spec, records, refresh };
}
test("shifted board uses actual outline, GND pad1, 10mil stub and two inner planes", () => {
  const f = fixture(), p = makeStitchPlan(f.snapshot, f.spec);
  assert.equal(p.pass, true); assert.equal(p.operations.length, 1);
  assert.equal(p.operations[0].targetPad.pad, "1"); assert.equal(p.operations[0].lines[0].width, 10);
  assert.equal(p.operations[0].via.x, 965); assert.equal(p.rules.holeDiameter, 8);
  assert.equal(p.geometry.sourceOutlineId, "outline"); assert.ok(p.operations[0].lines[0].startX > 995);
});
test("an outline drawn as a closed NORMAL polyline on layer 11 (pcb_setup_board style) is the board outline", () => {
  // chamfered like pcb_setup_board's cornerRadiusMm outline; the editor types it NORMAL, not BOARD_OUTLINE
  const chamfered = [810, -1400, "L", 1390, -1400, 1400, -1390, 1400, -810, 1390, -800, 810, -800, 800, -810, 800, -1390, 810, -1400];
  const f = fixture(), outline = f.records.find(r => r.id === "outline");
  Object.assign(outline.body, { polyType: "NORMAL", path: chamfered }); f.refresh();
  const p = makeStitchPlan(f.snapshot, f.spec);
  assert.equal(p.pass, true); assert.equal(p.geometry.sourceOutlineId, "outline");
  // a typed BOARD_OUTLINE still wins over an extra closed layer-11 polyline
  const g = fixture();
  g.records.push({ type: "POLY", id: "outline-2", body: { layerId: 11, width: 8, polyType: "NORMAL", path: chamfered } }); g.refresh();
  assert.equal(makeStitchPlan(g.snapshot, g.spec).geometry.sourceOutlineId, "outline");
  // ambiguous or open layer-11 polylines are refused
  const h = fixture();
  Object.assign(h.records.find(r => r.id === "outline").body, { polyType: "NORMAL", path: chamfered });
  h.records.push({ type: "POLY", id: "outline-2", body: { layerId: 11, width: 8, polyType: "NORMAL", path: chamfered } }); h.refresh();
  assert.throws(() => buildStitchScene(h.snapshot), /closed board outline/);
  const k = fixture();
  Object.assign(k.records.find(r => r.id === "outline").body, { polyType: "NORMAL", path: chamfered.slice(0, -2) }); k.refresh();
  assert.throws(() => buildStitchScene(k.snapshot), /closed board outline/);
  // a NORMAL polyline on another non-copper layer is not an outline
  const m = fixture();
  Object.assign(m.records.find(r => r.id === "outline").body, { polyType: "NORMAL", layerId: 3, path: chamfered }); m.refresh();
  assert.throws(() => buildStitchScene(m.snapshot), /closed board outline/);
});
test("wrong pad net, mismatched centre and stale footprint coordinates cannot create a plan", () => {
  const a = fixture(); a.spec.stitch.targets[0].pad = "2";
  assert.throws(() => makeStitchPlan(a.snapshot, a.spec), /current net/);
  const b = fixture(); b.spec.board_center_x = 0;
  assert.throws(() => makeStitchPlan(b.snapshot, b.spec), /board_center_x/);
  const c = fixture(); c.snapshot.components[0].pins[1].x += 4;
  assert.throws(() => makeStitchPlan(c.snapshot, c.spec), /transform was not verified/);
});
test("renumbered duplicate shield pads are matched by number and global position, never ID suffix", () => {
  const f = fixture();
  f.snapshot.footprintSources[0].documentSource = footprint.replaceAll('"num":"1"', '"num":"0"').replaceAll('"num":"2"', '"num":"0"');
  f.snapshot.components[0].pins.forEach((p, i) => { p.padNumber = "0"; p.primitiveId = i ? "c1p1" : "c1p2"; });
  assert.equal(buildStitchScene(f.snapshot).pads.length, 2);
});
test("per-target width is explicit and native minimum/maximum cannot be bypassed", () => {
  const f = fixture(); f.spec.net_rules.GND.width = 5;
  assert.equal(makeStitchPlan(f.snapshot, f.spec).rules.traceWidth, 10);
  f.spec.stitch.targets[0].traceWidth = 5;
  assert.equal(makeStitchPlan(f.snapshot, f.spec).operations[0].lines[0].width, 5);
  f.spec.stitch.targets[0].traceWidth = 4.99;
  assert.throws(() => makeStitchPlan(f.snapshot, f.spec), /trace width/);
  f.spec.stitch.targets[0].traceWidth = 101;
  assert.throws(() => makeStitchPlan(f.snapshot, f.spec), /trace width/);
});
test("native rule units and via limits are independently checked", () => {
  const f = fixture(), r = f.snapshot.rules.config.Physics;
  const v = r["Via Size"].default; v.unit = "mm"; Object.keys(v.form).forEach(k => v.form[k] *= 0.0254);
  assert.equal(stitchRules(f.snapshot.rules, f.spec, f.spec.stitch).holeDiameter, 8);
  delete v.form.viaOuterdiameterMax;
  assert.throws(() => stitchRules(f.snapshot.rules, f.spec, f.spec.stitch), /native viaOuterdiameterMax/);
  v.form.viaOuterdiameterMax = 5; v.unit = "unknown";
  assert.throws(() => stitchRules(f.snapshot.rules, f.spec, f.spec.stitch), /unit/);
});
test("actual trace on any copper layer, via dimensions, bodies and source keepouts block candidates", () => {
  for (const obstacle of [
    { type: "LINE", id: "old-trace", body: { layerId: 16, netName: "USB_TX+", width: 9.5, startX: 950, startY: -1000, endX: 980, endY: -1000 } },
    { type: "VIA", id: "old-via", body: { netName: "POWER", centerX: 965, centerY: -1025, viaDiameter: 40, holeDiameter: 20 } },
    { type: "REGION", id: "keepout", body: { layerId: 1, regionType: "PROHIBIT", prohibitType: ["COPPER"], path: ["R", 950, -990, 30, 20, 0, 0] } },
    { type: "FILL", id: "mechanical", body: { layerId: 12, path: ["CIRCLE", 965, -1000, 5] } }
  ]) {
    const f = fixture(); f.records.push(obstacle); f.refresh();
    assert.equal(makeStitchPlan(f.snapshot, f.spec).pass, false, obstacle.id);
  }
  const f = fixture(); f.spec.stitch.targets[0].candidates = [{ x: 1000, y: -1010 }];
  assert.equal(makeStitchPlan(f.snapshot, f.spec).pass, false);
});
test("drill-to-drill clearance is separate from via-copper clearance; closed paths keep their last edge", () => {
  const f = fixture(); f.records.push({ type: "FILL", id: "small-NPTH",
    body: { layerId: 12, path: ["CIRCLE", 965, -1018.4, 3] } }); f.refresh();
  const p = makeStitchPlan(f.snapshot, f.spec); assert.equal(p.pass, false);
  assert.ok(Object.keys(p.results[0].reasons).some(v => v.startsWith("drill clearance")));
  assert.equal(pathSegments(["R", 0, 0, 20, 20, 0, 0]).length, 4);
  const circle = pathSegments(["CIRCLE", 0, 0, 10]);
  assert.deepEqual(circle.at(-1)[1], circle[0][0]);
});
test("a target that lacks a solid inner-plane contact fails, even when its near coordinate looks legal", () => {
  const f = fixture();
  f.snapshot.poured[1].fills[0].path.push(["R", 95, -98.5, 3, 3, 0, 0]);
  assert.equal(makeStitchPlan(f.snapshot, f.spec).pass, false);
  const g = fixture(); g.snapshot.poured[0].fills[0].path = [["R", 810, -810, 580, 580, 0, 0]];
  assert.throws(() => makeStitchPlan(g.snapshot, g.spec), /scale\/coordinates/);
});
test("return-via targets require an actual current anchor and electrical contact on each requested plane", () => {
  const f = fixture(); f.records.push({ type: "VIA", id: "signal-via",
    body: { netName: "USB_TX+", centerX: 930, centerY: -1000, viaDiameter: 18, holeDiameter: 8 } }); f.refresh();
  f.spec.stitch.targets = [{ id: "signal-return", nearViaId: "signal-via", connectPad: false, candidates: [{ x: 965, y: -1000 }] }];
  const p = makeStitchPlan(f.snapshot, f.spec); assert.equal(p.pass, true); assert.equal(p.operations[0].lines.length, 0);
  f.spec.stitch.targets[0].nearViaId = "stale";
  assert.throws(() => makeStitchPlan(f.snapshot, f.spec), /current signal via/);
});
test("all targets must pass; previously planned vias prevent duplicate placements", () => {
  const f = fixture(); f.spec.stitch.targets.push({ ...f.spec.stitch.targets[0], id: "duplicate" });
  const p = makeStitchPlan(f.snapshot, f.spec);
  assert.equal(p.pass, false); assert.deepEqual(p.results.map(x => x.pass), [true, false]);
});
test("unknown copper shapes and missing footprint geometry fail closed", () => {
  const f = fixture(); f.records.push({ type: "TEARDROP", id: "unknown", body: { layerId: 1, path: [] } }); f.refresh();
  assert.throws(() => makeStitchPlan(f.snapshot, f.spec), /geometry adapter/);
  const g = fixture(); g.snapshot.footprintSources = [];
  assert.throws(() => makeStitchPlan(g.snapshot, g.spec), /Missing current footprint/);
});
test("SDK slot and ambiguous offsets are enclosed rather than assigned an unproved orientation", () => {
  const h = padHole({ primitiveId: "usb5-shell", x: 640, y: -1673.27, rotation: -90, holeRotation: 90,
    holeOffsetX: 0.003, holeOffsetY: -0.003, hole: ["SLOT", 19.686, 43.308] });
  assert.ok(h.radius > 43.308 / 2);
  assert.equal(pointShapeDistance([640 + 21.654, -1673.27], h), 0);
  assert.equal(pointShapeDistance([640, -1673.27 + 21.654], h), 0);
});
test("signed arcs preserve a USB-C mechanical slot and concave outlines reject crossing shortcuts", () => {
  const path = [153.494, 112.816, "ARC", -90, 166.292, 100.018, "L", 166.292, 99.999,
    "ARC", -90, 153.518, 87.225, "L", 141.683, 87.225, "ARC", -90, 128.89, 100.018,
    "L", 128.89, 100.044, "ARC", -90, 141.662, 112.816, "L", 153.494, 112.816];
  const shape = polygon(pathRings(path, { transform: ([x, y]) => [540 + y, -1815 - x] }));
  assert.ok(inside([640, -1960], shape)); assert.ok(shape.bounds[0] < 628 && shape.bounds[2] > 652);
  const notch = polygon([[[0, 0], [100, 0], [100, 100], [60, 100], [60, 40], [40, 40], [40, 100], [0, 100]]]);
  assert.equal(containsCapsule(notch, [20, 80], [80, 80], 1), false);
});
test("project archive positional footprints and public exports select only the referenced UUID", () => {
  const text = [["DOCTYPE", "FOOTPRINT", "1.8"], ["HEAD", { uuid: "fp-1" }],
    ["PAD", "p", 0, "", 1, "1", 0, 0, 0, null, ["RECT", 10, 10], []],
    ["FILL", "mechanical", 0, "", 12, 0.2, 0, [["CIRCLE", 30, 0, 5]], 0]].map(JSON.stringify).join("\n");
  assert.equal(footprintRecords(text, "fp-1").length, 2);
  assert.equal(footprintSourceFromExport(Buffer.from(text).toString("base64"), "fp-1"), text);
  assert.throws(() => footprintRecords(text, "wrong"), /omitted/);
  const f = fixture(), before = geometryDigest(f.snapshot);
  f.snapshot.footprintSources.push({ footprintUuid: "other-board", documentSource: "not consulted" });
  assert.equal(geometryDigest(f.snapshot), before);
  f.snapshot.components[0].pins[0].x += 1;
  assert.notEqual(geometryDigest(f.snapshot), before);
});

function fakeEditor(f, { failLine = false, lostViaReply = false, corruptOld = false, pauseVia = false } = {}) {
  const records = structuredClone(f.records), calls = [], store = Object.create(null);
  let sequence = 0, release, checkResult = () => [], exportTime = 0;
  if (corruptOld) records.push({ type: "LINE", id: "protected", body: { layerId: 1, netName: "OTHER",
    startX: 1200, startY: -1200, endX: 1220, endY: -1200, width: 8 } });
  const source = () => {
    records[0].body.client = "export-" + (++exportTime); records[0].body.updateTime = exportTime; records[0].body.version = exportTime;
    return serialize(records);
  };
  const remove = (kind, ids) => { calls.push(["delete", kind, [...ids]]); for (let i = records.length - 1; i >= 0; i--)
    if (records[i].type === kind && ids.includes(records[i].id)) records.splice(i, 1); return true; };
  const r = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: identity.documentUuid, parentProjectUuid: identity.projectUuid }) },
    sys_FileManager: { getDocumentSource: async () => source() },
    pcb_Drc: { check: async () => checkResult() },
    pcb_PrimitivePour: { rebuildAllCopperRegions: async () => { calls.push(["rebuild"]); return true; } },
    pcb_PrimitiveVia: {
      create: async (net, x, y, holeDiameter, diameter) => {
        calls.push(["create", "VIA"]);
        if (pauseVia) await new Promise(resolve => { release = resolve; });
        const id = "new-" + (++sequence); records.push({ type: "VIA", id, body: { netName: net, centerX: x, centerY: y,
          holeDiameter, viaDiameter: diameter, viaType: "NORMAL" } }); return lostViaReply ? undefined : { primitiveId: id };
      },
      delete: async ids => remove("VIA", ids)
    },
    pcb_PrimitiveLine: {
      create: async (net, layerId, startX, startY, endX, endY, width) => {
        calls.push(["create", "LINE"]); if (failLine) throw new Error("simulated line refusal");
        if (corruptOld) records.find(v => v.id === "protected").body.width = 9;
        const id = "new-" + (++sequence); records.push({ type: "LINE", id,
          body: { netName: net, layerId, startX, startY, endX, endY, width } }); return { primitiveId: id };
      },
      delete: async ids => remove("LINE", ids)
    }
  };
  const p = makeStitchPlan(f.snapshot, f.spec); p.fingerprint = fingerprint(source());
  const id = "aaaa-bbbb-cccc-dddd", hash = "1".repeat(64);
  return { r, records, calls, store, p, id, hash, release: () => release?.(), checkResult: value => { checkResult = value; },
    apply: async () => { const first = await dispatchStitchExecution(r, { mode: "apply", transactionId: id, planSha256: hash, plan: p }, store);
      await store[id]?.task; return { first, job: store[id] }; } };
}
test("execution uses owned IDs, tolerates DOCHEAD export churn and supports verified rollback", async () => {
  const x = fakeEditor(fixture()); const { job } = await x.apply();
  assert.equal(job.state, "applied"); assert.equal(job.created.length, 2); assert.equal(job.verification.pass, true);
  const initialCalls = x.calls.length;
  const repeat = await dispatchStitchExecution(x.r, { mode: "apply", transactionId: x.id, planSha256: x.hash, plan: x.p }, x.store);
  assert.equal(repeat.state, "applied"); assert.equal(x.calls.length, initialCalls);
  await dispatchStitchExecution(x.r, { mode: "rollback", transactionId: x.id, planSha256: x.hash }, x.store);
  await job.task; assert.equal(job.state, "rolled_back"); assert.equal(job.rollback.pass, true);
  assert.deepEqual(x.calls.filter(v => v[0] === "delete").flatMap(v => v[2]).sort(), job.created.map(v => v.id).sort());
});
test("a partially created stub rolls back only its own via after a later API refusal", async () => {
  const x = fakeEditor(fixture(), { failLine: true }); const { job } = await x.apply();
  assert.equal(job.state, "rolled_back"); assert.equal(job.created.length, 1);
  assert.ok(job.error.includes("simulated")); assert.equal(x.records.some(v => v.id?.startsWith("new-")), false);
});
test("unknown create outcomes and unexpected edits cannot be reported as a successful rollback", async () => {
  const lost = fakeEditor(fixture(), { lostViaReply: true }); await lost.apply();
  assert.equal(lost.store[lost.id].state, "rollback_incomplete");
  assert.equal(lost.calls.some(v => v[0] === "delete"), false);
  const split = fakeEditor(fixture(), { corruptOld: true }); await split.apply();
  assert.equal(split.store[split.id].state, "rollback_incomplete");
  assert.equal(split.records.find(v => v.id === "protected").body.width, 9);
  assert.equal(split.records.some(v => v.id?.startsWith("new-")), false);
});
test("in-flight jobs are observed without replay and cannot be rolled back concurrently", async () => {
  const x = fakeEditor(fixture(), { pauseVia: true });
  await dispatchStitchExecution(x.r, { mode: "apply", transactionId: x.id, planSha256: x.hash, plan: x.p }, x.store);
  for (let n = 0; n < 20 && !x.calls.length; n++) await new Promise(resolve => setTimeout(resolve, 1));
  const status = await dispatchStitchExecution(x.r, { mode: "status", transactionId: x.id }, x.store);
  assert.equal(status.running, true); assert.equal(status.inFlight.type, "VIA");
  await dispatchStitchExecution(x.r, { mode: "apply", transactionId: x.id, planSha256: x.hash, plan: x.p }, x.store);
  assert.equal(x.calls.filter(v => v[0] === "create").length, 1);
  await assert.rejects(() => dispatchStitchExecution(x.r, { mode: "rollback", transactionId: x.id, planSha256: x.hash }, x.store), /still running/);
  x.release(); await x.store[x.id].task; assert.equal(x.store[x.id].state, "applied");
});
test("source/project changes reject execution before copper creation and block stale explicit rollback", async () => {
  const x = fakeEditor(fixture()); x.records[0].body.unknown = "user-edit"; await x.apply();
  assert.equal(x.store[x.id].state, "rejected"); assert.equal(x.calls.length, 0);
  const wrong = fakeEditor(fixture());
  wrong.r.dmt_SelectControl.getCurrentDocumentInfo = async () => ({ documentType: 3, uuid: identity.documentUuid, parentProjectUuid: "other-project" });
  await wrong.apply(); assert.equal(wrong.calls.length, 0); assert.equal(wrong.store[wrong.id].state, "rejected");
  const y = fakeEditor(fixture()); await y.apply(); y.records[0].body.unknown = "new-edit";
  await assert.rejects(() => dispatchStitchExecution(y.r, { mode: "rollback", transactionId: y.id, planSha256: y.hash }, y.store), /content changed/);
  assert.equal(y.calls.some(v => v[0] === "delete"), false);
});
test("native DRC compares connectivity identities and refuses still-open targets or geometric errors", () => {
  const drc = id => summarizeStitchDrc([{ name: "Connection Error", count: 1,
    list: [{ name: "GND", count: 1, list: [{ objs: [id] }] }] }]);
  const f = fixture(), plan = makeStitchPlan(f.snapshot, f.spec);
  assert.throws(() => verifyStitchDrc(drc("old"), drc("new"), plan, []), /introduced/);
  assert.throws(() => verifyStitchDrc(drc("c1p1"), drc("c1p1"), plan, []), /remains disconnected/);
  const geom = summarizeStitchDrc([{ name: "Clearance Error", count: 1, list: [{ name: "Hole to Hole", count: 1, list: [{}] }] }]);
  assert.throws(() => verifyStitchDrc(geom, summarizeStitchDrc([]), plan, []), /zero native/);
  assert.throws(() => summarizeStitchDrc([{ name: "Connection Error", count: 2, list: [] }]), /incomplete/);
});
test("a whole-net differential-pair length error is not geometry but must stay identical", () => {
  const f = fixture(), plan = makeStitchPlan(f.snapshot, f.spec);
  // Shape of the actual EasyEDA Pro result for the branched Type-C pair.
  const length = (nets, extra = []) => summarizeStitchDrc([{ name: "Differential Pair Error", count: 1 + extra.length, list: [
    { name: "Track to Track", count: 1 + extra.length, list: [{ errorType: "Differential Pair Error", objs: nets,
      explanation: { param: { type: "DifferentPairLengthError", width: "27.8mil", shouldBe: "<=10mil" } } }, ...extra] }] }]);
  const base = length(["HSD0-", "HSD0+"]);
  assert.equal(base.geometric, 0);
  assert.deepEqual(base.pairLengthKeys, [JSON.stringify([["Differential Pair Error", "Track to Track"], ["HSD0+", "HSD0-"]])]);
  assert.equal(verifyStitchDrc(base, length(["HSD0+", "HSD0-"]), { operations: [] }, []).unchangedPairLengthErrors, 1);
  assert.throws(() => verifyStitchDrc(base, summarizeStitchDrc([]), { operations: [] }, []), /length errors/);
  assert.throws(() => verifyStitchDrc(base, length(["HSD1-", "HSD1+"]), { operations: [] }, []), /length errors/);
  // Any other differential-pair error in the same category is still geometry.
  const gap = length(["HSD0-", "HSD0+"], [{ objs: ["a", "b"], explanation: { param: { type: "DifferentPairGapError" } } }]);
  assert.equal(gap.geometric, 1);
  assert.throws(() => verifyStitchDrc(gap, gap, plan, []), /zero native/);
  assert.throws(() => length(["HSD0+"]), /stable net identities/);
});
test("serialized browser prelude contains the same guarded implementation", async () => {
  const x = fakeEditor(fixture());
  const invoke = new Function("r", "crypto", "TextEncoder", STITCH_PRELUDE + "\nreturn dispatchStitchExecution;")(x.r, webcrypto, TextEncoder);
  await invoke(x.r, { mode: "apply", transactionId: x.id, planSha256: x.hash, plan: x.p }, x.store);
  await x.store[x.id].task; assert.equal(x.store[x.id].state, "applied");
});

function throughPadFixture() {
  const f = fixture(), ground = f.snapshot.components[0];
  ground.raw.layer = 2; ground.pins.forEach(p => { p.layer = 2; });
  f.records.find(r => r.id === "c1").body.layerId = 2;
  const fp = [
    line("DOCHEAD", null, { docType: "FOOTPRINT", uuid: "ep-footprint" }),
    line("PAD", "ep", { layerId: 1, num: "77", centerX: 0, centerY: 0, padAngle: 0,
      defaultPad: { padType: "RECT", width: 80, height: 80 } }),
    line("POLY", "body", { layerId: 48, polyType: "NORMAL", width: 0.2, path: ["R", -50, 50, 100, 100, 0, 0] })
  ].join("\n");
  const exposed = { raw: { primitiveId: "u1", designator: "U1", footprint: { uuid: "ep-footprint" },
      x: 965, y: -1000, rotation: 0, layer: 1 },
    pins: [{ primitiveId: "u1ep", padNumber: "77", x: 965, y: -1000, rotation: 0, layer: 1, net: "GND",
      pad: ["RECT", 80, 80], hole: null, specialPad: [] }],
    bbox: { minX: 915, maxX: 1015, minY: -1050, maxY: -950 } };
  f.snapshot.components.push(exposed); f.snapshot.footprintSources.push({ footprintUuid: "ep-footprint", documentSource: fp });
  f.records.push({ type: "COMPONENT", id: "u1", body: { layerId: 1, x: 965, y: -1000, angle: 0 } }); f.refresh();
  const target = f.spec.stitch.targets[0];
  target.throughPad = { ref: "U1", pad: "77", allowComponentBody: true };
  return { ...f, exposed, target };
}
test("throughPad permits only the reviewed GND pad and its explicitly named owner's body", () => {
  const f = throughPadFixture();
  const allowed = makeStitchPlan(f.snapshot, f.spec);
  assert.equal(allowed.pass, true);
  assert.deepEqual(allowed.operations[0].throughPadProof.pose, { x: 965, y: -1000, rotation: 0, layer: 1 });
  assert.equal(allowed.operations[0].throughPadProof.primitiveId, "u1ep");
  assert.equal(allowed.operations[0].throughPadProof.componentPrimitiveId, "u1");
  assert.equal(allowed.operations[0].throughPadProof.footprintUuid, "ep-footprint");
  delete f.target.throughPad;
  assert.equal(makeStitchPlan(f.snapshot, f.spec).pass, false);
});
test("throughPad requires explicit candidates, exact current GND SMD identity, and a separate body permission", () => {
  const f = throughPadFixture(); delete f.target.candidates;
  assert.throws(() => makeStitchPlan(f.snapshot, f.spec), /explicit reviewed candidates/);
  const g = throughPadFixture(); g.target.throughPad.allowComponentBody = false;
  assert.equal(makeStitchPlan(g.snapshot, g.spec).pass, false);
  const h = throughPadFixture(); h.exposed.pins[0].net = "VCC_1V";
  assert.throws(() => makeStitchPlan(h.snapshot, h.spec), /undrilled GND SMD/);
  const j = throughPadFixture(); j.exposed.pins[0].hole = ["ROUND", 7];
  assert.throws(() => makeStitchPlan(j.snapshot, j.spec), /undrilled GND SMD/);
  const k = throughPadFixture(); k.target.throughPad.pad = "1";
  assert.throws(() => makeStitchPlan(k.snapshot, k.spec), /missing or ambiguous/);
  const m = throughPadFixture(); m.target.throughPad.ignoreAllPads = true;
  assert.throws(() => makeStitchPlan(m.snapshot, m.spec), /Invalid exact/);
});
test("throughPad rejects a via whose centre is inside EP but its complete copper circle and margin are not", () => {
  const f = throughPadFixture();
  f.target.candidates = [{ x: 1000, y: -1000 }];
  const p = makeStitchPlan(f.snapshot, f.spec);
  assert.equal(p.pass, false);
  assert.ok(Object.keys(p.results[0].reasons).some(v => /fully inside/.test(v)));
});
test("throughPad cannot exempt another component body, another same-net pad, a hole, or signal copper", () => {
  const f = throughPadFixture();
  f.snapshot.footprintSources[0].documentSource = f.snapshot.footprintSources[0].documentSource
    .replace('["R",-8,8,16,16,0,0]', '["R",-50,8,100,16,0,0]');
  assert.equal(makeStitchPlan(f.snapshot, f.spec).pass, false);
  const g = throughPadFixture();
  g.snapshot.footprintSources[1].documentSource += "\n" + line("PAD", "other", { layerId: 1, num: "78",
    centerX: 0, centerY: 0, padAngle: 0, defaultPad: { padType: "RECT", width: 10, height: 10 } });
  g.exposed.pins.push({ ...g.exposed.pins[0], primitiveId: "u1other", padNumber: "78", pad: ["RECT", 10, 10] });
  assert.equal(makeStitchPlan(g.snapshot, g.spec).pass, false);
  for (const obstacle of [
    { type: "FILL", id: "npth", body: { layerId: 12, path: ["CIRCLE", 965, -1000, 2] } },
    { type: "VIA", id: "power-via", body: { netName: "POWER", centerX: 965, centerY: -1000, viaDiameter: 18, holeDiameter: 8 } },
    { type: "LINE", id: "signal", body: { layerId: 2, netName: "USB+", width: 9.5, startX: 950, startY: -1000, endX: 980, endY: -1000 } },
    { type: "REGION", id: "ep-keepout", body: { layerId: 1, regionType: "PROHIBIT", prohibitType: [3],
      path: ["R", 950, -990, 30, 20, 0, 0] } }
  ]) {
    const h = throughPadFixture(); h.records.push(obstacle); h.refresh();
    assert.equal(makeStitchPlan(h.snapshot, h.spec).pass, false, obstacle.id);
  }
});
test("throughPad proof and complete geometry binding change when the permitted owner moves", () => {
  const f = throughPadFixture(), first = makeStitchPlan(f.snapshot, f.spec);
  f.exposed.raw.x += 2; f.exposed.pins[0].x += 2; f.records.find(r => r.id === "u1").body.x += 2; f.refresh();
  const moved = makeStitchPlan(f.snapshot, f.spec);
  assert.equal(moved.pass, true);
  assert.notEqual(first.geometrySha256, moved.geometrySha256);
  assert.notEqual(first.fingerprint.sha256, moved.fingerprint.sha256);
  assert.notEqual(first.operations[0].throughPadProof.padGeometrySha256, moved.operations[0].throughPadProof.padGeometrySha256);
});
