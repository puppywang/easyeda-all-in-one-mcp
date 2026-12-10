import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readStitchSnapshot, readStitchPoured } from "../pcb-flow/stitch-read.mjs";
import { createStitchFlow } from "../pcb-flow/stitch-flow.mjs";
import { parsePcbSourceRecords } from "../pcb-flow/routing-clear.mjs";
import { normalizePcbSource, SOURCE_FINGERPRINT_STRATEGY } from "../pcb-flow/source-fingerprint.mjs";
import { sha256 } from "../pcb-flow/stitch-data.mjs";

globalThis.crypto ??= webcrypto;
const identity = { projectUuid: "project-read", documentUuid: "board-read" };
const rec = (type, id, body) => JSON.stringify({ type, ...(id == null ? {} : { id }) }) + "||" + JSON.stringify(body) + "|";
function fixture() {
  const source = [
    rec("DOCHEAD", null, { docType: "PCB", uuid: identity.documentUuid, client: 1, updateTime: 1, version: 1 }),
    rec("COMPONENT", "c1", { x: 1000, y: -1000, layerId: 1 }),
    rec("POLY", "outline", { layerId: 11, polyType: "BOARD_OUTLINE", width: 8, path: ["R", 800, -800, 600, 600, 0, 0] }),
    rec("POUR", "ground", { netName: "GND", layerId: 15, path: ["R", 810, -810, 580, 580, 0, 0] })
  ].join("\n");
  const fp = [
    rec("DOCHEAD", null, { docType: "FOOTPRINT", uuid: "fp" }),
    rec("PAD", "p1", { layerId: 1, num: "1", centerX: 0, centerY: 0, padAngle: 0, defaultPad: { padType: "RECT", width: 10, height: 10 } }),
    rec("POLY", "body", { layerId: 48, polyType: "NORMAL", width: 0.2, path: ["R", -8, 8, 16, 16, 0, 0] })
  ].join("\n");
  const fingerprint = { strategy: SOURCE_FINGERPRINT_STRATEGY, sha256: sha256(normalizePcbSource(source, identity.documentUuid)) };
  const expected = { ...identity, fingerprint };
  const component = { primitiveId: "c1", designator: "C1", footprint: { uuid: "fp" }, layer: 1, x: 1000, y: -1000, rotation: 0 };
  const pin = { primitiveId: "c1p1", padNumber: "1", net: "GND", layer: 1, x: 1000, y: -1000, rotation: 0,
    pad: ["RECT", 10, 10], hole: null, specialPad: [] };
  const poured = { getState_PrimitiveId: () => "poured", getState_PourPrimitiveId: () => "ground", getState_Layer: () => 15,
    getState_PourFills: () => [{ fill: true, lineWidth: 0, path: { getSource: () => [["R", 81, -81, 58, 58, 0, 0]] } }] };
  const labels = ["Track", "Via", "SMD Pad", "Hole", "Board Outline"];
  const rules = { config: { Physics: {
    Track: { default: { isSetDefault: true, unit: "mil", form: { data: { 1: { minValue: 5, maxValue: 100, defaultValue: 10 } } } } },
    "Via Size": { default: { isSetDefault: true, unit: "mil", form: { viaOuterdiameterDefault: 18, viaOuterdiameterMin: 15,
      viaOuterdiameterMax: 200, viaInnerdiameterDefault: 8, viaInnerdiameterMin: 7, viaInnerdiameterMax: 100 } } }
  }, Spacing: {
    "Safe Spacing": { default: { isSetDefault: true, unit: "mil", row: labels, column: labels,
      tables: { 1: { status: 1, content: labels.map(() => labels.map(() => 6)) } } } },
    "Other Spacing": { default: { isSetDefault: true, unit: "mil", form: { hole2Hole: 11.8 } } }
  } } };
  let currentSource = source;
  const r = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: identity.documentUuid, parentProjectUuid: identity.projectUuid }) },
    sys_FileManager: { getDocumentSource: async () => currentSource, getDocumentFootprintSources: async () => [],
      getFootprintFileByFootprintUuid: async (uuid, library) => {
        assert.equal(uuid, "fp"); assert.equal(library, "project");
        return { arrayBuffer: async () => new TextEncoder().encode(fp).buffer };
      } },
    pcb_PrimitiveComponent: { getAll: async () => [component], getAllPinsByPrimitiveId: async () => [pin] },
    pcb_Primitive: { getPrimitivesBBox: async () => ({ minX: 992, minY: -1008, maxX: 1008, maxY: -992 }) },
    pcb_PrimitivePoured: { getAll: async () => [poured] },
    pcb_Drc: { getCurrentRuleConfiguration: async () => rules }
  };
  return { r, source, expected, fingerprint, component, pin, fp, rules, poured, changeSource: value => { currentSource = value; } };
}
test("an empty document-footprint response is explicit fallback state, with intact public poured geometry", async () => {
  const f = fixture(), h = await readStitchSnapshot(f.r, { mode: "header", expected: f.expected });
  assert.deepEqual(h.footprintSources, []);
  assert.match(h.footprintSourceWarning, /per-footprint export/);
  assert.equal(h.poured[0].parent, "ground"); assert.equal(h.poured[0].net, "GND");
  assert.equal(h.poured[0].fills[0].fill, true); assert.equal(h.poured[0].fills[0].lineWidth, 0);
  assert.deepEqual(h.components[0], f.component);
});
test("per-footprint public project export preserves UTF-8 bytes and enforces bounded batches", async () => {
  const f = fixture();
  const data = await readStitchSnapshot(f.r, { mode: "footprints", expected: f.expected, uuids: ["fp"] });
  assert.equal(Buffer.from(data.exports[0].base64, "base64").toString("utf8"), f.fp);
  await assert.rejects(() => readStitchSnapshot(f.r, { mode: "footprints", expected: f.expected, uuids: ["a", "b", "c"] }), /bounded/);
  f.r.sys_FileManager.getFootprintFileByFootprintUuid = async () => undefined;
  await assert.rejects(() => readStitchSnapshot(f.r, { mode: "footprints", expected: f.expected, uuids: ["fp"] }), /export failed/);
});
test("pin collection rejects incomplete API data, foreign IDs and source changes during read", async () => {
  const f = fixture();
  await assert.rejects(() => readStitchSnapshot(f.r, { mode: "pins", expected: f.expected,
    components: [{ ...f.component, primitiveId: "wrong" }] }), /absent/);
  f.r.pcb_PrimitiveComponent.getAllPinsByPrimitiveId = async () => undefined;
  await assert.rejects(() => readStitchSnapshot(f.r, { mode: "pins", expected: f.expected, components: [f.component] }), /retrieval failed/);
  f.r.pcb_PrimitiveComponent.getAllPinsByPrimitiveId = async () => {
    f.changeSource(f.source.replace('"x":1000', '"x":1001')); return [f.pin];
  };
  await assert.rejects(() => readStitchSnapshot(f.r, { mode: "pins", expected: f.expected, components: [f.component] }), /content changed/);
});
test("unknown pour metadata and parent identity are never normalized into conductive planes", async () => {
  const f = fixture(), records = parsePcbSourceRecords(f.source, identity.documentUuid);
  f.poured.getState_PourPrimitiveId = () => "another-board";
  await assert.rejects(() => readStitchPoured(f.r, records), /parent\/layer/);
  f.poured.getState_PourPrimitiveId = () => "ground";
  f.poured.getState_PourFills = () => [{ fill: "true", lineWidth: 0, path: { getSource: () => [] } }];
  await assert.rejects(() => readStitchPoured(f.r, records), /format/);
});
test("the host dry-run actually uses public export fallback and writes a plan without dispatching a mutation", async () => {
  const f = fixture(), dir = mkdtempSync(join(tmpdir(), "stitch-read-"));
  try {
    const backupFile = join(dir, "source.txt"); writeFileSync(backupFile, f.source);
    const before = { identity, fingerprint: f.fingerprint, folder: dir,
      backup: { file: backupFile, rawSha256: sha256(f.source), fingerprint: f.fingerprint } };
    const calls = [], settings = { clearance: 6.05, stitch: { net: "GND", planeLayers: [15], traceWidth: 10,
      targets: [{ id: "C1-return", ref: "C1", pad: "1", connectPad: true, candidates: [{ x: 965, y: -1000 }] }] } };
    const run = async (name, args) => {
      calls.push([name, args.mode]);
      if (name === "stitch_read.js") return readStitchSnapshot(f.r, args);
      if (name === "snapshot_document.js") return { identity, fingerprint: f.fingerprint };
      throw new Error("Unexpected mutation or unsupported helper: " + name);
    };
    const result = await createStitchFlow({ run, snapshotDocument: async () => before, readSpec: () => settings })(dir, { dryRun: true });
    assert.equal(result.state, "planned"); assert.equal(result.executed, false); assert.equal(result.pass, true);
    assert.match(result.warning, /Used verified public per-footprint export/);
    assert.ok(calls.some(([name, mode]) => name === "stitch_read.js" && mode === "footprints"));
    assert.equal(calls.some(([name]) => name === "stitch_execute.js"), false);
    assert.equal(sha256(readFileSync(result.planPath)), result.planSha256);
    const plan = JSON.parse(readFileSync(result.planPath, "utf8"));
    assert.equal(plan.binding.sourceBackup.file, backupFile); assert.equal(plan.operations[0].targetPad.pad, "1");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
