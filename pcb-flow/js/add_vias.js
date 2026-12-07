async (a) => {
  const out = [];
  for (const v of a.vias) {
    const o = await r.pcb_PrimitiveVia.create(v.net, v.x, v.y, v.hole, v.dia);
    const id = o.getState_PrimitiveId ? o.getState_PrimitiveId() : o.primitiveId;
    const g = await r.pcb_PrimitiveVia.get(id);
    out.push([g.net, g.x, g.y, g.holeDiameter, g.diameter]);
  }
  return out;
}
