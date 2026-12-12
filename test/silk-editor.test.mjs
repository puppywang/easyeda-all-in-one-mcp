import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

function fixture() {
  const initial = [
    { primitiveId: "a", value: "R1", valueVisible: true, key: "Designator", parentPrimitiveId: "c", x: 20, y: 30, rotation: 90 },
    { primitiveId: "s", text: "GND", layer: 4, mirror: true, x: 50, y: 120, rotation: 270 },
  ];
  const state = structuredClone(initial);
  const writes = [];
  const doc = { uuid: "pcb", parentProjectUuid: "p", documentType: 3 };
  const api = index => ({
    getAll: async () => [state[index]],
    get: async () => ({ ...state[index] }),
    modify: async (id, patch) => {
      writes.push(id);
      Object.assign(state[index], patch);
      return true;
    },
  });
  const r = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => doc },
    pcb_PrimitiveAttribute: api(0), pcb_PrimitiveString: api(1),
    pcb_Primitive: { getPrimitivesBBox: async ([id]) => {
      const { x, y, rotation } = state.find(c => c.primitiveId === id);
      return { minX: x, minY: y, maxX: x + (rotation ? 10 : 20), maxY: y + (rotation ? 20 : 10) };
    } },
  };
  const snippet = name => runInNewContext("(" + readFileSync(new URL("../pcb-flow/js/silk_" + name + ".js", import.meta.url), "utf8") + ")", { r });
  const measure = snippet("measure");
  const apply = snippet("apply");
  const plan = [{ kind: "attr", text: "R1", id: "a", x: 90, y: 110, layer: 3, box: [90, 110, 110, 120] },
    { kind: "string", text: "GND", id: "s", x: 30, y: 90, layer: 3, mirror: false, box: [30, 90, 50, 100] }];
  const args = async () => ({ ...(await measure()), plan, expected: { documentUuid: "pcb", projectUuid: "p" } });
  return { r, doc, initial, state, writes, args, apply };
}

test("silk measurement is read-only and successful changes are read back", async () => {
  const f = fixture();
  const args = await f.args();
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.state, f.initial);
  assert.deepEqual(Array.from(args.labels, l => l.rotation), [90, 270]);
  assert.equal((await f.apply(args)).length, 2);
  assert.deepEqual(f.writes, ["a", "s"]);
  assert.deepEqual(f.state.map(l => l.rotation), [0, 0]);
});

test("skips all writes if a label, plan or document has changed", async () => {
  for (const scenario of ["label", "plan", "page"]) {
    const f = fixture(), args = await f.args();
    if (scenario === "label") f.state[1].text = "changed";
    if (scenario === "plan") args.plan[1].failed = true;
    if (scenario === "page") f.doc.uuid = "other";
    await assert.rejects(f.apply(args));
    assert.deepEqual(f.writes, []);
  }
});

test("even a throw after the last mutation restores position, rotation, layer and mirror in reverse order", async () => {
  const f = fixture();
  const modify = f.r.pcb_PrimitiveString.modify;
  f.r.pcb_PrimitiveString.modify = async (id, patch) => {
    await modify(id, patch);
    if (!patch.rotation) throw new Error("injected failure");
  };
  await assert.rejects(f.apply(await f.args()), /Original silk positions and rotations verified/);
  assert.deepEqual(f.writes, ["a", "s", "s", "a"]);
  assert.deepEqual(f.state, f.initial);
});

test("failure after switching boards does not try to restore on the wrong board", async () => {
  const f = fixture();
  f.r.pcb_PrimitiveString.modify = async () => { f.doc.uuid = "other"; throw new Error("changed"); };
  await assert.rejects(f.apply(await f.args()), /Restoration unconfirmed for s, a/);
  assert.deepEqual(f.writes, ["a"]);
});
