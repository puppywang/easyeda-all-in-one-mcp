import test from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { File } from "node:buffer";
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFlow } from "../pcb-flow/flow.mjs";
import { normalizePcbSource, SOURCE_FINGERPRINT_STRATEGY } from "../pcb-flow/source-fingerprint.mjs";
import { ROUTING_CLEAR_PRELUDE, parsePcbSourceRecords, pcbRoutingCategory, verifyPcbRoutingClear } from "../pcb-flow/routing-clear.mjs";
import { ROUTE_IMPORT_PROOF_PRELUDE } from "../pcb-flow/route-evidence.mjs";

const identity = { projectUuid: "project-a", documentUuid: "pcb-b" };
const doc = { documentType: 3, parentProjectUuid: identity.projectUuid, uuid: identity.documentUuid };
const ses = '(session "test" (routes (network_out)))';
const hash = s => createHash("sha256").update(s).digest("hex");
const fingerprint = s => ({ strategy: SOURCE_FINGERPRINT_STRATEGY, sha256: hash(normalizePcbSource(s, doc.uuid)) });
const importProof = text => ({ schema: "pcb-route-import/v1", incomplete: 0,
  inputDsnSha256: hash("(pcb test)"), outputSesSha256: hash(text),
  clearance: { schema: null, hashVerified: false, policy: "legacy-zero-total", baselineCount: 0, outputCount: 0, newCount: 0, pass: true } });
const template = [
  ["DOCHEAD", null, { docType: "PCB", uuid: doc.uuid, client: "initial", version: "1", updateTime: 1, unknown: 7 }],
  ["LINE", "trace", { layerId: 1, startX: 0, startY: 0, endX: 100, endY: 0 }],
  ["ARC", "arc", { layerId: 2, startX: 100, startY: 0, endX: 120, endY: 20 }],
  ["VIA", "via", { centerX: 120, centerY: 20, holeDiameter: 8 }],
  ["FILL", "old-fill", { layerId: 1, groupId: "1", path: [0, 0, 10, 10] }],
  ["FILL", "inner-fill", { layerId: 16, path: [0, 0, 20, 20] }],
  ["POLY", "old-poly", { layerId: 2, polyType: "NORMAL", width: 8, path: [0, 0, 5, 5] }],
  ["POLY", "outline", { layerId: 11, polyType: "BOARD_OUTLINE", path: [0, 0, 200, 200] }],
  ["LINE", "silk", { layerId: 3, startX: 0, startY: 0, endX: 5, endY: 5 }],
  ["FILL", "u1-owned-fill", { layerId: 1, parentId: "u1", path: [2, 2, 4, 4] }],
  ["FILL", "usb5-mechanical-slot", { layerId: 12, path: [1, 2, 3, 4] }],
  ["REGION", "keepout", { layerId: 1, regionType: "PROHIBIT", path: [7, 7, 20, 20] }],
  ["POUR", "gnd-pour", { layerId: 1, netName: "GND", path: [0, 0, 200, 200] }],
  ["POURED", '["POURED","gnd-pour"]', { pourFill: [[0, 0, 200, 200]] }],
  ["TEARDROP", "tear", { layerId: 1, refs: ["trace", "u1-pad"], path: [0, 0, 2, 2] }],
  ["COMPONENT", "u1", { x: 100, y: 200, footprintPrimitives: true, attrs: { name: "chip" } }],
  ["ATTR", "u1-ref", { parentId: "u1", key: "Designator", value: "U1" }],
  ["PAD_NET", '["PAD_NET","u1","1","p1"]', { padNet: "GND", padLen: 0 }],
  ["PRIMITIVE", '["PRIMITIVE","ALL"]', { display: true, pick: false }],
  ["NET", "obsolete-net", { name: "OLD" }],
  ["RULE_SELECTOR", "obsolete-rule", { netName: "OLD" }],
];
function serialize(records, client = "initial") {
  return records.map(([type, id, body], ticket) => JSON.stringify({ type, ...(id == null ? {} : { id, ticket }) }) + "||" +
    JSON.stringify(type === "DOCHEAD" ? { ...body, client, updateTime: client.length, version: client } : body) + "|").join("\n") + "\n";
}
function fixture(options = {}) {
  let records = structuredClone(template), exports = 0, currentDoc = doc;
  const calls = [];
  const initial = serialize(records);
  const expected = { ...identity, fingerprint: fingerprint(initial) };
  const r = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => currentDoc },
    dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: doc.uuid, parentProjectUuid: doc.parentProjectUuid }) },
    sys_FileManager: { getDocumentSource: async () => serialize(records, "export-" + ++exports) },
    pcb_Document: { importAutoRouteSesFile: async file => { calls.push(["import", await file.text()]); return true; } },
  };
  const types = { Line: "LINE", Arc: "ARC", Via: "VIA", Fill: "FILL", Polyline: "POLY", Pour: "POUR" };
  for (const [name, type] of Object.entries(types)) {
    const namespace = "pcb_Primitive" + name;
    const getAll = async () => {
      if (options.editDuringPreflight && name === "Fill") records.find(row => row[0] === "COMPONENT")[2].x++;
      const all = records.filter(row => row[0] === type && row[1] !== options.missingPublicId)
        .map(([, id, body]) => ({ primitiveId: id, layer: body.layerId, lineWidth: body.width || 6 }));
      if (name === "Fill") all.push({ primitiveId: "footprint-nested-only", layer: 1 });
      return all;
    };
    r[namespace] = {
      getAll, getAllPrimitiveId: async () => (await getAll()).map(p => p.primitiveId),
      delete: async ids => {
        calls.push([namespace, ids]);
        if (options.refuse === name) return false;
        if (options.leaveResidual !== name) {
          records = records.filter(([t, id, body]) => {
            if (t === type && ids.includes(id)) return false;
            if (t === "TEARDROP" && body.refs.some(ref => ids.includes(ref))) return false;
            if (t === "POURED" && name === "Pour" && ids.includes(JSON.parse(id)[1])) return false;
            return t !== "NET" && t !== "RULE_SELECTOR";
          });
        }
        if (options.corruptComponent && name === "Fill") records.find(row => row[0] === "COMPONENT")[2].x++;
        if (options.switchAfterFirstDelete) currentDoc = { ...doc, uuid: "different-pcb" };
        return true;
      },
    };
  }
  if (options.missingNamespace) delete r[options.missingNamespace];
  const evaluate = src => new Function("window", "crypto", "TextEncoder", "File", "return (" + src + ")();")(
    { _EXTAPI_ROOT_: r }, webcrypto, TextEncoder, File);
  const run = (name, args = {}) => new Function("r", "crypto", "TextEncoder", "File",
    ROUTING_CLEAR_PRELUDE + ROUTE_IMPORT_PROOF_PRELUDE + "return (" + readFileSync(new URL("../pcb-flow/js/" + name, import.meta.url), "utf8") + ");")(
    r, webcrypto, TextEncoder, File)({ expected, ...(name === "import_ses.js" ? { routingProof: importProof(args.ses) } : {}), ...args });
  return { r, calls, initial, expected, evaluate, run, source: () => serialize(records) };
}

test("clear removes only independent copper and accepts ticket renumbering while preserving slots, Regions and footprint primitives", async () => {
  const f = fixture();
  const result = await f.run("clear_routing.js");
  assert.deepEqual(result.cleared, { lines: 1, arcs: 1, vias: 1, fills: 2, polylines: 1, pours: 0 });
  assert.equal(result.verification.pass, true);
  assert.equal(result.verification.residual, 0);
  assert.equal(result.verification.metadataRemoved.length, 2);
  assert.deepEqual(result.verification.derivedRemoved, [{ type: "TEARDROP", id: "tear" }]);
  assert.deepEqual(f.calls.find(c => c[0] === "pcb_PrimitiveFill")[1], ["old-fill", "inner-fill"]);
  assert.deepEqual(f.calls.find(c => c[0] === "pcb_PrimitivePolyline")[1], ["old-poly"]);
  const after = parsePcbSourceRecords(f.source(), doc.uuid);
  for (const id of ["outline", "u1-owned-fill", "usb5-mechanical-slot", "keepout", "gnd-pour", "u1"]) {
    assert.ok([...after.values()].some(rec => rec.id === id), id);
  }
  assert.ok(!f.calls.flat(2).includes("footprint-nested-only"));
});

test("explicit pour removal also verifies derived POURED records disappear", async () => {
  const f = fixture();
  const result = await f.run("clear_routing.js", { removePours: true });
  assert.equal(result.cleared.pours, 1);
  assert.ok(result.verification.derivedRemoved.some(rec => rec.type === "POURED"));
  assert.ok(!f.source().includes('"type":"POUR"'));
});

test("missing public APIs or missing source IDs are rejected before any delete", async () => {
  for (const options of [{ missingNamespace: "pcb_PrimitiveFill" }, { missingPublicId: "inner-fill" }]) {
    const f = fixture(options);
    await assert.rejects(f.run("clear_routing.js"), /no copper was removed/);
    assert.deepEqual(f.calls, []);
  }
});

test("a design edit during public API preflight is caught before any delete", async () => {
  const f = fixture({ editDuringPreflight: true });
  await assert.rejects(f.run("clear_routing.js"), /content changed/);
  assert.deepEqual(f.calls, []);
});

test("residual Fill copper blocks SES import and is not deleted a second time", async () => {
  const f = fixture({ leaveResidual: "Fill" });
  await assert.rejects(f.run("import_ses.js", { ses }), /Routing clear left source primitives: FILL:old-fill/);
  assert.equal(f.calls.filter(c => c[0] === "pcb_PrimitiveFill").length, 1);
  assert.equal(f.calls.filter(c => c[0] === "import").length, 0);
});

test("false delete result and a target switch stop all later mutations without replay", async () => {
  const refused = fixture({ refuse: "Fill" });
  await assert.rejects(refused.run("import_ses.js", { ses }), /Editor refused fills/);
  assert.equal(refused.calls.filter(c => c[0] === "pcb_PrimitivePolyline").length, 0);
  assert.equal(refused.calls.filter(c => c[0] === "import").length, 0);
  const switched = fixture({ switchAfterFirstDelete: true });
  await assert.rejects(switched.run("clear_routing.js"), /Active PCB changed/);
  assert.equal(switched.calls.length, 1);
});

test("a source body change to a component prevents SES import", async () => {
  const f = fixture({ corruptComponent: true });
  await assert.rejects(f.run("import_ses.js", { ses }), /protected PCB source record: COMPONENT:u1/);
  assert.equal(f.calls.filter(c => c[0] === "import").length, 0);
});

test("source verification protects pads, outlines, Regions, attributes and unknown record fields", () => {
  const before = parsePcbSourceRecords(serialize(template), doc.uuid);
  const clean = template.filter(row => !pcbRoutingCategory({ type: row[0], body: row[2] }) && row[0] !== "TEARDROP");
  for (const type of ["PAD_NET", "PRIMITIVE", "POLY", "REGION", "ATTR", "COMPONENT", "NET"]) {
    const changed = structuredClone(clean);
    changed.find(row => row[0] === type)[2].unexpected = 1;
    const after = parsePcbSourceRecords(serialize(changed, "new-export"), doc.uuid);
    assert.throws(() => verifyPcbRoutingClear(before, after, doc.uuid), /protected PCB source record/, type);
  }
});

test("a real export may omit only the final record separator", () => {
  const source = serialize(template);
  const unterminatedLast = source.replace(/\|\n$/, "");
  assert.deepEqual(parsePcbSourceRecords(unterminatedLast, doc.uuid), parsePcbSourceRecords(source, doc.uuid));
  const badMiddle = source.replace(/\|\n/, "\n");
  assert.throws(() => parsePcbSourceRecords(badMiddle, doc.uuid), /Malformed PCB source/);
});

test("ambiguous source identities and a changed PCB UUID are rejected", () => {
  const source = serialize(template);
  const duplicate = source + source.split("\n")[1] + "\n";
  assert.throws(() => parsePcbSourceRecords(duplicate, doc.uuid), /Duplicate PCB source/);
  assert.throws(() => parsePcbSourceRecords(source, "other-pcb"), /DOCHEAD identity/);
  assert.throws(() => parsePcbSourceRecords(source + "invalid record", doc.uuid), /Malformed PCB source/);
});

test("placement clearing uses the same verified copper removal and retains the legacy wiped namespace keys", async () => {
  const f = fixture();
  f.r.pcb_PrimitiveComponent = { getAll: async () => [] };
  const result = await f.run("apply_place.js", { place: {} });
  assert.equal(result.wiped.pcb_PrimitiveFill, 2);
  assert.equal(result.wiped.pcb_PrimitivePolyline, 1);
  assert.equal(result.wiped.pcb_PrimitivePour, 1);
  assert.equal(result.clearVerification.residual, 0);
  assert.deepEqual(result.mismatches, []);
});

test("keepExisting explicitly imports without deleting free copper", async () => {
  const f = fixture();
  const result = await f.run("import_ses.js", { ses, clear: false });
  assert.deepEqual(f.calls.map(c => c[0]), ["import"]);
  assert.equal(result.cleared, "kept (keepExisting)");
});

test("clearRouting requires an exact target and persists raw source plus verification before reporting success", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eda-clear-copper-"));
  try {
    const f = fixture();
    const flow = makeFlow({ evalFn: f.evaluate, cdpSend: async () => {} });
    await assert.rejects(flow.clearRouting(dir), /explicit projectUuid/);
    assert.deepEqual(f.calls, []);
    writeFileSync(join(dir, "floorplan.json"), JSON.stringify({ target: identity }));
    const result = await flow.clearRouting(dir);
    const backup = readFileSync(result.backup.file, "utf8");
    assert.equal(hash(backup), result.backup.rawSha256);
    assert.deepEqual(fingerprint(backup), result.backup.fingerprint);
    assert.ok(backup.includes('"id":"old-fill"'));
    assert.ok(existsSync(join(result.backup.file, "..", "clear-verification.json")));
    assert.equal(result.verification.residual, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
