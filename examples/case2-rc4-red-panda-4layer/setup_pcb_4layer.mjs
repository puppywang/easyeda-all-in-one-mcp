#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const MCP_ENTRY = path.join(REPO_ROOT, "src", "index.js");
// Pass EASYEDA_CHROME_TABS_MCP / EASYEDA_PROFILE_ID / EASYEDA_SHARED_TAB_ID / LCSC_INVENTORY via process.env as needed.
const ENV_OVERRIDES = {};

const DIR = import.meta.dirname;
const WORK_DIR = path.join(DIR, "pcb_work");
// An explicit net/pad target specification replaces historical count/x_range placement.
const STITCH_CONFIG = process.env.PCB_STITCH_CONFIG
  ? JSON.parse(readFileSync(process.env.PCB_STITCH_CONFIG, "utf8")) : null;

function createMcpClient() {
  const child = spawn(process.execPath, [MCP_ENTRY], {
    stdio: ["pipe", "pipe", "pipe"],
    cwd: path.dirname(MCP_ENTRY),
    env: { ...process.env, ...ENV_OVERRIDES },
  });

  let buf = "";
  let nextId = 1;
  const pending = new Map();

  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject, timer } = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    }
  });

  child.stderr.on("data", (d) => {
    const s = d.toString("utf8").trim();
    if (s) console.error("[mcp-stderr]", s);
  });

  const rpc = (method, params = {}, timeoutMs = 180000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout (${timeoutMs}ms): ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  const notify = (method, params = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  };

  async function init() {
    const res = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "rc4-pcb-setup", version: "0.6.0" },
    });
    notify("notifications/initialized", {});
    return res;
  }

  async function callTool(name, args = {}, timeoutMs = 180000) {
    const res = await rpc("tools/call", { name, arguments: args }, timeoutMs);
    const txt = res?.content?.[0]?.text ?? "";
    if (res?.isError) throw new Error(`Tool ${name} error: ${txt}`);
    try {
      const parsed = JSON.parse(txt);
      if (parsed && typeof parsed === "object" && "error" in parsed && Object.keys(parsed).length === 1) {
        throw new Error(`Tool ${name} returned error: ${parsed.error}`);
      }
      if (parsed && typeof parsed === "object" && "__error" in parsed) {
        throw new Error(`Tool ${name} returned __error: ${parsed.__error}`);
      }
      return parsed;
    } catch (e) {
      if (e.message.startsWith("Tool ")) throw e;
      return txt;
    }
  }

  async function close() {
    try { child.stdin.end(); } catch {}
    await new Promise((r) => setTimeout(r, 300));
    try { child.kill(); } catch {}
  }

  return { init, rpc, callTool, close };
}

function findPcbAndSch(projInfo) {
  let schPageUuid = null;
  let pcbUuid = null;
  for (const item of projInfo?.data || []) {
    if (!pcbUuid && item?.pcb?.uuid) pcbUuid = item.pcb.uuid;
    const pages = item?.schematic?.page || [];
    if (!schPageUuid && pages.length && pages[0]?.uuid) schPageUuid = pages[0].uuid;
  }
  return { schPageUuid, pcbUuid };
}

function computeFixedPose(comp, targetCenterX, targetCenterY, rotDeg = 0) {
  const rad = (rotDeg * Math.PI) / 180;
  const cos = Math.round(Math.cos(rad) * 1e9) / 1e9;
  const sin = Math.round(Math.sin(rad) * 1e9) / 1e9;
  // Recover footprint local bbox offsets around comp origin
  const rOld = (-comp.rot * Math.PI) / 180;
  const cOld = Math.cos(rOld), sOld = Math.sin(rOld);
  const corners = [];
  for (const x of [comp.bbox.minX, comp.bbox.maxX]) {
    for (const y of [comp.bbox.minY, comp.bbox.maxY]) {
      const dx = x - comp.x, dy = y - comp.y;
      const lx = dx * cOld - dy * sOld;
      const ly = dx * sOld + dy * cOld;
      corners.push([lx * cos - ly * sin, lx * sin + ly * cos]);
    }
  }
  const minDx = Math.min(...corners.map((p) => p[0]));
  const maxDx = Math.max(...corners.map((p) => p[0]));
  const minDy = Math.min(...corners.map((p) => p[1]));
  const maxDy = Math.max(...corners.map((p) => p[1]));
  const midDx = (minDx + maxDx) / 2;
  const midDy = (minDy + maxDy) / 2;
  return {
    x: Math.round((targetCenterX - midDx) / 5) * 5,
    y: Math.round((targetCenterY - midDy) / 5) * 5,
    rot: rotDeg,
    w: +(maxDx - minDx).toFixed(1),
    h: +(maxDy - minDy).toFixed(1),
  };
}

async function main() {
  mkdirSync(WORK_DIR, { recursive: true });
  const mcp = createMcpClient();
  try {
    const initRes = await mcp.init();
    console.log("Connected to MCP:", JSON.stringify(initRes?.serverInfo));
    const toolList = await mcp.rpc("tools/list");
    console.log("Total tools:", (toolList?.tools || []).length);

    // 1. Test inventory normalization & lib_inspect_pinout
    const inv22r = await mcp.callTool("inventory_search", { query: "0603 22R", limit: 3 });
    const inv4k7 = await mcp.callTool("inventory_search", { query: "0402 4.7k", limit: 3 });
    console.log("inventory_search('0603 22R'):", inv22r.matched, inv22r.results?.[0]?.lcsc, inv22r.results?.[0]?.model);
    console.log("inventory_search('0402 4.7k'):", inv4k7.matched, inv4k7.results?.[0]?.lcsc, inv4k7.results?.[0]?.desc);

    const ss54 = await mcp.callTool("lib_inspect_pinout", { lcsc: "C5200096" });
    console.log("lib_inspect_pinout(C5200096):", ss54.name, "pins=", ss54.pinCount, "diodeHint=", JSON.stringify(ss54.diodeHint));

    const proj = await mcp.callTool("project_info");
    const { schPageUuid, pcbUuid } = findPcbAndSch(proj);
    console.log(`Project: ${proj.friendlyName} (${proj.uuid}), sch=${schPageUuid}, pcb=${pcbUuid}`);

    // 2. Verify upgraded verbose sch_run_drc
    if (schPageUuid) {
      await mcp.callTool("open_document", { documentUuid: schPageUuid });
      const drc = await mcp.callTool("sch_run_drc", { strict: false, verbose: true });
      console.log("sch_run_drc:", JSON.stringify({
        passed: drc.passed,
        errorCount: drc.errorCount,
        warnCount: drc.warnCount,
        rules: (drc.rules || []).map((r) => `${r.rule}(${r.type}):${r.count}`),
      }));
    }

    // 3. Open PCB and configure 95x65mm 4-layer board, Net Classes, and Diff Pairs
    await mcp.callTool("open_document", { documentUuid: pcbUuid });
    await new Promise((r) => setTimeout(r, 800));

    let setupRes = await mcp.callTool("pcb_setup_board", {
      widthMm: 95,
      heightMm: 65,
      cornerRadiusMm: 2,
      origin: "center",
      layers: 4,
      netClasses: [
        { name: "POWER", nets: ["+12V_RAW", "+12V_VIN", "IGN_12", "+5V_BUCK", "+5V_USB", "+5V_SYS", "+3V3", "+3V3_A", "VCORE", "GND"] },
        { name: "CAN_DIFF", nets: ["CAN0_H", "CAN0_L", "CAN1_H", "CAN1_L", "CAN2_H", "CAN2_L"] },
        { name: "USB_DIFF", nets: ["USB_DP_CON", "USB_DM_CON", "USB_DP", "USB_DM"] },
      ],
      diffPairs: [
        { name: "CAN0", pos: "CAN0_H", neg: "CAN0_L" },
        { name: "CAN1", pos: "CAN1_H", neg: "CAN1_L" },
        { name: "CAN2", pos: "CAN2_H", neg: "CAN2_L" },
        { name: "USB_CON", pos: "USB_DP_CON", neg: "USB_DM_CON" },
        { name: "USB_MCU", pos: "USB_DP", neg: "USB_DM" },
      ],
      ruleName: "RC4-4Layer-DRC",
      diffPairLenToleranceMm: 120,
      save: true,
    });
    console.log("pcb_setup_board (rounded outline):", JSON.stringify({
      copperLayers: setupRes.copperLayers,
      outline: setupRes.outline,
      netClasses: setupRes.netClasses,
      diffPairs: setupRes.diffPairs,
      saved: setupRes.saved,
    }, null, 2));

    // Check DSN export boundary compatibility using in-page Blob text helper (since getDsnFile returns File)
    const dsnCheck = await mcp.callTool("eda_call", {
      namespace: "pcb_ManufactureData",
      method: "getDsnFile",
      args: [],
    }).catch(() => null);
    console.log("Raw getDsnFile via eda_call:", dsnCheck ? "returnedFileObj" : "null");

    // 4. Read board bboxes and generate accurate rectangular 4-layer floorplan.json
    const rb = await mcp.callTool("pcb_flow_read_board", { workDir: WORK_DIR });
    console.log("pcb_flow_read_board:", JSON.stringify(rb));
    const board = JSON.parse(readFileSync(path.join(WORK_DIR, "work", "board.json"), "utf8"));
    const byDes = new Map(board.comps.map((c) => [c.des, c]));

    const j1Info = computeFixedPose(byDes.get("J1"), 1180, 620, 0);
    const j2Info = computeFixedPose(byDes.get("J2"), 1180, -620, 0);
    const j3Info = computeFixedPose(byDes.get("J3"), -1620, 0, 0);
    const u1Info = computeFixedPose(byDes.get("U1"), -350, 0, 0);
    console.log("Computed fixed anchors:", { J1: j1Info, J2: j2Info, J3: j3Info, U1: u1Info });

    const floorplan = {
      board_half_x: 1870,
      board_half_y: 1280,
      edge_margin: 60,
      clearance: 18,
      fixed: {
        J1: { x: j1Info.x, y: j1Info.y, rot: j1Info.rot },
        J2: { x: j2Info.x, y: j2Info.y, rot: j2Info.rot },
        J3: { x: j3Info.x, y: j3Info.y, rot: j3Info.rot },
        U1: { x: u1Info.x, y: u1Info.y, rot: u1Info.rot },
      },
      weights: { hpwl: 1, cross: 120, overlap: 30, viol: 200 },
      t_start: 5000,
      t_end: 2,
      hpwl_skip: ["GND", "+3V3"],
      net_rules: {
        default: { width: 5, clearance: 6.3 },
        GND: { width: 6, clearance: 6.3 },
        "+3V3": { width: 6, clearance: 6.3 },
        "+3V3_A": { width: 6, clearance: 6.3 },
        VCORE: { width: 6, clearance: 6.3 },
        "+5V_USB": { width: 6, clearance: 6.3 },
        "+5V_SYS": { width: 10, clearance: 6.3 },
        IGN_12: { width: 10, clearance: 6.3 },
        "+5V_BUCK": { width: 12, clearance: 6.5 },
        "+12V_RAW": { width: 14, clearance: 6.5 },
        "+12V_VIN": { width: 14, clearance: 6.5 },
      },
      pours: [
        { net: "GND", layers: [15], x0: -1830, x1: 1830, y0: -1240, y1: 1240 },
        { net: "+3V3", layers: [16], x0: -1830, x1: 1830, y0: -1240, y1: 1240 },
      ],
      ...(STITCH_CONFIG ? { stitch: STITCH_CONFIG } : {}),
    };
    writeFileSync(path.join(WORK_DIR, "floorplan.json"), JSON.stringify(floorplan, null, 2), "utf8");

    // 5. SA Placement + Apply + 4-Layer Pours + Stitching Vias + DRC + Snapshot + Save
    const cands = await mcp.callTool("pcb_flow_place_optimize", { workDir: WORK_DIR, seeds: 2, iters: 4000, top: 2 });
    console.log("pcb_flow_place_optimize top:", JSON.stringify(cands));
    const bestSeed = cands[0].seed;

    const applied = await mcp.callTool("pcb_flow_apply_placement", { workDir: WORK_DIR, seed: bestSeed });
    console.log("pcb_flow_apply_placement:", JSON.stringify(applied));

    const pours = await mcp.callTool("pcb_flow_pours", { workDir: WORK_DIR });
    console.log("pcb_flow_pours (Inner1 GND + Inner2 +3V3):", JSON.stringify(pours));

    // Autoroute with the built-in Freerouting 2.6 native CLI (downloaded and verified on first use)
    try {
      const ar = await mcp.callTool("pcb_flow_autoroute", { workDir: WORK_DIR, passes: 25, timeoutSec: 300 }, 330000);
      console.log("pcb_flow_autoroute:", JSON.stringify(ar));
      if (!ar.imported) throw new Error(ar.importBlocked || "The routed session was not imported.");
    } catch (e) {
      console.log("pcb_flow_autoroute check:", e.message);
      throw e;
    }

    if (STITCH_CONFIG) {
      // Route import replaces old vias. Plan against the actual final traces and newly rebuilt planes.
      await mcp.callTool("pcb_flow_rebuild_pours");
      const plan = await mcp.callTool("pcb_flow_stitch", { workDir: WORK_DIR, dryRun: true }, 240000);
      console.log("pcb_flow_stitch plan:", JSON.stringify(plan));
      if (plan.state !== "planned" || !plan.pass) throw new Error("Stitch plan has unresolved targets; nothing was applied.");
      let applied = await mcp.callTool("pcb_flow_stitch", { workDir: WORK_DIR, dryRun: false,
        planPath: plan.planPath, planSha256: plan.planSha256 }, 240000);
      for (let poll = 0; applied.running === true && poll < 12; poll++)
        applied = await mcp.callTool("pcb_flow_stitch", { workDir: WORK_DIR, transactionId: applied.transactionId }, 45000);
      console.log("pcb_flow_stitch execution:", JSON.stringify(applied));
      if (applied.state !== "applied" || !applied.pass)
        throw new Error("Stitching did not complete successfully; retain transaction " + applied.transactionId + " for reconciliation.");
    } else console.log("Stitching skipped: provide PCB_STITCH_CONFIG with actual pad/via targets to enable it.");

    const pcbDrc = await mcp.callTool("pcb_flow_drc");
    console.log("pcb_flow_drc:", JSON.stringify(pcbDrc));

    const snap = await mcp.callTool("pcb_flow_snapshot", { workDir: WORK_DIR, name: "rc4_4layer_setup" });
    console.log("pcb_flow_snapshot:", JSON.stringify(snap));

    const saved = await mcp.callTool("pcb_flow_save");
    console.log("pcb_flow_save:", JSON.stringify(saved));
  } finally {
    await mcp.close();
  }
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
