async (a) => {
  // The DSN sent to the router has its (wiring) stripped (dsn_prep.py), so the SES holds the complete routing.
  // Importing it on top of old tracks stacks copper, so by default the old routing is removed first:
  // tracks and arcs on copper layers (Top 1, Bottom 2, Inner1-32 = 15..46) and all vias. Board outline, silkscreen
  // and the other non-copper layers are left alone, and so are pours (pcb_flow_pours / rebuild_pours refill them).
  const cleared = { lines: 0, arcs: 0, vias: 0 };
  if (a.clear !== false) {
    const copper = (l) => l === 1 || l === 2 || (l >= 15 && l <= 46);
    for (const [ns, key] of [['pcb_PrimitiveLine', 'lines'], ['pcb_PrimitiveArc', 'arcs']]) {
      const all = (await r[ns].getAll()) || [];
      const ids = all
        .filter(p => p && copper(p.getState_Layer?.() ?? p.layerId ?? p.layer))
        .map(p => p.getState_PrimitiveId?.() ?? p.primitiveId)
        .filter(Boolean);
      if (ids.length) await r[ns].delete(ids);
      cleared[key] = ids.length;
    }
    const vias = await r.pcb_PrimitiveVia.getAllPrimitiveId();
    if (vias.length) await r.pcb_PrimitiveVia.delete(vias);
    cleared.vias = vias.length;
  }
  const f = new File([a.ses], 'freerouting.ses', { type: 'text/plain' });
  const res = await r.pcb_Document.importAutoRouteSesFile(f);
  const lines = await r.pcb_PrimitiveLine.getAll();
  const vias = await r.pcb_PrimitiveVia.getAllPrimitiveId();
  const arcs = await r.pcb_PrimitiveArc.getAllPrimitiveId();
  // lines / arcs / vias: totals on the board after the import (with clear on, that is the imported routing
  // plus any non-copper lines such as the outline)
  return { res, cleared: a.clear !== false ? cleared : 'kept (keepExisting)', lines: lines.length, arcs: arcs.length, vias: vias.length,
    widths: lines.reduce((m, l) => (m[l.lineWidth] = (m[l.lineWidth] || 0) + 1, m), {}) };
}
