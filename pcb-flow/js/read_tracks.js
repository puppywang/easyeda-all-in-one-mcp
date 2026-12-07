async (a) => {
  const L = await r.pcb_PrimitiveLine.getAll();
  const V = await r.pcb_PrimitiveVia.getAll();
  return {
    viaCreate: String(Object.getPrototypeOf(r.pcb_PrimitiveVia).create).slice(0, 400),
    lines: L.map(l => [l.net, l.layer, l.startX, l.startY, l.endX, l.endY, l.lineWidth]),
    vias: V.map(v => [v.net, v.x, v.y, v.diameter, v.holeDiameter])
  };
}
