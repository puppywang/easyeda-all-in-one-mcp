import test from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { File } from "node:buffer";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFlow } from "../pcb-flow/flow.mjs";
import { normalizePcbSource, SOURCE_FINGERPRINT_STRATEGY } from "../pcb-flow/source-fingerprint.mjs";
import { inspectRouteEvidence, CLEARANCE_EVIDENCE_SCHEMA } from "../pcb-flow/route-evidence.mjs";
import { saveRouteJob, loadRouteJob } from "../pcb-flow/route-job.mjs";
import { routerExecutionStatus, routeExecutionFields } from "../pcb-flow/router-runtime.mjs";

const hash = data => createHash("sha256").update(data).digest("hex");
const target = { projectUuid: "p", documentUuid: "b" };
const source = '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"b","client":"saved","version":"1","updateTime":1}|\n' +
  '{"type":"COMPONENT","id":"u1","ticket":1}||{"x":10,"y":20,"footprintPrimitives":true}';
const dsn = '(pcb "job-original")\n', ses = '(session "job-original" (routes (network_out)))\n';

function fixture(t, { gate = true, execution = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "eda-saved-job-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const folder = join(dir, "backup"), liveDsn = join(dir, "input.dsn"), liveSes = join(dir, "output.ses");
  mkdirSync(folder);
  const backupFile = join(folder, "before.pcb-source.txt");
  writeFileSync(backupFile, source); writeFileSync(liveDsn, dsn); writeFileSync(liveSes, ses);
  const report = { schema: CLEARANCE_EVIDENCE_SCHEMA, inputDsnSha256: hash(dsn), outputSesSha256: hash(ses),
    baseline: [], output: [] };
  const evidenceText = JSON.stringify(report);
  writeFileSync(liveSes + ".violations.json", evidenceText);
  const fingerprint = { strategy: SOURCE_FINGERPRINT_STRATEGY, sha256: hash(normalizePcbSource(source, target.documentUuid)) };
  const before = { folder, identity: target, fingerprint,
    backup: { file: backupFile, rawSha256: hash(source), sha256: hash(source), identity: target, fingerprint } };
  const checked = inspectRouteEvidence({ dsnPath: liveDsn, sesPath: liveSes, totalViolations: 0, preExistingViolations: 0 });
  const router = { ok: true, incomplete: 0, violations: 0, totalViolations: 0, preExistingViolations: 0,
    preExistingReported: false, ...execution, gate, evidence: checked.summary, evidenceText, sesTxt: ses };
  const saved = saveRouteJob({ folder, before, dsnBytes: Buffer.from(dsn), router });
  let currentSource = source;
  const calls = [];
  const r = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, parentProjectUuid: "p", uuid: "b" }) },
    dmt_Pcb: { getCurrentPcbInfo: async () => ({ parentProjectUuid: "p", uuid: "b" }) },
    sys_FileManager: { getDocumentSource: async () => currentSource },
    pcb_PrimitiveLine: { getAll: async () => [] },
    pcb_PrimitiveArc: { getAllPrimitiveId: async () => [] },
    pcb_PrimitiveVia: { getAllPrimitiveId: async () => [] },
    pcb_Document: { importAutoRouteSesFile: async file => { calls.push(await file.text()); return true; } },
  };
  const flow = makeFlow({ evalFn: async src => new Function("window", "crypto", "TextEncoder", "File", "return (" + src + ")();")(
    { _EXTAPI_ROOT_: r }, webcrypto, TextEncoder, File), cdpSend: async () => {} });
  return { saved, before, router, liveDsn, liveSes, calls, flow, folder, setSource: value => { currentSource = value; } };
}

test("a completed read-only job retains its original artifacts and can import after mutable working outputs are replaced", async t => {
  const f = fixture(t);
  writeFileSync(f.liveDsn, "(pcb later-input)"); writeFileSync(f.liveSes, "(session later-output)");
  const job = loadRouteJob(f.saved.file, f.saved.sha256);
  assert.equal(readFileSync(job.artifacts.dsnPath, "utf8"), dsn);
  assert.equal(readFileSync(job.artifacts.sesPath, "utf8"), ses);
  const result = await f.flow.importRouting({ jobPath: f.saved.file, jobSha256: f.saved.sha256 });
  assert.deepEqual(f.calls, [ses]);
  assert.equal(result.imported.evidence.hashVerified, true);
  assert.equal(result.imported.evidence.newCount, 0);
  assert.equal(result.imported.clearVerification.pass, true);
  assert.deepEqual(result.job, { file: f.saved.file, sha256: f.saved.sha256 });
});

test("a changed PCB cannot acquire a fresh proof while importing an old job", async t => {
  const f = fixture(t);
  f.setSource(source.replace('"x":10', '"x":11'));
  await assert.rejects(f.flow.importRouting({ jobPath: f.saved.file, jobSha256: f.saved.sha256 }), /PCB content changed/);
  assert.deepEqual(f.calls, []);
});

test("an overwritten job or missing original job SHA is rejected before the page", async t => {
  const f = fixture(t);
  await assert.rejects(f.flow.importRouting({ jobPath: f.saved.file }), /original route-job SHA/);
  const changed = JSON.parse(readFileSync(f.saved.file, "utf8"));
  changed.target.projectUuid = "other";
  writeFileSync(f.saved.file, JSON.stringify(changed));
  await assert.rejects(f.flow.importRouting({ jobPath: f.saved.file, jobSha256: f.saved.sha256 }), /saved routing job changed/);
  assert.deepEqual(f.calls, []);
});

test("source backup corruption blocks saved-job import before page dispatch", async t => {
  const f = fixture(t);
  writeFileSync(f.before.backup.file, source + " corrupted");
  await assert.rejects(f.flow.importRouting({ jobPath: f.saved.file, jobSha256: f.saved.sha256 }), /source backup changed/);
  assert.deepEqual(f.calls, []);
});

test("an incomplete or failed original gate cannot become importable by re-reading unchanged files", async t => {
  const f = fixture(t, { gate: false });
  await assert.rejects(f.flow.importRouting({ jobPath: f.saved.file, jobSha256: f.saved.sha256 }), /original routing result must pass/);
  assert.deepEqual(f.calls, []);
});

test("a saved kernel timeout retains its original status and cannot be upgraded by later files", async t => {
  const execution = routerExecutionStatus({ status: 0, stdout: "Job 'fixture' finished with state: TIMED_OUT" }, true);
  const f = fixture(t, { execution });
  const original = readFileSync(f.saved.file);
  const job = loadRouteJob(f.saved.file, f.saved.sha256);
  assert.deepEqual(routeExecutionFields(job.router), routeExecutionFields(execution));
  assert.equal(job.router.ok, false);
  // Current working logs and session files cannot replace the status captured by the immutable job.
  writeFileSync(join(f.folder, "later.log"), "Job 'fixture' finished with state: COMPLETED");
  await assert.rejects(f.flow.importRouting({ jobPath: f.saved.file, jobSha256: f.saved.sha256 }), /own job time budget/);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(readFileSync(f.saved.file), original);
});

test("loading a legacy job preserves its bytes and does not invent a kernel completion state", t => {
  const f = fixture(t);
  const original = readFileSync(f.saved.file);
  const job = loadRouteJob(f.saved.file, f.saved.sha256);
  assert.deepEqual(routeExecutionFields(job.router), {});
  assert.deepEqual(readFileSync(f.saved.file), original);
});

test("saving again into the same job folder cannot overwrite the original archived artifacts", t => {
  const f = fixture(t);
  const original = readFileSync(f.saved.file);
  assert.throws(() => saveRouteJob({ folder: f.folder, before: f.before, dsnBytes: Buffer.from("new"),
    router: { ...f.router, sesTxt: "new" } }), /EEXIST/);
  assert.deepEqual(readFileSync(f.saved.file), original);
  const job = loadRouteJob(f.saved.file, f.saved.sha256);
  assert.equal(readFileSync(job.artifacts.dsnPath, "utf8"), dsn);
});
