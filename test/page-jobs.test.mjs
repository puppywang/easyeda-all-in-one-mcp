// page-jobs: the in-page job sources run in a vm context with a fake EasyEDA window / document, so slow opens,
// joining, errors, page reloads and a busy page can be checked without a browser.  npm run test:unit
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { makePageJobs } from "../src/page-jobs.mjs";

// A fake editor page. api: the _EXTAPI_ROOT_ namespaces. busy(): when true, the next evaluate "times out".
function fakePage(api, { visibility = "visible", buttons = [] } = {}) {
  const window = { _EXTAPI_ROOT_: api };
  const document = {
    visibilityState: visibility,
    querySelectorAll: () => buttons,
  };
  const ctx = vm.createContext({ window, document, JSON, Date, Promise, Math, String });
  const page = { window, document, evals: 0, busyNext: 0 };
  page.evalFn = async (src) => {
    page.evals++;
    if (page.busyNext > 0) { page.busyNext--; throw new Error("Runtime.evaluate timed out"); }
    return await vm.runInContext(`(${src})()`, ctx);
  };
  return page;
}
const later = (ms, v) => new Promise((z) => setTimeout(() => z(v), ms));
const OPEN = (uuid) => `(r) => r.dmt_EditorControl.openDocument(${JSON.stringify(uuid)})`;

test("a fast job returns its value", async () => {
  const page = fakePage({ dmt_EditorControl: { openDocument: async (u) => `${u}@proj` } });
  const jobs = makePageJobs(page.evalFn);
  const r = await jobs.runPageJob("open:a", OPEN("a"), { timeoutMs: 2000, what: "opening a", intervalMs: 10 });
  assert.equal(r.value, "a@proj");
  assert.equal(r.joined, false);
});

test("a slow job: 'still running' error, then a repeat call joins it and the operation runs once", async () => {
  let calls = 0;
  const page = fakePage({ dmt_EditorControl: { openDocument: (u) => { calls++; return later(300, `${u}@proj`); } } });
  const jobs = makePageJobs(page.evalFn);
  await assert.rejects(jobs.runPageJob("open:b", OPEN("b"), { timeoutMs: 100, what: "opening b", context: "ctx: ", intervalMs: 10 }),
    /^Error: ctx: opening b is still running after 0\.1 s.*joins the pending job/);
  assert.equal(await jobs.pageJobPending("open:b"), true);
  const r = await jobs.runPageJob("open:b", OPEN("b"), { timeoutMs: 2000, what: "opening b", intervalMs: 10 });
  assert.equal(r.joined, true);
  assert.equal(r.value, "b@proj");
  assert.equal(calls, 1);
  assert.equal(await jobs.pageJobPending("open:b"), false);
});

test("a finished job is started again on the next call (not joined)", async () => {
  let calls = 0;
  const page = fakePage({ dmt_EditorControl: { openDocument: async () => { calls++; return true; } } });
  const jobs = makePageJobs(page.evalFn);
  for (let i = 0; i < 2; i++) await jobs.runPageJob("open:c", OPEN("c"), { timeoutMs: 1000, what: "opening c", intervalMs: 10 });
  assert.equal(calls, 2);
});

test("a background tab is named in the timeout message", async () => {
  const page = fakePage({ dmt_EditorControl: { openDocument: () => later(500, true) } }, { visibility: "hidden" });
  const jobs = makePageJobs(page.evalFn);
  await assert.rejects(jobs.runPageJob("open:d", OPEN("d"), { timeoutMs: 30, what: "opening d", intervalMs: 10 }),
    /visibilityState = hidden.*bring it to the front/);
});

test("a failing job reports the editor's error", async () => {
  const page = fakePage({ dmt_EditorControl: { openDocument: async () => { throw new TypeError("no such document"); } } });
  const jobs = makePageJobs(page.evalFn);
  await assert.rejects(jobs.runPageJob("open:e", OPEN("e"), { timeoutMs: 1000, what: "opening e", intervalMs: 10 }),
    /opening e failed: TypeError: no such document/);
});

test("a page reload (job state gone) is reported as lost", async () => {
  const page = fakePage({ dmt_EditorControl: { openDocument: () => later(200, true) } });
  const jobs = makePageJobs(page.evalFn);
  setTimeout(() => { delete page.window.__mcpJobs; }, 30);
  await assert.rejects(jobs.runPageJob("open:f", OPEN("f"), { timeoutMs: 2000, what: "opening f", intervalMs: 10 }),
    /opening f was lost: the editor page reloaded/);
});

test("polls that time out while the page is busy are waited out", async () => {
  const page = fakePage({ dmt_EditorControl: { openDocument: () => later(80, "ok") } });
  const jobs = makePageJobs(page.evalFn);
  await jobs.startPageJob("open:g", OPEN("g"));
  page.busyNext = 3; // the next three polls "time out"
  const s = await jobs.pollPageJob("open:g", { timeoutMs: 2000, intervalMs: 10 });
  assert.equal(s.state, "done");
  assert.equal(s.value, "ok");
});

test("a non-timeout evaluate error is not swallowed", async () => {
  const page = fakePage({ dmt_EditorControl: { openDocument: () => later(80, "ok") } });
  const jobs = makePageJobs(async (src) => { if (/visibilityState/.test(src)) throw new Error("Chrome extension disconnected"); return page.evalFn(src); });
  await assert.rejects(jobs.runPageJob("open:h", OPEN("h"), { timeoutMs: 1000, what: "opening h", intervalMs: 10 }),
    /Chrome extension disconnected/);
});

test("a timeout while starting says a repeat call joins", async () => {
  const page = fakePage({ dmt_EditorControl: { openDocument: () => later(80, "ok") } });
  page.busyNext = 1;
  const jobs = makePageJobs(page.evalFn);
  await assert.rejects(jobs.runPageJob("open:i", OPEN("i"), { timeoutMs: 1000, what: "opening i", intervalMs: 10 }),
    /did not respond while starting opening i.*joins it instead of starting it twice/);
});

test("a job pending for more than 10 minutes is treated as lost and started again", async () => {
  let calls = 0;
  const page = fakePage({ dmt_EditorControl: { openDocument: () => { calls++; return calls === 1 ? new Promise(() => {}) : Promise.resolve("ok"); } } });
  const jobs = makePageJobs(page.evalFn);
  await jobs.startPageJob("open:j", OPEN("j"));
  page.window.__mcpJobs["open:j"].t0 -= 11 * 60 * 1000;
  const r = await jobs.runPageJob("open:j", OPEN("j"), { timeoutMs: 1000, what: "opening j", intervalMs: 10 });
  assert.equal(r.joined, false);
  assert.equal(r.value, "ok");
  assert.equal(calls, 2);
});

test("an old pending import is joined and never restarted on age alone", async () => {
  let calls = 0;
  const page = fakePage({ pcb_Document: { importChanges: () => { calls++; return new Promise(() => {}); } } });
  const jobs = makePageJobs(page.evalFn);
  await jobs.startPageJob("import:project:pcb", "(r) => r.pcb_Document.importChanges()");
  page.window.__mcpJobs["import:project:pcb"].t0 -= 11 * 60 * 1000;
  assert.equal(await jobs.pageJobPending("import:project:pcb"), true);
  const again = await jobs.startPageJob("import:project:pcb", "(r) => r.pcb_Document.importChanges()");
  assert.equal(again.joined, true);
  assert.equal(calls, 1);
});

test("the step runs on every poll and can confirm a modal while the job is pending", async () => {
  let clicked = 0;
  const btn = { offsetParent: {}, innerText: "应用修改", click: () => { clicked++; } };
  const page = fakePage({ pcb_Document: { importChanges: () => later(100, true) } }, { buttons: [btn] });
  const jobs = makePageJobs(page.evalFn);
  const step = `(r, job) => {
    if (!job || job.flags.confirmed) return;
    const b = [...document.querySelectorAll('button')].find(b => b.offsetParent !== null && /^(应用修改|Apply Changes|确认|确定)$/.test((b.innerText || "").trim()));
    if (b) { b.click(); job.flags.confirmed = true; }
  }`;
  const r = await jobs.runPageJob("import:p", "(r) => r.pcb_Document.importChanges()",
    { timeoutMs: 2000, what: "importChanges", stepSrc: step, intervalMs: 10 });
  assert.equal(r.value, true);
  assert.equal(r.flags.confirmed, true);
  assert.equal(clicked, 1);
});
