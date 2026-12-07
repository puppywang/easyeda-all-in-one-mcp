async (a) => {
  // a.pours: [{net, x0?, x1?, y0?, y1?, layers?}] in board coords (mil); layers defaults to [1, 2]
  const old = await r.pcb_PrimitivePour.getAllPrimitiveId();
  if (old.length) await r.pcb_PrimitivePour.delete(old);
  const hx = a.half_x ?? a.half;
  const hy = a.half_y ?? a.half;
  const H = hy + 40, made = [];
  for (const p of a.pours) {
    const layers = p.layers || [1, 2];
    const x0 = p.x0 ?? -hx, x1 = p.x1 ?? hx;
    const y0 = p.y0 ?? -H, y1 = p.y1 ?? H;
    const poly = r.pcb_MathPolygon.createPolygon(['R', x0, y1, x1 - x0, y1 - y0, 0, 0]);
    for (const layer of layers) {
      const o = await r.pcb_PrimitivePour.create(p.net, layer, poly, 'solid', false, `${p.net}_L${layer}`);
      made.push([p.net, layer, o?.primitiveId || o?.getState_PrimitiveId?.()]);
    }
  }
  return { made };
}
