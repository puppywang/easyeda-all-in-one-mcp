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
  // 2) move components (resolve live ID by designator fallback in case sch_update_to_pcb rotated primitiveIds)
  const C = r.pcb_PrimitiveComponent;
  const liveComps = (await C.getAll()) || [];
  const byDes = new Map();
  const liveIds = new Set();
  for (const lc of liveComps) {
    const id = lc?.getState_PrimitiveId?.() ?? lc?.primitiveId;
    const des = lc?.getState_Designator?.() ?? lc?.designator;
    if (id) {
      liveIds.add(id);
      if (des) byDes.set(des, id);
    }
  }
  const moved = [];
  for (const [des, p] of Object.entries(a.place)) {
    const id = byDes.get(des) || (liveIds.has(p.id) ? p.id : null);
    if (!id) {
      moved.push([des, 'MISSING_ON_PCB']);
      continue;
    }
    await C.modify(id, { x: p.x, y: p.y, rotation: p.rot });
    const c = await C.get(id);
    if (!c) {
      moved.push([des, 'GET_NULL', id]);
      continue;
    }
    if (Math.abs(c.x - p.x) > 0.01 || Math.abs(c.y - p.y) > 0.01 || ((c.rotation - p.rot) % 360 + 360) % 360 !== 0) moved.push([des, 'MISMATCH', c.x, c.y, c.rotation]);
  }
  return { wiped, mismatches: moved };
}
