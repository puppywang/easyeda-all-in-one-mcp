// A relative improvement can still exceed a planar length-difference budget.
// Keep the relative decision and the all-seed screen separate and explicit.
function pairBudget(row, expected) {
  const incomplete = { status: "incomplete", checkedPairs: 0, observedOnly: 0, overSeeds: [] };
  if (!row.mean || !expected || row.seeds.length !== expected) return incomplete;
  const overSeeds = [];
  let signature, checkedPairs, observedOnly;
  for (const [i, seed] of row.seeds.entries()) {
    if (!seed.ok || seed.seed !== i + 1 || !Array.isArray(seed.pairCopper)) return incomplete;
    const keys = new Set(), shape = [];
    let over = false;
    checkedPairs = observedOnly = 0;
    for (const { p, n, padsP, padsN, deltaMm, budgetMm } of seed.pairCopper) {
      const key = JSON.stringify([p, n]);
      if (!p || !n || keys.has(key) || ![padsP, padsN].every(v => Number.isInteger(v) && v >= 0)
          || ![deltaMm, budgetMm].every(v => Number.isFinite(v) && v >= 0)) return incomplete;
      keys.add(key);
      shape.push(JSON.stringify([p, n, padsP, padsN, budgetMm]));
      if (padsP !== padsN || padsP < 2) {
        observedOnly++;
        continue;
      }
      checkedPairs++;
      if (deltaMm > budgetMm) over = true;
    }
    const current = JSON.stringify(shape.sort());
    if (signature != null && signature !== current) return incomplete;
    signature = current;
    if (over) overSeeds.push(seed.seed);
  }
  const status = !checkedPairs ? "not_applicable" : overSeeds.length ? "over" : "within";
  return { status, checkedPairs, observedOnly, overSeeds };
}

export function reportPairBudgets(review) {
  const rows = review.rows.map(row => ({ ...row, pairBudget: pairBudget(row, review.expectedSeeds) }));
  const { winner, winner_small, rows: decisions } = review.decision;
  const better = new Set(decisions.filter(r => r.verdict === "better").map(r => r.id));
  const withinPairBudget = rows.filter(r => better.has(r.id) && r.pairBudget.status === "within").map(r => r.id);
  const notes = [];
  const retained = rows.filter(r => r.retainedPairs);
  if (retained.length) {
    const sources = retained.map(r => r.id + " 取第 " + r.retainedPairs.seed + " 轮");
    notes.push("**保留走线的复测**　" + sources.join("，") + "。本次复用已选差分线对，其他网络重新布线。"
      + "请结合原始自由布线结果判断稳定性。");
  }
  for (const { id, pairBudget: b } of rows) {
    if (id !== winner && id !== winner_small) continue;
    if (b.status === "over") {
      notes.push("**注意**　" + id + " 相对原布局有所改善，第 " + b.overSeeds.join("、")
        + " 轮仍有差分对平面铜长差超过预算。请先查看 pairsOverBudget。");
    } else if (b.status === "incomplete") {
      notes.push("**注意**　" + id + " 的差分走线证据不完整或各轮不一致，无法确认预算。");
    }
  }
  const summary = notes.length ? notes.join("\n\n") + "\n\n" + review.summary : review.summary;
  return { ...review, summary, rows, withinPairBudget };
}
