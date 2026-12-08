// runPython: failures must say how the helper ended. Node stands in for Python (flags: []), so the test needs no
// Python install; the scripts are written to a temp dir and removed afterwards.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPython, describeExit } from "../pcb-flow/run-python.mjs";

const dir = mkdtempSync(join(tmpdir(), "run-python-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const script = (name, src) => { const f = join(dir, name); writeFileSync(f, src); return f; };
const run = (file, opts = {}) => runPython(process.execPath, file, ["a1"], { cwd: dir, flags: [], name: "placer.py", ...opts });

test("success resolves with stdout and passes the arguments", async () => {
  const out = await run(script("ok.js", "console.log('seed 0', process.argv[2])"));
  assert.equal(out.trim(), "seed 0 a1");
});

test("a failure the script reports itself shows its stderr, not a kill diagnosis", async () => {
  const f = script("tb.js", "process.stderr.write('Traceback: FileNotFoundError floorplan.json'); process.exit(1)");
  await assert.rejects(run(f, { after: "Safe to retry." }), (e) => {
    assert.match(e.message, /^placer\.py failed \(exit code 1\) after \d+\.\d s\. stderr: Traceback: FileNotFoundError floorplan\.json Safe to retry\.$/);
    assert.doesNotMatch(e.message, /outside/);
    return true;
  });
});

test("a silent non-zero exit is reported as an outside kill, with the last output", async () => {
  const f = script("silent.js", "console.log('seed  3: {total: 1415.6}'); process.exitCode = 1");
  await assert.rejects(run(f, { after: "Nothing was changed in the editor; calling the tool again is safe." }), (e) => {
    assert.match(e.message, /placer\.py exited with code 1 without printing an error/);
    assert.match(e.message, /most likely ended from outside/);
    assert.match(e.message, /Last output: seed {2}3: \{total: 1415\.6\}/);
    assert.match(e.message, /calling the tool again is safe\.$/);
    return true;
  });
});

test("a process killed while running is not reported as a plain failure", async () => {
  // on Windows the kill shows as a silent exit code 1, elsewhere as a signal
  const f = script("selfkill.js", "console.log('working'); setTimeout(() => process.kill(process.pid), 50); setInterval(() => {}, 1000)");
  await assert.rejects(run(f), /most likely ended from outside|was killed by SIGTERM/);
});

test("the time limit stops the helper and says so", async () => {
  const f = script("hang.js", "console.log('seed 0'); setInterval(() => {}, 1000)");
  await assert.rejects(run(f, { timeoutMs: 300 }), /placer\.py was stopped: it exceeded its 0\.3 s limit after \d+\.\d s\. Last output: seed 0/);
});

test("a missing interpreter is reported as not started", async () => {
  await assert.rejects(runPython(join(dir, "no-such-python.exe"), "x.py", [], { cwd: dir, name: "placer.py" }),
    /placer\.py could not be started \(.*no-such-python\.exe: .*ENOENT/);
});

test("describeExit names Windows status codes in either sign and leaves Python's own failures alone", () => {
  assert.match(describeExit({ status: 0xC0000005 }), /crashed \(access violation\) \(exit code 0xC0000005\)/);
  assert.match(describeExit({ status: -1073741510 }), /Ctrl\+C or because its console was closed \(exit code 0xC000013A\)/);
  assert.match(describeExit({ status: 0xC0000135 }), /Windows status 0xC0000135/);
  assert.match(describeExit({ status: null, signal: "SIGKILL" }), /killed by SIGKILL/);
  assert.equal(describeExit({ status: 2, stderr: "usage: placer.py [-h]" }), null);
});
