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

export function canImportRoute(run) {
  if (!run || run.ok !== true || run.incomplete !== 0 || run.violations !== 0 ||
      !(run.gate === undefined || run.gate === true || run.gate?.pass === true)) return false;
  if (run.evidence) return run.evidence.pass === true && run.evidence.newCount === 0 &&
    Number.isSafeInteger(run.evidence.baselineCount) && run.evidence.baselineCount >= 0 &&
    Number.isSafeInteger(run.evidence.outputCount) && run.evidence.outputCount >= 0 &&
    run.evidence.outputCount === run.totalViolations &&
    ((run.evidence.hashVerified === true && run.evidence.schema === "freerouting-clearance-diff/v1") ||
      (run.evidence.schema === null && run.evidence.hashVerified === false && run.evidence.policy === "legacy-zero-total" &&
        run.evidence.baselineCount === 0 && run.evidence.outputCount === 0 &&
        (run.preExistingViolations ?? 0) === 0));
  // Compatibility for callers supplying old zero-only results; nonzero baselines need a verified set difference.
  return (run.preExistingViolations ?? 0) === 0 && (run.totalViolations ?? run.violations) === 0;
}
