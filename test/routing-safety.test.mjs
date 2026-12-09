import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, webcrypto } from "node:crypto";
import { File } from "node:buffer";
import { makeFlow, routeRuns } from "../pcb-flow/flow.mjs";
import { routingBudget, localJarRuntime, canImportRoute } from "../pcb-flow/router-runtime.mjs";
import { importRoutedSession } from "../pcb-flow/import-routing.mjs";
import { normalizePcbSource, SOURCE_FINGERPRINT_STRATEGY, SOURCE_FINGERPRINT_PRELUDE } from "../pcb-flow/source-fingerprint.mjs";
import { ROUTING_CLEAR_PRELUDE } from "../pcb-flow/routing-clear.mjs";
import { ROUTE_IMPORT_PROOF_PRELUDE, inspectRouteEvidence } from "../pcb-flow/route-evidence.mjs";

const hash = text => createHash("sha256").update(text).digest("hex");
const snippet = name => readFileSync(new URL("../pcb-flow/js/" + name, import.meta.url), "utf8");
const identity = { projectUuid: "project-a", documentUuid: "pcb-2" };
const doc = { documentType: 3, parentProjectUuid: identity.projectUuid, uuid: identity.documentUuid };
const ses = '(session "test" (routes (network_out)))';
const source = '{"type":"DOCHEAD"}||{"docType":"PCB","client":"export-a","uuid":"pcb-2","updateTime":1,"version":"1","futureFlag":1}|\n' +
  '{"type":"LINE","id":"track"}||{"layerId":1,"x1":10,"y1":20,"x2":30,"y2":20}|\n' +
  '{"type":"ARC","id":"arc"}||{"layerId":2,"startX":10,"startY":20,"endX":30,"endY":20}|\n' +
  '{"type":"VIA","id":"via"}||{"centerX":30,"centerY":20}|\n' +
  '{"type":"COMPONENT","id":"u1"}||{"x":100,"y":200,"rotation":90}|\n';
const fingerprint = text => ({ strategy: SOURCE_FINGERPRINT_STRATEGY,
  sha256: hash(normalizePcbSource(text, identity.documentUuid)) });
const importProof = sesText => ({ schema: "pcb-route-import/v1", incomplete: 0,
  inputDsnSha256: hash("(pcb test)"), outputSesSha256: hash(sesText),
  clearance: { schema: null, hashVerified: false, policy: "legacy-zero-total", baselineCount: 0, outputCount: 0, newCount: 0, pass: true } });
function importFixture({ current = doc, currentSource = source, switchAfterRead = false, importedLines } = {}) {
  const calls = [];
  let identities = 0;
  const lineData = [{ primitiveId: "track", layer: 1, lineWidth: 6 }, { primitiveId: "outline", layer: 11, lineWidth: 10 }];
  const arcData = [{ primitiveId: "arc", layer: 2 }, { primitiveId: "silk", layer: 3 }];
  let viaIds = ["via"];
  const removeRecords = ids => { currentSource = currentSource.split("\n").filter(line => !line || !ids.includes(JSON.parse(line.split("||")[0]).id)).join("\n"); };
  const r = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => (++identities > 1 && switchAfterRead) ? { ...doc, uuid: "other" } : current },
    sys_FileManager: { getDocumentSource: async () => currentSource },
    pcb_PrimitiveLine: { getAll: async () => lineData, delete: async ids => {
      calls.push(["delete-lines", ids]); removeRecords(ids);
      for (let i = lineData.length - 1; i >= 0; i--) if (ids.includes(lineData[i].primitiveId)) lineData.splice(i, 1);
      return true;
    } },
    pcb_PrimitiveArc: { getAll: async () => arcData, delete: async ids => {
      calls.push(["delete-arcs", ids]); removeRecords(ids);
      for (let i = arcData.length - 1; i >= 0; i--) if (ids.includes(arcData[i].primitiveId)) arcData.splice(i, 1);
      return true;
    }, getAllPrimitiveId: async () => arcData.map(p => p.primitiveId) },
    pcb_PrimitiveVia: { getAllPrimitiveId: async () => viaIds, delete: async ids => {
      calls.push(["delete-vias", ids]); removeRecords(ids); viaIds = viaIds.filter(id => !ids.includes(id)); return true;
    } },
    pcb_Document: { importAutoRouteSesFile: async file => {
      calls.push(["import", await file.text()]);
      if (importedLines) lineData.splice(0, lineData.length, ...importedLines);
      return true;
    } },
  };
  const fn = new Function("r", "File", "crypto", "TextEncoder", ROUTING_CLEAR_PRELUDE + ROUTE_IMPORT_PROOF_PRELUDE + "return (" + snippet("import_ses.js") + ");")(r, File, webcrypto, TextEncoder);
  return { run: args => fn({ ses, routingProof: importProof(args?.ses ?? ses), expected: { ...identity, fingerprint: fingerprint(source) }, ...args }), calls };
}

test("default routing uses one job and one optimizer thread, discarding stale sessions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eda-router-budget-"));
  let active = 0, peak = 0;
  const threads = [];
  try {
    const base = join(dir, "route");
    writeFileSync(base + "_s0.ses", "stale");
    writeFileSync(base + "_s0.ses.violations.json", "stale evidence");
    const runs = await routeRuns("freerouting", "unused", "input.dsn", base, { seeds: 3 }, async (name, exe, dsn, sesPath, opts) => {
      assert.equal(existsSync(sesPath), false);
      assert.equal(existsSync(sesPath + ".violations.json"), false);
      peak = Math.max(peak, ++active);
      threads.push(opts.optimizerThreads);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return { ok: true, log: "done", incomplete: 0, violations: 0 };
    });
    assert.equal(peak, 1);
    assert.deepEqual(threads, [1, 1, 1]);
    assert.deepEqual(runs.map(r => r.seed), [0, 1, 2]);
    assert.deepEqual(routingBudget({}), { jobs: 1, optimizerThreads: 1 });
    assert.throws(() => routingBudget({ jobs: 0 }), /jobs/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("local JAR runtime preserves native defaults and uses a command argument array", () => {
  const dir = mkdtempSync(join(tmpdir(), "eda jar runtime "));
  try {
    const jar = join(dir, "local build.jar");
    writeFileSync(jar, "test");
    assert.equal(localJarRuntime({}), null);
    const runtime = localJarRuntime({ FREEROUTING_LOCAL_JAR: jar, FREEROUTING_LOCAL_JAVA: "my-java" });
    assert.equal(runtime.path, "my-java");
    assert.deepEqual(runtime.args, ["-XX:ActiveProcessorCount=1", "-jar", jar]);
    assert.throws(() => localJarRuntime({ FREEROUTING_LOCAL_JAR: join(dir, "missing.jar") }), /not found/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an incomplete, unknown or failing route never qualifies for destructive import", () => {
  const good = { ok: true, incomplete: 0, violations: 0 };
  assert.equal(canImportRoute(good), true);
  for (const change of [{ ok: false }, { incomplete: 1 }, { incomplete: null }, { violations: 1 }, { violations: -1 }, { violations: null }, { gate: false }, { preExistingViolations: 4, totalViolations: 4 }]) {
    assert.equal(canImportRoute({ ...good, ...change }), false);
  }
});

test("invalid SES is rejected before reading or clearing the PCB", async () => {
  const f = importFixture();
  await assert.rejects(f.run({ ses: "not a session" }), /Invalid SES/);
  assert.deepEqual(f.calls, []);
});

test("another PCB in the same project is not touched", async () => {
  const f = importFixture({ current: { ...doc, uuid: "pcb-1" } });
  await assert.rejects(f.run({}), /Active PCB changed/);
  assert.deepEqual(f.calls, []);
});

test("same-named PCB in a different project is not touched", async () => {
  const f = importFixture({ current: { ...doc, parentProjectUuid: "other-project" } });
  await assert.rejects(f.run({}), /Active PCB changed/);
  assert.deepEqual(f.calls, []);
});

test("edits made while routing invalidate the import without deleting copper", async () => {
  const f = importFixture({ currentSource: source + " moved U1" });
  await assert.rejects(f.run({}), /content changed/);
  assert.deepEqual(f.calls, []);
});

test("snapshot preserves raw source and SHA while publishing a versioned design fingerprint", async () => {
  const r = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => doc },
    dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: doc.uuid, parentProjectUuid: doc.parentProjectUuid }) },
    sys_FileManager: { getDocumentSource: async () => source },
  };
  const fn = new Function("r", "crypto", "TextEncoder", SOURCE_FINGERPRINT_PRELUDE +
    "return (" + snippet("snapshot_document.js") + ");")(r, webcrypto, TextEncoder);
  const result = await fn({ withSource: true, expected: identity });
  assert.equal(result.source, source);
  assert.equal(result.sha256, hash(source));
  assert.equal(result.rawSha256, hash(source));
  assert.deepEqual(result.fingerprint, fingerprint(source));
});

test("new export client, time and version are accepted by the design guard", async () => {
  const fresh = source.replace('"client":"export-a"', '"client":"export-b"')
    .replace('"updateTime":1', '"updateTime":987').replace('"version":"1"', '"version":"987"');
  assert.notEqual(hash(fresh), hash(source));
  const f = importFixture({ currentSource: fresh });
  await f.run({});
  assert.equal(f.calls.filter(c => c[0] === "import").length, 1);
});

test("real line, component and unknown DOCHEAD changes are rejected before deletion", async () => {
  for (const [before, after] of [['"x1":10', '"x1":11'], ['"x":100', '"x":101'], ['"futureFlag":1', '"futureFlag":2']]) {
    const f = importFixture({ currentSource: source.replace(before, after) });
    await assert.rejects(f.run({}), /content changed/);
    assert.deepEqual(f.calls, []);
  }
});

test("DOCHEAD UUID or docType mismatch is rejected even if the editor identity appears unchanged", async () => {
  for (const [before, after] of [['"uuid":"pcb-2"', '"uuid":"other"'], ['"docType":"PCB"', '"docType":"SCH"']]) {
    const f = importFixture({ currentSource: source.replace(before, after) });
    await assert.rejects(f.run({}), /DOCHEAD/);
    assert.deepEqual(f.calls, []);
  }
});

test("legacy raw SHA and unknown fingerprint policies are not accepted as design guards", async () => {
  for (const expected of [
    { ...identity, sha256: hash(source) },
    { ...identity, fingerprint: { ...fingerprint(source), strategy: "ignore-all-metadata-v0" } },
  ]) {
    const f = importFixture();
    await assert.rejects(f.run({ expected }), /versioned design fingerprint/);
    assert.deepEqual(f.calls, []);
  }
});

test("a tab switch during source validation is caught before deletion", async () => {
  const f = importFixture({ switchAfterRead: true });
  await assert.rejects(f.run({}), /Active PCB changed/);
  assert.deepEqual(f.calls, []);
});

test("successful guarded import clears only copper and preserves board outline and silk", async () => {
  const f = importFixture();
  const result = await f.run({});
  assert.deepEqual(f.calls, [["delete-lines", ["track"]], ["delete-arcs", ["arc"]], ["delete-vias", ["via"]], ["import", ses]]);
  assert.deepEqual(result.cleared, { lines: 1, arcs: 1, vias: 1, fills: 0, polylines: 0, pours: 0 });
  assert.equal(result.clearVerification.residual, 0);
});

test("explicit width normalization honors differential widths and never changes outline or silk", async () => {
  const lines = [
    { primitiveId: "p", net: "P", layer: 1, lineWidth: 6 },
    { primitiveId: "n", net: "N", layer: 2, lineWidth: 6 },
    { primitiveId: "d", net: "DATA", layer: 15, lineWidth: 8 },
    { primitiveId: "o", net: "", layer: 11, lineWidth: 10 },
    { primitiveId: "s", net: "", layer: 3, lineWidth: 12 },
  ];
  const edits = [];
  const r = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => doc },
    pcb_PrimitiveLine: {
      getAll: async () => lines, getAllPrimitiveId: async () => lines.map(l => l.primitiveId),
      modify: async (id, props) => { edits.push([id, props.lineWidth]); Object.assign(lines.find(l => l.primitiveId === id), props); },
    },
  };
  const fn = new Function("r", "setTimeout", "return (" + snippet("set_widths.js") + ");")(r, callback => callback());
  await fn({ rules: { default: { width: 6 }, N: { width: 7 } },
    diffPairs: [{ p: "P", n: "N", width_mil: 9.5 }], expected: identity });
  assert.deepEqual(edits, [["p", 9.5], ["n", 7], ["d", 6]]);
  assert.equal(lines.find(l => l.primitiveId === "o").lineWidth, 10);
  assert.equal(lines.find(l => l.primitiveId === "s").lineWidth, 12);
});

test("SES import keeps a 5mil pad escape alongside a 9.5mil trunk on the same net", async () => {
  const mixed = '(session "mixed" (routes (resolution mil 1000) (network_out (net "P" ' +
    '(wire (path Top 5000 0 0 20000 0)) (wire (path Top 9500 20000 0 100000 0))))))';
  const f = importFixture({ importedLines: [
    { primitiveId: "escape", net: "P", layer: 1, lineWidth: 5 },
    { primitiveId: "trunk", net: "P", layer: 1, lineWidth: 9.5 },
  ] });
  const helpers = [], dir = mkdtempSync(join(tmpdir(), "eda-width-proof-"));
  try {
    const dsnPath = join(dir, "input.dsn"), sesPath = join(dir, "output.ses");
    writeFileSync(dsnPath, "(pcb test)"); writeFileSync(sesPath, mixed);
    const evidence = inspectRouteEvidence({ dsnPath, sesPath, totalViolations: 0, preExistingViolations: 0 }).summary;
    const result = await importRoutedSession(async (name, args) => {
      helpers.push(name);
      if (name === "import_ses.js") return f.run(args);
      if (name === "snapshot_document.js") {
        assert.deepEqual(args.expected, identity);
        return { identity };
      }
      assert.fail("Import must not normalize widths: " + name);
    }, { dsnPath, sesPath, router: { ok: true, incomplete: 0, violations: 0, totalViolations: 0, preExistingViolations: 0, evidence },
      expected: { ...identity, fingerprint: fingerprint(source) } });
    assert.deepEqual(helpers, ["import_ses.js", "snapshot_document.js"]);
    assert.equal(f.calls.find(call => call[0] === "import")[1], mixed);
    assert.deepEqual(result.widths, { "5": 1, "9.5": 1 });
    assert.equal(result.widthPolicy, "ses");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a flow mutation with an ambiguous timeout is issued only once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eda-no-replay-"));
  let calls = 0;
  try {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(dir, "work"));
    writeFileSync(join(dir, "work", "candidates.json"), JSON.stringify([{ seed: 0, place: [] }]));
    const flow = makeFlow({ evalFn: async () => { calls++; throw new Error("Runtime.evaluate timed out"); }, cdpSend: async () => {} });
    await assert.rejects(flow.applyPlacement(dir, 0), /not replayed/);
    assert.equal(calls, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
