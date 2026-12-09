// A completed read-only routing job is an immutable import request when paired with its returned SHA.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { routeExecutionFields } from "./router-runtime.mjs";
import { saveRouteValidation } from "./route-validation.mjs";

export const ROUTE_JOB_SCHEMA = "easyeda-route-job/v1";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const isHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function saveRouteJob({ folder, before, dsnBytes, router, validation }) {
  folder = resolve(folder);
  mkdirSync(folder, { recursive: true });
  const dsnPath = join(folder, "input_prepared.dsn"), sesPath = join(folder, "output.ses");
  const evidenceFile = sesPath + ".violations.json";
  writeFileSync(dsnPath, dsnBytes, { flag: "wx" });
  writeFileSync(sesPath, router.sesTxt || "", { encoding: "utf8", flag: "wx" });
  if (typeof router.evidenceText === "string") writeFileSync(evidenceFile, router.evidenceText, { encoding: "utf8", flag: "wx" });
  const job = { schema: ROUTE_JOB_SCHEMA, created: new Date().toISOString(),
    target: before.identity, fingerprint: before.fingerprint, backup: before.backup,
    artifacts: { dsnPath, sesPath, evidenceFile }, validation: saveRouteValidation(folder, validation),
    router: { engine: router.engine, version: router.version, seed: router.seed,
      ok: router.ok, ...routeExecutionFields(router), incomplete: router.incomplete, violations: router.violations,
      totalViolations: router.totalViolations, preExistingViolations: router.preExistingViolations,
      preExistingReported: router.preExistingReported, gate: router.gate, validation: router.validation,
      evidence: { ...router.evidence, evidenceFile } } };
  const file = join(folder, "route-job.json"), bytes = Buffer.from(JSON.stringify(job, null, 2), "utf8");
  writeFileSync(file, bytes, { flag: "wx" });
  return { file, sha256: hash(bytes), schema: ROUTE_JOB_SCHEMA,
    ...(job.validation ? { validation: { required: true, policySha256: job.validation.policySha256,
      workDir: job.validation.workDir, inputs: job.validation.inputs } } : {}) };
}

export function loadRouteJob(jobPath, jobSha256) {
  if (!isHash(jobSha256)) throw new Error("The original route-job SHA returned by the routing tool is required.");
  const bytes = readFileSync(jobPath);
  if (hash(bytes) !== jobSha256) throw new Error("The saved routing job changed; no PCB operation was issued.");
  const job = JSON.parse(bytes.toString("utf8"));
  if (job?.schema !== ROUTE_JOB_SCHEMA || !job.target?.projectUuid || !job.target?.documentUuid ||
      job.fingerprint?.strategy !== "easyeda-pcb-dochead-v1" || !isHash(job.fingerprint.sha256) ||
      !job.artifacts?.dsnPath || !job.artifacts?.sesPath || !job.router || !job.backup?.file ||
      !isHash(job.backup.rawSha256)) throw new Error("The saved routing job is incomplete or unsupported.");
  if (job.backup.identity?.projectUuid !== job.target.projectUuid ||
      job.backup.identity?.documentUuid !== job.target.documentUuid ||
      job.backup.fingerprint?.strategy !== job.fingerprint.strategy || job.backup.fingerprint?.sha256 !== job.fingerprint.sha256) {
    throw new Error("The routing job and its source backup identities or fingerprints differ.");
  }
  if (hash(readFileSync(job.backup.file)) !== job.backup.rawSha256) {
    throw new Error("The original PCB source backup changed; no PCB operation was issued.");
  }
  return job;
}
