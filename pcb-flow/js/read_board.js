async (a) => {
  const C = r.pcb_PrimitiveComponent;
  const comps = await C.getAll();
  const out = [];
  for (const c of comps) {
    const pins = await C.getAllPinsByPrimitiveId(c.primitiveId);
    const bb = (await r.pcb_Primitive.getPrimitivesBBox([c.primitiveId]));
    out.push({ id: c.primitiveId, des: c.designator, fp: c.footprint?.name, layer: c.layer, x: c.x, y: c.y, rot: c.rotation,
      bbox: bb, pins: pins.map(p => ({ n: p.padNumber, net: p.net, x: p.x, y: p.y })) });
  }
  return { comps: out };
}
