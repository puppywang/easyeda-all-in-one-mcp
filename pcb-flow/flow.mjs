// pcb-flow: coarse-grained PCB layout/routing steps for EasyEDA Pro, driven over CDP.
// Geometry is solved by engines (SA placer, Freerouting), the editor only receives finished results.
// Every step reads/writes files under a per-board `workDir` holding `floorplan.json` (the board spec).
//
// floorplan.json keys: board_half, edge_margin, clearance, barrier[x0,x1] (optional isolation strip),
//   bus_nets (nets of the left domain), fixed {des:{x,y,rot}}, weights, t_start, t_end,
//   net_rules {default|<net>: {width, clearance}}, pours [{net, x0, x1}],
//   stitch [{net, x_range, count, min_spacing}], silk {pin_label_connector}
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const FLOW_DIR = dirname(fileURLToPath(import.meta.url));
const JAR = process.env.FREEROUTING_JAR || [join(FLOW_DIR, "freerouting-2.1.0.jar"),
  join(process.env.LOCALAPPDATA || FLOW_DIR, "easyeda-mcp", "routers", "freerouting-2.1.0", "freerouting-2.1.0.jar")].find((p) => existsSync(p))
  || join(FLOW_DIR, "freerouting-2.1.0.jar");
const PY = process.env.PYTHON || "python";
const snippet = (name) => readFileSync(join(FLOW_DIR, "js", name), "utf-8").trim().replace(/;\s*$/, "");

function parseJavaMajor(bin) {
  try {
    const r = spawnSync(bin, ["-version"], { encoding: "utf-8", timeout: 5000 });
    const txt = ((r.stdout || "") + (r.stderr || "")).trim();
    const m = txt.match(/version\s+"(\d+)/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

function findJava21() {
  const exe = process.platform === "win32" ? "java.exe" : "java";
  const cands = [];
  if (process.env.FREEROUTING_JAVA) cands.push(process.env.FREEROUTING_JAVA);
  if (process.env.JAVA21_HOME) cands.push(join(process.env.JAVA21_HOME, "bin", exe));
  const scanBase = (base, depth = 2) => {
    if (!base || !existsSync(base)) return;
    if (existsSync(join(base, "bin", exe))) cands.push(join(base, "bin", exe));
    if (depth <= 0) return;
    try {
      for (const d of readdirSync(base, { withFileTypes: true })) {
        if (d.isDirectory()) scanBase(join(base, d.name), depth - 1);
      }
    } catch {}
  };
  if (process.env.LOCALAPPDATA) scanBase(join(process.env.LOCALAPPDATA, "easyeda-mcp", "jdk-21"), 2);
  for (const root of [
    "C:\\Program Files\\Microsoft",
    "C:\\Program Files\\Eclipse Adoptium",
    "C:\\Program Files\\Java",
    "/usr/lib/jvm",
  ]) {
    if (!existsSync(root)) continue;
    try {
      for (const d of readdirSync(root, { withFileTypes: true })) {
        if (d.isDirectory() && /2[1-9]|3\d/.test(d.name)) scanBase(join(root, d.name), 1);
      }
    } catch {}
  }
  cands.push("java");
  const seen = new Set();
  const checked = [];
  for (const c of cands) {
    if (!c || seen.has(c)) continue;
    seen.add(c);
    if (c !== "java" && !existsSync(c)) continue;
    const major = parseJavaMajor(c);
    checked.push(`${c}=Java${major ?? "?"}`);
    if (major !== null && major >= 21) return c;
  }
  throw new Error(
    `Freerouting requires Java 21+ (checked: ${checked.join(", ") || "none"}). ` +
    `Install portable JDK 21 to %LOCALAPPDATA%\\easyeda-mcp\\jdk-21 or set FREEROUTING_JAVA / JAVA21_HOME.`
  );
}

// ---- autorouter engines: all take the prepared DSN and write a Specctra SES ----------------------------------
// freerouting     Freerouting jar through RunFreerouting.java (Java 21+; FREEROUTING_JAR, default 2.1.0)
// freerouting-cli Freerouting 2.5+ native CLI (FREEROUTING_CLI, or %LOCALAPPDATA%\easyeda-mcp\routers\freerouting-<ver>\)
// fastroute       Rust port of Freerouting (FASTROUTE, or %LOCALAPPDATA%\easyeda-mcp\routers\fastroute-<ver>\)
// default: Freerouting 2.5+ CLI when installed, else the 2.1.0 jar
function defaultEngine() {
  if (process.env.PCB_FLOW_ROUTER) return process.env.PCB_FLOW_ROUTER;
  try { findRouterExe("FREEROUTING_CLI", "freerouting", "freerouting-cli"); return "freerouting-cli"; } catch { return "freerouting"; }
}
const ROUTERS_DIR = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "easyeda-mcp", "routers") : join(FLOW_DIR, "routers");
const EXE = process.platform === "win32" ? ".exe" : "";

function findRouterExe(envVar, prefix, exeName) {
  if (process.env[envVar]) {
    if (existsSync(process.env[envVar])) return process.env[envVar];
    throw new Error(`${envVar}=${process.env[envVar]} does not exist`);
  }
  const ver = (n) => n.slice(prefix.length + 1).split(".").map((x) => parseInt(x, 10) || 0);
  const newer = (a, b) => { const x = ver(a), y = ver(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i]; return 0; };
  const dirs = existsSync(ROUTERS_DIR) ? readdirSync(ROUTERS_DIR).filter((n) => n.startsWith(prefix + "-")).sort(newer) : [];
  for (const d of dirs) {
    const stack = [[join(ROUTERS_DIR, d), 0]];
    while (stack.length) {
      const [p, depth] = stack.pop();
      if (existsSync(join(p, exeName + EXE))) return join(p, exeName + EXE);
      if (depth < 2) for (const e of readdirSync(p, { withFileTypes: true })) if (e.isDirectory()) stack.push([join(p, e.name), depth + 1]);
    }
  }
  throw new Error(`${exeName} not found: set ${envVar} or unpack it under ${join(ROUTERS_DIR, prefix + "-<version>")}`);
}

const hms = (sec) => [sec / 3600, (sec % 3600) / 60, sec % 60].map((v) => String(Math.floor(v)).padStart(2, "0")).join(":");

function runRouter(engine, dsn, ses, { passes, timeoutSec, reportPath, optimize = true }) {
  // CLI engines get the time budget themselves and write their best result; the hard kill is only a backstop
  const opts = { encoding: "utf-8", timeout: (timeoutSec + 30) * 1000, maxBuffer: 256 << 20, killSignal: "SIGKILL",
    env: { ...process.env, FREEROUTING__USAGE_AND_DIAGNOSTIC_DATA__DISABLE_ANALYTICS: "true" } };
  let p, st = {};
  if (engine === "fastroute") {
    rmSync(reportPath, { force: true });
    p = spawnSync(findRouterExe("FASTROUTE", "fastroute", "fastroute"),
      ["-de", dsn, "-do", ses, "-mp", String(passes), `--max-time=${Math.max(10, timeoutSec - 5)}`, `--report=${reportPath}`,
        ...(optimize ? [] : ["--router.optimizer.enabled=false"])], opts);
    try {
      const r = JSON.parse(readFileSync(reportPath, "utf-8")).stats;
      st = { incomplete: r.unrouted, vias: r.vias, violations: r.violations - (r.violations_unfixable || 0) };
    } catch {}
  } else if (engine === "freerouting-cli") {
    p = spawnSync(findRouterExe("FREEROUTING_CLI", "freerouting", "freerouting-cli"),
      ["-de", dsn, "-do", ses, `--router.autorouter.max_passes=${passes}`, `--router.job_timeout=${hms(Math.max(10, timeoutSec - 5))}`,
        ...(optimize ? [] : ["--router.optimizer.enabled=false"]),
        "--router.optimizer.max_threads=16", "--gui.enabled=false", "--usage_and_diagnostic_data.disable_analytics=true",
        "--profile.allow_telemetry=false"], opts);
    const log = (p.stdout || "") + (p.stderr || "");
    const pre = +(log.match(/Board has (\d+) pre-existing clearance/) || [])[1] || 0; // e.g. pads inside one part
    const m = [...log.matchAll(/incomplete connections: (\d+), clearance violations: (\d+)/g)].pop()
      || [...log.matchAll(/\((\d+) unrouted and (\d+) violations\)/g)].pop();
    if (m) st = { incomplete: +m[1], violations: +m[2] - pre };
  } else if (engine === "freerouting") {
    p = spawnSync(findJava21(), ["-cp", JAR, join(FLOW_DIR, "RunFreerouting.java"), dsn, ses, String(passes), "1"],
      { ...opts, timeout: timeoutSec * 1000 });
    const out = (p.stdout || "") + (p.stderr || "");
    const i = out.lastIndexOf("\n{");
    if (i >= 0) {
      try {
        const j = JSON.parse(out.slice(i + 1, out.indexOf("\n}", i) + 2));
        st = { incomplete: j.connections?.incomplete_count, vias: j.vias?.total_count, violations: j.clearance_violations?.total_count };
      } catch {}
    }
  } else {
    throw new Error(`unknown router engine '${engine}' (freerouting | freerouting-cli | fastroute)`);
  }
  return { engine, ok: p.status === 0 && !p.error, timedOut: !!p.error, log: (p.stdout || "") + (p.stderr || ""),
    incomplete: st.incomplete ?? null, vias: st.vias ?? null, violations: st.violations ?? null };
}

// evalFn(src) runs an async-function source in the editor page and returns its value.
// cdpSend(method, params) sends a raw CDP command (used for the Shift+B pour rebuild hotkey).
export function makeFlow({ evalFn, cdpSend }) {
  async function run(name, args = {}) {
    const src = `async () => { const r = window._EXTAPI_ROOT_; if (!r) return { __error: "no _EXTAPI_ROOT_" };
      const __fn = (${snippet(name)});
      try { return { __ok: true, result: await __fn(${JSON.stringify(args)}) }; }
      catch (e) { return { __error: (e && e.message) || String(e) }; } }`;
    for (let i = 1; ; i++) {
      let v;
      try { v = await evalFn(src); }
      catch (e) { if (i < 4) { await sleep(1500 * i); continue; } throw e; } // editor busy right after heavy ops
      if (v && v.__error) throw new Error(`${name}: ${v.__error}`);
      return v ? v.result : v;
    }
  }
  const sleep = (ms) => new Promise((z) => setTimeout(z, ms));
  const w = (dir, f) => { mkdirSync(join(dir, "work"), { recursive: true }); return join(dir, "work", f); };
  const spec = (dir) => JSON.parse(readFileSync(join(dir, "floorplan.json"), "utf-8"));
  function py(dir, script, args, timeoutMs = 900000) {
    const p = spawnSync(PY, ["-I", join(FLOW_DIR, script), ...args], { cwd: dir, encoding: "utf-8", timeout: timeoutMs, maxBuffer: 64 << 20 });
    if (p.status !== 0) throw new Error(`${script} failed: ${(p.stderr || p.error?.message || "").slice(-1500)}`);
    return p.stdout;
  }

  const flow = {
    async readBoard(dir) {
      const b = await run("read_board.js");
      writeFileSync(w(dir, "board.json"), JSON.stringify(b, null, 1));
      return { file: w(dir, "board.json"), components: b.comps.length };
    },

    async placeOptimize(dir, { seeds = 8, iters = 30000, top = 4 } = {}) {
      if (!existsSync(w(dir, "board.json"))) await flow.readBoard(dir);
      const log = py(dir, "placer.py", ["--board", w(dir, "board.json"), "--spec", join(dir, "floorplan.json"),
        "--seeds", String(seeds), "--iters", String(iters), "--top", String(top), "--out", w(dir, "candidates.json")]);
      writeFileSync(w(dir, "placer.log"), log);
      return JSON.parse(readFileSync(w(dir, "candidates.json"), "utf-8")).map((c) => ({ seed: c.seed, cost: c.cost }));
    },

    async applyPlacement(dir, seed) {
      const c = JSON.parse(readFileSync(w(dir, "candidates.json"), "utf-8")).find((x) => x.seed === seed);
      if (!c) throw new Error(`seed ${seed} not in candidates.json`);
      return await run("apply_place.js", { place: c.place }); // also wipes tracks/vias/pours
    },

    async autoroute(dir, { tag = "route", passes = 30, timeoutSec = 150, doImport = true, engine, optimize = true } = {}) {
      const s = spec(dir);
      const { text } = await run("export_dsn.js");
      writeFileSync(w(dir, `${tag}_raw.dsn`), text);
      const eng = engine || s.router || defaultEngine();
      // Freerouting 2.1.0 cannot connect to declared planes (RC4: 116 connections left unrouted): give it the old DSN
      const planes = eng === "freerouting" && !s.dsn_planes ? "off" : "";
      py(dir, "dsn_prep.py", [w(dir, `${tag}_raw.dsn`), w(dir, `${tag}.dsn`), join(dir, "floorplan.json"), planes]);
      const sesPath = w(dir, `${tag}.ses`);
      rmSync(sesPath, { force: true }); // a stale SES from an earlier run must not be imported after a failure
      const t0 = Date.now();
      const r = runRouter(eng, w(dir, `${tag}.dsn`), sesPath, { passes, timeoutSec, optimize, reportPath: w(dir, `${tag}.report.json`) });
      writeFileSync(w(dir, `${tag}.log`), r.log);
      const sesTxt = existsSync(sesPath) ? readFileSync(sesPath, "utf-8") : "";
      const sesVias = sesTxt ? (sesTxt.match(/\(via /g) || []).length : null;
      const res = { tag, engine: r.engine, routed: !!sesTxt && r.ok, timedOut: r.timedOut, seconds: (Date.now() - t0) / 1000,
        incomplete: r.incomplete, vias: r.vias ?? sesVias, sesVias, clearanceViolations: r.violations };
      if (res.routed && doImport) {
        res.imported = await run("import_ses.js", { ses: sesTxt });
        res.widths = await run("set_widths.js", { rules: s.net_rules }); // SES import resets widths to default
      }
      return res;
    },

    // Route every placement candidate, rank by (unrouted, vias, track length), re-apply + re-route the winner.
    async explore(dir, opts = {}) {
      const cands = JSON.parse(readFileSync(w(dir, "candidates.json"), "utf-8"));
      // Freerouting is randomised (same placement: 0..4 vias across runs), so route each candidate `trials` times.
      const trials = opts.trials || 3;
      const better = (a, b) => (a.incomplete ?? 1e9) - (b.incomplete ?? 1e9) || (a.vias ?? 1e9) - (b.vias ?? 1e9);
      const rows = [];
      for (const c of cands) {
        await flow.applyPlacement(dir, c.seed);
        let best = null;
        const tries = [];
        for (let k = 0; k < trials; k++) {
          const r = await flow.autoroute(dir, { ...opts, tag: `route_${c.seed}_t${k}`, doImport: false });
          tries.push(r.vias);
          if (r.routed && (!best || better(r, best) < 0)) best = r;
        }
        rows.push({ seed: c.seed, placeCost: c.cost, viasPerTrial: tries, ...(best || { incomplete: null, vias: null }) });
      }
      const key = (r) => [r.incomplete ?? 1e9, r.vias ?? 1e9, r.placeCost.hpwl];
      rows.sort((a, b) => { const x = key(a), y = key(b); for (let k = 0; k < 3; k++) if (x[k] !== y[k]) return x[k] - y[k]; return 0; });
      const best = rows[0];
      await flow.applyPlacement(dir, best.seed);
      // Freerouting is not deterministic: import the very SES that won instead of routing again
      const final = { ...best,
        imported: await run("import_ses.js", { ses: readFileSync(w(dir, `${best.tag}.ses`), "utf-8") }),
        widths: await run("set_widths.js", { rules: spec(dir).net_rules }) };
      writeFileSync(w(dir, "explore.json"), JSON.stringify({ rows, best: best.seed, final }, null, 1));
      return { ranking: rows.map(({ seed, placeCost, incomplete, vias, viasPerTrial, clearanceViolations }) => ({ seed, placeCost, incomplete, vias, viasPerTrial, clearanceViolations })), best: best.seed, final };
    },

    async pours(dir) {
      const s = spec(dir);
      const made = await run("pours.js", { half_x: s.board_half_x ?? s.board_half, half_y: s.board_half_y ?? s.board_half, pours: s.pours || [] });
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

    async silk(dir) {
      const labels = await run("silk_measure.js");
      writeFileSync(w(dir, "labels.json"), JSON.stringify(labels, null, 1));
      await flow.readBoard(dir);
      const { text } = await run("export_dsn.js");
      writeFileSync(w(dir, "silk_raw.dsn"), text);
      py(dir, "silk_placer.py", [w(dir, "labels.json"), w(dir, "board.json"), w(dir, "silk_raw.dsn"), w(dir, "silk_plan.json"), join(dir, "floorplan.json")]);
      const plan = JSON.parse(readFileSync(w(dir, "silk_plan.json"), "utf-8"));
      const applied = await run("silk_apply.js", { plan });
      return { placed: plan.filter((p) => !p.failed).length, failed: plan.filter((p) => p.failed).map((p) => p.text), applied };
    },

    async stitch(dir) {
      writeFileSync(w(dir, "tracks.json"), JSON.stringify(await run("read_tracks.js")));
      await flow.readBoard(dir);
      const { text } = await run("export_dsn.js");
      writeFileSync(w(dir, "stitch_raw.dsn"), text);
      const log = py(dir, "stitch.py", [w(dir, "tracks.json"), w(dir, "board.json"), w(dir, "stitch_raw.dsn"), join(dir, "floorplan.json"), w(dir, "stitch_plan.json")]);
      const vias = JSON.parse(readFileSync(w(dir, "stitch_plan.json"), "utf-8"));
      const created = await run("add_vias.js", { vias });
      // pours were filled before these vias existed: refill, or DRC reports pour-to-via clearance errors
      const rebuild = vias.length ? await flow.rebuildPours() : null;
      return { log: log.trim(), created, rebuild };
    },

    async drc() {
      const src = `async () => { const r = window._EXTAPI_ROOT_; const res = await r.pcb_Drc.check(true, false, true);
        const walk = (g, path, out) => { for (const x of g || []) { if (x.list && x.list.length && x.list[0].list) walk(x.list, path.concat(x.name), out);
          else out.push({ category: path.concat(x.name).join(' / '), count: x.count, examples: (x.list || []).slice(0, 3).map(e => (e.explanation && e.explanation.str) || e.ruleName) }); } return out; };
        return { __ok: true, result: walk(res, [], []) }; }`;
      const v = await evalFn(src);
      if (v && v.__error) throw new Error(v.__error);
      return v.result;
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
      const byLayer = {}, byWidth = {};
      for (const l of t.lines) { byLayer[l[1]] = (byLayer[l[1]] || 0) + len(l); byWidth[l[6]] = (byWidth[l[6]] || 0) + 1; }
      const mm = (mil) => +(mil / 39.37).toFixed(1);
      return { segments: t.lines.length, totalMm: mm(Object.values(byLayer).reduce((a, b) => a + b, 0)),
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
      const v = await evalFn(`async () => { const r = window._EXTAPI_ROOT_; try {
        const all = await r.sch_PrimitiveComponent.getAll();
        const parts = (Array.isArray(all) ? all : []).filter((c) => c.componentType === 'part');
        const out = [];
        for (const c of parts) {
          const pins = await r.sch_PrimitiveComponent.getAllPinsByPrimitiveId(c.primitiveId);
          out.push({ designator: c.designator, name: c.name, x: c.x, y: c.y,
            pins: (Array.isArray(pins) ? pins : []).map((p) => ({ num: p.pinNumber ?? p.number, x: p.x, y: p.y })) });
        }
        return { __ok: true, result: out };
      } catch (e) { return { __error: e.name + ': ' + e.message }; } }`);
      if (!v || v.__error) return { ok: false, error: v?.__error || "no result" };
      const parts = v.result.filter((p) => p.designator);
      if (!parts.length) return { ok: false, error: "schematic API returned no parts" };
      writeFileSync(w(dir, "sch.json"), JSON.stringify(parts));
      return { ok: true, parts: parts.length };
    },

    // Routability feedback via free-router (separate Python package): attributed issues, verified
    // move suggestions and proposed placement rules for the placement agent. Analysis runs offline in Python;
    // with refresh=true the live board / tracks / DSN are snapshotted from the editor first.
    async analyze(dir, { refresh = true, preroute = false, moves, top = 12, out, compareTo, whatif = true, render = true,
      timeoutSec = 300 } = {}) {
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
      if (!existsSync(files.dsn)) files.dsn = [w(dir, "route.dsn"), w(dir, "route_raw.dsn")].find(existsSync) || files.dsn;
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
      const brief = JSON.parse(freeRouter(args, timeoutSec));
      const res = { ...brief, summary: readFileSync(brief.files.summary, "utf-8"), schSnapshot, schematic: sch || null };
      const base = compareTo === "previous" ? previous : compareTo;
      if (base && existsSync(join(base, "report.json"))) {
        res.diffAgainst = base;
        res.diff = freeRouter(["diff", base, outDir], 60);
      }
      // only real board states become the "previous" baseline, not hypothetical move sets
      if (!moves?.length) writeFileSync(latestFile, outDir);
      return res;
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
      const res = await run("apply_place.js", { place });
      await flow.readBoard(dir);
      return { moved: moves.length, ...res };
    },
  };
  return flow;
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
