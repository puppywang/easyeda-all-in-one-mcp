// "Can it be made" and "is it free" are different questions. DRC and the fab limits answer the first; this module
// answers the second for JLCPCB free prototyping, and stops rule changes that would quietly buy a charged process.
// The numbers live in jlc-free-tier.json with their sources and the date they were last checked.
import { readFileSync } from "node:fs";

export const FREE_TIER = JSON.parse(readFileSync(new URL("./jlc-free-tier.json", import.meta.url), "utf8"));
const EPS_MM = 0.001;   // editor rules store 0.30 mm as 0.2999994
const SIZE_EPS_MM = 0.02;
const r3 = (n) => Math.round(n * 1000) / 1000;
const freeHole = FREE_TIER.limits.holeMm.min, freeOuter = FREE_TIER.limits.viaOuterMm.min;

// ---- Self-contained: also serialized into the editor page.

// Smallest via the DRC configuration allows, in mm. null = no via size rule in this object.
export function viaMinimaMm(native) {
  const config = native?.config || native;
  const rows = Object.values(config?.Physics?.["Via Size"] || {}).filter((x) => x?.form);
  if (!rows.length) return null;
  const read = (key) => Math.min(...rows.map((x) => {
    const f = x.unit === "mm" ? 1 : x.unit === "mil" ? 0.0254 : NaN, v = x.form[key] * f;
    if (!Number.isFinite(v)) throw new Error("Unreadable via size rule: " + key + " " + x.form[key] + " " + x.unit);
    return v;
  }));
  return { holeMm: read("viaInnerdiameterMin"), outerMm: read("viaOuterdiameterMin") };
}

// Validate every row before tightening any minimum or default. This function
// also runs inside the editor, so all parameters are in mm and self-contained.
export function raiseViaRules(native, holeMm, outerMm, allowanceMm = 0) {
  const config = native?.config || native;
  const rows = Object.values(config?.Physics?.["Via Size"] || {}).filter((x) => x?.form);
  if (!rows.length) throw new Error("Via size rule not found in the DRC configuration");
  const edits = [];
  for (const x of rows) {
    const f = x.unit === "mm" ? 1 : x.unit === "mil" ? 0.0254 : NaN;
    if (!Number.isFinite(f)) throw new Error("Unsupported via size rule unit: " + x.unit);
    for (const kind of ["Min", "Default"]) {
      const pair = {};
      for (const [side, mm] of [["Inner", holeMm], ["Outer", outerMm]]) {
        const max = x.form["via" + side + "diameterMax"];
        if (!Number.isFinite(max) || max * f + 1e-9 < mm)
          throw new Error("Via size rule maximum is below the free line or the requested minimum, or is unreadable");
        const key = "via" + side + "diameter" + kind;
        if (!Number.isFinite(x.form[key])) throw new Error("Unreadable via size rule: " + key);
        pair[side] = x.form[key] * f;
        if (pair[side] < mm - 0.001) {
          pair[side] = mm;
          edits.push([x.form, key, mm / f]);
        }
      }
      if (allowanceMm && pair.Outer - pair.Inner < allowanceMm - 0.001)
        throw new Error("Requested via rule does not preserve the prototype outer-minus-hole allowance for " + kind);
    }
  }
  for (const [form, key, value] of edits) form[key] = value;
  return edits.length;
}

// Read what decides the price from the active PCB. Read-only. A part that cannot be read is reported, never guessed.
export async function readFabFacts(r, viaMinima) {
  const doc = await r.dmt_SelectControl.getCurrentDocumentInfo();
  if (doc?.documentType !== 3) throw new Error("No active PCB document");
  const errors = {}, facts = { pcbUuid: doc.uuid, errors };
  const part = async (name, fn) => { try { facts[name] = await fn(); } catch (e) { errors[name] = e?.message || String(e); } };
  const list = (v, what) => { if (!Array.isArray(v)) throw new Error(what + " were not returned"); return v; };
  const get = (p, name) => p["getState_" + name[0].toUpperCase() + name.slice(1)]?.() ?? p[name];
  const mm = (mil, what) => {
    if (!Number.isFinite(mil) || mil <= 0) throw new Error("Unreadable " + what + ": " + mil);
    return mil * 0.0254;
  };
  await part("copperLayers", async () => {
    const n = await r.pcb_Layer.getTheNumberOfCopperLayers();
    if (!Number.isInteger(n) || n < 1) throw new Error("Unreadable layer count: " + n);
    return n;
  });
  await part("boardMm", async () => {
    const ids = []; let stroke = 0;
    for (const ns of ["pcb_PrimitiveLine", "pcb_PrimitivePolyline", "pcb_PrimitiveArc"]) {
      for (const p of list(await r[ns].getAll(), ns)) if (get(p, "layer") === 11) {
        ids.push(get(p, "primitiveId")); stroke = Math.max(stroke, Number(get(p, "lineWidth")) || 0);
      }
    }
    if (!ids.length) throw new Error("No board outline on layer 11");
    const b = await r.pcb_Primitive.getPrimitivesBBox(ids); // includes the stroke
    return { width: mm(b.maxX - b.minX - stroke, "board width"), height: mm(b.maxY - b.minY - stroke, "board height") };
  });
  await part("vias", async () => {
    const sizes = new Map();
    for (const v of list(await r.pcb_PrimitiveVia.getAll(), "vias")) {
      const holeMm = mm(get(v, "holeDiameter"), "via hole"), outerMm = mm(get(v, "diameter"), "via diameter");
      const key = holeMm.toFixed(3) + "/" + outerMm.toFixed(3), row = sizes.get(key) || { holeMm, outerMm, count: 0 };
      row.count++; sizes.set(key, row);
    }
    return [...sizes.values()];
  });
  await part("padHoles", async () => {
    const seen = new Set(), sizes = new Map();
    const add = (p) => {
      const hole = get(p, "hole"), id = get(p, "primitiveId");
      if (!hole || (id && seen.has(id))) return;
      if (id) seen.add(id);
      const holeMm = mm(hole[0] === "SLOT" ? Math.min(hole[1], hole[2]) : hole[1], "pad hole");
      const key = holeMm.toFixed(3), row = sizes.get(key) || { holeMm, count: 0 };
      row.count++; sizes.set(key, row);
    };
    list(await r.pcb_PrimitivePad.getAll(), "pads").forEach(add);
    for (const c of list(await r.pcb_PrimitiveComponent.getAll(), "components"))
      list(await r.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(get(c, "primitiveId")), "component pads").forEach(add);
    return [...sizes.values()];
  });
  await part("viaRule", async () => {
    const v = viaMinima(await r.pcb_Drc.getCurrentRuleConfiguration());
    if (!v) throw new Error("No via size rule");
    return v;
  });
  return facts;
}

// ---- Server side.

export async function fabFacts(evaluate) {
  const v = await evaluate(`async () => {
    const r = window._EXTAPI_ROOT_;
    if (!r) return { __error: "no _EXTAPI_ROOT_" };
    try { return { __ok: true, result: await (${readFabFacts})(r, ${viaMinimaMm}) }; }
    catch (e) { return { __error: e?.message || String(e) }; }
  }`);
  if (!v || v.__error) throw new Error(v?.__error || "Empty result from the editor");
  return v.result;
}

export const FREE_FIRST = {
  tryFirst: [
    "Keep the via rule. Escape outer BGA rows on the top layer with tracks no narrower than the DRC minimum",
    "Move parts, or move vias out from under the BGA, then route again; also try more seeds / passes and automatic_neckdown",
    "Narrow individual pads only after checking the solder joint, and report the remaining clearance",
  ],
  thenAskTheUser: [
    "pay for smaller holes",
    "6 layers, if the design really needs them (still inside the free range, with its own coupon and rules)",
    "accept a different compromise: board size, part choice, dropped nets",
  ],
  rule: `Do not allow holes below ${freeHole} mm to finish routing without the user's explicit agreement. Free never outranks reliability: list what each option costs`,
};

const belowFree = (v) => v.holeMm < freeHole - EPS_MM || v.outerMm < freeOuter - EPS_MM;
const dim = (n) => Number.isFinite(n) ? r3(n) : "(unchanged)";
const size = (v) => `${dim(v.holeMm)}/${dim(v.outerMm)} mm`;

const confirmList = (layers) => [
  "coupon: general or EDA-only (EDA-only needs a native EasyEDA design, not an imported one), valid, and matching the layer count and finish",
  "5 pcs, single boards, no panel",
  layers >= 4 ? "thickness 1.6 mm" : layers ? "thickness 0.8-1.6 mm" : "thickness: 0.8-1.6 mm, but only 1.6 mm for 4 / 6 layers",
  layers === 2 ? "solder mask: any colour on 2 layers" : "solder mask: green (any colour only on 2 layers)",
  "finish: lead-free OSP or ENIG as the coupon says; ENIG gold area at most 20% of the board, once a month, not on 1 layer",
  "no impedance control, rush, filled / plugged vias or any other option that shows a price",
  "not an open-source file, reorder or split order (these are not eligible)",
  ...(layers === 6 ? ["6 layers must be needed by the design; from the second use JLC asks for a photo of the finished board"] : []),
];

export function evaluateFreeTier(facts, { now = new Date() } = {}) {
  const { sideMm, copperLayers, holeMm, viaOuterMm } = FREE_TIER.limits;
  const overLimit = [], mayCharge = [], unknown = [], ok = [], warnings = [];
  const missing = (key, item) => { if (facts[key] !== undefined) return false;
    unknown.push({ item, error: facts.errors?.[key] || "not read" }); return true; };

  if (!missing("boardMm", "board size")) {
    const { width, height } = facts.boardMm, value = `${r3(width)} x ${r3(height)} mm`;
    const bad = [width, height].some((v) => v < sideMm.min - SIZE_EPS_MM || v > sideMm.max + SIZE_EPS_MM);
    if (bad) overLimit.push({ item: "board size", value, free: `${sideMm.min}-${sideMm.max} mm per side`, evidence: sideMm.evidence });
    else ok.push(`board size ${value}`);
  }
  if (!missing("copperLayers", "copper layers")) {
    const n = facts.copperLayers;
    if (n > copperLayers.max) overLimit.push({ item: "copper layers", value: n, free: `up to ${copperLayers.max}`, evidence: copperLayers.evidence });
    else ok.push(`${n} copper layers`);
  }
  const holes = (key, item, label) => {
    if (missing(key, item)) return;
    const small = facts[key].filter((v) => v.holeMm < holeMm.min - EPS_MM);
    if (small.length) mayCharge.push({ item, count: small.reduce((a, v) => a + v.count, 0),
      sizes: small.map((v) => `${v.count} x ${label(v)}`), free: `>= ${holeMm.min} mm`, evidence: holeMm.evidence });
    else ok.push(facts[key].length ? `${item}: all >= ${holeMm.min} mm` : `${item}: none`);
  };
  holes("vias", "via holes", size);
  holes("padHoles", "pad holes", (v) => `${r3(v.holeMm)} mm`);
  const thin = (facts.vias || []).filter((v) => v.holeMm >= holeMm.min - EPS_MM && v.outerMm < viaOuterMm.min - EPS_MM);
  if (thin.length) mayCharge.push({ item: "via outer diameter", count: thin.reduce((a, v) => a + v.count, 0),
    sizes: thin.map((v) => `${v.count} x ${size(v)}`), free: `>= ${viaOuterMm.min} mm`, evidence: viaOuterMm.evidence });
  if (facts.viaRule && belowFree(facts.viaRule))
    warnings.push(`the DRC via rule allows ${size(facts.viaRule)}, below the free line ${freeHole}/${freeOuter} mm: routing may add charged vias`);
  const age = Math.floor((now - new Date(FREE_TIER.checkedOn)) / 86400000);
  if (age > FREE_TIER.recheckAfterDays) warnings.push(`free-prototype rules were last checked ${age} days ago (${FREE_TIER.checkedOn}); read the guide again`);

  const verdict = overLimit.length ? "over_free_limits" : mayCharge.length ? "may_charge" : unknown.length ? "unknown" : "no_charge_found";
  return { verdict, overLimit, mayCharge, unknown, ok, warnings, confirmOnOrderPage: confirmList(facts.copperLayers),
    note: "No quote is read here. no_charge_found is not a promise of 0 yuan: the JLC order page decides. Show the user every charged, unknown and unconfirmed item before ordering.",
    rulesCheckedOn: FREE_TIER.checkedOn, sources: Object.values(FREE_TIER.sources) };
}

// Never throws: an order link or a DRC result must not be lost because the price could not be judged.
export async function freeCheck(evaluate) {
  try { return evaluateFreeTier(await fabFacts(evaluate)); }
  catch (e) { return { verdict: "unknown", error: e.message, note: "The board could not be read. Do not tell the user it is free." }; }
}

const RULE_WRITES = new Set(["overwriteCurrentRuleConfiguration", "saveRuleConfiguration"]);
function requestedVia(namespace, method, args) {
  if (namespace === "pcb_Drc" && RULE_WRITES.has(method)) return viaMinimaMm(args[0]);
  if (namespace !== "pcb_PrimitiveVia") return null;
  // create(net, x, y, hole, diameter); modify(id, { holeDiameter, diameter }), mil
  const [hole, outer] = method === "create" ? [args[3], args[4]] : method === "modify" ? [args[1]?.holeDiameter, args[1]?.diameter] : [];
  if (!Number.isFinite(hole) && !Number.isFinite(outer)) return null;
  return { holeMm: Number.isFinite(hole) ? hole * 0.0254 : Infinity, outerMm: Number.isFinite(outer) ? outer * 0.0254 : Infinity };
}

export function chargeBlockMessage(want, have) {
  return `Not executed: this allows vias of ${size(want)}, below the ${freeHole}/${freeOuter} mm line that is known to carry no surcharge` +
    ` (current rule: ${have ? size(have) : "unreadable"}). The fab may be able to make them, but it can charge extra, and a free-prototype coupon` +
    ` cannot be combined with a charged process. Try first: ${FREE_FIRST.tryFirst.join("; ")}. If that fails, ask the user to choose:` +
    ` ${FREE_FIRST.thenAskTheUser.join("; ")}. Only after they explicitly accept extra charges, repeat with paidProcessApproval quoting their words.`;
}

export const crossesFreeLine = (want, have) => Boolean(want) && belowFree(want) &&
  !(have && want.holeMm >= Math.min(have.holeMm, freeHole) - EPS_MM && want.outerMm >= Math.min(have.outerMm, freeOuter) - EPS_MM);

// Runs before a generic editor call. Blocks only a step below the free line that the current rule does not already allow.
export async function guardPaidProcess({ namespace, method, args = [], approval, readRules }) {
  const want = requestedVia(namespace, method, args);
  if (!want || !belowFree(want) || approval?.trim()) return;
  let have = null;
  try { have = viaMinimaMm(await readRules()); } catch { /* unreadable: treated as not allowed yet */ }
  if (crossesFreeLine(want, have)) throw new Error(chargeBlockMessage(want, have));
}
