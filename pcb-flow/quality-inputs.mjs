// A plan refers to one exported PCB. Pass its short run ID between tools
// instead of requiring a client to copy a large list of floating-point poses.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

const read = file => JSON.parse(readFileSync(file, "utf8"));
const sha = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const rawExports = ["analyze.dsn", "route_raw.dsn", "optimize_raw.dsn"];

// Keep the MCP reply small enough for clients with limited tool context.
// The saved plan on disk retains the full coordinates.
export function compactQualityPlan({ copper, returnPaths, candidates, ...identity }) {
  const { missing, checked } = returnPaths;
  return {
    ...identity, returnPaths: { missing, checked },
    candidates: Object.fromEntries(Object.entries(candidates).map(([name, row]) => [name, {
      moveCount: row.moves.length, frozenPins: row.frozenPins, bodySpacing: row.bodySpacing,
      projectedMissingAtOriginalVias: row.projectedMissingAtOriginalVias,
    }])),
  };
}

export function qualityInputs(dir, dsn, { tracks = true } = {}) {
  const work = join(dir, "work");
  if (!rawExports.includes(basename(dsn))) throw new Error("qualityPlan requires a raw DSN export");
  const files = {
    board: join(work, "board.json"), ...(tracks ? { tracks: join(work, "tracks.json") } : {}),
    floorplan: join(dir, "floorplan.json"), schematic: join(work, "sch.json"), dsn,
  };
  const hashes = {};
  for (const [name, file] of Object.entries(files)) {
    if (!existsSync(file)) throw new Error("qualityPlan requires " + file);
    hashes[name] = sha(file);
  }
  const metadata = join(work, "sch.snapshot.json");
  const shadow = join(work, "floorplan.json");
  if (existsSync(shadow) && sha(shadow) !== hashes.floorplan)
    throw new Error("Conflicting floorplan.json files in the working directory and its work subdirectory");
  if (existsSync(metadata)) {
    const meta = read(metadata), target = read(files.floorplan).target;
    if (meta.complete !== true || hashes.schematic !== meta.sha256 ||
        (target?.projectUuid && meta.projectUuid !== target.projectUuid) ||
        (target?.documentUuid && meta.pcbUuid !== target.documentUuid))
      throw new Error("Schematic snapshot is incomplete, stale or belongs to a different PCB");
  }
  return { export: basename(dsn), hashes };
}

export function checkRoutedInputs(outDir, { hashes }) {
  // The worker snapshots only these four inputs. A concurrent export in
  // another request must never turn a plan into a run on a different PCB.
  for (const [key, name] of Object.entries({
    board: "board.json", schematic: "sch.json", floorplan: "floorplan.json", dsn: "route_raw.dsn",
  })) {
    if (sha(join(outDir, "base", name)) !== hashes[key])
      throw new Error("Routing snapshot differs from the requested " + key + ". Re-export and run again.");
  }
}

export function checkQualityInputs(dir, snapshot) {
  if (!snapshot?.hashes || !rawExports.includes(snapshot.export))
    throw new Error("Missing quality plan input hashes. Run pcb_flow_analyze with qualityPlan again.");
  const dsn = join(dir, "work", snapshot.export);
  const current = qualityInputs(dir, dsn);
  for (const [name, hash] of Object.entries(current.hashes)) {
    if (snapshot.hashes[name] !== hash)
      throw new Error("Stale quality plan: " + name + " changed. Run pcb_flow_analyze with qualityPlan again.");
  }
  return dsn;
}

export function readQualityPlan(dir, { run, variants }) {
  if (typeof run !== "string" || !/^\d{8}-\d{6}$/.test(run)) throw new Error("Expected an analysis run ID");
  const plan = read(join(dir, "work", "analysis", run, "quality-plan.json"));
  const dsn = checkQualityInputs(dir, plan.inputs);
  const names = variants ?? Object.keys(plan.candidates);
  if (!names.length || new Set(names).size !== names.length)
    throw new Error("Select one or more distinct variants from the quality plan");
  const candidates = Object.fromEntries(names.map(name => {
    if (!Object.hasOwn(plan.candidates, name)) throw new Error("Unknown quality plan variant: " + name);
    const { moves } = plan.candidates[name];
    if (!Array.isArray(moves) || !moves.length || !moves.every(m =>
      typeof m?.ref === "string" && m.ref && [m.x, m.y, m.rot].every(Number.isFinite)))
      throw new Error("Invalid moves in quality plan: " + name);
    return [name, moves];
  }));
  return { candidates, dsn };
}
