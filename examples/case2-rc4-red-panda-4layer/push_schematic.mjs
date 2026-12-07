#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const MCP_ENTRY = path.join(REPO_ROOT, "src", "index.js");
// Pass EASYEDA_CHROME_TABS_MCP / EASYEDA_PROFILE_ID / EASYEDA_SHARED_TAB_ID / LCSC_INVENTORY via process.env as needed.
const ENV_OVERRIDES = {};

const DIR = import.meta.dirname;
const REPORT_OUT = path.join(DIR, ".lceda_build_report.json");

// Inventory-first BOM (matches LCSC owned inventory + verified EasyEDA LCSC IDs)
const PARTS_SPEC = [
  // ---- Block 1: MCU Core (centered around x=0, y=0) ----
  { ref: "U1", lcsc: "C730156", label: "STM32H725ZGT6", x: 0, y: 0, rot: 0,
    pins: {
      1: "LED_B", 2: "LED_G", 3: "LED_R",
      6: "GND", 7: "+3V3", 8: "+3V3",
      12: "GND", 13: "+3V3", 14: "GND", 15: "VLX_SMPS", 16: "+3V3", 17: "VCORE",
      18: "GND", 19: "+3V3",
      21: "GND", 22: "GND", 23: "GND", 24: "GND", // PF7-PF10 -> GND (Red Panda HW_TYPE)
      25: "HSE_IN", 26: "HSE_OUT", 27: "NRST",
      32: "+3V3", 33: "GND", 34: "GND", 35: "+3V3_A", 36: "+3V3_A",
      38: "HARNESS_SBU2", 41: "GND", 42: "+3V3",
      47: "HARNESS_SBU1", 52: "VOLT_S",
      55: "GND", 56: "+3V3",
      68: "VCORE", 69: "GND", 70: "+3V3", 71: "+3V3",
      79: "+3V3", 80: "GND", 89: "GND",
      90: "+5V_SYS", 91: "VDD33USB_CAP", 92: "+3V3",
      100: "USB_DM", 101: "USB_DP", 102: "SWDIO", 103: "VCORE", 104: "GND", 105: "+3V3", 106: "+3V3",
      107: "SWCLK", 109: "RELAY_SBU1", 110: "RELAY_SBU2",
      118: "GND", 119: "+3V3",
      121: "CAN3_STB", 122: "CAN3_RX", 123: "CAN3_TX", 124: "CAN1_STB",
      128: "GND", 129: "+3V3", 130: "CAN2_STB",
      132: "CAN2_RX", 133: "CAN2_TX", 135: "BOOT0", 136: "CAN1_RX", 137: "CAN1_TX",
      140: "VCORE", 141: "GND", 142: "+3V3", 143: "+3V3", 144: "+3V3",
    }
  },
  // SMPS inductor L1 & core caps C1-C6 (L1 horizontal, C2/C3/C4 vertical side-by-side!)
  { ref: "L1", lcsc: "C19734", label: "2.2uH", x: -450, y: 260, pins: { 1: "VLX_SMPS", 2: "VCORE" } },
  { ref: "C1", lcsc: "C7467048", label: "1uF", x: 450, y: -260, pins: { 1: "VDD33USB_CAP", 2: "GND" } },
  { ref: "C2", lcsc: "C380322", label: "2.2uF", x: -580, y: 120, pins: { 1: "VCORE", 2: "GND" } },
  { ref: "C3", lcsc: "C380322", label: "2.2uF", x: -480, y: 120, pins: { 1: "VCORE", 2: "GND" } },
  { ref: "C4", lcsc: "C380322", label: "2.2uF", x: -380, y: 120, pins: { 1: "VCORE", 2: "GND" } },
  { ref: "C5", lcsc: "C6119815", label: "10uF", x: -450, y: -40, pins: { 1: "VCORE", 2: "GND" } },
  { ref: "C6", lcsc: "C6119855", label: "4.7uF", x: -450, y: -140, pins: { 1: "+3V3", 2: "GND" } },

  // ---- Block 2: Decoupling, Crystal, Reset/Boot, SWD, Status LEDs (left side x=-1600..-700) ----
  ...Array.from({ length: 10 }, (_, i) => ({
    ref: `C${7 + i}`, lcsc: "C6119867", label: "100nF",
    x: -1450 + (i % 5) * 180, y: 420 - Math.floor(i / 5) * 90,
    pins: { 1: "+3V3", 2: "GND" },
  })),
  { ref: "C17", lcsc: "C6119855", label: "4.7uF", x: -1450, y: 240, pins: { 1: "+3V3", 2: "GND" } },
  { ref: "FB1", lcsc: "C1017", label: "600R@100MHz", x: -1200, y: 240, pins: { 1: "+3V3", 2: "+3V3_A" } },
  { ref: "C18", lcsc: "C6119867", label: "100nF", x: -950, y: 240, pins: { 1: "+3V3_A", 2: "GND" } },

  // 25 MHz crystal Y1 + 22pF load caps
  { ref: "Y1", lcsc: "C5128508", label: "25MHz", x: -1350, y: 60, pins: { 1: "HSE_IN", 2: "GND", 3: "HSE_OUT", 4: "GND" } },
  { ref: "C19", lcsc: "C18220911", label: "22pF", x: -1350, y: -50, pins: { 1: "HSE_IN", 2: "GND" } },
  { ref: "C20", lcsc: "C18220911", label: "22pF", x: -1150, y: -50, pins: { 1: "HSE_OUT", 2: "GND" } },

  // Reset & Boot0
  { ref: "R1", lcsc: "C2906995", label: "15k", x: -1450, y: -190, pins: { 1: "+3V3", 2: "NRST" } },
  { ref: "C21", lcsc: "C6119867", label: "100nF", x: -1250, y: -190, pins: { 1: "NRST", 2: "GND" } },
  { ref: "SW2", lcsc: "C2888427", label: "RESET", x: -1050, y: -190, pins: { 1: "NRST", 2: "NRST", 3: "GND", 4: "GND" } },
  { ref: "R2", lcsc: "C2906995", label: "15k", x: -1450, y: -300, pins: { 1: "BOOT0", 2: "GND" } },
  { ref: "SW1", lcsc: "C2888427", label: "BOOT0", x: -1050, y: -300, pins: { 1: "+3V3", 2: "+3V3", 3: "BOOT0", 4: "BOOT0" } },

  // SWD 4P Header
  { ref: "J4", lcsc: "C2691448", label: "SWD_4P", x: -1450, y: -430, pins: { 1: "+3V3", 2: "SWDIO", 3: "SWCLK", 4: "GND" } },

  // 3x Owned 0603 Status LEDs (active-LOW cathode=1 -> LED_x, anode=2 -> LED_x_A -> R3/R4/R5 330R -> +3V3)
  { ref: "D1", lcsc: "C52676007", label: "LED_RED", x: -1100, y: -430, pins: { 1: "LED_R", 2: "LED_R_A" } },
  { ref: "R3", lcsc: "C22104", label: "330R", x: -900, y: -430, pins: { 1: "LED_R_A", 2: "+3V3" } },
  { ref: "D2", lcsc: "C52676007", label: "LED_GRN", x: -1100, y: -510, pins: { 1: "LED_G", 2: "LED_G_A" } },
  { ref: "R4", lcsc: "C22104", label: "330R", x: -900, y: -510, pins: { 1: "LED_G_A", 2: "+3V3" } },
  { ref: "D3", lcsc: "C52676007", label: "LED_BLU", x: -1100, y: -590, pins: { 1: "LED_B", 2: "LED_B_A" } },
  { ref: "R5", lcsc: "C22104", label: "330R", x: -900, y: -590, pins: { 1: "LED_B_A", 2: "+3V3" } },

  // ---- Block 3: Automotive Power + USB-C (top right x=750..1650, y=200..650) ----
  { ref: "D4", lcsc: "C266686", label: "SMF16A", x: 750, y: 580, pins: { 1: "+12V_RAW", 2: "GND" } },
  { ref: "D5", lcsc: "C5200096", label: "SS54", x: 960, y: 580, pins: { 2: "+12V_RAW", 1: "+12V_VIN" } },
  { ref: "C22", lcsc: "C6119815", label: "10uF/25V", x: 1150, y: 580, pins: { 1: "+12V_VIN", 2: "GND" } },
  { ref: "U7", lcsc: "C41361052", label: "K7805M-1000R3", x: 1380, y: 580, pins: { 1: "+12V_VIN", 2: "GND", 3: "+5V_BUCK" } },
  { ref: "C24", lcsc: "C6119868", label: "22uF", x: 1600, y: 580, pins: { 1: "+5V_BUCK", 2: "GND" } },
  { ref: "D6", lcsc: "C5200096", label: "SS54", x: 750, y: 440, pins: { 2: "+5V_BUCK", 1: "+5V_SYS" } },
  { ref: "D7", lcsc: "C5200096", label: "SS54", x: 960, y: 440, pins: { 2: "+5V_USB", 1: "+5V_SYS" } },
  { ref: "C26", lcsc: "C6119867", label: "100nF", x: 1150, y: 440, pins: { 1: "+5V_SYS", 2: "GND" } },
  { ref: "U8", lcsc: "C351784", label: "AMS1117-3.3", x: 1380, y: 440, pins: { 1: "GND", 2: "+3V3", 3: "+5V_SYS", 4: "+3V3" } },
  { ref: "C25", lcsc: "C6119815", label: "10uF", x: 1600, y: 440, pins: { 1: "+3V3", 2: "GND" } },

  // Battery ADC divider 11:1 (100k / 10k)
  { ref: "R8", lcsc: "C25803", label: "100k", x: 750, y: 310, pins: { 1: "+12V_VIN", 2: "VOLT_S" } },
  { ref: "R9", lcsc: "C25804", label: "10k", x: 950, y: 310, pins: { 1: "VOLT_S", 2: "GND" } },

  // USB-C 16P + CC Rd (4.7k owned) + Shunt ESD U9 (C19170931) + 22R series R12/R13
  { ref: "J3", lcsc: "C2765186", label: "TYPE-C-16P", x: 800, y: 80,
    pins: {
      A1B12: "GND", B1A12: "GND", 13: "GND", 14: "GND",
      A4B9: "+5V_USB", B4A9: "+5V_USB",
      A5: "USBC_CC1", B5: "USBC_CC2",
      A6: "USB_DP_CON", B6: "USB_DP_CON",
      A7: "USB_DM_CON", B7: "USB_DM_CON",
      // A8/B8 SBU left unconnected at USB-C; onboard SBU1/2 directly sense RC4 ignition/orientation
    }
  },
  { ref: "R10", lcsc: "C25900", label: "4.7k", x: 1120, y: 160, pins: { 1: "USBC_CC1", 2: "GND" } },
  { ref: "R11", lcsc: "C25900", label: "4.7k", x: 1320, y: 160, pins: { 1: "USBC_CC2", 2: "GND" } },
  { ref: "U9", lcsc: "C19170931", label: "USBLC6-4SC6Y-ES", x: 1120, y: 30,
    pins: { 1: "USB_DP_CON", 2: "GND", 3: "USB_DM_CON", 4: "USBC_CC1", 5: "+5V_USB", 6: "USBC_CC2" }
  },
  { ref: "R12", lcsc: "C22356629", label: "22R", x: 1420, y: 60, pins: { 1: "USB_DP_CON", 2: "USB_DP" } },
  { ref: "R13", lcsc: "C22356629", label: "22R", x: 1420, y: -20, pins: { 1: "USB_DM_CON", 2: "USB_DM" } },

  // ---- Block 4: 3x CAN-FD Transceivers + PESD1CAN + Decoupling (bottom center x=700..1550, y=-220..-620) ----
  // Bus 0: Car side F-CAN A
  { ref: "U2", lcsc: "C1852061", label: "TCAN1044VDRQ1", x: 900, y: -240,
    pins: { 1: "CAN1_TX", 2: "GND", 3: "+5V_SYS", 4: "CAN1_RX", 5: "+3V3", 6: "CAN0_L", 7: "CAN0_H", 8: "CAN1_STB" }
  },
  { ref: "R14", lcsc: "C2906995", label: "15k", x: 680, y: -200, pins: { 1: "+3V3", 2: "CAN1_STB" } },
  { ref: "C27", lcsc: "C6119867", label: "100nF", x: 680, y: -270, pins: { 1: "+5V_SYS", 2: "GND" } },
  { ref: "C28", lcsc: "C6119867", label: "100nF", x: 1140, y: -200, pins: { 1: "+3V3", 2: "GND" } },
  { ref: "D8", lcsc: "C143073", label: "PESD1CAN", x: 1360, y: -240, pins: { 1: "CAN0_H", 2: "CAN0_L", 3: "GND" } },

  // Bus 2: Camera side F-CAN A
  { ref: "U3", lcsc: "C1852061", label: "TCAN1044VDRQ1", x: 900, y: -440,
    pins: { 1: "CAN2_TX", 2: "GND", 3: "+5V_SYS", 4: "CAN2_RX", 5: "+3V3", 6: "CAN2_L", 7: "CAN2_H", 8: "CAN2_STB" }
  },
  { ref: "R15", lcsc: "C2906995", label: "15k", x: 680, y: -400, pins: { 1: "+3V3", 2: "CAN2_STB" } },
  { ref: "C29", lcsc: "C6119867", label: "100nF", x: 680, y: -470, pins: { 1: "+5V_SYS", 2: "GND" } },
  { ref: "C30", lcsc: "C6119867", label: "100nF", x: 1140, y: -400, pins: { 1: "+3V3", 2: "GND" } },
  { ref: "D9", lcsc: "C143073", label: "PESD1CAN", x: 1360, y: -440, pins: { 1: "CAN2_H", 2: "CAN2_L", 3: "GND" } },

  // Bus 1: Radar ACC-CAN
  { ref: "U4", lcsc: "C1852061", label: "TCAN1044VDRQ1", x: 900, y: -640,
    pins: { 1: "CAN3_TX", 2: "GND", 3: "+5V_SYS", 4: "CAN3_RX", 5: "+3V3", 6: "CAN1_L", 7: "CAN1_H", 8: "CAN3_STB" }
  },
  { ref: "R16", lcsc: "C2906995", label: "15k", x: 680, y: -600, pins: { 1: "+3V3", 2: "CAN3_STB" } },
  { ref: "C31", lcsc: "C6119867", label: "100nF", x: 680, y: -670, pins: { 1: "+5V_SYS", 2: "GND" } },
  { ref: "C32", lcsc: "C6119867", label: "100nF", x: 1140, y: -600, pins: { 1: "+3V3", 2: "GND" } },
  { ref: "D10", lcsc: "C143073", label: "PESD1CAN", x: 1360, y: -640, pins: { 1: "CAN1_H", 2: "CAN1_L", 3: "GND" } },

  // ---- Block 5: DG419 Fail-Safe Solid-State Intercept & SBU/IGN Logic (x=1900..2550, y=550..-550) ----
  { ref: "U5", lcsc: "C2673265", label: "DG419LEDY-T1-GE4", x: 2050, y: 520,
    pins: { 1: "CAN2_H", 2: "CAN0_H", 3: "GND", 4: "+12V_VIN", 5: "+3V3", 6: "DG419_EN", 7: "GND", 8: "CAN2_H_TERM" }
  },
  { ref: "U6", lcsc: "C2673265", label: "DG419LEDY-T1-GE4", x: 2050, y: 320,
    pins: { 1: "CAN0_L", 2: "CAN2_L", 3: "GND", 4: "+12V_VIN", 5: "+3V3", 6: "DG419_EN", 7: "GND", 8: "CAN0_L_TERM" }
  },
  { ref: "R17", lcsc: "C42396628", label: "120R", x: 2420, y: 560, pins: { 1: "CAN2_H_TERM", 2: "CAN2_L" } },
  { ref: "R18", lcsc: "C42396628", label: "120R", x: 2420, y: 480, pins: { 1: "CAN2_H_TERM", 2: "CAN2_L" } },
  { ref: "R19", lcsc: "C42396628", label: "120R_DNP", x: 2420, y: 320, pins: { 1: "CAN0_L_TERM", 2: "CAN0_H" } },

  // SBU & Relay Control
  { ref: "R20", lcsc: "C2933152", label: "160R", x: 1950, y: 120, pins: { 1: "HARNESS_SBU2", 2: "GND" } },
  { ref: "R21", lcsc: "C2906995", label: "15k", x: 2150, y: 120, pins: { 1: "+3V3", 2: "RELAY_SBU1" } },
  { ref: "R22", lcsc: "C2906995", label: "15k", x: 1950, y: -10, pins: { 1: "+3V3", 2: "RELAY_SBU2" } },
  { ref: "Q2", lcsc: "C5296722", label: "AO3401", x: 2160, y: -10, pins: { 1: "RELAY_SBU2", 2: "+3V3", 3: "DG419_EN" } },
  { ref: "R23", lcsc: "C2933152", label: "160R", x: 2400, y: -10, pins: { 1: "DG419_EN", 2: "GND" } },

  // Ignition Sense (15k / 4.7k -> 3.4V gate @14.4V) -> Q1 (AO3400) -> 1k -> HARNESS_SBU1
  { ref: "R24", lcsc: "C2906995", label: "15k", x: 1950, y: -210, pins: { 1: "IGN_12", 2: "IGN_GATE" } },
  { ref: "R25", lcsc: "C25900", label: "4.7k", x: 1950, y: -310, pins: { 1: "IGN_GATE", 2: "GND" } },
  { ref: "Q1", lcsc: "C5296723", label: "AO3400", x: 2160, y: -230, pins: { 1: "IGN_GATE", 2: "GND", 3: "IGN_PULL_D" } },
  { ref: "R26", lcsc: "C2907113", label: "1k", x: 2400, y: -230, pins: { 1: "IGN_PULL_D", 2: "HARNESS_SBU1" } },
  { ref: "D11", lcsc: "C5200096", label: "SS54", x: 2160, y: -410, pins: { 2: "IGN_12", 1: "+12V_RAW" } },

  // ---- Block 6: Honda Nidec 20P Car & Camera Connectors (far right x=3100, y=320 & -180) ----
  { ref: "J1", lcsc: "C570496", label: "MX34020NF1_TO_CAR", x: 3100, y: 320,
    pins: {
      2: "CAN0_H", 13: "CAN0_L",
      7: "CAN1_H", 18: "CAN1_L",
      4: "PT_FCAND_H", 15: "PT_FCAND_L",
      8: "PT_LDW_SW", 11: "PT_LDW_IND",
      10: "+12V_RAW", 14: "GND", 19: "IGN_12",
    }
  },
  { ref: "J2", lcsc: "C570496", label: "MX34020NF1_TO_CAM", x: 3100, y: -180,
    pins: {
      2: "CAN2_H", 13: "CAN2_L",
      7: "CAN1_H", 18: "CAN1_L",
      4: "PT_FCAND_H", 15: "PT_FCAND_L",
      8: "PT_LDW_SW", 11: "PT_LDW_IND",
      10: "+12V_RAW", 14: "GND", 19: "IGN_12",
    }
  },
];

const POWER_RAILS = new Set([
  "+12V_RAW", "+12V_VIN", "IGN_12", "+5V_BUCK", "+5V_USB", "+5V_SYS", "+3V3", "+3V3_A", "VCORE"
]);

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

  const rpc = (method, params = {}, timeoutMs = 120000) =>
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
      clientInfo: { name: "rc4-push", version: "0.2.0" },
    });
    notify("notifications/initialized", {});
    return res;
  }

  async function callTool(name, args = {}, timeoutMs = 120000) {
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

function findDocs(projInfo) {
  let schPageUuid = null;
  let pcbUuid = null;
  for (const item of projInfo?.data || []) {
    if (!pcbUuid && item?.pcb?.uuid) pcbUuid = item.pcb.uuid;
    const pages = item?.schematic?.page || [];
    if (!schPageUuid && pages.length && pages[0]?.uuid) schPageUuid = pages[0].uuid;
  }
  return { schPageUuid, pcbUuid };
}

async function openTargetProject(mcp) {
  let info = null;
  try {
    info = await mcp.callTool("project_info");
  } catch (e) {
    console.log("project_info note:", e.message);
  }
  const targetFriendly = "RC4-Red-Panda-AIO";
  if (info && info.friendlyName === targetFriendly && findDocs(info).schPageUuid) {
    console.log(`Reusing active project ${info.uuid} (${info.friendlyName})`);
  } else {
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 12);
    let created;
    try {
      created = await mcp.callTool("project_create", {
        friendlyName: targetFriendly,
        name: "rc4-red-panda-aio",
        description: "2022 Honda Odyssey RC4 Nidec 20P + Red Panda All-in-One (Inventory-Optimized)",
      });
    } catch (e) {
      console.log("project_create first attempt note:", e.message);
      created = await mcp.callTool("project_create", {
        friendlyName: `${targetFriendly}-${stamp}`,
        name: `rc4-red-panda-aio-${stamp}`,
        description: "2022 Honda Odyssey RC4 Nidec 20P + Red Panda All-in-One (Inventory-Optimized)",
      });
    }
    info = created?.current || (await mcp.callTool("project_info"));
  }
  const { schPageUuid, pcbUuid } = findDocs(info);
  if (!schPageUuid) throw new Error("Missing schematic page UUID in " + JSON.stringify(info));
  await mcp.callTool("open_document", { documentUuid: schPageUuid });
  await new Promise((r) => setTimeout(r, 800));
  return { info, schPageUuid, pcbUuid };
}

async function clearActiveSchematic(mcp) {
  const existingComps = await mcp.callTool("eda_call", {
    namespace: "sch_PrimitiveComponent",
    method: "getAll",
    args: [],
  });
  const compsArr = Array.isArray(existingComps?.result) ? existingComps.result : [];
  for (const c of compsArr) {
    if (c?.primitiveId) await mcp.callTool("sch_delete", { primitiveId: c.primitiveId, kind: "component" });
  }
  const existingWires = await mcp.callTool("eda_call", {
    namespace: "sch_PrimitiveWire",
    method: "getAll",
    args: [],
  });
  const wiresArr = Array.isArray(existingWires?.result) ? existingWires.result : [];
  for (const w of wiresArr) {
    if (w?.primitiveId) await mcp.callTool("sch_delete", { primitiveId: w.primitiveId, kind: "wire" });
  }
  console.log(`Cleared existing schematic primitives: ${compsArr.length} comps/flags, ${wiresArr.length} wires`);
}

function pinDirectionVector(pin) {
  switch (Number(pin.rot)) {
    case 0: return [1, 0];
    case 90: return [0, 1];
    case 180: return [-1, 0];
    case 270: return [0, -1];
    default: return [1, 0];
  }
}

async function runBuildAndVerify(mcp) {
  const uniqueLcsc = [...new Set(PARTS_SPEC.map((p) => p.lcsc))];
  const bomCheck = await mcp.callTool("inventory_check_bom", { lcscList: uniqueLcsc });
  console.log(`Inventory check across ${uniqueLcsc.length} unique LCSC IDs: owned=${bomCheck.owned}, buy=${bomCheck.not_owned}`);

  const { info, schPageUuid, pcbUuid } = await openTargetProject(mcp);
  await clearActiveSchematic(mcp);

  // 1. Place all components
  console.log(`Placing ${PARTS_SPEC.length} components...`);
  const specByRef = new Map();
  for (const spec of PARTS_SPEC) {
    specByRef.set(spec.ref, spec);
    const placed = await mcp.callTool("sch_place_component", {
      lcsc: spec.lcsc,
      x: spec.x,
      y: spec.y,
      designator: spec.ref,
      rotation: spec.rot || 0,
    });
    // Set clean human-readable value/name (READ-MERGE-WRITE preserves supplierId!)
    if (spec.label && placed?.primitiveId) {
      await mcp.callTool("sch_modify_component", {
        primitiveId: placed.primitiveId,
        props: { name: spec.label },
      });
    }
  }
  console.log("All components placed & labeled.");

  // 2. Read back actual pins and plan collision-free stubs
  const placedComps = await mcp.callTool("sch_get_components", { withPins: true });
  const compByRef = new Map();
  for (const c of placedComps) compByRef.set(c.designator, c);

  const wireOps = []; // { ref, pinNum, line: [px,py,ex,ey], net }
  const roundCoord = (v) => Math.round(v * 100) / 100;
  const ptKey = (x, y) => `${roundCoord(x)},${roundCoord(y)}`;
  const occupiedSegPts = new Map(); // sample points every 5 units -> label (prevents segment overlaps too!)
  const sampleSegKeys = (x1, y1, x2, y2, skipStart = true) => {
    const keys = [];
    const steps = Math.max(1, Math.round(Math.hypot(x2 - x1, y2 - y1) / 5));
    for (let s = skipStart ? 1 : 0; s <= steps; s++) {
      const sx = x1 + ((x2 - x1) * s) / steps;
      const sy = y1 + ((y2 - y1) * s) / steps;
      keys.push(ptKey(sx, sy));
    }
    return keys;
  };

  // Register all component pin coordinates as occupied so stubs never touch another pin!
  for (const c of placedComps) {
    for (const p of c.pins || []) {
      occupiedSegPts.set(ptKey(p.x, p.y), `PIN:${c.designator}.${p.num}`);
    }
  }

  for (const spec of PARTS_SPEC) {
    const comp = compByRef.get(spec.ref);
    if (!comp) throw new Error(`Placed component missing: ${spec.ref}`);
    const pinMap = new Map((comp.pins || []).map((p) => [String(p.num), p]));
    let stubToggle = 0;
    for (const [pnum, net] of Object.entries(spec.pins)) {
      const pin = pinMap.get(String(pnum));
      if (!pin) {
        throw new Error(`Pin ${spec.ref}.${pnum} not found in EasyEDA symbol (${comp.subPartName})`);
      }
      const [dx, dy] = pinDirectionVector(pin);
      const baseLen = ["U1", "J1", "J2", "J3"].includes(spec.ref) ? (stubToggle++ % 2 === 0 ? 35 : 95) : 25;
      let chosen = null;
      for (const tryLen of [baseLen, 15, 20, 45, 65]) {
        const ex = roundCoord(pin.x + dx * tryLen);
        const ey = roundCoord(pin.y + dy * tryLen);
        const segKeys = sampleSegKeys(pin.x, pin.y, ex, ey, true);
        if (segKeys.every((k) => !occupiedSegPts.has(k))) {
          chosen = { ex, ey, segKeys };
          break;
        }
      }
      if (!chosen) {
        throw new Error(`Segment collision for every candidate stub on ${spec.ref}.${pnum} (${net}) at (${pin.x},${pin.y})`);
      }
      for (const k of chosen.segKeys) occupiedSegPts.set(k, `${spec.ref}.${pnum}:${net}`);
      wireOps.push({ ref: spec.ref, pnum, net, px: pin.x, py: pin.y, ex: chosen.ex, ey: chosen.ey });
    }
  }
  console.log(`Planned ${wireOps.length} collision-free wire stubs & net attachments.`);

  // 3. Create wires + net flags / net ports
  for (let i = 0; i < wireOps.length; i++) {
    const op = wireOps[i];
    await mcp.callTool("sch_create_wire", { line: [op.px, op.py, op.ex, op.ey], net: op.net });
    if (op.net === "GND") {
      await mcp.callTool("sch_create_net_flag", { type: "Ground", net: "GND", x: op.ex, y: op.ey });
    } else if (POWER_RAILS.has(op.net)) {
      await mcp.callTool("sch_create_net_flag", { type: "Power", net: op.net, x: op.ex, y: op.ey });
    } else {
      await mcp.callTool("sch_create_net_port", { direction: "BI", net: op.net, x: op.ex, y: op.ey });
    }
    if ((i + 1) % 50 === 0 || i + 1 === wireOps.length) {
      console.log(`  Wired ${i + 1}/${wireOps.length}...`);
    }
  }

  // Save schematic
  let schSave = null;
  try {
    schSave = await mcp.callTool("eda_call", { namespace: "sch_Document", method: "save", args: [] });
  } catch (e) {
    schSave = { error: e.message };
  }
  console.log("Schematic save:", JSON.stringify(schSave));

  // 4. Verify reconstructed netlist
  const netlist = await mcp.callTool("sch_build_netlist", { includePins: true });
  console.log("sch_build_netlist summary:", JSON.stringify(netlist.summary));

  const pinToNet = new Map();
  for (const [netName, pinsArr] of Object.entries(netlist.nets || {})) {
    for (const refPin of pinsArr) {
      if (pinToNet.has(refPin) && pinToNet.get(refPin) !== netName) {
        throw new Error(`SHORTED PIN: ${refPin} appears in both ${pinToNet.get(refPin)} and ${netName}`);
      }
      pinToNet.set(refPin, netName);
    }
  }

  // Verify every single pin specified in PARTS_SPEC resolved to its exact expected net
  let verifiedBindings = 0;
  for (const spec of PARTS_SPEC) {
    for (const [pnum, expNet] of Object.entries(spec.pins)) {
      const rp = `${spec.ref}.${pnum}`;
      const actual = pinToNet.get(rp);
      if (actual !== expNet) {
        throw new Error(`Netlist mismatch at ${rp}: expected ${expNet}, got ${actual}`);
      }
      verifiedBindings++;
    }
  }
  console.log(`[PASS] Verified all ${verifiedBindings} pin->net bindings via sch_build_netlist (0 shorts, 0 mismatches).`);

  // Check DRC & component overlaps
  let drcRes = null;
  try { drcRes = await mcp.callTool("sch_run_drc"); } catch (e) { drcRes = { error: e.message }; }
  let overlapRes = null;
  try {
    overlapRes = await mcp.callTool("eda_call", { namespace: "sch_Document", method: "checkComponentOverlaps", args: [] });
  } catch (e) { overlapRes = { error: e.message }; }
  console.log("sch_run_drc:", JSON.stringify(drcRes));
  console.log("checkComponentOverlaps:", JSON.stringify(overlapRes));

  // 5. Try Transfer Schematic -> PCB & inspect pcb_net_summary
  let pcbImport = null;
  let pcbSummary = null;
  let pcbSave = null;
  if (pcbUuid) {
    await mcp.callTool("open_document", { documentUuid: pcbUuid });
    await new Promise((r) => setTimeout(r, 1000));
    try {
      pcbImport = await mcp.callTool("eda_call", { namespace: "pcb_Document", method: "importChanges", args: [] }, 30000);
    } catch (e) {
      pcbImport = { error: e.message };
    }
    await new Promise((r) => setTimeout(r, 2000));
    try {
      pcbSummary = await mcp.callTool("pcb_net_summary");
    } catch (e) {
      pcbSummary = { error: e.message };
    }
    try {
      pcbSave = await mcp.callTool("pcb_flow_save");
    } catch (e) {
      pcbSave = { error: e.message };
    }
    console.log("pcb_Document.importChanges:", JSON.stringify(pcbImport));
    console.log("pcb_net_summary:", JSON.stringify(pcbSummary)?.slice(0, 600));
    console.log("pcb_flow_save:", JSON.stringify(pcbSave));
  }

  const report = {
    project: { uuid: info?.uuid, friendlyName: info?.friendlyName, schPageUuid, pcbUuid },
    partsCount: PARTS_SPEC.length,
    uniqueLcscCount: uniqueLcsc.length,
    bomCheck,
    verifiedBindings,
    netlistSummary: netlist.summary,
    drcRes,
    overlapRes,
    schSave,
    pcbImport,
    pcbSummary,
    pcbSave,
  };
  writeFileSync(REPORT_OUT, JSON.stringify(report, null, 2), "utf8");
  console.log(`Saved full build report to ${REPORT_OUT}`);
}

async function main() {
  const mode = process.argv.includes("--build") ? "build" : "help";
  const mcp = createMcpClient();
  try {
    const initRes = await mcp.init();
    console.log("Connected to MCP:", JSON.stringify(initRes?.serverInfo));
    if (mode === "build") {
      await runBuildAndVerify(mcp);
    } else {
      console.log("Usage: node push_to_lceda_mcp.mjs --build");
    }
  } finally {
    await mcp.close();
  }
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});
