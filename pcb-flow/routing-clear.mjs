// Shared, source-backed routing removal. Only public editor APIs perform mutations.
import { normalizePcbSource, SOURCE_FINGERPRINT_STRATEGY, SOURCE_FINGERPRINT_PRELUDE } from "./source-fingerprint.mjs";

const pcbSourceHashStrategy = SOURCE_FINGERPRINT_STRATEGY;

export function parsePcbSourceRecords(source, documentUuid) {
  if (typeof source !== "string") throw new Error("PCB source is not text.");
  const records = new Map();
  // Do not split on Unicode line separators: JSON string values may contain them.
  const lines = source.split("\n").filter(line => line.trim());
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].replace(/^\uFEFF/, "").replace(/\r$/, "");
    const split = line.indexOf("||");
    if (split < 0) throw new Error("Malformed PCB source record.");
    const payload = line.slice(split + 2), terminated = /\|\s*$/.test(payload);
    // EasyEDA omits the separator on the final record, including a trailing PAD_NET.
    if (!terminated && index !== lines.length - 1) throw new Error("Malformed PCB source record.");
    let header, body;
    const rawBody = terminated ? payload.slice(0, payload.lastIndexOf("|")) : payload;
    try { header = JSON.parse(line.slice(0, split)); body = JSON.parse(rawBody); }
    catch { throw new Error("Malformed JSON in PCB source; no routing clear is safe."); }
    if (!header || typeof header.type !== "string" || !body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("Unsupported PCB source record.");
    }
    const type = header.type, id = header.id;
    if (type !== "DOCHEAD" && (typeof id !== "string" || !id)) throw new Error("PCB source record has no stable primitive ID.");
    const key = JSON.stringify([type, id ?? null]);
    if (records.has(key)) throw new Error("Duplicate PCB source record identity: " + key);
    const stableHeader = { ...header };
    delete stableHeader.ticket; // the editor renumbers tickets after a deletion
    records.set(key, { key, type, id, body, rawBody, stableHeader: JSON.stringify(stableHeader) });
  }
  const head = records.get(JSON.stringify(["DOCHEAD", null]));
  if (!head || head.body.docType !== "PCB" || head.body.uuid !== documentUuid) {
    throw new Error("PCB source DOCHEAD identity differs from the expected PCB.");
  }
  return records;
}

export function pcbRoutingCategory(record, removePours = false) {
  const b = record.body;
  // A group is not ownership: free copper in real documents can have groupId "1".
  if (["parentId", "componentId", "footprintId", "ownerId"].some(k => b[k] != null && b[k] !== "" && b[k] !== 0)) return null;
  const copper = b.layerId === 1 || b.layerId === 2 || (Number.isInteger(b.layerId) && b.layerId >= 15 && b.layerId <= 46);
  if (record.type === "VIA") return "vias";
  if (!copper) return null;
  if (record.type === "LINE") return "lines";
  if (record.type === "ARC") return "arcs";
  if (record.type === "FILL") return "fills";
  if (record.type === "POLY" && b.polyType === "NORMAL") return "polylines";
  if (record.type === "POUR" && removePours) return "pours";
  return null;
}

export function verifyPcbRoutingClear(before, after, documentUuid, removePours = false) {
  const targets = new Set(), targetIds = new Set(), removedPours = new Set();
  for (const rec of before.values()) {
    const kind = pcbRoutingCategory(rec, removePours);
    if (!kind) continue;
    targets.add(rec.key); targetIds.add(rec.id);
    if (kind === "pours") removedPours.add(rec.id);
  }
  const derivedTargets = new Set();
  for (const rec of before.values()) {
    if (rec.type === "TEARDROP" && Array.isArray(rec.body.refs) && rec.body.refs.some(id => targetIds.has(id))) {
      derivedTargets.add(rec.key);
    }
    if (rec.type === "POURED") {
      let parent;
      try { const id = JSON.parse(rec.id); if (Array.isArray(id) && id[0] === "POURED") parent = id[1]; } catch {}
      if (removedPours.has(parent)) derivedTargets.add(rec.key);
    }
  }
  const residual = [...after.values()].filter(rec => pcbRoutingCategory(rec, removePours) || derivedTargets.has(rec.key));
  if (residual.length) throw new Error("Routing clear left source primitives: " + residual.slice(0, 12).map(r => r.type + ":" + r.id).join(", ") + ". No SES was imported; reconcile before retrying.");
  let protectedRecords = 0;
  const metadataRemoved = [], derivedRemoved = [];
  const bodyText = rec => rec.type === "DOCHEAD"
    ? normalizePcbSource('{"type":"DOCHEAD"}||' + rec.rawBody + "|", documentUuid)
    : rec.rawBody;
  for (const [key, old] of before) {
    const now = after.get(key);
    if (targets.has(key)) continue;
    if (derivedTargets.has(key)) { derivedRemoved.push({ type: old.type, id: old.id }); continue; }
    // The editor can remove unused net/rule selectors. Their retained bodies must still be unchanged.
    if (!now && (old.type === "NET" || old.type === "RULE_SELECTOR")) {
      metadataRemoved.push({ type: old.type, id: old.id }); continue;
    }
    if (!now || old.stableHeader !== now.stableHeader || bodyText(old) !== bodyText(now)) {
      throw new Error("Routing clear changed a protected PCB source record: " + old.type + ":" + (old.id ?? "DOCHEAD") + ". No SES was imported; reconcile from the backup.");
    }
    protectedRecords++;
  }
  for (const rec of after.values()) if (!before.has(rec.key)) {
    throw new Error("Routing clear added an unexpected PCB source record: " + rec.type + ":" + rec.id + ". No SES was imported.");
  }
  return { pass: true, residual: 0, targeted: targets.size, protectedRecords, metadataRemoved, derivedRemoved,
    comparison: "source-(type,id)-body-v1; header.ticket ignored" };
}

export async function guardPcbSource(r, expected) {
  if (!expected?.projectUuid || !expected?.documentUuid ||
      expected?.fingerprint?.strategy !== pcbSourceHashStrategy ||
      !/^[a-f0-9]{64}$/.test(expected.fingerprint.sha256 || "")) {
    throw new Error("A PCB snapshot with the current versioned design fingerprint and identity is required before modifying routing.");
  }
  const assertTarget = async () => {
    const doc = await r.dmt_SelectControl.getCurrentDocumentInfo();
    if (doc?.documentType !== 3 || doc.parentProjectUuid !== expected.projectUuid || doc.uuid !== expected.documentUuid) {
      throw new Error("Active PCB changed; stopped modifying routing.");
    }
  };
  await assertTarget();
  let source = await r.sys_FileManager.getDocumentSource();
  if (source && typeof source.text === "function") source = await source.text();
  if (typeof source !== "string") throw new Error("Cannot verify current PCB source; no copper was removed.");
  const normalized = normalizePcbSource(source, expected.documentUuid);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalized));
  const hash = [...new Uint8Array(digest)].map(v => v.toString(16).padStart(2, "0")).join("");
  if (hash !== expected.fingerprint.sha256) throw new Error("PCB content changed after the snapshot; no copper was removed.");
  await assertTarget();
  return { source, assertTarget };
}

export async function clearPcbRouting(r, { source, expected, assertTarget, removePours = false }) {
  const before = parsePcbSourceRecords(source, expected.documentUuid);
  const specs = [
    ["lines", "pcb_PrimitiveLine"], ["arcs", "pcb_PrimitiveArc"], ["vias", "pcb_PrimitiveVia"],
    ["fills", "pcb_PrimitiveFill"], ["polylines", "pcb_PrimitivePolyline"], ["pours", "pcb_PrimitivePour"],
  ];
  const plans = [], cleared = Object.fromEntries(specs.map(([kind]) => [kind, 0]));
  // Preflight every namespace and source ID before issuing any delete.
  for (const [kind, namespace] of specs) {
    const records = [...before.values()].filter(rec => pcbRoutingCategory(rec, removePours) === kind);
    if (!records.length) continue;
    const api = r[namespace];
    if (!api || typeof api.delete !== "function" || (typeof api.getAll !== "function" && typeof api.getAllPrimitiveId !== "function")) {
      throw new Error(namespace + " is unavailable; no copper was removed.");
    }
    const all = typeof api.getAll === "function" ? await api.getAll() : await api.getAllPrimitiveId();
    if (!Array.isArray(all)) throw new Error(namespace + " returned no verified primitive list; no copper was removed.");
    const publicIds = new Map(all.map(p => [typeof p === "string" ? p : p?.getState_PrimitiveId?.() ?? p?.primitiveId, p]));
    for (const rec of records) {
      if (!publicIds.has(rec.id)) throw new Error("Source copper is missing from " + namespace + ": " + rec.id + "; no copper was removed.");
      const p = publicIds.get(rec.id);
      const layer = typeof p === "object" ? p?.getState_Layer?.() ?? p?.layerId ?? p?.layer : undefined;
      if (layer !== undefined && rec.body.layerId !== undefined && layer !== rec.body.layerId) {
        throw new Error("Source/API layer mismatch for " + rec.id + "; no copper was removed.");
      }
    }
    plans.push({ kind, api, ids: records.map(rec => rec.id) });
  }
  // Public API reads may yield to user edits. Recheck the full design immediately before the first write.
  await guardPcbSource(r, expected);
  for (const { kind, api, ids } of plans) {
    await assertTarget();
    const result = await api.delete(ids);
    if (result === false) throw new Error("Editor refused " + kind + " deletion; no SES was imported. Reconcile the PCB before retrying.");
    cleared[kind] = ids.length;
  }
  await assertTarget();
  let afterSource = await r.sys_FileManager.getDocumentSource();
  if (afterSource && typeof afterSource.text === "function") afterSource = await afterSource.text();
  await assertTarget();
  const after = parsePcbSourceRecords(afterSource, expected.documentUuid);
  const verification = verifyPcbRoutingClear(before, after, expected.documentUuid, removePours);
  return { cleared, verification };
}

export const ROUTING_CLEAR_PRELUDE = SOURCE_FINGERPRINT_PRELUDE + "\n" +
  [parsePcbSourceRecords, pcbRoutingCategory, verifyPcbRoutingClear, guardPcbSource, clearPcbRouting]
    .map(fn => fn.toString()).join("\n");
