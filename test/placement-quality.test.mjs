import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkRoutedInputs, compactQualityPlan, qualityInputs, readQualityPlan } from "../pcb-flow/quality-inputs.mjs";
import { reportPairBudgets } from "../pcb-flow/quality-report.mjs";
import { makeFlow } from "../pcb-flow/flow.mjs";

const never = () => assert.fail("offline validation reached the editor");
const flow = makeFlow({ evalFn: never, cdpSend: never, openDocumentWait: never });
const run = "20261201-010203";
const move = { ref: "C5", x: -50, y: 15, rot: 90 };

function budgetRow(id, lengths, pair = {}) {
  return { id, mean: { score: 10 }, seeds: lengths.map((deltaMm, i) => ({
    ok: true, seed: i + 1,
    pairCopper: [
      { p: "P", n: "N", padsP: 4, padsN: 4, budgetMm: 10, deltaMm, ...pair },
      { p: "A", n: "B", padsP: 2, padsN: 3, budgetMm: 10, deltaMm: 70 },
    ],
  })) };
}

function screenBudgets(...rows) {
  return reportPairBudgets({
    summary: "original summary", rows, expectedSeeds: 3,
    decision: { winner: "fast", winner_small: "tight", rows: rows.map(r => ({
      id: r.id, verdict: r.id === "rejected" ? "rejected" : "better",
    })) },
  });
}

test("relative gains expose every over-budget seed and keep the all-seed screen independent", () => {
  const fastest = budgetRow("fast", [12, 5, 15]);
  const tight = budgetRow("tight", [10, 10, 9]);
  tight.seeds[1].pairCopper.reverse();
  const result = screenBudgets(fastest, tight, budgetRow("rejected", [1, 2, 1]));
  assert.deepEqual(result.withinPairBudget, ["tight"]);
  assert.equal(result.decision.winner, "fast");
  assert.deepEqual(result.rows[0].pairBudget, {
    status: "over", checkedPairs: 1, observedOnly: 1, overSeeds: [1, 3],
  });
  assert.equal(result.rows[1].pairBudget.status, "within");
  assert.match(result.summary, /fast .*1、3 .*pairsOverBudget/);
  assert.ok(result.summary.endsWith("original summary"));
  assert.equal(fastest.pairBudget, undefined);
  assert.doesNotMatch(screenBudgets(tight).summary, /pairsOverBudget/);
  assert.match(screenBudgets(budgetRow("tight", [6, 12, 2])).summary, /tight .*2 .*pairsOverBudget/);
});

test("missing, failed or inconsistent pair measurements never qualify for all-seed screening", () => {
  for (const change of [
    r => r.seeds.pop(), r => { r.seeds[1].seed = 1; }, r => { r.seeds[2].ok = false; },
    r => { r.mean = null; }, r => r.seeds[1].pairCopper.pop(),
    r => { r.seeds[1].pairCopper[0].budgetMm = 11; }, r => { r.seeds[0].pairCopper[1].padsN = 5; },
    r => { r.seeds[0].pairCopper[0].deltaMm = NaN; }, r => { delete r.seeds[2].pairCopper; },
    r => r.seeds[0].pairCopper.push(r.seeds[0].pairCopper[0]),
  ]) {
    const data = budgetRow("fast", [2, 3, 4]);
    change(data);
    const result = screenBudgets(data);
    assert.deepEqual(result.withinPairBudget, []);
    assert.equal(result.rows[0].pairBudget.status, "incomplete");
    assert.match(result.summary, /无法确认预算/);
  }
});

test("summaries distinguish retained pair reroutes from independent routings", () => {
  const original = budgetRow("fast", [5, 6, 7]);
  const kept = { ...original, retainedPairs: { seed: 2 } };
  assert.doesNotMatch(screenBudgets(original).summary, /保留走线/);
  assert.match(screenBudgets(kept).summary, /保留走线.*fast 取第 2 轮/);
  assert.deepEqual(screenBudgets(kept).withinPairBudget, ["fast"]);
});

test("observation-only and empty rows are not evidence of compliance", () => {
  const row = budgetRow("fast", [9, 9, 9], { padsN: 1, padsP: 1 });
  for (const expected of [2, 0]) {
    const result = screenBudgets(row);
    assert.deepEqual(result.withinPairBudget, []);
    assert.deepEqual(result.rows[0].pairBudget, {
      status: "not_applicable", checkedPairs: 0, observedOnly: expected, overSeeds: [],
    });
    for (const s of row.seeds) s.pairCopper = [];
  }
});

test("compact MCP plans keep the run ID and quality metrics without copying placement coordinates", () => {
  const original = { run, file: "quality-plan.json", returnPaths: { checked: 9, missing: 5, byNet: { DIN: 5 } },
    copper: { pairCopper: [{}] }, candidates: { supply: {
      moves: [move], frozenPins: { decapsFar: 2 }, bodySpacing: { shortPairs: 0 }, projectedMissingAtOriginalVias: 4,
    } } };
  const brief = compactQualityPlan(original);
  assert.deepEqual(brief, { run, file: original.file, returnPaths: { checked: 9, missing: 5 }, candidates: {
    supply: { moveCount: 1, frozenPins: { decapsFar: 2 }, bodySpacing: { shortPairs: 0 }, projectedMissingAtOriginalVias: 4 },
  } });
  assert.deepEqual(original.candidates.supply.moves, [move]);
  assert.deepEqual(compactQualityPlan({ ...original, candidates: {} }).candidates, {});
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "pcb-quality-"));
  const files = [], dirs = [dir];
  t.after(() => {
    for (const f of files) unlinkSync(f);
    for (const d of dirs.reverse()) rmdirSync(d);
  });
  function folder(parent, name) {
    const path = join(parent, name);
    mkdirSync(path);
    dirs.push(path);
    return path;
  }
  function save(parent, name, data) {
    const path = join(parent, name);
    writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data));
    files.push(path);
    return path;
  }
  const work = folder(dir, "work");
  const path = folder(folder(work, "analysis"), run);
  const dsn = save(work, "analyze.dsn", "(pcb test)");
  const board = save(work, "board.json", { comps: [] });
  const tracks = save(work, "tracks.json", { lines: [] });
  const floorplan = save(dir, "floorplan.json", { target: { projectUuid: "project", documentUuid: "pcb" } });
  const schematic = save(work, "sch.json", []);
  const meta = { complete: true, projectUuid: "project", pcbUuid: "pcb",
    sha256: createHash("sha256").update(readFileSync(schematic)).digest("hex") };
  const metadata = save(work, "sch.snapshot.json", meta);
  const inputs = qualityInputs(dir, dsn);
  const plan = { inputs, candidates: { clock: { moves: [move] }, supply: { moves: [move] } } };
  const file = save(path, "quality-plan.json", plan);
  return { dir, dsn, board, tracks, floorplan, schematic, metadata, meta, file, plan, folder, save, work };
}

test("short quality plan IDs select exact poses and only the original export", t => {
  const { dir, dsn, plan, file } = fixture(t);
  const opts = { run, variants: ["clock"] };
  assert.deepEqual(readQualityPlan(dir, opts), { candidates: { clock: [move] }, dsn });
  assert.throws(() => readQualityPlan(dir, { run, variants: ["missing"] }), /Unknown/);
  assert.throws(() => readQualityPlan(dir, { run, variants: ["clock", "clock"] }), /distinct/);
  assert.throws(() => readQualityPlan(dir, { run: "../" + run }), /run ID/);
  plan.inputs.export = "../analyze.dsn";
  writeFileSync(file, JSON.stringify(plan));
  assert.throws(() => readQualityPlan(dir, opts), /input hashes/);
});

test("stale snapshot, other PCB, incomplete schematic and corrupt plan fail before routing", async t => {
  const f = fixture(t);
  for (const key of ["board", "tracks", "dsn", "floorplan", "schematic", "metadata", "file"]) {
    const old = readFileSync(f[key]);
    writeFileSync(f[key], JSON.stringify(key === "metadata" ? { ...f.meta, pcbUuid: "wrong" } :
      key === "file" ? { inputs: f.plan.inputs, candidates: { clock: { moves: [{}] } } } : {}));
    await assert.rejects(flow.verifyMoves(f.dir, { fromPlan: { run } }), /Stale|incomplete|Invalid moves/);
    writeFileSync(f[key], old);
  }
  writeFileSync(f.metadata, JSON.stringify({ ...f.meta, complete: false }));
  assert.throws(() => qualityInputs(f.dir, f.dsn), /incomplete/);
});

test("return feedback is offline and checks the original board before reading previous routes", async t => {
  const f = fixture(t);
  const prior = f.folder(f.folder(f.work, "optimize"), run);
  const base = f.folder(prior, "base");
  f.save(base, "board.json", { comps: ["different"] });
  const qualityPlan = { returnFeedbackRun: run };
  await assert.rejects(flow.analyze(f.dir, { qualityPlan }), /differs from the requested board/);
  await assert.rejects(flow.analyze(f.dir, { qualityPlan, refresh: true }), /returnFeedbackRun/);
  await assert.rejects(flow.analyze(f.dir, { qualityPlan: { ...qualityPlan, startMoves: [move] } }), /returnFeedbackRun/);
  await assert.rejects(flow.analyze(f.dir, { qualityPlan: { returnFeedbackRun: "../" + run } }), /returnFeedbackRun/);
});

test("pair retention requires an offline source, a plan and unambiguous positive nets", async t => {
  const f = fixture(t);
  const retainPairs = { run: run + "-verify", positiveNets: ["D+"] };
  const fromPlan = { run, variants: ["clock"] };
  for (const opts of [
    { retainPairs }, { retainPairs, fromPlan, candidates: {} }, { retainPairs, fromPlan, refresh: true },
    { retainPairs, fromPlan, reviewRun: run }, { fromPlan, retainPairs: { ...retainPairs, run: "../" + run } },
    ...[[], ["D+", "D+"], [" "]].map(positiveNets => ({ fromPlan, retainPairs: { ...retainPairs, positiveNets } })),
  ]) await assert.rejects(flow.verifyMoves(f.dir, opts), /retainPairs/);
  const base = f.folder(f.folder(f.folder(f.work, "optimize"), retainPairs.run), "base");
  f.save(base, "board.json", { comps: [{ des: "U1" }] });
  await assert.rejects(flow.verifyMoves(f.dir, { fromPlan, retainPairs }), /snapshot differs/);
});

test("prevent mixed or ambiguous routing requests before any refresh", async () => {
  await assert.rejects(flow.analyze(".", { qualityPlan: {}, moves: [move] }), /routed baseline/);
  await assert.rejects(flow.analyze(".", { qualityPlan: {}, preroute: true }), /routed baseline/);
  for (const opts of [
    { reviewRun: run, candidates: { a: [move] } }, { reviewRun: "../" + run },
    { reviewRun: run, refresh: true }, { fromPlan: { run }, refresh: true },
    { fromPlan: { run }, candidates: { test: [move] } },
    { candidates: { "a b": [move], "a_b": [move] } }, { candidates: { base: [move] } },
    { candidates: { verified_moves: [move] } }, { candidates: { "CON.log": [move] } },
    { candidates: { example: [move, move] } }, { candidates: { example: [] } },
  ]) await assert.rejects(flow.verifyMoves(".", opts), /fromPlan|reviewRun|candidates/);
});

test("quality reviews verify the worker's copy and reject stale schematic metadata before routing", async t => {
  const f = fixture(t);
  const base = f.folder(f.dir, "base");
  for (const [name, key] of Object.entries({
    "board.json": "board", "sch.json": "schematic", "floorplan.json": "floorplan", "route_raw.dsn": "dsn",
  })) f.save(base, name, readFileSync(f[key], "utf8"));
  const inputs = qualityInputs(f.dir, f.dsn, { tracks: false });
  assert.equal(inputs.hashes.tracks, undefined);
  checkRoutedInputs(f.dir, inputs);
  writeFileSync(join(base, "sch.json"), "[]\n");
  assert.throws(() => checkRoutedInputs(f.dir, inputs), /differs.*schematic/);
  f.save(f.work, "route_raw.dsn", "(pcb test)");
  writeFileSync(f.metadata, JSON.stringify({ ...f.meta, complete: false }));
  const opts = { refresh: false, qualityReview: true };
  await assert.rejects(flow.optimize(f.dir, opts), /Schematic snapshot is incomplete/);
  await assert.rejects(flow.verifyMoves(f.dir, { ...opts, candidates: { proposed: [move] } }), /Schematic snapshot is incomplete/);
});

test("review failure invalidates old recommendations and preserves raw evidence", async t => {
  const f = fixture(t);
  const dir = f.folder(f.folder(f.work, "optimize"), run);
  const corrupt = f.save(dir, "optimize.json", "{");
  const raw = f.save(dir, "best_moves.json", [move]);
  const file = f.save(dir, "quality-review.json", { decision: { winner: "old" } });
  const summary = f.save(dir, "reviewed-summary.md", "previous winner");
  const lists = ["verified_moves.json", "verified_moves_small.json"].map(n => f.save(dir, n, [move]));
  await assert.rejects(flow.verifyMoves(f.dir, { reviewRun: run }), SyntaxError);
  assert.equal(readFileSync(corrupt, "utf8"), "{");
  assert.deepEqual(JSON.parse(readFileSync(raw)), [move]);
  assert.equal(JSON.parse(readFileSync(file)).decision.winner, null);
  assert.doesNotMatch(readFileSync(summary, "utf8"), /previous winner/);
  for (const list of lists) assert.equal(JSON.parse(readFileSync(list)), null);
});

test("free-router geometry, placement and post-route review", t => {
  const python = process.env.FREE_ROUTER_PYTHON || "python";
  const options = { encoding: "utf8", timeout: 30000, windowsHide: true,
    env: { ...process.env, OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1", MKL_NUM_THREADS: "1" } };
  const flags = ["-I", "-B", "-X", "utf8"];
  const path = fileURLToPath(new URL("./placement_quality_cases.py", import.meta.url));
  const p = spawnSync(python, [...flags, path], options);
  if (!process.env.FREE_ROUTER_HOME && !process.env.FREE_ROUTER_PYTHON &&
      /ModuleNotFoundError: No module named 'free_router'/.test(p.stderr)) {
    t.skip("optional free_router package is not installed");
    return;
  }
  assert.equal(p.status, 0, p.error?.message || p.stderr);
});
