import { guardPcbSource, parsePcbSourceRecords } from "./routing-clear.mjs";

// Public SDK snapshot helpers. These functions are also serialized into the editor page.
export async function readStitchPoured(r, records) {
  const parentMap = new Map([...records.values()].filter(p => p.type === "POUR").map(p => [p.id, p]));
  if (typeof r.pcb_PrimitivePoured?.getAll !== "function") throw new Error("Public poured geometry API is unavailable.");
  const values = await r.pcb_PrimitivePoured.getAll();
  if (!Array.isArray(values)) throw new Error("Poured geometry was not returned.");
  return values.map(p => {
    const parent = p.getState_PourPrimitiveId?.() ?? p.pourPrimitiveId;
    const source = parentMap.get(parent), layer = p.getState_Layer?.() ?? p.layer;
    if (!source || layer !== source.body.layerId) throw new Error("Poured parent/layer does not match PCB source.");
    const fills = p.getState_PourFills?.();
    if (!Array.isArray(fills)) throw new Error("Missing public pour-fill geometry.");
    return { id: p.getState_PrimitiveId?.() ?? p.primitiveId, parent, layer, net: source.body.netName,
      fills: fills.map(f => {
        const path = f.path?.getSource?.();
        if (!Array.isArray(path) || typeof f.fill !== "boolean" || !Number.isFinite(f.lineWidth))
          throw new Error("Unsupported public pour-fill format.");
        return { fill: f.fill, lineWidth: f.lineWidth, path };
      }) };
  });
}
export async function readStitchSnapshot(r, args) {
  const guarded = await guardPcbSource(r, args.expected), records = parsePcbSourceRecords(guarded.source, args.expected.documentUuid);
  if (args.mode === "pins") {
    if (!Array.isArray(args.components) || args.components.length > 8) throw new Error("Pin reads are bounded to eight components.");
    const output = [];
    const fields = { primitiveId: "PrimitiveId", parentComponentPrimitiveId: "ParentComponentPrimitiveId",
      padNumber: "PadNumber", net: "Net", x: "X", y: "Y", rotation: "Rotation", layer: "Layer",
      pad: "Pad", hole: "Hole", holeOffsetX: "HoleOffsetX", holeOffsetY: "HoleOffsetY",
      holeRotation: "HoleRotation", specialPad: "SpecialPad", metallization: "Metallization" };
    for (const c of args.components) {
      await guarded.assertTarget();
      if (!records.has(JSON.stringify(["COMPONENT", c.primitiveId]))) throw new Error("Requested component is absent from the current source.");
      const values = await r.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(c.primitiveId);
      if (!Array.isArray(values)) throw new Error("Component pad retrieval failed.");
      const pins = values.map(p => {
        const out = {};
        for (const [key, suffix] of Object.entries(fields)) {
          const getter = p["getState_" + suffix];
          const value = typeof getter === "function" ? getter.call(p) : p[key];
          if (value !== undefined) out[key] = value;
        }
        return JSON.parse(JSON.stringify(out));
      });
      output.push({ raw: c, pins, bbox: await r.pcb_Primitive.getPrimitivesBBox([c.primitiveId]) });
    }
    await guardPcbSource(r, args.expected);
    return { components: output };
  }
  if (args.mode === "footprints") {
    if (!Array.isArray(args.uuids) || args.uuids.length > 2) throw new Error("Footprint export reads are bounded to two libraries.");
    const result = [];
    for (const uuid of args.uuids) {
      await guarded.assertTarget();
      const file = await r.sys_FileManager.getFootprintFileByFootprintUuid(uuid, "project");
      if (!file || typeof file.arrayBuffer !== "function") throw new Error("Public footprint export failed: " + uuid);
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!bytes.length || bytes.length > 64 * 1024 * 1024) throw new Error("Invalid footprint export size.");
      let binary = "";
      for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
      result.push({ footprintUuid: uuid, base64: btoa(binary), bytes: bytes.length });
    }
    await guardPcbSource(r, args.expected);
    return { exports: result };
  }
  if (args.mode !== "header") throw new Error("Unknown stitch snapshot read.");
  const all = await r.pcb_PrimitiveComponent.getAll();
  if (!Array.isArray(all)) throw new Error("Current component list is unavailable.");
  const componentFields = { primitiveId: "PrimitiveId", designator: "Designator", footprint: "Footprint",
    layer: "Layer", x: "X", y: "Y", rotation: "Rotation" };
  const components = all.map(c => {
    const out = {};
    for (const [key, suffix] of Object.entries(componentFields)) {
      const getter = c["getState_" + suffix];
      out[key] = typeof getter === "function" ? getter.call(c) : c[key];
    }
    return JSON.parse(JSON.stringify(out));
  });
  const rules = await r.pcb_Drc.getCurrentRuleConfiguration();
  const poured = await readStitchPoured(r, records);
  let footprintSources = [], footprintSourceWarning = null;
  if (typeof r.sys_FileManager.getDocumentFootprintSources === "function") {
    try {
      const found = await r.sys_FileManager.getDocumentFootprintSources();
      if (Array.isArray(found) && found.length) footprintSources = found;
      else footprintSourceWarning = "Document footprint-source API returned empty; public per-footprint export is required.";
    } catch (e) { footprintSourceWarning = "Document footprint-source API failed; public per-footprint export is required."; }
  }
  await guardPcbSource(r, args.expected);
  return { components, rules, poured, footprintSources, footprintSourceWarning };
}
