import { z } from "zod";

const channel = z.number().int().min(0).max(255);
export const netClassColor = z.union([
  z.object({ r: channel, g: channel, b: channel, alpha: z.number().min(0).max(1).default(1) }),
  z.string().regex(/^#(?:[a-f\d]{3}|[a-f\d]{6})$/i),
]);

export function normalizeColor(value = "#4EA8DE") {
  const color = netClassColor.parse(value);
  if (typeof color !== "string") return color;
  const digits = color.slice(1);
  const rgb = digits.length === 3 ? [...digits].map(c => c + c).join("") : digits;
  const [r, g, b] = rgb.match(/../g).map(c => parseInt(c, 16));
  return { r, g, b, alpha: 1 };
}

// Runs in the editor. SDK mutations can return undefined without throwing.
// Check every requested member, including after saving. Updates are additive.
export async function setupNetClasses(drc, requests, guard = async () => {}) {
  const read = async () => {
    await guard();
    const items = await drc.getAllNetClasses();
    if (!Array.isArray(items) || items.some(c => !(c?.name || c?.netClassName) || !Array.isArray(c.nets))) {
      throw new Error("Unreadable net class list");
    }
    if (new Set(items.map(nameOf)).size !== items.length) throw new Error("Duplicate class in readback");
    return items;
  };
  const nameOf = c => c.name || c.netClassName;
  const existing = await read();
  const results = [];
  for (const { name, nets, color } of requests) {
    const before = existing.find(c => nameOf(c) === name);
    const row = { name, action: "pending", nets: nets.length };
    results.push(row);
    try {
      if (!before) {
        await guard();
        row.res = (await drc.createNetClass(name, nets, color)) ?? null;
        if (row.res !== true) throw new Error("createNetClass did not return true");
        row.action = "created";
      } else {
        row.added = [];
        for (const net of nets.filter(n => !before.nets.includes(n))) {
          await guard();
          const ok = await drc.addNetToNetClass(name, net);
          row.added.push({ net, ok: ok === true });
          if (ok !== true) throw new Error("addNetToNetClass failed for " + net);
        }
        row.action = row.added.length ? "updated" : "unchanged";
      }
    } catch (error) {
      row.action = "failed";
      row.error = error.message || String(error);
    }
  }
  return async function verify() {
    let items = null, readError;
    try { items = await read(); } catch (error) { readError = error.message || String(error); }
    for (const [i, row] of results.entries()) {
      const current = items?.find(c => nameOf(c) === row.name);
      row.missing = requests[i].nets.filter(n => !current?.nets.includes(n));
      if (!current || row.missing.length) {
        row.action = "failed";
        row.error ??= readError || (!current ? "Class missing on readback" : "Members missing on readback");
      }
    }
    return { netClasses: results, allNetClasses: items, netClassesVerified: results.every(c => !c.error) };
  };
}
