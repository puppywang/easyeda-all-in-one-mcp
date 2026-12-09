import { inflateRawSync } from "node:zlib";
import { createHash } from "node:crypto";

export const STITCH_SCHEMA = "easyeda-stitch-plan/v1";
export const sha256 = value => createHash("sha256").update(value).digest("hex");
export function canonicalJson(value) {
  const canonical = v => {
    if (Array.isArray(v)) return v.map(canonical);
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])]));
    if (typeof v === "number" && !Number.isFinite(v)) throw new Error("Non-finite snapshot value.");
    return v;
  };
  return JSON.stringify(canonical(value));
}
export function sourceRecords(source) {
  if (typeof source !== "string") throw new Error("Missing source text.");
  return source.split("\n").filter(x => x.trim()).map(line => {
    line = line.replace(/^\uFEFF/, "").replace(/\r$/, "");
    const at = line.indexOf("||");
    if (at < 0) throw new Error("Malformed footprint source.");
    let body = line.slice(at + 2).trimEnd();
    if (body.endsWith("|")) body = body.slice(0, -1);
    return { header: JSON.parse(line.slice(0, at)), body: JSON.parse(body) };
  });
}
const geometryTypes = new Set(["PAD", "LINE", "ARC", "CARC", "POLY", "FILL", "REGION", "VIA", "STRING", "IMAGE", "TEARDROP"]);
export function footprintRecords(source, uuid) {
  if (source.trimStart().startsWith("[")) return footprintArrayRecords(source, uuid);
  let active = false, found = false;
  const records = new Map();
  for (const record of sourceRecords(source)) {
    const { header: h, body: b } = record;
    if (h.type === "DOCHEAD") { active = b.docType === "FOOTPRINT" && b.uuid === uuid; found ||= active; continue; }
    if (!active || !geometryTypes.has(h.type)) continue;
    if (typeof h.id !== "string") throw new Error("Footprint primitive has no stable ID.");
    const key = JSON.stringify([h.type, h.id]), old = records.get(key);
    if (old && canonicalJson(old.body) !== canonicalJson(b)) throw new Error("Conflicting footprint geometry: " + uuid + "/" + h.id);
    records.set(key, { type: h.type, id: h.id, body: b });
  }
  if (!found || !records.size) throw new Error("Export omitted the referenced footprint: " + uuid);
  return [...records.values()];
}
// Native .efoo project archives use the public positional 1.8 format; public .elibu exports use named records.
// Only the physical forms whose positional fields are checked here are accepted.
export function footprintArrayRecords(source, uuid) {
  const rows = source.replace(/^\uFEFF/, "").split("\n").filter(s => s.trim()).map(s => JSON.parse(s));
  const type = rows.find(r => r[0] === "DOCTYPE"), head = rows.find(r => r[0] === "HEAD");
  if (type?.[1] !== "FOOTPRINT" || type[2] !== "1.8" || head?.[1]?.uuid !== uuid)
    throw new Error("Export omitted the referenced footprint: " + uuid);
  const out = [], ids = new Set();
  for (const r of rows) {
    if (!geometryTypes.has(r[0])) continue;
    const [kind, id] = r;
    if (typeof id !== "string" || ids.has(id)) throw new Error("Invalid or duplicate footprint primitive ID.");
    ids.add(id);
    let body;
    if (kind === "PAD") {
      if (![r[4], r[6], r[7], r[8]].every(Number.isFinite) || !Array.isArray(r[10])) throw new Error("Unsupported positional PAD.");
      body = { layerId: r[4], num: String(r[5]), centerX: r[6], centerY: r[7], padAngle: r[8],
        defaultPad: { padType: r[10][0], width: r[10][1], height: r[10][2] } };
    } else if (kind === "POLY" || kind === "FILL") {
      if (!Number.isFinite(r[4]) || !Number.isFinite(r[5]) || !Array.isArray(r[kind === "POLY" ? 6 : 7]))
        throw new Error("Unsupported positional " + kind + ".");
      body = { layerId: r[4], width: r[5], netName: r[3], path: r[kind === "POLY" ? 6 : 7],
        ...(kind === "POLY" ? { polyType: "NORMAL" } : { fillMode: r[6] }) };
    } else throw new Error("Positional footprint " + kind + " needs an explicit geometry adapter.");
    out.push({ type: kind, id, body });
  }
  if (!out.length) throw new Error("Export omitted the referenced footprint: " + uuid);
  return out;
}
// The public footprint export is a ZIP. Read selected entries in memory; never extract paths to disk.
export function readZipEntries(bytes, accept = () => true) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (data.length > 64 * 1024 * 1024) throw new Error("Footprint archive exceeds 64 MiB.");
  let end = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65557); i--) {
    if (data.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error("Invalid ZIP footprint export.");
  const count = data.readUInt16LE(end + 10), start = data.readUInt32LE(end + 16);
  if (count === 65535 || start === 0xffffffff || count > 4096) throw new Error("Unsupported ZIP archive.");
  let p = start, total = 0;
  const out = new Map();
  for (let i = 0; i < count; i++) {
    if (p + 46 > data.length || data.readUInt32LE(p) !== 0x02014b50) throw new Error("Malformed ZIP directory.");
    const flags = data.readUInt16LE(p + 8), method = data.readUInt16LE(p + 10);
    const packed = data.readUInt32LE(p + 20), length = data.readUInt32LE(p + 24);
    const nameLen = data.readUInt16LE(p + 28), extra = data.readUInt16LE(p + 30), comment = data.readUInt16LE(p + 32);
    const local = data.readUInt32LE(p + 42);
    const name = data.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extra + comment;
    if (p > data.length) throw new Error("Truncated ZIP directory.");
    if (!accept(name)) continue;
    if ((flags & 1) || ![0, 8].includes(method) || length > 32 * 1024 * 1024 ||
        local + 30 > data.length || data.readUInt32LE(local) !== 0x04034b50) throw new Error("Unsupported ZIP entry.");
    const offset = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    if (offset + packed > data.length) throw new Error("Truncated ZIP entry.");
    const compressed = data.subarray(offset, offset + packed);
    const plain = method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed, { maxOutputLength: 32 * 1024 * 1024 });
    total += plain.length;
    if (plain.length !== length || total > 64 * 1024 * 1024 || out.has(name)) throw new Error("ZIP size/identity mismatch.");
    out.set(name, plain);
  }
  return out;
}
export function footprintSourceFromExport(base64, uuid) {
  const bytes = Buffer.from(base64, "base64");
  const texts = bytes.subarray(0, 2).toString() === "PK"
    ? [...readZipEntries(bytes, name => /\.(elibu|efoo)$/i.test(name)).values()].map(b => b.toString("utf8"))
    : [bytes.toString("utf8")];
  for (const source of texts) {
    try { footprintRecords(source, uuid); return source; } catch (e) {
      if (!e.message.startsWith("Export omitted")) throw e;
    }
  }
  throw new Error("Public export contains no matching footprint: " + uuid);
}
export function footprintUuid(component) {
  const raw = component.raw || component;
  const id = raw.footprint?.uuid;
  return typeof id === "string" ? id : id?.uuid;
}
export function geometryDigest(snapshot) {
  const referenced = new Set((snapshot.components || []).map(footprintUuid));
  const footprints = (snapshot.footprintSources || []).filter(f => referenced.has(f.footprintUuid)).map(f => ({
    uuid: f.footprintUuid, records: footprintRecords(f.documentSource, f.footprintUuid)
      .sort((a, b) => (a.type + ":" + a.id).localeCompare(b.type + ":" + b.id))
  })).sort((a, b) => a.uuid.localeCompare(b.uuid));
  if (footprints.length !== referenced.size || new Set(footprints.map(f => f.uuid)).size !== referenced.size)
    throw new Error("Referenced footprint geometry is missing or duplicated.");
  const components = (snapshot.components || []).map(c => ({ ...c,
    pins: [...(c.pins || [])].sort((a, b) => a.primitiveId.localeCompare(b.primitiveId)) }))
    .sort((a, b) => (a.raw || a).primitiveId.localeCompare((b.raw || b).primitiveId));
  const poured = [...(snapshot.poured || [])].sort((a, b) => a.id.localeCompare(b.id));
  return sha256(canonicalJson({ identity: snapshot.identity, fingerprint: snapshot.fingerprint,
    components, footprints, poured, rules: snapshot.rules }));
}
const positive = (n, name) => {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) throw new Error("Invalid " + name + ".");
  return n;
};
function unit(rule) {
  if (rule.unit === "mil") return 1;
  if (rule.unit === "mm") return 1 / 0.0254;
  throw new Error("Unsupported or missing native rule unit: " + rule.unit);
}
function activeRules(group) {
  return Object.values(group || {}).filter(x => x && typeof x === "object" && x.isSetDefault === true);
}
export function stitchRules(native, floorplan, settings) {
  const config = native?.config || native;
  const track = activeRules(config?.Physics?.Track);
  const via = activeRules(config?.Physics?.["Via Size"]);
  if (!track.length || via.length !== 1) throw new Error("Native track/via rules are unavailable or ambiguous.");
  const trackLimits = track.flatMap(r => Object.values(r.form?.data || {}).filter(v => v.status !== 0)
    .map(v => ({ min: positive(v.minValue, "native track minimum") * unit(r),
      max: positive(v.maxValue, "native track maximum") * unit(r) })));
  if (!trackLimits.length) throw new Error("Native track limits are unavailable.");
  const vr = via[0], vf = vr.form || {}, scale = unit(vr);
  for (const key of ["viaOuterdiameterDefault", "viaOuterdiameterMin", "viaOuterdiameterMax",
    "viaInnerdiameterDefault", "viaInnerdiameterMin", "viaInnerdiameterMax"]) positive(vf[key], "native " + key);
  const minWidth = Math.max(...trackLimits.map(v => v.min));
  const maxWidth = Math.min(...trackLimits.map(v => v.max));
  const netRule = floorplan.net_rules?.[settings.net] || floorplan.net_rules?.default || {};
  const width = settings.traceWidth ?? Math.max(10, minWidth, netRule.width ?? 0);
  const dia = settings.viaDiameter ?? vf.viaOuterdiameterDefault * scale;
  const hole = settings.holeDiameter ?? vf.viaInnerdiameterDefault * scale;
  positive(width, "trace width"); positive(dia, "via diameter"); positive(hole, "drill diameter");
  if (width < minWidth || width > maxWidth || dia < vf.viaOuterdiameterMin * scale || dia > vf.viaOuterdiameterMax * scale ||
      hole < vf.viaInnerdiameterMin * scale || hole > vf.viaInnerdiameterMax * scale || hole >= dia)
    throw new Error("Requested stitching geometry violates native manufacturing limits.");
  const configured = positive(settings.clearance ?? netRule.clearance ?? floorplan.clearance, "stitch clearance");
  const spacing = {};
  const visit = obj => {
    if (!obj || typeof obj !== "object") return;
    if (obj.isSetDefault === true && Array.isArray(obj.row) && Array.isArray(obj.column) && obj.tables) {
      const f = unit(obj);
      for (const table of Object.values(obj.tables)) {
        if (table.status === 0) continue;
        for (let i = 0; i < obj.row.length; i++) for (let j = 0; j < obj.column.length; j++) {
          const a = table.content?.[i]?.[j], b = table.content?.[j]?.[i], value = a ?? b;
          if (typeof value !== "number" || !Number.isFinite(value) || value < 0) continue;
          const key = [obj.row[i], obj.column[j]].sort().join("|");
          spacing[key] = Math.max(spacing[key] || 0, value * f);
        }
      }
    }
    for (const v of Object.values(obj)) if (v && typeof v === "object") visit(v);
  };
  visit(config);
  if (!Object.keys(spacing).length) throw new Error("Native object clearance matrix is unavailable.");
  const holeRules = activeRules(config?.Spacing?.["Other Spacing"]).map(r => {
    const value = r.form?.hole2Hole;
    if (!Number.isFinite(value) || value < 0) throw new Error("Native hole-to-hole clearance is unavailable.");
    return value * unit(r);
  });
  if (!holeRules.length && settings.holeClearance === undefined) throw new Error("Set holeClearance when native hole-to-hole limits are unavailable.");
  const holeClearance = Math.max(settings.holeClearance === undefined ? 0 : positive(settings.holeClearance, "hole clearance"), ...holeRules);
  const clear = (a, b) => Math.max(configured, spacing[[a, b].sort().join("|")] ?? configured);
  for (const [key, value] of Object.entries({ bodyClearance: settings.bodyClearance ?? 0,
    edgeClearance: settings.edgeClearance ?? 0, edgeMargin: floorplan.edge_margin ?? 0 }))
    if (!Number.isFinite(value) || value < 0) throw new Error("Invalid " + key + ".");
  return { traceWidth: width, minTraceWidth: minWidth, maxTraceWidth: maxWidth, viaDiameter: dia, holeDiameter: hole,
    clearance: configured, holeClearance, maxClearance: Math.max(configured, holeClearance, ...Object.values(spacing)), spacing,
    bodyClearance: settings.bodyClearance ?? 0,
    edgeClearance: Math.max(floorplan.edge_margin ?? 0, settings.edgeClearance ?? 0, clear("Via", "Board Outline")),
    source: "per-rule native units plus floorplan net/stitch values" };
}
export function objectClearance(rules, first, second) {
  return Math.max(rules.clearance, rules.spacing[[first, second].sort().join("|")] ?? 0);
}
