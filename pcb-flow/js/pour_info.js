async (a) => {
  const pours = await r.pcb_PrimitivePour.getAll();
  const poured = await r.pcb_PrimitivePoured.getAll();
  return { pours: pours.map(p => [p.primitiveId, p.net, p.layer, p.pourName, JSON.stringify(p.complexPolygon).slice(0, 90)]),
           poured: poured.map(p => ({ id: p.primitiveId, keys: Object.keys(p).join(','), parent: p.pourPrimitiveId, layer: p.layer, net: p.net, nFills: (p.pourFills || []).length })) };
}
