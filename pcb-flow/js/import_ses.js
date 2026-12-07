async (a) => {
  const f = new File([a.ses], 'freerouting.ses', { type: 'text/plain' });
  const res = await r.pcb_Document.importAutoRouteSesFile(f);
  const lines = await r.pcb_PrimitiveLine.getAll();
  const vias = await r.pcb_PrimitiveVia.getAllPrimitiveId();
  const arcs = await r.pcb_PrimitiveArc.getAllPrimitiveId();
  return { res, lines: lines.length, arcs: arcs.length, vias: vias.length,
    widths: lines.reduce((m, l) => (m[l.lineWidth] = (m[l.lineWidth] || 0) + 1, m), {}) };
}
