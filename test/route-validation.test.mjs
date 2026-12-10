import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { makeFlow } from "../pcb-flow/flow.mjs";
import { saveRouteJob, loadRouteJob } from "../pcb-flow/route-job.mjs";
import { inspectRouteEvidence } from "../pcb-flow/route-evidence.mjs";
import { normalizePcbSource, SOURCE_FINGERPRINT_STRATEGY } from "../pcb-flow/source-fingerprint.mjs";
import { canImportRoute, routeImportGate } from "../pcb-flow/router-runtime.mjs";
import { ROUTE_VALIDATION_POLICY_SCHEMA, captureRouteValidation, buildRouteValidationSidecar,
  inspectRouteValidation, validateUsbLayeredReport, validateUsbCopperReport, normalizeRouteValidationPolicy } from "../pcb-flow/route-validation.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const clone = value => JSON.parse(JSON.stringify(value));
const types = ["via_barrel_count", "plated_pin_barrel_count", "layer_transition_count"];
const endpoint = (ref, pin) => ({ ref, pin, padId: ref + "-" + pin });

function mappingFixture() {
  const pairs = [];
  for (let channel = 0; channel < 5; channel++) {
    const u = "U" + channel, j = "J" + channel, cp = "CP" + channel, cn = "CN" + channel;
    const add = (role, kind, p, n, pe, ne) => pairs.push({ name: "USB" + channel + "_" + role, channel, kind,
      positive_net: p, negative_net: n, positive_endpoints: pe, negative_endpoints: ne });
    add("tx_before_caps", "SuperSpeed Gen2 TX, U1 side of AC capacitors", "pre" + channel + "+", "pre" + channel + "-",
      [endpoint(u, "tp"), endpoint(cp, "1")], [endpoint(u, "tn"), endpoint(cn, "1")]);
    add("tx_after_caps", "SuperSpeed Gen2 TX, connector side of AC capacitors", "post" + channel + "+", "post" + channel + "-",
      [endpoint(cp, "2"), endpoint(j, "tp")], [endpoint(cn, "2"), endpoint(j, "tn")]);
    add("rx", "SuperSpeed Gen2 RX", "rx" + channel + "+", "rx" + channel + "-",
      [endpoint(u, "rp"), endpoint(j, "rp")], [endpoint(u, "rn"), endpoint(j, "rn")]);
    add("usb2", "USB2 High Speed D+/D-", "HSD" + channel + "+", "HSD" + channel + "-",
      [endpoint(u, "hp"), ...((channel === 0 ? ["A6", "B6"] : ["hp"]).map(pin => endpoint(j, pin)))],
      [endpoint(u, "hn"), ...((channel === 0 ? ["A7", "B7"] : ["hn"]).map(pin => endpoint(j, pin)))]);
  }
  const components = new Map();
  for (const pair of pairs) for (const polarity of ["positive", "negative"]) {
    for (const e of pair[polarity + "_endpoints"]) {
      const c = components.get(e.ref) || { des: e.ref, id: e.ref, layer: 1, x: 0, y: 0, pins: [] };
      if (!c.pins.some(pin => pin.n === e.pin)) c.pins.push({ n: e.pin, net: pair[polarity + "_net"], x: c.pins.length * 40, y: 100 });
      components.set(e.ref, c);
    }
  }
  return { mapping: { pair_count: 20, pairs }, board: { comps: [...components.values()] } };
}

function path(from, to, net, planar, viaCount = 0) {
  const node = (id, xy) => ({ id, node: id.split("::")[1], layer: id.split("::")[0], net, xy_mil: xy });
  const nodes = [node(from.landing, from.xyMil)];
  if (viaCount) {
    assert.equal(viaCount, 2);
    nodes.push(node("Top::via:0", [20, 30]), node("Bottom::via:0", [20, 30]),
      node("Bottom::via:1", [40, 30]), node("Top::via:1", [40, 30]));
  }
  nodes.push(node(to.landing, to.xyMil));
  const edges = [];
  for (let i = 0; i < nodes.length - 1; i++) {
    const a = nodes[i], b = nodes[i + 1], barrel = a.layer !== b.layer;
    edges.push({ from: a.id, to: b.id, length_mm: barrel ? 1.6 : planar / (viaCount ? 3 : 1),
      kind: barrel ? "via_barrel" : "planar",
      ...(barrel ? { net, xy_mil: a.xy_mil, diameter_mil: 18 } : { layer: a.layer }) });
  }
  return { connected: true, from: from.landing, to: to.landing, net, planar_center_path_mm: planar,
    barrel_mm: viaCount * 1.6, geometric_path_mm: planar + viaCount * 1.6,
    via_barrel_count: viaCount, plated_pin_barrel_count: 0, layer_transition_count: viaCount,
    nodes, edges, transitions: edges.filter(e => e.kind !== "planar") };
}

function reports(policy, hashes, lengths = {}) {
  const pairs = policy.pairs.map(pair => {
    const branches = pair.positive_endpoints.length === 3 ? ["A", "B"] : ["main"];
    const paths = branches.map((branch, index) => {
      // A/B absolute lengths intentionally differ. Only each orientation's P/N skew is constrained.
      const [lp, ln, vp = 0, vn = 0] = lengths[pair.name + "/" + branch] || (branch === "B" ? [30, 30.1] : [10, 10]);
      const p = path(pair.positive_endpoints[0], pair.positive_endpoints[index + 1], pair.positive_net, lp, vp);
      const n = path(pair.negative_endpoints[0], pair.negative_endpoints[index + 1], pair.negative_net, ln, vn);
      return { branch, connected: true, budget_mm: pair.budgetMm, p, n,
        geometric_skew_mm: Math.abs(p.geometric_path_mm - n.geometric_path_mm),
        planar_center_skew_mm: Math.abs(lp - ln), equal_transition_types: true,
        geometric_skew_within_budget: true };
    });
    return { name: pair.name, channel: pair.channel, kind: pair.kind, positive_net: pair.positive_net,
      negative_net: pair.negative_net, budget_mm: pair.budgetMm, paths, pass: true };
  });
  const tx_channels = policy.txChannels.map(channel => {
    const members = channel.segments.map(name => pairs.find(pair => pair.name === name).paths[0]);
    const p = members.reduce((s, item) => s + item.p.geometric_path_mm, 0);
    const n = members.reduce((s, item) => s + item.n.geometric_path_mm, 0);
    return { channel: channel.channel, segments: channel.segments, connected: true, budget_mm: 0.127,
      p_geometric_path_mm: p, n_geometric_path_mm: n, geometric_skew_mm: Math.abs(p - n),
      p_transitions: Object.fromEntries(types.map(name => [name, members.reduce((s, item) => s + item.p[name], 0)])),
      n_transitions: Object.fromEntries(types.map(name => [name, members.reduce((s, item) => s + item.n[name], 0)])), pass: true };
  });
  return { layered: { schema: "private-usb-hub-layered-paths-v1", auditor_sha256: sha("fixture-auditor"),
    input_sha256: hashes, board_thickness_mm: 1.6, pair_count: 20, path_comparison_count: 21, pairs, tx_channels,
    checks: { all_paths_connected: true, all_path_skews_within_budget: true } },
  copper: { schema: "private-usb-hub-route-audit-v1", source_hashes: hashes, components: policy.componentCount,
    pads: policy.padCount, pair_count: 20, unrouted: [], thin_traces: [], min_trace_width_mil: 5,
    checks: { all_segment_trace_skews: false } } };
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "usb-route-policy-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "work")); mkdirSync(join(dir, "job"));
  const { mapping, board } = mappingFixture();
  const mappingPath = join(dir, "mapping.json");
  const spec = { diff_pairs: mapping.pairs.map(pair => ({ p: pair.positive_net, n: pair.negative_net,
    max_skew_mm: pair.kind.startsWith("USB2 ") ? 0.254 : 0.127 })),
    route_validation: { schema: ROUTE_VALIDATION_POLICY_SCHEMA, required: true, mappingPath,
      boardThicknessMm: 1.6, minTraceWidthMil: 5, widthToleranceMil: 0.01,
      usb2MaxSkewMm: 0.254, superSpeedMaxSkewMm: 0.127, txChannelMaxSkewMm: 0.127 } };
  writeFileSync(mappingPath, JSON.stringify(mapping));
  writeFileSync(join(dir, "floorplan.json"), JSON.stringify(spec));
  writeFileSync(join(dir, "work", "board.json"), JSON.stringify(board));
  writeFileSync(join(dir, "work", "sch.json"), "[]");
  const dsn = '(pcb "fixture")\n', ses = '(session "fixture" (routes (network_out)))\n';
  const dsnPath = join(dir, "input.dsn"), sesPath = join(dir, "output.ses");
  writeFileSync(dsnPath, dsn); writeFileSync(sesPath, ses);
  const captured = captureRouteValidation({ workDir: dir, spec, dsnBytes: Buffer.from(dsn) });
  const checked = inspectRouteEvidence({ dsnPath, sesPath, totalViolations: 0, preExistingViolations: 0 });
  const source = '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"fixture-pcb","client":"test","updateTime":1,"version":"1"}|';
  const backupFile = join(dir, "job", "source.txt"); writeFileSync(backupFile, source);
  const identity = { projectUuid: "fixture-project", documentUuid: "fixture-pcb" };
  const fingerprint = { strategy: SOURCE_FINGERPRINT_STRATEGY, sha256: sha(normalizePcbSource(source, identity.documentUuid)) };
  const before = { identity, fingerprint, backup: { file: backupFile, rawSha256: sha(source), identity, fingerprint } };
  const router = { ok: true, processExitCode: 0, kernelState: "COMPLETED", kernelStatusReported: true,
    incomplete: 0, violations: 0, totalViolations: 0, preExistingViolations: 0, evidence: checked.summary, sesTxt: ses,
    validation: { required: true, pass: false, policySha256: captured.policySha256 } };
  const saved = saveRouteJob({ folder: join(dir, "job"), before, dsnBytes: Buffer.from(dsn), router, validation: captured });
  const job = loadRouteJob(saved.file, saved.sha256), policy = job.validation.policy;
  const hashes = { ...Object.fromEntries(Object.entries(job.validation.inputs).map(([name, value]) => [name, value.sha256])), ses: sha(ses) };
  const originals = reports(policy, hashes);
  const paths = { layered: join(dir, "layered.json"), copper: join(dir, "copper.json") };
  const writeReports = values => { for (const name of ["layered", "copper"]) writeFileSync(paths[name], JSON.stringify(values[name])); };
  writeReports(originals);
  const build = () => buildRouteValidationSidecar({ job, jobSha256: saved.sha256, layeredReportPath: paths.layered, copperReportPath: paths.copper });
  const writeSidecar = () => {
    const result = build(), file = join(dir, "validation.json");
    writeFileSync(file, result.bytes, { flag: "wx" });
    return { validationPath: file, validationSha256: result.sha256 };
  };
  return { dir, job, saved, policy, hashes, originals, paths, router, spec, writeReports, build, writeSidecar };
}

test("new required policy freezes complete inputs and blocks automatic import before independent audits", t => {
  const f = fixture(t);
  assert.equal(f.saved.validation.required, true);
  assert.equal(f.job.validation.policy.pairs.length, 20);
  assert.equal(f.job.validation.policy.pathComparisonCount, 21);
  assert.equal(canImportRoute(f.job.router), false);
  assert.ok(routeImportGate(f.job.router).reasons.some(reason => reason.code === "INDEPENDENT_VALIDATION_REQUIRED"));
  assert.throws(() => inspectRouteValidation({ job: f.job, jobSha256: f.saved.sha256 }), /requires validationPath/);
  const relaxed = clone(f.spec); relaxed.route_validation.superSpeedMaxSkewMm = 0.254;
  writeFileSync(join(f.dir, "floorplan.json"), JSON.stringify(relaxed));
  assert.throws(() => captureRouteValidation({ workDir: f.dir, spec: relaxed, dsnBytes: Buffer.from("(pcb fixture)") }), /unsupported superSpeedMaxSkewMm limit/);
});

test("all bound path evidence can pass while HSD0 A/B absolute lengths differ and copper total-net skew reports false", async t => {
  const f = fixture(t), sidecar = f.writeSidecar(), original = readFileSync(f.saved.file);
  const validated = inspectRouteValidation({ job: f.job, jobSha256: f.saved.sha256, ...sidecar });
  assert.equal(validated.pass, true); assert.equal(validated.layered.pathComparisonCount, 21);
  assert.equal(canImportRoute({ ...f.job.router, validation: validated }), true);
  const calls = [], flow = makeFlow({ evalFn: async src => { calls.push(src); return { __ok: true, result: { accepted: true } }; }, cdpSend: async () => {} });
  const result = await flow.importRouting({ jobPath: f.saved.file, jobSha256: f.saved.sha256, ...sidecar });
  assert.equal(result.imported.validation.pass, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(readFileSync(f.saved.file), original);
});

test("known failure magnitudes reject HSD0 branches, HSD1 2/0 barrels, and SSRX2 despite pass:true flags", t => {
  const f = fixture(t);
  const bad = reports(f.policy, f.hashes, { "USB0_usb2/A": [19.286223, 10],
    "USB0_usb2/B": [13.601574, 10], "USB1_usb2/main": [10, 10.00040977, 2, 0], "USB2_rx/main": [10.45720255, 10] });
  const result = validateUsbLayeredReport(bad.layered, f);
  assert.equal(result.pass, false);
  assert.equal(result.reasons.filter(reason => reason.code === "USB_PATH_SKEW").length, 4);
  assert.ok(result.reasons.some(reason => reason.code === "USB_PATH_TRANSITIONS" && reason.pair === "USB1_usb2"));
  f.writeReports(bad);
  assert.throws(f.build, /independent path\/copper gates failed/);
});

test("two individually valid AC segments cannot conceal an excessive complete TX channel skew", t => {
  const f = fixture(t);
  const bad = reports(f.policy, f.hashes, { "USB2_tx_before_caps/main": [10.08, 10], "USB2_tx_after_caps/main": [10.08, 10] });
  const result = validateUsbLayeredReport(bad.layered, f);
  assert.equal(result.pairs.every(pair => pair.pass), true);
  assert.equal(result.pass, false);
  assert.ok(result.reasons.some(reason => reason.code === "USB_TX_SKEW" && reason.channel === 2));
});

test("wrong endpoints, positions, incomplete branches and forged barrel counts fail closed", t => {
  const f = fixture(t);
  for (const mutate of [
    r => { r.pairs[0].paths[0].p.from = "Top::pad:other.1"; },
    r => { r.pairs[0].paths[0].p.nodes[0].xy_mil[0] += 1; },
    r => { r.pairs.find(p => p.name === "USB0_usb2").paths.pop(); },
    r => { r.pairs[0].paths[0].p.via_barrel_count = 1; },
    r => { r.pairs.pop(); },
    r => { r.pairs[0].paths[0].p.edges[0].length_mm += 1; }
  ]) {
    const report = clone(f.originals.layered); mutate(report);
    assert.throws(() => validateUsbLayeredReport(report, f), /Route validation:/);
  }
});

test("layered and copper reports must match every frozen artifact hash", t => {
  const f = fixture(t);
  for (const name of ["board", "dsn", "sch", "floorplan", "mapping", "ses"]) {
    const report = clone(f.originals.layered); report.input_sha256[name] = sha("different-" + name);
    assert.throws(() => validateUsbLayeredReport(report, f), /bound to another/);
  }
  const copper = clone(f.originals.copper); copper.source_hashes.ses = sha("other");
  assert.throws(() => validateUsbCopperReport(copper, f), /bound to another/);
});

test("copper zero-unrouted and minimum width use measurements, not asserted booleans", t => {
  const f = fixture(t), copper = clone(f.originals.copper);
  copper.unrouted.push({ net: "fixture-unrouted" }); copper.min_trace_width_mil = 4.5;
  const result = validateUsbCopperReport(copper, f);
  assert.deepEqual(result.reasons.map(reason => reason.code), ["COPPER_UNROUTED", "COPPER_MIN_WIDTH"]);
});

test("report replacement and sidecar/job identity changes are rejected before any page operation", async t => {
  const f = fixture(t), sidecar = f.writeSidecar(), calls = [];
  const flow = makeFlow({ evalFn: async src => { calls.push(src); throw Error("must not dispatch"); }, cdpSend: async () => {} });
  const bytes = readFileSync(sidecar.validationPath);
  const changed = JSON.parse(bytes); changed.target.documentUuid = "another-pcb";
  writeFileSync(sidecar.validationPath, JSON.stringify(changed));
  await assert.rejects(flow.importRouting({ jobPath: f.saved.file, jobSha256: f.saved.sha256, ...sidecar }), /sidecar changed/);
  await assert.rejects(flow.importRouting({ jobPath: f.saved.file, jobSha256: f.saved.sha256,
    validationPath: sidecar.validationPath, validationSha256: sha(readFileSync(sidecar.validationPath)) }), /binding differs/);
  writeFileSync(sidecar.validationPath, bytes);
  writeFileSync(f.paths.layered, readFileSync(f.paths.layered, "utf8") + "\n");
  await assert.rejects(flow.importRouting({ jobPath: f.saved.file, jobSha256: f.saved.sha256, ...sidecar }), /report file changed/);
  assert.deepEqual(calls, []);
});

test("a frozen input or original SES replacement cannot be accepted using a newly matching sidecar", t => {
  const f = fixture(t), sidecar = f.writeSidecar(), originalJob = readFileSync(f.saved.file);
  const floorplanFile = f.job.validation.inputs.floorplan.file, floorplan = readFileSync(floorplanFile);
  writeFileSync(floorplanFile, Buffer.concat([floorplan, Buffer.from("\n")]));
  assert.throws(() => inspectRouteValidation({ job: f.job, jobSha256: f.saved.sha256, ...sidecar }), /frozen input changed: floorplan/);
  writeFileSync(floorplanFile, floorplan);
  writeFileSync(f.job.artifacts.sesPath, '(session "replacement" (routes (network_out)))');
  assert.throws(() => inspectRouteValidation({ job: f.job, jobSha256: f.saved.sha256, ...sidecar }), /captured routing proof/);
  assert.deepEqual(readFileSync(f.saved.file), originalJob);
});

test("legacy jobs keep their old behavior and cannot be retrofitted with a validation policy", () => {
  const job = { router: { ok: true, incomplete: 0, violations: 0 } };
  assert.equal(inspectRouteValidation({ job, jobSha256: sha("legacy") }), null);
  assert.equal(captureRouteValidation({ workDir: "not-read", spec: {}, dsnBytes: Buffer.alloc(0) }), null);
  assert.equal(canImportRoute(job.router), true);
  assert.throws(() => inspectRouteValidation({ job, jobSha256: sha("legacy"), validationPath: "anything", validationSha256: sha("sidecar") }),
    /cannot acquire a new validation policy/);
});

test("an explicit branched-USB2 budget applies only to HSD0 A/B and stays bounded", () => {
  const { mapping, board } = mappingFixture();
  const spec = { diff_pairs: mapping.pairs.map(pair => ({ p: pair.positive_net, n: pair.negative_net,
    max_skew_mm: pair.kind.startsWith("USB2 ") ? (pair.positive_net === "HSD0+" ? 1.27 : 0.254) : 0.127 })) };
  const config = { schema: ROUTE_VALIDATION_POLICY_SCHEMA, required: true, mappingPath: "mapping.json",
    boardThicknessMm: 1.6, minTraceWidthMil: 5, widthToleranceMil: 0.01,
    usb2MaxSkewMm: 0.254, superSpeedMaxSkewMm: 0.127, txChannelMaxSkewMm: 0.127, usb2BranchedMaxSkewMm: 1.27 };
  const policy = normalizeRouteValidationPolicy(config, spec, mapping, board);
  const hsd0 = policy.pairs.find(pair => pair.positive_net === "HSD0+");
  assert.equal(hsd0.budgetMm, 1.27);
  assert.equal(hsd0.transitionMatch, "count");
  assert.ok(policy.pairs.filter(pair => pair !== hsd0).every(pair => pair.budgetMm <= 0.254 && !pair.transitionMatch));
  // the frozen pair rule must carry the same budget
  const stale = clone(spec); stale.diff_pairs.find(rule => rule.p === "HSD0+").max_skew_mm = 0.254;
  assert.throws(() => normalizeRouteValidationPolicy(config, stale, mapping, board), /differs from its acceptance budget/);
  for (const bad of [1.5, 0.1, "1.27"])
    assert.throws(() => normalizeRouteValidationPolicy({ ...config, usb2BranchedMaxSkewMm: bad }, spec, mapping, board), /usb2BranchedMaxSkewMm/);
  // 1.0 mm on one orientation passes under the explicit budget, 1.3 mm does not
  const hashes = Object.fromEntries(["board", "dsn", "sch", "floorplan", "ses", "mapping"].map(name => [name, sha(name)]));
  const ok = reports(policy, hashes, { "USB0_usb2/A": [10, 11] }).layered;
  assert.equal(validateUsbLayeredReport(ok, { policy, hashes }).pass, true);
  const over = reports(policy, hashes, { "USB0_usb2/A": [10, 11.3] }).layered;
  assert.ok(validateUsbLayeredReport(over, { policy, hashes }).reasons.some(reason => reason.code === "USB_PATH_SKEW"));
});
