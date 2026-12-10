// Infer a translation only when the exported DSN boundary and the editor outline have the same dimensions.
export function dsnTranslationFromOutline(text, bbox) {
  const path = text.match(/\(boundary\s*\(path\s+\S+\s+[-+\d.eE]+((?:\s+[-+\d.eE]+){8,})\s*\)\s*\)/);
  const rect = text.match(/\(boundary\s*\(rect\s+\S+((?:\s+[-+\d.eE]+){4})\s*\)\s*\)/);
  const values = (path?.[1] || rect?.[1] || "").trim().split(/\s+/).map(Number);
  if (values.length < 4 || values.length % 2 || values.some(x => !Number.isFinite(x))) return null;
  const xs = values.filter((_, i) => i % 2 === 0), ys = values.filter((_, i) => i % 2 === 1);
  const minX = Math.min(...xs), minY = Math.min(...ys);
  if (Math.abs(Math.max(...xs) - minX - (bbox.maxX - bbox.minX)) > 1 ||
      Math.abs(Math.max(...ys) - minY - (bbox.maxY - bbox.minY)) > 1) return null;
  return { dsn_offset_x: +(minX - bbox.minX).toFixed(6), dsn_offset_y: +(minY - bbox.minY).toFixed(6) };
}

export const isNonCentred = spec => Math.abs(spec.board_center_x || 0) > 1e-6 || Math.abs(spec.board_center_y || 0) > 1e-6;

export function requireDsnTranslation(spec) {
  if (isNonCentred(spec) && (!Number.isFinite(spec.dsn_offset_x) || !Number.isFinite(spec.dsn_offset_y))) {
    throw new Error("A non-centred PCB needs explicit dsn_offset_x and dsn_offset_y. Read the editor/DSN coordinate transform before routing; no editor changes were made.");
  }
}
