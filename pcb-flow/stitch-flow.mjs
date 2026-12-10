import { readFileSync, writeFileSync, mkdirSync, statSync, existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { canonicalJson, geometryDigest, footprintUuid, footprintRecords, footprintSourceFromExport, sha256, STITCH_SCHEMA } from "./stitch-data.mjs";
import { makeStitchPlan } from "./stitch-plan.mjs";
import { readStitchSnapshot, readStitchPoured } from "./stitch-read.mjs";
import * as execution from "./stitch-execution.mjs";
import { ROUTING_CLEAR_PRELUDE } from "./routing-clear.mjs";

export const STITCH_PRELUDE = ROUTING_CLEAR_PRELUDE + "\n" +
  [readStitchPoured, readStitchSnapshot, ...Object.values(execution)].map(fn => fn.toString()).join("\n");

export function createStitchFlow({ run, snapshotDocument, readSpec }) {
  const expected = before => ({ ...before.identity, fingerprint: before.fingerprint });
  const json = (file, max = 8 * 1024 * 1024) => {
    if (statSync(file).size > max) throw new Error("Stitch artifact exceeds its size limit.");
    return JSON.parse(readFileSync(file, "utf8"));
  };
  const writeNew = (file, value) => {
    const text = JSON.stringify(value, null, 2) + "\n";
    writeFileSync(file, text, { encoding: "utf8", flag: "wx" });
    return sha256(text);
  };
  const journalFile = (dir, id) => {
    if (!/^[a-f0-9-]{16,64}$/.test(id)) throw new Error("Invalid stitch transaction ID.");
    const folder = join(dir, "work", "stitch-transactions");
    mkdirSync(folder, { recursive: true });
    return join(folder, id + ".json");
  };
  const saveReceipt = (dir, id, receipt) => {
    const file = journalFile(dir, id), old = existsSync(file) ? json(file) : { transactionId: id };
    const tmp = file + "." + randomUUID() + ".tmp";
    writeFileSync(tmp, JSON.stringify({ ...old, latest: receipt, updated: new Date().toISOString() }, null, 2) + "\n",
      { flag: "wx", encoding: "utf8" });
    renameSync(tmp, file);
    return { ...receipt, journalPath: file };
  };
  async function collect(before) {
    const args = { expected: expected(before) };
    const header = await run("stitch_read.js", { ...args, mode: "header" });
    const components = [];
    for (let i = 0; i < header.components.length; i += 8) {
      const batch = await run("stitch_read.js", { ...args, mode: "pins", components: header.components.slice(i, i + 8) });
      components.push(...batch.components);
    }
    const needed = new Set(components.map(footprintUuid));
    if ([...needed].some(v => typeof v !== "string" || !v)) throw new Error("A current component has no footprint UUID.");
    const footprints = new Map();
    for (const f of header.footprintSources || []) {
      if (!needed.has(f.footprintUuid)) continue;
      if (footprints.has(f.footprintUuid)) throw new Error("The public footprint-source list contains duplicate UUIDs.");
      footprintRecords(f.documentSource, f.footprintUuid);
      footprints.set(f.footprintUuid, f);
    }
    const missing = [...needed].filter(id => !footprints.has(id));
    for (let i = 0; i < missing.length; i += 2) {
      const batch = await run("stitch_read.js", { ...args, mode: "footprints", uuids: missing.slice(i, i + 2) });
      for (const f of batch.exports) footprints.set(f.footprintUuid, {
        footprintUuid: f.footprintUuid, documentSource: footprintSourceFromExport(f.base64, f.footprintUuid)
      });
    }
    const end = await run("snapshot_document.js", { expected: before.identity, withSource: true });
    if (end.fingerprint.strategy !== before.fingerprint.strategy || end.fingerprint.sha256 !== before.fingerprint.sha256)
      throw new Error("The PCB changed while stitching geometry was being collected.");
    const source = readFileSync(before.backup.file, "utf8");
    if (sha256(source) !== before.backup.rawSha256) throw new Error("Stitching source backup changed.");
    return { identity: before.identity, fingerprint: before.fingerprint, source, components, rules: header.rules,
      poured: header.poured, footprintSources: [...footprints.values()],
      footprintSourceWarning: missing.length
        ? "Used verified public per-footprint export for " + missing.length + " referenced footprints; document-wide source data was unavailable or incomplete."
        : null };
  }
  async function poll(dir, id, initial) {
    let receipt = initial;
    const until = Date.now() + 25000;
    while (receipt.running && Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 750));
      receipt = await run("stitch_execute.js", { mode: "status", transactionId: id });
      saveReceipt(dir, id, receipt);
    }
    return saveReceipt(dir, id, receipt);
  }
  return async function stitch(dir, { dryRun = true, planPath, planSha256, transactionId, rollback = false } = {}) {
    if (transactionId) {
      if (planPath) throw new Error("Status/rollback uses transactionId and does not accept another plan.");
      const mode = rollback ? "rollback" : "status";
      const receipt = await run("stitch_execute.js", { mode, transactionId, planSha256 });
      return poll(dir, transactionId, receipt);
    }
    if (rollback) throw new Error("Rollback requires the original transactionId and planSha256.");
    const spec = readSpec(dir);
    if (dryRun) {
      if (planPath || planSha256) throw new Error("A dry-run creates a fresh plan; omit old plan arguments.");
      const before = await snapshotDocument(dir, "stitch-plan", true, spec.target);
      const snapshot = await collect(before);
      const plan = makeStitchPlan(snapshot, spec);
      const snapshotPath = join(before.folder, "stitch-snapshot.json");
      const snapshotSha256 = writeNew(snapshotPath, snapshot);
      plan.binding = { sourceBackup: before.backup, snapshotPath, snapshotSha256, captured: new Date().toISOString() };
      const file = join(before.folder, "stitch-plan.json"), hash = writeNew(file, plan);
      return { state: "planned", executed: false, pass: plan.pass, dryRun: true, planPath: file, planSha256: hash,
        identity: plan.identity, fingerprint: plan.fingerprint, rules: plan.rules, geometry: plan.geometry,
        targets: plan.results, viaCount: plan.operations.length,
        lineCount: plan.operations.reduce((n, op) => n + op.lines.length, 0), backup: before.backup,
        warning: snapshot.footprintSourceWarning };
    }
    if (!planPath || !/^[a-f0-9]{64}$/.test(planSha256 || "")) throw new Error("Applying stitching requires the completed dry-run planPath and planSha256.");
    if (statSync(planPath).size > 8 * 1024 * 1024) throw new Error("Stitch plan exceeds its size limit.");
    const planBytes = readFileSync(planPath);
    if (sha256(planBytes) !== planSha256) throw new Error("Stitch plan hash changed.");
    const plan = JSON.parse(planBytes.toString("utf8"));
    if (plan.schema !== STITCH_SCHEMA || plan.pass !== true) throw new Error("Every requested target must pass its dry-run before any stitching is applied.");
    if (spec.target && (spec.target.projectUuid !== plan.identity.projectUuid || spec.target.documentUuid !== plan.identity.documentUuid))
      throw new Error("Floorplan target differs from the plan.");
    const before = await snapshotDocument(dir, "stitch-apply", true, plan.identity);
    if (canonicalJson(before.fingerprint) !== canonicalJson(plan.fingerprint)) throw new Error("PCB source changed after the dry-run; create a new plan.");
    const snapshot = await collect(before);
    if (geometryDigest(snapshot) !== plan.geometrySha256) throw new Error("Actual pads, footprints, rules, or filled copper changed after the dry-run.");
    const regenerated = makeStitchPlan(snapshot, spec);
    for (const key of ["identity", "fingerprint", "settingsSha256", "rules", "operations", "pass"])
      if (canonicalJson(regenerated[key]) !== canonicalJson(plan[key])) throw new Error("Stitch plan no longer matches the current validated " + key + ".");
    const id = randomUUID(), journal = journalFile(dir, id);
    writeNew(journal, { schema: "easyeda-stitch-intent/v1", transactionId: id, planPath, planSha256,
      backup: before.backup, expected: expected(before), created: new Date().toISOString() });
    let receipt;
    try {
      receipt = await run("stitch_execute.js", { mode: "apply", transactionId: id, planSha256, plan });
    } catch (error) {
      return saveReceipt(dir, id, { state: "dispatch_unknown", running: null, pass: false, transactionId: id,
        planSha256, error: error.message, next: "Read this transactionId. Do not resubmit the plan while the dispatch is uncertain." });
    }
    try { return await poll(dir, id, receipt); }
    catch (error) {
      return saveReceipt(dir, id, { ...receipt, pass: false, state: "status_unknown", error: error.message,
        next: "Read this transactionId. An editor operation may still be running; no write was replayed." });
    }
  };
}
