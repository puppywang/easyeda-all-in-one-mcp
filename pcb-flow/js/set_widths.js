async (a) => {
  // SES import keeps reshaping tracks for a moment (merges/replaces segments): wait until the count is stable,
  // then fix widths, re-checking until every track matches its net rule.
  const L = r.pcb_PrimitiveLine;
  const sleep = (ms) => new Promise((z) => setTimeout(z, ms));
  let prev = -1;
  for (let i = 0; i < 20; i++) {
    const n = (await L.getAllPrimitiveId()).length;
    if (n === prev) break;
    prev = n;
    await sleep(500);
  }
  const want = (l) => (a.rules[l.net] || a.rules.default).width;
  const errors = [];
  for (let pass = 0; pass < 4; pass++) {
    const wrong = (await L.getAll()).filter((l) => Math.abs(l.lineWidth - want(l)) > 0.01);
    if (!wrong.length) break;
    errors.length = 0;
    for (const l of wrong) {
      try { await L.modify(l.primitiveId, { lineWidth: want(l) }); } catch (e) { errors.push(`${l.primitiveId}: ${e.message}`); }
    }
    await sleep(400);
  }
  const out = {};
  for (const l of await L.getAll()) out[l.lineWidth] = (out[l.lineWidth] || 0) + 1;
  return { widths: out, errors: errors.slice(0, 5) };
}
