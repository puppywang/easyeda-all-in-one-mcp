async (a) => {
  if (typeof a.ses !== "string" || !/^\s*\(session\b/i.test(a.ses) || !/\(routes\b/.test(a.ses)) {
    throw new Error("Invalid SES; no PCB copper was removed.");
  }
  if (!a.expected?.projectUuid || !a.expected?.documentUuid ||
      a.expected?.fingerprint?.strategy !== pcbSourceHashStrategy ||
      !/^[a-f0-9]{64}$/.test(a.expected.fingerprint.sha256 || "")) {
    throw new Error("A PCB snapshot with the current versioned design fingerprint and identity is required before importing routing.");
  }
  const assertTarget = async () => {
    const doc = await r.dmt_SelectControl.getCurrentDocumentInfo();
    if (doc?.documentType !== 3 || doc.parentProjectUuid !== a.expected.projectUuid || doc.uuid !== a.expected.documentUuid) {
      throw new Error("Active PCB changed; stopped importing routing.");
    }
  };
  await assertTarget();
  let source = await r.sys_FileManager.getDocumentSource();
  if (source && typeof source.text === "function") source = await source.text();
  if (typeof source !== "string") throw new Error("Cannot verify current PCB source; no copper was removed.");
  const normalized = normalizePcbSource(source, a.expected.documentUuid);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalized));
  const hash = [...new Uint8Array(digest)].map(v => v.toString(16).padStart(2, "0")).join("");
  if (hash !== a.expected.fingerprint.sha256) throw new Error("PCB content changed after routing was exported; no copper was removed.");
  await assertTarget();

  // DSN preparation strips wiring, so a successful SES replaces existing copper, preserving pours and outline.
  const cleared = { lines: 0, arcs: 0, vias: 0 };
  if (a.clear !== false) {
    const copper = (l) => l === 1 || l === 2 || (l >= 15 && l <= 46);
    for (const [ns, key] of [['pcb_PrimitiveLine', 'lines'], ['pcb_PrimitiveArc', 'arcs']]) {
      const all = (await r[ns].getAll()) || [];
      const ids = all.filter(p => p && copper(p.getState_Layer?.() ?? p.layerId ?? p.layer))
        .map(p => p.getState_PrimitiveId?.() ?? p.primitiveId).filter(Boolean);
      await assertTarget();
      if (ids.length) await r[ns].delete(ids);
      cleared[key] = ids.length;
    }
    const vias = await r.pcb_PrimitiveVia.getAllPrimitiveId();
    await assertTarget();
    if (vias.length) await r.pcb_PrimitiveVia.delete(vias);
    cleared.vias = vias.length;
  }
  await assertTarget();
  const f = new File([a.ses], 'freerouting.ses', { type: 'text/plain' });
  const res = await r.pcb_Document.importAutoRouteSesFile(f);
  if (res === false) throw new Error("Editor refused SES import. Restore from the reported PCB source backup before retrying.");
  await assertTarget();
  const lines = await r.pcb_PrimitiveLine.getAll();
  const vias = await r.pcb_PrimitiveVia.getAllPrimitiveId();
  const arcs = await r.pcb_PrimitiveArc.getAllPrimitiveId();
  return { res, cleared: a.clear !== false ? cleared : 'kept (keepExisting)', lines: lines.length, arcs: arcs.length, vias: vias.length,
    widths: lines.reduce((m, l) => (m[l.lineWidth] = (m[l.lineWidth] || 0) + 1, m), {}) };
}
