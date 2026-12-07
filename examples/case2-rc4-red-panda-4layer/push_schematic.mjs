#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const MCP_ENTRY = path.join(REPO_ROOT, "src", "index.js");
// Pass EASYEDA_CHROME_TABS_MCP / EASYEDA_PROFILE_ID / EASYEDA_SHARED_TAB_ID / LCSC_INVENTORY via process.env as needed.
const ENV_OVERRIDES = {};

const DIR = import.meta.dirname;
const IMG_DIR = path.join(DIR, "pcb_work", "img");
const REPORT_OUT = path.join(DIR, ".lceda_build_report.json");

// ---------------------------------------------------------------------------
// 86-part BOM & exact 320 pin->net specification (arranged in 6 readable blocks)
// Note on EasyEDA Pro schematic rotation:
//   - Most 2-pin passives (R/C/L1/D1/D4/D5) have native Pin1=(-20,0), Pin2=(+20,0).
//     rot=90 rotates Pin1 UP (0,+20) and Pin2 DOWN (0,-20); rot=180 flips Pin2 LEFT, Pin1 RIGHT.
//   - C2/C3/C4 (C380322) natively have Pin1=(0,-20), Pin2=(0,+20), so rot=180 puts Pin1 UP, Pin2 DOWN.
// ---------------------------------------------------------------------------
const PARTS_SPEC = [
  // ================= SECTION 1: Decoupling, XTAL, Reset/Boot0, SWD, LEDs (x=-2650..-820, y=-800..760) =================
  // 10x 100nF + 4.7uF + FB1 (horizontal @ y=600) + 100nF analog
  ...Array.from({ length: 10 }, (_, i) => ({
    ref: `C${7 + i}`, lcsc: "C6119867", label: "100nF",
    x: -2520 + i * 110, y: 530, rot: 90,
    pins: { 1: "+3V3", 2: "GND" },
  })),
  { ref: "C17", lcsc: "C6119855", label: "4.7uF", x: -1420, y: 530, rot: 90, pins: { 1: "+3V3", 2: "GND" } },
  { ref: "FB1", lcsc: "C1017", label: "600R@100MHz", x: -1240, y: 600, rot: 0, pins: { 1: "+3V3", 2: "+3V3_A" } },
  { ref: "C18", lcsc: "C6119867", label: "100nF", x: -1020, y: 530, rot: 90, pins: { 1: "+3V3_A", 2: "GND" } },

  // 25 MHz crystal Y1 + load caps C19/C20
  { ref: "Y1", lcsc: "C5128508", label: "25MHz", x: -2220, y: 260, rot: 0, pins: { 1: "HSE_IN", 2: "GND", 3: "HSE_OUT", 4: "GND" } },
  { ref: "C19", lcsc: "C18220911", label: "22pF", x: -2340, y: 140, rot: 90, pins: { 1: "HSE_IN", 2: "GND" } },
  { ref: "C20", lcsc: "C18220911", label: "22pF", x: -2060, y: 140, rot: 90, pins: { 1: "HSE_OUT", 2: "GND" } },

  // Reset (R1 + C21 + SW2)
  { ref: "R1", lcsc: "C2906995", label: "15k", x: -1640, y: 260, rot: 90, pins: { 1: "+3V3", 2: "NRST" } },
  { ref: "C21", lcsc: "C6119867", label: "100nF", x: -1440, y: 100, rot: 90, pins: { 1: "NRST", 2: "GND" } },
  { ref: "SW2", lcsc: "C2888427", label: "RESET", x: -1200, y: 120, rot: 0, pins: { 1: "NRST", 2: "NRST", 3: "GND", 4: "GND" } },

  // Boot0 (SW1 + R2)
  { ref: "SW1", lcsc: "C2888427", label: "BOOT0", x: -1360, y: -140, rot: 0, pins: { 1: "+3V3", 2: "+3V3", 3: "BOOT0", 4: "BOOT0" } },
  { ref: "R2", lcsc: "C2906995", label: "15k", x: -1640, y: -230, rot: 90, pins: { 1: "BOOT0", 2: "GND" } },

  // SWD 4P Header
  { ref: "J4", lcsc: "C2691448", label: "SWD_4P", x: -2220, y: -480, rot: 0, pins: { 1: "+3V3", 2: "SWDIO", 3: "SWCLK", 4: "GND" } },

  // 3x Active-Low LEDs: +3V3 -> R(2->1) -> D(2->1) -> LED_x port
  { ref: "R3", lcsc: "C22104", label: "330R", x: -1580, y: -420, rot: 180, pins: { 1: "LED_R_A", 2: "+3V3" } },
  { ref: "D1", lcsc: "C52676007", label: "LED_RED", x: -1340, y: -420, rot: 180, pins: { 1: "LED_R", 2: "LED_R_A" } },
  { ref: "R4", lcsc: "C22104", label: "330R", x: -1580, y: -530, rot: 180, pins: { 1: "LED_G_A", 2: "+3V3" } },
  { ref: "D2", lcsc: "C52676007", label: "LED_GRN", x: -1340, y: -530, rot: 180, pins: { 1: "LED_G", 2: "LED_G_A" } },
  { ref: "R5", lcsc: "C22104", label: "330R", x: -1580, y: -640, rot: 180, pins: { 1: "LED_B_A", 2: "+3V3" } },
  { ref: "D3", lcsc: "C52676007", label: "LED_BLU", x: -1340, y: -640, rot: 180, pins: { 1: "LED_B", 2: "LED_B_A" } },

  // ================= SECTION 2: MCU Core (U1 @ 0,0 + SMPS L1/C2..C5 + C1/C6) (x=-760..760, y=-800..760) =================
  { ref: "U1", lcsc: "C730156", label: "STM32H725ZGT6", x: 0, y: 0, rot: 0,
    pins: {
      1: "LED_B", 2: "LED_G", 3: "LED_R",
      6: "GND", 7: "+3V3", 8: "+3V3",
      12: "GND", 13: "+3V3", 14: "GND", 15: "VLX_SMPS", 16: "+3V3", 17: "VCORE",
      18: "GND", 19: "+3V3",
      21: "GND", 22: "GND", 23: "GND", 24: "GND",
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
  // L1 directly left of U1.15 (VLX_SMPS = -90, 215), rot=180 so Pin 1 is RIGHT (-280,215)
  { ref: "L1", lcsc: "C19734", label: "2.2uH", x: -300, y: 215, rot: 180, pins: { 1: "VLX_SMPS", 2: "VCORE" } },
  // C2, C3, C4 (vertical native, rot=180 -> Pin1 UP, Pin2 DOWN) + C5 (rot=90 -> Pin1 UP, Pin2 DOWN)
  { ref: "C2", lcsc: "C380322", label: "2.2uF", x: -670, y: 310, rot: 180, pins: { 1: "VCORE", 2: "GND" } },
  { ref: "C3", lcsc: "C380322", label: "2.2uF", x: -580, y: 310, rot: 180, pins: { 1: "VCORE", 2: "GND" } },
  { ref: "C4", lcsc: "C380322", label: "2.2uF", x: -490, y: 310, rot: 180, pins: { 1: "VCORE", 2: "GND" } },
  { ref: "C5", lcsc: "C6119815", label: "10uF", x: -400, y: 310, rot: 90, pins: { 1: "VCORE", 2: "GND" } },
  { ref: "C6", lcsc: "C6119855", label: "4.7uF", x: -520, y: -320, rot: 90, pins: { 1: "+3V3", 2: "GND" } },
  // C1 directly beside U1.91 (VDD33USB_CAP = +90, -175)
  { ref: "C1", lcsc: "C7467048", label: "1uF", x: 340, y: -220, rot: 90, pins: { 1: "VDD33USB_CAP", 2: "GND" } },

  // ================= SECTION 3: Automotive Power Tree & VBAT Divider (x=820..2620, y=140..760) =================
  { ref: "D4", lcsc: "C266686", label: "SMF16A", x: 1020, y: 450, rot: 90, pins: { 1: "+12V_RAW", 2: "GND" } },
  { ref: "D5", lcsc: "C5200096", label: "SS54", x: 1180, y: 540, rot: 180, pins: { 2: "+12V_RAW", 1: "+12V_VIN" } },
  { ref: "C22", lcsc: "C6119815", label: "10uF/25V", x: 1320, y: 440, rot: 90, pins: { 1: "+12V_VIN", 2: "GND" } },
  { ref: "R8", lcsc: "C25803", label: "100k", x: 1450, y: 430, rot: 90, pins: { 1: "+12V_VIN", 2: "VOLT_S" } },
  { ref: "R9", lcsc: "C25804", label: "10k", x: 1450, y: 310, rot: 90, pins: { 1: "VOLT_S", 2: "GND" } },
  { ref: "U7", lcsc: "C41361052", label: "K7805M-1000R3", x: 1640, y: 535, rot: 0, pins: { 1: "+12V_VIN", 2: "GND", 3: "+5V_BUCK" } },
  { ref: "C24", lcsc: "C6119868", label: "22uF", x: 1760, y: 440, rot: 90, pins: { 1: "+5V_BUCK", 2: "GND" } },
  { ref: "D6", lcsc: "C5200096", label: "SS54", x: 1900, y: 540, rot: 180, pins: { 2: "+5V_BUCK", 1: "+5V_SYS" } },
  { ref: "D7", lcsc: "C5200096", label: "SS54", x: 1900, y: 380, rot: 180, pins: { 2: "+5V_USB", 1: "+5V_SYS" } },
  { ref: "C26", lcsc: "C6119867", label: "100nF", x: 2040, y: 440, rot: 90, pins: { 1: "+5V_SYS", 2: "GND" } },
  { ref: "U8", lcsc: "C351784", label: "AMS1117-3.3", x: 2220, y: 550, rot: 0, pins: { 1: "GND", 2: "+3V3", 3: "+5V_SYS", 4: "+3V3" } },
  { ref: "C25", lcsc: "C6119815", label: "10uF", x: 2420, y: 440, rot: 90, pins: { 1: "+3V3", 2: "GND" } },

  // ================= SECTION 4: USB-C 16P + ESD + CC + 22R (x=820..2040, y=-340..70) =================
  { ref: "J3", lcsc: "C2765186", label: "TYPE-C-16P", x: 990, y: -120, rot: 0,
    pins: {
      A1B12: "GND", B1A12: "GND", 13: "GND", 14: "GND",
      A4B9: "+5V_USB", B4A9: "+5V_USB",
      A5: "USBC_CC1", B5: "USBC_CC2",
      A6: "USB_DP_CON", B6: "USB_DP_CON",
      A7: "USB_DM_CON", B7: "USB_DM_CON",
    }
  },
  { ref: "U9", lcsc: "C19170931", label: "USBLC6-4SC6Y-ES", x: 1420, y: -120, rot: 0,
    pins: { 1: "USB_DP_CON", 2: "GND", 3: "USB_DM_CON", 4: "USBC_CC1", 5: "+5V_USB", 6: "USBC_CC2" }
  },
  { ref: "R12", lcsc: "C22356629", label: "22R", x: 1780, y: -60, rot: 0, pins: { 1: "USB_DP_CON", 2: "USB_DP" } },
  { ref: "R13", lcsc: "C22356629", label: "22R", x: 1780, y: -140, rot: 0, pins: { 1: "USB_DM_CON", 2: "USB_DM" } },
  { ref: "R10", lcsc: "C25900", label: "4.7k", x: 1680, y: -230, rot: 90, pins: { 1: "USBC_CC1", 2: "GND" } },
  { ref: "R11", lcsc: "C25900", label: "4.7k", x: 1840, y: -230, rot: 90, pins: { 1: "USBC_CC2", 2: "GND" } },

  // ================= SECTION 5: 3x CAN-FD Transceivers + PESD1CAN (x=820..2040, y=-1240..-390) =================
  // Channel 0: Car F-CAN A
  { ref: "U2", lcsc: "C1852061", label: "TCAN1044VDRQ1", x: 1380, y: -560, rot: 0,
    pins: { 1: "CAN1_TX", 2: "GND", 3: "+5V_SYS", 4: "CAN1_RX", 5: "+3V3", 6: "CAN0_L", 7: "CAN0_H", 8: "CAN1_STB" }
  },
  { ref: "C27", lcsc: "C6119867", label: "100nF", x: 1120, y: -610, rot: 90, pins: { 1: "+5V_SYS", 2: "GND" } },
  { ref: "C28", lcsc: "C6119867", label: "100nF", x: 1580, y: -610, rot: 90, pins: { 1: "+3V3", 2: "GND" } },
  { ref: "R14", lcsc: "C2906995", label: "15k", x: 1580, y: -490, rot: 90, pins: { 1: "+3V3", 2: "CAN1_STB" } },
  { ref: "D8", lcsc: "C143073", label: "PESD1CAN", x: 1800, y: -610, rot: 180, pins: { 1: "CAN0_H", 2: "CAN0_L", 3: "GND" } },

  // Channel 2: Camera F-CAN A
  { ref: "U3", lcsc: "C1852061", label: "TCAN1044VDRQ1", x: 1380, y: -820, rot: 0,
    pins: { 1: "CAN2_TX", 2: "GND", 3: "+5V_SYS", 4: "CAN2_RX", 5: "+3V3", 6: "CAN2_L", 7: "CAN2_H", 8: "CAN2_STB" }
  },
  { ref: "C29", lcsc: "C6119867", label: "100nF", x: 1120, y: -870, rot: 90, pins: { 1: "+5V_SYS", 2: "GND" } },
  { ref: "C30", lcsc: "C6119867", label: "100nF", x: 1580, y: -870, rot: 90, pins: { 1: "+3V3", 2: "GND" } },
  { ref: "R15", lcsc: "C2906995", label: "15k", x: 1580, y: -750, rot: 90, pins: { 1: "+3V3", 2: "CAN2_STB" } },
  { ref: "D9", lcsc: "C143073", label: "PESD1CAN", x: 1800, y: -870, rot: 180, pins: { 1: "CAN2_H", 2: "CAN2_L", 3: "GND" } },

  // Channel 1: Radar ACC-CAN
  { ref: "U4", lcsc: "C1852061", label: "TCAN1044VDRQ1", x: 1380, y: -1080, rot: 0,
    pins: { 1: "CAN3_TX", 2: "GND", 3: "+5V_SYS", 4: "CAN3_RX", 5: "+3V3", 6: "CAN1_L", 7: "CAN1_H", 8: "CAN3_STB" }
  },
  { ref: "C31", lcsc: "C6119867", label: "100nF", x: 1120, y: -1130, rot: 90, pins: { 1: "+5V_SYS", 2: "GND" } },
  { ref: "C32", lcsc: "C6119867", label: "100nF", x: 1580, y: -1130, rot: 90, pins: { 1: "+3V3", 2: "GND" } },
  { ref: "R16", lcsc: "C2906995", label: "15k", x: 1580, y: -1010, rot: 90, pins: { 1: "+3V3", 2: "CAN3_STB" } },
  { ref: "D10", lcsc: "C143073", label: "PESD1CAN", x: 1800, y: -1130, rot: 180, pins: { 1: "CAN1_H", 2: "CAN1_L", 3: "GND" } },

  // ================= SECTION 6: DG419 Fail-Safe + SBU/IGN + Nidec 20P Harness (x=2100..3880, y=-1240..70) =================
  { ref: "U5", lcsc: "C2673265", label: "DG419LEDY-T1-GE4", x: 2340, y: -80, rot: 0,
    pins: { 1: "CAN2_H", 2: "CAN0_H", 3: "GND", 4: "+12V_VIN", 5: "+3V3", 6: "DG419_EN", 7: "GND", 8: "CAN2_H_TERM" }
  },
  { ref: "U6", lcsc: "C2673265", label: "DG419LEDY-T1-GE4", x: 2340, y: -320, rot: 0,
    pins: { 1: "CAN0_L", 2: "CAN2_L", 3: "GND", 4: "+12V_VIN", 5: "+3V3", 6: "DG419_EN", 7: "GND", 8: "CAN0_L_TERM" }
  },
  { ref: "R17", lcsc: "C42396628", label: "120R", x: 2660, y: -65, rot: 0, pins: { 1: "CAN2_H_TERM", 2: "CAN2_L" } },
  { ref: "R18", lcsc: "C42396628", label: "120R", x: 2660, y: -145, rot: 0, pins: { 1: "CAN2_H_TERM", 2: "CAN2_L" } },
  { ref: "R19", lcsc: "C42396628", label: "120R_DNP", x: 2660, y: -305, rot: 0, pins: { 1: "CAN0_L_TERM", 2: "CAN0_H" } },

  // SBU & Relay Control
  { ref: "R20", lcsc: "C2933152", label: "160R", x: 2240, y: -560, rot: 0, pins: { 1: "HARNESS_SBU2", 2: "GND" } },
  { ref: "R21", lcsc: "C2906995", label: "15k", x: 2240, y: -650, rot: 0, pins: { 1: "+3V3", 2: "RELAY_SBU1" } },
  { ref: "R22", lcsc: "C2906995", label: "15k", x: 2560, y: -540, rot: 90, pins: { 1: "+3V3", 2: "RELAY_SBU2" } },
  { ref: "Q2", lcsc: "C5296722", label: "AO3401", x: 2740, y: -620, rot: 0, pins: { 1: "RELAY_SBU2", 2: "+3V3", 3: "DG419_EN" } },
  { ref: "R23", lcsc: "C2933152", label: "160R", x: 2880, y: -620, rot: 90, pins: { 1: "DG419_EN", 2: "GND" } },

  // Ignition Sense (D11 rot=0: Pin1=+12V_RAW left, Pin2=IGN_12 right -> R24 -> R25 -> Q1 -> R26)
  { ref: "D11", lcsc: "C5200096", label: "SS54", x: 2280, y: -900, rot: 0, pins: { 1: "+12V_RAW", 2: "IGN_12" } },
  { ref: "R24", lcsc: "C2906995", label: "15k", x: 2440, y: -980, rot: 90, pins: { 1: "IGN_12", 2: "IGN_GATE" } },
  { ref: "R25", lcsc: "C25900", label: "4.7k", x: 2440, y: -1100, rot: 90, pins: { 1: "IGN_GATE", 2: "GND" } },
  { ref: "Q1", lcsc: "C5296723", label: "AO3400", x: 2660, y: -1020, rot: 0, pins: { 1: "IGN_GATE", 2: "GND", 3: "IGN_PULL_D" } },
  { ref: "R26", lcsc: "C2907113", label: "1k", x: 2840, y: -1000, rot: 0, pins: { 1: "IGN_PULL_D", 2: "HARNESS_SBU1" } },

  // Nidec 20P Connectors stacked vertically (J1 top, J2 bottom -> direct harness passthrough wires!)
  { ref: "J1", lcsc: "C570496", label: "MX34020NF1_TO_CAR", x: 3420, y: -240, rot: 0,
    pins: {
      2: "CAN0_H", 13: "CAN0_L",
      7: "CAN1_H", 18: "CAN1_L",
      4: "PT_FCAND_H", 15: "PT_FCAND_L",
      8: "PT_LDW_SW", 11: "PT_LDW_IND",
      10: "+12V_RAW", 14: "GND", 19: "IGN_12",
    }
  },
  { ref: "J2", lcsc: "C570496", label: "MX34020NF1_TO_CAM", x: 3420, y: -760, rot: 0,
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
      clientInfo: { name: "rc4-push-readable", version: "0.7.0" },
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
    const exited = new Promise((resolve) => child.once("exit", resolve));
    try { child.stdin.end(); } catch {}
    await Promise.race([exited, new Promise((r) => setTimeout(r, 8000))]);
    if (child.exitCode === null) {
      try { child.kill(); } catch {}
    }
  }

  return { init, callTool, close };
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
  try { info = await mcp.callTool("project_info"); } catch {}
  const targetFriendly = "RC4-Red-Panda-AIO";
  if (!info || info.friendlyName !== targetFriendly || !findDocs(info).schPageUuid) {
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 12);
    let created;
    try {
      created = await mcp.callTool("project_create", {
        friendlyName: targetFriendly,
        name: "rc4-red-panda-aio",
        description: "2022 Honda Odyssey RC4 Nidec 20P + Red Panda All-in-One (Inventory-Optimized)",
      });
    } catch {
      created = await mcp.callTool("project_create", {
        friendlyName: `${targetFriendly}-${stamp}`,
        name: `rc4-red-panda-aio-${stamp}`,
        description: "2022 Honda Odyssey RC4 Nidec 20P + Red Panda All-in-One (Inventory-Optimized)",
      });
    }
    info = created?.current || (await mcp.callTool("project_info"));
  }
  const { schPageUuid, pcbUuid } = findDocs(info);
  await mcp.callTool("open_document", { documentUuid: schPageUuid });
  await new Promise((r) => setTimeout(r, 800));
  return { info, schPageUuid, pcbUuid };
}

async function clearActiveSchematic(mcp) {
  for (const [ns, kind] of [
    ["sch_PrimitiveComponent", "component"],
    ["sch_PrimitiveWire", "wire"],
    ["sch_PrimitiveRectangle", "rectangle"],
    ["sch_PrimitiveText", "text"],
  ]) {
    const res = await mcp.callTool("eda_call", { namespace: ns, method: "getAll", args: [] });
    const arr = Array.isArray(res?.result) ? res.result : [];
    for (const item of arr) {
      if (item?.primitiveId) await mcp.callTool("sch_delete", { primitiveId: item.primitiveId, kind });
    }
    if (arr.length) console.log(`Cleared ${arr.length} ${kind} primitives`);
  }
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

async function verifyVerticalOrientations(mcp, placedComps) {
  // Verify every rot=90/180 vertical passive actually puts Pin 1 above Pin 2; auto-flip +180 only if rotated opposite in Y-up!
  const byRef = new Map(placedComps.map((c) => [c.designator, c]));
  let flipped = 0;
  for (const spec of PARTS_SPEC) {
    if (spec.rot !== 90 && !(spec.rot === 180 && ["C2", "C3", "C4"].includes(spec.ref))) continue;
    const comp = byRef.get(spec.ref);
    if (!comp) continue;
    const p1 = (comp.pins || []).find((p) => String(p.num) === "1");
    const p2 = (comp.pins || []).find((p) => String(p.num) === "2");
    if (p1 && p2 && p1.y < p2.y) {
      const nextRot = (spec.rot + 180) % 360;
      await mcp.callTool("sch_modify_component", { primitiveId: comp.primitiveId, props: { rotation: nextRot } });
      flipped++;
    }
  }
  if (flipped) console.log(`Normalized ${flipped} vertical passive(s) so Pin 1 is UP.`);
}

async function waitWiresSettled(mcp, maxMs = 10000) {
  let prev = -1;
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    await new Promise((r) => setTimeout(r, 1500));
    const res = await mcp.callTool("eda_call", { namespace: "sch_PrimitiveWire", method: "getAll", args: [] });
    const count = Array.isArray(res?.result) ? res.result.length : 0;
    if (count > 0 && count === prev) return count;
    prev = count;
  }
  return prev;
}

async function verifyAndSnapshot(mcp, { info, schPageUuid, pcbUuid, schOnly, bomCheck, uniqueLcsc, secRes, connRes, stubItems }) {
  const wireCount = await waitWiresSettled(mcp);
  console.log(`Schematic wires settled at ${wireCount} primitives.`);
  const schSave = await mcp.callTool("sch_save");
  console.log("sch_save:", JSON.stringify(schSave));

  const netlist = await mcp.callTool("sch_build_netlist", { includePins: true });
  console.log("Final sch_build_netlist summary:", JSON.stringify(netlist.summary));

  const pinToNet = new Map();
  for (const [netName, pinsArr] of Object.entries(netlist.nets || {})) {
    for (const rp of pinsArr) {
      if (pinToNet.has(rp) && pinToNet.get(rp) !== netName) {
        throw new Error(`SHORTED PIN: ${rp} in both ${pinToNet.get(rp)} and ${netName}`);
      }
      pinToNet.set(rp, netName);
    }
  }
  let verifiedBindings = 0;
  for (const spec of PARTS_SPEC) {
    for (const [pnum, expNet] of Object.entries(spec.pins)) {
      const rp = `${spec.ref}.${pnum}`;
      const actual = pinToNet.get(rp);
      if (actual !== expNet) throw new Error(`Netlist mismatch at ${rp}: expected ${expNet}, got ${actual}`);
      verifiedBindings++;
    }
  }
  console.log(`[PASS] Verified all ${verifiedBindings} pin->net bindings (0 shorts, 0 mismatches, netLabels=${netlist.summary.netLabels}).`);

  const overlapRes = await mcp.callTool("eda_call", { namespace: "sch_Document", method: "checkComponentOverlaps", args: [] });
  console.log("checkComponentOverlaps:", JSON.stringify(overlapRes));
  const drcRes = await mcp.callTool("sch_run_drc", { strict: false, verbose: true });
  console.log("sch_run_drc:", JSON.stringify({ passed: drcRes.passed, errorCount: drcRes.errorCount, warnCount: drcRes.warnCount }));
  if (!drcRes.passed) throw new Error(`Schematic DRC failed: ${JSON.stringify(drcRes)}`);

  // Zoom & capture full-sheet and U1 close-up detail snapshots
  await mcp.callTool("eda_call", { namespace: "dmt_EditorControl", method: "zoomToAllPrimitives", args: [] }).catch(() => {});
  await new Promise((r) => setTimeout(r, 500));
  const fullSnap = await mcp.callTool("pcb_flow_snapshot", { workDir: path.join(DIR, "pcb_work"), name: "sch_readable_full" }, 60000);
  console.log("Snapshot full:", fullSnap.file);

  await mcp.callTool("eda_call", { namespace: "dmt_EditorControl", method: "zoomToRegion", args: [-360, 460, 320, -420] }).catch(() => {});
  await new Promise((r) => setTimeout(r, 500));
  const u1Snap = await mcp.callTool("pcb_flow_snapshot", { workDir: path.join(DIR, "pcb_work"), name: "sch_u1_closeup" }, 60000);
  console.log("Snapshot U1 close-up:", u1Snap.file);
  await mcp.callTool("eda_call", { namespace: "dmt_EditorControl", method: "zoomToAllPrimitives", args: [] }).catch(() => {});

  // Verify PCB1 intact without modifying it when --sch-only / --verify-only
  let pcbSync = "skipped (--sch-only)";
  if (schOnly && pcbUuid) {
    await mcp.callTool("open_document", { documentUuid: pcbUuid });
    await new Promise((r) => setTimeout(r, 600));
    const pcbMetrics = await mcp.callTool("pcb_flow_metrics");
    console.log("PCB1 intact metrics:", JSON.stringify({ segments: pcbMetrics.segments, totalMm: pcbMetrics.totalMm, vias: pcbMetrics.vias }));
    pcbSync = { untouched: true, segments: pcbMetrics.segments, totalMm: pcbMetrics.totalMm, vias: pcbMetrics.vias };
    await mcp.callTool("open_document", { documentUuid: schPageUuid });
  } else if (!schOnly && pcbUuid) {
    pcbSync = await mcp.callTool("sch_update_to_pcb");
    console.log("sch_update_to_pcb:", JSON.stringify(pcbSync));
  }

  writeFileSync(REPORT_OUT, JSON.stringify({
    project: { uuid: info.uuid, friendlyName: info.friendlyName, schPageUuid, pcbUuid },
    partsCount: PARTS_SPEC.length,
    uniqueLcscCount: uniqueLcsc.length,
    bomCheck,
    sectionsDrawn: secRes?.count ?? 6,
    directConnect: connRes ?? null,
    remainingStubs: stubItems?.length ?? null,
    verifiedBindings,
    netlistSummary: netlist.summary,
    overlapRes,
    drcRes: { passed: drcRes.passed, errorCount: drcRes.errorCount, warnCount: drcRes.warnCount },
    schSave,
    fullSnap: fullSnap.file,
    u1Snap: u1Snap.file,
    pcbSync,
  }, null, 2), "utf8");
  console.log(`Saved report to ${REPORT_OUT}`);
}

async function runBuildAndVerify(mcp, { schOnly, verifyOnly = false }) {
  const uniqueLcsc = [...new Set(PARTS_SPEC.map((p) => p.lcsc))];
  const bomCheck = await mcp.callTool("inventory_check_bom", { lcscList: uniqueLcsc });
  console.log(`Inventory check: owned=${bomCheck.owned}, buy=${bomCheck.not_owned}`);

  const { info, schPageUuid, pcbUuid } = await openTargetProject(mcp);
  if (verifyOnly) {
    await verifyAndSnapshot(mcp, { info, schPageUuid, pcbUuid, schOnly: true, bomCheck, uniqueLcsc });
    return;
  }
  await clearActiveSchematic(mcp);

  // 1. Place all 86 parts
  console.log(`Placing ${PARTS_SPEC.length} components across 6 human-readable sections...`);
  for (const spec of PARTS_SPEC) {
    const placed = await mcp.callTool("sch_place_component", {
      lcsc: spec.lcsc,
      x: spec.x,
      y: spec.y,
      designator: spec.ref,
      rotation: spec.rot || 0,
    });
    if (spec.label && placed?.primitiveId) {
      await mcp.callTool("sch_modify_component", {
        primitiveId: placed.primitiveId,
        props: { name: spec.label },
      });
    }
  }
  let placedComps = await mcp.callTool("sch_get_components", { withPins: true });
  await verifyVerticalOrientations(mcp, placedComps);
  placedComps = await mcp.callTool("sch_get_components", { withPins: true });
  console.log(`Placed ${placedComps.length} components.`);

  // 2. Draw 6 clean module section boxes & headers
  const secRes = await mcp.callTool("sch_draw_section", {
    clearExisting: true,
    sections: [
      { title: "1. DECOUPLING, 25MHz XTAL, RESET/BOOT0, SWD & LEDs", x1: -2650, y1: -800, x2: -820, y2: 760, strokeColor: "#3B6EA5" },
      { title: "2. MCU CORE (STM32H725ZGT6 144P + SMPS)", x1: -760, y1: -800, x2: 760, y2: 760, strokeColor: "#2E7D32" },
      { title: "3. AUTOMOTIVE POWER (+12V -> +5V -> +3V3) & VBAT", x1: 820, y1: 140, x2: 2620, y2: 760, strokeColor: "#C62828" },
      { title: "4. USB-C 16P, ESD & CC CONFIGURATION", x1: 820, y1: -340, x2: 2040, y2: 70, strokeColor: "#6A1B9A" },
      { title: "5. TRIPLE CAN-FD TRANSCEIVERS (CH0 / CH2 / CH1)", x1: 820, y1: -1240, x2: 2040, y2: -390, strokeColor: "#00695C" },
      { title: "6. DG419 FAIL-SAFE RELAY, IGN/SBU & NIDEC 20P", x1: 2100, y1: -1240, x2: 3880, y2: 70, strokeColor: "#EF6C00" },
    ],
  });
  console.log("Sections drawn:", JSON.stringify(secRes));

  // 3. Connect intra-block rails & direct orthogonal wires via sch_connect_pins!
  const rails = [
    // Section 1: Decoupling +3V3 / +3V3_A / GND rails + XTAL GND + Reset/Boot0/LED rails
    {
      net: "+3V3", axis: "y", coord: 600,
      pins: [...Array.from({ length: 10 }, (_, i) => `C${7 + i}.1`), "C17.1", "FB1.1"],
      flag: { type: "Power", at: "start" },
    },
    { net: "+3V3_A", axis: "y", coord: 600, pins: ["FB1.2", "C18.1"], flag: { type: "Power", at: "end" } },
    {
      net: "GND", axis: "y", coord: 460,
      pins: [...Array.from({ length: 10 }, (_, i) => `C${7 + i}.2`), "C17.2", "C18.2"],
      flag: { type: "Ground", at: "start" },
    },
    { net: "GND", axis: "y", coord: 80, pins: ["C19.2", "C20.2"], flag: { type: "Ground", at: "end" } },
    { net: "NRST", axis: "y", coord: 170, pins: ["R1.2", "C21.1", "SW2.1", "SW2.2"], flag: { type: "Port", direction: "BI", at: "end" } },
    { net: "GND", axis: "y", coord: 30, pins: ["C21.2", "SW2.3", "SW2.4"], flag: { type: "Ground", at: "end" } },
    { net: "+3V3", axis: "y", coord: -90, pins: ["SW1.1", "SW1.2"], flag: { type: "Power", at: "start" } },
    { net: "BOOT0", axis: "y", coord: -180, pins: ["R2.1", "SW1.3", "SW1.4"], flag: { type: "Port", direction: "BI", at: "end" } },
    { net: "+3V3", axis: "x", coord: -1760, pins: ["R3.2", "R4.2", "R5.2"], flag: { type: "Power", at: "end" } },

    // Section 2: U1 SMPS VCORE + GND rails & contiguous U1 rails
    { net: "VCORE", axis: "y", coord: 380, pins: ["C2.1", "C3.1", "C4.1", "C5.1", "L1.2"], flag: { type: "Power", at: "start" } },
    { net: "GND", axis: "y", coord: 250, pins: ["C2.2", "C3.2", "C4.2", "C5.2"], flag: { type: "Ground", at: "start" } },
    { net: "+3V3", axis: "x", coord: -150, pins: ["U1.7", "U1.8"], flag: { type: "Power", at: "end", rotation: 270 } },
    { net: "GND", axis: "x", coord: -130, pins: ["U1.21", "U1.22", "U1.23", "U1.24"], flag: { type: "Ground", at: "end", rotation: 90 } },
    { net: "GND", axis: "x", coord: -190, pins: ["U1.33", "U1.34"], flag: { type: "Ground", at: "end", rotation: 90 } },
    { net: "+3V3_A", axis: "x", coord: -120, pins: ["U1.35", "U1.36"], flag: { type: "Power", at: "start", rotation: 270 } },
    { net: "+3V3", axis: "x", coord: -130, pins: ["U1.70", "U1.71"], flag: { type: "Power", at: "start", rotation: 180 } },
    { net: "+3V3", axis: "x", coord: 130, pins: ["U1.144", "U1.143", "U1.142"], flag: { type: "Power", at: "end" } },
    { net: "+3V3", axis: "x", coord: 340, pins: ["U1.106", "U1.105"], flag: { type: "Power", at: "end", rotation: 0 } },

    // Section 3: Power Tree backbone rails
    { net: "+12V_RAW", axis: "y", coord: 540, pins: ["D4.1", "D5.2"], flag: { type: "Power", at: "start" } },
    { net: "+12V_VIN", axis: "y", coord: 540, pins: ["D5.1", "C22.1", "R8.1", "U7.1"], flag: { type: "Power", at: 1320 } },
    { net: "+5V_BUCK", axis: "y", coord: 540, pins: ["U7.3", "C24.1", "D6.2"], flag: { type: "Power", at: 1760 } },
    { net: "+5V_SYS", axis: "y", coord: 540, pins: ["D6.1", "D7.1", "C26.1", "U8.3"], flag: { type: "Power", at: 2040 } },
    { net: "+3V3", axis: "y", coord: 550, pins: ["C25.1"], spanExtra: [2420, 2500], flag: { type: "Power", at: "end" } },
    { net: "GND", axis: "y", coord: 200, pins: ["D4.2", "C22.2", "R9.2", "C24.2", "C26.2", "C25.2"], flag: { type: "Ground", at: "start" } },

    // Section 4: USB-C shared VBUS & GND
    { net: "+5V_USB", axis: "x", coord: 900, pins: ["J3.A4B9", "J3.B4A9"], flag: { type: "Power", at: "end" } },
    { net: "GND", axis: "y", coord: -290, pins: ["R10.2", "R11.2"], flag: { type: "Ground", at: "end" } },

    // Section 5: Per-channel GND & +3V3 rails cleanly linking C27..C32, R14..R16, U2..U4, D8..D10
    { net: "GND", axis: "y", coord: -670, pins: ["C27.2", "C28.2", "D8.3"], flag: { type: "Ground", at: "start" } },
    { net: "GND", axis: "y", coord: -930, pins: ["C29.2", "C30.2", "D9.3"], flag: { type: "Ground", at: "start" } },
    { net: "GND", axis: "y", coord: -1190, pins: ["C31.2", "C32.2", "D10.3"], flag: { type: "Ground", at: "start" } },

    // Section 6: Nidec 20P direct passthrough harness buses + DG419_EN
    { net: "DG419_EN", axis: "x", coord: 2450, pins: ["U5.6", "U6.6"], flag: { type: "Port", direction: "BI", at: "end" } },
    { net: "PT_FCAND_H", axis: "x", coord: 3250, pins: ["J1.4", "J2.4"] },
    { net: "CAN1_H", axis: "x", coord: 3280, pins: ["J1.7", "J2.7"], flag: { type: "Port", direction: "BI", at: "start" } },
    { net: "PT_LDW_SW", axis: "x", coord: 3310, pins: ["J1.8", "J2.8"] },
    { net: "+12V_RAW", axis: "x", coord: 3340, pins: ["J1.10", "J2.10"], flag: { type: "Power", at: "start" } },

    { net: "PT_LDW_IND", axis: "x", coord: 3530, pins: ["J1.11", "J2.11"] },
    { net: "GND", axis: "x", coord: 3560, pins: ["J1.14", "J2.14"], flag: { type: "Ground", at: "start" } },
    { net: "PT_FCAND_L", axis: "x", coord: 3590, pins: ["J1.15", "J2.15"] },
    { net: "CAN1_L", axis: "x", coord: 3620, pins: ["J1.18", "J2.18"], flag: { type: "Port", direction: "BI", at: "start" } },
    { net: "IGN_12", axis: "x", coord: 3650, pins: ["J1.19", "J2.19"], flag: { type: "Power", at: "end" } },
  ];

  const connections = [
    // Section 1: Crystal direct wires + LED anode series wires
    { from: "Y1.1", to: "C19.1", net: "HSE_IN", style: "HV", stubLen: 15 },
    { from: "Y1.3", to: "C20.1", net: "HSE_OUT", style: "HV", stubLen: 15 },
    { from: "R3.1", to: "D1.2", net: "LED_R_A", style: "auto", stubLen: 10 },
    { from: "R4.1", to: "D2.2", net: "LED_G_A", style: "auto", stubLen: 10 },
    { from: "R5.1", to: "D3.2", net: "LED_B_A", style: "auto", stubLen: 10 },

    // Section 2: MCU SMPS & USB cap direct wires
    { from: "U1.15", to: "L1.1", net: "VLX_SMPS", style: "HV", stubLen: 15 },
    { from: "U1.17", to: "L1.2", net: "VCORE", style: "HV", stubLen: 15 },
    { from: "U1.91", to: "C1.1", net: "VDD33USB_CAP", style: "HV", stubLen: 20 },

    // Section 3: AMS1117 VOUT(2) + TAB(4) -> +3V3 bus cleanly around pin 1(GND) & pin 3(VIN)
    { from: "U8.2", to: "U8.4", net: "+3V3", style: "VHV", jogOffset: 60, stubLen: 35 },
    { from: "U8.4", to: "C25.1", net: "+3V3", style: "HV", stubLen: 15 },

    // Section 4: USB-C differential lines & CC direct to U9 + R12/R13
    { from: "J3.A6", to: "J3.B6", net: "USB_DP_CON", style: "VHV", jogOffset: 0, stubLen: 20 },
    { from: "J3.B6", to: "U9.1", net: "USB_DP_CON", style: "HVH", jogOffset: 0, stubLen: 25 },
    { from: "U9.1", to: "R12.1", net: "USB_DP_CON", style: "VHV", jogOffset: 0, stubLen: 15 },
    { from: "J3.A7", to: "J3.B7", net: "USB_DM_CON", style: "VHV", jogOffset: -15, stubLen: 35 },
    { from: "J3.A7", to: "U9.3", net: "USB_DM_CON", style: "HVH", jogOffset: 0, stubLen: 20 },
    { from: "U9.3", to: "R13.1", net: "USB_DM_CON", style: "VHV", jogOffset: 0, stubLen: 15 },
    { from: "U9.4", to: "R10.1", net: "USBC_CC1", style: "HV", stubLen: 15 },
    { from: "U9.6", to: "R11.1", net: "USBC_CC2", style: "HV", stubLen: 15 },

    // Section 5: 3x CAN-FD direct transceivers -> decoupling caps, STB pullups & PESD1CAN TVS
    { from: "C27.1", to: "U2.3", net: "+5V_SYS", style: "VH", stubLen: 15 },
    { from: "U2.5", to: "C28.1", net: "+3V3", style: "HV", stubLen: 15 },
    { from: "U2.8", to: "R14.2", net: "CAN1_STB", style: "HV", stubLen: 15 },
    { from: "U2.7", to: "D8.1", net: "CAN0_H", style: "HV", stubLen: 15 },
    { from: "U2.6", to: "D8.2", net: "CAN0_L", style: "HV", stubLen: 15 },

    { from: "C29.1", to: "U3.3", net: "+5V_SYS", style: "VH", stubLen: 15 },
    { from: "U3.5", to: "C30.1", net: "+3V3", style: "HV", stubLen: 15 },
    { from: "U3.8", to: "R15.2", net: "CAN2_STB", style: "HV", stubLen: 15 },
    { from: "U3.7", to: "D9.1", net: "CAN2_H", style: "HV", stubLen: 15 },
    { from: "U3.6", to: "D9.2", net: "CAN2_L", style: "HV", stubLen: 15 },

    { from: "C31.1", to: "U4.3", net: "+5V_SYS", style: "VH", stubLen: 15 },
    { from: "U4.5", to: "C32.1", net: "+3V3", style: "HV", stubLen: 15 },
    { from: "U4.8", to: "R16.2", net: "CAN3_STB", style: "HV", stubLen: 15 },
    { from: "U4.7", to: "D10.1", net: "CAN1_H", style: "HV", stubLen: 15 },
    { from: "U4.6", to: "D10.2", net: "CAN1_L", style: "HV", stubLen: 15 },

    // Section 6: DG419 termination + SBU/IGN chains
    { from: "U5.8", to: "R17.1", net: "CAN2_H_TERM", style: "HV", stubLen: 15 },
    { from: "R17.1", to: "R18.1", net: "CAN2_H_TERM", style: "VHV", stubLen: 15 },
    { from: "R17.2", to: "R18.2", net: "CAN2_L", style: "VHV", stubLen: 15 },
    { from: "U6.2", to: "R18.2", net: "CAN2_L", style: "VHV", jogOffset: 10, stubLen: 60 },
    { from: "U6.8", to: "R19.1", net: "CAN0_L_TERM", style: "HV", stubLen: 15 },
    { from: "U5.2", to: "R19.2", net: "CAN0_H", style: "VHV", jogOffset: 0, stubLen: 90 },
    { from: "R22.2", to: "Q2.1", net: "RELAY_SBU2", style: "HV", stubLen: 15 },
    { from: "Q2.3", to: "R23.1", net: "DG419_EN", style: "HV", stubLen: 15 },
    { from: "D11.2", to: "R24.1", net: "IGN_12", style: "HV", stubLen: 15 },
    { from: "R24.2", to: "R25.1", net: "IGN_GATE", style: "auto", stubLen: 10 },
    { from: "R25.1", to: "Q1.1", net: "IGN_GATE", style: "HV", stubLen: 15 },
    { from: "Q1.3", to: "R26.1", net: "IGN_PULL_D", style: "HV", stubLen: 15 },
  ];

  const connRes = await mcp.callTool("sch_connect_pins", { rails, connections });
  console.log("sch_connect_pins:", JSON.stringify(connRes));

  // Wait briefly for EasyEDA's async wire RPC cache to finish indexing created wires
  await waitWiresSettled(mcp, 6000);

  // Track every pin bound by rails + connections + netlist so we never add duplicate stubs
  const curNetlist = await mcp.callTool("sch_build_netlist", { includePins: true });
  const alreadyBound = new Set();
  for (const r of rails) { for (const rp of r.pins) alreadyBound.add(rp); }
  for (const c of connections) { alreadyBound.add(c.from); alreadyBound.add(c.to); }
  for (const arr of Object.values(curNetlist.nets || {})) {
    for (const rp of arr) alreadyBound.add(rp);
  }
  console.log(`Direct wires & rails bound ${alreadyBound.size} pins (remaining to stub: ${320 - alreadyBound.size}, flags/ports so far=${curNetlist.summary.netLabels}).`);

  // Read existing wires so stub planner never overlaps any direct wire or rail!
  const existWiresRes = await mcp.callTool("eda_call", { namespace: "sch_PrimitiveWire", method: "getAll", args: [] });
  const roundCoord = (v) => Math.round(v * 100) / 100;
  const ptKey = (x, y) => `${roundCoord(x)},${roundCoord(y)}`;
  const occupiedSegPts = new Map();
  const sampleSegKeys = (x1, y1, x2, y2, skipStart = true) => {
    const keys = [];
    const steps = Math.max(1, Math.round(Math.hypot(x2 - x1, y2 - y1) / 5));
    for (let s = skipStart ? 1 : 0; s <= steps; s++) {
      keys.push(ptKey(x1 + ((x2 - x1) * s) / steps, y1 + ((y2 - y1) * s) / steps));
    }
    return keys;
  };
  for (const w of existWiresRes?.result || []) {
    const rawL = w.line || [];
    const L = Array.isArray(rawL[0]) ? rawL.flat() : rawL;
    const step = L.length % 4 === 0 ? 4 : 2;
    for (let i = 0; i + 3 < L.length; i += step) {
      for (const k of sampleSegKeys(L[i], L[i + 1], L[i + 2], L[i + 3], false)) {
        occupiedSegPts.set(k, `WIRE:${w.net || "?"}`);
      }
    }
  }
  for (const c of placedComps) {
    for (const p of c.pins || []) occupiedSegPts.set(ptKey(p.x, p.y), `PIN:${c.designator}.${p.num}`);
  }

  const compByRef = new Map(placedComps.map((c) => [c.designator, c]));
  const stubItems = [];
  for (const spec of PARTS_SPEC) {
    const comp = compByRef.get(spec.ref);
    if (!comp) throw new Error(`Placed component missing: ${spec.ref}`);
    const pinMap = new Map((comp.pins || []).map((p) => [String(p.num), p]));
    let stubToggle = 0;
    for (const [pnum, net] of Object.entries(spec.pins)) {
      const rp = `${spec.ref}.${pnum}`;
      if (alreadyBound.has(rp)) continue; // Already cleanly connected by direct wire or rail!
      const pin = pinMap.get(String(pnum));
      if (!pin) throw new Error(`Pin ${rp} missing`);
      const [dx, dy] = pinDirectionVector(pin);
      const baseLen = ["U1", "J1", "J2", "J3"].includes(spec.ref) ? (stubToggle++ % 2 === 0 ? 40 : 100) : 25;
      let chosen = null;
      for (const tryLen of [baseLen, 15, 20, 30, 50, 75, 110]) {
        const ex = roundCoord(pin.x + dx * tryLen);
        const ey = roundCoord(pin.y + dy * tryLen);
        const segKeys = sampleSegKeys(pin.x, pin.y, ex, ey, true);
        if (segKeys.every((k) => !occupiedSegPts.has(k))) {
          chosen = { ex, ey, segKeys };
          break;
        }
      }
      if (!chosen) throw new Error(`Collision on remaining stub ${rp} (${net}) at (${pin.x},${pin.y})`);
      for (const k of chosen.segKeys) occupiedSegPts.set(k, `${rp}:${net}`);
      stubItems.push({
        px: pin.x, py: pin.y, ex: chosen.ex, ey: chosen.ey, net,
        kind: net === "GND" ? "ground" : (POWER_RAILS.has(net) ? "power" : "port"),
      });
    }
  }

  console.log(`Adding ${stubItems.length} staggered NetFlag/NetPort stubs for cross-section connections (down from 320!).`);
  const CHUNK_SIZE = 60;
  let batchCreated = 0;
  for (let i = 0; i < stubItems.length; i += CHUNK_SIZE) {
    const chunk = stubItems.slice(i, i + CHUNK_SIZE);
    const res = await mcp.callTool("sch_wire_batch", { items: chunk });
    batchCreated += res.created || 0;
    if (res.errors?.length) throw new Error(`sch_wire_batch chunk errors: ${JSON.stringify(res.errors)}`);
  }
  const batchRes = { created: batchCreated, chunks: Math.ceil(stubItems.length / CHUNK_SIZE) };
  console.log("sch_wire_batch:", JSON.stringify(batchRes));

  // 5. Wait for async wire cache to settle, save & verify 320/320 netlist + overlap + DRC + PCB check
  await verifyAndSnapshot(mcp, { info, schPageUuid, pcbUuid, schOnly, bomCheck, uniqueLcsc, secRes, connRes, stubItems });
}

async function main() {
  const mode = process.argv.includes("--verify-only") ? "verify" : process.argv.includes("--build") ? "build" : "help";
  const schOnly = process.argv.includes("--sch-only") || mode === "verify";
  const mcp = createMcpClient();
  try {
    const initRes = await mcp.init();
    console.log("Connected:", JSON.stringify(initRes?.serverInfo));
    if (mode === "build") await runBuildAndVerify(mcp, { schOnly });
    else if (mode === "verify") await runBuildAndVerify(mcp, { schOnly: true, verifyOnly: true });
    else console.log("Usage: node push_to_lceda_mcp.mjs --build [--sch-only] | --verify-only");
  } finally {
    await mcp.close();
  }
}

main().catch((err) => {
  console.error("FATAL:", err);
  process.exit(1);
});

