import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { makeProjectJobs } from "../src/project-jobs.mjs";

const input = { name: "fixture", friendlyName: "Test", description: "mock only", timeoutMs: 2000 };
function editor(overrides = {}) {
  const calls = [];
  const api = {
    createProject: async () => "p1",
    openProject: async () => true,
    getReadyState: async () => "ready",
    waitForReady: async () => true,
    getCurrentProjectInfo: async () => ({ uuid: "p1", data: [{ pcb: { uuid: "b1" } }] }),
    ...overrides,
  };
  const proxy = new Proxy(api, {
    get(obj, key) {
      if (typeof obj[key] === "function") return (...args) => {
        calls.push([key, ...args]);
        return obj[key](...args);
      };
    },
  });
  const window = { _EXTAPI_ROOT_: { dmt_Project: proxy } };
  const ctx = vm.createContext({ window, document: { visibilityState: "visible" }, setTimeout, clearTimeout });
  const evaluate = async src => await vm.runInContext("(" + src + ")()", ctx);
  const server = (fn = evaluate) => makeProjectJobs(fn, { intervalMs: 2 });
  return { ...server(), api, calls, window, evaluate, server, creates: () => calls.filter(c => c[0] === "createProject").length };
}

test("create records the UUID, waits for that tree and keeps the old result shape", async () => {
  const t = editor();
  const out = await t.create(input);
  assert.equal(out.projectUuid, "p1");
  assert.equal(out.current.data[0].pcb.uuid, "b1");
  assert.deepEqual(t.calls.map(c => c[0]), ["createProject", "openProject", "getReadyState", "waitForReady", "getCurrentProjectInfo"]);
  assert.deepEqual(t.calls[0].slice(1), ["Test", "fixture", undefined, undefined, "mock only"]);
  assert.equal(t.calls[3][1], "p1");
});

test("a timed-out open retains its UUID; concurrent retries and a new client never recreate it", async () => {
  let release;
  const t = editor({ openProject: () => new Promise(resolve => { release = resolve; }) });
  await assert.rejects(t.create({ ...input, timeoutMs: 15 }), /PROJECT_PENDING.*openProject projectUuid=p1/);
  await assert.rejects(t.create({ ...input, name: "other" }), /Another project creation/);
  const both = Promise.all([t.create(input), t.create(input)]);
  release(true);
  assert.ok((await both).every(r => r.projectUuid === "p1"));
  assert.equal((await t.server().create(input)).projectUuid, "p1");
  assert.equal(t.creates(), 1);
  assert.equal(t.calls.filter(c => c[0] === "openProject").length, 1);
});

test("two simultaneous first calls dispatch once; a changed payload is rejected", async () => {
  const t = editor();
  await Promise.all([t.create(input), t.create(input)]);
  assert.equal(t.creates(), 1);
  await assert.rejects(t.create({ ...input, description: "another" }), /PROJECT_CONFLICT/);
  await assert.rejects(t.server().create({ ...input, friendlyName: "another" }), /different parameters/);
  assert.equal(t.creates(), 1);
});

test("a lost open response can recover through the verified tree after a reload", async () => {
  const t = editor({ openProject: () => new Promise(() => {}) });
  await assert.rejects(t.create({ ...input, timeoutMs: 15 }), /PROJECT_PENDING.*projectUuid=p1/);
  t.window.__mcpJobs = {};
  assert.equal((await t.create(input)).current.uuid, "p1");
  assert.equal(t.creates(), 1);
  assert.equal(t.calls.filter(c => c[0] === "openProject").length, 1);
});

test("an unavailable editor API does not reserve the name or create a half-open project", async () => {
  const t = editor({ openProject: undefined });
  await assert.rejects(t.create(input), /EDITOR_UNAVAILABLE/);
  assert.equal(t.creates(), 0);
  t.api.openProject = async () => true;
  assert.equal((await t.create(input)).projectUuid, "p1");
});

test("a poll transport timeout preserves the diagnostic and allows a later read without another write", async () => {
  const t = editor();
  let n = 0;
  const jobs = t.server(async src => {
    if (++n === 2) throw new Error("Runtime.evaluate timed out");
    return t.evaluate(src);
  });
  await assert.rejects(jobs.create(input), /PROJECT_UNKNOWN.*Runtime.evaluate timed out/);
  assert.equal((await jobs.create(input)).projectUuid, "p1");
  assert.equal(t.creates(), 1);
});

test("a late readiness callback cannot start another read after timeout", async () => {
  let release;
  const t = editor({ waitForReady: () => new Promise(resolve => { release = resolve; }) });
  await assert.rejects(t.info({ timeoutMs: 15 }), /PROJECT_TIMEOUT.*waitForReady/);
  release(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(t.calls.some(c => c[0] === "getCurrentProjectInfo"), false);
});

test("losing the start reply after delivery recovers by polling", async () => {
  const t = editor();
  let first = true;
  const jobs = t.server(async src => {
    const result = await t.evaluate(src);
    if (first) { first = false; throw new Error("Runtime.evaluate timed out"); }
    return result;
  });
  assert.equal((await jobs.create(input)).projectUuid, "p1");
  assert.equal(t.creates(), 1);
});

test("a reload after uncertain delivery never causes another write", async () => {
  const t = editor();
  let first = true;
  const jobs = t.server(async src => {
    const result = await t.evaluate(src);
    if (first) {
      first = false;
      t.window.__mcpJobs = {};
      throw new Error("Runtime.evaluate timed out");
    }
    return result;
  });
  await assert.rejects(jobs.create(input), /PROJECT_UNKNOWN.*missing.*Runtime.evaluate timed out/);
  await assert.rejects(jobs.create(input), /PROJECT_UNKNOWN/);
  assert.equal(t.creates(), 1);
});

test("a definite pre-dispatch failure allows a fresh attempt", async () => {
  const t = editor();
  let first = true;
  const jobs = t.server(async src => {
    if (first) { first = false; throw Object.assign(new Error("busy"), { notDispatched: true }); }
    return t.evaluate(src);
  });
  await assert.rejects(jobs.create(input), /busy/);
  assert.equal(t.creates(), 0);
  assert.equal((await jobs.create(input)).projectUuid, "p1");
});

test("failed open or missing creation result is never paired with the old active project", async () => {
  for (const [overrides, message] of [
    [{ openProject: async () => false }, /PROJECT_FAILED.*projectUuid=p1.*returned false/],
    [{ createProject: async () => undefined }, /PROJECT_FAILED.*no UUID/],
    [{ createProject: async () => { throw new Error("lost response"); } }, /PROJECT_FAILED.*lost response/],
  ]) {
    const t = editor(overrides);
    await assert.rejects(t.create(input), message);
    await assert.rejects(t.create(input), message);
    assert.equal(t.creates(), 1);
    assert.equal(t.calls.some(c => c[0] === "getCurrentProjectInfo"), false);
  }
});

test("readback is fresh, UUID checked, and recoverable without creating or reopening", async () => {
  const t = editor({ waitForReady: async () => false });
  await assert.rejects(t.create(input), /Created projectUuid=p1.*PROJECT_NOT_READY/);
  t.api.waitForReady = async () => true;
  assert.equal((await t.create(input)).current.uuid, "p1");
  t.api.getCurrentProjectInfo = async () => ({ uuid: "p2" });
  await assert.rejects(t.create(input), /PROJECT_MISMATCH.*p1.*p2/);
  assert.equal(t.creates(), 1);
  assert.equal(t.calls.filter(c => c[0] === "openProject").length, 1);
});

test("no project, failed load, loading, and legacy editor queries remain distinct", async () => {
  const t = editor({ getReadyState: async () => "notLoaded" });
  assert.equal(await t.info(), null);
  t.api.getReadyState = async () => "failed";
  await assert.rejects(t.info(), /PROJECT_LOAD_FAILED/);
  t.api.getReadyState = async () => "loading";
  t.api.waitForReady = async () => false;
  await assert.rejects(t.info(), /PROJECT_NOT_READY/);
  assert.equal(t.calls.some(c => c[0] === "getCurrentProjectInfo"), false);
  t.api.getReadyState = t.api.waitForReady = undefined;
  assert.equal((await t.info()).uuid, "p1");
  t.api.getCurrentProjectInfo = async () => undefined;
  assert.equal(await t.info(), null);
});

test("stalled SDK reads report the exact stage; transport timeouts retain the raw message", async () => {
  for (const stage of ["getReadyState", "waitForReady", "getCurrentProjectInfo"]) {
    const t = editor({ [stage]: () => new Promise(() => {}) });
    await assert.rejects(t.info({ timeoutMs: 20 }), new RegExp("PROJECT_TIMEOUT.*" + stage));
  }
  const jobs = makeProjectJobs(async () => { throw new Error("Runtime.evaluate timed out"); });
  await assert.rejects(jobs.info(), /EDITOR_TIMEOUT.*Runtime.evaluate timed out/);
});
