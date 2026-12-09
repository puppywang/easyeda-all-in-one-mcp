import { existsSync, readFileSync, writeFileSync, renameSync, rmSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { selectSchematicPcbTarget } from "../src/schematic-update.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]])) : item);
const unwrap = value => {
  if (!value || value.__error) throw new Error(value?.__error || "Schematic snapshot returned no result.");
  return value.__ok ? value.result : value;
};

export function schematicSnapshotTarget(project, active, expected = {}) {
  const target = selectSchematicPcbTarget(project, active,
    { projectUuid: expected.projectUuid, pcbUuid: expected.documentUuid });
  const board = project.data.find(value => value.pcb?.uuid === target.pcbUuid);
  const pages = board.schematic?.page;
  if (!target.schematicUuid || !Array.isArray(pages) || !pages.length || pages.length > 64)
    throw new Error("The exact PCB has no bounded, complete schematic page list.");
  const ids = new Set();
  for (const page of pages) {
    if (typeof page?.uuid !== "string" || !page.uuid || ids.has(page.uuid) ||
      (page.parentSchematicUuid && page.parentSchematicUuid !== target.schematicUuid) ||
      (page.parentProjectUuid && page.parentProjectUuid !== target.projectUuid) ||
      (page.itemType && page.itemType !== "Schematic Page"))
      throw new Error("Schematic page identity/ownership is inconsistent.");
    ids.add(page.uuid);
  }
  return { projectUuid: target.projectUuid, pcbUuid: target.pcbUuid, schematicUuid: target.schematicUuid,
    pages: pages.map(page => ({ uuid: page.uuid, name: page.name ?? null })) };
}

export function validateSchematicPages(target, pages) {
  if (!Array.isArray(pages) || pages.length !== target.pages.length)
    throw new Error("The schematic snapshot is partial; not every group page was read.");
  const expected = new Set(target.pages.map(page => page.uuid)), seen = new Set(), refs = new Set(), parts = [];
  for (const page of pages) {
    if (!expected.has(page.pageUuid) || seen.has(page.pageUuid) || page.projectUuid !== target.projectUuid ||
      page.schematicUuid !== target.schematicUuid || page.complete !== true || !Array.isArray(page.parts))
      throw new Error("A schematic page is missing, repeated, or belongs to another group.");
    seen.add(page.pageUuid);
    for (const part of page.parts) {
      if (!part || part.pageUuid !== page.pageUuid || typeof part.designator !== "string" || !part.designator ||
        refs.has(part.designator) || !Number.isFinite(part.x) || !Number.isFinite(part.y) || !Array.isArray(part.pins))
        throw new Error("Schematic parts have missing/duplicate designators, coordinates, or page identity.");
      refs.add(part.designator);
      for (const pin of part.pins) if (pin.num === undefined || pin.num === null ||
        !Number.isFinite(pin.x) || !Number.isFinite(pin.y)) throw new Error("Schematic pin geometry is incomplete.");
      parts.push(part);
    }
  }
  if (!parts.length) throw new Error("The complete schematic has no part components.");
  return parts;
}

// This function runs in the page. It never changes primitives, saves, or imports a document.
export async function readSchematicPage(r, expected) {
  const assertPage = async () => {
    const active = await r.dmt_SelectControl.getCurrentDocumentInfo();
    if (active?.uuid !== expected.pageUuid || active.parentProjectUuid !== expected.projectUuid)
      throw new Error("Active schematic page changed during the read.");
  };
  const get = (object, field, suffix) => typeof object["getState_" + suffix] === "function"
    ? object["getState_" + suffix]() : object[field];
  const componentValue = (c, name) => {
    const scalar = value => typeof value === "string" && value.trim() ? value
      : typeof value === "number" && Number.isFinite(value) ? String(value) : null;
    const value = scalar(get(c, "value", "Value")) ?? scalar(name);
    if (value === null) return "";
    const template = /^=\{([^{}]+)\}$/.exec(value);
    if (!template) return value;
    const key = template[1], properties = get(c, "otherProperty", "OtherProperty");
    const property = properties && typeof properties === "object" && !Array.isArray(properties) && Object.hasOwn(properties, key)
      ? scalar(properties[key]) : null;
    return property ?? (key === "Manufacturer Part" ? scalar(get(c, "manufacturerId", "ManufacturerId")) : null)
      ?? scalar(name) ?? "";
  };
  const stable = value => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]])) : item);
  const C = r.sch_PrimitiveComponent;
  if (typeof C?.getAll !== "function" || typeof C.getAllPrimitiveId !== "function" ||
    typeof C.getAllPinsByPrimitiveId !== "function") throw new Error("Complete public schematic reads are unavailable.");
  const readSource = async () => {
    let source = await r.sys_FileManager.getDocumentSource();
    if (source && typeof source.text === "function") source = await source.text();
    if (typeof source !== "string" || !source) throw new Error("Schematic source is unavailable.");
    const records = [], componentIds = [];
    let headers = 0;
    const lines = source.split(/\r?\n/).filter(value => value.trim());
    for (const [index, line] of lines.entries()) {
      const at = line.indexOf("||"), terminated = line.endsWith("|");
      // The live SDK omits the delimiter after the final complete record. Do not accept a truncated body or middle record.
      if (at < 0 || (!terminated && index !== lines.length - 1)) throw new Error("Unsupported schematic source record.");
      const header = JSON.parse(line.slice(0, at).replace(/^\uFEFF/, ""));
      const body = JSON.parse(line.slice(at + 2, terminated ? -1 : undefined));
      if (header.type === "DOCHEAD") {
        headers++;
        if (body.docType !== "SCH_PAGE" || body.uuid !== expected.pageUuid)
          throw new Error("Schematic source belongs to another document.");
        delete body.client; delete body.updateTime; delete body.version;
      }
      if (header.type === "COMPONENT") componentIds.push(header.id);
      records.push([header, body]);
    }
    if (headers !== 1 || componentIds.some(id => typeof id !== "string") ||
      new Set(componentIds).size !== componentIds.length) throw new Error("Incomplete schematic source identity.");
    const digest = async text => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
      .map(value => value.toString(16).padStart(2, "0")).join("");
    const signature = stable(records);
    return { componentIds: componentIds.sort(), signature, rawSha256: await digest(source), sha256: await digest(signature) };
  };
  await assertPage();
  const beforeSource = await readSource();
  const all = await C.getAll(undefined, false);
  if (!Array.isArray(all)) throw new Error("Schematic getAll did not return an array.");
  const raw = all.map(c => ({ id: get(c, "primitiveId", "PrimitiveId"), value: JSON.parse(JSON.stringify(c)) }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  if (raw.some(v => typeof v.id !== "string" || !v.id) || new Set(raw.map(v => v.id)).size !== raw.length)
    throw new Error("Schematic component primitive IDs are incomplete.");
  const ids = await C.getAllPrimitiveId(undefined, false);
  if (!Array.isArray(ids) || ids.some(id => typeof id !== "string") || new Set(ids).size !== ids.length ||
    stable([...ids].sort()) !== stable(raw.map(v => v.id).sort()) ||
    stable([...ids].sort()) !== stable(beforeSource.componentIds))
    throw new Error("Schematic component enumeration disagrees with the complete page ID list.");
  const parts = [], allParts = all.filter(c => get(c, "componentType", "ComponentType") === "part");
  for (let start = 0; start < allParts.length; start += 8) {
    await assertPage();
    const batch = await Promise.all(allParts.slice(start, start + 8).map(async c => {
      if (get(c, "componentType", "ComponentType") !== "part")
        throw new Error("A non-part primitive appeared in the filtered component query.");
      const pins = await C.getAllPinsByPrimitiveId(get(c, "primitiveId", "PrimitiveId"));
      if (!Array.isArray(pins)) throw new Error("Schematic component pins are unavailable.");
      const name = get(c, "name", "Name");
      return { designator: get(c, "designator", "Designator"), name, value: componentValue(c, name),
        x: get(c, "x", "X"), y: get(c, "y", "Y"), pageUuid: expected.pageUuid,
        pins: pins.map(p => ({ num: get(p, "pinNumber", "PinNumber") ?? p.number,
          x: get(p, "x", "X"), y: get(p, "y", "Y") })) };
    }));
    parts.push(...batch);
  }
  const after = await C.getAll(undefined, false);
  if (!Array.isArray(after)) throw new Error("Schematic page could not be rechecked.");
  const afterRaw = after.map(c => ({ id: get(c, "primitiveId", "PrimitiveId"), value: JSON.parse(JSON.stringify(c)) }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  if (stable(raw) !== stable(afterRaw)) throw new Error("Schematic components changed during pin collection.");
  const afterSource = await readSource();
  if (beforeSource.signature !== afterSource.signature) throw new Error("Schematic source changed during collection.");
  await assertPage();
  return { projectUuid: expected.projectUuid, schematicUuid: expected.schematicUuid,
    pageUuid: expected.pageUuid, complete: true, sourceSha256: afterSource.rawSha256,
    fingerprint: { strategy: "easyeda-schematic-records-v1", sha256: afterSource.sha256 }, parts };
}

export function createSchematicSnapshotReader({ evalFn, openDocumentWait }) {
  const call = async (fn, args) => unwrap(await evalFn(
    "async () => { const r=window._EXTAPI_ROOT_; return await (" + fn.toString() + ")(r," + JSON.stringify(args) + "); }"));
  const context = () => call(async r => ({ project: await r.dmt_Project.getCurrentProjectInfo(),
    active: await r.dmt_SelectControl.getCurrentDocumentInfo() }), null);
  const active = () => call(async r => r.dmt_SelectControl.getCurrentDocumentInfo(), null);
  const isDocument = (value, projectUuid, uuid) => value?.uuid === uuid && value.parentProjectUuid === projectUuid;
  return async function readSchematic(file, expected = {}) {
    const priorHash = existsSync(file) ? hash(readFileSync(file)) : null;
    const metadataFile = join(dirname(file), "sch.snapshot.json");
    let initial, target, restored = false, failure = null, written = false;
    const pages = [], deadline = Date.now() + 90000;
    try {
      if (typeof openDocumentWait !== "function") throw new Error("Exact-page open/read support is unavailable.");
      initial = await context();
      target = schematicSnapshotTarget(initial.project, initial.active, expected);
      let lastUuid = initial.active.uuid;
      for (const page of target.pages) {
        if (!isDocument(await active(), target.projectUuid, lastUuid))
          throw new Error("Active document changed before the next schematic page read.");
        if (Date.now() >= deadline) throw new Error("The bounded multi-page read deadline elapsed.");
        await openDocumentWait(page.uuid, { timeoutMs: Math.max(1000, Math.min(15000, deadline - Date.now())),
          context: "Reading the explicitly selected PCB schematic group. " });
        lastUuid = page.uuid;
        pages.push(await call(readSchematicPage, { projectUuid: target.projectUuid,
          schematicUuid: target.schematicUuid, pageUuid: page.uuid }));
      }
      const final = await context();
      const checked = schematicSnapshotTarget(final.project, final.active,
        { projectUuid: target.projectUuid, documentUuid: target.pcbUuid });
      if (canonical(checked) !== canonical(target)) throw new Error("Schematic group/page metadata changed during collection.");
      validateSchematicPages(target, pages);
    } catch (error) { failure = error.message; }
    finally {
      if (initial) {
        try {
          const current = await active();
          if (!isDocument(current, initial.project.uuid, initial.active.uuid)) {
            if (current.parentProjectUuid !== initial.project.uuid ||
              !target?.pages.some(page => page.uuid === current.uuid))
              throw new Error("User selected an unrelated document; automatic restoration was not attempted.");
            await openDocumentWait(initial.active.uuid, { timeoutMs: 15000,
              context: "Restoring the original document after the read-only schematic snapshot. " });
          }
          restored = isDocument(await active(), initial.project.uuid, initial.active.uuid);
          if (!restored) throw new Error("The original document could not be restored.");
        } catch (error) { failure = [failure, error.message].filter(Boolean).join(" "); }
      }
    }
    if (failure) return { ok: false, complete: false, partial: pages.length > 0,
      error: failure, pagesRead: pages.map(page => page.pageUuid), pagesExpected: target?.pages.map(page => page.uuid) || [],
      restored, preserved: existsSync(file) && hash(readFileSync(file)) === priorHash, previousSha256: priorHash, file };
    const parts = validateSchematicPages(target, pages);
    const bytes = JSON.stringify(parts, null, 2) + "\n", sha256 = hash(bytes);
    const manifest = { schema: "easyeda-schematic-snapshot/v1", complete: true, ...target,
      pages: target.pages.map(page => { const found = pages.find(p => p.pageUuid === page.uuid);
        return { ...page, parts: found.parts.length, sourceSha256: found.sourceSha256, fingerprint: found.fingerprint }; }),
      parts: parts.length, sha256, capturedAt: new Date().toISOString(),
      coordinateSystem: "page-local coordinates in native schematic units; pageUuid is required for proximity" };
    mkdirSync(dirname(file), { recursive: true });
    const temp = file + "." + randomUUID() + ".tmp", metaTemp = metadataFile + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(temp, bytes, { flag: "wx", encoding: "utf8" });
      writeFileSync(metaTemp, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx", encoding: "utf8" });
      renameSync(temp, file); written = true; // A partial page list never reaches this commit point.
      renameSync(metaTemp, metadataFile);
      return { ok: true, complete: true, partial: false, parts: parts.length, file, sha256, metadataFile,
        projectUuid: target.projectUuid, pcbUuid: target.pcbUuid, schematicUuid: target.schematicUuid,
        pages: manifest.pages, restored };
    } catch (error) {
      return { ok: false, complete: false, partial: false, error: "Local schematic publication failed: " + error.message,
        file, fileUpdated: written, restored, preserved: !written && existsSync(file) && hash(readFileSync(file)) === priorHash,
        previousSha256: priorHash, candidate: manifest };
    } finally { rmSync(temp, { force: true }); rmSync(metaTemp, { force: true }); }
  };
}
