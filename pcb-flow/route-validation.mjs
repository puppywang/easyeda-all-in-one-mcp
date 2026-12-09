// Optional independent USB path acceptance, frozen when a new route job starts.
// Existing jobs without this policy keep their original behavior.
import { readFileSync, writeFileSync, mkdirSync, openSync, readSync, closeSync, fstatSync } from "node:fs";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";
import { routeImportGate } from "./router-runtime.mjs";

export const ROUTE_VALIDATION_POLICY_SCHEMA = "usb3-route-validation-policy/v1";
export const ROUTE_VALIDATION_SCHEMA = "usb3-route-validation/v1";
const MAX_BYTES = 32 * 1024 * 1024;
const EPS = 1e-6;
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const isHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const need = (condition, message) => { if (!condition) throw new Error("Route validation: " + message); };
const finite = value => typeof value === "number" && Number.isFinite(value);
const same = (a, b) => canonical(a) === canonical(b);
const close = (a, b, epsilon = EPS) => finite(a) && finite(b) && Math.abs(a - b) <= epsilon;
const key = endpoint => String(endpoint.ref) + "." + String(endpoint.pin);

function readJson(file) {
  file = resolve(file);
  const fd = openSync(file, "r");
  let bytes;
  try {
    const size = fstatSync(fd).size;
    need(size <= MAX_BYTES, "JSON file exceeds 32 MiB.");
    const buffer = Buffer.alloc(Math.min(size + 1, MAX_BYTES + 1));
    let used = 0, n;
    while (used < buffer.length && (n = readSync(fd, buffer, used, buffer.length - used, null)) > 0) used += n;
    need(used === size, "JSON file changed size while being read.");
    bytes = buffer.subarray(0, used);
  } finally { closeSync(fd); }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
  return { file, bytes, sha256: hash(bytes), value: JSON.parse(text) };
}

export function normalizeRouteValidationPolicy(config, spec, mapping, board) {
  need(config?.schema === ROUTE_VALIDATION_POLICY_SCHEMA && config.required === true, "unsupported or optional policy declaration.");
  need(typeof config.mappingPath === "string" && config.mappingPath.length > 0, "mappingPath is required.");
  need(finite(config.boardThicknessMm) && config.boardThicknessMm > 0 && config.boardThicknessMm <= 10, "physical board thickness is invalid.");
  // These are the existing USB-hub acceptance limits, not tunable escape hatches.
  const limits = { minTraceWidthMil: 5, widthToleranceMil: 0.01,
    usb2MaxSkewMm: 0.254, superSpeedMaxSkewMm: 0.127, txChannelMaxSkewMm: 0.127 };
  for (const [name, value] of Object.entries(limits)) need(config[name] === value, "unsupported " + name + " limit.");
  // Optional, explicit budget for the one branched Type-C USB2 pair: its mirrored A/B stubs differ
  // by a fixed amount, so one trunk correction can only centre both orientations. Bounded to
  // 50 mil (1.27 mm, about 8 ps: 0.4 % of a 480 Mb/s unit interval).
  let branched = null;
  if (config.usb2BranchedMaxSkewMm !== undefined) {
    branched = config.usb2BranchedMaxSkewMm;
    need(finite(branched) && branched >= limits.usb2MaxSkewMm && branched <= 1.27,
      "usb2BranchedMaxSkewMm must lie between the USB2 limit and 1.27 mm.");
  }
  need(Array.isArray(board?.comps) && board.comps.length > 0, "complete board components are missing.");
  const components = new Map();
  for (const component of board.comps) {
    need(typeof component.des === "string" && !components.has(component.des) && Array.isArray(component.pins),
      "board component identity or pin list is incomplete.");
    components.set(component.des, component);
  }
  need(Array.isArray(mapping?.pairs) && mapping.pairs.length === 20, "exactly 20 mapped pairs are required.");
  need(Array.isArray(spec.diff_pairs) && spec.diff_pairs.length === 20, "exactly 20 frozen differential rules are required.");
  const names = new Set(), nets = new Set(), channelKinds = new Map(), pairs = [];
  for (const item of mapping.pairs) {
    need(item && typeof item.name === "string" && item.name && !names.has(item.name), "duplicate or missing pair name.");
    names.add(item.name);
    need(Number.isInteger(item.channel) && item.channel >= 0 && item.channel <= 4 && typeof item.kind === "string", "pair channel/kind is invalid.");
    const usb2 = item.kind.startsWith("USB2 "), tx = item.kind.includes(" TX,");
    need(usb2 || item.kind.startsWith("SuperSpeed "), "unknown pair kind.");
    const p = item.positive_net, n = item.negative_net;
    need(typeof p === "string" && p && typeof n === "string" && n && p !== n && !nets.has(p) && !nets.has(n), "pair nets are missing or reused.");
    nets.add(p); nets.add(n);
    const pe = item.positive_endpoints, ne = item.negative_endpoints;
    const isBranched = Array.isArray(pe) && pe.length === 3;
    const budgetMm = usb2 ? (isBranched && branched !== null ? branched : limits.usb2MaxSkewMm) : limits.superSpeedMaxSkewMm;
    const rules = spec.diff_pairs.filter(rule => [rule.p, rule.n].includes(p) && [rule.p, rule.n].includes(n));
    need(rules.length === 1 && rules[0].max_skew_mm === budgetMm, "frozen pair rule differs from its acceptance budget: " + item.name);
    need(Array.isArray(pe) && Array.isArray(ne) && pe.length === ne.length && [2, 3].includes(pe.length), "unsupported endpoint topology.");
    if (pe.length === 3) need(item.channel === 0 && usb2 && p === "HSD0+" && n === "HSD0-" &&
      same(pe.slice(1).map(e => String(e.pin)), ["A6", "B6"]) && same(ne.slice(1).map(e => String(e.pin)), ["A7", "B7"]),
      "only the declared HSD0 A/B branches may have three endpoints.");
    const endpoints = (values, net) => {
      const seen = new Set();
      return values.map(endpoint => {
        need(endpoint && typeof endpoint.ref === "string" && endpoint.ref && endpoint.pin != null, "endpoint reference/pin is missing.");
        const id = key(endpoint), component = components.get(endpoint.ref);
        need(!seen.has(id) && component, "duplicate or unknown endpoint: " + id); seen.add(id);
        const pins = component.pins.filter(pin => String(pin.n) === String(endpoint.pin));
        need(pins.length === 1 && pins[0].net === net && finite(pins[0].x) && finite(pins[0].y), "endpoint net/position does not match the frozen PCB: " + id);
        need([1, 2].includes(component.layer), "unsupported endpoint component layer: " + id);
        return { ref: endpoint.ref, pin: String(endpoint.pin), padId: endpoint.padId ?? null,
          landing: (component.layer === 1 ? "Top" : "Bottom") + "::pad:" + id, xyMil: [pins[0].x, pins[0].y] };
      });
    };
    const pair = { name: item.name, channel: item.channel, kind: item.kind, positive_net: p, negative_net: n,
      budgetMm, tx, ...(isBranched && branched !== null ? { transitionMatch: "count" } : {}), positive_endpoints: endpoints(pe, p), negative_endpoints: endpoints(ne, n) };
    pairs.push(pair);
    const kinds = channelKinds.get(item.channel) || { usb2: 0, tx: 0, rx: 0 };
    kinds[usb2 ? "usb2" : tx ? "tx" : "rx"]++; channelKinds.set(item.channel, kinds);
  }
  need(nets.size === 40 && pairs.filter(p => p.positive_endpoints.length === 3).length === 1 &&
    pairs.reduce((n, p) => n + p.positive_endpoints.length - 1, 0) === 21, "mapped coverage is not 20 pairs / 21 endpoint comparisons.");
  const txChannels = [];
  for (let channel = 0; channel < 5; channel++) {
    need(same(channelKinds.get(channel), { usb2: 1, tx: 2, rx: 1 }), "channel pair roles are incomplete.");
    const members = pairs.filter(pair => pair.channel === channel && pair.tx);
    // Both segments of each polarity must meet opposite pins of the same AC capacitor.
    const capacitor = polarity => {
      const a = members[0][polarity + "_endpoints"], b = members[1][polarity + "_endpoints"];
      const shared = a.flatMap(x => b.filter(y => y.ref === x.ref).map(y => [x, y]));
      need(shared.length === 1 && same(shared[0].map(e => e.pin).sort(), ["1", "2"]), "TX segments do not cross one declared AC capacitor.");
      return shared[0][0].ref;
    };
    const pCap = capacitor("positive"), nCap = capacitor("negative");
    need(pCap !== nCap, "TX polarities share the same capacitor.");
    txChannels.push({ channel, segments: members.map(pair => pair.name), positiveCapacitor: pCap, negativeCapacitor: nCap });
  }
  return { schema: ROUTE_VALIDATION_POLICY_SCHEMA, required: true, ...limits,
    ...(branched !== null ? { usb2BranchedMaxSkewMm: branched } : {}),
    boardThicknessMm: config.boardThicknessMm, pairCount: 20, pathComparisonCount: 21, txChannelCount: 5,
    componentCount: board.comps.length, padCount: board.comps.reduce((n, c) => n + c.pins.length, 0), pairs, txChannels };
}

export function captureRouteValidation({ workDir, spec, dsnBytes }) {
  if (spec.route_validation === undefined) return null;
  const floorplan = readJson(join(workDir, "floorplan.json"));
  need(same(floorplan.value, spec), "floorplan changed while preparing the routing input.");
  const files = { floorplan, board: readJson(join(workDir, "work", "board.json")),
    sch: readJson(join(workDir, "work", "sch.json")),
    mapping: readJson(resolve(workDir, spec.route_validation.mappingPath)) };
  const policy = normalizeRouteValidationPolicy(spec.route_validation, spec, files.mapping.value, files.board.value);
  return { policy, policySha256: hash(canonical(policy)), files, dsnBytes: Buffer.from(dsnBytes) };
}

// Called only while creating a new immutable job. This never adds a policy to an existing job.
export function saveRouteValidation(folder, captured) {
  if (!captured) return undefined;
  const workDir = join(folder, "validation");
  mkdirSync(join(workDir, "work"), { recursive: true });
  const names = { floorplan: "floorplan.json", board: "work/board.json", sch: "work/sch.json", mapping: "mapping.json" };
  const inputs = {};
  for (const [name, relative] of Object.entries(names)) {
    const file = join(workDir, relative), value = captured.files[name];
    writeFileSync(file, value.bytes, { flag: "wx" });
    inputs[name] = { file, sha256: value.sha256 };
  }
  const dsnFile = join(workDir, "work", "route.dsn");
  writeFileSync(dsnFile, captured.dsnBytes, { flag: "wx" });
  inputs.dsn = { file: dsnFile, sha256: hash(captured.dsnBytes) };
  return { schema: ROUTE_VALIDATION_POLICY_SCHEMA, required: true, policy: captured.policy,
    policySha256: captured.policySha256, workDir, inputs };
}

function readFrozen(job) {
  const frozen = job.validation;
  need(frozen?.schema === ROUTE_VALIDATION_POLICY_SCHEMA && frozen.required === true &&
    job.router.validation?.required === true && frozen.policySha256 === job.router.validation.policySha256 &&
    isHash(frozen.policySha256) && hash(canonical(frozen.policy)) === frozen.policySha256, "original job has no consistent frozen validation policy.");
  const values = {}, hashes = {};
  for (const name of ["board", "sch", "floorplan", "mapping"]) {
    const expected = frozen.inputs?.[name];
    need(expected?.file && isHash(expected.sha256), "frozen input is missing: " + name);
    const item = readJson(expected.file);
    need(item.sha256 === expected.sha256, "frozen input changed: " + name);
    values[name] = item.value; hashes[name] = item.sha256;
  }
  const policy = normalizeRouteValidationPolicy(values.floorplan.route_validation, values.floorplan, values.mapping, values.board);
  need(hash(canonical(policy)) === frozen.policySha256, "frozen mapping/rules do not produce the original policy.");
  const dsn = readFileSync(job.artifacts.dsnPath), ses = readFileSync(job.artifacts.sesPath);
  hashes.dsn = hash(dsn); hashes.ses = hash(ses);
  need(hashes.dsn === job.router.evidence?.inputDsnSha256 && hashes.ses === job.router.evidence?.outputSesSha256,
    "job DSN/SES differ from the captured routing proof.");
  need(frozen.inputs.dsn?.sha256 === hashes.dsn && hash(readFileSync(frozen.inputs.dsn.file)) === hashes.dsn,
    "the auditor input DSN differs from the original job.");
  return { policy, hashes };
}

function verifyHashes(actual, expected, names) {
  need(actual && typeof actual === "object", "report input hashes are missing.");
  for (const name of names) need(isHash(actual[name]) && actual[name] === expected[name], "report is bound to another " + name + " input.");
}

function pathMetrics(path, expectedFrom, expectedTo, net, thickness) {
  need(path?.connected === true && path.from === expectedFrom.landing && path.to === expectedTo.landing && path.net === net, "missing or wrong connected endpoint path: " + expectedFrom.landing + " -> " + expectedTo.landing);
  need(Array.isArray(path.nodes) && Array.isArray(path.edges) && path.edges.length > 0 &&
    path.nodes.length === path.edges.length + 1 && path.nodes.length <= 100000, "path edge/node coverage is incomplete.");
  const ids = new Set();
  for (const node of path.nodes) {
    need(node && typeof node.id === "string" && !ids.has(node.id) && node.net === net &&
      ["Top", "Bottom"].includes(node.layer) && node.id.startsWith(node.layer + "::") &&
      Array.isArray(node.xy_mil) && node.xy_mil.length === 2 && node.xy_mil.every(finite), "invalid or repeated path node.");
    ids.add(node.id);
  }
  need(path.nodes[0].id === expectedFrom.landing && path.nodes.at(-1).id === expectedTo.landing &&
    same(path.nodes[0].xy_mil, expectedFrom.xyMil) && same(path.nodes.at(-1).xy_mil, expectedTo.xyMil),
    "path node endpoints/positions disagree with the frozen PCB terminals.");
  let planar = 0, barrel = 0, vias = 0, pins = 0;
  const transitions = [];
  for (let i = 0; i < path.edges.length; i++) {
    const edge = path.edges[i], a = path.nodes[i], b = path.nodes[i + 1];
    need(edge?.from === a.id && edge.to === b.id && finite(edge.length_mm) && edge.length_mm >= 0, "broken or invalid path edge chain.");
    if (edge.kind === "planar") {
      need(a.layer === b.layer && edge.layer === a.layer, "planar edge changes layer.");
      planar += edge.length_mm;
    } else {
      need(["via_barrel", "plated_pin_barrel"].includes(edge.kind) && a.layer !== b.layer &&
        a.id.slice(a.id.indexOf("::") + 2) === b.id.slice(b.id.indexOf("::") + 2) &&
        same(a.xy_mil, b.xy_mil) && edge.net === net && close(edge.length_mm, thickness),
        "barrel identity, layer or physical length is invalid.");
      if (edge.kind === "via_barrel") {
        need(a.id.includes("::via:") && finite(edge.diameter_mil) && edge.diameter_mil > 0, "ordinary barrel is not a via.");
        vias++;
      } else {
        need(a.id.includes("::pad:") && edge.pad === a.id.split("::pad:")[1], "plated-pin barrel is not its declared pad.");
        pins++;
      }
      barrel += edge.length_mm; transitions.push(edge);
    }
  }
  const result = { planar, barrel, length: planar + barrel, via_barrel_count: vias,
    plated_pin_barrel_count: pins, layer_transition_count: vias + pins };
  need(close(path.planar_center_path_mm, planar) && close(path.barrel_mm, barrel) && close(path.geometric_path_mm, result.length),
    "reported path totals do not equal the edge lengths.");
  for (const name of ["via_barrel_count", "plated_pin_barrel_count", "layer_transition_count"])
    need(path[name] === result[name], "reported barrel counts do not equal the path transitions.");
  need(Array.isArray(path.transitions) && same(path.transitions, transitions), "transition detail differs from the actual path edges.");
  return result;
}

export function validateUsbLayeredReport(report, { policy, hashes }) {
  need(report?.schema === "private-usb-hub-layered-paths-v1", "unsupported layered-path report.");
  verifyHashes(report.input_sha256, hashes, ["board", "dsn", "sch", "floorplan", "ses", "mapping"]);
  need(isHash(report.auditor_sha256) && report.board_thickness_mm === policy.boardThicknessMm &&
    report.pair_count === 20 && report.path_comparison_count === 21, "layered report coverage/thickness is wrong.");
  need(Array.isArray(report.pairs) && report.pairs.length === 20 &&
    new Set(report.pairs.map(pair => pair.name)).size === 20, "layered pair list is incomplete or repeated.");
  const metrics = new Map(), pairs = [], reasons = [];
  const types = ["via_barrel_count", "plated_pin_barrel_count", "layer_transition_count"];
  for (const expected of policy.pairs) {
    const pair = report.pairs.find(value => value.name === expected.name);
    need(pair && pair.channel === expected.channel && pair.kind === expected.kind &&
      pair.positive_net === expected.positive_net && pair.negative_net === expected.negative_net &&
      pair.budget_mm === expected.budgetMm, "mapped pair identity/budget differs: " + expected.name);
    const branches = expected.positive_endpoints.length === 3 ? ["A", "B"] : ["main"];
    need(Array.isArray(pair.paths) && same(pair.paths.map(path => path.branch).sort(), [...branches].sort()), "mapped endpoint branch coverage differs.");
    for (let index = 0; index < branches.length; index++) {
      const branch = branches[index], comparison = pair.paths.find(path => path.branch === branch);
      need(comparison.budget_mm === expected.budgetMm, "path budget differs from the frozen policy.");
      const p = pathMetrics(comparison.p, expected.positive_endpoints[0], expected.positive_endpoints[index + 1], expected.positive_net, policy.boardThicknessMm);
      const n = pathMetrics(comparison.n, expected.negative_endpoints[0], expected.negative_endpoints[index + 1], expected.negative_net, policy.boardThicknessMm);
      // A branched pair under the explicit policy may cross at a connector's plated pin on one leg
      // and at a via on the other: both are full-thickness barrels, so the count must match.
      const skew = Math.abs(p.length - n.length), typedEqual = expected.transitionMatch === "count"
        ? p.layer_transition_count === n.layer_transition_count
        : types.every(name => p[name] === n[name]);
      need(close(comparison.geometric_skew_mm, skew) && close(comparison.planar_center_skew_mm, Math.abs(p.planar - n.planar)),
        "reported pair skew differs from its endpoint path lengths.");
      const row = { name: expected.name, branch, geometricSkewMm: skew, budgetMm: expected.budgetMm,
        pTransitions: Object.fromEntries(types.map(name => [name, p[name]])),
        nTransitions: Object.fromEntries(types.map(name => [name, n[name]])), pass: typedEqual && skew <= expected.budgetMm + EPS };
      if (!typedEqual) reasons.push({ code: "USB_PATH_TRANSITIONS", pair: expected.name, branch, message: "P/N ordinary-via and plated-pin barrel counts differ." });
      if (skew > expected.budgetMm + EPS) reasons.push({ code: "USB_PATH_SKEW", pair: expected.name, branch, skewMm: skew, budgetMm: expected.budgetMm });
      pairs.push(row); metrics.set(expected.name + "/" + branch, { p, n });
    }
  }
  need(Array.isArray(report.tx_channels) && report.tx_channels.length === 5 &&
    new Set(report.tx_channels.map(channel => channel.channel)).size === 5, "complete TX channel coverage is missing.");
  const channels = [];
  for (const expected of policy.txChannels) {
    const channel = report.tx_channels.find(value => value.channel === expected.channel);
    need(channel && same([...channel.segments].sort(), [...expected.segments].sort()) &&
      channel.budget_mm === policy.txChannelMaxSkewMm && channel.connected === true, "TX channel identity/coverage differs.");
    const members = expected.segments.map(name => metrics.get(name + "/main"));
    need(members.every(Boolean), "TX channel references missing endpoint paths.");
    const p = members.reduce((n, item) => n + item.p.length, 0), n = members.reduce((n, item) => n + item.n.length, 0);
    const pc = Object.fromEntries(types.map(name => [name, members.reduce((n, item) => n + item.p[name], 0)]));
    const nc = Object.fromEntries(types.map(name => [name, members.reduce((n, item) => n + item.n[name], 0)]));
    const skew = Math.abs(p - n), typedEqual = same(pc, nc);
    need(close(channel.p_geometric_path_mm, p) && close(channel.n_geometric_path_mm, n) &&
      close(channel.geometric_skew_mm, skew) && same(channel.p_transitions, pc) && same(channel.n_transitions, nc),
      "TX channel totals do not equal its two actual endpoint segments.");
    const pass = typedEqual && skew <= policy.txChannelMaxSkewMm + EPS;
    if (!typedEqual) reasons.push({ code: "USB_TX_TRANSITIONS", channel: expected.channel });
    if (skew > policy.txChannelMaxSkewMm + EPS) reasons.push({ code: "USB_TX_SKEW", channel: expected.channel, skewMm: skew, budgetMm: policy.txChannelMaxSkewMm });
    channels.push({ channel: expected.channel, geometricSkewMm: skew, budgetMm: policy.txChannelMaxSkewMm, pass });
  }
  return { pass: reasons.length === 0, pairCount: 20, pathComparisonCount: pairs.length, txChannelCount: channels.length,
    pairs, txChannels: channels, reasons };
}

export function validateUsbCopperReport(report, { policy, hashes }) {
  need(report?.schema === "private-usb-hub-route-audit-v1", "unsupported copper report.");
  verifyHashes(report.source_hashes, hashes, ["board", "dsn", "sch", "floorplan", "ses"]);
  need(report.components === policy.componentCount && report.pads === policy.padCount && report.pair_count === 20,
    "copper report board coverage differs from the frozen input.");
  need(Array.isArray(report.unrouted) && Array.isArray(report.thin_traces) && finite(report.min_trace_width_mil),
    "copper connectivity/width measurements are missing.");
  const reasons = [];
  if (report.unrouted.length) reasons.push({ code: "COPPER_UNROUTED", count: report.unrouted.length });
  if (report.thin_traces.length || report.min_trace_width_mil < policy.minTraceWidthMil - policy.widthToleranceMil)
    reasons.push({ code: "COPPER_MIN_WIDTH", minimumMil: report.min_trace_width_mil, requiredMil: policy.minTraceWidthMil });
  // Total-net copper skew is deliberately not a path gate, particularly for branched HSD0.
  return { pass: reasons.length === 0, unrouted: report.unrouted.length, minimumWidthMil: report.min_trace_width_mil, reasons };
}

function checkReports(job, jobSha256, sidecar) {
  need(isHash(jobSha256) && sidecar?.schema === ROUTE_VALIDATION_SCHEMA &&
    sidecar.jobSha256 === jobSha256 && sidecar.policySha256 === job.validation?.policySha256 &&
    same(sidecar.target, job.target) && same(sidecar.sourceFingerprint, job.fingerprint), "sidecar job/policy/project/PCB/fingerprint binding differs.");
  const frozen = readFrozen(job);
  need(sidecar.inputDsnSha256 === frozen.hashes.dsn && sidecar.outputSesSha256 === frozen.hashes.ses,
    "sidecar DSN/SES binding differs from the original job.");
  const reports = {};
  for (const name of ["layered", "copper"]) {
    const descriptor = sidecar.reports?.[name];
    need(descriptor?.path && isHash(descriptor.sha256), "required report descriptor is missing: " + name);
    const item = readJson(descriptor.path);
    need(item.sha256 === descriptor.sha256, "report file changed: " + name);
    reports[name] = item;
  }
  const layered = validateUsbLayeredReport(reports.layered.value, frozen);
  const copper = validateUsbCopperReport(reports.copper.value, frozen);
  return { pass: layered.pass && copper.pass, required: true, schema: ROUTE_VALIDATION_SCHEMA,
    policySha256: job.validation.policySha256, jobSha256, inputDsnSha256: frozen.hashes.dsn, outputSesSha256: frozen.hashes.ses,
    reports: Object.fromEntries(Object.entries(reports).map(([name, item]) => [name, { path: item.file, sha256: item.sha256 }])),
    layered, copper, reasons: [...layered.reasons, ...copper.reasons] };
}

export function inspectRouteValidation({ job, jobSha256, validationPath, validationSha256 }) {
  if (!job.validation && !job.router.validation) {
    need(!validationPath && !validationSha256, "an existing legacy job cannot acquire a new validation policy.");
    return null;
  }
  need(validationPath && isHash(validationSha256), "the original job requires validationPath and validationSha256 before import.");
  const sidecar = readJson(validationPath);
  need(sidecar.sha256 === validationSha256, "validation sidecar changed after its review.");
  const summary = { ...checkReports(job, jobSha256, sidecar.value), validationPath: sidecar.file, sidecarSha256: sidecar.sha256 };
  need(summary.pass, "independent path/copper gates failed: " + JSON.stringify(summary.reasons));
  return summary;
}

export function buildRouteValidationSidecar({ job, jobSha256, layeredReportPath, copperReportPath }) {
  const frozen = readFrozen(job);
  const layered = readJson(layeredReportPath), copper = readJson(copperReportPath);
  const sidecar = { schema: ROUTE_VALIDATION_SCHEMA, jobSha256, policySha256: job.validation.policySha256,
    target: job.target, sourceFingerprint: job.fingerprint,
    inputDsnSha256: frozen.hashes.dsn, outputSesSha256: frozen.hashes.ses,
    reports: { layered: { path: layered.file, sha256: layered.sha256 }, copper: { path: copper.file, sha256: copper.sha256 } } };
  const bytes = Buffer.from(JSON.stringify(sidecar, null, 2) + "\n", "utf8");
  const sha256 = hash(bytes), summary = { ...checkReports(job, jobSha256, sidecar), sidecarSha256: sha256 };
  need(summary.pass, "independent path/copper gates failed: " + JSON.stringify(summary.reasons));
  const gate = routeImportGate({ ...job.router, validation: summary });
  need(gate.pass, "the original router result still fails: " + gate.reason);
  return { bytes, sha256, summary };
}
