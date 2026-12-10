import { guardPcbSource, parsePcbSourceRecords } from "./routing-clear.mjs";
import { normalizePcbSource } from "./source-fingerprint.mjs";

// Public source verification deliberately ignores only export DOCHEAD fields, record tickets, and rebuilt POURED data.
export function verifyStitchSource(before, after, uuid, created, removed = false) {
  const own = new Map(created.map(v => [JSON.stringify([v.type, v.id]), v]));
  const parents = new Set([...before.values()].filter(v => v.type === "POUR").map(v => v.id));
  const isDerived = rec => {
    if (rec.type !== "POURED") return false;
    try { const p = JSON.parse(rec.id); return Array.isArray(p) && p[0] === "POURED" && parents.has(p[1]); } catch { return false; }
  };
  const text = rec => rec.type === "DOCHEAD"
    ? normalizePcbSource('{"type":"DOCHEAD"}||' + rec.rawBody + "|", uuid) : rec.rawBody;
  let protectedRecords = 0;
  for (const [key, old] of before) {
    if (isDerived(old)) continue;
    const now = after.get(key);
    if (!now || now.stableHeader !== old.stableHeader || text(now) !== text(old))
      throw new Error("Stitching changed a protected source record: " + old.type + ":" + (old.id ?? "DOCHEAD"));
    protectedRecords++;
  }
  for (const [key, rec] of after) {
    if (before.has(key) || isDerived(rec)) continue;
    if (!own.has(key) || removed) throw new Error("Unowned new source primitive: " + rec.type + ":" + rec.id);
  }
  for (const [key, item] of own) {
    const rec = after.get(key);
    if (removed) { if (rec) throw new Error("Rollback left an owned primitive: " + item.id); continue; }
    if (!rec) throw new Error("An owned primitive disappeared or was split: " + item.id);
    verifyStitchPrimitive(rec, item);
  }
  return { pass: true, protectedRecords, owned: created.length, removed,
    comparison: "source-(type,id)-body-v1; ticket/DOCHEAD-export-fields/derived-POURED only" };
}
export function verifyStitchPrimitive(rec, item) {
  const b = rec.body, p = item.parameters;
  if (b.netName !== p.net) throw new Error("Created primitive has the wrong net: " + item.id);
  const close = (a, z) => Number.isFinite(a) && Math.abs(a - z) <= 0.001;
  if (item.type === "VIA") {
    if (!["NORMAL", "VIA", 0].includes(b.viaType)) throw new Error("Created via is not a verified through-hole: " + item.id);
    if (![["centerX", "x"], ["centerY", "y"], ["viaDiameter", "diameter"], ["holeDiameter", "holeDiameter"]]
      .every(([key, input]) => close(b[key], p[input]))) throw new Error("Created via differs from its plan: " + item.id);
  } else if (item.type === "LINE") {
    if (b.layerId !== p.layer || !close(b.width, p.width) ||
      !["startX", "startY", "endX", "endY"].every(key => close(b[key], p[key])))
      throw new Error("Created connection differs from its plan: " + item.id);
  } else throw new Error("Unknown owned primitive type.");
}
export function summarizeStitchDrc(raw) {
  if (!Array.isArray(raw)) throw new Error("Native DRC did not return an array.");
  const categories = [], connectionKeys = [], connectionIds = new Set(), pairLengthKeys = [];
  const visit = (items, path = []) => {
    for (const x of items) {
      if (!x || typeof x.name !== "string" || !Array.isArray(x.list)) throw new Error("Unsupported native DRC result.");
      const parts = path.concat(x.name);
      if (x.list.some(v => Array.isArray(v?.list))) {
        if (!x.list.every(v => Array.isArray(v?.list))) throw new Error("Mixed native DRC group.");
        visit(x.list, parts); continue;
      }
      if (!Number.isInteger(x.count) || x.count < 0 || x.count !== x.list.length)
        throw new Error("Native DRC detail count is incomplete.");
      const connection = /^(Connection Error|连接错误|连通性错误)$/i.test(parts[0]);
      // A differential-pair length tolerance is a whole-net length comparison, not copper geometry: stitching
      // vias cannot change it. It is kept apart by its machine type only and must stay identical.
      const pairLength = connection ? 0 : x.list.filter(e => e?.explanation?.param?.type === "DifferentPairLengthError").length;
      for (const error of connection ? [] : x.list.filter(e => e?.explanation?.param?.type === "DifferentPairLengthError")) {
        if (!Array.isArray(error.objs) || error.objs.length !== 2 || !error.objs.every(v => typeof v === "string"))
          throw new Error("Native pair length error has no stable net identities.");
        pairLengthKeys.push(JSON.stringify([parts, [...error.objs].sort()]));
      }
      categories.push({ category: parts.join(" / "), count: x.count - pairLength, connection });
      if (pairLength) categories.push({ category: parts.join(" / ") + " (length)", count: pairLength, connection: false, pairLength: true });
      if (connection) for (const error of x.list) {
        if (!Array.isArray(error.objs) || !error.objs.length || !error.objs.every(v => typeof v === "string"))
          throw new Error("Native connection error has no stable primitive identities.");
        const ids = [...new Set(error.objs)].sort();
        connectionKeys.push(JSON.stringify([parts, ids]));
        ids.forEach(id => connectionIds.add(id));
      }
    }
  };
  visit(raw);
  return { categories: categories.filter(v => v.count || !v.pairLength),
    geometric: categories.filter(v => !v.connection && !v.pairLength).reduce((n, v) => n + v.count, 0),
    connections: categories.filter(v => v.connection).reduce((n, v) => n + v.count, 0),
    pairLengthKeys: pairLengthKeys.sort(),
    connectionKeys: [...new Set(connectionKeys)].sort(), connectionIds: [...connectionIds].sort() };
}
export function verifyStitchDrc(before, after, plan, created) {
  if (before.geometric || after.geometric) throw new Error("Stitching requires zero native geometric DRC errors before and after.");
  if (JSON.stringify(before.pairLengthKeys || []) !== JSON.stringify(after.pairLengthKeys || []))
    throw new Error("Stitching changed the native differential-pair length errors.");
  const old = new Set(before.connectionKeys);
  const added = after.connectionKeys.filter(v => !old.has(v));
  if (added.length || after.connections > before.connections) throw new Error("Stitching introduced a native connectivity error.");
  const touched = new Set([...created.map(v => v.id), ...plan.operations.map(o => o.targetPad?.id).filter(Boolean)]);
  const unconnected = after.connectionIds.filter(id => touched.has(id));
  if (unconnected.length) throw new Error("A target pad or return via remains disconnected: " + unconnected.join(", "));
  return { pass: true, beforeGeometry: before.geometric, afterGeometry: after.geometric,
    beforeConnections: before.connections, afterConnections: after.connections,
    unchangedPairLengthErrors: (after.pairLengthKeys || []).length,
    newConnectionIdentities: added.length, connectedTargets: plan.operations.length };
}
export async function readStitchSource(r, identity) {
  const doc = await r.dmt_SelectControl.getCurrentDocumentInfo();
  if (doc?.documentType !== 3 || doc.uuid !== identity.documentUuid || doc.parentProjectUuid !== identity.projectUuid)
    throw new Error("Active PCB changed during stitching.");
  let source = await r.sys_FileManager.getDocumentSource();
  if (source && typeof source.text === "function") source = await source.text();
  const after = await r.dmt_SelectControl.getCurrentDocumentInfo();
  if (after?.documentType !== 3 || after.uuid !== identity.documentUuid || after.parentProjectUuid !== identity.projectUuid)
    throw new Error("Active PCB changed during source verification.");
  const normalized = normalizePcbSource(source, identity.documentUuid);
  const hash = async value => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))]
    .map(n => n.toString(16).padStart(2, "0")).join("");
  return { source, records: parsePcbSourceRecords(source, identity.documentUuid),
    rawSha256: await hash(source), fingerprint: { strategy: "easyeda-pcb-dochead-v1", sha256: await hash(normalized) } };
}
export function stitchReceipt(job) {
  return { schema: "easyeda-stitch-execution/v1", transactionId: job.id, planSha256: job.planSha256,
    state: job.state, running: job.running, pass: job.state === "applied", identity: job.plan.identity,
    created: job.created, stepsCompleted: job.created.length, error: job.error || null,
    inFlight: job.inFlight || null, verification: job.verification || null, drc: job.drc || null,
    rollback: job.rollback || null, fingerprint: job.after?.fingerprint || null,
    started: job.started, finished: job.finished || null };
}
export async function rollbackStitchJob(r, job, explicit = false) {
  if (explicit) {
    if (job.state !== "applied" || !job.after) throw new Error("Only an applied, unchanged transaction can be rolled back explicitly.");
    await guardPcbSource(r, { ...job.plan.identity, fingerprint: job.after.fingerprint });
  }
  job.state = "rolling_back";
  const errors = [];
  try {
    const now = await readStitchSource(r, job.plan.identity);
    const groups = { LINE: [], VIA: [] };
    for (const item of job.created) {
      const rec = now.records.get(JSON.stringify([item.type, item.id]));
      if (!rec) continue;
      // An ID alone is insufficient if somebody edited that primitive after creation.
      verifyStitchPrimitive(rec, item);
      groups[item.type].push(item.id);
    }
    for (const [type, ids] of Object.entries(groups)) if (ids.length) {
      await job.assertTarget();
      const api = type === "LINE" ? r.pcb_PrimitiveLine : r.pcb_PrimitiveVia;
      const accepted = await api.delete(ids);
      if (accepted === false) throw new Error("Public delete refused owned " + type + " primitives.");
    }
    await job.assertTarget();
    const rebuilt = await r.pcb_PrimitivePour.rebuildAllCopperRegions();
    if (rebuilt === false) throw new Error("Native pour rebuild failed during rollback.");
    const after = await readStitchSource(r, job.plan.identity);
    const source = verifyStitchSource(job.before, after.records, job.plan.identity.documentUuid, job.created, true);
    const drc = summarizeStitchDrc(await r.pcb_Drc.check(true, false, true));
    if (drc.geometric || drc.connections > job.baseline.connections ||
      drc.connectionKeys.some(key => !job.baseline.connectionKeys.includes(key)))
      throw new Error("Rollback did not restore native DRC/connectivity baseline.");
    job.rollback = { pass: true, source, drc: { geometric: drc.geometric, connections: drc.connections }, fingerprint: after.fingerprint };
    job.state = "rolled_back"; job.inFlight = null;
  } catch (error) {
    errors.push(error?.message || String(error));
    job.rollback = { pass: false, errors, ownedIds: job.created.map(v => v.id) };
    job.state = "rollback_incomplete";
  }
}
export async function applyStitchJob(r, job) {
  try {
    const guarded = await guardPcbSource(r, { ...job.plan.identity, fingerprint: job.plan.fingerprint });
    job.assertTarget = guarded.assertTarget;
    job.before = parsePcbSourceRecords(guarded.source, job.plan.identity.documentUuid);
    for (const [namespace, methods] of [["pcb_PrimitiveVia", ["create", "delete"]], ["pcb_PrimitiveLine", ["create", "delete"]],
      ["pcb_PrimitivePour", ["rebuildAllCopperRegions"]], ["pcb_Drc", ["check"]]])
      for (const method of methods) if (typeof r[namespace]?.[method] !== "function")
        throw new Error("Required public API is unavailable: " + namespace + "." + method);
    job.baseline = summarizeStitchDrc(await r.pcb_Drc.check(true, false, true));
    if (job.baseline.geometric) throw new Error("Native geometric DRC must be zero before stitching.");
    await guardPcbSource(r, { ...job.plan.identity, fingerprint: job.plan.fingerprint });
    const check = async () => {
      if (Date.now() > job.deadline) throw new Error("The bounded stitching execution deadline elapsed.");
      await job.assertTarget();
    };
    const remember = (value, type, parameters) => {
      const id = value?.getState_PrimitiveId?.() ?? value?.primitiveId;
      if (typeof id !== "string" || !id || job.before.has(JSON.stringify([type, id])) || job.created.some(v => v.id === id))
        throw new Error("Create returned no unique new primitive ID; its result must be reconciled.");
      job.created.push({ type, id, parameters }); job.inFlight = null;
    };
    for (const op of job.plan.operations) {
      await check();
      const parameters = { net: op.net, ...op.via };
      job.inFlight = { type: "VIA", parameters };
      const v = await r.pcb_PrimitiveVia.create(op.net, op.via.x, op.via.y, op.via.holeDiameter, op.via.diameter, 0);
      remember(v, "VIA", parameters);
      for (const line of op.lines) {
        await check();
        const params = { net: op.net, ...line };
        job.inFlight = { type: "LINE", parameters: params };
        const value = await r.pcb_PrimitiveLine.create(op.net, line.layer, line.startX, line.startY,
          line.endX, line.endY, line.width, false);
        remember(value, "LINE", params);
      }
    }
    await check();
    const preRebuild = await readStitchSource(r, job.plan.identity);
    verifyStitchSource(job.before, preRebuild.records, job.plan.identity.documentUuid, job.created);
    const rebuilt = await r.pcb_PrimitivePour.rebuildAllCopperRegions();
    if (rebuilt === false) throw new Error("Native pour rebuild failed.");
    await check();
    const afterDrc = summarizeStitchDrc(await r.pcb_Drc.check(true, false, true));
    job.drc = verifyStitchDrc(job.baseline, afterDrc, job.plan, job.created);
    const after = await readStitchSource(r, job.plan.identity);
    job.verification = verifyStitchSource(job.before, after.records, job.plan.identity.documentUuid, job.created);
    job.after = { fingerprint: after.fingerprint, rawSha256: after.rawSha256 };
    job.state = "applied";
  } catch (error) {
    job.error = error?.message || String(error);
    if (job.created.length || job.inFlight) {
      if (job.before && job.assertTarget && job.baseline) await rollbackStitchJob(r, job);
      else job.state = "rollback_incomplete";
    } else job.state = "rejected";
  } finally { job.running = false; job.finished = new Date().toISOString(); }
}
export async function dispatchStitchExecution(r, args, store) {
  if (!args.transactionId || !/^[a-f0-9-]{16,64}$/.test(args.transactionId)) throw new Error("A transaction ID is required.");
  const old = store[args.transactionId];
  if (args.mode === "status") {
    if (!old) return { transactionId: args.transactionId, state: "unknown", running: false, pass: false,
      error: "The page has no transaction ledger. Do not replay an uncertain write; reconcile from the saved intent and backup." };
    return stitchReceipt(old);
  }
  if (args.mode === "rollback") {
    if (!old) throw new Error("The page transaction ledger is unavailable; no IDs were deleted.");
    if (old.running) throw new Error("The original operation is still running; rollback has not started.");
    if (old.state === "rolled_back") return stitchReceipt(old);
    if (args.planSha256 !== old.planSha256) throw new Error("Rollback plan hash mismatch.");
    // Check unchanged post-state before starting the asynchronous rollback job.
    if (old.state !== "applied" || !old.after) throw new Error("Only a verified applied transaction can be rolled back.");
    await guardPcbSource(r, { ...old.plan.identity, fingerprint: old.after.fingerprint });
    old.running = true;
    old.task = rollbackStitchJob(r, old, true).catch(e => { old.state = "rollback_incomplete"; old.error = e.message; })
      .finally(() => { old.running = false; old.finished = new Date().toISOString(); });
    return stitchReceipt(old);
  }
  if (args.mode !== "apply") throw new Error("Unknown stitching execution mode.");
  if (old) {
    if (old.planSha256 !== args.planSha256) throw new Error("Transaction ID already belongs to another plan.");
    return stitchReceipt(old); // A repeated dispatch reads the ledger; it never creates a second set of copper.
  }
  const plan = args.plan;
  if (plan?.schema !== "easyeda-stitch-plan/v1" || plan.pass !== true || !Array.isArray(plan.operations) ||
    !plan.operations.length || plan.operations.length > 128 || !/^[a-f0-9]{64}$/.test(args.planSha256 || ""))
    throw new Error("A verified, nonempty stitching plan is required.");
  for (const job of Object.values(store)) if (job.running && job.plan.identity.documentUuid === plan.identity.documentUuid)
    throw new Error("Another stitching transaction is still running on this PCB.");
  const job = { id: args.transactionId, planSha256: args.planSha256, plan, created: [], state: "applying", running: true,
    started: new Date().toISOString(), deadline: Date.now() + 180000 };
  store[job.id] = job;
  job.task = applyStitchJob(r, job);
  return stitchReceipt(job);
}
