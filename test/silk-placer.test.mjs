// silk_placer.py on a synthetic one-part board: free silk strings that sit clear of the pads on their own layer stay
// put and are kept clear by the designators; one that covers a pad is moved off it. Needs Python (PYTHON or
// `python` on PATH), skipped otherwise; files go to a temp dir that is removed afterwards.
import { test, after } from "node:test";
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
