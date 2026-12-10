import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, webcrypto } from "node:crypto";
import { runInNewContext } from "node:vm";
import { createSchematicSnapshotReader } from "../pcb-flow/schematic-snapshot.mjs";

const clone = value => JSON.parse(JSON.stringify(value));
function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sch-pages-")), file = join(dir, "sch.json");
  const previous = '[{"designator":"VERIFIED_OLD","pageUuid":"old-page","x":1,"y":2,"pins":[]}]\n';
  writeFileSync(file, previous);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const part = (id, designator) => ({ primitiveId: id, componentType: "part", designator, name: "100nF",
    x: 100, y: 200, rotation: 90, uniqueId: "uid-" + id, ...options.partProperties?.[id] });
  const values = { p1: [part("c1", "R1")], p2: [part("c2", options.duplicateRef ? "R1" : "C1")] };
  let current = { uuid: "pcb2", parentProjectUuid: "project", documentType: 3 }, sourceSerial = 0, sourceChanged = false;
  const opened = [], queried = [];
  const project = { uuid: "project", data: [
    { pcb: { uuid: "pcb1" }, schematic: { uuid: "sch1", page: [{ uuid: "unrelated-page" }] } },
    { pcb: { uuid: "pcb2", parentProjectUuid: "project" }, schematic: { uuid: "sch2", page: [
      { uuid: "p1", name: "P1", parentSchematicUuid: "sch2", itemType: "Schematic Page" },
      { uuid: "p2", name: "P2", parentSchematicUuid: "sch2", itemType: "Schematic Page" }
    ] } }
  ] };
  const api = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => clone(current) },
    dmt_Project: { getCurrentProjectInfo: async () => clone(project) },
    sys_FileManager: { getDocumentSource: async () => {
      const serial = ++sourceSerial, rows = [
        [{ type: "DOCHEAD" }, { docType: "SCH_PAGE", uuid: current.uuid, client: "read-" + serial,
          updateTime: serial, version: String(serial), editVersion: "4.1.126" }],
        ...(values[current.uuid] || []).map(c => [{ type: "COMPONENT", id: c.primitiveId }, { x: c.x, y: c.y }])
      ];
      if (sourceChanged && options.changeSource) rows.push([{ type: "LINE", id: "new-wire" }, { startX: 1, endX: 2 }]);
      if (options.finalText) rows.push([{ type: "TEXT", ticket: 2, id: "label" },
        { value: "Power | notes\\nSecond line", x: sourceChanged ? 21 : 20, y: 30, futureField: "retained" }]);
      const source = rows.map(([h, b], index) => JSON.stringify(h) + "||" + JSON.stringify(b) +
        (options.missingMiddleDelimiter && index === 0 ? "" : "|")).join("\n");
      return options.truncateFinalBody ? source.slice(0, -2) : options.omitFinalDelimiter ? source.slice(0, -1) : source;
    } },
    sch_PrimitiveComponent: {
      getAll: async (type, allPages) => {
        assert.equal(type, undefined); assert.equal(allPages, false);
        queried.push(current.uuid);
        return options.emptyPage === current.uuid ? [] : clone(values[current.uuid] || []);
      },
      getAllPrimitiveId: async () => options.emptyPage === current.uuid ? [] : (values[current.uuid] || []).map(c => c.primitiveId),
      getAllPinsByPrimitiveId: async () => {
        if (options.missingPins) return null;
        if (options.changeSource || options.changeFinalText) sourceChanged = true;
        if (options.hijack) current = { uuid: "external-page", parentProjectUuid: "other-project", documentType: 1 };
        return [{ pinNumber: "1", x: 110, y: 200 }];
      }
    }
  };
  const reader = createSchematicSnapshotReader({
    evalFn: src => runInNewContext("(" + src + ")()", { window: { _EXTAPI_ROOT_: api }, crypto: webcrypto, TextEncoder }),
    openDocumentWait: async uuid => {
      opened.push(uuid);
      if (options.failPage === uuid || (options.failRestore && uuid === "pcb2")) throw new Error("Open failed: " + uuid);
      current = { uuid, parentProjectUuid: "project", documentType: uuid === "pcb2" ? 3 : 1 };
      return { value: uuid };
    }
  });
  return { file, previous, opened, queried, current: () => current,
    run: expected => reader(file, expected || { projectUuid: "project", documentUuid: "pcb2" }) };
}

test("reads both pages of the exact PCB, preserves page-local coordinates, restores PCB, then publishes", async t => {
  const f = fixture(t), result = await f.run();
  assert.equal(result.ok, true); assert.equal(result.complete, true); assert.equal(result.restored, true);
  assert.deepEqual(f.opened, ["p1", "p2", "pcb2"]);
  assert.equal(f.queried.includes("unrelated-page"), false);
  const rows = JSON.parse(readFileSync(f.file, "utf8"));
  assert.deepEqual(rows.map(r => [r.designator, r.pageUuid, r.x, r.y]), [["R1", "p1", 100, 200], ["C1", "p2", 100, 200]]);
  assert.deepEqual(rows.map(r => r.pins[0]), [{ num: "1", x: 110, y: 200 }, { num: "1", x: 110, y: 200 }]);
  const manifest = JSON.parse(readFileSync(result.metadataFile, "utf8"));
  assert.equal(manifest.sha256, createHash("sha256").update(readFileSync(f.file)).digest("hex"));
  assert.equal(manifest.pages.length, 2);
  assert.ok(manifest.pages.every(p => /^[a-f0-9]{64}$/.test(p.sourceSha256)));
});

test("a complete final TEXT record without the optional trailing delimiter is captured on both pages", async t => {
  const f = fixture(t, { finalText: true, omitFinalDelimiter: true }), result = await f.run();
  assert.equal(result.ok, true); assert.equal(result.complete, true); assert.equal(result.restored, true);
  const rows = JSON.parse(readFileSync(f.file, "utf8"));
  assert.deepEqual(rows.map(row => row.pageUuid), ["p1", "p2"]);
});

test("a delimiter missing from a non-final record is still rejected", async t => {
  const f = fixture(t, { finalText: true, missingMiddleDelimiter: true }), result = await f.run();
  assert.equal(result.ok, false); assert.match(result.error, /Unsupported schematic source record/);
  assert.equal(result.preserved, true); assert.equal(result.restored, true);
});

test("a final record with an incomplete JSON body is not mistaken for an omitted delimiter", async t => {
  const f = fixture(t, { finalText: true, truncateFinalBody: true }), result = await f.run();
  assert.equal(result.ok, false); assert.equal(result.preserved, true); assert.equal(result.restored, true);
});

test("the final unterminated record remains in the full source change guard", async t => {
  const f = fixture(t, { finalText: true, omitFinalDelimiter: true, changeFinalText: true }), result = await f.run();
  assert.equal(result.ok, false); assert.match(result.error, /source changed/);
  assert.equal(result.preserved, true); assert.equal(result.restored, true);
});

test("native property templates resolve values while preserving the authored name", async t => {
  const f = fixture(t, { partProperties: {
    c1: { name: "={Value}", otherProperty: { Value: "22uF" } },
    c2: { name: "={Manufacturer Part}", manufacturerId: "TX4113" }
  } }), result = await f.run();
  assert.equal(result.ok, true);
  const rows = JSON.parse(readFileSync(f.file, "utf8"));
  assert.deepEqual(rows.map(row => [row.name, row.value]), [["={Value}", "22uF"], ["={Manufacturer Part}", "TX4113"]]);
});

test("explicit scalar values take priority, including zero, and known templates can appear in value", async t => {
  const f = fixture(t, { partProperties: {
    c1: { name: "fallback", value: 0, otherProperty: { Value: "22uF" } },
    c2: { name: "display", value: "={Manufacturer Part}", manufacturerId: "CH217K" }
  } }), result = await f.run();
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(readFileSync(f.file, "utf8")).map(row => row.value), ["0", "CH217K"]);
});

test("embedded templates, expressions and inherited property names are not evaluated", async t => {
  const f = fixture(t, { partProperties: {
    c1: { name: "text ={Value}", otherProperty: { Value: "22uF" } },
    c2: { name: "={constructor}", otherProperty: {} }
  } }), result = await f.run();
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(readFileSync(f.file, "utf8")).map(row => row.value), ["text ={Value}", "={constructor}"]);
});

test("unknown or non-scalar template properties safely retain the original name", async t => {
  const f = fixture(t, { partProperties: {
    c1: { name: "={Missing}", otherProperty: { Value: "22uF" } },
    c2: { name: "={Value}", otherProperty: { Value: { expression: "do not execute" } } }
  } }), result = await f.run();
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(readFileSync(f.file, "utf8")).map(row => row.value), ["={Missing}", "={Value}"]);
});

test("missing second page preserves an existing complete schematic", async t => {
  const f = fixture(t, { failPage: "p2" }), result = await f.run();
  assert.equal(result.ok, false); assert.equal(result.partial, true); assert.equal(result.preserved, true);
  assert.equal(result.restored, true); assert.equal(readFileSync(f.file, "utf8"), f.previous);
  assert.deepEqual(f.opened, ["p1", "p2", "pcb2"]);
});

test("both page APIs returning empty do not hide source components still awaiting load", async t => {
  const f = fixture(t, { emptyPage: "p2" }), result = await f.run();
  assert.equal(result.ok, false); assert.match(result.error, /enumeration disagrees/);
  assert.equal(readFileSync(f.file, "utf8"), f.previous);
});

test("wrong project fails before opening any schematic page", async t => {
  const f = fixture(t), result = await f.run({ projectUuid: "wrong", documentUuid: "pcb2" });
  assert.equal(result.ok, false); assert.deepEqual(f.opened, []);
  assert.equal(readFileSync(f.file, "utf8"), f.previous);
});

test("failure to restore the original PCB prevents publication", async t => {
  const f = fixture(t, { failRestore: true }), result = await f.run();
  assert.equal(result.ok, false); assert.equal(result.restored, false);
  assert.equal(readFileSync(f.file, "utf8"), f.previous);
  assert.equal(existsSync(join(join(f.file, ".."), "sch.snapshot.json")), false);
});

test("a user selecting another project is not navigated back or overwritten", async t => {
  const f = fixture(t, { hijack: true }), result = await f.run();
  assert.equal(result.ok, false); assert.equal(result.restored, false);
  assert.equal(f.current().parentProjectUuid, "other-project");
  assert.deepEqual(f.opened, ["p1"]); assert.equal(readFileSync(f.file, "utf8"), f.previous);
});

test("duplicate designators across pages cannot silently replace another part", async t => {
  const f = fixture(t, { duplicateRef: true }), result = await f.run();
  assert.equal(result.ok, false); assert.match(result.error, /duplicate designators/);
  assert.equal(readFileSync(f.file, "utf8"), f.previous);
});

test("source content changed during a page read is rejected despite identical component lists", async t => {
  const f = fixture(t, { changeSource: true }), result = await f.run();
  assert.equal(result.ok, false); assert.match(result.error, /source changed/);
  assert.equal(readFileSync(f.file, "utf8"), f.previous);
});

test("missing pin arrays are reported instead of publishing partial geometry", async t => {
  const f = fixture(t, { missingPins: true }), result = await f.run();
  assert.equal(result.ok, false); assert.match(result.error, /pins are unavailable/);
  assert.equal(readFileSync(f.file, "utf8"), f.previous);
});
