async ({ plan, labels, expected }) => {
  const guard = async () => {
    const doc = await r.dmt_SelectControl.getCurrentDocumentInfo();
    if (doc?.documentType !== 3 || doc.uuid !== expected.documentUuid || doc.parentProjectUuid !== expected.projectUuid)
      throw new Error('Active PCB changed');
  };
  const matches = (c, state) => c && Object.entries(state).every(([k, v]) =>
    typeof v === 'number' ? Number.isFinite(c[k]) && Math.abs(c[k] - v) < 0.001 : c[k] === v);
  const original = new Map(labels.map(l => [l.id, l]));
  const moves = [];
  await guard();
  for (const p of plan) {
    const l = original.get(p.id);
    if (p.failed || !l || p.kind !== l.kind || p.text !== l.text || ![p.x, p.y].every(Number.isFinite))
      throw new Error('Invalid or incomplete silk plan for ' + p.id);
    original.delete(p.id);
    const attr = p.kind === 'attr';
    const api = attr ? r.pcb_PrimitiveAttribute : r.pcb_PrimitiveString;
    const before = { x: l.x, y: l.y, rotation: l.rotation };
    const after = { x: p.x, y: p.y, rotation: 0 };
    if (!attr) {
      if (typeof l.mirror !== 'boolean') throw new Error('Unknown mirror state for ' + p.id);
      Object.assign(before, { layer: l.layer, mirror: l.mirror });
      Object.assign(after, { layer: p.layer, mirror: p.mirror });
    }
    const c = await api.get(p.id);
    if (!matches(c, before) || (attr ? c.value : c.text) !== p.text) throw new Error('Silk changed for ' + p.id);
    moves.push({ api, p, before, after });
  }
  const touched = [], result = [];
  try {
    for (const move of moves) {
      const { api, p, after } = move;
      await guard();
      touched.push(move); // a rejected call may already have modified the primitive
      const ok = await api.modify(p.id, after);
      if (ok === false || !matches(await api.get(p.id), after)) throw new Error('Silk write failed for ' + p.id);
      const b = await r.pcb_Primitive.getPrimitivesBBox([p.id]);
      const actual = [b.minX, b.minY, b.maxX, b.maxY];
      if (actual.some((v, i) => !Number.isFinite(v) || Math.abs(v - p.box[i]) > 1))
        throw new Error('Unexpected silk extent for ' + p.id);
      result.push([p.text, p.layer, ...actual.map(Math.round)]);
    }
    await guard();
    return result;
  } catch (error) {
    const uncertain = [];
    for (const { api, p, before } of touched.reverse()) {
      try {
        await guard();
        await api.modify(p.id, before);
        if (!matches(await api.get(p.id), before)) uncertain.push(p.id);
      } catch { uncertain.push(p.id); }
    }
    throw new Error(String(error) + (uncertain.length
      ? '. Restoration unconfirmed for ' + uncertain.join(', ') : '. Original silk positions and rotations verified.'));
  }
}
