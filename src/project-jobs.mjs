import { createHash } from "node:crypto";
import { isEvalTimeout, makePageJobs } from "./page-jobs.mjs";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Runs in the editor. A project tree may still be building after openProject resolves.
async function readCurrent(expected, timeoutMs) {
  const api = window._EXTAPI_ROOT_?.dmt_Project;
  if (!api) return { __error: "[EDITOR_UNAVAILABLE] dmt_Project is unavailable. Check the shared editor tab." };
  let stage = "getReadyState", timer, expired = false;
  const read = async () => {
    const state = await api.getReadyState?.(expected);
    if (expired) return;
    if (state === "failed") throw new Error("[PROJECT_LOAD_FAILED] Project loading failed");
    if (state === "notLoaded" && !expected) return null;
    stage = "waitForReady";
    if (typeof api.waitForReady === "function") {
      if (!await api.waitForReady(expected, timeoutMs)) {
        throw new Error("[PROJECT_NOT_READY] Project tree is still loading or the active project changed");
      }
    } else if (state === "loading") {
      throw new Error("[PROJECT_NOT_READY] Project is still loading");
    } else if (expected && !state) {
      // Editors predating v4.1.79 have neither readiness API.
      await new Promise(resolve => setTimeout(resolve, 800));
    }
    if (expired) return;
    stage = "getCurrentProjectInfo";
    const current = await api.getCurrentProjectInfo();
    if (expected && current?.uuid !== expected)
      throw new Error("[PROJECT_MISMATCH] Expected " + expected + ", active " + (current?.uuid || "none"));
    return current ?? null;
  };
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new Error("[PROJECT_TIMEOUT] " + stage + " exceeded " + timeoutMs +
          " ms (visibility=" + document.visibilityState + ")"));
      }, timeoutMs);
    });
    return { __ok: true, result: await Promise.race([read(), deadline]) };
  } catch (error) {
    return { __error: stage + ": " + (error?.message || String(error)) };
  } finally { clearTimeout(timer); }
}

// Record the UUID before opening. Even if the reply is lost, a poll can identify what was created.
async function createAndOpen(r, job, { friendlyName, name, description }) {
  const api = r.dmt_Project;
  job.flags.stage = "createProject";
  const uuid = await api.createProject(friendlyName, name, undefined, undefined, description);
  if (!uuid) throw new Error("createProject returned no UUID");
  job.flags.projectUuid = uuid;
  job.flags.stage = "openProject";
  if (await api.openProject(uuid) === false) throw new Error("openProject returned false");
  return uuid;
}

export function makeProjectJobs(evaluate, { intervalMs = 400 } = {}) {
  const { startPageJob, pollPageJob } = makePageJobs(src => evaluate(src, 10000));
  const dispatched = new Map();

  async function info({ projectUuid, timeoutMs = 30000 } = {}) {
    const src = "async () => (" + readCurrent + ")(" + JSON.stringify(projectUuid) + ", " + timeoutMs + ")";
    let reply;
    try { reply = await evaluate(src, timeoutMs + 1500); }
    catch (error) {
      if (error.notDispatched || !isEvalTimeout(error)) throw error;
      throw new Error("[EDITOR_TIMEOUT] project_info: " + error.message + ". Check the editor connection and shared tab.");
    }
    if (!reply?.__ok) throw new Error(reply?.__error || "[EDITOR_UNAVAILABLE] Missing project_info reply");
    return reply.result;
  }

  async function create({ friendlyName, name, description = "", timeoutMs = 45000 }) {
    const input = { friendlyName, name, description };
    const key = "project:" + digest(name), projectDigest = digest(input);
    const deadline = Date.now() + timeoutMs;
    let record = dispatched.get(key);
    if (record && record.digest !== projectDigest)
      throw new Error("[PROJECT_CONFLICT] Project name already used with different parameters");
    if (!record) {
      // Reserve before awaiting the bridge. Concurrent calls share a single dispatch.
      record = { digest: projectDigest };
      dispatched.set(key, record);
      const src = "(r, job) => (" + createAndOpen + ")(r, job, " + JSON.stringify(input) + ")";
      record.start = startPageJob(key, src, { projectDigest }).catch(error => {
        if (error.notDispatched) {
          dispatched.delete(key);
          throw error;
        }
        // The start response may be lost after dispatch. Only poll from here on.
        record.startError = error.message;
      });
    }
    await record.start;
    if (!record.uuid) {
      let job;
      try {
        job = await pollPageJob(key, { timeoutMs: Math.max(0, deadline - Date.now()), intervalMs, projectDigest });
      } catch (error) {
        throw new Error("[PROJECT_UNKNOWN] " + error.message + ". Check the current project before creating anything else.");
      }
      const { stage = "createProject", projectUuid } = job.flags || {};
      // An open may still be pending when its tree becomes visible. After a timeout
      // a known UUID is enough to verify the tree without opening or creating again.
      if (job.state === "pending" && projectUuid) record.uuid = projectUuid;
      const context = stage + (projectUuid ? " projectUuid=" + projectUuid : "");
      const cause = [record.startError, job.pollError, job.error].filter(Boolean).join(" / ");
      if (job.state !== "done" || !job.value) {
        const code = job.state === "missing" || job.pollError ? "PROJECT_UNKNOWN" :
          job.state === "error" ? "PROJECT_FAILED" : "PROJECT_PENDING";
        throw new Error("[" + code + "] " + context + " (" + job.state + ")" + (cause ? ": " + cause : "") +
          ". Check project_info or recent projects. Retrying identical arguments only checks this job in this server.");
      }
      record.uuid = job.value;
    }
    const projectUuid = record.uuid;
    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("[PROJECT_TIMEOUT] No time left for project_info");
      const current = await info({ projectUuid, timeoutMs: remaining });
      return { projectUuid, current };
    } catch (error) {
      throw new Error("Created projectUuid=" + projectUuid + ". " + error.message +
        ". Use project_info with that UUID. Do not create another project.");
    }
  }
  return { info, create };
}
