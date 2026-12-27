// pcb-flow: coarse-grained PCB layout/routing steps for EasyEDA Pro, driven over CDP.
// Geometry is solved by engines (SA placer, Freerouting 2.6 / fastroute), the editor only receives finished results.
// Every step reads/writes files under a per-board `workDir` holding `floorplan.json` (the board spec).
// When floorplan.json is missing, place_optimize / autoroute / pours / silk / stitch write a default one from the
// board outline (see ensureFloorplan) and report it as `floorplanCreated`.
//
// floorplan.json keys: board_half, edge_margin, clearance, barrier[x0,x1] (optional isolation strip),
//   bus_nets (nets of the left domain), fixed {des:{x,y,rot}}, weights, t_start, t_end,
//   net_rules {default|<net>: {width, clearance}}, pours [{net, x0, x1}],
//   stitch {net, planeLayers, targets:[{id,ref,pad,connectPad,traceWidth?,candidates?}], ...}, silk {pin_label_connector},
//   constraints [...] (accepted free-router rules: near / orient / keepout / reserve_channel / diff_pair / plane_fanout),
//   optimize {lock, free} (parts pcb_flow_optimize must not / may move)
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureRouter, routerName, routerStatus, routerUserData, ROUTERS, DEFAULT_ROUTER } from "./routers.mjs";
import { runPython } from "./run-python.mjs";
import { checkQualityInputs, checkRoutedInputs, qualityInputs, readQualityPlan } from "./quality-inputs.mjs";
import { reportPairBudgets } from "./quality-report.mjs";
import { routingBudget, localJarRuntime, mapRoutingJobs, canImportRoute, routeImportGate, routerExecutionStatus, routeExecutionFields } from "./router-runtime.mjs";
import { dsnTranslationFromOutline, isNonCentred, requireDsnTranslation } from "./board-coordinates.mjs";
import { importRoutedSession } from "./import-routing.mjs";
import { normalizePcbSource, SOURCE_FINGERPRINT_STRATEGY, SOURCE_FINGERPRINT_PRELUDE } from "./source-fingerprint.mjs";
import { ROUTING_CLEAR_PRELUDE } from "./routing-clear.mjs";
import { inspectRouteEvidence, parseRouterClearanceLog, ROUTE_IMPORT_PROOF_PRELUDE } from "./route-evidence.mjs";
import { saveRouteJob, loadRouteJob } from "./route-job.mjs";
import { captureRouteValidation, inspectRouteValidation } from "./route-validation.mjs";
import { FREE_FIRST, FREE_TIER, freeCheck } from "./free-tier.mjs";
import { layerCoverage } from "../src/layer-rules.mjs";
import { createStitchFlow, STITCH_PRELUDE } from "./stitch-flow.mjs";
import { createSchematicSnapshotReader } from "./schematic-snapshot.mjs";

const FLOW_DIR = dirname(fileURLToPath(import.meta.url));
const PY = process.env.PYTHON || "python";
const snippet = (name) => readFileSync(join(FLOW_DIR, "js", name), "utf-8").trim().replace(/;\s*$/, "");

// ---- autorouters: DSN in, Specctra SES out (see routers.mjs; installed on first use) -------------------------
// freerouting  Freerouting 2.6 native CLI (default)      fastroute  Rust port of Freerouting (optional)
const hms = (sec) => [sec / 3600, (sec % 3600) / 60, sec % 60].map((v) => String(Math.floor(v)).padStart(2, "0")).join(":");
const pickEngine = (engine, spec = {}) => routerName(engine || spec.router || process.env.PCB_FLOW_ROUTER || DEFAULT_ROUTER);
const resolveRouter = async (name) => (name === "freerouting" && localJarRuntime()) || await ensureRouter(name);

// Settings that only applied to the removed Freerouting 2.1.0 jar: reported so a stale setup is noticed.
function legacyWarnings() {
  const old = ["FREEROUTING_JAR", "FREEROUTING_JAVA", "JAVA21_HOME"].filter((k) => process.env[k]);
  return old.length ? [`ignored (the Freerouting 2.1.0 jar is no longer used): ${old.join(", ")}`] : [];
}

// Freerouting settings applied unless the floorplan ("router_params") or the call ("routerParams") overrides them.
// Chosen on the free-router benchmark (RC4 / H723, 4-layer with planes, 2026-12-08): a cheaper wrong-way direction
// gave 16-18 % fewer signal vias and 3-5 % less wire than the default 2.5, over several routing orders.
// automatic_neckdown off: it can narrow traces below the fab minimum. Explicit bounded breakout settings in a
// local fork must be validated separately; their per-segment widths are preserved on SES import.
// fanout / max_threads: Freerouting would otherwise take them from the user's freerouting.json (fanout is on by default)
export const FREEROUTING_DEFAULTS = { "scoring.default_undesired_direction_trace_cost": 1.25, automatic_neckdown: false,
  "fanout.enabled": false, max_threads: 1 };
const SEED_KEY = "autorouter.item_order_seed";

function routerParamArgs(params) {
  return Object.entries(params).map(([k, v]) => {
    if (!/^[A-Za-z_]+(\.[A-Za-z_]+)*$/.test(k)) throw new Error(`bad router setting name '${k}'`);
    if (!["string", "number", "boolean"].includes(typeof v) || /[\s=]/.test(String(v))) throw new Error(`bad value for router setting ${k}`);
    return `--router.${k}=${v}`;
  });
}

// spawn without blocking the event loop (several routers may run at once); hard kill after timeoutMs
function spawnAsync(exe, args, { timeoutMs, env }) {
  return new Promise((resolve) => {
    let out = "", done = false, killed = false;
    const finish = (status, error, signal = null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ status, signal, timedOut: killed,
        error: error || (killed ? new Error(`hard process deadline exceeded after ${timeoutMs / 1000} s`) : null), stdout: out });
    };
    const child = spawn(exe, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const timer = setTimeout(() => { killed = true; child.kill("SIGKILL"); }, timeoutMs);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    child.on("error", (e) => finish(null, e));
    child.on("close", (code, signal) => finish(code, null, signal));
  });
}

async function runRouter(name, runtime, dsn, ses, { passes, timeoutSec, reportPath, optimize = true, params = {}, optimizerThreads = 1, expectedInputSha256 }) {
  const { path: exe, args: prefix = [], version } = typeof runtime === "string" ? { path: runtime } : runtime;
  const inputAtStart = createHash("sha256").update(readFileSync(dsn)).digest("hex");
  if (expectedInputSha256 && expectedInputSha256 !== inputAtStart) throw new Error("The DSN changed before routing started; no editor changes were made.");
  const capturedInputHash = expectedInputSha256 || inputAtStart;
  // the router gets the time budget itself and writes its best result; the hard kill is only a backstop
  const opts = { timeoutMs: (timeoutSec + 30) * 1000,
    env: { ...process.env, FREEROUTING__USAGE_AND_DIAGNOSTIC_DATA__DISABLE_ANALYTICS: "true", FREEROUTING__USER_DATA_PATH: routerUserData() } };
  const budget = Math.max(10, timeoutSec - 5);
  let p, st = {};
  if (name === "fastroute") {
    rmSync(reportPath, { force: true });
    p = await spawnAsync(exe, [...prefix, "-de", dsn, "-do", ses, "-mp", String(passes), `--max-time=${budget}`, `--report=${reportPath}`,
      ...(optimize ? [] : ["--router.optimizer.enabled=false"])], opts);
    try {
      const r = JSON.parse(readFileSync(reportPath, "utf-8")).stats;
      st = { incomplete: r.unrouted, vias: r.vias, totalViolations: r.violations,
        preExistingViolations: r.violations_unfixable || 0, preExistingReported: false };
    } catch {}
  } else {
    p = await spawnAsync(exe, [...prefix, "-de", dsn, "-do", ses, `--router.autorouter.max_passes=${passes}`, `--router.job_timeout=${hms(budget)}`,
      ...(optimize ? [] : ["--router.optimizer.enabled=false"]),
      "--gui.enabled=false", "--usage_and_diagnostic_data.disable_analytics=true",
      "--profile.allow_telemetry=false", ...routerParamArgs({ ...FREEROUTING_DEFAULTS, ...params,
        max_threads: 1, "optimizer.max_threads": optimizerThreads })], opts);
    st = parseRouterClearanceLog(p.stdout || "");
  }
  const checked = inspectRouteEvidence({ dsnPath: dsn, sesPath: ses, totalViolations: st.totalViolations,
    preExistingViolations: st.preExistingViolations ?? 0, preExistingReported: st.preExistingReported === true,
    expectedInputSha256: capturedInputHash });
  const sesTxt = checked.sesText ?? "";
  return { engine: name, version: version || ROUTERS[name].version, ...routerExecutionStatus(p, !!sesTxt),
    log: p.stdout || "", sesTxt, incomplete: st.incomplete ?? null,
    vias: st.vias ?? (sesTxt ? (sesTxt.match(/\(via /g) || []).length : null), violations: checked.summary.newCount,
    totalViolations: st.totalViolations ?? null, preExistingViolations: st.preExistingViolations ?? 0,
    preExistingReported: st.preExistingReported === true, evidence: checked.summary, evidenceFile: checked.evidenceFile,
    evidenceText: checked.evidenceText };
}

// Route seed order serially by default. Explicit jobs / optimizerThreads opt into a larger CPU budget.
// Each run writes <base>_s<k>.ses / .log; a single run writes <base>.ses / .log.
export async function routeRuns(name, runtime, dsn, base, { seeds = 1, passes, timeoutSec, optimize, params = {},
  jobs = 1, optimizerThreads = 1, expectedInputSha256 }, runner = runRouter) {
  const budget = routingBudget({ jobs, optimizerThreads });
  const n = name === "freerouting" ? Math.max(1, Math.min(16, Math.floor(seeds || 1))) : 1;
  return mapRoutingJobs(Array.from({ length: n }, (_, k) => k), budget.jobs, async (k) => {
    const stem = n === 1 ? base : `${base}_s${k}`;
    const ses = `${stem}.ses`;
    rmSync(ses, { force: true }); // a stale SES from an earlier run must not be imported after a failure
    rmSync(ses + ".violations.json", { force: true });
    const p = k === 0 ? params : { ...params, [SEED_KEY]: k };
    const t0 = Date.now();
    const r = await runner(name, runtime, dsn, ses, { passes, timeoutSec, optimize, params: p, optimizerThreads: budget.optimizerThreads,
      reportPath: `${stem}.report.json`, expectedInputSha256 });
    writeFileSync(`${stem}.log`, r.log);
    return { ...r, seed: n === 1 ? null : k, ses, logPath: `${stem}.log`, seconds: (Date.now() - t0) / 1000 };
  });
}

// Best run: passes the gate (routed, nothing unrouted, no new violations), then the lowest free-router score if
// every candidate has one, else fewest unrouted / violations / vias.
function pickBest(runs) {
  const gate = (r) => canImportRoute(r) ? 0 : 1;
  const scored = runs.every((r) => !r.ok || typeof r.score === "number");
  const key = (r) => [gate(r), r.ok ? 0 : 1, r.incomplete ?? 1e9, scored ? (r.score ?? 1e9) : 0, r.violations ?? 1e9, r.vias ?? 1e9];
  return [...runs].sort((a, b) => { const x = key(a), y = key(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; })[0];
}

const runSummary = (r) => ({ seed: r.seed, routed: r.ok, ...routeExecutionFields(r),
  incomplete: r.incomplete, vias: r.vias, clearanceViolations: r.violations,
  clearanceViolationsTotal: r.totalViolations, preExistingViolations: r.preExistingViolations,
  evidence: r.evidence, evidenceFile: r.evidenceFile, importGate: routeImportGate(r),
  ...(typeof r.score === "number" ? { score: r.score, scoreRoute: r.scoreRoute, gate: r.gate } : {}), seconds: r.seconds });

// evalFn(src) runs an async-function source in the editor page and returns its value.
// cdpSend(method, params) sends a raw CDP command (used for the Shift+B pour rebuild hotkey).
export function makeFlow({ evalFn, cdpSend, openDocumentWait }) {
  const readWholeSchematic = createSchematicSnapshotReader({ evalFn, openDocumentWait });
  async function run(name, args = {}) {
    const prelude = (["stitch_read.js", "stitch_execute.js"].includes(name) ? STITCH_PRELUDE
      : ["import_ses.js", "clear_routing.js", "apply_place.js"].includes(name) ? ROUTING_CLEAR_PRELUDE
      : name === "snapshot_document.js" ? SOURCE_FINGERPRINT_PRELUDE : "") +
      (name === "import_ses.js" ? ROUTE_IMPORT_PROOF_PRELUDE : "");
    const src = `async () => { const r = window._EXTAPI_ROOT_; if (!r) return { __error: "no _EXTAPI_ROOT_" };
      ${prelude}
      const __fn = (${snippet(name)});
      try { return { __ok: true, result: await __fn(${JSON.stringify(args)}) }; }
      catch (e) { return { __error: (e && e.message) || String(e) }; } }`;
    // A timed-out evaluate can still be running in the page. Never replay a potentially mutating snippet.
    // The shared-tab transport already retries only errors known to occur before dispatch.
    let v;
    try { v = await evalFn(src); }
    catch (e) { throw new Error(`${name}: ${e.message}. The operation was not replayed; reconcile the editor before retrying.`); }
    if (v && v.__error) throw new Error(`${name}: ${v.__error}`);
    return v ? v.result : v;
  }
  const sleep = (ms) => new Promise((z) => setTimeout(z, ms));
  const w = (dir, f) => { mkdirSync(join(dir, "work"), { recursive: true }); return join(dir, "work", f); };
  // Fresh board.json + raw DSN export (+ best-effort schematic parts) for a headless routing job; refresh=false
  // reuses work/board.json and work/optimize_raw.dsn (or route_raw.dsn).
  const snapshotForRouting = async (dir, refresh, qualityReview) => {
    const raw = w(dir, "optimize_raw.dsn");
    if (refresh) {
      await flow.readBoard(dir);
      writeFileSync(raw, (await run("export_dsn.js")).text);
      const snapshot = await flow.readSchematic(dir).catch(e => ({ error: e.message }));
      if (qualityReview && !snapshot?.complete)
        throw new Error("Cannot review an incomplete schematic snapshot. " + (snapshot?.error || ""));
      return raw;
    }
    const found = [raw, w(dir, "route_raw.dsn")].find(existsSync);
    if (!found || !existsSync(w(dir, "board.json"))) throw new Error("work/board.json or a raw DSN missing: run with refresh=true");
    return found;
  };
  const spec = (dir) => JSON.parse(readFileSync(join(dir, "floorplan.json"), "utf-8"));

  // Preserve the full live document source before replacing copper; never rely on an older saved project.
  async function snapshotDocument(dir, label, withSource, expected) {
    const current = await run("snapshot_document.js", { withSource, expected });
    if (!withSource) return current;
    const sha256 = createHash("sha256").update(current.source, "utf8").digest("hex");
    if (sha256 !== current.sha256 || sha256 !== current.rawSha256) throw new Error("PCB snapshot raw hash mismatch; refusing to modify the editor.");
    const fingerprint = { strategy: SOURCE_FINGERPRINT_STRATEGY,
      sha256: createHash("sha256").update(normalizePcbSource(current.source, current.identity.documentUuid), "utf8").digest("hex") };
    if (current.fingerprint?.strategy !== fingerprint.strategy || current.fingerprint?.sha256 !== fingerprint.sha256) {
      throw new Error("PCB snapshot design fingerprint mismatch; refusing to modify the editor.");
    }
    const folder = join(dir, "work", "backups", `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`);
    mkdirSync(folder, { recursive: true });
    const file = join(folder, `${String(label).replace(/[^A-Za-z0-9_.-]/g, "_")}.pcb-source.txt`);
    writeFileSync(file, current.source, "utf8");
    const backup = { file, sha256, rawSha256: sha256, fingerprint, bytes: Buffer.byteLength(current.source, "utf8"),
      identity: current.identity, saved: new Date().toISOString() };
    writeFileSync(join(folder, "manifest.json"), JSON.stringify(backup, null, 2));
    return { identity: current.identity, sha256, rawSha256: sha256, fingerprint, backup, folder };
  }


  async function mutateRouting(dir, label, name, args, target) {
    const configured = target || (existsSync(join(dir, "floorplan.json")) ? spec(dir).target : undefined);
    const before = await snapshotDocument(dir, label, true, configured);
    try {
      const result = await run(name, { ...args, expected: { ...before.identity, fingerprint: before.fingerprint } });
      const verification = result.clearVerification || result.verification;
      if (verification) writeFileSync(join(before.folder, "clear-verification.json"), JSON.stringify(verification, null, 2));
      return { ...result, backup: before.backup };
    } catch (e) {
      throw new Error(`${e.message} PCB source backup: ${before.backup.file}. Do not replay until the editor state is reconciled.`);
    }
  }

  // floorplan.json missing -> write a minimal default derived from the board outline (layer 11), so a fresh
  // board can be placed and routed without hand-writing one first. Returns null when the file already exists,
  // else { file, floorplan, note } for the caller to report. Units are mil, like every pcb_* coordinate.
  async function ensureFloorplan(dir) {
    const file = join(dir, "floorplan.json");
    if (existsSync(file)) return null;
    // the bbox includes the outline's stroke: shrink it by half the line width on each side to get the edge centre line
    const raw = await evalFn(`async () => { const r = window._EXTAPI_ROOT_; const ids = []; let lw = 0;
      for (const ns of ['pcb_PrimitiveLine', 'pcb_PrimitivePolyline', 'pcb_PrimitiveArc']) {
        const all = (await r[ns]?.getAll?.().catch(() => [])) || [];
        for (const p of all) if ((p.getState_Layer?.() ?? p.layerId ?? p.layer) === 11) {
          ids.push(p.getState_PrimitiveId?.() ?? p.primitiveId); lw = Math.max(lw, Number(p.getState_LineWidth?.() ?? p.lineWidth) || 0); }
      }
      return ids.length ? { bb: await r.pcb_Primitive.getPrimitivesBBox(ids.filter(Boolean)), lw } : null; }`);
    const half = raw ? raw.lw / 2 : 0;
    const bb = raw && raw.bb && { minX: raw.bb.minX + half, maxX: raw.bb.maxX - half, minY: raw.bb.minY + half, maxY: raw.bb.maxY - half };
    if (!bb || !(bb.maxX > bb.minX) || !(bb.maxY > bb.minY)) {
      throw new Error(`${file} is missing and the PCB has no board outline to derive one from: ` +
        "run pcb_setup_board (origin 'center') first, or write floorplan.json yourself");
    }
    const r1 = (v) => Math.round(v * 100) / 100;
    const cx = (bb.minX + bb.maxX) / 2, cy = (bb.minY + bb.maxY) / 2;
    const transform = dsnTranslationFromOutline((await run("export_dsn.js")).text, bb);
    const fp = {
      board_half_x: r1((bb.maxX - bb.minX) / 2), board_half_y: r1((bb.maxY - bb.minY) / 2),
      board_center_x: r1(cx), board_center_y: r1(cy), ...(transform || {}),
      edge_margin: 40, clearance: 20, fixed: {},
      weights: { hpwl: 1, cross: 120, overlap: 30, viol: 200 }, t_start: 3000, t_end: 2,
      net_rules: { default: { width: 6, clearance: 9 } },
    };
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify(fp, null, 2));
    const note = "default floorplan.json written from the current board outline, preserving its centre. " +
      "Edit net_rules and pours as needed. " +
      (transform ? `DSN translation is (${transform.dsn_offset_x}, ${transform.dsn_offset_y}) mil.` :
        "The DSN translation could not be established; set dsn_offset_x/y before routing a non-centred board.") +
      (isNonCentred(fp) ? " The current SA placer does not support non-centred boards and will refuse placement optimisation." : "");
    return { file, floorplan: fp, note };
  }
  // Every helper only computes files under work/ and runs before the step touches the editor: a failure leaves the
  // board as it was, so the message can say that calling again is safe.
  function py(dir, script, args, timeoutMs = 900000) {
    return runPython(PY, join(FLOW_DIR, script), args, { cwd: dir, timeoutMs, name: script,
      after: "Nothing was changed in the editor; calling the tool again is safe." });
  }

  // Score against the board snapshot exported for this run, never against edits made while routing.
  async function scoreRuns(dir, dsn, runs) {
    try {
      const sch = w(dir, "sch.json");
      for (const r of runs) {
        if (!r.ok) continue;
        const args = ["score", "--ses", r.ses, "--board", w(dir, "board.json"), "--dsn", dsn, "--router-log", r.logPath, "--json"];
        if (existsSync(join(dir, "floorplan.json"))) args.push("--floorplan", join(dir, "floorplan.json"));
        if (existsSync(sch)) args.push("--sch", sch);
        const o = JSON.parse(freeRouter(args, 120));
        Object.assign(r, { score: o.score, scoreRoute: o.score_route, gate: o.gate, scoreParts: o.parts });
      }
      return { ok: true };
    } catch (e) {
      for (const r of runs) delete r.score;
      return { error: e.message.split("\n")[0].slice(0, 300) };
    }
  }

  const flow = {
    async readBoard(dir) {
      const b = await run("read_board.js");
      writeFileSync(w(dir, "board.json"), JSON.stringify(b, null, 1));
      return { file: w(dir, "board.json"), components: b.comps.length };
    },

    async placeOptimize(dir, { seeds = 8, iters = 30000, top = 4 } = {}) {
      const created = await ensureFloorplan(dir);
      if (isNonCentred(spec(dir))) throw new Error("The current SA placer only supports a board centred at (0, 0). This board was not moved or re-centred.");
      // placer.py takes the parts, their ids, footprints and pad nets from board.json: read it fresh, or parts added or
      // re-imported since the last snapshot would be missing / carry stale ids that apply_placement cannot find
      let boardWarning;
      try {
        await flow.readBoard(dir);
      } catch (e) {
        if (!existsSync(w(dir, "board.json"))) throw e;
        boardWarning = `work/board.json could not be refreshed (${String(e.message).split("\n")[0]}); the existing snapshot was placed`;
      }
      const log = await py(dir, "placer.py", ["--board", w(dir, "board.json"), "--spec", join(dir, "floorplan.json"),
        "--seeds", String(seeds), "--iters", String(iters), "--top", String(top), "--out", w(dir, "candidates.json")]);
      writeFileSync(w(dir, "placer.log"), log);
      const candidates = JSON.parse(readFileSync(w(dir, "candidates.json"), "utf-8")).map((c) => ({ seed: c.seed, cost: c.cost }));
      const extra = { ...(created ? { floorplanCreated: created } : {}), ...(boardWarning ? { warning: boardWarning } : {}) };
      return Object.keys(extra).length ? { ...extra, candidates } : candidates;
    },

    async clearRouting(dir, { projectUuid, documentUuid, removePours = false } = {}) {
      const target = projectUuid || documentUuid ? { projectUuid, documentUuid }
        : (existsSync(join(dir, "floorplan.json")) ? spec(dir).target : undefined);
      if (!target?.projectUuid || !target?.documentUuid) throw new Error("clearRouting requires an explicit projectUuid/documentUuid or floorplan.target.");
      return mutateRouting(dir, "clear-routing", "clear_routing.js", { removePours }, target);
    },

    async applyPlacement(dir, seed) {
      const c = JSON.parse(readFileSync(w(dir, "candidates.json"), "utf-8")).find((x) => x.seed === seed);
      if (!c) throw new Error(`seed ${seed} not in candidates.json`);
      const res = await mutateRouting(dir, "apply-placement", "apply_place.js", { place: c.place });
      // like applyMoves: work/board.json must describe the placement now in the editor, not the one before it
      return { ...res, board: await flow.readBoard(dir) };
    },

    // seeds > 1: try different routing orders with the explicit CPU budget and import the best; runs are
    // compared with the free-router score when free-router is installed (score=true also scores a single run).
    async autoroute(dir, { tag = "route", passes = 30, timeoutSec = 150, doImport = true, engine, optimize = true, seeds = 1,
      jobs = 1, optimizerThreads = 1, routerParams, score, keepExisting = false } = {}) {
      const execution = routingBudget({ jobs, optimizerThreads });
      const created = await ensureFloorplan(dir);
      const s = spec(dir);
      requireDsnTranslation(s);
      const name = pickEngine(engine, s);
      const router = await resolveRouter(name); // native by default, explicit local JAR builds stay separate
      const params = { ...(s.router_params || {}), ...(routerParams || {}) };
      const before = await snapshotDocument(dir, tag, true, s.target); // read-only jobs retain their original import proof and backup
      await flow.readBoard(dir);
      const { text } = await run("export_dsn.js");
      const afterExport = await run("snapshot_document.js", { expected: before.identity, withSource: true });
      if (afterExport.fingerprint?.sha256 !== before.fingerprint.sha256 || afterExport.fingerprint?.strategy !== before.fingerprint.strategy) {
        throw new Error("The PCB changed during DSN export; no routing job was started.");
      }
      writeFileSync(w(dir, `${tag}_raw.dsn`), text);
      if (before.folder) writeFileSync(join(before.folder, "input_raw.dsn"), text);
      await py(dir, "dsn_prep.py", [w(dir, `${tag}_raw.dsn`), w(dir, `${tag}.dsn`), join(dir, "floorplan.json")]);
      const preparedDsn = readFileSync(w(dir, `${tag}.dsn`));
      const validation = captureRouteValidation({ workDir: dir, spec: s, dsnBytes: preparedDsn });
      const expectedInputSha256 = createHash("sha256").update(preparedDsn).digest("hex");
      const sesPath = w(dir, `${tag}.ses`);
      rmSync(sesPath, { force: true });
      rmSync(sesPath + ".violations.json", { force: true });
      const warn = legacyWarnings();
      if (seeds > 1 && name !== "freerouting") warn.push(`seeds apply to freerouting only; ${name} routed once`);
      const t0 = Date.now();
      const runs = await routeRuns(name, router, w(dir, `${tag}.dsn`), sesPath.replace(/\.ses$/, ""),
        { seeds, passes, timeoutSec, optimize, params, ...execution, expectedInputSha256 });
      let scoring = null;
      if (runs.length > 1 || score) {
        scoring = await scoreRuns(dir, w(dir, `${tag}.dsn`), runs);
        if (scoring.error) warn.push(`free-router score unavailable (${scoring.error}); runs ranked by unrouted / violations / vias`);
      }
      const best = pickBest(runs);
      if (validation) for (const result of runs) result.validation = { required: true, pass: false, policySha256: validation.policySha256 };
      const evidenceFile = sesPath + ".violations.json";
      if (runs.length > 1) {
        if (best.sesTxt) writeFileSync(sesPath, best.sesTxt); // keep failed/time-limited output for diagnosis only
        writeFileSync(w(dir, `${tag}.log`), best.log);
        if (best.evidenceFile && existsSync(best.evidenceFile)) writeFileSync(evidenceFile, readFileSync(best.evidenceFile));
      }
      const res = { tag, engine: `${best.engine} ${best.version}`, execution, routed: best.ok, ...routeExecutionFields(best),
        seconds: (Date.now() - t0) / 1000, incomplete: best.incomplete, vias: best.vias, clearanceViolations: best.violations,
        clearanceViolationsTotal: best.totalViolations, preExistingViolations: best.preExistingViolations,
        preExistingReported: best.preExistingReported, evidence: { ...best.evidence, evidenceFile }, evidenceFile,
        importGate: routeImportGate(best), ...(best.validation ? { validation: best.validation } : {}),
        dsn: w(dir, `${tag}.dsn`),
        ...(typeof best.score === "number" ? { score: best.score, scoreRoute: best.scoreRoute, gate: best.gate } : {}),
        ses: sesPath, routerParams: name === "freerouting" ? { ...FREEROUTING_DEFAULTS, ...params,
          max_threads: 1, "optimizer.max_threads": optimizerThreads } : undefined,
        ...(router.jar ? { localJar: { path: router.jar, java: router.path } } : {}),
        ...(runs.length > 1 ? { bestSeed: best.seed, runs: runs.map(runSummary) } : {}),
        ...(router.downloaded ? { installed: router.path } : {}) };
      if (best.incomplete > 0) res.freeFirst = FREE_FIRST;
      if (warn.length) res.warnings = warn;
      if (created) res.floorplanCreated = created;
      if (before.backup) res.backup = before.backup;
      res.job = saveRouteJob({ folder: before.folder, before, dsnBytes: preparedDsn, router: best, validation });
      if (doImport && !res.importGate.pass) {
        res.importBlocked = `${res.importGate.reason} The PCB was not modified.`;
      } else if (doImport) {
        // Validate project, active PCB and its full content again in the same page call that removes copper.
        try {
          res.imported = (await flow.importRouting({ jobPath: res.job.file, jobSha256: res.job.sha256, keepExisting })).imported;
        } catch (e) {
          throw new Error(`${e.message} PCB source backup: ${before.backup.file}; routed SES: ${sesPath}. Do not replay until the editor state is reconciled.`);
        }
      }
      return res;
    },

    async importRouting({ jobPath, jobSha256, keepExisting = false, validationPath, validationSha256 }) {
      const job = loadRouteJob(jobPath, jobSha256);
      try {
        const validation = inspectRouteValidation({ job, jobSha256, validationPath, validationSha256 });
        const router = validation ? { ...job.router, validation } : job.router;
        const imported = await importRoutedSession(run, { ...job.artifacts, router, clear: !keepExisting,
          expected: { ...job.target, fingerprint: job.fingerprint } });
        return { job: { file: jobPath, sha256: jobSha256 }, backup: job.backup, imported };
      } catch (e) {
        throw new Error(`${e.message} PCB source backup: ${job.backup.file}. Reconcile before retrying this job.`);
      }
    },

    // Route every placement candidate, rank by (unrouted, vias, track length), re-apply + re-route the winner.
    async explore(dir, opts = {}) {
      const cands = JSON.parse(readFileSync(w(dir, "candidates.json"), "utf-8"));
      // Freerouting 2.6 without the optimizer is deterministic: one run per candidate is enough by default
      const trials = opts.trials || 1;
      const better = (a, b) => (a.incomplete ?? 1e9) - (b.incomplete ?? 1e9) || (a.score ?? 0) - (b.score ?? 0)
        || (a.vias ?? 1e9) - (b.vias ?? 1e9);
      const rows = [];
      for (const c of cands) {
        await flow.applyPlacement(dir, c.seed);
        let best = null;
        const tries = [];
        for (let k = 0; k < trials; k++) {
          const r = await flow.autoroute(dir, { score: true, ...opts, tag: `route_${c.seed}_t${k}`, doImport: false });
          tries.push(r.vias);
          if (r.routed && (!best || better(r, best) < 0)) best = r;
        }
        rows.push({ seed: c.seed, placeCost: c.cost, viasPerTrial: tries, ...(best || { incomplete: null, vias: null }) });
      }
      // free-router score when every routed candidate has one, else vias; HPWL breaks ties
      const scored = rows.every((r) => r.incomplete == null || typeof r.score === "number");
      const key = (r) => [r.incomplete ?? 1e9, scored ? (r.score ?? 1e9) : 0, r.vias ?? 1e9, r.placeCost.hpwl];
      rows.sort((a, b) => { const x = key(a), y = key(b); for (let k = 0; k < x.length; k++) if (x[k] !== y[k]) return x[k] - y[k]; return 0; });
      const best = rows[0];
      const bestRouter = best && { ok: best.routed, incomplete: best.incomplete, violations: best.clearanceViolations,
        totalViolations: best.clearanceViolationsTotal, preExistingViolations: best.preExistingViolations,
        preExistingReported: best.preExistingReported, evidence: best.evidence, gate: best.gate, validation: best.validation };
      if (!best || !canImportRoute(bestRouter)) {
        return { ranking: rows, importBlocked: "No candidate passed the routing gate; no SES was imported." };
      }
      await flow.applyPlacement(dir, best.seed);
      const before = await snapshotDocument(dir, "explore-winner", true, spec(dir).target);
      // Import the exact winning SES, with the same identity/content protection as autoroute.
      const final = { ...best, backup: before.backup,
        imported: await importRoutedSession(run, { dsnPath: best.dsn, sesPath: best.ses, evidenceFile: best.evidenceFile, router: bestRouter,
          expected: { ...before.identity, fingerprint: before.fingerprint } }) };
      writeFileSync(w(dir, "explore.json"), JSON.stringify({ rows, best: best.seed, final }, null, 1));
      return { ranking: rows.map(({ seed, placeCost, incomplete, vias, viasPerTrial, clearanceViolations, score }) => ({ seed, placeCost, incomplete, vias, viasPerTrial, clearanceViolations, score })), best: best.seed, final };
    },

    // Install (if needed) and report the autorouters; no editor needed.
    async routerSetup({ engine, download = true } = {}) {
      const names = engine ? [routerName(engine)] : Object.keys(ROUTERS);
      const out = {};
      for (const n of names) {
        try {
          const r = (n === "freerouting" && localJarRuntime()) ||
            (download && (engine || n === DEFAULT_ROUTER) ? await ensureRouter(n) : routerStatus(n));
          out[n] = { version: r.version, path: r.path, ...(r.jar ? { jar: r.jar, args: r.args } : {}), source: r.source,
            downloaded: !!r.downloaded, home: ROUTERS[n].home, license: ROUTERS[n].license };
        } catch (e) {
          out[n] = { error: e.message, ...routerStatus(n) };
        }
      }
      const warn = legacyWarnings();
      return { default: DEFAULT_ROUTER, routers: out, ...(warn.length ? { warnings: warn } : {}) };
    },

    // Route any Specctra DSN file (EasyEDA, KiCad, ...) to a SES without the editor.
    async routeDsn({ dsn, ses, engine, passes = 30, timeoutSec = 150, optimize = true, seeds = 1,
      jobs = 1, optimizerThreads = 1, routerParams }) {
      const execution = routingBudget({ jobs, optimizerThreads });
      if (!existsSync(dsn)) throw new Error(`DSN not found: ${dsn}`);
      const name = pickEngine(engine);
      const router = await resolveRouter(name);
      const sesPath = ses || dsn.replace(/\.dsn$/i, "") + ".ses";
      const base = sesPath.replace(/\.ses$/i, "");
      rmSync(sesPath, { force: true });
      rmSync(sesPath + ".violations.json", { force: true });
      const params = routerParams || {};
      const t0 = Date.now();
      const expectedInputSha256 = createHash("sha256").update(readFileSync(dsn)).digest("hex");
      const runs = await routeRuns(name, router, dsn, base, { seeds, passes, timeoutSec, optimize, params, ...execution, expectedInputSha256 });
      const best = pickBest(runs); // no board.json here: ranked by unrouted / violations / vias
      const evidenceFile = sesPath + ".violations.json";
      if (runs.length > 1) {
        if (best.sesTxt) writeFileSync(sesPath, best.sesTxt);
        writeFileSync(base + ".log", best.log);
        if (best.evidenceFile && existsSync(best.evidenceFile)) writeFileSync(evidenceFile, readFileSync(best.evidenceFile));
      }
      const warn = legacyWarnings();
      if (seeds > 1 && name !== "freerouting") warn.push(`seeds apply to freerouting only; ${name} routed once`);
      return { engine: `${best.engine} ${best.version}`, execution, routed: best.ok, ...routeExecutionFields(best), seconds: (Date.now() - t0) / 1000,
        incomplete: best.incomplete, vias: best.vias, clearanceViolations: best.violations, preExistingViolations: best.preExistingViolations,
        clearanceViolationsTotal: best.totalViolations, preExistingReported: best.preExistingReported,
        evidence: { ...best.evidence, evidenceFile }, evidenceFile, importGate: routeImportGate(best),
        dsn, ses: best.sesTxt ? sesPath : null, log: base + ".log",
        routerParams: name === "freerouting" ? { ...FREEROUTING_DEFAULTS, ...params,
          max_threads: 1, "optimizer.max_threads": optimizerThreads } : undefined,
        ...(router.jar ? { localJar: { path: router.jar, java: router.path } } : {}),
        ...(runs.length > 1 ? { bestSeed: best.seed, runs: runs.map(runSummary) } : {}),
        ...(router.downloaded ? { installed: router.path } : {}), ...(warn.length ? { warnings: warn } : {}) };
    },

    async pours(dir) {
      await ensureFloorplan(dir);
      const s = spec(dir);
      const { identity } = await run("snapshot_document.js", { expected: s.target });
      const made = await run("pours.js", { half_x: s.board_half_x ?? s.board_half, half_y: s.board_half_y ?? s.board_half,
        center_x: s.board_center_x || 0, center_y: s.board_center_y || 0, pours: s.pours || [], expected: identity });
      return { made, rebuild: await flow.rebuildPours() };
    },

    // Use native rebuildAllCopperRegions() in EasyEDA Pro V4.1+, falling back to Shift+B hotkey if needed.
    async rebuildPours(waitMs = 30000) {
      await evalFn(`async () => { try { await window._EXTAPI_ROOT_.pcb_PrimitivePour?.rebuildAllCopperRegions?.(); } catch {} return true; }`);
      let info = await run("pour_info.js");
      const want = info.pours.length;
      if (want > 0 && info.poured.length < want) {
        await evalFn(`async () => { const f = [...document.querySelectorAll('iframe')].find(f => f.offsetWidth > 500); if (f) { f.focus(); f.contentWindow.focus(); } return !!f; }`);
        for (const type of ["rawKeyDown", "keyUp"]) {
          await cdpSend("Input.dispatchKeyEvent", { type, modifiers: 8, key: "B", code: "KeyB", windowsVirtualKeyCode: 66, nativeVirtualKeyCode: 66 });
        }
        const t0 = Date.now();
        do { await sleep(1500); info = await run("pour_info.js"); } while (info.poured.length < want && Date.now() - t0 < waitMs);
      }
      return { pours: want, filled: info.poured.length, fills: info.poured.map((p) => p.nFills) };
    },

    async silk(dir, { dryRun = false } = {}) {
      await ensureFloorplan(dir);
      const before = await snapshotDocument(dir, "silk", true, spec(dir).target);
      const labels = await run("silk_measure.js");
      writeFileSync(w(dir, "labels.json"), JSON.stringify(labels, null, 1));
      await flow.readBoard(dir);
      const { text } = await run("export_dsn.js");
      writeFileSync(w(dir, "silk_raw.dsn"), text);
      await py(dir, "silk_placer.py", [w(dir, "labels.json"), w(dir, "board.json"), w(dir, "silk_raw.dsn"), w(dir, "silk_plan.json"), join(dir, "floorplan.json")]);
      const planFile = w(dir, "silk_plan.json");
      const plan = JSON.parse(readFileSync(planFile, "utf-8"));
      const failed = plan.filter(p => p.failed).map(p => p.text);
      const current = await run("snapshot_document.js", { withSource: true, expected: before.identity });
      if (before.fingerprint.sha256 !== current.fingerprint.sha256) throw new Error("PCB changed while planning silk. No silk changed.");
      const summary = { dryRun, planned: plan.length - failed.length, planFile, failed, backup: before.backup,
        overBody: plan.filter(p => p.overBody > 0).map(p => ({ text: p.text, areaMil2: p.overBody })) };
      if (dryRun) return { ...summary, placed: 0, applied: [] };
      if (failed.length) throw new Error("No silk changed. Cannot place: " + failed.join(", "));
      try {
        const applied = await run("silk_apply.js", { plan, labels: labels.labels, expected: before.identity });
        return { ...summary, placed: applied.length, applied };
      } catch (e) {
        throw new Error(`${e.message} PCB source backup: ${before.backup.file}`);
      }
    },

    async stitch(dir, options = {}) {
      if (!options.transactionId) await ensureFloorplan(dir);
      return createStitchFlow({ run, snapshotDocument, readSpec: spec })(dir, options);
    },

    async drc() {
      // explanation.str is a template ("{obj1} to {obj2} distance is {minDistance}, should be {shouldBe}") filled from
      // explanation.param; obj1/obj2 there are generic ("Object 1"), the real names are e.obj1/e.obj2 (type + net + id).
      // pos is in 10 mil units (pcb_* coordinates are mil); objs are the primitive ids, usable with pcb_PrimitiveLine.get etc.
      const src = `async () => { const r = window._EXTAPI_ROOT_; const res = await r.pcb_Drc.check(true, false, true);
        const nm = (o) => o ? ((o.typeName || '') + (o.suffix || '')) : '';
        const fmt = (e) => { const ex = e.explanation || {}; const vals = Object.assign({}, ex.param || {});
          if (nm(e.obj1)) vals.obj1 = nm(e.obj1); if (nm(e.obj2)) vals.obj2 = nm(e.obj2);
          let s = ex.str ? ex.str.replace(/\\{(\\w+)\\}/g, (m, k) => vals[k] != null ? String(vals[k]) : m) : (e.ruleName || e.errorObjType || '');
          const pos = e.pos || (ex.errData && ex.errData.position);
          if (pos && isFinite(pos.x)) s += ' @ (' + (pos.x * 10).toFixed(1) + ', ' + (pos.y * 10).toFixed(1) + ') mil';
          if (e.layer) s += ', ' + e.layer;
          if (e.objs && e.objs.length) s += ' [ids ' + e.objs.join(', ') + ']';
          return s; };
        const walk = (g, path, out) => { for (const x of g || []) { if (x.list && x.list.length && x.list[0].list) walk(x.list, path.concat(x.name), out);
          else out.push({ category: path.concat(x.name).join(' / '), count: x.count, examples: (x.list || []).slice(0, 3).map(fmt) }); } return out; };
        return { __ok: true, result: walk(res, [], []) }; }`;
      const v = await evalFn(src);
      if (v && v.__error) throw new Error(v.__error);
      return v.result;
    },

    // The editor DRC as a pass / fail gate. Rebuilds the pours first (stale fills give pour-to-via errors), runs the
    // DRC and compares its categories with a baseline: errors that were there before routing (e.g. the netlist
    // mismatch of a copied project) do not fail the gate, anything new or more of the same does.
    //   baseline "save": store the current categories as <workDir>/work/drc_baseline.json (run once on the board
    //     as it was before routing); "compare" (default): gate against that file, or against zero errors when it
    //     is missing; "none": gate against zero errors.
    // rules: also save the editor's DRC rule configuration to work/drc_rules.json and check it against the fab
    // parameters with `free-router fab check` (rules gen --work then follows the stricter of the two).
    async drcGate(dir, { baseline = "compare", rebuild = true, rules = true } = {}) {
      const out = { mode: baseline };
      if (rebuild) out.rebuild = await flow.rebuildPours();
      const cats = await flow.drc();
      const count = Object.fromEntries(cats.map((c) => [c.category, c.count]));
      out.total = cats.reduce((a, c) => a + (c.count || 0), 0);
      const bfile = w(dir, "drc_baseline.json");
      if (baseline === "save") {
        writeFileSync(bfile, JSON.stringify({ saved: new Date().toISOString(), categories: count, examples: cats }, null, 1));
        Object.assign(out, { pass: true, baselineFile: bfile, categories: cats });
      } else {
        let base = {}, from = "zero errors";
        if (baseline !== "none" && existsSync(bfile)) {
          const b = JSON.parse(readFileSync(bfile, "utf-8"));
          base = b.categories || {};
          from = `${bfile} (${b.saved})`;
        }
        out.against = from;
        out.new = cats.filter((c) => c.count > (base[c.category] || 0))
          .map((c) => ({ category: c.category, count: c.count, baseline: base[c.category] || 0, examples: c.examples }));
        out.known = cats.filter((c) => c.count <= (base[c.category] || 0)).map((c) => ({ category: c.category, count: c.count }));
        out.fixed = Object.keys(base).filter((k) => !(k in count)).map((k) => ({ category: k, baseline: base[k] }));
        out.pass = out.new.length === 0;
      }
      if (rules) {
        try {
          const v = await evalFn(`async () => { const r = window._EXTAPI_ROOT_;
            return { __ok: true, result: { name: await r.pcb_Drc.getCurrentRuleConfigurationName().catch(() => null),
              layers: await r.pcb_Layer.getTheNumberOfCopperLayers().catch(() => null),
              config: await r.pcb_Drc.getCurrentRuleConfiguration() } }; }`);
          if (v && v.__error) throw new Error(v.__error);
          const rfile = w(dir, "drc_rules.json");
          writeFileSync(rfile, JSON.stringify({ name: v.result.name, ...(v.result.config || {}) }, null, 1));
          const layers = v.result.layers || 4;
          const chk = JSON.parse(freeRouter(["fab", "check", "--editor-rules", rfile, "--layers", String(layers), "--json"], 60));
          out.rules = { file: rfile, ruleSet: v.result.name || "(current)", layers, limits: chk.effective,
            freeLine: { viaHoleMm: FREE_TIER.limits.holeMm.min, viaOuterMm: FREE_TIER.limits.viaOuterMm.min,
              note: "limits are what the fab can make; vias below freeLine may cost extra, so ask the user before loosening" },
            looser: chk.check.filter((r) => r.verdict === "looser"),
            stricter: chk.check.filter((r) => r.verdict === "stricter").map((r) => `${r.label} ${r.editor} ${r.unit} (fab ${r.fab})`) };
          const coverage = layerCoverage(v.result.config?.config ?? v.result.config, v.result.layers);
          if (coverage) {
            out.rules.layerCoverage = coverage;
            if (!coverage.innerTrack || !coverage.innerSpacing)
              out.rules.layerNote = "Missing factory 0.5 oz inner routing tables. Check custom rules or preview pcb_setup_board with previewLayerRules.";
          }
          if (out.rules.looser.length) out.warning = "the editor DRC is looser than the fab on: " +
            out.rules.looser.map((r) => `${r.label} ${r.editor} < ${r.fab} ${r.unit}`).join(", ");
        } catch (e) {
          out.rules = { error: e.message };
        }
      }
      out.freeTier = await freeCheck(evalFn); // cost is reported next to the gate, it never changes pass
      return out;
    },

    // Render the current editor view to <workDir>/img/<name>.png; hideLayers e.g. [1,3,5,7,9] = bottom view.
    async snapshot(dir, { name = "board", hideLayers = [] } = {}) {
      const { b64 } = await run("snap.js", { hide: hideLayers });
      mkdirSync(join(dir, "img"), { recursive: true });
      const file = join(dir, "img", `${name}.png`);
      writeFileSync(file, Buffer.from(b64, "base64"));
      return { file };
    },

    async save() {
      const v = await evalFn(`async () => ({ __ok: true, result: await window._EXTAPI_ROOT_.pcb_Document.save() })`);
      return { saved: v?.result === true };
    },

    async metrics() {
      const t = await run("read_tracks.js");
      const len = (l) => Math.hypot(l[4] - l[2], l[5] - l[3]);
      // Arc length = |sweep| x radius; radius from the chord and the sweep.
      const arcLen = (x) => { const th = Math.abs(x[6]) * Math.PI / 180; return th * len(x) / (2 * Math.sin(th / 2)); };
      const byLayer = {}, byWidth = {};
      for (const l of t.lines) { byLayer[l[1]] = (byLayer[l[1]] || 0) + len(l); byWidth[l[6]] = (byWidth[l[6]] || 0) + 1; }
      for (const x of t.arcs || []) { byLayer[x[1]] = (byLayer[x[1]] || 0) + arcLen(x); byWidth[x[7]] = (byWidth[x[7]] || 0) + 1; }
      const mm = (mil) => +(mil / 39.37).toFixed(1);
      return { segments: t.lines.length, arcs: (t.arcs || []).length, totalMm: mm(Object.values(byLayer).reduce((a, b) => a + b, 0)),
        perLayerMm: Object.fromEntries(Object.entries(byLayer).map(([k, v]) => [k, mm(v)])), widthsMil: byWidth,
        vias: t.vias.length, viasByNet: t.vias.reduce((m, v) => ((m[v[0]] = (m[v[0]] || 0) + 1), m), {}) };
    },

    // Built-in EasyEDA Pro V4.1+ autorouter (ultraFast in-browser engine or cloud job). Zero Java dependency.
    async nativeAutoroute({ mode = "ultraFast", keepExisting = false, timeoutSec = 180, layers } = {}) {
      const optMap = { balanced: 0, routingEffect: 1, quality: 1, ultraFast: 2 };
      const optimization = optMap[mode] ?? 2;
      const startArgs = {
        optimization,
        existingPrimitiveMode: keepExisting ? "keep" : "remove",
        ...(Array.isArray(layers) && layers.length ? { layers } : {}),
      };
      const startRes = await evalFn(`async () => {
        const d = window._EXTAPI_ROOT_?.pcb_Document;
        if (!d?.startAutoRouting) return { __error: "pcb_Document.startAutoRouting unavailable" };
        try { return { __ok: true, result: await d.startAutoRouting(${JSON.stringify(startArgs)}) }; }
        catch (e) { return { __error: e?.message || String(e) }; }
      }`);
      if (startRes?.__error) throw new Error(startRes.__error);
      const jobId = typeof startRes?.result === "string" ? startRes.result : startRes?.result?.jobId;
      if (!jobId) return { mode, started: startRes?.result ?? null, metrics: await flow.metrics() };
      const deadline = Date.now() + timeoutSec * 1000;
      let status = null;
      while (Date.now() < deadline) {
        const st = await evalFn(`async () => {
          const d = window._EXTAPI_ROOT_.pcb_Document;
          try { return { __ok: true, status: await d.getAutoJobStatus(${JSON.stringify(jobId)}), log: await d.getAutoJobLog?.(${JSON.stringify(jobId)}) }; }
          catch (e) { return { __error: e?.message || String(e) }; }
        }`);
        if (st?.__error) throw new Error(st.__error);
        status = st.status;
        const sStr = String(status?.status || status?.state || status?.jobStatus || "").toLowerCase();
        if (/(complete|done|finish|succeed|success|fail|error|cancel)/.test(sStr)) {
          return { mode, jobId, status, log: st.log, metrics: await flow.metrics() };
        }
        await sleep(1500);
      }
      await evalFn(`async () => { try { await window._EXTAPI_ROOT_.pcb_Document.cancelAutoJob(${JSON.stringify(jobId)}); } catch {} return true; }`).catch(() => {});
      throw new Error(`nativeAutoroute timed out after ${timeoutSec}s (jobId=${jobId}, lastStatus=${JSON.stringify(status)})`);
    },

    // Schematic parts (designator, value, position, pin positions) -> work/sch.json. free-router uses it for component
    // values and to tell which IC a decoupling cap serves (caps are drawn next to their IC). Read-only and best
    // effort: if the schematic API is not reachable from the PCB page, an existing sch.json is left untouched.
    async readSchematic(dir) {
      const expected = existsSync(join(dir, "floorplan.json")) ? spec(dir).target || {} : {};
      return readWholeSchematic(w(dir, "sch.json"), expected);
    },

    // Routability feedback via free-router (separate Python package): attributed issues, verified
    // move suggestions and proposed placement rules for the placement agent. Analysis runs offline in Python;
    // with refresh=true the live board / tracks / DSN are snapshotted from the editor first.
    async analyze(dir, { refresh, preroute = false, moves, top = 12, out, compareTo, whatif = true, render = true,
      timeoutSec = 300, qualityPlan } = {}) {
      if (qualityPlan && (preroute || moves?.length))
        throw new Error("qualityPlan requires the routed baseline. Omit moves and preroute.");
      const prior = qualityPlan?.returnFeedbackRun;
      if (prior != null && (refresh || qualityPlan.startMoves || !/^\d{8}-\d{6}(?:-verify)?$/.test(prior)))
        throw new Error("returnFeedbackRun expects an offline run ID without startMoves or refresh=true");
      refresh ??= prior == null;
      const feedback = prior && join(dir, "work", "optimize", prior);
      const files = { board: w(dir, "board.json"), tracks: w(dir, "tracks.json"), dsn: w(dir, "analyze.dsn"), sch: w(dir, "sch.json") };
      let schSnapshot = null;
      if (refresh) {
        await flow.readBoard(dir);
        if (!preroute && !moves?.length) writeFileSync(files.tracks, JSON.stringify(await run("read_tracks.js")));
        const { text } = await run("export_dsn.js");
        writeFileSync(files.dsn, text);
        schSnapshot = await flow.readSchematic(dir).catch((e) => ({ ok: false, error: e.message }));
      }
      if (!existsSync(files.board)) throw new Error(`${files.board} missing: run with refresh=true or pcb_flow_read_board first`);
      if (!existsSync(files.dsn)) files.dsn = (qualityPlan ?
        [w(dir, "route_raw.dsn"), w(dir, "optimize_raw.dsn")] :
        [w(dir, "route.dsn"), w(dir, "route_raw.dsn")]).find(existsSync) || files.dsn;
      if (qualityPlan && schSnapshot && !schSnapshot.complete) throw new Error("Cannot plan from an incomplete schematic snapshot.");
      const inputs = qualityPlan && qualityInputs(dir, files.dsn);
      if (feedback) checkRoutedInputs(feedback, inputs);
      const runsDir = w(dir, "analysis");
      mkdirSync(runsDir, { recursive: true });
      const latestFile = join(runsDir, "latest.txt");
      const previous = existsSync(latestFile) ? readFileSync(latestFile, "utf-8").trim() : null;
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
      const outDir = out || join(runsDir, stamp + (moves?.length ? "-moves" : preroute ? "-pre" : ""));
      const args = ["analyze", "--board", files.board, "--out", outDir, "--top", String(top), "--json"];
      if (existsSync(join(dir, "floorplan.json"))) args.push("--floorplan", join(dir, "floorplan.json"));
      if (existsSync(files.dsn)) args.push("--dsn", files.dsn);
      // moves are applied offline and invalidate the copper: a what-if run is always pre-route
      if (!preroute && !moves?.length && existsSync(files.tracks)) args.push("--tracks", files.tracks);
      const sch = [files.sch, w(dir, "sch_geometry.json")].find(existsSync);
      if (sch) args.push("--sch", sch);
      if (moves?.length) {
        const mf = join(outDir + ".moves.json");
        writeFileSync(mf, JSON.stringify(moves, null, 1));
        args.push("--moves", mf);
      }
      if (!whatif) args.push("--no-whatif");
      if (!render) args.push("--no-render");
      // moves verified with Freerouting (pcb_flow_optimize / pcb_flow_verify_moves) that did not help are not re-suggested
      if (existsSync(w(dir, "history.json"))) args.push("--history", w(dir, "history.json"));
      const brief = JSON.parse(freeRouter(args, timeoutSec));
      const res = { ...brief, summary: readFileSync(brief.files.summary, "utf-8"), schSnapshot, schematic: sch || null,
        ...(schSnapshot ? { schematicComplete: schSnapshot.complete === true,
          ...(!schSnapshot.complete ? { warnings: ["Schematic refresh is incomplete: " + (schSnapshot.error || "unknown error") +
            (schSnapshot.preserved ? " The previous schematic file was preserved." : "")] } : {}) } : {}) };
      if (qualityPlan) {
        const start = join(outDir, "start-moves.json");
        if (qualityPlan.startMoves) writeFileSync(start, JSON.stringify(qualityPlan.startMoves, null, 2));
        const plan = await runQuality("plan", dir, ["--max-moves", String(qualityPlan.maxMoves ?? 24),
          ...(qualityPlan.balanceSpacing ? ["--balance-spacing"] : []),
          ...(qualityPlan.repackNeighbors ? ["--repack-neighbors"] : []),
          ...(qualityPlan.alignInterfaces ? ["--align-interfaces"] : []),
          ...(feedback ? ["--return-feedback", feedback] : []),
          "--dsn", files.dsn, ...(qualityPlan.startMoves ? ["--start", start] : []),
          "--lock", ...(qualityPlan.lock || [])]);
        const file = join(outDir, "quality-plan.json");
        checkQualityInputs(dir, inputs);
        if (feedback) checkRoutedInputs(feedback, inputs);
        writeFileSync(file, JSON.stringify({ inputs, ...plan }, null, 2));
        const { stage, baseline, returnPaths, candidates, baselineCopper: { paths, clockCopper, ...copper } } = plan;
        res.qualityPlan = { run: stamp, file, stage, baseline, bodySpacing: plan.bodySpacing,
          repackStatus: plan.repackStatus, interfaceStatus: plan.interfaceStatus, inlineStatus: plan.inlineStatus,
          returnPaths, copper, candidates, returnFeedback: plan.returnFeedback };
      }
      const base = compareTo === "previous" ? previous : compareTo;
      if (base && existsSync(join(base, "report.json"))) {
        res.diffAgainst = base;
        res.diff = freeRouter(["diff", base, outDir], 60);
      }
      // only real board states become the "previous" baseline, not hypothetical move sets
      if (!moves?.length) writeFileSync(latestFile, outDir);
      return res;
    },

    // Placement optimisation via free-router (roadmap step 2b): annealing on a fast routability proxy (with
    // decap / crystal / protection / diff-pair guards, keys / LEDs / connectors locked), screening with the global
    // router, then the best candidates and the base routed with Freerouting over several seeds. Nothing is written
    // to the editor: the winning move list comes back for pcb_flow_apply_moves. Takes minutes, runs async.
    async optimize(dir, { refresh = true, iters, chains, maxMoves, finalists, seeds, jobs, lock, moveUi, timeoutSec = 1800, seedTimeoutSec, qualityReview = false } = {}) {
      const raw = await snapshotForRouting(dir, refresh, qualityReview);
      const inputs = qualityReview && qualityInputs(dir, raw, { tracks: false });
      const outDir = createRun(w(dir, "optimize"));
      const args = ["optimize", "--work", dir, "--dsn-prep", join(FLOW_DIR, "dsn_prep.py"), "--dsn", raw, "--out", outDir,
        "--history", w(dir, "history.json")];
      const opt = { "--iters": iters, "--chains": chains, "--max-moves": maxMoves, "--finalists": finalists, "--seeds": seeds, "--jobs": jobs };
      for (const [k, v] of Object.entries(opt)) if (v != null) args.push(k, String(v));
      if (lock?.length) args.push("--lock", ...lock);
      if (moveUi) args.push("--move-ui");
      await freeRouterAsync(args, timeoutSec, seedTimeoutSec);
      if (inputs) checkRoutedInputs(outDir, inputs);
      return optimizeResult(outDir, qualityReview);
    },

    // Route the current layout and each candidate move set with Freerouting (several seeds) and compare; a set
    // wins only beyond the seed noise (tie margin). Use it before applying moves that were not verified this way.
    async verifyMoves(dir, { candidates, fromPlan, refresh, seeds, jobs, timeoutSec = 1800, seedTimeoutSec, qualityReview = false, reviewRun, retainPairs } = {}) {
      if (retainPairs != null) {
        const nets = retainPairs.positiveNets;
        if (!fromPlan || candidates || reviewRun != null || refresh || !/^\d{8}-\d{6}-verify$/.test(retainPairs.run)
            || !Array.isArray(nets) || !nets.length || nets.some(n => typeof n !== "string" || !n.trim())
            || new Set(nets).size !== nets.length)
          throw new Error("retainPairs requires fromPlan, a verification ID and distinct positive net names, offline only");
      }
      if (reviewRun != null) {
        if (candidates || fromPlan || refresh || seeds != null || jobs != null || seedTimeoutSec != null || !/^\d{8}-\d{6}(?:-verify)?$/.test(reviewRun))
          throw new Error("reviewRun requires one existing run ID only, without candidates, refresh=true or seeds");
        const runDir = join(dir, "work", "optimize", reviewRun);
        try {
          return await optimizeResult(runDir, true);
        } catch (error) {
          // Never leave a previously recommended move list next to a failed
          // recheck. Keep all worker inputs, scores and routing evidence.
          for (const name of ["verified_moves.json", "verified_moves_small.json"]) {
            const file = join(runDir, name);
            if (existsSync(file)) writeFileSync(file, "null\n");
          }
          const file = join(runDir, "quality-review.json");
          if (existsSync(file)) writeFileSync(file, JSON.stringify({ error: error.message, eligible: [], decision: { winner: null } }, null, 2));
          const summary = join(runDir, "reviewed-summary.md");
          if (existsSync(summary)) writeFileSync(summary, "# 复核失败\n\n本次没有可用的移动清单，详见 quality-review.json。\n");
          throw error;
        }
      }
      let plannedDsn;
      if (fromPlan) {
        if (candidates || refresh) throw new Error("fromPlan uses its offline snapshot. Omit candidates and refresh=true");
        ({ candidates, dsn: plannedDsn } = readQualityPlan(dir, fromPlan));
        qualityReview = true;
      }
      const names = Object.keys(candidates || {});
      if (!names.length) throw new Error("candidates: give at least one {name: [moves]}");
      const normalized = names.map(n => n.replace(/[^\w.-]+/g, "_").toLowerCase());
      if (normalized.some(n => ["base", "optimize", "quality-review", "best_moves", "best_moves_small",
          "verified_moves", "verified_moves_small"].includes(n) || !n || n.endsWith(".") ||
          /^(?:con|aux|nul|prn|com[0-9]|lpt[0-9])(?:\.|$)/.test(n))
          || new Set(normalized).size !== names.length)
        throw new Error("candidates: names must be unique and cannot use reserved run file names");
      for (const moves of Object.values(candidates)) {
        if (!moves.length || new Set(moves.map(m => m.ref)).size !== moves.length)
          throw new Error("candidates: give at least one move and only one pose per component");
      }
      const raw = plannedDsn ?? await snapshotForRouting(dir, refresh ?? true, qualityReview);
      const inputs = qualityReview && qualityInputs(dir, raw, { tracks: false });
      if (retainPairs) checkRoutedInputs(join(dir, "work", "optimize", retainPairs.run), inputs);
      const outDir = createRun(w(dir, "optimize"), "-verify");
      const files = names.map((n) => {
        const f = join(outDir, `${n.replace(/[^\w.-]+/g, "_")}.json`);
        writeFileSync(f, JSON.stringify(candidates[n], null, 1));
        return f;
      });
      const args = ["verify", "--work", dir, "--dsn-prep", join(FLOW_DIR, "dsn_prep.py"), "--dsn", raw, "--out", outDir,
        ...(retainPairs ? [] : ["--history", w(dir, "history.json")]), "--moves", ...files];
      if (seeds != null) args.push("--seeds", String(seeds));
      if (jobs != null) args.push("--jobs", String(jobs));
      await freeRouterAsync(args, timeoutSec, seedTimeoutSec, retainPairs && {
        run: retainPairs.run, positiveNets: retainPairs.positiveNets, variants: names,
      });
      if (inputs) checkRoutedInputs(outDir, inputs);
      return optimizeResult(outDir, qualityReview);
    },

    // Persist rules the analyser proposed (rules_proposed ids R1.. or whole types) into floorplan.json "constraints"
    // (free-router keeps a .bak). free-router's analyser and optimiser then enforce them; placer.py does not read them.
    async acceptRules(dir, { ids, types, report, dryRun = false } = {}) {
      if (!ids?.length && !types?.length) throw new Error("give ids (e.g. ['R1','R3']) or types (e.g. ['near'])");
      const latest = join(w(dir, "analysis"), "latest.txt");
      const rep = report || (existsSync(latest) ? readFileSync(latest, "utf-8").trim() : null);
      if (!rep) throw new Error("no analysis run yet: run pcb_flow_analyze first or pass report");
      const args = ["rules", "accept", "--report", rep, "--floorplan", join(dir, "floorplan.json"), "--json"];
      if (ids?.length) args.push("--ids", ...ids);
      if (types?.length) args.push("--type", ...types);
      if (dryRun) args.push("--dry-run");
      return JSON.parse(freeRouter(args, 60));
    },

    // Move components by designator (x, y, rot as reported by pcb_flow_analyze suggestions). Like
    // applyPlacement this wipes tracks/vias/pours, because routing is invalid after a placement change.
    async applyMoves(dir, moves) {
      // an omitted rot keeps the part's current rotation (never silently reset to 0)
      const cur = existsSync(w(dir, "board.json"))
        ? Object.fromEntries(JSON.parse(readFileSync(w(dir, "board.json"), "utf-8")).comps.map((c) => [c.des, c.rot]))
        : {};
      const missingRot = moves.filter((m) => m.rot == null && cur[m.ref] == null).map((m) => m.ref);
      if (missingRot.length) throw new Error(`rot omitted and current rotation unknown for ${missingRot.join(", ")}: pass rot or refresh board.json`);
      const place = Object.fromEntries(moves.map((m) => [m.ref, { x: m.x, y: m.y, rot: m.rot ?? cur[m.ref] }]));
      const res = await mutateRouting(dir, "apply-moves", "apply_place.js", { place });
      await flow.readBoard(dir);
      return { moved: moves.length, ...res };
    },
  };
  return flow;
}

const stampNow = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");

function createRun(parent, suffix = "") {
  mkdirSync(parent, { recursive: true });
  const dir = join(parent, stampNow() + suffix);
  mkdirSync(dir); // Exclusive, never mix inputs or logs from concurrent requests.
  return dir;
}

async function runQuality(mode, dir, args = []) {
  return JSON.parse(await runPython(PY, join(FLOW_DIR, "layout_quality.py"), [mode, dir, ...args],
    { name: "layout_quality.py", flags: ["-I", "-B", "-X", "utf8"], timeoutMs: 180000 }));
}

async function optimizeResult(outDir, qualityReview) {
  const doc = JSON.parse(readFileSync(join(outDir, "optimize.json"), "utf-8"));
  const moves = (id) => (id && doc.candidates.find(c => c.id === id)?.moves) || null;
  let summary = readFileSync(join(outDir, "summary.md"), "utf-8");
  let review;
  if (qualityReview) {
    const full = reportPairBudgets(await runQuality("review", outDir));
    doc.decision = full.decision;
    summary = full.summary;
    const file = join(outDir, "quality-review.json");
    writeFileSync(file, JSON.stringify(full, null, 2));
    writeFileSync(join(outDir, "reviewed-summary.md"), summary);
    for (const [name, id] of [["verified_moves", doc.decision.winner], ["verified_moves_small", doc.decision.winner_small]]) {
      if (id || existsSync(join(outDir, name + ".json")))
        writeFileSync(join(outDir, name + ".json"), JSON.stringify(moves(id), null, 2));
    }
    const rows = full.rows.map(({ id, frozenPins, bodySpacing, mean, seeds, reasons, pairBudget, retainedPairs,
      repeatedReturns = [], returnByNet = [], worstPairCopper = [] }) => ({
      id, frozenPins, bodySpacing, mean, reasons, pairBudget, repeatedReturnCount: repeatedReturns.length,
      ...(retainedPairs ? { retainedPairs: {
        run: retainedPairs.run, seed: retainedPairs.seed, lengthsMm: retainedPairs.lengthsMm,
        matchedSeeds: seeds.filter(s => s.retainedPairsMatch).length,
      } } : {}),
      returnByNet: returnByNet.filter(r => r.missing).slice(0, 3),
      pairsOverBudget: worstPairCopper.filter(p => p.padsP === p.padsN && p.deltaMm > p.budgetMm)
        .map(({ p, n, deltaMm, budgetMm, seed }) => ({ p, n, deltaMm, budgetMm, seed })),
      repeatedReturns: repeatedReturns.slice(0, 3).map(({ net, need, centerMil, seeds, limitMil, nearestMaxMil }) =>
        ({ net, need, centerMil, seeds, limitMil, nearestMaxMil })),
      failedSeeds: seeds.filter(s => !s.ok).map(s => ({ seed: s.seed, reasons: s.reasons })) }));
    review = { file, stage: full.stage, expectedSeeds: full.expectedSeeds, eligible: full.eligible,
      routingWinner: full.decision.routingWinner, withinPairBudget: full.withinPairBudget, rows };
  }
  return { out: outDir, summary, winner: doc.decision?.winner ?? null,
    winnerSmall: doc.decision?.winner_small ?? null, decision: doc.decision,
    bestMoves: moves(doc.decision?.winner), bestMovesSmall: moves(doc.decision?.winner_small), qualityReview: review };
}

// Kill a process and its children (free-router spawns Freerouting); taskkill /T on Windows, the group elsewhere.
function killTree(child) {
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
  else {
    try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
  }
}

// free-router runs that take minutes (optimize / verify): async, so the server stays responsive, and on timeout
// the whole process tree is killed.
function freeRouterAsync(args, timeoutSec, seedTimeoutSec, retainPairs) {
  return new Promise((resolve, reject) => {
    const child = spawn(PY, ["-I", "-B", "-X", "utf8", join(FLOW_DIR, "placement_runner.py"), ...args], {
      env: { ...process.env, PYTHONIOENCODING: "utf-8", EASYEDA_MCP_SEED_TIMEOUT_SEC: String(seedTimeoutSec ?? 300),
        EASYEDA_MCP_RETAIN_PAIRS: retainPairs ? JSON.stringify(retainPairs) : "" },
      stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    let out = "", err = "", killed = false;
    const timer = setTimeout(() => { killed = true; killTree(child); }, timeoutSec * 1000);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => { clearTimeout(timer); reject(new Error(`free-router failed to start: ${e.message}`)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (killed) return reject(new Error(`free-router ${args[0]} killed after ${timeoutSec} s (process tree ended)`));
      if (code !== 0) {
        if (/No module named 'free_router'/.test(err)) {
          return reject(new Error("free-router not found: `pip install -e <free-router checkout>` or set FREE_ROUTER_HOME to the checkout"));
        }
        return reject(new Error(`free-router ${args[0]} failed: ${(err || out).slice(-1500)}`));
      }
      resolve(out);
    });
  });
}

// Run the free-router CLI. Found via FREE_ROUTER_HOME (repo checkout) or an installed `free_router` package.
function freeRouter(args, timeoutSec = 300) {
  const home = process.env.FREE_ROUTER_HOME || "";
  const boot = "import sys; h = sys.argv[1]; h and sys.path.insert(0, h); " +
    "from free_router.cli import main; sys.exit(main(sys.argv[2:]))";
  const p = spawnSync(PY, ["-I", "-c", boot, home, ...args],
    { encoding: "utf-8", timeout: timeoutSec * 1000, maxBuffer: 64 << 20, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
  if (p.error) throw new Error(`free-router failed to start: ${p.error.message}`);
  if (p.status !== 0) {
    const err = (p.stderr || "").slice(-1500);
    if (/No module named 'free_router'/.test(err)) {
      throw new Error("free-router not found: `pip install -e <free-router checkout>` or set FREE_ROUTER_HOME to the checkout");
    }
    throw new Error(`free-router ${args[0]} failed: ${err}`);
  }
  return p.stdout;
}
