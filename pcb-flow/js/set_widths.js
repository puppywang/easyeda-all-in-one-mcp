async (a) => {
  const assertTarget = async () => {
    if (!a.expected) return;
    const doc = await r.dmt_SelectControl.getCurrentDocumentInfo();
    if (doc?.documentType !== 3 || doc.parentProjectUuid !== a.expected.projectUuid || doc.uuid !== a.expected.documentUuid) {
      throw new Error("Active PCB changed; stopped restoring trace widths.");
    }
  };
  await assertTarget();
  // Native SES import can briefly merge segments. Only copper traces are eligible for width restoration.
  const L = r.pcb_PrimitiveLine;
  const copper = (l) => { const id = l.getState_Layer?.() ?? l.layerId ?? l.layer; return id === 1 || id === 2 || (id >= 15 && id <= 46); };
  const sleep = (ms) => new Promise((z) => setTimeout(z, ms));
  const rules = a.rules || {};
  const pairWidths = {};
  for (const pair of a.diffPairs || []) {
    if (pair.width_mil == null) continue;
    for (const net of [pair.p, pair.n]) if (net && !Object.hasOwn(rules, net)) pairWidths[net] = pair.width_mil;
  }
  // Keep exactly the same precedence as dsn_prep.py: explicit net rule, differential pair width, default.
  const want = (l) => Object.hasOwn(rules, l.net) ? rules[l.net]?.width : (pairWidths[l.net] ?? rules.default?.width);
  let prev = -1;
  for (let i = 0; i < 20; i++) {
    await assertTarget();
    const n = (await L.getAllPrimitiveId()).length;
    if (n === prev) break;
    prev = n;
    await sleep(500);
  }
  const errors = [];
  for (let pass = 0; pass < 4; pass++) {
    await assertTarget();
    const wrong = (await L.getAll()).filter(l => copper(l) && Number.isFinite(want(l)) && Math.abs(l.lineWidth - want(l)) > 0.01);
    if (!wrong.length) break;
    errors.length = 0;
    for (const l of wrong) {
      await assertTarget();
      try { await L.modify(l.primitiveId, { lineWidth: want(l) }); } catch (e) { errors.push(`${l.primitiveId}: ${e.message}`); }
    }
    await sleep(400);
  }
  const out = {};
  await assertTarget();
  for (const l of await L.getAll()) if (copper(l)) out[l.lineWidth] = (out[l.lineWidth] || 0) + 1;
  return { widths: out, errors: errors.slice(0, 5) };
}
