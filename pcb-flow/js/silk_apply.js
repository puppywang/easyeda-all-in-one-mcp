async (a) => {
  const res = [];
  for (const p of a.plan) {
    if (p.failed) { res.push([p.text, 'skipped']); continue; }
    if (p.kind === 'attr') await r.pcb_PrimitiveAttribute.modify(p.id, { x: p.x, y: p.y, rotation: 0 });
    else await r.pcb_PrimitiveString.modify(p.id, { x: p.x, y: p.y, rotation: 0, layer: p.layer, mirror: p.mirror });
    const bb = await r.pcb_Primitive.getPrimitivesBBox([p.id]);
    res.push([p.text, p.layer, Math.round(bb.minX), Math.round(bb.minY), Math.round(bb.maxX), Math.round(bb.maxY)]);
  }
  return res;
}
