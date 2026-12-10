import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dsnTranslationFromOutline, isNonCentred, requireDsnTranslation } from "../pcb-flow/board-coordinates.mjs";

test("a translated USB hub outline yields the real DSN/editor offset", () => {
  const dsn = "(boundary (path pcb 0 0 0 3930 0 3930 2120 0 2120 0 0))";
  const bbox = { minX: 325, minY: -2440, maxX: 4255, maxY: -320 };
  assert.deepEqual(dsnTranslationFromOutline(dsn, bbox), { dsn_offset_x: -325, dsn_offset_y: 2440 });
  assert.equal(dsnTranslationFromOutline(dsn, { ...bbox, maxX: 5000 }), null);
  const fp = { board_center_x: 2290, board_center_y: -1380 };
  assert.equal(isNonCentred(fp), true);
  assert.throws(() => requireDsnTranslation(fp), /explicit dsn_offset/);
  assert.doesNotThrow(() => requireDsnTranslation({ ...fp, dsn_offset_x: -325, dsn_offset_y: 2440 }));
});

test("DSN plane generation translates absolute PCB bounds and preserves centred legacy output", () => {
  const path = fileURLToPath(new URL("../pcb-flow/dsn_prep.py", import.meta.url));
  const script = `import importlib.util, json, sys
s = importlib.util.spec_from_file_location("dsn_prep", sys.argv[1])
m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
t = "(pcb test\\n  (structure\\n    (layer TopLayer (type signal))\\n    (layer Inner1 (type signal))\\n  )\\n  (placement\\n  )\\n)\\n"
base = dict(board_half_x=1965, board_half_y=1060, board_center_x=2290, board_center_y=-1380, dsn_offset_x=-325, dsn_offset_y=2440, pours=[dict(net="GND", layers=[15])])
full, _ = m.declare_planes(t, base)
explicit, _ = m.declare_planes(t, {**base, "pours": [dict(net="GND", layers=[15], x0=400, x1=500, y0=-2000, y1=-1800)]})
legacy, _ = m.declare_planes(t, dict(board_half_x=50, board_half_y=30, pours=[dict(net="GND",layers=[15])]))
bad = dict(base); del bad["dsn_offset_x"]; del bad["dsn_offset_y"]
try:
 m.declare_planes(t, bad)
 raise AssertionError("Non-centred translation was guessed")
except ValueError as e:
 assert "explicit dsn_offset" in str(e)
print(json.dumps(dict(full=full, explicit=explicit, legacy=legacy)))
`;
  const p = spawnSync(process.env.PYTHON || "python", ["-c", script, path], { encoding: "utf8", windowsHide: true, timeout: 10000 });
  assert.equal(p.status, 0, p.stderr);
  const result = JSON.parse(p.stdout);
  assert.match(result.full, /\(polygon Inner1 0 0 0 3930 0 3930 2120 0 2120 0 0\)/);
  assert.match(result.explicit, /\(polygon Inner1 0 75 440 175 440 175 640 75 640 75 440\)/);
  assert.match(result.legacy, /\(polygon Inner1 0 0 0 100 0 100 60 0 60 0 0\)/);
});

test("live pour defaults use board centre while explicit bounds remain absolute", async () => {
  const plans = [];
  const r = {
    pcb_PrimitivePour: { getAllPrimitiveId: async () => [], delete: async () => {},
      create: async (net, layer, poly) => { plans.push({ net, layer, poly }); return { primitiveId: String(plans.length) }; } },
    pcb_MathPolygon: { createPolygon: points => points },
  };
  const src = readFileSync(new URL("../pcb-flow/js/pours.js", import.meta.url), "utf8");
  const fn = new Function("r", "return (" + src + ");")(r);
  await fn({ half_x: 1965, half_y: 1060, center_x: 2290, center_y: -1380,
    pours: [{ net: "GND", layers: [15] }, { net: "+5V", layers: [16], x0: 400, x1: 500, y0: -2000, y1: -1800 }] });
  assert.deepEqual(plans[0].poly, ["R", 325, -280, 3930, 2200, 0, 0]);
  assert.deepEqual(plans[1].poly, ["R", 400, -1800, 100, 200, 0, 0]);
});
