// EasyEDA Pro 4.1 exposes older scalar factory presets, but the active PCB uses
// tables. Overwriting the active rules can give the PCB a new custom name.
// These functions also run in the page: keep them self-contained.
export const MULTI_PRESET = "JLCPCB Capability(Multiple Layers Board)";

export function layerCoverage(config, layers) {
  if (!Number.isInteger(layers) || layers < 4) return null;
  const track = config?.Physics?.Track?.["copperThickness0.5oz"];
  const gap = config?.Spacing?.["Safe Spacing"]?.["copperThicknessInner0.5oz"];
  const valid = n => Number.isFinite(n) && n >= 0;
  const grid = gap?.tables?.["1"]?.content;
  return {
    innerTrack: valid(track?.form?.data?.["1"]?.minValue),
    innerSpacing: Array.isArray(grid) && grid.length > 0 && grid.length === gap.row?.length &&
      grid.every(row => Array.isArray(row) && row.length > 0 && row.every(valid)),
  };
}

// Adapt only the factory routing tables. Leave the board's units, selected
// defaults, net-specific rules, pair tolerances, via rules and analysis intact.
export async function layerRules(api, layers, presetName, explicit = false) {
  const active = await api.getCurrentRuleConfigurationName();
  const report = { layers, active, preset: presetName, added: [], tightened: 0 };
  if (!explicit && active !== "JLCPCB Capability(Two Layers Board)" && active !== presetName) {
    report.mode = "preserved";
    report.reason = "Unrecognized or custom rules: check layer coverage manually";
    return { report };
  }
  const live = await api.getCurrentRuleConfiguration();
  // A preflight snapshot must not share live editor objects or silently turn
  // non-finite values into null during a whole-configuration overwrite.
  const copy = value => JSON.parse(JSON.stringify(value, (_, v) => {
    if (typeof v === "number" && !Number.isFinite(v)) throw new Error("Invalid layer rule value");
    return v;
  }));
  const root = live?.config ?? live;
  if (!root?.Physics || !root?.Spacing) throw new Error("Cannot read the active PCB rules");
  const original = copy(root);
  const config = copy(original);
  const template = await api.getRuleConfiguration(presetName);
  const preset = template?.config ?? template;
  const tracks = config?.Physics?.Track, gaps = config?.Spacing?.["Safe Spacing"];
  const innerTrack = "copperThickness0.5oz", innerGap = "copperThicknessInner0.5oz";
  const trackRules = preset?.Physics?.Track, gapRules = preset?.Spacing?.["Safe Spacing"];
  if (!tracks || !gaps || !trackRules?.[innerTrack] || !gapRules?.[innerGap])
    throw new Error("Missing multilayer track or clearance rules. Check the editor preset: " + presetName);

  const factor = entry => {
    if (entry?.unit === "mm") return 1;
    if (entry?.unit === "mil") return 0.0254;
    throw new Error("Unsupported rule unit: " + entry?.unit);
  };
  const number = v => {
    if (!Number.isFinite(v) || v < 0) throw new Error("Invalid layer rule value");
    return v;
  };
  const entry = (group, key) => {
    if (!group[key]) {
      const defaults = Object.values(group).filter(row => row.isSetDefault);
      if (defaults.length !== 1) throw new Error("Cannot identify the active default for " + key);
      group[key] = { ...copy(defaults[0]), editName: key, isSetDefault: false };
      report.added.push(key);
    }
    return group[key];
  };
  // Do not change physical values for representation noise (~0.000001 mm).
  const raise = (obj, key, min, unit) => {
    const before = number(obj[key]);
    if ((min - before) * unit > 0.00001) {
      obj[key] = min;
      report.tightened++;
    }
  };
  for (const key of [innerTrack, "copperThickness1oz", "copperThickness2oz"]) {
    if (!tracks[key] && key !== innerTrack) continue;
    const target = entry(tracks, key), src = trackRules[key];
    const unit = factor(target);
    const minimum = number(src?.form?.data?.["1"]?.minValue ?? src?.form?.strokeWidthMin) * factor(src) / unit;
    if (!target.form?.data?.["1"]) throw new Error("Missing track table for " + key);
    for (const row of Object.values(target.form.data)) {
      raise(row, "minValue", minimum, unit);
      raise(row, "defaultValue", row.minValue, unit);
      if (row.maxValue != null && row.maxValue !== 0 && number(row.maxValue) < row.defaultValue)
        throw new Error("Layer minimum exceeds the track maximum for " + key);
    }
  }
  for (const key of [innerGap, "copperThickness1oz", "copperThickness2oz"]) {
    if (!gaps[key] && key !== innerGap) continue;
    const target = entry(gaps, key), src = gapRules[key];
    const unit = factor(target), ratio = factor(src) / unit;
    const grid = src?.tables?.["1"]?.content ?? src?.table;
    if (!Array.isArray(grid) || !grid.length || !Array.isArray(src.row) || grid.length !== src.row.length ||
        !Array.isArray(src.column) || JSON.stringify(src.row) !== JSON.stringify(target.row) ||
        JSON.stringify(src.column) !== JSON.stringify(target.column) || !target.tables?.["1"])
      throw new Error("Incompatible spacing axes for " + key);
    for (const { content } of Object.values(target.tables)) {
      if (!Array.isArray(content) || content.length !== grid.length) throw new Error("Invalid spacing table for " + key);
      grid.forEach((row, i) => {
        if (!Array.isArray(row) || !row.length || !Array.isArray(content[i]) || row.length !== content[i].length)
          throw new Error("Incompatible spacing row for " + key);
        row.forEach((v, j) => raise(content[i], j, number(v) * ratio, unit));
      });
    }
  }
  report.mode = report.added.length || report.tightened ? "merge" : "already_compatible";
  return { report, config, original };
}

// Verify both newly added rows and the stricter values that must survive an
// overwrite. Reordering keys is harmless. Unit changes or missing cells are not.
export function verifyLayerRules(expected, actual, full = false) {
  const check = (want, got, where) => {
    if (want && typeof want === "object") {
      if (!got || typeof got !== "object" || Array.isArray(want) !== Array.isArray(got))
        throw new Error("Layer rule readback mismatch at " + where + ". Inspect the PCB before retrying.");
      for (const key of Object.keys(want)) check(want[key], got?.[key], where + "/" + key);
    } else if (want !== got && !(Number.isFinite(want) && Number.isFinite(got) && Math.abs(want - got) < 0.00001)) {
      throw new Error("Layer rule readback mismatch at " + where + ". Inspect the PCB before retrying.");
    }
  };
  if (full) return check(expected, actual, "config");
  check(expected.Physics.Track, actual?.Physics?.Track, "Track");
  check(expected.Spacing["Safe Spacing"], actual?.Spacing?.["Safe Spacing"], "Safe Spacing");
  check(expected.Physics["Via Size"], actual?.Physics?.["Via Size"], "Via Size");
}
