async (a) => {
  const L = await r.pcb_PrimitiveLine.getAll();
  const A = await r.pcb_PrimitiveArc.getAll();
  const V = await r.pcb_PrimitiveVia.getAll();
  // Arc sweep in degrees, > 0 = counter-clockwise (y up), as in the editor's ARC records. A missing
  // sweep is an error: dropping or straightening an arc would misreport connectivity and lengths.
  const arcs = A.map(x => {
    if (!Number.isFinite(x.arcAngle)) throw new Error(`Arc ${x.primitiveId} has no numeric arcAngle; keys: ${Object.keys(x).join(",")}`);
    return [x.net, x.layer, x.startX, x.startY, x.endX, x.endY, x.arcAngle, x.lineWidth];
  });
  return {
    viaCreate: String(Object.getPrototypeOf(r.pcb_PrimitiveVia).create).slice(0, 400),
    lines: L.map(l => [l.net, l.layer, l.startX, l.startY, l.endX, l.endY, l.lineWidth]),
    arcs,
    vias: V.map(v => [v.net, v.x, v.y, v.diameter, v.holeDiameter])
  };
}
