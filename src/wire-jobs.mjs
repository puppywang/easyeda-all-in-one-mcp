import { createHash } from "node:crypto";
import { makePageJobs } from "./page-jobs.mjs";

const hash = s => createHash("sha256").update(s).digest("hex");

// The editor owns the job, so polling survives a transport reconnect. The process
// remembers dispatches too: a vanished page job is never permission to replay.
export function makeWireJobs(evaluate) {
  const { startPageJob, pollPageJob } = makePageJobs(evaluate);
  const dispatched = new Map();

  async function status(jobId, waitMs = 0) {
    const job = await pollPageJob("wire:" + jobId, { timeoutMs: waitMs, intervalMs: 250 });
    const { state, value, flags, error } = job;
    const base = { jobId, state, ...flags };
    if (state === "done") return { ...base, ...value };
    if (state === "pending") return { ...base, hint: "Poll sch_wire_batch_status. Do not replay or change documents." };
    return { ...base, error: error || "Job unavailable. Inspect the target schematic before any new batch." };
  }

  async function submit(payload, batchId, fn, waitMs = 35000) {
    const doc = await evaluate("async () => window._EXTAPI_ROOT_?.dmt_SelectControl.getCurrentDocumentInfo()");
    if (!doc?.uuid || !doc.parentProjectUuid || doc.documentType !== 1) throw new Error("Open a schematic page first");
    const target = { projectUuid: doc.parentProjectUuid, pageUuid: doc.uuid };
    const digest = hash(JSON.stringify(payload));
    const jobId = hash(JSON.stringify([target, batchId ?? null, batchId ? null : digest]));
    if (dispatched.has(jobId) && dispatched.get(jobId) !== digest) throw new Error("batchId already used for other items");
    if (!dispatched.has(jobId)) {
      dispatched.set(jobId, digest);
      try {
        await startPageJob("wire:" + jobId,
          "(r, job) => (" + fn + ")(r, job, " + JSON.stringify(target) + ")", { wireDigest: digest });
      } catch (e) {
        if (e.message.startsWith("Wire batch rejected:")) {
          dispatched.delete(jobId);
          throw e;
        }
        return { jobId, state: "unknown", error: e.message, hint: "Poll sch_wire_batch_status; do not resubmit." };
      }
    }
    try { return await status(jobId, waitMs); }
    catch (e) { return { jobId, state: "unknown", error: e.message, hint: "Poll sch_wire_batch_status; do not resubmit." }; }
  }
  return { submit, status };
}
