// Slow editor operations (opening a document, importChanges) as polled page jobs.
// The first open of a new project's PCB can take tens of seconds, and Chrome throttles timers in a background tab
// (chained timers wake at most once a minute), so one Runtime.evaluate that awaits the whole operation can outlast
// the CDP timeout (55 s through a shared tab). The timed-out evaluate keeps running in the page, and a retry used to
// start the same operation a second time. Instead the operation starts once in the page, its state lives in
// window.__mcpJobs[key], and Node polls it with short evaluates, sleeping on the Node side (not throttled). A call
// made while the same job is still pending (e.g. after a timeout) joins it instead of starting it again.

export const sleep = (ms) => new Promise((z) => setTimeout(z, ms));
export const JOB_STALE_MS = 10 * 60 * 1000; // only reversible open jobs may restart after this; imports keep their unknown outcome
export const isEvalTimeout = (e) => /timed out|timeout/i.test(String((e && e.message) || e));

function unwrap(v) {
  if (v && typeof v === "object" && "__error" in v) throw new Error(v.__error);
  if (v && typeof v === "object" && "__ok" in v) return v.result;
  return v;
}

const backgroundHint = (s) => (s && s.visibility === "hidden"
  ? " The EasyEDA tab is in the background (document.visibilityState = hidden) and Chrome throttles background tabs: bring it to the front."
  : "");

// evalFn(src): evaluates the source of an async function in the editor page and returns its value.
export function makePageJobs(evalFn) {
  // callSrc: source of an async function (r, job) => value; r is window._EXTAPI_ROOT_, job holds operation flags. Returns { joined }.
  async function startPageJob(key, callSrc, { wireDigest = null, projectDigest = null } = {}) {
    const result = await evalFn(`async () => {
      const r = window._EXTAPI_ROOT_;
      if (!r) return { __error: "no _EXTAPI_ROOT_ (open an EasyEDA editor doc)" };
      const jobs = (window.__mcpJobs ||= {});
      let job = jobs[${JSON.stringify(key)}];
      const projectDigest = ${JSON.stringify(projectDigest)};
      if (projectDigest) {
        if (job && job.projectDigest !== projectDigest) return { __error: "Project name already used with different parameters" };
        // A create must never be restarted, even after it completed or the open failed.
        if (job) return { __ok: true, result: { joined: true } };
        if (typeof r.dmt_Project?.createProject !== "function" || typeof r.dmt_Project?.openProject !== "function")
          return { __error: "[EDITOR_UNAVAILABLE] Project APIs are unavailable. No project was created." };
        if (Object.values(jobs).some(j => j.projectDigest && j.state === "pending"))
          return { __error: "Another project creation is still running in this tab" };
      }
      const wireDigest = ${JSON.stringify(wireDigest)};
      if (wireDigest) {
        if (job && job.wireDigest !== wireDigest) return { __error: "Wire batch rejected: batchId already used for other items" };
        if (job) return { __ok: true, result: { joined: true } };
        if (Object.values(jobs).some(j => j.wireDigest && j.state === 'pending')) {
          return { __error: "Wire batch rejected: another batch is still running in this tab" };
        }
      }
      const joined = !!job && job.state === "pending" && (${JSON.stringify(key.startsWith("import:"))} || Date.now() - job.t0 < ${JOB_STALE_MS});
      if (!joined) {
        job = jobs[${JSON.stringify(key)}] = { state: "pending", t0: Date.now(), flags: {}, wireDigest, projectDigest };
        const fn = (${callSrc});
        Promise.resolve().then(() => fn(r, job)).then((v) => {
          try { job.value = v === undefined ? null : JSON.parse(JSON.stringify(v)); } catch { job.value = String(v); }
          job.state = "done"; job.t1 = Date.now();
        }, (e) => {
          job.error = (e && e.name ? e.name + ": " : "") + (e && e.message ? e.message : String(e));
          job.state = "error"; job.t1 = Date.now();
        });
      }
      return { __ok: true, result: { joined } };
    }`);
    if (result?.__error) throw Object.assign(new Error(result.__error), { notDispatched: true });
    return unwrap(result);
  }

  // Poll a page job until until(res) holds (default: no longer pending) or timeoutMs passes. stepSrc, the source of a
  // function (r, job), runs on every poll before the state is read (e.g. to click a confirmation modal; it may set
  // job.flags.*). A poll that times out because the page is busy counts as "still pending". Returns
  // { state: pending|done|error|missing, value, error, flags, seconds, visibility, timedOut }.
  async function pollPageJob(key, { timeoutMs, intervalMs = 400, stepSrc, projectDigest, until = (s) => s.state !== "pending" }) {
    const deadline = Date.now() + timeoutMs;
    let last = { state: "pending" };
    for (;;) {
      try {
        last = unwrap(await evalFn(`async () => {
          const r = window._EXTAPI_ROOT_;
          const job = (window.__mcpJobs || {})[${JSON.stringify(key)}];
          ${projectDigest ? `if (job && job.projectDigest !== ${JSON.stringify(projectDigest)})
            return { __error: "Project creation job changed after reconnect" };` : ""}
          ${stepSrc ? `try { await (${stepSrc})(r, job); } catch (e) { return { __error: e.message || String(e) }; }` : ""}
          const visibility = document.visibilityState;
          if (!job) return { __ok: true, result: { state: "missing", visibility } };
          return { __ok: true, result: { state: job.state, value: job.value, error: job.error, flags: job.flags,
            seconds: Math.round(((job.t1 || Date.now()) - job.t0) / 100) / 10, visibility } };
        }`));
        if (last.state === "missing" || until(last)) return last;
      } catch (e) {
        if (!isEvalTimeout(e)) throw e; // the page is busy: keep waiting until the deadline
        last = { ...last, pollError: String(e.message || e) };
        if (projectDigest) return { ...last, timedOut: true };
      }
      if (Date.now() >= deadline) return { ...last, timedOut: true };
      await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
    }
  }

  async function pageJobPending(key) {
    const v = unwrap(await evalFn(`async () => { const job = (window.__mcpJobs || {})[${JSON.stringify(key)}];
      return { __ok: true, result: !!job && job.state === "pending" && (${JSON.stringify(key.startsWith("import:"))} || Date.now() - job.t0 < ${JOB_STALE_MS}) }; }`));
    return v === true;
  }

  // Start (or join) a page job and wait for it; throws a self-explaining error when it fails, is lost or is still
  // running after timeoutMs. what: a short description for error messages; context: prefix stating what has been done;
  // stepSrc: see pollPageJob. Returns { value, joined, seconds, flags }.
  async function runPageJob(key, callSrc, { timeoutMs, what, context = "", stepSrc, intervalMs }) {
    let joined;
    try {
      ({ joined } = await startPageJob(key, callSrc));
    } catch (e) {
      if (!isEvalTimeout(e)) throw e;
      throw new Error(`${context}The editor did not respond while starting ${what} (${e.message}). Call the same tool again: ` +
        "if it did start, the repeat call joins it instead of starting it twice.");
    }
    const s = await pollPageJob(key, { timeoutMs, stepSrc, intervalMs });
    if (s.state === "done") return { value: s.value, joined, seconds: s.seconds, flags: s.flags || {} };
    if (s.state === "error") throw new Error(`${context}${what} failed: ${s.error}`);
    if (s.state === "missing") throw new Error(`${context}${what} was lost: the editor page reloaded while it ran. Call the same tool again.`);
    throw new Error(`${context}${what} is still running after ${+(timeoutMs / 1000).toFixed(1)} s; the editor keeps working on it. ` +
      "Nothing was retried or started twice: call the same tool again to keep waiting (it joins the pending job)." + backgroundHint(s));
  }

  return { startPageJob, pollPageJob, pageJobPending, runPageJob };
}
