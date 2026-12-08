// shared-editor: which chrome-tab-mcp errors are retried once (the command never ran) and which are never replayed.
// Runs against test/fixtures/fake-chrome-tab-mcp.mjs; no browser needed.  npm run test:unit
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { sharedEditor, NOT_SENT } from "../src/shared-editor.mjs";

const FAKE = pathToFileURL(fileURLToPath(new URL("./fixtures/fake-chrome-tab-mcp.mjs", import.meta.url))).href;

// The MCP SDK starts the child with a minimal environment, so the state path is baked into a per-test entry script.
function setup(sendResults) {
  const dir = mkdtempSync(join(tmpdir(), "easyeda-shared-editor-"));
  const state = join(dir, "state.json");
  writeFileSync(state, JSON.stringify({ sendResults, log: [] }));
  const entry = join(dir, "entry.mjs");
  writeFileSync(entry, `process.env.FAKE_STATE = ${JSON.stringify(state)};\nawait import(${JSON.stringify(FAKE)});\n`);
  const log = () => JSON.parse(readFileSync(state, "utf-8")).log;
  const count = (name) => log().filter((e) => e.name === name).length;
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
    });
  } finally { delete process.env.EASYEDA_ATTACH_TTL; }
});
