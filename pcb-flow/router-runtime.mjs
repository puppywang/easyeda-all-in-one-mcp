// Explicit CPU budgets and optional local JAR builds. Native routing remains the default.
import { existsSync } from "node:fs";
import { resolve } from "node:path";

export function routingBudget({ jobs = 1, optimizerThreads = 1 } = {}) {
  for (const [name, value] of Object.entries({ jobs, optimizerThreads })) {
    if (!Number.isInteger(value) || value < 1 || value > 16) throw new Error(`${name} must be an integer from 1 to 16`);
  }
  return { jobs, optimizerThreads };
}

export function localJarRuntime(env = process.env) {
  const jar = env.FREEROUTING_LOCAL_JAR;
  if (!jar) return null;
  const absolute = resolve(jar);
  if (!existsSync(absolute)) throw new Error(`FREEROUTING_LOCAL_JAR not found: ${absolute}`);
  return {
    path: env.FREEROUTING_LOCAL_JAVA || "java",
    args: ["-XX:ActiveProcessorCount=1", "-jar", absolute],
    jar: absolute, version: "local-jar", source: "FREEROUTING_LOCAL_JAR",
  };
}

// Results retain seed order; only explicitly requested jobs overlap.
export async function mapRoutingJobs(items, jobs, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      out[index] = await fn(items[index], index);
    }
  }));
  return out;
}

// Freerouting can save an SES and exit 0 after its own job budget expires.
export function parseRouterCompletionLog(log = "") {
  const states = [...log.matchAll(/\bJob\b[^\r\n]*?\bfinished(?:\s+with)?\s+state:\s*([A-Z_]+)/gi)]
    .map(match => match[1].toUpperCase());
  return {
    kernelState: states.at(-1) ?? null,
    kernelStatusReported: states.length > 0,
    kernelTimedOut: states.includes("TIMED_OUT") ||
      /\bAuto-routing(?:\s+stage)?\s+completed\s+with\s+timeout\b/i.test(log),
  };
}

export function routerExecutionStatus(processResult, hasSession) {
  const kernel = parseRouterCompletionLog(processResult.stdout || "");
  const processExitCode = processResult.status ?? null;
  const processSignal = processResult.signal || null;
  const processTimedOut = processResult.timedOut === true;
  const processError = processResult.error ? String(processResult.error.message || processResult.error) : null;
  const timedOut = processTimedOut || kernel.kernelTimedOut;
  const sessionAvailable = !!hasSession;
  return { processExitCode, processSignal, processTimedOut, processError, ...kernel, timedOut, sessionAvailable,
    ok: processExitCode === 0 && !processSignal && !processError && !timedOut && sessionAvailable &&
      (!kernel.kernelStatusReported || kernel.kernelState === "COMPLETED") };
}

// Omit absent fields in old jobs; loading a frozen job never infers or upgrades its original status.
export function routeExecutionFields(run) {
  const keys = ["processExitCode", "processSignal", "processTimedOut", "processError",
    "kernelState", "kernelStatusReported", "kernelTimedOut", "timedOut", "sessionAvailable"];
  return Object.fromEntries(keys.filter(key => Object.hasOwn(run, key)).map(key => [key, run[key]]));
}

function clearanceGatePass(run) {
  if (run.evidence) return run.evidence.pass === true && run.evidence.newCount === 0 &&
    Number.isSafeInteger(run.evidence.baselineCount) && run.evidence.baselineCount >= 0 &&
    Number.isSafeInteger(run.evidence.outputCount) && run.evidence.outputCount >= 0 &&
    run.evidence.outputCount === run.totalViolations &&
    ((run.evidence.hashVerified === true && run.evidence.schema === "freerouting-clearance-diff/v1") ||
      (run.evidence.schema === null && run.evidence.hashVerified === false && run.evidence.policy === "legacy-zero-total" &&
        run.evidence.baselineCount === 0 && run.evidence.outputCount === 0 &&
        (run.preExistingViolations ?? 0) === 0));
  // Compatibility for old zero-only results; nonzero baselines need a verified set difference.
  return (run.preExistingViolations ?? 0) === 0 && (run.totalViolations ?? run.violations) === 0;
}

export function routeImportGate(run) {
  const reasons = [];
  const add = (code, message, extra = {}) => reasons.push({ code, message, ...extra });
  if (!run) {
    add("NO_ROUTING_RESULT", "No routing result is available.");
  } else {
    if (run.processTimedOut === true) add("PROCESS_TIMEOUT", "The outer process deadline expired; forced termination was requested.");
    if (run.kernelTimedOut === true || run.kernelState === "TIMED_OUT") add("KERNEL_TIMEOUT", "The router reached its own job time budget.");
    if (run.timedOut === true && !run.processTimedOut && !run.kernelTimedOut && run.kernelState !== "TIMED_OUT") {
      add("ROUTING_TIMEOUT", "The original routing result reported a timeout.");
    }
    if (run.kernelState !== "TIMED_OUT" &&
        ((run.kernelState != null && run.kernelState !== "COMPLETED") ||
         (run.kernelStatusReported === true && run.kernelState !== "COMPLETED"))) {
      add("KERNEL_NOT_COMPLETED", `The router reported terminal state ${run.kernelState ?? "unknown"}.`);
    }
    if (Object.hasOwn(run, "processExitCode") && run.processExitCode !== 0) {
      add(run.processExitCode == null ? "PROCESS_EXIT_UNKNOWN" : "PROCESS_EXIT_NONZERO",
        `The process did not exit normally with code 0 (code: ${run.processExitCode ?? "unknown"}).`);
    }
    if (run.processSignal) add("PROCESS_SIGNAL", `The process exited on signal ${run.processSignal}.`);
    if (run.processError) add("PROCESS_ERROR", String(run.processError));
    if (run.sessionAvailable === false) add("SESSION_MISSING", "The router did not produce a readable SES.");
    if (run.ok !== true && reasons.length === 0) add("ROUTER_NOT_COMPLETED", "The original routing run did not complete successfully.");
    if (run.incomplete !== 0) {
      add(Number.isSafeInteger(run.incomplete) && run.incomplete > 0 ? "UNROUTED_CONNECTIONS" : "UNROUTED_UNKNOWN",
        Number.isSafeInteger(run.incomplete) && run.incomplete > 0 ? `${run.incomplete} connections remain unrouted.` :
          "A final zero-unrouted count was not verified.", { count: run.incomplete ?? null });
    }
    if (run.violations !== 0) {
      add(Number.isSafeInteger(run.violations) && run.violations > 0 ? "NEW_CLEARANCE_VIOLATIONS" : "CLEARANCE_UNKNOWN",
        Number.isSafeInteger(run.violations) && run.violations > 0 ? `${run.violations} new physical violations remain.` :
          "A zero-new-violation result was not verified.", { count: run.violations ?? null });
    }
    if (!(run.gate === undefined || run.gate === true || run.gate?.pass === true)) {
      add("SCORE_GATE_REJECTED", "The routing score gate did not pass.");
    }
    if (!clearanceGatePass(run)) add("CLEARANCE_EVIDENCE_REJECTED",
      run.evidence?.error || "The bound physical-violation evidence did not pass.");
    if (run.validation?.required === true) {
      const v = run.validation, isHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
      if (v.pass !== true || v.schema !== "usb3-route-validation/v1" ||
        v.layered?.pass !== true || v.copper?.pass !== true || v.layered.pairCount !== 20 ||
        v.layered.pathComparisonCount !== 21 || v.layered.txChannelCount !== 5 ||
        ![v.policySha256, v.sidecarSha256, v.jobSha256, v.inputDsnSha256, v.outputSesSha256,
          v.reports?.layered?.sha256, v.reports?.copper?.sha256].every(isHash) ||
        v.inputDsnSha256 !== run.evidence?.inputDsnSha256 || v.outputSesSha256 !== run.evidence?.outputSesSha256) {
        add("INDEPENDENT_VALIDATION_REQUIRED", "The original job requires complete bound USB endpoint-path and copper audit evidence.");
      }
    }
  }
  return { pass: reasons.length === 0, reasons, ...(reasons.length ? { reason: reasons.map(r => r.message).join(" ") } : {}) };
}

export function canImportRoute(run) {
  return routeImportGate(run).pass;
}
