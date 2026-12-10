async (a) => {
  // normalise every designator + free silk label (top layer) to rotation 0, then measure real text extents
  const A = (await r.pcb_PrimitiveAttribute.getAll()).filter(t => t.key === 'Designator' && t.valueVisible);
  const S = (await r.pcb_PrimitiveString.getAll()).filter(s => s.layer === 3 || s.layer === 4);
  const out = [];
  for (const t of A) {
    await r.pcb_PrimitiveAttribute.modify(t.primitiveId, { rotation: 0 });
    const c = await r.pcb_PrimitiveAttribute.get(t.primitiveId);
    const bb = await r.pcb_Primitive.getPrimitivesBBox([t.primitiveId]);
    out.push({ kind: 'attr', id: t.primitiveId, owner: t.parentPrimitiveId, text: t.value, x: c.x, y: c.y, align: c.alignMode, bb });
  }
  for (const s of S) {
    await r.pcb_PrimitiveString.modify(s.primitiveId, { rotation: 0 });
    const c = await r.pcb_PrimitiveString.get(s.primitiveId);
    const bb = await r.pcb_Primitive.getPrimitivesBBox([s.primitiveId]);
    out.push({ kind: 'string', id: s.primitiveId, text: s.text, layer: s.layer, x: c.x, y: c.y, align: c.alignMode, bb });
  }
  return { labels: out };
}
