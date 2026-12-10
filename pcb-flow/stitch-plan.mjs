import { parsePcbSourceRecords } from "./routing-clear.mjs";
import { STITCH_SCHEMA, canonicalJson, sha256, footprintRecords, footprintUuid, geometryDigest,
  stitchRules, objectClearance } from "./stitch-data.mjs";
import { GEOM_EPS, point, distance, rotate, pathRings, pathSegments, polygon, capsule, padShape, padHole,
  inside, pointShapeDistance, segmentShapeDistance, segmentDistance, containsCapsule, boundsNear, segmentBounds } from "./stitch-geometry.mjs";

const copper = layer => layer === 1 || layer === 2 || (Number.isInteger(layer) && layer >= 15 && layer <= 46);
const padLayer = layer => layer === 12 ? "all" : [layer];
const applies = (obstacle, layer) => layer === "all" || obstacle.layers === "all" || obstacle.layers.includes(layer);
function componentTransforms(component, records) {
  const c = component.raw || component;
  const pads = records.filter(r => r.type === "PAD"), actual = component.pins || [];
  if (![c.x, c.y, c.rotation ?? 0].every(Number.isFinite)) throw new Error("Invalid component position.");
  const transforms = [];
  for (const sx of [1, -1]) for (const sy of [1, -1]) {
    const transform = p => { const r = rotate([p[0] * sx, p[1] * sy], c.rotation || 0); return [c.x + r[0], c.y + r[1]]; };
    const available = new Set(actual);
    let maxError = 0, matched = 0;
    for (const { id, body: p } of pads) {
      const center = transform([p.centerX, p.centerY]);
      // Exported .efoo/.elibu IDs may be renumbered. Match repeated shield pad numbers by actual geometry,
      // using a one-to-one assignment, never by a coincidentally reused primitive-ID suffix.
      const options = [...available].filter(q => String(q.padNumber) === String(p.num));
      options.sort((a, b) => distance(center, [a.x, a.y]) - distance(center, [b.x, b.y]));
      if (!options.length) { maxError = Infinity; break; }
      const q = options[0]; available.delete(q); matched++;
      maxError = Math.max(maxError, distance(center, [q.x, q.y]));
    }
    if (matched === pads.length && maxError <= 0.25 && (pads.length === actual.length || !actual.length))
      transforms.push({ transform, sx, sy, maxError });
  }
  if (!transforms.length) throw new Error("Footprint-to-actual-pad transform was not verified: " + c.designator);
  return transforms;
}
function sourcePad(rec) {
  const b = rec.body, shape = b.defaultPad;
  if (!shape) throw new Error("Standalone pad has no supported shape.");
  return { primitiveId: rec.id, padNumber: b.num, net: b.netName, layer: b.layerId,
    x: b.centerX, y: b.centerY, rotation: b.padAngle || 0, specialPad: b.specialPad || [],
    pad: [shape.padType, shape.width, shape.height], hole: b.hole ?
      [b.hole.holeType, b.hole.holeDiameter ?? b.hole.width, b.hole.holeLength ?? b.hole.height] : null,
    holeOffsetX: b.holeOffsetX ?? b.padOffsetX ?? 0, holeOffsetY: b.holeOffsetY ?? b.padOffsetY ?? 0,
    holeRotation: b.holeAngle ?? b.relativeAngle ?? 0 };
}
export function buildStitchScene(snapshot) {
  const records = parsePcbSourceRecords(snapshot.source, snapshot.identity.documentUuid);
  const obstacles = [], pads = [], vias = [], bodySources = [], transformChecks = [];
  const outlineRecord = boardOutlineRecord(records);
  const outline = polygon(pathRings(outlineRecord.body.path));
  const add = (shape, kind, id, net = "", layers = "all", owner = null, extra = {}) =>
    obstacles.push({ shape, kind, id, net, layers, owner, uncertainty: owner ? 0.25 : 0, ...extra });
  const addPad = (p, c = null) => {
    const shape = padShape(p), hole = padHole(p);
    const raw = c?.raw || c;
    const obj = { ...p, ref: raw?.designator, owner: raw?.primitiveId, shape, hole };
    pads.push(obj);
    add(shape, p.layer === 12 ? "TH Pad" : "SMD Pad", p.primitiveId, p.net, padLayer(p.layer), obj.owner, { pad: obj, uncertainty: 0.25 });
    if (hole) add(hole, "Hole", p.primitiveId + ":hole", "", "all", obj.owner, { uncertainty: 0.25 });
  };
  const addRecord = (rec, transform = p => p, swap = false, owner = null) => {
    if (["DOCHEAD", "CANVAS", "LAYER", "LAYER_PHYS", "ACTIVE_LAYER", "NET", "RULE", "RULE_TEMPLATE",
      "RULE_SELECTOR", "PRIMITIVE", "SILK_OPTS", "D3_ATTRIBUTE", "PREFERENCE", "PANELIZE", "GROUP", "DIMENSION"].includes(rec.type)) return;
    const b = rec.body;
    let layer = b.layerId;
    if (swap && (layer === 1 || layer === 2)) layer = layer === 1 ? 2 : 1;
    const layers = layer === 12 || layer === 47 ? "all" : [layer];
    const id = owner ? owner + "/" + rec.id : rec.id;
    if (rec.type === "PAD") { if (!owner) addPad(sourcePad(rec)); return; }
    if (rec.type === "VIA") {
      if (owner) throw new Error("Footprint-internal vias need an explicit adapter.");
      const x = b.centerX ?? b.x, y = b.centerY ?? b.y;
      const dia = b.viaDiameter ?? b.outsideDiameter ?? b.diameter, hole = b.holeDiameter;
      if (![dia, hole].every(n => Number.isFinite(n) && n > 0) || hole >= dia)
        throw new Error("Unsupported via dimensions: " + id);
      const pos = point(x, y), v = { id, x, y, net: b.netName, diameter: dia, holeDiameter: hole };
      vias.push(v);
      add(capsule(pos, pos, dia / 2), "Via", id, b.netName, "all");
      add(capsule(pos, pos, hole / 2), "Hole", id + ":hole", "", "all");
      return;
    }
    const isHole = (rec.type === "FILL" && (layer === 12 || layer === 47)) ||
      (rec.type === "REGION" && ["SLOT", "HOLE"].includes(b.regionType));
    const prohibited = b.prohibitType || [];
    if (rec.type === "REGION" && b.regionType === "PROHIBIT" && (!Array.isArray(prohibited) || !prohibited.length ||
      prohibited.some(x => !["COMPONENT", "COPPER", "VIA", "TRACK", "WIRE", "FILL", "POUR", "PLANE", 1, 2, 3, 4, 5, 6, 7, 8].includes(x))))
      throw new Error("Unsupported region constraint: " + id);
    const isKeepout = rec.type === "REGION" && b.regionType === "PROHIBIT" &&
      prohibited.some(x => x !== "COMPONENT" && x !== 2);
    const isBody = owner && layer === 48 && ["POLY", "FILL", "REGION"].includes(rec.type);
    if (isHole || isKeepout || isBody) {
      const shape = polygon(pathRings(b.path, { transform }));
      add(shape, isHole ? "Slot Region" : isBody ? "Body" : "Keepout", id, "", isBody || isHole ? "all" : layers, owner);
      if (isBody) bodySources.push(owner);
      return;
    }
    if (!copper(layer)) return;
    if (["LINE", "ARC", "CARC"].includes(rec.type)) {
      const path = [b.startX, b.startY, ...(rec.type === "LINE" ? ["L", b.endX, b.endY] : ["ARC", b.angle, b.endX, b.endY])];
      if (!Number.isFinite(b.width) || b.width <= 0) throw new Error("Invalid trace width: " + id);
      for (const [a, z] of pathSegments(path, { transform }))
        add(capsule(a, z, b.width / 2 + GEOM_EPS), "Track", id, b.netName, layers, owner);
    } else if (rec.type === "POLY" && b.polyType === "NORMAL") {
      if (!Number.isFinite(b.width) || b.width <= 0) throw new Error("Invalid copper-polyline width: " + id);
      for (const [a, z] of pathSegments(b.path, { transform }))
        add(capsule(a, z, b.width / 2 + GEOM_EPS), "Track", id, b.netName, layers, owner);
    } else if (rec.type === "FILL") {
      add(polygon(pathRings(b.path, { transform })), "Fill Region/Teardrop", id, b.netName, layers, owner);
    } else if (["POUR", "POURED", "COMPONENT", "ATTR", "PAD_NET"].includes(rec.type)) {
      // Pours use their filled, public-API geometry below; component pads use actual global SDK shapes.
    } else if (rec.type === "REGION" && b.regionType === "PROHIBIT") {
      // A recognized non-copper keepout (for example COMPONENT only) cannot collide with stitching copper.
    } else {
      throw new Error("Copper " + rec.type + " needs an explicit geometry adapter: " + id);
    }
  };
  for (const rec of records.values()) addRecord(rec);
  const byUuid = new Map((snapshot.footprintSources || []).map(f => [f.footprintUuid, f.documentSource]));
  for (const c of snapshot.components || []) {
    const raw = c.raw || c, uuid = footprintUuid(c), text = byUuid.get(uuid);
    if (!text) throw new Error("Missing current footprint source for " + raw.designator + ": " + uuid);
    for (const p of c.pins || []) addPad(p, c);
    const fp = footprintRecords(text, uuid), transforms = componentTransforms(c, fp);
    transformChecks.push({ ref: raw.designator, footprintUuid: uuid, alternatives: transforms.length,
      maxPadError: Math.max(...transforms.map(t => t.maxError)) });
    for (const t of transforms) for (const rec of fp) addRecord(rec, t.transform, raw.layer === 2, raw.primitiveId);
    if (!bodySources.includes(raw.primitiveId)) {
      const b = c.bbox;
      if (!b || ![b.minX, b.minY, b.maxX, b.maxY].every(Number.isFinite))
        throw new Error("Missing physical body and conservative bbox: " + raw.designator);
      add(polygon([[[b.minX, b.minY], [b.maxX, b.minY], [b.maxX, b.maxY], [b.minX, b.maxY]]]),
        "Body", raw.primitiveId + ":bbox", "", "all", raw.primitiveId);
    }
  }
  const pours = new Map([...records.values()].filter(r => r.type === "POUR").map(r => [r.id, r]));
  const filled = [];
  for (const p of snapshot.poured || []) {
    const parent = pours.get(p.parent);
    if (!parent || parent.body.netName !== p.net || parent.body.layerId !== p.layer)
      throw new Error("Public poured geometry differs from its source pour identity.");
    const boundary = polygon(pathRings(parent.body.path));
    // Observed native API paths use 10mil units. Verify their physical containment; never infer origin offsets.
    for (const f of p.fills || []) {
      if (f.fill !== true || f.lineWidth) throw new Error("Only filled solid plane polygons are supported.");
      const shape = polygon(pathRings(f.path, { scale: 10 }));
      for (const ring of shape.rings) for (const point of ring) {
        if (pointShapeDistance(point, boundary) > 0.5 || pointShapeDistance(point, outline) > 0.5)
          throw new Error("Poured path scale/coordinates fail the outline and parent-pour cross-check.");
      }
      filled.push({ net: p.net, layer: p.layer, shape, parent: p.parent });
      add(shape, "Copper/Plane Zone", p.id, p.net, [p.layer]);
    }
  }
  for (const pour of pours.values()) if (!filled.some(f => f.parent === pour.id))
    throw new Error("A pour has no verified filled copper; rebuild pours before planning.");
  const ids = new Set((snapshot.components || []).map(c => (c.raw || c).primitiveId));
  for (const rec of records.values()) if (rec.type === "COMPONENT" && !ids.has(rec.id))
    throw new Error("Actual component/pad snapshot is incomplete.");
  return { records, outline, outlineId: outlineRecord.id, obstacles, pads, vias, filled, transformChecks };
}
function configFor(spec) {
  const s = spec.stitch;
  if (!s || Array.isArray(s) || typeof s !== "object" || !Array.isArray(s.targets) || !s.targets.length)
    throw new Error("floorplan.stitch requires explicit targets; legacy count/x_range placement is not applied.");
  if (typeof s.net !== "string" || !s.net || !Array.isArray(s.planeLayers) || !s.planeLayers.length ||
      !s.planeLayers.every(copper)) throw new Error("Set the stitch net and actual planeLayers.");
  const maxDistance = s.maxDistance ?? 60, grid = s.grid ?? 2;
  if (!Number.isFinite(maxDistance) || maxDistance <= 0 || maxDistance > 250 ||
      !Number.isFinite(grid) || grid < 0.5 || grid > 20 || s.targets.length > 128)
    throw new Error("Stitching exceeds its bounded local search limits.");
  return { ...s, maxDistance, grid };
}
function cutPadStart(points, pad, width) {
  const a = points[0], b = points[1];
  if (!b || distance(a, b) < 1e-8) return null;
  let lo = 0, hi = 1;
  if (inside(b, pad.shape)) return null;
  for (let i = 0; i < 35; i++) {
    const t = (lo + hi) / 2, p = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    if (inside(p, pad.shape)) lo = t; else hi = t;
  }
  const t = Math.max(0, lo - width / 4 / distance(a, b)); // Keep a measurable overlap with actual pad copper.
  return [[a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], ...points.slice(1)];
}
function localPaths(start, end, pad, width) {
  const dx = end[0] - start[0], dy = end[1] - start[1], diagonal = Math.min(Math.abs(dx), Math.abs(dy));
  const candidates = [[start, end],
    [start, [end[0], start[1]], end], [start, [start[0], end[1]], end],
    [start, [start[0] + Math.sign(dx) * diagonal, start[1] + Math.sign(dy) * diagonal], end],
    [start, [end[0] - Math.sign(dx) * diagonal, end[1] - Math.sign(dy) * diagonal], end]];
  return candidates.map(path => path.filter((p, i) => !i || distance(p, path[i - 1]) > 1e-8))
    .filter(path => path.length > 1).map(path => cutPadStart(path, pad, width)).filter(Boolean)
    .sort((a, b) => a.length - b.length || length(a) - length(b));
}
const length = points => points.slice(1).reduce((sum, p, i) => sum + distance(p, points[i]), 0);
function candidateSites(anchor, target, settings) {
  if (target.candidates) {
    if (!Array.isArray(target.candidates) || target.candidates.length > 2048) throw new Error("Invalid explicit candidates.");
    return target.candidates.map(p => point(p.x, p.y)).sort((a, b) => distance(a, anchor) - distance(b, anchor));
  }
  const out = [], seen = new Set(), max = target.maxDistance ?? settings.maxDistance;
  for (let radius = settings.grid; radius <= max; radius += settings.grid) for (let i = 0; i < 32; i++) {
    const angle = i * Math.PI / 16;
    const p = [Math.round((anchor[0] + radius * Math.cos(angle)) / settings.grid) * settings.grid,
      Math.round((anchor[1] + radius * Math.sin(angle)) / settings.grid) * settings.grid];
    const key = p.join(",");
    if (!seen.has(key)) { seen.add(key); out.push(p); }
  }
  return out.sort((a, b) => distance(a, anchor) - distance(b, anchor));
}
export function makeStitchPlan(snapshot, spec) {
  const settings = configFor(spec), scene = buildStitchScene(snapshot);
  const [x0, y0, x1, y1] = scene.outline.bounds;
  for (const [key, actual] of [["board_center_x", (x0 + x1) / 2], ["board_center_y", (y0 + y1) / 2],
    ["board_half_x", (x1 - x0) / 2], ["board_half_y", (y1 - y0) / 2]]) {
    if (spec[key] !== undefined && (!Number.isFinite(spec[key]) || Math.abs(spec[key] - actual) > 0.25))
      throw new Error("floorplan." + key + " differs from the actual board outline.");
  }
  const rules = stitchRules(snapshot.rules, spec, settings), ids = new Set(), operations = [], results = [];
  for (const layer of settings.planeLayers) if (!scene.filled.some(f => f.net === settings.net && f.layer === layer))
    throw new Error("No verified " + settings.net + " plane on layer " + layer);
  const collision = (a, b, radius, layer, pad, via = false, through = null) => {
    if (!containsCapsule(scene.outline, a, b, radius + rules.edgeClearance)) return "board outline";
    const box = segmentBounds(a, b, radius + Math.max(rules.maxClearance, rules.bodyClearance) + GEOM_EPS + 0.25);
    for (const o of scene.obstacles) {
      if (!applies(o, layer) || !boundsNear(box, o.shape.bounds)) continue;
      if (o.kind === "Copper/Plane Zone" && o.net === settings.net) continue;
      if (via && through && o.pad?.primitiveId === through.pad.primitiveId) continue;
      if (!via && o.pad?.primitiveId === pad?.primitiveId) continue;
      if (o.kind === "Body") {
        if (via && through?.allowComponentBody && o.owner === through.pad.owner) continue;
        if (!via && o.owner === pad?.owner) continue;
        // Copper may run beneath other parts; a drilled via may not occupy either-side physical bodies.
        if (!via) continue;
        if (segmentShapeDistance(a, b, o.shape) < radius + rules.bodyClearance + GEOM_EPS + (o.uncertainty || 0)) return "body " + o.id;
        continue;
      }
      if (!via && o.kind === "Track" && o.net === settings.net && o.shape.kind === "capsule") {
        // Joining an old trace at its interior can split it, defeating ID-only rollback. Reject that geometry.
        const d = segmentDistance(a, b, o.shape.a, o.shape.b);
        if (d <= radius + o.shape.radius + GEOM_EPS) return "existing same-net trace " + o.id;
        continue;
      }
      if (via && (o.kind === "Hole" || o.kind === "Slot Region") &&
          segmentShapeDistance(a, b, o.shape) < rules.holeDiameter / 2 + rules.holeClearance + GEOM_EPS + (o.uncertainty || 0))
        return "drill clearance " + o.id;
      const gap = o.kind === "Keepout" ? 0 : objectClearance(rules, via ? "Via" : "Track", o.kind);
      if (segmentShapeDistance(a, b, o.shape) < radius + gap + GEOM_EPS + (o.uncertainty || 0)) return o.kind + " " + o.id;
    }
    return null;
  };
  for (const target of settings.targets) {
    if (!target || typeof target.id !== "string" || !target.id || ids.has(target.id)) throw new Error("Targets need distinct IDs.");
    ids.add(target.id);
    const max = target.maxDistance ?? settings.maxDistance, width = target.traceWidth ?? rules.traceWidth;
    if (!Number.isFinite(max) || max <= 0 || max > 250 || !Number.isFinite(width) ||
        width < rules.minTraceWidth || width > rules.maxTraceWidth)
      throw new Error("Invalid target search length or trace width: " + target.id);
    let pad = null, anchor, connect = target.connectPad !== false;
    if (target.ref !== undefined || target.pad !== undefined) {
      const found = scene.pads.filter(p => p.ref === target.ref && String(p.padNumber) === String(target.pad));
      if (found.length !== 1) throw new Error("Target pad is missing or ambiguous: " + target.id);
      pad = found[0];
      if (pad.net !== settings.net) throw new Error("Target pad's current net is not " + settings.net + ": " + target.id);
      if (!connect) throw new Error("Pad targets must request an electrical pad-to-via connection.");
      if (pad.layer !== 1 && pad.layer !== 2) throw new Error("Pad targets currently require an SMD copper layer.");
      anchor = point(pad.x, pad.y);
    } else if (target.nearViaId) {
      const found = scene.vias.filter(v => v.id === target.nearViaId);
      if (found.length !== 1 || connect) throw new Error("Return-via targets require one current signal via and connectPad:false.");
      anchor = point(found[0].x, found[0].y);
    } else throw new Error("A target needs ref/pad or nearViaId; unbound paper coordinates are not accepted.");
    let through = null;
    if (target.throughPad !== undefined) {
      const permission = target.throughPad;
      if (!permission || typeof permission !== "object" || Array.isArray(permission) ||
        Object.keys(permission).some(k => !["ref", "pad", "allowComponentBody"].includes(k)) ||
        (permission.allowComponentBody !== undefined && typeof permission.allowComponentBody !== "boolean"))
        throw new Error("Invalid exact throughPad permission: " + target.id);
      if (!pad || settings.net !== "GND" || !Array.isArray(target.candidates) || !target.candidates.length)
        throw new Error("throughPad requires a GND surface-pad target and explicit reviewed candidates: " + target.id);
      const found = scene.pads.filter(p => p.ref === permission.ref && String(p.padNumber) === String(permission.pad));
      if (found.length !== 1) throw new Error("Permitted through-pad is missing or ambiguous: " + target.id);
      const allowed = found[0], owner = snapshot.components.find(c => (c.raw || c).primitiveId === allowed.owner);
      if (allowed.net !== "GND" || ![1, 2].includes(allowed.layer) || allowed.hole || !owner)
        throw new Error("Permitted through-pad must be a current, undrilled GND SMD pad: " + target.id);
      const raw = owner.raw || owner;
      through = { pad: allowed, allowComponentBody: permission.allowComponentBody === true, proof: {
        primitiveId: allowed.primitiveId, ref: allowed.ref, pad: String(allowed.padNumber), net: allowed.net, layer: allowed.layer,
        componentPrimitiveId: raw.primitiveId, footprintUuid: footprintUuid(owner),
        pose: { x: raw.x, y: raw.y, rotation: raw.rotation, layer: raw.layer },
        padGeometrySha256: sha256(canonicalJson({ x: allowed.x, y: allowed.y, rotation: allowed.rotation, pad: allowed.pad,
          hole: allowed.hole, specialPad: allowed.specialPad })),
        containmentMarginMil: 0.25, allowComponentBody: permission.allowComponentBody === true
      } };
    }
    let chosen = null, rejected = {}, checked = 0;
    for (const site of candidateSites(anchor, target, settings)) {
      if (distance(site, anchor) > max + GEOM_EPS) continue;
      checked++;
      let reason = through && !containsCapsule(through.pad.shape, site, site, rules.viaDiameter / 2 + 0.25)
        ? "via copper is not fully inside the exact permitted pad" : null;
      if (!reason) reason = collision(site, site, rules.viaDiameter / 2, "all", pad, true, through);
      if (!reason) for (const layer of settings.planeLayers) {
        if (!scene.filled.some(f => f.net === settings.net && f.layer === layer &&
            containsCapsule(f.shape, site, site, rules.viaDiameter / 2))) { reason = "no solid plane contact on " + layer; break; }
      }
      if (reason) { rejected[reason] = (rejected[reason] || 0) + 1; continue; }
      const paths = connect ? localPaths(anchor, site, pad, width) : [[]];
      for (const path of paths) {
        if (connect && length(path) > max) continue;
        reason = null;
        for (let i = 1; i < path.length; i++) {
          reason = collision(path[i - 1], path[i], width / 2, pad.layer, pad, false);
          if (reason) break;
        }
        if (!reason) {
          chosen = { targetId: target.id, net: settings.net, via: { x: site[0], y: site[1],
            diameter: rules.viaDiameter, holeDiameter: rules.holeDiameter },
            lines: path.slice(1).map((p, i) => ({ layer: pad.layer, startX: path[i][0], startY: path[i][1],
              endX: p[0], endY: p[1], width })),
            targetPad: pad ? { id: pad.primitiveId, ref: pad.ref, pad: String(pad.padNumber), layer: pad.layer, x: pad.x, y: pad.y } : null,
            anchorViaId: target.nearViaId || null, planeLayers: settings.planeLayers,
            ...(through ? { throughPadProof: through.proof } : {}),
            distance: distance(anchor, site), connectionLength: length(path) };
          break;
        }
      }
      if (chosen) break;
      rejected[reason || "no bounded short path"] = (rejected[reason || "no bounded short path"] || 0) + 1;
    }
    if (!chosen) { results.push({ id: target.id, pass: false, checked, reasons: rejected }); continue; }
    operations.push(chosen);
    results.push({ id: target.id, pass: true, checked, x: chosen.via.x, y: chosen.via.y,
      connectionLength: chosen.connectionLength, traceWidth: width });
    scene.obstacles.push({ kind: "Via", id: "planned:" + target.id, net: settings.net, layers: "all",
      shape: capsule([chosen.via.x, chosen.via.y], [chosen.via.x, chosen.via.y], rules.viaDiameter / 2) });
    scene.obstacles.push({ kind: "Hole", id: "planned:" + target.id + ":hole", net: "", layers: "all",
      shape: capsule([chosen.via.x, chosen.via.y], [chosen.via.x, chosen.via.y], rules.holeDiameter / 2) });
    for (const l of chosen.lines) scene.obstacles.push({ kind: "Track", id: "planned:" + target.id, net: settings.net, layers: [l.layer],
      shape: capsule([l.startX, l.startY], [l.endX, l.endY], l.width / 2) });
  }
  return { schema: STITCH_SCHEMA, identity: snapshot.identity, fingerprint: snapshot.fingerprint,
    geometrySha256: geometryDigest(snapshot), settingsSha256: sha256(canonicalJson(settings)),
    settings, rules, operations, results, pass: results.every(r => r.pass),
    geometry: { units: "mil", origin: "actual editor coordinates", sourceOutlineId: outlinesId(scene),
      pouredApiScale: 10, approximationAllowanceMil: GEOM_EPS, drillEnvelope: "SDK slots use conservative enclosing circles",
      padTransformAllowanceMil: 0.25, components: snapshot.components.length,
      pads: scene.pads.length, existingVias: scene.vias.length, obstacles: scene.obstacles.length,
      footprintTransforms: scene.transformChecks } };
}
function outlinesId(scene) {
  return scene.outlineId;
}
// The board outline: a POLY typed BOARD_OUTLINE, or else (outlines drawn through pcb_PrimitivePolyline.create on the
// Board Outline layer 11, as pcb_setup_board does, are typed NORMAL) exactly one closed polyline on layer 11.
// Anything else stays ambiguous and is refused.
export function boardOutlineRecord(records) {
  const polys = [...records.values()].filter(r => r.type === "POLY");
  const typed = polys.filter(r => r.body.polyType === "BOARD_OUTLINE");
  if (typed.length === 1) return typed[0];
  if (typed.length > 1) throw new Error("Stitching requires one explicitly supported closed board outline.");
  const closed = r => {
    const p = r.body.path;
    if (Array.isArray(p) && (p[0] === "R" || p[0] === "CIRCLE")) return true;
    if (!Array.isArray(p) || p.length < 2 || Array.isArray(p[0]) || typeof p[0] !== "number") return false;
    const nums = p.filter(v => typeof v === "number");
    return nums.length >= 4 && Math.abs(nums[0] - nums.at(-2)) < 1e-6 && Math.abs(nums[1] - nums.at(-1)) < 1e-6;
  };
  const layer11 = polys.filter(r => r.body.polyType === "NORMAL" && r.body.layerId === 11);
  if (layer11.length !== 1 || !closed(layer11[0]))
    throw new Error("Stitching requires one explicitly supported closed board outline.");
  return layer11[0];
}
