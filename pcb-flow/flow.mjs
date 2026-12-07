// pcb-flow: coarse-grained PCB layout/routing steps for EasyEDA Pro, driven over CDP.
// Geometry is solved by engines (SA placer, Freerouting), the editor only receives finished results.
// Every step reads/writes files under a per-board `workDir` holding `floorplan.json` (the board spec).
//
// floorplan.json keys: board_half, edge_margin, clearance, barrier[x0,x1] (optional isolation strip),
//   bus_nets (nets of the left domain), fixed {des:{x,y,rot}}, weights, t_start, t_end,
//   net_rules {default|<net>: {width, clearance}}, pours [{net, x0, x1}],
//   stitch [{net, x_range, count, min_spacing}], silk {pin_label_connector}
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const FLOW_DIR = dirname(fileURLToPath(import.meta.url));
const JAR = process.env.FREEROUTING_JAR || join(FLOW_DIR, "freerouting-2.1.0.jar");
const PY = process.env.PYTHON || "python";
const snippet = (name) => readFileSync(join(FLOW_DIR, "js", name), "utf-8").trim().replace(/;\s*$/, "");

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

    async autoroute(dir, { tag = "route", passes = 30, timeoutSec = 150, doImport = true } = {}) {
      const s = spec(dir);
      const { text } = await run("export_dsn.js");
      writeFileSync(w(dir, `${tag}_raw.dsn`), text);
      py(dir, "dsn_prep.py", [w(dir, `${tag}_raw.dsn`), w(dir, `${tag}.dsn`), join(dir, "floorplan.json")]);
      const t0 = Date.now();
      const javaBin = process.env.FREEROUTING_JAVA || "java";
      const jv = spawnSync(javaBin, ["-version"], { encoding: "utf-8" });
      const jvTxt = ((jv.stdout || "") + (jv.stderr || "")).trim();
      const jm = jvTxt.match(/version\s+"(\d+)/);
      if (jm && Number(jm[1]) < 21) {
        throw new Error(`Freerouting requires Java 21+ (found Java ${jm[1]} via '${javaBin}'). Prepared DSN is ready at ${w(dir, `${tag}.dsn`)}; install JDK 21+ or set FREEROUTING_JAVA.`);
      }
      const p = spawnSync(javaBin, ["-jar", JAR, "-de", w(dir, `${tag}.dsn`), "-do", w(dir, `${tag}.ses`), "-mp", String(passes), "-mt", "1", "--gui.enabled=false"],
        { encoding: "utf-8", timeout: timeoutSec * 1000, maxBuffer: 256 << 20 });
      const out = (p.stdout || "") + (p.stderr || "");
      writeFileSync(w(dir, `${tag}.log`), out);
      const i = out.lastIndexOf("\n{");
      let st = null;
      if (i >= 0) { try { st = JSON.parse(out.slice(i + 1, out.indexOf("\n}", i) + 2)); } catch {} }
      const res = { tag, routed: p.status === 0 && !p.error, timedOut: !!p.error, seconds: (Date.now() - t0) / 1000,
        incomplete: st?.connections?.incomplete_count ?? null, vias: st?.vias?.total_count ?? null,
        clearanceViolations: st?.clearance_violations?.total_count ?? null };
      if (res.routed && doImport) {
        res.imported = await run("import_ses.js", { ses: readFileSync(w(dir, `${tag}.ses`), "utf-8") });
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
      return { log: log.trim(), created: await run("add_vias.js", { vias }) };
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
  };
  return flow;
}
