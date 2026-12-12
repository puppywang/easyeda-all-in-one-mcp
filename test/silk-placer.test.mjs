// silk_placer.py on a synthetic one-part board: free silk strings that sit clear of the pads on their own layer stay
// put and are kept clear by the designators; one that covers a pad is moved off it. Needs Python (PYTHON or
// `python` on PATH), skipped otherwise; files go to a temp dir that is removed afterwards.
import { test, after } from "node:test";
import { runInNewContext } from "node:vm";
import { makeFlow } from "../pcb-flow/flow.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const PY = process.env.PYTHON || "python";
const havePython = spawnSync(PY, ["--version"], { timeout: 10000 }).status === 0;
const placer = join(dirname(fileURLToPath(import.meta.url)), "..", "pcb-flow", "silk_placer.py");
const dir = mkdtempSync(join(tmpdir(), "silk-placer-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

// board 1200 x 1200 mil, DSN origin at its centre; one 40 x 40 top pad at (0, 0) under part U1
const dsn = `(pcb t
  (structure
    (boundary(path signal 0 0 0 1200 0 1200 1200 0 1200 0 0 )
    )
  )
  (library
    (image u1
      (pin pA 1 600 600)
    )
    (padstack pA
      (shape(polygon TopLayer 0 -20 -20 20 -20 20 20 -20 20))
    )
  )
)`;
const bb = (minX, minY, maxX, maxY) => ({ minX, minY, maxX, maxY });
const KEEP = bb(-60, 40, 60, 80); // right where U1's designator would go (above the part)
const labels = [
  { kind: "attr", id: "a1", owner: "c1", text: "U1", x: 0, y: 0, align: 3, bb: bb(0, 0, 40, 30) },
  { kind: "string", id: "s1", text: "TITLE", layer: 3, x: -50, y: -10, align: 3, bb: bb(-50, -10, 50, 10) },
  { kind: "string", id: "s2", text: "KEEP", layer: 3, x: -60, y: 40, align: 3, bb: KEEP },
  { kind: "string", id: "s3", text: "BOTTOM", layer: 4, x: -50, y: -10, align: 3, bb: bb(-50, -10, 50, 10) },
];
const board = { comps: [{ id: "c1", des: "U1", fp: "u1", layer: 1, rot: 0, x: 0, y: 0, pins: [], bbox: bb(-30, -30, 30, 30) }] };
const files = { labels: "labels.json", board: "board.json", dsn: "raw.dsn", plan: "plan.json", spec: "floorplan.json" };
for (const [k, v] of Object.entries(files)) files[k] = join(dir, v);
writeFileSync(files.labels, JSON.stringify({ labels }));
writeFileSync(files.board, JSON.stringify(board));
writeFileSync(files.dsn, dsn);
writeFileSync(files.spec, JSON.stringify({ board_half: 600 }));

const overlap = (a, b, gap = 0) => a[0] < b[2] + gap && b[0] < a[2] + gap && a[1] < b[3] + gap && b[1] < a[3] + gap;

test("free strings: kept when clear of their layer's pads, moved off a covered pad", { skip: !havePython && "no python" }, () => {
  const r = spawnSync(PY, [placer, files.labels, files.board, files.dsn, files.plan, files.spec], { timeout: 60000, encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  const plan = JSON.parse(readFileSync(files.plan, "utf-8"));
  const by = Object.fromEntries(plan.map((p) => [p.text, p]));
  assert.ok(!by.KEEP, "a string clear of the pads is not moved");
  assert.ok(!by.BOTTOM, "a bottom string over a top-only pad is not moved");
  const t = by.TITLE;
  assert.ok(t && !t.failed && t.layer === 3, JSON.stringify(t));
  const pad = [-20, -20, 20, 20];
  assert.ok(!overlap([t.x, t.y, t.x + 100, t.y + 20], pad, 8), `TITLE still near the pad: ${JSON.stringify(t)}`);
  const u = by.U1;
  assert.ok(u && !u.failed, JSON.stringify(u));
  const ubox = [u.x, u.y, u.x + 40, u.y + 30];
  assert.ok(!overlap(ubox, [KEEP.minX, KEEP.minY, KEEP.maxX, KEEP.maxY]), `U1 placed over KEEP: ${JSON.stringify(u)}`);
  assert.ok(!overlap(ubox, pad, 8), "U1 designator too close to the pad");
});

// A non-centred board (editor origin at its lower-left corner, DSN == editor coordinates) with rounded corners and a
// bottom-side part: pads must land where the editor has them, the bottom designator must go on bottom silk anchored
// at its lower-right corner, and no label may sit in a rounded-off corner.
const dir2 = mkdtempSync(join(tmpdir(), "silk-placer-test-"));
after(() => rmSync(dir2, { recursive: true, force: true }));
const R = 100, BW = 2000, BH = 1000;
const arc = (cx, cy, a0) => [0, 1, 2, 3].map(i => { const a = (a0 + i * 30) * Math.PI / 180; return [cx + R * Math.cos(a), cy + R * Math.sin(a)]; });
const ring = [...arc(BW - R, R, 270), ...arc(BW - R, BH - R, 0), ...arc(R, BH - R, 90), ...arc(R, R, 180)];
ring.push(ring[0]);
const dsn2 = `(pcb t
  (structure
    (boundary(path signal 0 ${ring.flat().map(v => v.toFixed(2)).join(" ")} )
    )
  )
  (library
    (image u1
      (pin pT 1 1000 500)
    )
    (image r1
      (pin pB 1 400 300)
    )
    (padstack pT
      (shape(polygon TopLayer 0 -20 -20 20 -20 20 20 -20 20))
    )
    (padstack pB
      (shape(polygon BottomLayer 0 -20 -20 20 -20 20 20 -20 20))
    )
  )
)`;
const labels2 = [
  { kind: "attr", id: "a1", owner: "c1", text: "U1", x: 0, y: 0, align: 3, bb: bb(0, 0, 40, 30) },
  { kind: "attr", id: "a2", owner: "c2", text: "R1", x: 0, y: 0, align: 3, bb: bb(0, 0, 40, 30) },
  { kind: "attr", id: "a3", owner: "c3", text: "C9", x: 0, y: 0, align: 3, bb: bb(0, 0, 40, 30) },
];
const board2 = { comps: [
  { id: "c1", des: "U1", fp: "u1", layer: 1, rot: 0, x: 1000, y: 500, pins: [], bbox: bb(970, 470, 1030, 530) },
  { id: "c2", des: "R1", fp: "r1", layer: 2, rot: 0, x: 400, y: 300, pins: [], bbox: bb(370, 270, 430, 330) },
  // in the lower-left corner: the square-board candidates left of / below it fall in the rounded-off area
  { id: "c3", des: "C9", fp: "c9", layer: 1, rot: 0, x: 60, y: 60, pins: [], bbox: bb(40, 40, 80, 80) },
] };
const f2 = Object.fromEntries(Object.entries(files).map(([k]) => [k, join(dir2, k + ".json")]));
writeFileSync(f2.labels, JSON.stringify({ labels: labels2 }));
writeFileSync(f2.board, JSON.stringify(board2));
writeFileSync(f2.dsn, dsn2);
writeFileSync(f2.spec, JSON.stringify({ board_half_x: BW / 2, board_half_y: BH / 2, board_center_x: BW / 2, board_center_y: BH / 2,
  dsn_offset_x: 0, dsn_offset_y: 0 }));

test("non-centred rounded board: real pad positions, bottom designators on bottom silk, corners respected", { skip: !havePython && "no python" }, () => {
  const r = spawnSync(PY, [placer, f2.labels, f2.board, f2.dsn, f2.plan, f2.spec], { timeout: 60000, encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  const by = Object.fromEntries(JSON.parse(readFileSync(f2.plan, "utf-8")).map((p) => [p.text, p]));
  for (const t of ["U1", "R1", "C9"]) assert.ok(by[t] && !by[t].failed, `${t}: ${JSON.stringify(by[t])}`);
  const u = by.U1, r1 = by.R1, c9 = by.C9;
  assert.equal(u.layer, 3);
  assert.ok(!overlap(u.box, [980, 480, 1020, 520], 8), "U1 designator covers its top pad at the editor position");
  assert.ok(Math.hypot((u.box[0] + u.box[2]) / 2 - 1000, (u.box[1] + u.box[3]) / 2 - 500) < 120, "U1 designator not next to U1");
  assert.equal(r1.layer, 4, "bottom part designator on bottom silk");
  assert.equal(r1.mirror, true);
  assert.equal(r1.x, r1.box[2], "bottom designator anchored at its lower-right corner");
  assert.ok(!overlap(r1.box, [380, 280, 420, 320], 8), "R1 designator covers its bottom pad");
  // every corner of C9's box keeps >= 12 mil from the rounded corner (centre (R, R), radius R)
  for (const [x, y] of [[c9.box[0], c9.box[1]], [c9.box[2], c9.box[1]], [c9.box[2], c9.box[3]], [c9.box[0], c9.box[3]]]) {
    assert.ok(x >= 12 && y >= 12, `C9 outside the board: ${JSON.stringify(c9)}`);
    if (x < R && y < R) assert.ok(Math.hypot(x - R, y - R) <= R - 12 + 0.5, `C9 in the rounded-off corner: ${JSON.stringify(c9)}`);
  }
});

test("silk preview, bad DSN and a change after planning leave real quarter-turn labels untouched", { skip: !havePython }, async () => {
  const doc = { documentType: 3, uuid: "pcb", parentProjectUuid: "p" };
  const label = { key: "Designator", primitiveId: "a", parentPrimitiveId: "c1", value: "U1",
    x: 100, y: 200, rotation: 90, valueVisible: true, alignMode: 3 };
  const snapshot = structuredClone(label);
  let raw = dsn, version = 0, edited = false;
  const r = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => doc },
    dmt_Pcb: { getCurrentPcbInfo: async () => doc },
    sys_FileManager: { getDocumentSource: async () => '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"pcb"}|\n' + version },
    pcb_PrimitiveComponent: {
      getAll: async () => [{ primitiveId: "c1", designator: "U1", layer: 1, x: 0, y: 0, rotation: 0 }],
      getAllPinsByPrimitiveId: async () => [{ padNumber: "1", x: 0, y: 0 }],
    },
    pcb_PrimitiveAttribute: {
      getAll: async () => [label], get: async () => label,
      modify: async (_, change) => { edited = true; Object.assign(label, change); return true; },
    },
    pcb_PrimitiveString: { getAll: async () => [] },
    pcb_Primitive: { getPrimitivesBBox: async ([id]) => {
      if (id === "c1") return bb(-30, -30, 30, 30);
      const { x, y, rotation } = label;
      return bb(x, y, x + (rotation ? 20 : 40), y + (rotation ? 40 : 20));
    } },
    pcb_ManufactureData: { getDsnFile: async () => ({ text: async () => raw }) },
  };
  const context = { window: { _EXTAPI_ROOT_: r }, crypto: globalThis.crypto, TextEncoder };
  const flow = makeFlow({ evalFn: async src => JSON.parse(JSON.stringify(await runInNewContext("(" + src + ")()", context))) });
  writeFileSync(join(dir, "floorplan.json"), JSON.stringify({ board_half: 600 }));
  const preview = await flow.silk(dir, { dryRun: true });
  assert.deepEqual([preview.placed, preview.planned], [0, 1]);
  const [p] = JSON.parse(readFileSync(preview.planFile, "utf8"));
  assert.equal(p.box[2] - p.box[0], 40);
  assert.equal(p.box[3] - p.box[1], 20);
  raw = dsn.replace("(pin pA", "(pin ps99");
  await assert.rejects(flow.silk(dir), /ps99/);
  r.pcb_ManufactureData.getDsnFile = async () => ({ text: async () => { version++; return dsn; } });
  await assert.rejects(flow.silk(dir), /PCB changed/);
  assert.equal(edited, false);
  assert.deepEqual(label, snapshot);
  r.pcb_ManufactureData.getDsnFile = async () => ({ text: async () => dsn });
  assert.equal((await flow.silk(dir)).placed, 1);
  assert.equal(label.rotation, 0);
});
