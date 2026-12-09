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
  return !!run && run.ok === true && run.incomplete === 0 && Number.isFinite(run.violations) && run.violations <= 0
    && (run.gate === undefined || run.gate === true || run.gate?.pass === true);
}
