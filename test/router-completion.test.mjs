import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeRuns } from "../pcb-flow/flow.mjs";
import { parseRouterClearanceLog } from "../pcb-flow/route-evidence.mjs";
import { parseRouterCompletionLog, routerExecutionStatus, routeImportGate, canImportRoute } from "../pcb-flow/router-runtime.mjs";

const timeoutLog = readFileSync(new URL("./fixtures/router-soft-timeout.log", import.meta.url), "utf8");
const good = { ok: true, incomplete: 0, violations: 0, totalViolations: 0, preExistingViolations: 0 };
const codes = run => routeImportGate(run).reasons.map(reason => reason.code);

test("sanitized real log distinguishes a kernel timeout from a successful process exit", () => {
  const result = routerExecutionStatus({ status: 0, stdout: timeoutLog }, true);
  assert.deepEqual(result, { processExitCode: 0, processSignal: null, processTimedOut: false, processError: null,
    kernelState: "TIMED_OUT", kernelStatusReported: true, kernelTimedOut: true,
    timedOut: true, sessionAvailable: true, ok: false });
  const counts = parseRouterClearanceLog(timeoutLog);
  assert.equal(counts.incomplete, 34);
  assert.equal(counts.totalViolations, 4);
  const gate = routeImportGate({ ...good, ...result, incomplete: counts.incomplete });
  assert.equal(gate.pass, false);
  assert.deepEqual(gate.reasons.map(reason => reason.code), ["KERNEL_TIMEOUT", "UNROUTED_CONNECTIONS"]);
  assert.equal(gate.reasons[1].count, 34);
});

test("a timeout is blocked even when its saved result has zero unrouted connections", () => {
  const result = routerExecutionStatus({ status: 0, stdout: timeoutLog }, true);
  assert.equal(canImportRoute({ ...good, ...result }), false);
  assert.deepEqual(codes({ ...good, ...result }), ["KERNEL_TIMEOUT"]);
});

test("the specific timeout-stage message is sufficient when the final job line is missing", () => {
  for (const text of ["Auto-routing stage completed with timeout", "Auto-routing completed with timeout"]) {
    const result = routerExecutionStatus({ status: 0, stdout: text }, true);
    assert.equal(result.kernelState, null);
    assert.equal(result.kernelStatusReported, false);
    assert.equal(result.kernelTimedOut, true);
    assert.equal(result.ok, false);
  }
  assert.equal(parseRouterCompletionLog("Configured timeout is 360 seconds").kernelTimedOut, false);
});

test("a hard process deadline and a process error have distinct timeout semantics", () => {
  const hard = routerExecutionStatus({ status: null, signal: "SIGKILL", timedOut: true,
    error: new Error("hard process deadline"), stdout: "" }, true);
  assert.equal(hard.processTimedOut, true);
  assert.equal(hard.kernelTimedOut, false);
  assert.equal(hard.timedOut, true);
  assert.equal(hard.ok, false);
  assert.ok(codes({ ...good, ...hard }).includes("PROCESS_TIMEOUT"));
  const failed = routerExecutionStatus({ status: null, error: new Error("spawn ENOENT"), stdout: "" }, false);
  assert.equal(failed.timedOut, false);
  assert.equal(failed.processTimedOut, false);
  assert.match(failed.processError, /ENOENT/);
  assert.equal(failed.ok, false);
});

test("explicit abnormal kernel terminal states fail closed despite exit 0", () => {
  for (const state of ["CANCELLED", "TERMINATED", "FAILED", "INVALID"]) {
    const result = routerExecutionStatus({ status: 0, stdout: `Job 'fixture' finished with state: ${state}` }, true);
    assert.equal(result.ok, false);
    assert.equal(result.timedOut, false);
    assert.ok(codes({ ...good, ...result }).includes("KERNEL_NOT_COMPLETED"));
  }
});

test("normal completion passes, but a later normal line cannot erase an explicit timeout", () => {
  const text = "Job 'fixture' finished with state: COMPLETED";
  const result = routerExecutionStatus({ status: 0, stdout: text }, true);
  assert.equal(result.ok, true);
  assert.equal(canImportRoute({ ...good, ...result }), true);
  const contradictory = routerExecutionStatus({ status: 0, stdout: timeoutLog + text }, true);
  assert.equal(contradictory.kernelState, "COMPLETED");
  assert.equal(contradictory.kernelTimedOut, true);
  assert.equal(canImportRoute({ ...good, ...contradictory }), false);
});

test("legacy engines do not claim a reported kernel state and missing final counts still block", () => {
  const result = routerExecutionStatus({ status: 0, stdout: "" }, true);
  assert.equal(result.kernelState, null);
  assert.equal(result.kernelStatusReported, false);
  assert.equal(canImportRoute({ ...good, ...result }), true);
  const counts = parseRouterClearanceLog("");
  assert.equal(canImportRoute({ ...good, ...result, incomplete: counts.incomplete ?? null,
    violations: counts.totalViolations ?? null }), false);
});

test("an explicit nonzero exit, signal or missing SES cannot be hidden by ok:true", () => {
  for (const delta of [{ processExitCode: 1 }, { processExitCode: null }, { processSignal: "SIGTERM" },
    { sessionAvailable: false }, { timedOut: true }, { kernelState: "TIMED_OUT" }]) {
    assert.equal(canImportRoute({ ...good, ...delta }), false);
  }
});

test("real child execution preserves diagnostic SES and clearance evidence while rejecting the timed-out job", async t => {
  const dir = mkdtempSync(join(tmpdir(), "eda-soft-timeout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "fixture-router.mjs"), log = join(dir, "fixture.log"), dsn = join(dir, "input.dsn");
  writeFileSync(log, timeoutLog);
  writeFileSync(dsn, '(pcb "synthetic-input")');
  writeFileSync(script, `
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
const args = process.argv.slice(2);
const input = args[args.indexOf("-de") + 1], output = args[args.indexOf("-do") + 1];
const ses = '(session "synthetic-output" (routes (network_out)))';
const sha = data => createHash("sha256").update(data).digest("hex");
const baseline = Array.from({length:4}, (_,i) => ({type:"clearance",layer:0,identity:"fixture-"+i}));
writeFileSync(output,ses);
writeFileSync(output+".violations.json",JSON.stringify({schema:"freerouting-clearance-diff/v1",
 inputDsnSha256:sha(readFileSync(input)),outputSesSha256:sha(ses),baseline,output:baseline}));
process.stdout.write(readFileSync(args[0],"utf8"));
`);
  const [run] = await routeRuns("freerouting", { path: process.execPath, args: [script, log], version: "fixture" },
    dsn, join(dir, "route"), { passes: 1, timeoutSec: 1, optimize: false });
  assert.equal(run.processExitCode, 0);
  assert.equal(run.processTimedOut, false);
  assert.equal(run.kernelTimedOut, true);
  assert.equal(run.timedOut, true);
  assert.equal(run.ok, false);
  assert.equal(run.incomplete, 34);
  assert.equal(run.evidence.pass, true);
  assert.equal(run.evidence.newCount, 0);
  assert.equal(run.evidence.baselineCount, 4);
  assert.equal(run.evidence.outputCount, 4);
  assert.match(readFileSync(run.ses, "utf8"), /^\(session/);
  assert.equal(readFileSync(run.logPath, "utf8"), timeoutLog);
  assert.deepEqual(codes(run), ["KERNEL_TIMEOUT", "UNROUTED_CONNECTIONS"]);
});

test("a real executable startup failure is not reported as a timeout", async t => {
  const dir = mkdtempSync(join(tmpdir(), "eda-process-start-error-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dsn = join(dir, "input.dsn");
  writeFileSync(dsn, '(pcb "synthetic-input")');
  const [run] = await routeRuns("freerouting", { path: join(dir, "missing-executable"), version: "fixture" },
    dsn, join(dir, "route"), { passes: 1, timeoutSec: 1 });
  assert.equal(run.ok, false);
  assert.equal(run.timedOut, false);
  assert.equal(run.processTimedOut, false);
  assert.match(run.processError, /ENOENT/);
});
