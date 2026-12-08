#!/usr/bin/env node
/**
 * Case 3: Minimal USB-C 5V + LED Board (Fast Live End-to-End Verification in EasyEDA Pro)
 * Requires either:
 *   - Chrome launched with --remote-debugging-port=9222 and https://pro.lceda.cn/editor open, OR
 *   - Env vars EASYEDA_CHROME_TABS_MCP, EASYEDA_PROFILE_ID, EASYEDA_SHARED_TAB_ID set.
 * Run: node examples/case3-minimal-usbc-led/run.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const ENTRY = path.join(REPO_ROOT, "src", "index.js");

const child = spawn(process.execPath, [ENTRY], {
  stdio: ["pipe", "pipe", "pipe"],
  cwd: REPO_ROOT,
  env: { ...process.env },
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

const rpc = (method, params = {}, timeoutMs = 90000) =>
  new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timeout: ${method}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });

const callTool = async (name, args = {}) => {
  const r = await rpc("tools/call", { name, arguments: args });
  assert.equal(r.isError, undefined, `Tool ${name} error: ${r?.content?.[0]?.text}`);
  const t = r.content[0].text;
  // some tools pass a plain string through, e.g. open_document returns "<doc>@<project>" on EasyEDA Pro 4.1.126
  try { return JSON.parse(t); } catch { return t; }
};

const dirVec = (rot) => ({ 0: [1, 0], 90: [0, 1], 180: [-1, 0], 270: [0, -1] }[Number(rot)] || [1, 0]);

try {
  await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "case3-usbc-led", version: "1.0.0" },
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");

  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 12);
  const created = await callTool("project_create", {
    friendlyName: `MCP-Demo-USBC-LED-${stamp}`,
    name: `mcp-demo-usbc-led-${stamp}`,
    description: "Minimal USB-C 5V + LED verification board created via easyeda-all-in-one-mcp",
  });
  const schUuid = created.current.data[0].schematic.page[0].uuid;
  const pcbUuid = created.current.data[0].pcb.uuid;
  await callTool("open_document", { documentUuid: schUuid });

  // Inspect LED polarity automatically via lib_inspect_pinout
  const ledInfo = await callTool("lib_inspect_pinout", { lcsc: "C52676007" });
  // C52676007's symbol has pins named "+" (2) and "-" (1): the hint must come back, not be papered over with defaults
  assert.ok(ledInfo.diodeHint, "lib_inspect_pinout(C52676007) returned no diodeHint");
  assert.equal(ledInfo.diodeHint.anodePin, "2", `anodePin: expected "2", got ${ledInfo.diodeHint.anodePin}`);
  assert.equal(ledInfo.diodeHint.cathodePin, "1", `cathodePin: expected "1", got ${ledInfo.diodeHint.cathodePin}`);
  console.log("[PASS] lib_inspect_pinout(C52676007):", ledInfo.name, "diodeHint=", JSON.stringify(ledInfo.diodeHint));

  const specs = [
    { ref: "J1", lcsc: "C2765186", x: 0, y: 0, pins: { A1B12: "GND", B1A12: "GND", 13: "GND", 14: "GND", A4B9: "+5V", B4A9: "+5V", A5: "CC1", B5: "CC2" } },
    { ref: "R1", lcsc: "C25900", x: 400, y: 120, pins: { 1: "CC1", 2: "GND" } },
    { ref: "R2", lcsc: "C25900", x: 400, y: 0, pins: { 1: "CC2", 2: "GND" } },
    { ref: "R3", lcsc: "C22104", x: 400, y: -120, pins: { 1: "+5V", 2: "LED_A" } },
    { ref: "D1", lcsc: "C52676007", x: 650, y: -120, pins: { [ledInfo.diodeHint.anodePin]: "LED_A", [ledInfo.diodeHint.cathodePin]: "GND" } },
  ];

  for (const s of specs) {
    await callTool("sch_place_component", { lcsc: s.lcsc, x: s.x, y: s.y, designator: s.ref });
  }
  const placed = await callTool("sch_get_components", { withPins: true });
  const byRef = new Map(placed.map((c) => [c.designator, c]));

  const batchItems = [];
  for (const s of specs) {
    const comp = byRef.get(s.ref);
    const pmap = new Map(comp.pins.map((p) => [String(p.num), p]));
    let toggle = 0;
    for (const [pnum, net] of Object.entries(s.pins)) {
      const p = pmap.get(pnum);
      const [dx, dy] = dirVec(p.rot);
      const len = s.ref === "J1" ? (toggle++ % 2 === 0 ? 35 : 95) : 30;
      batchItems.push({ px: p.x, py: p.y, ex: Math.round((p.x + dx * len) * 100) / 100, ey: Math.round((p.y + dy * len) * 100) / 100, net });
    }
  }
  const wired = await callTool("sch_wire_batch", { items: batchItems });
  assert.equal(wired.errors.length, 0);
  console.log(`[PASS] sch_wire_batch: created=${wired.created}`);

  const nl = await callTool("sch_build_netlist", { includePins: true });
  assert.equal(nl.summary.localNets, 0);
  assert.ok(nl.nets["+5V"].includes("J1.A4B9") && nl.nets["+5V"].includes("R3.1"));
  console.log(`[PASS] sch_build_netlist: nets=${nl.summary.nets}, wires=${nl.summary.wires}`);

  const drc = await callTool("sch_run_drc", { strict: false, verbose: true });
  assert.equal(drc.errorCount, 0);
  console.log(`[PASS] sch_run_drc: errorCount=${drc.errorCount}, warnCount=${drc.warnCount}`);

  const pcbUpd = await callTool("sch_update_to_pcb", { autoConfirm: true });
  assert.equal(pcbUpd.pcbComps, 5);
  console.log(`[PASS] sch_update_to_pcb: comps=${pcbUpd.pcbComps}, pads=${pcbUpd.totalPads}, nets=${pcbUpd.nets}`);

  await callTool("open_document", { documentUuid: pcbUuid });
  const setup = await callTool("pcb_setup_board", {
    widthMm: 30,
    heightMm: 20,
    cornerRadiusMm: 2,
    origin: "center",
    layers: 2,
    save: true,
  });
  assert.equal(setup.copperLayers, 2);
  console.log(`[PASS] pcb_setup_board: 30x20mm 2-layer saved=${setup.saved}`);
  console.log("CASE 3 ALL PASSED.");
} finally {
  // Close stdin and let the server exit on its own: it detaches the shared EasyEDA tab on stdin end. Killing it
  // straight away (TerminateProcess on Windows) skips that, and the tab stays locked for EASYEDA_ATTACH_TTL (600 s).
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try { child.stdin.end(); } catch {}
  const t = setTimeout(() => child.kill(), 5000);
  await exited;
  clearTimeout(t);
}
