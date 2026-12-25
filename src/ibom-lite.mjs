// Lightweight, zero-dependency 2D Interactive HTML BOM generator for EasyEDA Pro.
// Replaces EasyEDA's 90+ MB native export (which bundles WASM + STEP/OBJ 3D models)
// with a self-contained ~40-150 KB offline HTML file.

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MIL_TO_MM = 0.0254;
const MM_TO_MIL = 1 / MIL_TO_MM;

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const round3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

/**
 * Repair EasyEDA Pro pcb_PrimitivePad getter quirk where pad[1] on plated/slotted
 * ELLIPSE/OVAL pads is sometimes returned in mm while pad[2] remains in mil.
 * E.g. ["ELLIPSE", 4.5, 177.2] -> ["ELLIPSE", 177.2, 177.2]
 *      ["OVAL", 1.1, 74.8] with SLOT -> ["OVAL", 43.307, 74.8]
 */
export function normalizePadShape(pad, hole) {
  if (!Array.isArray(pad) || pad.length < 2) {
    return ["ELLIPSE", 10, 10];
  }
  const kind = String(pad[0] || "ELLIPSE").toUpperCase();
  let w = Number(pad[1]);
  let h = Number(pad[2] ?? pad[1]);
  if (!Number.isFinite(w) || w <= 0) w = 10;
  if (!Number.isFinite(h) || h <= 0) h = w;

  if (hole) {
    if (kind === "ELLIPSE" && w > 0 && h > 0) {
      const ratio = h / w;
      if (Math.abs(ratio - MM_TO_MIL) < 1.5) {
        w = h;
      } else if (Math.abs(w / h - MM_TO_MIL) < 1.5) {
        h = w;
      }
    } else if (kind === "OVAL") {
      const isSlot = Array.isArray(hole) && String(hole[0] || "").toUpperCase() === "SLOT";
      if (isSlot && w < 10 && h > 20) {
        w = round3(w * MM_TO_MIL);
      } else if (isSlot && h < 10 && w > 20) {
        h = round3(h * MM_TO_MIL);
      }
    }
  }

  const out = [kind, round3(w), round3(h)];
  if (kind === "RECT" && pad.length >= 4 && Number.isFinite(Number(pad[3]))) {
    out.push(round3(Number(pad[3])));
  }
  return out;
}

function isTemplateValue(v) {
  if (typeof v !== "string") return true;
  const s = v.trim();
  return !s || s.startsWith("={") || s === "-" || s === "null" || s === "undefined";
}

export function resolveComponentValue(comp) {
  const op = comp?.otherProperty || {};
  const candidates = [
    op.Value,
    op["Manufacturer Part"],
    comp?.manufacturerId,
    comp?.value,
    comp?.name,
    op["LCSC Part Name"],
    comp?.component?.uuid?.name,
  ];
  for (const c of candidates) {
    if (!isTemplateValue(c)) return String(c).trim();
  }
  return "";
}

/**
 * Parse EasyEDA Pro Layer 11 (BOARD_OUTLINE) polyline vertices into arrays of [x, y] (mil).
 * Handles [x0, y0, "L", x1, y1, ...], ["R", x, y, w, h, ...], and "ARC" segments.
 */
export function parseOutlinePolygons(polylines) {
  const polys = [];
  if (!Array.isArray(polylines)) return polys;

  for (const pl of polylines) {
    const raw = Array.isArray(pl?.polygon?.polygon)
      ? pl.polygon.polygon
      : Array.isArray(pl?.polygon)
        ? pl.polygon
        : Array.isArray(pl?.path)
          ? pl.path
          : null;
    if (!raw || raw.length < 4) continue;

    if (typeof raw[0] === "string" && raw[0].toUpperCase() === "R" && raw.length >= 5) {
      const rx = Number(raw[1]);
      const ry = Number(raw[2]);
      const rw = Number(raw[3]);
      const rh = Number(raw[4]);
      if ([rx, ry, rw, rh].every(Number.isFinite)) {
        polys.push([
          [rx, ry],
          [rx + rw, ry],
          [rx + rw, ry - rh],
          [rx, ry - rh],
          [rx, ry],
        ]);
      }
      continue;
    }

    const pts = [];
    let i = 0;
    while (i < raw.length) {
      const tok = raw[i];
      if (typeof tok === "string") {
        const cmd = tok.toUpperCase();
        if (cmd === "L") {
          i++;
          while (i + 1 < raw.length && typeof raw[i] !== "string" && typeof raw[i + 1] !== "string") {
            const x = Number(raw[i]);
            const y = Number(raw[i + 1]);
            if (Number.isFinite(x) && Number.isFinite(y)) pts.push([x, y]);
            i += 2;
          }
          continue;
        }
        if (cmd === "ARC" || cmd === "CARC") {
          // Format: "ARC", sweepDeg, endX, endY
          const sweep = Number(raw[i + 1]);
          const ex = Number(raw[i + 2]);
          const ey = Number(raw[i + 3]);
          if (pts.length && Number.isFinite(sweep) && Number.isFinite(ex) && Number.isFinite(ey)) {
            const [sx, sy] = pts[pts.length - 1];
            const dx = ex - sx;
            const dy = ey - sy;
            const chord = Math.hypot(dx, dy);
            const rad = (sweep * Math.PI) / 180;
            if (chord > 1e-6 && Math.abs(rad) > 1e-6 && Math.abs(Math.sin(rad / 2)) > 1e-6) {
              const r = Math.abs(chord / (2 * Math.sin(rad / 2)));
              const h = Math.sqrt(Math.max(0, r * r - (chord / 2) * (chord / 2)));
              const mx = (sx + ex) / 2;
              const my = (sy + ey) / 2;
              const nx = -dy / chord;
              const ny = dx / chord;
              const sign = (sweep > 0 ? 1 : -1) * (Math.abs(sweep) > 180 ? -1 : 1);
              const cx = mx + sign * h * nx;
              const cy = my + sign * h * ny;
              const a0 = Math.atan2(sy - cy, sx - cx);
              const steps = Math.max(4, Math.min(24, Math.ceil(Math.abs(sweep) / 15)));
              for (let s = 1; s <= steps; s++) {
                const a = a0 + (rad * s) / steps;
                pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
              }
            } else {
              pts.push([ex, ey]);
            }
          }
          i += 4;
          continue;
        }
        i++;
        continue;
      }
      if (i + 1 < raw.length && typeof raw[i + 1] !== "string") {
        const x = Number(raw[i]);
        const y = Number(raw[i + 1]);
        if (Number.isFinite(x) && Number.isFinite(y)) pts.push([x, y]);
        i += 2;
      } else {
        i++;
      }
    }
    if (pts.length >= 3) polys.push(pts);
  }
  return polys;
}

const natCollator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
export const compareDesignators = (a, b) => natCollator.compare(String(a || ""), String(b || ""));

function isPinOne(padNumber) {
  const s = String(padNumber || "").trim().toUpperCase();
  return s === "1" || s === "A1" || s === "K" || s === "C";
}

function normalizeHoleMil(hole) {
  if (!Array.isArray(hole) || hole.length < 2) return null;
  const kind = String(hole[0] || "ROUND").toUpperCase();
  const w = Number(hole[1]);
  const h = Number(hole[2] ?? hole[1]);
  if (!Number.isFinite(w) || w <= 0) return null;
  return [kind, round2(w * MIL_TO_MM), round2((Number.isFinite(h) && h > 0 ? h : w) * MIL_TO_MM)];
}

/**
 * Collect raw board primitives from the active EasyEDA Pro PCB in a single cdpEval call.
 */
export async function collectIbomData(cdpEval, { includeTracks = true, includeSilk = true } = {}) {
  const src = `async () => {
    const r = window._EXTAPI_ROOT_;
    if (!r) return { __error: "EasyEDA API root unavailable" };
    const doc = await r.dmt_SelectControl?.getCurrentDocumentInfo?.();
    if (!doc || doc.documentType !== 3) {
      return { __error: "No active PCB document (documentType !== 3)" };
    }
    const safe = async (fn, fallback) => { try { const v = await fn(); return v ?? fallback; } catch { return fallback; } };
    const proj = await safe(() => r.dmt_Project.getCurrentProjectInfo(), {});
    const pcbInfo = await safe(() => r.dmt_Pcb.getCurrentPcbInfo(), {});
    const polylinesAll = await safe(() => r.pcb_PrimitivePolyline.getAll(), []);
    const outlinePolylines = (Array.isArray(polylinesAll) ? polylinesAll : []).filter(p => p && p.layer === 11);
    const compsRaw = await safe(() => r.pcb_PrimitiveComponent.getAll(), []);
    const compsList = Array.isArray(compsRaw) ? compsRaw : [];
    const padsRaw = await safe(() => r.pcb_PrimitivePad.getAll(), []);
    const padsList = Array.isArray(padsRaw) ? padsRaw : [];

    // Group pads by component ownership without N+1 calls when possible.
    const compIds = new Set(compsList.map(c => c.primitiveId).filter(Boolean));
    const compById = new Map(compsList.map(c => [c.primitiveId, c]));
    const padsByComp = new Map();
    const freeHoles = [];

    for (const p of padsList) {
      if (!p) continue;
      let owner = p.parentPrimitiveId && compIds.has(p.parentPrimitiveId) ? p.parentPrimitiveId : null;
      if (!owner && typeof p.primitiveId === "string") {
        for (const cid of compIds) {
          if (p.primitiveId.startsWith(cid)) { owner = cid; break; }
        }
      }
      const padRec = {
        n: String(p.padNumber ?? ""),
        x: p.x,
        y: p.y,
        rot: p.rotation ?? 0,
        layer: p.layer,
        pad: p.pad,
        hole: p.hole ?? null,
        net: p.net ?? "",
        plated: p.metallization !== false,
      };
      if (owner) {
        if (!padsByComp.has(owner)) padsByComp.set(owner, []);
        padsByComp.get(owner).push(padRec);
      } else if (p.hole) {
        freeHoles.push(padRec);
      }
    }

    const comps = [];
    for (const c of compsList) {
      const id = c.primitiveId;
      let cpads = padsByComp.get(id) || [];
      if (!cpads.length && typeof r.pcb_PrimitiveComponent?.getAllPinsByPrimitiveId === "function") {
        const fallbackPins = await safe(() => r.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id), []);
        cpads = (Array.isArray(fallbackPins) ? fallbackPins : []).map(p => ({
          n: String(p.padNumber ?? ""),
          x: p.x,
          y: p.y,
          rot: p.rotation ?? 0,
          layer: p.layer ?? c.layer ?? 1,
          pad: p.pad ?? ["ELLIPSE", 10, 10],
          hole: p.hole ?? null,
          net: p.net ?? "",
          plated: p.metallization !== false,
        }));
      }
      const bbox = await safe(() => r.pcb_Primitive?.getPrimitivesBBox?.([id]), null);
      comps.push({
        id,
        des: c.designator || "",
        fp: c.footprint?.name || c.otherProperty?.Footprint || "",
        layer: c.layer ?? 1,
        x: c.x ?? 0,
        y: c.y ?? 0,
        rot: c.rotation ?? 0,
        name: c.name || "",
        manufacturerId: c.manufacturerId || "",
        supplierId: c.supplierId || c.otherProperty?.["Supplier Part"] || "",
        addIntoBom: c.addIntoBom !== false,
        otherProperty: {
          Value: c.otherProperty?.Value,
          "Manufacturer Part": c.otherProperty?.["Manufacturer Part"],
          "LCSC Part Name": c.otherProperty?.["LCSC Part Name"],
        },
        bbox: bbox && Number.isFinite(bbox.minX) ? {
          minX: bbox.minX, minY: bbox.minY, maxX: bbox.maxX, maxY: bbox.maxY,
        } : null,
        pads: cpads,
      });
    }

    let silk = [];
    if (${JSON.stringify(Boolean(includeSilk))}) {
      const strs = await safe(() => r.pcb_PrimitiveString.getAll(), []);
      silk = (Array.isArray(strs) ? strs : [])
        .filter(s => s && (s.layer === 3 || s.layer === 4) && typeof s.text === "string" && s.text.length > 0)
        .map(s => ({
          layer: s.layer,
          x: s.x,
          y: s.y,
          text: s.text,
          fs: s.fontSize ?? 32,
          rot: s.rotation ?? 0,
          mir: Boolean(s.mirror),
        }));
    }

    let tracks = [];
    let vias = [];
    if (${JSON.stringify(Boolean(includeTracks))}) {
      const lines = await safe(() => r.pcb_PrimitiveLine.getAll(), []);
      tracks = (Array.isArray(lines) ? lines : [])
        .filter(l => l && (l.layer === 1 || l.layer === 2 || (l.layer >= 15 && l.layer <= 46)))
        .map(l => [l.layer, l.lineWidth ?? 4, l.startX, l.startY, l.endX, l.endY]);
      const vs = await safe(() => r.pcb_PrimitiveVia.getAll(), []);
      vias = (Array.isArray(vs) ? vs : [])
        .filter(v => v && Number.isFinite(v.x) && Number.isFinite(v.y))
        .map(v => [v.x, v.y, v.diameter ?? 16, v.holeDiameter ?? 8]);
    }

    return {
      __ok: true,
      result: {
        meta: {
          project: proj?.friendlyName || proj?.name || "",
          pcb: pcbInfo?.name || doc?.name || "",
          documentUuid: doc.uuid || "",
          projectUuid: doc.parentProjectUuid || "",
        },
        outlinePolylines,
        comps,
        holes: freeHoles,
        silk,
        tracks,
        vias,
      },
    };
  }`;
  const res = await cdpEval(src, "pcb");
  if (res?.__error) throw new Error(res.__error);
  if (res?.error) throw new Error(res.error);
  return res?.__ok ? res.result : res;
}

/**
 * Convert raw mil-space board data to normalized mm-space model for rendering.
 */
export function normalizeIbomData(raw, { dnp = [], title } = {}) {
  const dnpSet = new Set((Array.isArray(dnp) ? dnp : []).map(x => String(x || "").trim().toUpperCase()).filter(Boolean));
  const outlineMil = parseOutlinePolygons(raw?.outlinePolylines);
  const outline = outlineMil.map(poly => poly.map(([x, y]) => [round2(x * MIL_TO_MM), round2(y * MIL_TO_MM)]));

  const rawComps = Array.isArray(raw?.comps) ? raw.comps : [];
  const comps = rawComps
    .map(c => {
      const des = String(c.des || "").trim();
      const side = Number(c.layer) === 2 ? "B" : "F";
      const val = resolveComponentValue(c);
      const fp = String(c.fp || "").trim();
      const lcsc = String(c.supplierId || "").trim();
      const isDnp = c.addIntoBom === false || dnpSet.has(des.toUpperCase());

      let hasHole = false;
      let pin1Idx = -1;
      const pads = (Array.isArray(c.pads) ? c.pads : []).map((p, idx) => {
        const shapeMil = normalizePadShape(p.pad, p.hole);
        const hole = normalizeHoleMil(p.hole);
        if (hole) hasHole = true;
        if (pin1Idx < 0 && isPinOne(p.n)) pin1Idx = idx;
        return {
          n: String(p.n ?? ""),
          x: round2((Number(p.x) || 0) * MIL_TO_MM),
          y: round2((Number(p.y) || 0) * MIL_TO_MM),
          r: round2(Number(p.rot) || 0),
          l: Number(p.layer) === 12 ? "M" : Number(p.layer) === 2 ? "B" : "F",
          s: [shapeMil[0][0], round2(shapeMil[1] * MIL_TO_MM), round2(shapeMil[2] * MIL_TO_MM)],
          h: hole,
          net: String(p.net || ""),
        };
      });

      let bbox = null;
      if (c.bbox && [c.bbox.minX, c.bbox.minY, c.bbox.maxX, c.bbox.maxY].every(Number.isFinite)) {
        bbox = [
          round2(c.bbox.minX * MIL_TO_MM),
          round2(c.bbox.minY * MIL_TO_MM),
          round2(c.bbox.maxX * MIL_TO_MM),
          round2(c.bbox.maxY * MIL_TO_MM),
        ];
      } else if (pads.length) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const p of pads) {
          const hw = p.s[1] / 2;
          const hh = p.s[2] / 2;
          const rad = Math.max(hw, hh);
          minX = Math.min(minX, p.x - rad);
          minY = Math.min(minY, p.y - rad);
          maxX = Math.max(maxX, p.x + rad);
          maxY = Math.max(maxY, p.y + rad);
        }
        bbox = [round2(minX), round2(minY), round2(maxX), round2(maxY)];
      } else {
        const cx = round2((Number(c.x) || 0) * MIL_TO_MM);
        const cy = round2((Number(c.y) || 0) * MIL_TO_MM);
        bbox = [round2(cx - 0.5), round2(cy - 0.5), round2(cx + 0.5), round2(cy + 0.5)];
      }

      return {
        des,
        val,
        fp,
        lcsc,
        side,
        x: round2((Number(c.x) || 0) * MIL_TO_MM),
        y: round2((Number(c.y) || 0) * MIL_TO_MM),
        rot: round2(Number(c.rot) || 0),
        th: hasHole,
        dnp: isDnp,
        bb: bbox,
        p1: pin1Idx,
        pads,
      };
    })
    .sort((a, b) => compareDesignators(a.des, b.des));

  const holes = (Array.isArray(raw?.holes) ? raw.holes : []).map(h => {
    const shapeMil = normalizePadShape(h.pad, h.hole);
    const hole = normalizeHoleMil(h.hole);
    return {
      n: String(h.n || ""),
      x: round2((Number(h.x) || 0) * MIL_TO_MM),
      y: round2((Number(h.y) || 0) * MIL_TO_MM),
      pd: round2(Math.max(shapeMil[1], shapeMil[2]) * MIL_TO_MM),
      hd: hole ? round2(Math.max(hole[1], hole[2])) : round2(Math.max(shapeMil[1], shapeMil[2]) * MIL_TO_MM),
      pl: h.plated !== false,
    };
  });

  const silk = (Array.isArray(raw?.silk) ? raw.silk : []).map(s => [
    Number(s.layer) === 4 ? "B" : "F",
    round2((Number(s.x) || 0) * MIL_TO_MM),
    round2((Number(s.y) || 0) * MIL_TO_MM),
    String(s.text || ""),
    round2((Number(s.fs) || 32) * MIL_TO_MM),
    round2(Number(s.rot) || 0),
    s.mir ? 1 : 0,
  ]);

  const tracks = (Array.isArray(raw?.tracks) ? raw.tracks : []).map(t => [
    Number(t[0]) === 2 ? "B" : Number(t[0]) === 1 ? "F" : `I${Number(t[0]) - 14}`,
    round2((Number(t[1]) || 4) * MIL_TO_MM),
    round2((Number(t[2]) || 0) * MIL_TO_MM),
    round2((Number(t[3]) || 0) * MIL_TO_MM),
    round2((Number(t[4]) || 0) * MIL_TO_MM),
    round2((Number(t[5]) || 0) * MIL_TO_MM),
  ]);

  const vias = (Array.isArray(raw?.vias) ? raw.vias : []).map(v => [
    round2((Number(v[0]) || 0) * MIL_TO_MM),
    round2((Number(v[1]) || 0) * MIL_TO_MM),
    round2((Number(v[2]) || 16) * MIL_TO_MM),
    round2((Number(v[3]) || 8) * MIL_TO_MM),
  ]);

  // Compute board bounding box (prefer outline, fallback to comps + holes + 1 mm)
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const expand = (x, y) => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  if (outline.length) {
    for (const poly of outline) for (const [x, y] of poly) expand(x, y);
  } else {
    for (const c of comps) {
      expand(c.bb[0], c.bb[1]);
      expand(c.bb[2], c.bb[3]);
    }
    for (const h of holes) {
      expand(h.x - h.pd / 2, h.y - h.pd / 2);
      expand(h.x + h.pd / 2, h.y + h.pd / 2);
    }
    if (Number.isFinite(minX)) {
      minX -= 1; minY -= 1; maxX += 1; maxY += 1;
    }
  }
  if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 50; maxY = 50; }
  const bbox = {
    minX: round2(minX),
    minY: round2(minY),
    maxX: round2(maxX),
    maxY: round2(maxY),
    w: round2(maxX - minX),
    h: round2(maxY - minY),
  };

  // Group BOM rows by (val, fp, lcsc, side, dnp)
  const groupMap = new Map();
  for (let i = 0; i < comps.length; i++) {
    const c = comps[i];
    const key = [c.val, c.fp, c.lcsc, c.side, c.dnp ? 1 : 0].join("\x1f");
    let g = groupMap.get(key);
    if (!g) {
      g = {
        val: c.val,
        fp: c.fp,
        lcsc: c.lcsc,
        side: c.side,
        dnp: c.dnp,
        th: c.th,
        refs: [],
      };
      groupMap.set(key, g);
    }
    if (c.th) g.th = true;
    g.refs.push(i);
  }
  const groups = [...groupMap.values()].sort((a, b) => {
    const da = comps[a.refs[0]]?.des || "";
    const db = comps[b.refs[0]]?.des || "";
    return compareDesignators(da, db);
  });

  const resolvedTitle = String(title || raw?.meta?.project || raw?.meta?.pcb || "PCB iBOM").trim();
  const hashInput = JSON.stringify({
    t: resolvedTitle,
    b: bbox,
    c: comps.map(c => [c.des, c.val, c.fp, c.lcsc, c.side, c.dnp]),
  });
  const boardHash = createHash("sha1").update(hashInput).digest("hex").slice(0, 10);

  const summary = {
    totalComponents: comps.length,
    groups: groups.length,
    front: comps.filter(c => c.side === "F").length,
    back: comps.filter(c => c.side === "B").length,
    dnp: comps.filter(c => c.dnp).length,
    holes: holes.length,
    tracks: tracks.length,
    vias: vias.length,
    silk: silk.length,
    widthMm: bbox.w,
    heightMm: bbox.h,
  };

  return {
    meta: {
      title: resolvedTitle,
      project: raw?.meta?.project || "",
      pcb: raw?.meta?.pcb || "",
      hash: boardHash,
      generatedAt: new Date().toISOString().slice(0, 16).replace("T", " "),
    },
    bbox,
    outline,
    comps,
    groups,
    holes,
    silk,
    tracks,
    vias,
    summary,
  };
}

function escapeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Render a standalone offline single-file HTML2D Interactive BOM.
 */
export function renderIbomHtml(normalized, { title } = {}) {
  const pageTitle = escapeHtml(title || normalized?.meta?.title || "PCB Interactive BOM");
  const jsonPayload = escapeJsonForScript(normalized);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${pageTitle} - iBOM Lite</title>
<style>
:root{--bg:#16181d;--panel:#1f232b;--panel2:#262b35;--line:#323946;--txt:#e6eaf2;--mut:#95a0b5;--acc:#4da3ff;--ok:#34c759;--warn:#f5a623;--dnp:#ff6b6b;--hl:#ffd43b;--board:#1d2f24;--board-edge:#4f9a6d;--pad-f:#d9a441;--pad-b:#5ea1ff;--pad-m:#c4b378;--trk-f:rgba(220,76,76,.42);--trk-b:rgba(76,138,230,.42);--trk-i:rgba(160,170,185,.20);--silk-f:rgba(240,242,246,.78);--silk-b:rgba(128,196,255,.72)}
body.light{--bg:#f3f5f8;--panel:#ffffff;--panel2:#f6f8fb;--line:#d5dbe6;--txt:#1b2230;--mut:#5f6b7d;--acc:#1677ff;--ok:#1ea84c;--warn:#d98200;--dnp:#d9383a;--hl:#ff9f0a;--board:#e8efe9;--board-edge:#2e7d4f;--pad-f:#c98a1c;--pad-b:#2f6fe4;--pad-m:#9c8432;--trk-f:rgba(210,48,48,.34);--trk-b:rgba(42,102,210,.34);--trk-i:rgba(110,120,136,.18);--silk-f:rgba(28,36,48,.72);--silk-b:rgba(25,95,180,.68)}
*{box-sizing:border-box}
html,body{margin:0;height:100%;font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;font-size:13px;background:var(--bg);color:var(--txt);overflow:hidden}
#app{display:flex;flex-direction:column;height:100%}
#top{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:7px 12px;background:var(--panel);border-bottom:1px solid var(--line);min-height:46px}
.title{font-weight:700;font-size:14px;white-space:nowrap}
.meta{color:var(--mut);font-size:12px;white-space:nowrap}
.spacer{flex:1}
.seg{display:inline-flex;border:1px solid var(--line);border-radius:6px;overflow:hidden}
.seg button{border:0;border-right:1px solid var(--line);background:var(--panel2);color:var(--txt);padding:4px 9px;cursor:pointer;font-size:12px}
.seg button:last-child{border-right:0}
.seg button.active{background:var(--acc);color:#fff;font-weight:600}
button.btn{border:1px solid var(--line);background:var(--panel2);color:var(--txt);border-radius:6px;padding:4px 8px;cursor:pointer;font-size:12px}
button.btn:hover{border-color:var(--acc)}
button.btn.on{background:rgba(77,163,255,.18);border-color:var(--acc);color:var(--acc)}
.prog{display:flex;align-items:center;gap:6px;font-size:12px;white-space:nowrap}
.bar{width:78px;height:7px;background:var(--line);border-radius:4px;overflow:hidden}
.bar>i{display:block;height:100%;background:var(--ok);width:0%}
.bar.src>i{background:var(--acc)}
#main{display:flex;flex:1;min-height:0}
#left{width:440px;min-width:260px;max-width:72vw;display:flex;flex-direction:column;background:var(--panel);border-right:1px solid var(--line)}
#resizer{width:5px;cursor:col-resize;background:transparent;margin-left:-2px;z-index:5}
#resizer:hover{background:var(--acc);opacity:.45}
#filters{display:flex;flex-wrap:wrap;gap:6px;padding:8px;border-bottom:1px solid var(--line);background:var(--panel2)}
#search{flex:1;min-width:140px;padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--txt);font-size:12px;outline:none}
#search:focus{border-color:var(--acc)}
#tblWrap{flex:1;overflow:auto}
table{width:100%;border-collapse:collapse;font-size:12px}
thead th{position:sticky;top:0;background:var(--panel2);border-bottom:1px solid var(--line);padding:6px 5px;text-align:left;color:var(--mut);font-weight:600;z-index:2;white-space:nowrap}
tbody tr{border-bottom:1px solid rgba(128,128,128,.16);cursor:pointer}
tbody tr:hover{background:rgba(77,163,255,.10)}
tbody tr.sel{background:rgba(255,212,59,.20)!important;outline:1px solid var(--hl)}
tbody tr.done td.refs,tbody tr.done td.val{opacity:.52;text-decoration:line-through}
tbody td{padding:5px 5px;vertical-align:middle}
td.chk{width:28px;text-align:center}
td.chk input{cursor:pointer;accent-color:var(--ok)}
td.chk.src input{accent-color:var(--acc)}
td.refs{font-weight:600;word-break:break-word;max-width:130px}
td.val{max-width:120px;word-break:break-word}
td.fp{color:var(--mut);max-width:110px;word-break:break-word}
td.lcsc{font-family:ui-monospace,Consolas,monospace;font-size:11px;color:var(--acc);white-space:nowrap}
td.lcsc:hover{text-decoration:underline}
td.side{text-align:center;font-weight:600;white-space:nowrap}
td.qty{text-align:right;font-variant-numeric:tabular-nums;width:34px}
.badge{display:inline-block;padding:0 4px;border-radius:3px;font-size:10px;font-weight:700;margin-left:3px;vertical-align:1px}
.badge.dnp{background:var(--dnp);color:#fff}
.badge.th{background:var(--warn);color:#111}
.badge.b{background:var(--pad-b);color:#fff}
.badge.f{background:var(--pad-f);color:#111}
#right{flex:1;position:relative;overflow:hidden;background:var(--bg)}
canvas{display:block;width:100%;height:100%;cursor:grab}
canvas.drag{cursor:grabbing}
#tip{position:absolute;pointer-events:none;background:rgba(15,18,24,.94);color:#f0f4ff;border:1px solid #4d5669;border-radius:6px;padding:6px 9px;font-size:12px;line-height:1.45;max-width:290px;display:none;z-index:20;box-shadow:0 4px 16px rgba(0,0,0,.4)}
#hint{position:absolute;right:10px;bottom:8px;color:var(--mut);font-size:11px;background:rgba(0,0,0,.22);padding:3px 7px;border-radius:5px;pointer-events:none}
body.light #hint{background:rgba(255,255,255,.78)}
#toast{position:fixed;bottom:20px;left:50%;transform:translateX(-50%);background:#111;color:#fff;padding:7px 14px;border-radius:20px;font-size:12px;opacity:0;pointer-events:none;transition:opacity .18s;z-index:30}
#toast.show{opacity:.94}
</style>
</head>
<body>
<div id="app">
  <div id="top">
    <span class="title" id="bTitle"></span>
    <span class="meta" id="bMeta"></span>
    <div class="seg" id="viewSeg">
      <button data-v="F">正面 F</button>
      <button data-v="FB" class="active">双面 FB</button>
      <button data-v="B">背面 B</button>
    </div>
    <button class="btn on" data-l="pads">焊盘</button>
    <button class="btn on" data-l="silk">丝印</button>
    <button class="btn on" data-l="refs">位号</button>
    <button class="btn on" data-l="tracks">走线</button>
    <button class="btn on" data-l="holes">钻孔</button>
    <button class="btn" id="themeBtn">亮色</button>
    <button class="btn" id="fitBtn" title="快捷键 R">复位</button>
    <span class="spacer"></span>
    <span class="prog">备料 <span id="srcTxt">0/0</span><span class="bar src"><i id="srcBar"></i></span></span>
    <span class="prog">已焊 <span id="sldTxt">0/0</span><span class="bar"><i id="sldBar"></i></span></span>
    <button class="btn" id="resetBtn">清空进度</button>
  </div>
  <div id="main">
    <div id="left">
      <div id="filters">
        <input id="search" placeholder="搜索 位号 / 值 / 封装 / LCSC / 网络...">
        <button class="btn on" id="grpBtn" title="切换合并/逐颗">合并</button>
        <button class="btn" id="hideDoneBtn">隐藏已焊</button>
        <button class="btn" id="onlyDnpBtn">仅DNP</button>
      </div>
      <div id="tblWrap">
        <table>
          <thead><tr>
            <th class="chk" title="已备料">备</th>
            <th class="chk" title="已焊接">焊</th>
            <th>位号</th>
            <th>值 / 型号</th>
            <th>封装</th>
            <th>LCSC</th>
            <th style="text-align:center">面</th>
            <th style="text-align:right">数</th>
          </tr></thead>
          <tbody id="tbody"></tbody>
        </table>
      </div>
    </div>
    <div id="resizer"></div>
    <div id="right">
      <canvas id="cv"></canvas>
      <div id="tip"></div>
      <div id="hint">滚轮缩放 · 拖拽平移 · 双击/R 复位 · F/B 翻面 · ↑↓ 换行 · Space 勾选已焊</div>
    </div>
  </div>
</div>
<div id="toast"></div>
<script id="ibom-data" type="application/json">${jsonPayload}</script>
<script>
(() => {
  const DATA = JSON.parse(document.getElementById("ibom-data").textContent);
  const { meta, bbox, outline, comps, groups, holes, silk, tracks, vias } = DATA;
  const STORE_KEY = "ibom_lite_" + (meta.title || "pcb") + "_" + (meta.hash || "0");

  document.title = (meta.title || "PCB") + " - iBOM Lite";
  document.getElementById("bTitle").textContent = meta.title || "PCB";
  document.getElementById("bMeta").textContent =
    bbox.w + " × " + bbox.h + " mm · " + comps.length + " 器件 · " + (meta.generatedAt || "");

  let state = {
    view: "FB",
    grouped: true,
    hideDone: false,
    onlyDnp: false,
    query: "",
    selRefs: new Set(),
    hoverRefs: new Set(),
    layers: { pads: true, silk: true, refs: true, tracks: true, holes: true },
    theme: "dark",
    src: {},
    sld: {},
  };

  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
    if (saved.src && typeof saved.src === "object") state.src = saved.src;
    if (saved.sld && typeof saved.sld === "object") state.sld = saved.sld;
    if (saved.theme === "light") state.theme = "light";
  } catch {}
  if (state.theme === "light") {
    document.body.classList.add("light");
    document.getElementById("themeBtn").textContent = "暗色";
  }

  const save = () => {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ src: state.src, sld: state.sld, theme: state.theme }));
    } catch {}
  };

  let toastTimer = 0;
  const toast = (msg) => {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 1300);
  };

  const getRows = () => {
    const q = state.query.trim().toLowerCase();
    const matchComp = (c) => {
      if (!q) return true;
      if ((c.des + " " + c.val + " " + c.fp + " " + c.lcsc).toLowerCase().includes(q)) return true;
      for (const p of c.pads) if (p.net && p.net.toLowerCase().includes(q)) return true;
      return false;
    };
    const base = state.grouped
      ? groups.map(g => ({
          id: "g:" + g.refs.join(","),
          refs: g.refs,
          desText: g.refs.map(i => comps[i].des).join(", "),
          val: g.val, fp: g.fp, lcsc: g.lcsc, side: g.side, dnp: g.dnp, th: g.th,
        }))
      : comps.map((c, i) => ({
          id: "c:" + i,
          refs: [i],
          desText: c.des,
          val: c.val, fp: c.fp, lcsc: c.lcsc, side: c.side, dnp: c.dnp, th: c.th,
        }));
    return base.filter(r => {
      if (state.view !== "FB" && r.side !== state.view) return false;
      if (state.onlyDnp && !r.dnp) return false;
      const allSld = r.refs.every(i => state.sld[comps[i].des]);
      if (state.hideDone && allSld) return false;
      if (q && !r.refs.some(i => matchComp(comps[i]))) return false;
      return true;
    });
  };

  const updateProgress = () => {
    const total = comps.filter(c => !c.dnp).length || comps.length || 1;
    let srcN = 0, sldN = 0;
    for (const c of comps) {
      if (c.dnp) continue;
      if (state.src[c.des]) srcN++;
      if (state.sld[c.des]) sldN++;
    }
    document.getElementById("srcTxt").textContent = srcN + "/" + total;
    document.getElementById("sldTxt").textContent = sldN + "/" + total;
    document.getElementById("srcBar").style.width = Math.min(100, Math.round((srcN * 100) / total)) + "%";
    document.getElementById("sldBar").style.width = Math.min(100, Math.round((sldN * 100) / total)) + "%";
  };

  const sameSet = (a, b) => a.size === b.size && [...a].every(x => b.has(x));
  let visibleRows = [];

  const renderTable = () => {
    visibleRows = getRows();
    const tbody = document.getElementById("tbody");
    const frag = document.createDocumentFragment();
    for (const r of visibleRows) {
      const tr = document.createElement("tr");
      const allSrc = r.refs.every(i => state.src[comps[i].des]);
      const allSld = r.refs.every(i => state.sld[comps[i].des]);
      if (allSld) tr.classList.add("done");
      if (r.refs.some(i => state.selRefs.has(i))) tr.classList.add("sel");
      tr.dataset.id = r.id;

      const mkChk = (cls, checked, onChange) => {
        const td = document.createElement("td");
        td.className = "chk " + cls;
        const inp = document.createElement("input");
        inp.type = "checkbox";
        inp.checked = checked;
        inp.addEventListener("click", (e) => e.stopPropagation());
        inp.addEventListener("change", () => onChange(inp.checked));
        td.appendChild(inp);
        return td;
      };
      tr.appendChild(mkChk("src", allSrc, (v) => {
        for (const i of r.refs) state.src[comps[i].des] = v;
        save(); updateProgress(); renderTable();
      }));
      tr.appendChild(mkChk("sld", allSld, (v) => {
        for (const i of r.refs) {
          state.sld[comps[i].des] = v;
          if (v) state.src[comps[i].des] = true;
        }
        save(); updateProgress(); renderTable(); draw();
      }));

      const tdRef = document.createElement("td");
      tdRef.className = "refs";
      tdRef.textContent = r.desText;
      if (r.dnp) {
        const sp = document.createElement("span");
        sp.className = "badge dnp"; sp.textContent = "DNP";
        tdRef.appendChild(sp);
      }
      if (r.th) {
        const sp = document.createElement("span");
        sp.className = "badge th"; sp.textContent = "TH";
        tdRef.appendChild(sp);
      }
      tr.appendChild(tdRef);

      const tdVal = document.createElement("td");
      tdVal.className = "val";
      tdVal.textContent = r.val || "-";
      tr.appendChild(tdVal);

      const tdFp = document.createElement("td");
      tdFp.className = "fp";
      tdFp.textContent = r.fp || "-";
      tr.appendChild(tdFp);

      const tdLc = document.createElement("td");
      tdLc.className = "lcsc";
      tdLc.textContent = r.lcsc || "";
      if (r.lcsc) {
        tdLc.title = "点击复制 " + r.lcsc;
        tdLc.addEventListener("click", (e) => {
          e.stopPropagation();
          navigator.clipboard?.writeText(r.lcsc).then(() => toast("已复制 " + r.lcsc)).catch(() => toast(r.lcsc));
        });
      }
      tr.appendChild(tdLc);

      const tdSide = document.createElement("td");
      tdSide.className = "side";
      const sb = document.createElement("span");
      sb.className = "badge " + (r.side === "B" ? "b" : "f");
      sb.textContent = r.side;
      tdSide.appendChild(sb);
      tr.appendChild(tdSide);

      const tdQty = document.createElement("td");
      tdQty.className = "qty";
      tdQty.textContent = String(r.refs.length);
      tr.appendChild(tdQty);

      tr.addEventListener("mouseenter", () => {
        state.hoverRefs = new Set(r.refs);
        draw();
      });
      tr.addEventListener("mouseleave", () => {
        state.hoverRefs = new Set();
        draw();
      });
      tr.addEventListener("click", () => {
        state.selRefs = sameSet(state.selRefs, new Set(r.refs)) ? new Set() : new Set(r.refs);
        renderTable();
        draw();
      });
      frag.appendChild(tr);
    }
    tbody.innerHTML = "";
    tbody.appendChild(frag);
    updateProgress();
  };

  // ---- Canvas renderer ----
  const cv = document.getElementById("cv");
  const ctx = cv.getContext("2d");
  const tip = document.getElementById("tip");
  let dpr = window.devicePixelRatio || 1;
  let cam = { cx: (bbox.minX + bbox.maxX) / 2, cy: (bbox.minY + bbox.maxY) / 2, scale: 10 };

  const resize = () => {
    dpr = window.devicePixelRatio || 1;
    const rect = cv.parentElement.getBoundingClientRect();
    cv.width = Math.max(1, Math.floor(rect.width * dpr));
    cv.height = Math.max(1, Math.floor(rect.height * dpr));
    draw();
  };

  const fit = () => {
    const w = cv.width / dpr || 600;
    const h = cv.height / dpr || 400;
    const pad = 28;
    const sx = (w - pad * 2) / Math.max(1, bbox.w);
    const sy = (h - pad * 2) / Math.max(1, bbox.h);
    cam.scale = Math.max(0.5, Math.min(sx, sy));
    cam.cx = (bbox.minX + bbox.maxX) / 2;
    cam.cy = (bbox.minY + bbox.maxY) / 2;
    draw();
  };

  // World (mm, Y-up) -> Screen (CSS px, Y-down). In Back view mirror X around board center.
  const w2s = (x, y) => {
    const mx = state.view === "B" ? (bbox.minX + bbox.maxX - x) : x;
    return [
      (mx - cam.cx) * cam.scale + (cv.width / dpr) / 2,
      (cam.cy - y) * cam.scale + (cv.height / dpr) / 2,
    ];
  };
  const s2w = (sx, sy) => {
    const mx = (sx - (cv.width / dpr) / 2) / cam.scale + cam.cx;
    const y = cam.cy - (sy - (cv.height / dpr) / 2) / cam.scale;
    const x = state.view === "B" ? (bbox.minX + bbox.maxX - mx) : mx;
    return [x, y];
  };

  const css = (name) => getComputedStyle(document.body).getPropertyValue(name).trim();

  const drawPad = (p, fill, stroke) => {
    const [sx, sy] = w2s(p.x, p.y);
    const rw = p.s[1] * cam.scale;
    const rh = p.s[2] * cam.scale;
    const rotRad = ((state.view === "B" ? -p.r : p.r) * Math.PI) / 180;
    ctx.save();
    ctx.translate(sx, sy);
    ctx.rotate(-rotRad);
    ctx.fillStyle = fill;
    ctx.beginPath();
    if (p.s[0] === "R") {
      ctx.rect(-rw / 2, -rh / 2, rw, rh);
    } else if (p.s[0] === "O") {
      const r = Math.min(rw, rh) / 2;
      if (ctx.roundRect) ctx.roundRect(-rw / 2, -rh / 2, rw, rh, r);
      else ctx.rect(-rw / 2, -rh / 2, rw, rh);
    } else {
      ctx.ellipse(0, 0, Math.max(0.5, rw / 2), Math.max(0.5, rh / 2), 0, 0, Math.PI * 2);
    }
    ctx.fill();
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 1.2; ctx.stroke(); }
    if (p.h && state.layers.holes) {
      ctx.fillStyle = css("--bg");
      ctx.beginPath();
      if (p.h[0] === "SLOT") {
        const hw = p.h[1] * cam.scale, hh = p.h[2] * cam.scale;
        const hr = Math.min(hw, hh) / 2;
        if (ctx.roundRect) ctx.roundRect(-hw / 2, -hh / 2, hw, hh, hr);
        else ctx.rect(-hw / 2, -hh / 2, hw, hh);
      } else {
        ctx.arc(0, 0, Math.max(0.5, (p.h[1] * cam.scale) / 2), 0, Math.PI * 2);
      }
      ctx.fill();
    }
    ctx.restore();
  };

  const draw = () => {
    const w = cv.width / dpr;
    const h = cv.height / dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = css("--bg");
    ctx.fillRect(0, 0, w, h);

    // 1. Board outline
    const cBoard = css("--board");
    const cEdge = css("--board-edge");
    ctx.fillStyle = cBoard;
    ctx.strokeStyle = cEdge;
    ctx.lineWidth = 1.6;
    if (outline.length) {
      for (const poly of outline) {
        ctx.beginPath();
        poly.forEach(([x, y], i) => {
          const [sx, sy] = w2s(x, y);
          if (i === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
        });
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
    } else {
      const [x0, y0] = w2s(bbox.minX, bbox.maxY);
      const [x1, y1] = w2s(bbox.maxX, bbox.minY);
      ctx.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
      ctx.strokeRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
    }

    // 2. Tracks & vias
    if (state.layers.tracks) {
      const tf = css("--trk-f"), tb = css("--trk-b"), ti = css("--trk-i");
      ctx.lineCap = "round";
      for (const t of tracks) {
        const lyr = t[0];
        if (state.view === "F" && lyr === "B") continue;
        if (state.view === "B" && lyr === "F") continue;
        ctx.strokeStyle = lyr === "F" ? tf : lyr === "B" ? tb : ti;
        ctx.lineWidth = Math.max(0.7, t[1] * cam.scale);
        const [x1, y1] = w2s(t[2], t[3]);
        const [x2, y2] = w2s(t[4], t[5]);
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
      }
      if (state.layers.holes) {
        for (const v of vias) {
          const [sx, sy] = w2s(v[0], v[1]);
          ctx.fillStyle = "rgba(180,185,195,.45)";
          ctx.beginPath(); ctx.arc(sx, sy, Math.max(0.8, (v[2] * cam.scale) / 2), 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = css("--bg");
          ctx.beginPath(); ctx.arc(sx, sy, Math.max(0.4, (v[3] * cam.scale) / 2), 0, Math.PI * 2); ctx.fill();
        }
      }
    }

    // 3. Free mounting holes (SKT1..6 etc.)
    if (state.layers.holes) {
      for (const hole of holes) {
        const [sx, sy] = w2s(hole.x, hole.y);
        if (hole.pl && hole.pd > hole.hd) {
          ctx.fillStyle = css("--pad-m");
          ctx.beginPath(); ctx.arc(sx, sy, (hole.pd * cam.scale) / 2, 0, Math.PI * 2); ctx.fill();
        }
        ctx.fillStyle = css("--bg");
        ctx.strokeStyle = hole.pl ? "#fff8" : "#888a";
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.arc(sx, sy, Math.max(1, (hole.hd * cam.scale) / 2), 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
    }

    // 4. Components: order non-selected first, hovered/selected on top
    const drawComp = (c, idx, order) => {
      if (state.view !== "FB" && c.side !== state.view && !c.th) return;
      const isSel = state.selRefs.has(idx);
      const isHov = state.hoverRefs.has(idx);
      if ((order === 0 && (isSel || isHov)) || (order === 1 && !(isSel || isHov))) return;
      const isDone = Boolean(state.sld[c.des]);
      const hl = css("--hl");
      const [bx0, by0] = w2s(c.bb[0], c.bb[3]);
      const [bx1, by1] = w2s(c.bb[2], c.bb[1]);
      const rx = Math.min(bx0, bx1), ry = Math.min(by0, by1);
      const rw = Math.abs(bx1 - bx0), rh = Math.abs(by1 - by0);

      // Component bbox frame
      if (isSel || isHov) {
        ctx.fillStyle = isSel ? "rgba(255,212,59,.24)" : "rgba(77,163,255,.22)";
        ctx.fillRect(rx - 2, ry - 2, rw + 4, rh + 4);
        ctx.strokeStyle = isSel ? hl : css("--acc");
        ctx.lineWidth = isSel ? 2.4 : 1.8;
        ctx.strokeRect(rx - 2, ry - 2, rw + 4, rh + 4);
      } else {
        ctx.strokeStyle = c.dnp ? css("--dnp") : (isDone ? css("--ok") : (c.side === "B" ? "rgba(94,161,255,.55)" : "rgba(217,164,65,.55)"));
        ctx.lineWidth = c.dnp ? 1.4 : 0.9;
        if (c.dnp) ctx.setLineDash([4, 3]);
        ctx.strokeRect(rx, ry, rw, rh);
        ctx.setLineDash([]);
      }

      // Pads
      if (state.layers.pads) {
        const pf = isSel ? hl : isHov ? "#7ec4ff" : isDone ? css("--ok") : (c.side === "B" ? css("--pad-b") : css("--pad-f"));
        const pm = isSel ? hl : isHov ? "#7ec4ff" : isDone ? css("--ok") : css("--pad-m");
        for (let pi = 0; pi < c.pads.length; pi++) {
          const p = c.pads[pi];
          drawPad(p, p.l === "M" ? pm : pf, isSel ? "#000" : null);
        }
      }

      // Pin 1 indicator dot
      if (c.p1 >= 0 && c.pads[c.p1]) {
        const p1 = c.pads[c.p1];
        const [sx, sy] = w2s(p1.x, p1.y);
        ctx.fillStyle = isSel ? "#fff" : "#ff4d4f";
        ctx.beginPath(); ctx.arc(sx, sy, Math.max(1.6, Math.min(3.4, cam.scale * 0.2)), 0, Math.PI * 2); ctx.fill();
      }

      // Designator label
      if (state.layers.refs && (rw > 14 || rh > 10 || isSel || isHov)) {
        const fsize = Math.max(8, Math.min(13, Math.min(Math.max(rw, rh) * 0.34, 12)));
        ctx.font = (isSel || isHov ? "700 " : "600 ") + fsize + "px system-ui,sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const tx = rx + rw / 2, ty = ry + rh / 2;
        ctx.fillStyle = isSel ? "#111" : (c.side === "B" ? "#8ec5ff" : "#fff2c2");
        if (document.body.classList.contains("light") && !isSel) ctx.fillStyle = c.side === "B" ? "#1d4ed8" : "#6b4700";
        if (isSel) {
          ctx.fillStyle = hl;
          const tw = ctx.measureText(c.des).width + 6;
          ctx.fillRect(tx - tw / 2, ty - fsize * 0.65, tw, fsize * 1.3);
          ctx.fillStyle = "#111";
        }
        ctx.fillText(c.des, tx, ty);
      }
    };

    for (let i = 0; i < comps.length; i++) drawComp(comps[i], i, 0);
    for (let i = 0; i < comps.length; i++) drawComp(comps[i], i, 1);

    // 5. Silkscreen text
    if (state.layers.silk && silk.length) {
      const sf = css("--silk-f"), sb = css("--silk-b");
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      for (const s of silk) {
        const lyr = s[0];
        if (state.view === "F" && lyr === "B") continue;
        if (state.view === "B" && lyr === "F") continue;
        const px = Math.max(5, s[4] * cam.scale * 0.9);
        if (px < 6) continue;
        const [sx, sy] = w2s(s[1], s[2]);
        ctx.save();
        ctx.translate(sx, sy);
        if (s[5]) ctx.rotate((-(state.view === "B" ? -s[5] : s[5]) * Math.PI) / 180);
        if (lyr === "B" && state.view === "FB") ctx.scale(-1, 1);
        ctx.font = px + "px system-ui,sans-serif";
        ctx.fillStyle = lyr === "B" ? sb : sf;
        ctx.fillText(s[3], 0, 0);
        ctx.restore();
      }
    }
  };

  // ---- Hit testing ----
  const hitTest = (wx, wy) => {
    let bestComp = -1, bestArea = Infinity, hitPad = null;
    for (let i = 0; i < comps.length; i++) {
      const c = comps[i];
      if (state.view !== "FB" && c.side !== state.view && !c.th) continue;
      if (wx >= c.bb[0] - 0.15 && wx <= c.bb[2] + 0.15 && wy >= c.bb[1] - 0.15 && wy <= c.bb[3] + 0.15) {
        const area = Math.max(0.1, (c.bb[2] - c.bb[0]) * (c.bb[3] - c.bb[1]));
        if (area < bestArea) {
          bestArea = area; bestComp = i; hitPad = null;
          for (const p of c.pads) {
            if (Math.hypot(wx - p.x, wy - p.y) <= Math.max(p.s[1], p.s[2]) * 0.6) { hitPad = p; break; }
          }
        }
      }
    }
    if (bestComp >= 0) return { type: "comp", idx: bestComp, pad: hitPad };
    for (const h of holes) {
      if (Math.hypot(wx - h.x, wy - h.y) <= Math.max(h.pd, h.hd) / 2 + 0.2) return { type: "hole", hole: h };
    }
    return null;
  };

  // ---- Pointer & wheel ----
  let dragging = false, moved = false, lastX = 0, lastY = 0;
  cv.addEventListener("pointerdown", (e) => {
    dragging = true; moved = false; lastX = e.clientX; lastY = e.clientY;
    cv.classList.add("drag"); cv.setPointerCapture(e.pointerId);
  });
  cv.addEventListener("pointermove", (e) => {
    const rect = cv.getBoundingClientRect();
    const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
    if (dragging) {
      const dx = e.clientX - lastX, dy = e.clientY - lastY;
      if (Math.abs(dx) + Math.abs(dy) > 2) moved = true;
      cam.cx -= dx / cam.scale;
      cam.cy += dy / cam.scale;
      lastX = e.clientX; lastY = e.clientY;
      tip.style.display = "none";
      draw();
      return;
    }
    const [wx, wy] = s2w(sx, sy);
    const hit = hitTest(wx, wy);
    if (hit?.type === "comp") {
      const c = comps[hit.idx];
      if (!sameSet(state.hoverRefs, new Set([hit.idx]))) {
        state.hoverRefs = new Set([hit.idx]);
        draw();
      }
      let html = "<b>" + c.des + "</b> (" + c.side + (c.dnp ? ", DNP" : "") + (c.th ? ", TH" : "") + ")"
        + (c.val ? "<br>" + c.val : "")
        + (c.fp ? "<br><span style='color:#9ab'>" + c.fp + "</span>" : "")
        + (c.lcsc ? "<br><span style='color:#4da3ff'>" + c.lcsc + "</span>" : "");
      if (hit.pad) html += "<br>焊盘 " + hit.pad.n + (hit.pad.net ? " · 网络 <b>" + hit.pad.net + "</b>" : "");
      tip.innerHTML = html;
      tip.style.display = "block";
      tip.style.left = Math.min(rect.width - 200, sx + 14) + "px";
      tip.style.top = Math.min(rect.height - 90, sy + 14) + "px";
    } else if (hit?.type === "hole") {
      const h = hit.hole;
      tip.innerHTML = "<b>" + (h.n || "孔") + "</b> (" + (h.pl ? "PTH" : "NPTH") + ")<br>钻孔 Ø" + h.hd + " mm · 焊盘 Ø" + h.pd + " mm";
      tip.style.display = "block";
      tip.style.left = Math.min(rect.width - 200, sx + 14) + "px";
      tip.style.top = Math.min(rect.height - 70, sy + 14) + "px";
      if (state.hoverRefs.size) { state.hoverRefs = new Set(); draw(); }
    } else {
      tip.style.display = "none";
      if (state.hoverRefs.size) { state.hoverRefs = new Set(); draw(); }
    }
  });
  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false; cv.classList.remove("drag");
    if (!moved) {
      const rect = cv.getBoundingClientRect();
      const [wx, wy] = s2w(e.clientX - rect.left, e.clientY - rect.top);
      const hit = hitTest(wx, wy);
      if (hit?.type === "comp") {
        state.selRefs = new Set([hit.idx]);
        renderTable();
        draw();
        const row = visibleRows.find(r => r.refs.includes(hit.idx));
        if (row) {
          const el = document.querySelector('tr[data-id="' + row.id + '"]');
          el?.scrollIntoView({ block: "nearest" });
        }
      } else {
        state.selRefs = new Set();
        renderTable(); draw();
      }
    }
  };
  cv.addEventListener("pointerup", endDrag);
  cv.addEventListener("pointercancel", endDrag);
  cv.addEventListener("dblclick", fit);
  cv.addEventListener("wheel", (e) => {
    e.preventDefault();
    const rect = cv.getBoundingClientRect();
    const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
    const before = s2w(sx, sy);
    const k = e.deltaY < 0 ? 1.18 : 1 / 1.18;
    cam.scale = Math.max(0.5, Math.min(200, cam.scale * k));
    const after = s2w(sx, sy);
    const dx = state.view === "B" ? (before[0] - after[0]) * -1 : (before[0] - after[0]);
    cam.cx += dx;
    cam.cy += before[1] - after[1];
    draw();
  }, { passive: false });

  // ---- Controls ----
  document.querySelectorAll("#viewSeg button").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#viewSeg button").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      state.view = btn.dataset.v;
      renderTable(); draw();
    });
  });
  document.querySelectorAll("button[data-l]").forEach(btn => {
    btn.addEventListener("click", () => {
      const k = btn.dataset.l;
      state.layers[k] = !state.layers[k];
      btn.classList.toggle("on", state.layers[k]);
      draw();
    });
  });
  document.getElementById("themeBtn").addEventListener("click", (e) => {
    state.theme = state.theme === "dark" ? "light" : "dark";
    document.body.classList.toggle("light", state.theme === "light");
    e.target.textContent = state.theme === "light" ? "暗色" : "亮色";
    save(); draw();
  });
  document.getElementById("fitBtn").addEventListener("click", fit);
  document.getElementById("resetBtn").addEventListener("click", () => {
    if (!confirm("清空此板的备料与焊接进度？")) return;
    state.src = {}; state.sld = {}; save(); renderTable(); draw();
  });
  document.getElementById("search").addEventListener("input", (e) => {
    state.query = e.target.value; renderTable();
  });
  document.getElementById("grpBtn").addEventListener("click", (e) => {
    state.grouped = !state.grouped;
    e.target.textContent = state.grouped ? "合并" : "逐颗";
    e.target.classList.toggle("on", state.grouped);
    renderTable();
  });
  document.getElementById("hideDoneBtn").addEventListener("click", (e) => {
    state.hideDone = !state.hideDone;
    e.target.classList.toggle("on", state.hideDone);
    renderTable();
  });
  document.getElementById("onlyDnpBtn").addEventListener("click", (e) => {
    state.onlyDnp = !state.onlyDnp;
    e.target.classList.toggle("on", state.onlyDnp);
    renderTable();
  });

  // Panel resizer
  const resizer = document.getElementById("resizer");
  const left = document.getElementById("left");
  resizer.addEventListener("pointerdown", (e) => {
    const sx = e.clientX, sw = left.getBoundingClientRect().width;
    const onMove = (ev) => {
      left.style.width = Math.max(260, Math.min(window.innerWidth * 0.72, sw + ev.clientX - sx)) + "px";
      resize();
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  });

  // Keyboard shortcuts
  window.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT") return;
    if (e.key === "r" || e.key === "R") { fit(); return; }
    if (e.key === "f" || e.key === "F") {
      document.querySelector('#viewSeg button[data-v="F"]').click(); return;
    }
    if (e.key === "b" || e.key === "B") {
      document.querySelector('#viewSeg button[data-v="B"]').click(); return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!visibleRows.length) return;
      let idx = visibleRows.findIndex(r => r.refs.some(i => state.selRefs.has(i)));
      idx = e.key === "ArrowDown" ? Math.min(visibleRows.length - 1, idx + 1) : Math.max(0, idx - 1);
      state.selRefs = new Set(visibleRows[idx].refs);
      renderTable(); draw();
      document.querySelector('tr[data-id="' + visibleRows[idx].id + '"]')?.scrollIntoView({ block: "nearest" });
    } else if (e.key === " " && state.selRefs.size) {
      e.preventDefault();
      const refs = [...state.selRefs];
      const next = !refs.every(i => state.sld[comps[i].des]);
      for (const i of refs) {
        state.sld[comps[i].des] = next;
        if (next) state.src[comps[i].des] = true;
      }
      save(); renderTable(); draw();
    }
  });

  window.addEventListener("resize", resize);
  renderTable();
  resize();
  fit();
})();
</script>
</body>
</html>
`;
}

/**
 * Collect, normalize, and write a standalone lightweight 2D iBOM HTML file.
 */
export async function exportLiteIbom(cdpEval, {
  outDir,
  prefix = "PCB_Fab",
  dnp = [],
  includeTracks = true,
  includeSilk = true,
} = {}) {
  const raw = await collectIbomData(cdpEval, { includeTracks, includeSilk });
  const safePrefix = String(prefix || "PCB_Fab").replace(/[^\w.-]+/g, "_");
  const normalized = normalizeIbomData(raw, { dnp, title: safePrefix });
  const html = renderIbomHtml(normalized, { title: safePrefix });
  mkdirSync(outDir, { recursive: true });
  const filename = `${safePrefix}_iBOM.html`;
  const outPath = join(outDir, filename);
  const buf = Buffer.from(html, "utf8");
  writeFileSync(outPath, buf);
  return {
    outDir,
    file: { kind: "ibom", mode: "lite", name: filename, path: outPath, size: buf.length },
    summary: normalized.summary,
  };
}
