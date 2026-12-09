import test from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLEARANCE_EVIDENCE_SCHEMA, validateClearanceEvidence, inspectRouteEvidence,
  parseRouterClearanceLog, verifySesImportProof } from "../pcb-flow/route-evidence.mjs";
import { canImportRoute } from "../pcb-flow/router-runtime.mjs";
import { importRoutedSession } from "../pcb-flow/import-routing.mjs";

const hash = text => createHash("sha256").update(text).digest("hex");
const dsn = '(pcb "bound-test")\n', ses = '(session "bound-test" (routes (network_out)))\n';
const old = Array.from({ length: 4 }, (_, layer) => ({ type: "clearance", layer,
  identity: "Pin:npth-geometry|Pin:gnd-geometry|bbox:1,2,3,4|required:6050|actual:4111.1573" }));
const binding = { inputDsnSha256: hash(dsn), outputSesSha256: hash(ses),
  totalViolations: 4, preExistingViolations: 4, preExistingReported: true };
const report = (baseline = old, output = old) => ({ schema: CLEARANCE_EVIDENCE_SCHEMA,
  inputDsnSha256: hash(dsn), outputSesSha256: hash(ses), baseline, output });
const verifiedPageProof = new Function("crypto", "TextEncoder", "return (" + verifySesImportProof.toString() + ");")(webcrypto, TextEncoder);

function artifacts(t, { sidecar = report(), total = 4, pre = 4, incomplete = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "eda-clearance-proof-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dsnPath = join(dir, "input.dsn"), sesPath = join(dir, "output.ses"), evidenceFile = sesPath + ".violations.json";
  writeFileSync(dsnPath, dsn); writeFileSync(sesPath, ses);
  if (sidecar !== null) writeFileSync(evidenceFile, typeof sidecar === "string" ? sidecar : JSON.stringify(sidecar));
  const initialEvidence = inspectRouteEvidence({ dsnPath, sesPath, evidenceFile,
    totalViolations: total, preExistingViolations: pre, preExistingReported: true }).summary;
  return { dsnPath, sesPath, evidenceFile, totalViolations: total, preExistingViolations: pre, preExistingReported: true,
    router: { ok: true, incomplete, violations: initialEvidence.newCount, totalViolations: total, evidence: initialEvidence,
      preExistingViolations: pre, preExistingReported: true }, expected: { projectUuid: "p", documentUuid: "b" } };
}

test("router parsing retains absolute counts and selects the last terminal record across supported log formats", () => {
  const parsed = parseRouterClearanceLog("Board has 4 pre-existing clearance violations.\n" +
    "incomplete connections: 20, clearance violations: 9\ncompleted (0 unrouted and 4 violations)");
  assert.deepEqual(parsed, { incomplete: 0, totalViolations: 4, preExistingViolations: 4, preExistingReported: true });
  assert.equal(parseRouterClearanceLog("no final result").totalViolations, null);
});

test("the same four physical baseline conflicts pass only with matching DSN and SES hashes", () => {
  const result = validateClearanceEvidence(report(), binding);
  assert.equal(result.pass, true);
  assert.equal(result.hashVerified, true);
  assert.deepEqual([result.baselineCount, result.outputCount, result.newCount, result.resolvedCount], [4, 4, 0, 0]);
});

test("removing one old violation and adding one new violation at the same total is rejected", () => {
  const output = structuredClone(old);
  output[0].identity = output[0].identity.replace("4111.1573", "3000");
  const result = validateClearanceEvidence(report(old, output), binding);
  assert.equal(result.pass, false);
  assert.equal(result.newCount, 1);
  assert.equal(result.resolvedCount, 1);
  assert.equal(result.outputCount, result.baselineCount);
});

test("layer and violation type remain part of identity even when object signatures are unchanged", () => {
  for (const change of [{ layer: 9 }, { type: "hole-to-hole" }]) {
    const output = structuredClone(old); Object.assign(output[0], change);
    const result = validateClearanceEvidence(report(old, output), binding);
    assert.equal(result.pass, false);
    assert.equal(result.newCount, 1);
  }
});

test("a genuine reduction is allowed only with complete bound evidence, never by subtracting counts", () => {
  const result = validateClearanceEvidence(report(old, old.slice(1)), { ...binding, totalViolations: 3 });
  assert.equal(result.pass, true);
  assert.equal(result.newCount, 0);
  assert.equal(result.resolvedCount, 1);
  assert.equal(canImportRoute({ ok: true, incomplete: 0, violations: -1, preExistingViolations: 4, totalViolations: 3 }), false);
  assert.equal(canImportRoute({ ok: true, incomplete: 0, violations: 0, preExistingViolations: 4, totalViolations: 3, evidence: result }), true);
});

test("wrong DSN or SES bindings, invalid schemas and missing records fail closed", () => {
  for (const change of [{ inputDsnSha256: "0".repeat(64) }, { outputSesSha256: "0".repeat(64) },
    { schema: "count-subtraction/v0" }, { baseline: undefined }, { output: undefined }]) {
    const result = validateClearanceEvidence({ ...report(), ...change }, binding);
    assert.equal(result.pass, false);
  }
});

test("duplicate or malformed physical identities cannot make incomplete evidence look complete", () => {
  for (const changed of [
    report([old[0], old[0]], old), report(old, [old[0], old[0]]),
    report(old, [{ ...old[0], layer: -1 }]), report(old, [{ ...old[0], identity: "" }]),
    report(old, [{ ...old[0], type: "ignored-warning" }]),
  ]) assert.equal(validateClearanceEvidence(changed, binding).pass, false);
});

test("reported raw counts are cross-checked but an omitted input count does not discard a complete baseline", () => {
  assert.equal(validateClearanceEvidence(report(), { ...binding, totalViolations: 3 }).pass, false);
  assert.equal(validateClearanceEvidence(report(), { ...binding, preExistingViolations: 3 }).pass, false);
  assert.equal(validateClearanceEvidence(report(), { ...binding, preExistingViolations: 0, preExistingReported: false }).pass, true);
  assert.equal(validateClearanceEvidence(report(), { ...binding, totalViolations: null }).pass, false);
});

test("legacy zero/zero can be inspected; nonzero or unknown counts require a sidecar", t => {
  const f = artifacts(t, { sidecar: null, total: 0, pre: 0 });
  const valid = inspectRouteEvidence(f);
  assert.equal(valid.summary.pass, true);
  assert.equal(valid.summary.policy, "legacy-zero-total");
  assert.equal(valid.summary.hashVerified, false);
  for (const counts of [{ totalViolations: 4, preExistingViolations: 4 },
    { totalViolations: 0, preExistingViolations: 4 }, { totalViolations: null }]) {
    assert.equal(inspectRouteEvidence({ ...f, ...counts }).summary.pass, false);
  }
});

test("an existing corrupt sidecar never falls back to a zero-count log", t => {
  const f = artifacts(t, { sidecar: "{bad JSON", total: 0, pre: 0 });
  assert.equal(inspectRouteEvidence(f).summary.pass, false);
  writeFileSync(f.evidenceFile, JSON.stringify({ ...report([], []), outputSesSha256: "0".repeat(64) }));
  assert.equal(inspectRouteEvidence(f).summary.pass, false);
});

test("import rechecks both files and the sidecar before any page operation", async t => {
  const f = artifacts(t);
  const initially = inspectRouteEvidence(f);
  assert.equal(initially.summary.pass, true);
  const mutations = [
    [f.dsnPath, dsn + "; changed\n"], [f.sesPath, ses + "; changed\n"],
    [f.evidenceFile, JSON.stringify(report(old, [{ ...old[0], identity: "new-geometry" }, ...old.slice(1)]))],
  ];
  for (const [path, value] of mutations) {
    const original = readFileSync(path);
    writeFileSync(path, value);
    const calls = [];
    await assert.rejects(importRoutedSession(async name => { calls.push(name); }, f));
    assert.deepEqual(calls, []);
    writeFileSync(path, original);
  }
});

test("replacing DSN, SES and evidence with another internally consistent bundle still cannot import", async t => {
  const f = artifacts(t), calls = [];
  const otherDsn = dsn + "; another board input\n", otherSes = ses + "; another output\n";
  writeFileSync(f.dsnPath, otherDsn); writeFileSync(f.sesPath, otherSes);
  writeFileSync(f.evidenceFile, JSON.stringify({ ...report(), inputDsnSha256: hash(otherDsn), outputSesSha256: hash(otherSes) }));
  assert.equal(inspectRouteEvidence(f).summary.pass, true);
  await assert.rejects(importRoutedSession(async name => { calls.push(name); }, f), /changed after the verified router result/);
  assert.deepEqual(calls, []);
});

test("removing an original zero-baseline sidecar cannot downgrade a saved job to legacy validation", async t => {
  const f = artifacts(t, { sidecar: report([], []), total: 0, pre: 0 }), calls = [];
  rmSync(f.evidenceFile);
  assert.equal(inspectRouteEvidence(f).summary.policy, "legacy-zero-total");
  await assert.rejects(importRoutedSession(async name => { calls.push(name); }, f), /Clearance evidence changed/);
  assert.deepEqual(calls, []);
});

test("a DSN changed during a job is rejected even when the new bundle is internally consistent", t => {
  const f = artifacts(t), changedDsn = dsn + "; changed while running";
  writeFileSync(f.dsnPath, changedDsn);
  writeFileSync(f.evidenceFile, JSON.stringify({ ...report(), inputDsnSha256: hash(changedDsn) }));
  const result = inspectRouteEvidence({ ...f, expectedInputSha256: hash(dsn) });
  assert.equal(result.summary.pass, false);
  assert.match(result.summary.error, /hashes captured for this job/);
});

test("valid nonzero baseline imports exactly the verified SES and returns auditable evidence", async t => {
  const f = artifacts(t);
  const calls = [];
  const result = await importRoutedSession(async (name, args) => {
    calls.push(name);
    if (name === "import_ses.js") {
      assert.equal(args.ses, ses);
      assert.equal(args.routingProof.incomplete, 0);
      await verifiedPageProof(args.ses, args.routingProof);
      return { cleared: {}, widths: { "5": 1, "9.5": 1 } };
    }
    assert.equal(name, "snapshot_document.js");
    return { identity: f.expected };
  }, f);
  assert.deepEqual(calls, ["import_ses.js", "snapshot_document.js"]);
  assert.equal(result.evidence.hashVerified, true);
  assert.equal(result.evidence.baselineCount, 4);
  assert.equal(result.evidence.outputCount, 4);
  assert.equal(result.evidence.newCount, 0);
  assert.equal(result.evidenceFile, f.evidenceFile);
  assert.equal(result.widthPolicy, "ses");
});

test("missing route completion or a failed scoring gate blocks import even with a clean physical difference", async t => {
  const f = artifacts(t);
  for (const override of [{ incomplete: 1 }, { incomplete: null }, { gate: false }, { ok: false }]) {
    const calls = [];
    await assert.rejects(importRoutedSession(async name => { calls.push(name); }, { ...f, router: { ...f.router, ...override } }));
    assert.deepEqual(calls, []);
  }
});

test("the page rejects a missing proof, replaced SES text, or unverified nonzero baseline before clearing", async t => {
  const f = artifacts(t);
  const proof = { ...inspectRouteEvidence(f).proof, incomplete: 0 };
  await assert.rejects(verifiedPageProof(ses, null), /verified routing artifact proof/);
  await assert.rejects(verifiedPageProof(ses + " ", proof), /SES text differs/);
  await assert.rejects(verifiedPageProof(ses, { ...proof, clearance: { ...proof.clearance, hashVerified: false } }), /not verified/);
  await assert.rejects(verifiedPageProof(ses, { ...proof, clearance: { ...proof.clearance, newCount: 1 } }), /verified routing artifact proof/);
});
