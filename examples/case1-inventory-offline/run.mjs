#!/usr/bin/env node
/**
 * Case 1: Offline MCP & Inventory-First Selection Verification (zero browser required)
 * Run: node examples/case1-inventory-offline/run.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const ENTRY = path.join(REPO_ROOT, "src", "index.js");
const SAMPLE_INV = path.join(REPO_ROOT, "inventory", "inventory.sample.json");

const child = spawn(process.execPath, [ENTRY], {
  stdio: ["pipe", "pipe", "pipe"],
  cwd: REPO_ROOT,
  env: { ...process.env, LCSC_INVENTORY: SAMPLE_INV },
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
  if (s) console.error("[stderr]", s);
});

const rpc = (method, params = {}, timeoutMs = 15000) =>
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
  assert.equal(r.isError, undefined, `Tool ${name} returned isError`);
  return JSON.parse(r.content[0].text);
};

try {
  const init = await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "case1-test", version: "1.0.0" },
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");
  assert.equal(init.serverInfo.name, "easyeda-all-in-one-mcp");
  const manifest = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(init.serverInfo.version, manifest.version);
  console.log(`[PASS] initialize: ${init.serverInfo.name} v${init.serverInfo.version}`);

  const { tools } = await rpc("tools/list");
  const names = new Set(tools.map((t) => t.name));
  for (const required of [
    "pcb_setup_board", "sch_update_to_pcb", "sch_wire_batch", "sch_wire_batch_status",
    "sch_run_drc", "sch_save", "lib_inspect_pinout",
    "inventory_check", "inventory_search", "inventory_check_bom", "inventory_sync",
    "inventory_status", "inventory_refresh_from_chrome", "inventory_import_snapshot",
    "pcb_flow_read_board", "pcb_flow_place_optimize", "pcb_flow_autoroute", "pcb_flow_pours",
    "pcb_export_fab", "pcb_export_ibom", "pcb_order_jlc",
  ]) {
    assert.ok(names.has(required), `Missing required tool: ${required}`);
  }
  assert.ok(tools.length >= 62, `Expected >= 62 tools, got ${tools.length}`);
  console.log(`[PASS] tools/list: ${tools.length} tools verified`);

  const chk = await callTool("inventory_check", { lcsc: "C2765186" });
  assert.equal(chk.owned, true);
  assert.equal(chk.owned_qty, 20);
  console.log(`[PASS] inventory_check(C2765186): owned_qty=${chk.owned_qty}, boxes=${chk.boxes.join(",")}`);

  // Unit-normalized searches: R vs Ohm, 4.7k vs 4.7kOhm, 0.1uF vs 100nF
  const s1 = await callTool("inventory_search", { query: "0603 22R" });
  assert.ok(s1.matched >= 1 && s1.results[0].lcsc === "C22356629");
  const s2 = await callTool("inventory_search", { query: "0402 4.7k" });
  assert.ok(s2.matched >= 1 && s2.results[0].lcsc === "C25900");
  const s3 = await callTool("inventory_search", { query: "0603 0.1uF" });
  assert.ok(s3.matched >= 1 && s3.results[0].lcsc === "C6119867");
  console.log("[PASS] inventory_search unit normalization: 22R->C22356629, 4.7k->C25900, 0.1uF->C6119867");

  const bom = await callTool("inventory_check_bom", {
    lcscList: ["C2765186", "C25900", "C52676007", "C730156"],
  });
  assert.equal(bom.total, 4);
  assert.equal(bom.owned, 3);
  assert.equal(bom.not_owned, 1);
  console.log(`[PASS] inventory_check_bom: total=${bom.total}, owned=${bom.owned}, not_owned=${bom.not_owned}`);

  console.log("CASE 1 ALL PASSED.");
} finally {
  try { child.stdin.end(); } catch {}
  child.kill();
}
