// Conservative 2-D geometry in the editor's mil coordinates. Curves are bounded by GEOM_EPS.
export const GEOM_EPS = 0.025;
const finite = n => typeof n === "number" && Number.isFinite(n);
export const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export function point(x, y) {
  if (!finite(x) || !finite(y)) throw new Error("Non-finite geometry coordinate.");
  return [x, y];
}
export function rotate(p, degrees) {
  const r = degrees * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
  return [p[0] * c - p[1] * s, p[0] * s + p[1] * c];
}
export function pointSegmentDistance(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], ll = dx * dx + dy * dy;
  const t = ll ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / ll)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}
const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
export function segmentDistance(a, b, c, d) {
  const abC = cross(a, b, c), abD = cross(a, b, d), cdA = cross(c, d, a), cdB = cross(c, d, b);
  if (((abC > 0 && abD < 0) || (abC < 0 && abD > 0)) &&
      ((cdA > 0 && cdB < 0) || (cdA < 0 && cdB > 0))) return 0;
  return Math.min(pointSegmentDistance(a, c, d), pointSegmentDistance(b, c, d),
    pointSegmentDistance(c, a, b), pointSegmentDistance(d, a, b));
}
function arcPoints(a, b, degrees) {
  if (!finite(degrees) || Math.abs(degrees) >= 360 || Math.abs(degrees) < 1e-10 ||
      distance(a, b) < 1e-10) throw new Error("Unsupported or degenerate arc.");
  const t = degrees * Math.PI / 180, dx = b[0] - a[0], dy = b[1] - a[1];
  const k = 0.5 / Math.tan(t / 2);
  const center = [(a[0] + b[0]) / 2 - dy * k, (a[1] + b[1]) / 2 + dx * k];
  const radius = distance(a, center), start = Math.atan2(a[1] - center[1], a[0] - center[0]);
  const step = radius <= GEOM_EPS ? Math.PI / 8 : 2 * Math.acos(Math.max(-1, 1 - GEOM_EPS / radius));
  const n = Math.max(2, Math.ceil(Math.abs(t) / Math.min(step, Math.PI / 8)));
  if (n > 20000) throw new Error("Arc exceeds bounded discretization budget.");
  return Array.from({ length: n }, (_, i) => i + 1 === n ? b :
    [center[0] + radius * Math.cos(start + t * (i + 1) / n),
     center[1] + radius * Math.sin(start + t * (i + 1) / n)]);
}
function bezierPoints(a, b, c, d, depth = 0) {
  const error = Math.max(pointSegmentDistance(b, a, d), pointSegmentDistance(c, a, d));
  if (error <= GEOM_EPS) return [d];
  if (depth >= 18) throw new Error("Bezier exceeds bounded discretization budget.");
  const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  const ab = mid(a, b), bc = mid(b, c), cd = mid(c, d);
  const abc = mid(ab, bc), bcd = mid(bc, cd), m = mid(abc, bcd);
  return [...bezierPoints(a, ab, abc, m, depth + 1), ...bezierPoints(m, bcd, cd, d, depth + 1)];
}
function circlePoints(cx, cy, rx, ry = rx) {
  if (![cx, cy, rx, ry].every(finite) || rx <= 0 || ry <= 0) throw new Error("Invalid ellipse.");
  const radius = Math.max(rx, ry);
  const step = radius <= GEOM_EPS ? Math.PI / 8 : 2 * Math.acos(Math.max(-1, 1 - GEOM_EPS / radius));
  const n = Math.max(16, Math.ceil(2 * Math.PI / Math.min(step, Math.PI / 8)));
  if (n > 20000) throw new Error("Ellipse exceeds bounded discretization budget.");
  return Array.from({ length: n }, (_, i) => [cx + rx * Math.cos(2 * Math.PI * i / n),
    cy + ry * Math.sin(2 * Math.PI * i / n)]);
}
function singlePath(raw, scale) {
  if (!Array.isArray(raw) || !raw.length) throw new Error("Missing polygon path.");
  const num = n => {
    if (!finite(n)) throw new Error("Invalid polygon number.");
    return n;
  };
  const pt = (x, y) => [num(x) * scale, num(y) * scale];
  if (raw[0] === "CIRCLE") return circlePoints(num(raw[1]) * scale, num(raw[2]) * scale, num(raw[3]) * scale);
  if (raw[0] === "R") {
    const x = num(raw[1]) * scale, y = num(raw[2]) * scale, w = num(raw[3]) * scale, h = num(raw[4]) * scale, angle = num(raw[5] ?? 0);
    const rr = num(raw[7] ?? 0) * scale;
    if (w <= 0 || h <= 0 || rr < 0 || rr > Math.min(w, h) / 2) throw new Error("Unsupported rectangle.");
    let out;
    if (!rr) out = [[0, 0], [w, 0], [w, -h], [0, -h]];
    else {
      out = [[rr, 0], [w - rr, 0]];
      out.push(...arcPoints(out.at(-1), [w, -rr], -90), [w, -h + rr]);
      out.push(...arcPoints(out.at(-1), [w - rr, -h], -90), [rr, -h]);
      out.push(...arcPoints(out.at(-1), [0, -h + rr], -90), [0, -rr]);
      out.push(...arcPoints(out.at(-1), [rr, 0], -90));
    }
    return out.map(p => { const r = rotate(p, angle); return [x + r[0], y + r[1]]; });
  }
  const out = [pt(raw[0], raw[1])];
  let i = 2, mode = "L";
  while (i < raw.length) {
    if (typeof raw[i] === "string") mode = raw[i++];
    if (mode === "L") {
      if (i + 1 >= raw.length) throw new Error("Truncated line path.");
      out.push(pt(raw[i++], raw[i++]));
    } else if (mode === "ARC" || mode === "CARC") {
      if (i + 2 >= raw.length) throw new Error("Truncated arc path.");
      const angle = num(raw[i++]), b = pt(raw[i++], raw[i++]);
      out.push(...arcPoints(out.at(-1), b, angle)); mode = "L";
    } else if (mode === "C") {
      if (i + 5 >= raw.length) throw new Error("Truncated Bezier path.");
      const b = pt(raw[i++], raw[i++]), c = pt(raw[i++], raw[i++]), d = pt(raw[i++], raw[i++]);
      out.push(...bezierPoints(out.at(-1), b, c, d));
    } else throw new Error("Unsupported polygon command: " + mode);
    if (out.length > 250000) throw new Error("Polygon exceeds geometry budget.");
  }
  return out;
}
export function pathRings(raw, { scale = 1, transform = p => p } = {}) {
  if (!finite(scale) || scale <= 0) throw new Error("Invalid geometry scale.");
  const paths = Array.isArray(raw?.[0]) ? raw : [raw];
  return paths.map(p => {
    const out = singlePath(p, scale).map(q => point(...transform(q)));
    if (out.length > 1 && distance(out[0], out.at(-1)) < 1e-8) out.pop();
    if (out.length < 3) throw new Error("A filled polygon needs at least three vertices.");
    return out;
  });
}
export function pathSegments(raw, { scale = 1, transform = p => p, closed = false } = {}) {
  const paths = Array.isArray(raw?.[0]) ? raw : [raw], out = [];
  for (const p of paths) {
    const points = singlePath(p, scale).map(q => point(...transform(q)));
    for (let i = 1; i < points.length; i++) out.push([points[i - 1], points[i]]);
    if ((closed || p[0] === "R" || p[0] === "CIRCLE") && distance(points[0], points.at(-1)) > 1e-8) out.push([points.at(-1), points[0]]);
  }
  return out;
}
export function polygon(rings) { return withBounds({ kind: "polygon", rings }); }
export function capsule(a, b, radius) {
  if (!finite(radius) || radius < 0) throw new Error("Invalid copper radius.");
  return withBounds({ kind: "capsule", a: point(...a), b: point(...b), radius });
}
function withBounds(shape) {
  const pts = shape.kind === "capsule" ? [shape.a, shape.b] : shape.rings.flat();
  const r = shape.radius || 0;
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const p of pts) { box[0] = Math.min(box[0], p[0]); box[1] = Math.min(box[1], p[1]); box[2] = Math.max(box[2], p[0]); box[3] = Math.max(box[3], p[1]); }
  shape.bounds = [box[0] - r, box[1] - r, box[2] + r, box[3] + r];
  return shape;
}
export function shapeEdges(shape) {
  if (shape.kind !== "polygon") throw new Error("Expected polygon edges.");
  if (!shape.edges) shape.edges = shape.rings.flatMap(r => r.map((p, i) => [p, r[(i + 1) % r.length]]));
  return shape.edges;
}
export function inside(p, shape) {
  if (shape.kind === "capsule") return pointSegmentDistance(p, shape.a, shape.b) <= shape.radius;
  let yes = false;
  for (const ring of shape.rings) for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a[1] > p[1]) !== (b[1] > p[1]) &&
        p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) yes = !yes;
  }
  return yes;
}
export function pointShapeDistance(p, shape) {
  if (shape.kind === "capsule") return Math.max(0, pointSegmentDistance(p, shape.a, shape.b) - shape.radius);
  if (inside(p, shape)) return 0;
  let nearest = Infinity;
  for (const [a, b] of shapeEdges(shape)) nearest = Math.min(nearest, pointSegmentDistance(p, a, b));
  return nearest;
}
export function segmentShapeDistance(a, b, shape) {
  if (shape.kind === "capsule") return Math.max(0, segmentDistance(a, b, shape.a, shape.b) - shape.radius);
  if (inside(a, shape) || inside(b, shape)) return 0;
  let nearest = Infinity;
  for (const [c, d] of shapeEdges(shape)) {
    nearest = Math.min(nearest, segmentDistance(a, b, c, d));
    if (nearest < 1e-10) break;
  }
  return nearest;
}
export function containsCapsule(shape, a, b, radius) {
  if (shape.kind === "capsule") return shape.radius >= radius + GEOM_EPS &&
    pointSegmentDistance(a, shape.a, shape.b) <= shape.radius - radius - GEOM_EPS &&
    pointSegmentDistance(b, shape.a, shape.b) <= shape.radius - radius - GEOM_EPS;
  if (shape.kind !== "polygon" || !inside(a, shape) || !inside(b, shape)) return false;
  for (const [c, d] of shapeEdges(shape)) if (segmentDistance(a, b, c, d) < radius + GEOM_EPS) return false;
  return true;
}
export function padShape(pad) {
  const s = pad.pad, pos = point(pad.x, pad.y), angle = pad.rotation ?? 0;
  if (!Array.isArray(s) || !finite(angle) || !finite(s[1]) || !finite(s[2]) || s[1] <= 0 || s[2] <= 0)
    throw new Error("Unsupported pad geometry: " + pad.primitiveId);
  if (Array.isArray(pad.specialPad) && pad.specialPad.length) throw new Error("Special layer pads need an explicit geometry adapter.");
  const [kind, w, h] = s;
  const world = p => { const r = rotate(p, angle); return [pos[0] + r[0], pos[1] + r[1]]; };
  if (kind === "RECT") return polygon([[[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]].map(world)]);
  if (kind === "ELLIPSE" && Math.abs(w - h) < 1e-8) return capsule(pos, pos, w / 2);
  if (kind === "ELLIPSE") return polygon([circlePoints(0, 0, w / 2, h / 2).map(world)]);
  if (kind === "OVAL") {
    const r = Math.min(w, h) / 2, delta = Math.abs(w - h) / 2;
    return capsule(world(w >= h ? [-delta, 0] : [0, -delta]), world(w >= h ? [delta, 0] : [0, delta]), r);
  }
  throw new Error("Unsupported pad shape: " + kind);
}
export function padHole(pad) {
  const h = pad.hole;
  if (!h) return null;
  const ox = pad.holeOffsetX ?? 0, oy = pad.holeOffsetY ?? 0;
  if (![ox, oy].every(finite)) throw new Error("Invalid drill offset.");
  const center = point(pad.x, pad.y), allowance = Math.hypot(ox, oy);
  // SDK SLOT dimensions are short/long axes, not X/Y. Keep a conservative envelope until the library
  // transform proves slot orientation, including bottom-side mirroring. Small offset ambiguity is enclosed too.
  if (h[0] === "ROUND" && finite(h[1]) && h[1] > 0) return capsule(center, center, h[1] / 2 + allowance);
  if (h[0] === "SLOT" && finite(h[1]) && finite(h[2]) && h[1] > 0 && h[2] > 0)
    return capsule(center, center, Math.max(h[1], h[2]) / 2 + allowance);
  throw new Error("Unsupported drill shape: " + h[0]);
}
export function boundsNear(a, b, gap = 0) {
  return a[0] <= b[2] + gap && a[2] >= b[0] - gap && a[1] <= b[3] + gap && a[3] >= b[1] - gap;
}
export function segmentBounds(a, b, pad = 0) {
  return [Math.min(a[0], b[0]) - pad, Math.min(a[1], b[1]) - pad,
    Math.max(a[0], b[0]) + pad, Math.max(a[1], b[1]) + pad];
}
