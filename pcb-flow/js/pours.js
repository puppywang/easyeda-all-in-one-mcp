async (a) => {
  // Explicit bounds remain absolute editor coordinates; default bounds follow the existing board centre.
  const hx = a.half_x ?? a.half, hy = a.half_y ?? a.half;
  const cx = a.center_x ?? 0, cy = a.center_y ?? 0, H = hy + 40;
  const plans = (a.pours || []).map(p => ({
    ...p, layers: p.layers || [1, 2],
    x0: p.x0 ?? cx - hx, x1: p.x1 ?? cx + hx,
    y0: p.y0 ?? cy - H, y1: p.y1 ?? cy + H,
  }));
  for (const p of plans) {
    if (typeof p.net !== "string" || !p.net || [p.x0, p.x1, p.y0, p.y1].some(v => !Number.isFinite(v)) ||
        p.x0 >= p.x1 || p.y0 >= p.y1) throw new Error("Invalid pour bounds; existing pours were not deleted.");
  }
  const assertTarget = async () => {
    if (!a.expected) return;
    const doc = await r.dmt_SelectControl.getCurrentDocumentInfo();
    if (doc?.documentType !== 3 || doc.parentProjectUuid !== a.expected.projectUuid || doc.uuid !== a.expected.documentUuid) {
      throw new Error("Active PCB changed; stopped updating pours.");
    }
  };
  await assertTarget();
  const old = await r.pcb_PrimitivePour.getAllPrimitiveId();
  await assertTarget();
  if (old.length) await r.pcb_PrimitivePour.delete(old);
  const made = [];
  for (const p of plans) {
    const poly = r.pcb_MathPolygon.createPolygon(['R', p.x0, p.y1, p.x1 - p.x0, p.y1 - p.y0, 0, 0]);
    for (const layer of p.layers) {
      await assertTarget();
      const o = await r.pcb_PrimitivePour.create(p.net, layer, poly, 'solid', false, `${p.net}_L${layer}`);
      made.push([p.net, layer, o?.primitiveId || o?.getState_PrimitiveId?.()]);
    }
  }
  return { made };
}
