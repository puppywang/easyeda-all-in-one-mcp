async (a) => {
  // 1) wipe routing + pours so the new placement starts clean (preserve Layer 11 Board Outline!)
  const wiped = {};
  for (const ns of ['pcb_PrimitiveLine', 'pcb_PrimitiveArc', 'pcb_PrimitiveVia', 'pcb_PrimitivePour']) {
    if (ns === 'pcb_PrimitiveLine' || ns === 'pcb_PrimitiveArc') {
      const all = (await r[ns].getAll()) || [];
      const ids = all
        .filter(p => p && (p.getState_Layer?.() ?? p.layerId ?? p.layer) !== 11)
        .map(p => p.getState_PrimitiveId?.() ?? p.primitiveId)
        .filter(Boolean);
      if (ids.length) await r[ns].delete(ids);
      wiped[ns] = ids.length;
    } else {
      const ids = await r[ns].getAllPrimitiveId();
      if (ids.length) await r[ns].delete(ids);
      wiped[ns] = ids.length;
    }
  }
  // 2) move components (modify keeps supplierId etc.)
  const C = r.pcb_PrimitiveComponent;
  const moved = [];
  for (const [des, p] of Object.entries(a.place)) {
    await C.modify(p.id, { x: p.x, y: p.y, rotation: p.rot });
    const c = await C.get(p.id);
    if (Math.abs(c.x - p.x) > 0.01 || Math.abs(c.y - p.y) > 0.01 || ((c.rotation - p.rot) % 360 + 360) % 360 !== 0) moved.push([des, 'MISMATCH', c.x, c.y, c.rotation]);
  }
  return { wiped, mismatches: moved };
}
