// Run a pcb-flow Python helper (placer.py, dsn_prep.py, silk_placer.py, stitch.py) without blocking the MCP
// server's event loop, and turn a failure into a message that says what happened. A bare "placer.py failed: "
// (non-zero exit, nothing on stderr) left callers guessing; Python itself always prints a traceback when it fails,
// so a silent non-zero exit means the process was ended from outside, and the message says so with the exit code.
import { spawn } from "node:child_process";

const hex = (n) => "0x" + (n >>> 0).toString(16).toUpperCase().padStart(8, "0");

// Windows NTSTATUS exit codes worth naming (a process killed by the OS or crashing natively ends with one of these)
const NTSTATUS = {
  0xC000013A: "ended by Ctrl+C or because its console was closed",
  0xC0000005: "crashed (access violation)",
  0xC00000FD: "crashed (stack overflow)",
  0xC0000409: "crashed (fail-fast / stack buffer overrun)",
  0xC0000017: "ran out of memory",
  0xC000012D: "ran out of memory (commit limit)",
};

const tail = (s, n) => {
  const t = String(s || "").trim();
  return t.length > n ? "…" + t.slice(-n) : t;
};

// How the process ended, in words; null when Python reported the failure itself (its stderr says more).
export function describeExit({ status, signal, stderr }) {
  if (signal) return `was killed by ${signal}`;
  if (status == null) return "ended without an exit code";
  const named = NTSTATUS[status >>> 0];
  if (named) return `${named} (exit code ${hex(status)})`;
  if (status >>> 0 > 0xffff) return `ended with Windows status ${hex(status)}`;
  if (!String(stderr || "").trim())
    return `exited with code ${status} without printing an error. Python prints a traceback whenever it fails by itself, ` +
      "so the process was most likely ended from outside (e.g. taskkill /F, Task Manager or a process watchdog)";
  return null;
}

// Resolves with stdout; rejects with an Error whose message names the script, how it ended, how long it ran and the
// end of its output. `after` is appended to failure messages (e.g. whether calling again is safe).
export function runPython(exe, script, args, { cwd, timeoutMs = 900000, name = script, after = "", flags = ["-I"] } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    let stdout = "", stderr = "", timedOut = false, settled = false;
    const child = spawn(exe, [...flags, script, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    child.stdout.setEncoding("utf-8").on("data", (d) => { stdout += d; });
    child.stderr.setEncoding("utf-8").on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    const fail = (what) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      let msg = `${name} ${what} after ${secs} s.`;
      const err = tail(stderr, 1500), out = tail(stdout, 400);
      if (err) msg += ` stderr: ${err}`;
      else if (out) msg += ` Last output: ${out}`;
      reject(new Error(after ? `${msg} ${after}` : msg));
    };
    child.on("error", (e) => fail(`could not be started (${exe}: ${e.message})`));
    child.on("close", (status, signal) => {
      if (settled) return;
      if (timedOut) return fail(`was stopped: it exceeded its ${+(timeoutMs / 1000).toFixed(1)} s limit`);
      if (status === 0) {
        settled = true;
        clearTimeout(timer);
        return resolve(stdout);
      }
      fail(describeExit({ status, signal, stderr }) || `failed (exit code ${status})`);
    });
  });
}
