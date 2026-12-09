import test from "node:test";
import assert from "node:assert/strict";
import { placeSchematicComponent } from "../src/schematic-place.mjs";

// Use the same serialized page function as the MCP tool, so hidden module dependencies fail here too.
const place = new Function("return (" + placeSchematicComponent.toString() + ")")();
function fixture({ ignorePose = false, throwAfterModify = false, corruptSupplier = false } = {}) {
  const calls = [];
  let current;
  const device = { uuid: "system-device-32", libraryUuid: "system-lib" };
  const api = {
    lib_Device: { getByLcscIds: async () => [device] },
    sch_PrimitiveComponent: {
      create: async (dev, x, y, part, rotation, mirror) => {
        calls.push(["create", rotation, mirror]);
        assert.equal(dev, device);
        current = {
          primitiveId: "new-part", x, y, rotation: ((360 - rotation) % 360 + 360) % 360, mirror,
          designator: "R1", uniqueId: "new-unique", supplierId: "C22775", supplier: "LCSC",
          manufacturer: "UNI-ROYAL", manufacturerId: "0402WGF0000TCE", name: "0R",
          component: { uuid: "local-device-16" }, symbol: { uuid: "local-symbol-16" }, footprint: { uuid: "local-fp-16" },
        };
        return structuredClone(current);
      },
      get: async id => {
        assert.equal(id, "new-part");
        calls.push(["get"]);
        return structuredClone(current);
      },
      modify: async (id, props) => {
        assert.equal(id, "new-part");
        calls.push(["modify", structuredClone(props)]);
        const stale = structuredClone(current);
        // Reproduce the SDK's omitted BOM fields reverting to device defaults.
        for (const key of ["supplierId", "supplier", "manufacturer", "manufacturerId", "name", "designator", "uniqueId"]) {
          current[key] = key in props ? props[key] : "re-derived";
        }
        if (!ignorePose) for (const key of ["x", "y", "rotation", "mirror"]) current[key] = props[key];
        if (corruptSupplier) current.supplierId = "C-wrong";
        if (throwAfterModify) throw new Error("Runtime.evaluate timed out after mutation");
        return stale;
      },
      delete: async () => { assert.fail("Ambiguous placement must not delete a possibly edited primitive"); },
    },
  };
  return { api, calls, state: () => current };
}

test("placement corrects reversed create rotation, preserves new device/BOM and reads fresh pose", async () => {
  for (const rotation of [90, 270]) {
    const f = fixture();
    const result = await place(f.api, { lcsc: "C22775", x: 3505, y: 1445, rotation, mirror: true, designator: "RL1" });
    assert.equal(result.rotation, rotation);
    assert.equal(result.mirror, true);
    assert.equal(result.designator, "RL1");
    assert.equal(result.supplierId, "C22775");
    assert.equal(result.uniqueId, "new-unique");
    assert.equal(result.component.uuid, "local-device-16");
    assert.equal(result.footprint.uuid, "local-fp-16");
    assert.equal(result.poseVerified, true);
    assert.deepEqual(f.calls.map(call => call[0]), ["create", "get", "modify", "get"]);
    assert.equal(f.calls[2][1].rotation, rotation);
  }
});

test("default zero rotation still normalizes and verifies the automatic designator", async () => {
  const f = fixture();
  const result = await place(f.api, { lcsc: "C22775", x: 0, y: 0 });
  assert.equal(result.rotation, 0);
  assert.equal(result.mirror, false);
  assert.equal(result.designator, "R1");
  assert.equal(result.supplierId, "C22775");
  assert.equal(f.calls.filter(call => call[0] === "modify").length, 1);
});

test("a nonconforming pose or changed supplier fails readback with the created primitive ID", async () => {
  for (const flags of [{ ignorePose: true }, { corruptSupplier: true }]) {
    const f = fixture(flags);
    await assert.rejects(place(f.api, { lcsc: "C22775", x: 3505, y: 1445, rotation: 90 }),
      /Component new-part was created but pose normalization\/readback failed/);
    assert.equal(f.calls.filter(call => call[0] === "create").length, 1);
  }
});

test("an ambiguous modify timeout never creates or modifies the component a second time", async () => {
  const f = fixture({ throwAfterModify: true });
  await assert.rejects(place(f.api, { lcsc: "C22775", x: 3505, y: 1445, rotation: 90 }),
    /Component new-part.*Inspect this existing primitive before retrying/);
  assert.deepEqual(f.calls.map(call => call[0]), ["create", "get", "modify"]);
  assert.equal(f.state().rotation, 90);
});
