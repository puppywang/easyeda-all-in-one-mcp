// shared-editor: which chrome-tab-mcp errors are retried once (the command never ran) and which are never replayed.
// Runs against test/fixtures/fake-chrome-tab-mcp.mjs; no browser needed.  npm run test:unit
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { sharedEditor, NOT_SENT, FOCUS_EMULATION_METHOD } from "../src/shared-editor.mjs";

const FAKE = pathToFileURL(fileURLToPath(new URL("./fixtures/fake-chrome-tab-mcp.mjs", import.meta.url))).href;

// The MCP SDK starts the child with a minimal environment, so the state path is baked into a per-test entry script.
function setup(sendResults, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "easyeda-shared-editor-"));
  const state = join(dir, "state.json");
  writeFileSync(state, JSON.stringify({ sendResults, ...extra, log: [] }));
  const entry = join(dir, "entry.mjs");
  writeFileSync(entry, `process.env.FAKE_STATE = ${JSON.stringify(state)};\nawait import(${JSON.stringify(FAKE)});\n`);
  const log = () => JSON.parse(readFileSync(state, "utf-8")).log;
  const count = (name) => log().filter((e) => e.name === name &&
    (name !== "send_cdp" || e.args.method !== FOCUS_EMULATION_METHOD)).length;
  return { entry, log, count, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

async function withEditor(sendResults, opts, fn) {
  const t = setup(sendResults);
  const ed = sharedEditor(t.entry, opts);
  try { await fn(ed, t); } finally { await ed.close(); t.cleanup(); }
}

process.env.EASYEDA_PROFILE_ID = "p1";
delete process.env.EASYEDA_SHARED_TAB_ID;

test("NOT_SENT matches only errors raised before the command was dispatched", () => {
  for (const m of ["Debugger session detached: idle_timeout", "Debugger session detached: command_timeout",
    "Debugger session is detached or expired", "Debugger session is detached", "Debugger session expired",
    "Unknown session or session belongs to another MCP client"]) assert.match(m, NOT_SENT, m);
  for (const m of ["Debugger detached while command was running", "Runtime.evaluate timed out",
    "Extension request timed out: command; debugger connection closed for cleanup", "Chrome extension disconnected"])
    assert.doesNotMatch(m, NOT_SENT, m);
});

test("focus emulation brackets SDK calls on the attached target and is disabled before detach", async () => {
  const t = setup(["ok"]);
  const ed = sharedEditor(t.entry);
  try {
    await ed.send("Runtime.evaluate", {});
    const result = await ed.close();
    assert.equal(result.focusDisabled, true);
    assert.equal(result.detached, true);
    assert.deepEqual(result.errors, []);
    const commands = t.log().filter(e => e.name === "send_cdp");
    assert.deepEqual(commands.map(e => [e.args.method, e.args.params.enabled]), [
      [FOCUS_EMULATION_METHOD, true], ["Runtime.evaluate", undefined], [FOCUS_EMULATION_METHOD, false],
    ]);
    assert.equal(new Set(commands.map(e => e.args.session_id)).size, 1);
    const disabled = t.log().findIndex(e => e.name === "focus_ack" && e.args.enabled === false);
    assert.ok(disabled < t.log().findIndex(e => e.name === "detach_tab"));
    assert.ok(!commands.some(e => e.args.method === "Page.bringToFront"));
  } finally { await ed.close(); t.cleanup(); }
});

test("concurrent callers wait for focus setup to be acknowledged", async () => {
  const t = setup(["ok", "ok"], { focusDelayMs: 40 });
  const ed = sharedEditor(t.entry);
  try {
    await Promise.all([ed.send("A", {}), ed.send("B", {})]);
    assert.equal(t.count("attach_tab"), 1);
    const log = t.log();
    const focused = log.findIndex(e => e.name === "focus_ack" && e.args.enabled === true);
    assert.ok(focused >= 0);
    for (const method of ["A", "B"]) {
      assert.ok(log.findIndex(e => e.name === "send_cdp" && e.args.method === method) > focused);
    }
  } finally { await ed.close(); t.cleanup(); }
});

test("a failed focus setup sends no SDK request and cleans up the attached session", async () => {
  const t = setup(["ok"], { focusResults: ["err:Focus emulation unsupported", "ok"] });
  const ed = sharedEditor(t.entry);
  try {
    await assert.rejects(ed.send("Runtime.evaluate", {}), /SDK request was not sent: Focus emulation unsupported/);
    assert.equal(t.count("send_cdp"), 0);
    assert.equal(t.count("attach_tab"), 1);
    assert.equal(t.count("detach_tab"), 1);
    assert.deepEqual(t.log().filter(e => e.name === "send_cdp").map(e => e.args.params.enabled), [true, false]);
  } finally { await ed.close(); t.cleanup(); }
});

test("failure to acknowledge focus disable still detaches and reports the cleanup result", async () => {
  const t = setup(["ok"], { focusResults: ["ok", "err:Lost disable response"] });
  const ed = sharedEditor(t.entry);
  try {
    await ed.send("Runtime.evaluate", {});
    const result = await ed.close();
    assert.equal(result.focusDisabled, false);
    assert.equal(result.detached, true);
    assert.match(result.errors.join(";"), /Lost disable response/);
    assert.equal(t.count("detach_tab"), 1);
  } finally { await ed.close(); t.cleanup(); }
});

test("a busy debugger reports ownership without dispatching a command", async () => {
  const t = setup([], { attachError: "Tab is in use by another debugger session" });
  const ed = sharedEditor(t.entry);
  try {
    await assert.rejects(ed.send("Runtime.evaluate", {}), error =>
      error.notDispatched && /EDITOR_BUSY.*Tab is in use by another debugger session.*detach_tab/.test(error.message));
    assert.equal(t.count("send_cdp"), 0);
  } finally { await ed.close(); t.cleanup(); }
});

test("short read budgets use the bridge timeout without increasing the shared ceiling", async () => {
  await withEditor(["ok", "ok"], {}, async (ed, t) => {
    await ed.send("Runtime.evaluate", {}, 12000);
    await ed.send("Runtime.evaluate", {}, 120000);
    assert.deepEqual(t.log().filter(e => e.args.method === "Runtime.evaluate").map(e => e.args.timeout_ms), [12000, 55000]);
  });
});

test("a lapsed lease (idle_timeout) is re-attached and the command sent once more", async () => {
  await withEditor(["err:Debugger session detached: idle_timeout", "ok"], {}, async (ed, t) => {
    assert.deepEqual(await ed.send("Runtime.evaluate", {}), { result: { value: "Runtime.evaluate" } });
    assert.equal(t.count("send_cdp"), 2);
    assert.equal(t.count("attach_tab"), 2);
  });
});

test("a command that may have run is never replayed", async () => {
  for (const msg of ["Runtime.evaluate timed out", "Debugger detached while command was running"]) {
    await withEditor([`err:${msg}`, "ok"], {}, async (ed, t) => {
      await assert.rejects(ed.send("Runtime.evaluate", {}), new RegExp(msg));
      assert.equal(t.count("send_cdp"), 1, msg);
      // the next call starts a fresh session instead of reusing the dropped one
      await ed.send("Runtime.evaluate", {});
      assert.equal(t.count("attach_tab"), 2, msg);
    });
  }
});

test("only one retry: a second not-sent error is reported", async () => {
  await withEditor(["err:Debugger session is detached", "err:Debugger session expired", "ok"], {}, async (ed, t) => {
    await assert.rejects(ed.send("Runtime.evaluate", {}), /Debugger session expired/);
    assert.equal(t.count("send_cdp"), 2);
  });
});

test("after a pause close to the lease ttl the session is renewed before sending", async () => {
  process.env.EASYEDA_ATTACH_TTL = "60";
  let clock = 1_000_000;
  try {
    await withEditor(["ok", "ok", "ok"], { now: () => clock }, async (ed, t) => {
      await ed.send("A", {});
      clock += 30_000; // within the lease: same session
      await ed.send("B", {});
      assert.equal(t.count("attach_tab"), 1);
      clock += 50_000; // 50 s idle > 60 s ttl - 15 s margin: renew
      await ed.send("C", {});
      assert.equal(t.count("attach_tab"), 2);
      assert.equal(t.count("send_cdp"), 3);
      assert.deepEqual(t.log().filter(e => e.name === "send_cdp" && e.args.method === FOCUS_EMULATION_METHOD)
        .map(e => e.args.params.enabled), [true, false, true]);
    });
  } finally { delete process.env.EASYEDA_ATTACH_TTL; }
});
