async (a) => {
  if (typeof a.ses !== "string" || !/^\s*\(session\b/i.test(a.ses) || !/\(routes\b/.test(a.ses)) {
    throw new Error("Invalid SES; no PCB copper was removed.");
  }
  await verifySesImportProof(a.ses, a.routingProof);
  const guarded = await guardPcbSource(r, a.expected);
  // Replace free routing copper; keep pour definitions, Regions, footprints and the outline.
  const removed = a.clear === false ? null : await clearPcbRouting(r, {
    ...guarded, expected: a.expected,
  });
  await guarded.assertTarget();
  const f = new File([a.ses], 'freerouting.ses', { type: 'text/plain' });
  const res = await r.pcb_Document.importAutoRouteSesFile(f);
  if (res === false) throw new Error("Editor refused SES import. Restore from the reported PCB source backup before retrying.");
  await guarded.assertTarget();
  const lines = await r.pcb_PrimitiveLine.getAll();
  const vias = await r.pcb_PrimitiveVia.getAllPrimitiveId();
  const arcs = await r.pcb_PrimitiveArc.getAllPrimitiveId();
  return { res, cleared: removed ? removed.cleared : 'kept (keepExisting)',
    ...(removed ? { clearVerification: removed.verification } : {}),
    lines: lines.length, arcs: arcs.length, vias: vias.length,
    widths: lines.reduce((m, l) => (m[l.lineWidth] = (m[l.lineWidth] || 0) + 1, m), {}) };
}
