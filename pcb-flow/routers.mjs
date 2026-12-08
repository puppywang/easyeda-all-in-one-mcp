// Autorouters used by pcb-flow, installed on demand so no harness has to find or set one up itself:
// a pinned release from the project's official GitHub page, SHA256-verified, unpacked under
// <routers dir>/<name>-<version>/ (Windows: %LOCALAPPDATA%\easyeda-mcp\routers; else $XDG_DATA_HOME or ~/.local/share).
// The routers run as separate processes (DSN in, SES out); they are GPL-3.0 and are downloaded, not redistributed here.
// A local build of Freerouting (e.g. the free-router fork with diff-pair length matching) can be installed next to
// them with `node pcb-flow/install_router.mjs <freerouting-cli>`; it is then used instead of the pinned release.
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const gh = (repo, tag) => (asset) => `https://github.com/${repo}/releases/download/${tag}/${asset}`;

export const ROUTERS = {
  // Freerouting native CLI (no Java). Deterministic without the optimizer; reads planes and diff pairs from the DSN.
  // A local build (install_router.mjs) takes the place of the release; `version` is then the build's.
  freerouting: {
    release: "2.6.0", local: true, exe: "freerouting-cli", env: "FREEROUTING_CLI", license: "GPL-3.0",
    get version() { return routerStatus("freerouting").version; },
    home: "https://github.com/freerouting/freerouting", url: gh("freerouting/freerouting", "v2.6.0"),
    assets: {
      "win32-x64": ["freerouting-cli-2.6.0-windows-x64.zip", "2a93b1521468a2c8f27dadd2ac891b831448968e1ab8d5d3cf390d73b7fec263"],
      "linux-x64": ["freerouting-cli-2.6.0-linux-x64.tar.gz", "dafccebde17577c6752e755eaba40504a6b37df03842b57be8b1bc9d17132445"],
      "linux-arm64": ["freerouting-cli-2.6.0-linux-arm64.tar.gz", "fdbe82a36a1ae1e937819670630cfb5d05e6844850afc0144792e5d6c4ca9ab5"],
      "darwin-arm64": ["freerouting-cli-2.6.0-macos-arm64.tar.gz", "3ddca95100520dcb8390e88c6b35ea0609a33e58c4c1892cc78f37f7a645ff5e"],
      "darwin-x64": ["freerouting-cli-2.6.0-macos-x64.tar.gz", "f10fc56f6a3683a1de179707713e6604da7422ab0b9d16ba53b10a4d7c763ee5"],
    },
  },
  // fastroute: Rust port of Freerouting. Optional; weaker plane handling on RC4 (see free-router docs/router-engine-trial.md).
  fastroute: {
    release: "0.1.16", get version() { return this.release; }, exe: "fastroute", env: "FASTROUTE", license: "GPL-3.0",
    home: "https://github.com/parisxmas/fastroute", url: gh("parisxmas/fastroute", "v0.1.16"),
    assets: {
      "win32-x64": ["fastroute-0.1.16-windows-x64.zip", "851566bcb2901c24a2692c153507c46ab75a56344a6156665d9b9dfb804ef1ed"],
      "win32-arm64": ["fastroute-0.1.16-windows-arm64.zip", "3661b325a64fff8a4da92effd26e009cf05dab08a4c71239247b8570b40f7253"],
      "linux-x64": ["fastroute-0.1.16-linux-x64.tar.gz", "7caceb25dcd0f0acdd59f314ac9739c8acb7fabbbdbe62519d0e61e03d35b59a"],
      "linux-arm64": ["fastroute-0.1.16-linux-arm64.tar.gz", "23b80239e8d9315490a1d075fa2abc9fee45800799f3191b07e797b47f7a4af1"],
      "darwin-arm64": ["fastroute-0.1.16-macos-arm64.tar.gz", "bd2040500455edd10b953ec5a1053a050017d394efd7c1d37d6f8da008b36f4c"],
      "darwin-x64": ["fastroute-0.1.16-macos-x64.tar.gz", "b6af6a73aeaf46a878367c3c1ef6e4c2300d31146dd5b1f636aecd3e7aefd2df"],
    },
  },
};

// Accepted engine names -> router. "freerouting-cli" was the name for one release; the 2.1.0 jar is gone.
const ALIASES = { freerouting: "freerouting", "freerouting-cli": "freerouting", fastroute: "fastroute" };
export const ENGINES = Object.keys(ALIASES);
export const DEFAULT_ROUTER = "freerouting";

export function routerName(engine) {
  const n = ALIASES[engine || DEFAULT_ROUTER];
  if (!n) throw new Error(`unknown router engine '${engine}' (${ENGINES.join(" | ")})`);
  return n;
}

export function routersDir() {
  if (process.env.EASYEDA_MCP_ROUTERS) return process.env.EASYEDA_MCP_ROUTERS;
  if (process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, "easyeda-mcp", "routers");
  return join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "easyeda-mcp", "routers");
}

const EXE = process.platform === "win32" ? ".exe" : "";
const platformKey = () => `${process.platform}-${process.arch}`;

function findExe(dir, exeName, depth = 3) {
  if (!existsSync(dir)) return null;
  if (existsSync(join(dir, exeName + EXE))) return join(dir, exeName + EXE);
  if (depth <= 0) return null;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      const p = findExe(join(dir, e.name), exeName, depth - 1);
      if (p) return p;
    }
  }
  return null;
}

/** Freerouting's user data folder for pcb-flow runs (FREEROUTING__USER_DATA_PATH, default <routers dir>/freerouting-userdata).
 *  Kept apart from the user's own (%APPDATA%/freerouting): a build with another version string re-saves the
 *  freerouting.json it finds there and drops its router settings, which changes every later run of any build. */
export function routerUserData() {
  const p = process.env.FREEROUTING__USER_DATA_PATH || join(routersDir(), "freerouting-userdata");
  mkdirSync(p, { recursive: true });
  return p;
}

/** A local build installed with installLocal: { version, sha256, from, installed, path, dir } or null. */
export function localBuild(name) {
  const dir = join(routersDir(), `${name}-local`);
  const path = join(dir, ROUTERS[name].exe + EXE);
  if (!existsSync(path)) return null;
  let info = {};
  try { info = JSON.parse(readFileSync(join(dir, "local.json"), "utf-8")); } catch {}
  return { version: info.version || "local", sha256: info.sha256 || null, from: info.from || null,
    installed: info.installed || null, path, dir };
}

/** Where a router is (or would be) installed: { name, version, path|null, source: env|local|installed|missing, dir }.
 *  Precedence: the env variable, then a local build, then the pinned release. */
export function routerStatus(name) {
  const r = ROUTERS[name];
  const dir = join(routersDir(), `${name}-${r.release}`);
  if (process.env[r.env]) {
    const p = process.env[r.env];
    return { name, version: "custom", path: existsSync(p) ? p : null, source: "env", env: r.env, dir };
  }
  const lb = r.local ? localBuild(name) : null;
  if (lb) return { name, version: lb.version, path: lb.path, source: "local", dir: lb.dir, sha256: lb.sha256, from: lb.from,
    release: r.release, home: r.home, license: r.license };
  const path = findExe(dir, r.exe);
  return { name, version: r.release, path, source: path ? "installed" : "missing", dir,
    asset: (r.assets[platformKey()] || [])[0] || null, home: r.home, license: r.license };
}

const pending = new Map();

/** Path of the router's executable, downloading and verifying the pinned release on first use. */
export async function ensureRouter(engine, { download = true } = {}) {
  const name = routerName(engine);
  const st = routerStatus(name);
  if (st.source === "env") {
    if (!st.path) throw new Error(`${st.env}=${process.env[st.env]} does not exist`);
    return { ...st, downloaded: false };
  }
  if (st.path) return { ...st, downloaded: false };
  if (!download) throw new Error(`${name} ${ROUTERS[name].release} is not installed (run pcb_flow_router_setup)`);
  if (!pending.has(name)) pending.set(name, install(name).finally(() => pending.delete(name)));
  await pending.get(name);
  const done = routerStatus(name);
  if (!done.path) throw new Error(`${name}: installed to ${done.dir} but ${ROUTERS[name].exe}${EXE} was not found inside`);
  return { ...done, downloaded: true };
}

async function install(name) {
  const r = ROUTERS[name];
  const a = r.assets[platformKey()];
  if (!a) throw new Error(`${name} ${r.release} has no build for ${platformKey()}; set ${r.env} to a local ${r.exe} binary`);
  const [asset, sha] = a;
  const root = routersDir();
  mkdirSync(root, { recursive: true });
  const tmp = join(root, `.tmp-${name}-${process.pid}-${Date.now()}`);
  mkdirSync(tmp, { recursive: true });
  try {
    const res = await fetch(r.url(asset), { redirect: "follow", signal: AbortSignal.timeout(10 * 60 * 1000) });
    if (!res.ok) throw new Error(`download ${r.url(asset)}: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const got = createHash("sha256").update(buf).digest("hex");
    if (got !== sha) throw new Error(`${asset}: SHA256 ${got} does not match the pinned ${sha}`);
    const archive = join(tmp, asset);
    writeFileSync(archive, buf);
    const out = join(tmp, "x");
    mkdirSync(out);
    // Windows 10+ ships bsdtar (reads .zip); Git's GNU tar on PATH would not, so call it by full path
    const tar = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
    const x = spawnSync(tar, ["-xf", archive, "-C", out], { encoding: "utf-8", timeout: 5 * 60 * 1000 });
    if (x.status !== 0) throw new Error(`unpack ${asset}: ${(x.stderr || x.error?.message || "").slice(-500)}`);
    const exe = findExe(out, r.exe);
    if (!exe) throw new Error(`${asset} does not contain ${r.exe}${EXE}`);
    if (process.platform !== "win32") chmodSync(exe, 0o755);
    const dir = join(root, `${name}-${r.release}`);
    rmSync(dir, { recursive: true, force: true });
    renameSync(out, dir);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Version a Freerouting CLI build reports on start, or null. Bounded to 60 s. The free-router fork keeps the
 *  release version (another version would make it re-save the shared freerouting.json and drop its router
 *  settings) and adds a marker: "Freerouting CLI v2.6.0 (build-date: ...) free-router fork fr.1" -> "2.6.0-fr.1". */
export function probeVersion(exe) {
  const p = spawnSync(exe, ["--help", "--gui.enabled=false", "--usage_and_diagnostic_data.disable_analytics=true"],
    { encoding: "utf-8", timeout: 60 * 1000, killSignal: "SIGKILL", windowsHide: true,
      env: { ...process.env, FREEROUTING__USAGE_AND_DIAGNOSTIC_DATA__DISABLE_ANALYTICS: "true",
        FREEROUTING__USER_DATA_PATH: routerUserData() } });
  const m = ((p.stdout || "") + (p.stderr || "")).match(/Freerouting CLI v(\S+)[^\r\n]*?(?:free-router fork (\S+))?\s*$/m);
  return m ? (m[2] ? `${m[1]}-${m[2]}` : m[1]) : null;
}

/** Install a local build of a router (copied, with version and SHA256 in local.json); it then replaces the release. */
export function installLocal(name, exe) {
  const r = ROUTERS[name];
  if (!r?.local) throw new Error(`${name} has no local build slot (${Object.keys(ROUTERS).filter((n) => ROUTERS[n].local).join(" | ")})`);
  if (!existsSync(exe)) throw new Error(`${exe} does not exist`);
  const version = probeVersion(exe);
  if (!version) throw new Error(`${exe} did not report a Freerouting CLI version (is it freerouting-cli?)`);
  const sha256 = createHash("sha256").update(readFileSync(exe)).digest("hex");
  const root = routersDir();
  mkdirSync(root, { recursive: true });
  const tmp = join(root, `.tmp-${name}-local-${process.pid}-${Date.now()}`);
  mkdirSync(tmp, { recursive: true });
  try {
    copyFileSync(exe, join(tmp, r.exe + EXE));
    if (process.platform !== "win32") chmodSync(join(tmp, r.exe + EXE), 0o755);
    writeFileSync(join(tmp, "local.json"), JSON.stringify({ version, sha256, from: exe, installed: new Date().toISOString() }, null, 2) + "\n");
    const dir = join(root, `${name}-local`);
    rmSync(dir, { recursive: true, force: true });
    renameSync(tmp, dir);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return routerStatus(name);
}

/** Remove a local build; the pinned release is used again. */
export function removeLocal(name) {
  rmSync(join(routersDir(), `${name}-local`), { recursive: true, force: true });
  return routerStatus(name);
}
