// Bind complete physical-clearance sets to the exact DSN and SES bytes.
import { readFileSync, existsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";

export const CLEARANCE_EVIDENCE_SCHEMA = "freerouting-clearance-diff/v1";
export const ROUTE_IMPORT_PROOF_SCHEMA = "pcb-route-import/v1";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const sha = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;

export function parseRouterClearanceLog(log) {
  const pre = log.match(/Board has (\d+) pre-existing clearance/);
  const matches = [...log.matchAll(/incomplete connections: (\d+), clearance violations: (\d+)|\((\d+) unrouted and (\d+) violations\)/g)];
  const last = matches[matches.length - 1];
  return { incomplete: last ? Number(last[1] ?? last[3]) : null,
    totalViolations: last ? Number(last[2] ?? last[4]) : null,
    preExistingViolations: pre ? Number(pre[1]) : 0, preExistingReported: !!pre };
}

export function validateClearanceEvidence(report, { inputDsnSha256, outputSesSha256,
  totalViolations, preExistingViolations = 0, preExistingReported = false } = {}) {
  const summary = { schema: report?.schema ?? null, hashVerified: false,
    baselineCount: null, outputCount: null, newCount: null, resolvedCount: null, pass: false };
  const reject = error => ({ ...summary, error });
  if (report?.schema !== CLEARANCE_EVIDENCE_SCHEMA) return reject("Unsupported or missing clearance evidence schema.");
  if (!sha(inputDsnSha256) || !sha(outputSesSha256) ||
      !sha(report.inputDsnSha256) || !sha(report.outputSesSha256) ||
      report.inputDsnSha256 !== inputDsnSha256 || report.outputSesSha256 !== outputSesSha256) {
    return reject("Clearance evidence does not match the current DSN and SES hashes.");
  }
  summary.hashVerified = true;
  function keys(rows, name) {
    if (!Array.isArray(rows) || rows.length > 100000) throw new Error("Invalid " + name + " clearance evidence array.");
    const unique = new Set();
    for (const row of rows) {
      if (!row || !["clearance", "hole-to-hole"].includes(row.type) || !count(row.layer) ||
          typeof row.identity !== "string" || row.identity.length === 0 || row.identity.length > 1000000) {
        throw new Error("Invalid " + name + " clearance identity.");
      }
      const key = JSON.stringify([row.type, row.layer, row.identity]);
      if (unique.has(key)) throw new Error("Duplicate " + name + " clearance identity.");
      unique.add(key);
    }
    return unique;
  }
  let baseline, output;
  try { baseline = keys(report.baseline, "baseline"); output = keys(report.output, "output"); }
  catch (e) { return reject(e.message); }
  Object.assign(summary, { baselineCount: baseline.size, outputCount: output.size,
    newCount: [...output].filter(key => !baseline.has(key)).length,
    resolvedCount: [...baseline].filter(key => !output.has(key)).length });
  if (!count(totalViolations) || totalViolations !== output.size) return reject("Router final violation count differs from the complete output evidence.");
  if (preExistingReported && (!count(preExistingViolations) || preExistingViolations !== baseline.size)) {
    return reject("Router input violation count differs from the complete baseline evidence.");
  }
  if (summary.newCount !== 0) return reject("The route introduced " + summary.newCount + " physical clearance violation(s).");
  return { ...summary, pass: true };
}

export function inspectRouteEvidence({ dsnPath, sesPath, evidenceFile = sesPath + ".violations.json",
  totalViolations, preExistingViolations = 0, preExistingReported = false, expectedInputSha256, expectedOutputSha256 }) {
  let input, output, inputDsnSha256, outputSesSha256, evidenceText, evidenceSha256;
  const absent = { schema: null, hashVerified: false, baselineCount: null, outputCount: null,
    newCount: null, resolvedCount: null, pass: false };
  try {
    input = readFileSync(dsnPath); output = readFileSync(sesPath);
    inputDsnSha256 = hash(input); outputSesSha256 = hash(output);
  } catch (e) {
    return { summary: { ...absent, error: "Cannot bind routing artifacts: " + e.message }, evidenceFile };
  }
  if ((expectedInputSha256 && expectedInputSha256 !== inputDsnSha256) ||
      (expectedOutputSha256 && expectedOutputSha256 !== outputSesSha256)) {
    return { summary: { ...absent, evidenceFile, inputDsnSha256, outputSesSha256,
      error: "Routing artifacts differ from the hashes captured for this job." }, evidenceFile, sesText: output.toString("utf8") };
  }
  let summary;
  if (existsSync(evidenceFile)) {
    try {
      if (statSync(evidenceFile).size > 32 * 1024 * 1024) throw new Error("Clearance evidence file exceeds 32 MiB.");
      const reportBytes = readFileSync(evidenceFile);
      evidenceSha256 = hash(reportBytes); evidenceText = reportBytes.toString("utf8");
      const report = JSON.parse(evidenceText.replace(/^\uFEFF/, ""));
      summary = validateClearanceEvidence(report, { inputDsnSha256, outputSesSha256,
        totalViolations, preExistingViolations, preExistingReported });
    } catch (e) {
      summary = { ...absent, error: "Cannot read complete clearance evidence: " + e.message };
    }
  } else if (preExistingViolations === 0 && totalViolations === 0) {
    // Legacy engines may have no sidecar. Only their absolute zero/zero path remains admissible.
    summary = { ...absent, baselineCount: 0, outputCount: 0, newCount: 0, resolvedCount: 0,
      pass: true, policy: "legacy-zero-total" };
  } else {
    summary = { ...absent, error: "Nonzero or unknown clearance counts require DSN/SES-bound complete violation evidence." };
  }
  summary = { ...summary, evidenceFile, inputDsnSha256, outputSesSha256, ...(evidenceSha256 ? { evidenceSha256 } : {}) };
  const proof = summary.pass ? { schema: ROUTE_IMPORT_PROOF_SCHEMA, inputDsnSha256, outputSesSha256,
    clearance: { schema: summary.schema, hashVerified: summary.hashVerified, policy: summary.policy,
      baselineCount: summary.baselineCount, outputCount: summary.outputCount, newCount: summary.newCount, pass: true } } : null;
  return { summary, proof, evidenceFile, evidenceText, sesText: output.toString("utf8") };
}

// Serialized into the page. The host already checked both artifact files and the complete set difference.
export async function verifySesImportProof(ses, proof) {
  const c = proof?.clearance;
  const isHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  const isCount = value => Number.isSafeInteger(value) && value >= 0;
  if (proof?.schema !== "pcb-route-import/v1" || proof.incomplete !== 0 ||
      !isHash(proof.inputDsnSha256) || !isHash(proof.outputSesSha256) ||
      c?.pass !== true || !isCount(c.baselineCount) || !isCount(c.outputCount) || c.newCount !== 0) {
    throw new Error("A verified routing artifact proof is required before importing SES.");
  }
  if (c.schema === "freerouting-clearance-diff/v1") {
    if (c.hashVerified !== true) throw new Error("The routing clearance evidence hashes were not verified.");
  } else if (!(c.schema === null && c.hashVerified === false && c.policy === "legacy-zero-total" &&
               c.baselineCount === 0 && c.outputCount === 0)) {
    throw new Error("Only a verified violation set difference or legacy absolute zero clearance can be imported.");
  }
  if (proof.validationRequired === true || proof.validation) {
    const v = proof.validation;
    if (proof.validationRequired !== true || v?.required !== true || v.pass !== true || v.schema !== "usb3-route-validation/v1" ||
      v.layered?.pass !== true || v.copper?.pass !== true || v.layered.pairCount !== 20 ||
      v.layered.pathComparisonCount !== 21 || v.layered.txChannelCount !== 5 ||
      ![v.policySha256, v.sidecarSha256, v.jobSha256, v.reports?.layered?.sha256, v.reports?.copper?.sha256].every(isHash) ||
      v.inputDsnSha256 !== proof.inputDsnSha256 || v.outputSesSha256 !== proof.outputSesSha256) {
      throw new Error("The job requires bound independent endpoint-path validation before importing SES.");
    }
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ses));
  const actual = [...new Uint8Array(digest)].map(v => v.toString(16).padStart(2, "0")).join("");
  if (actual !== proof.outputSesSha256) throw new Error("SES text differs from the verified routing artifact; no copper was removed.");
}

export const ROUTE_IMPORT_PROOF_PRELUDE = verifySesImportProof.toString() + "\n";
