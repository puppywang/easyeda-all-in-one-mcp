import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { runPython } from "../pcb-flow/run-python.mjs";
import { SOURCE_FINGERPRINT_PRELUDE } from "../pcb-flow/source-fingerprint.mjs";

const snapshot = readFileSync(new URL("../pcb-flow/js/snapshot_document.js", import.meta.url), "utf8");
const checker = fileURLToPath(new URL("./fab_assembly.py", import.meta.url));

// Reuse the same document and fingerprint checks as pcb-flow, without sending source back over CDP.
export async function fabSnapshot(evaluate, withSource, expected) {
  return evaluate(`async () => {
    const r = window._EXTAPI_ROOT_;
    ${SOURCE_FINGERPRINT_PRELUDE}
    const { identity, fingerprint } = await (${snapshot})(${JSON.stringify({ expected, withSource })});
    return { identity, fingerprint };
  }`, "pcb");
}

export async function checkFab(sources, outDir, prefix, assembly) {
  const missing = ["gerber", "bom", "cpl"].filter(k => !sources[k]);
  if (missing.length) return { status: "blocked", error: "Missing from current export: " + missing.join(", ") };
  const output = join(outDir, prefix + "_assembly-only_" + randomUUID() + ".zip");
  try {
    const raw = await runPython(process.env.PYTHON || "python", checker,
      [JSON.stringify({ sources, assembly, output })], { timeoutMs: 30000, flags: ["-I", "-B", "-X", "utf8"] });
    return JSON.parse(raw);
  } catch (e) {
    return { status: "blocked", error: e.message };
  }
}
