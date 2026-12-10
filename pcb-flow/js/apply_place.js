async (a) => {
  // Remove routing and pours using the same source-backed guard as SES import.
  const guarded = await guardPcbSource(r, a.expected);
  const removed = await clearPcbRouting(r, { ...guarded, expected: a.expected, removePours: true });
  const wiped = Object.fromEntries([
    ['pcb_PrimitiveLine', 'lines'], ['pcb_PrimitiveArc', 'arcs'], ['pcb_PrimitiveVia', 'vias'],
    ['pcb_PrimitiveFill', 'fills'], ['pcb_PrimitivePolyline', 'polylines'], ['pcb_PrimitivePour', 'pours'],
  ].map(([namespace, kind]) => [namespace, removed.cleared[kind]]));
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
    await guarded.assertTarget();
    await C.modify(id, { x: p.x, y: p.y, rotation: p.rot });
    const c = await C.get(id);
    if (!c) {
      moved.push([des, 'GET_NULL', id]);
      continue;
    }
    if (Math.abs(c.x - p.x) > 0.01 || Math.abs(c.y - p.y) > 0.01 || ((c.rotation - p.rot) % 360 + 360) % 360 !== 0) moved.push([des, 'MISMATCH', c.x, c.y, c.rotation]);
  }
  await guarded.assertTarget();
  return { wiped, clearVerification: removed.verification, mismatches: moved };
}
