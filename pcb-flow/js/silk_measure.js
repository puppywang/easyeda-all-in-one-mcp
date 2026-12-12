async () => {
  // Read only. silk_placer swaps width and height for quarter turns.
  const out = [];
  for (const kind of ['attr', 'string']) {
    const attr = kind === 'attr';
    const api = attr ? r.pcb_PrimitiveAttribute : r.pcb_PrimitiveString;
    for (const t of await api.getAll()) {
      if (attr ? t.key !== 'Designator' || !t.valueVisible : ![3, 4].includes(t.layer)) continue;
      const id = t.primitiveId;
      const c = await api.get(id);
      const bb = await r.pcb_Primitive.getPrimitivesBBox([id]);
      if (![c.x, c.y, c.rotation, bb.minX, bb.minY, bb.maxX, bb.maxY].every(Number.isFinite))
        throw new Error('Incomplete silk geometry for ' + id);
      out.push({ kind, id, owner: c.parentPrimitiveId, text: attr ? c.value : c.text,
        x: c.x, y: c.y, rotation: c.rotation, layer: c.layer, mirror: c.mirror, align: c.alignMode, bb });
    }
  }
  return { labels: out };
}
