// Schematic -> PCB updates must keep the selected project/board identity across every editor mutation.
const unwrap = value => {
  if (value && typeof value === "object" && "__error" in value) throw new Error(value.__error);
  return value && typeof value === "object" && "__ok" in value ? value.result : value;
};

export function selectSchematicPcbTarget(project, active, { projectUuid, pcbUuid } = {}) {
  if (!project?.uuid || !Array.isArray(project.data)) throw new Error("Cannot identify the current project and its boards.");
  if (projectUuid && projectUuid !== project.uuid) throw new Error("Current project does not match projectUuid; nothing was saved or imported.");
  if (!active?.uuid || active.parentProjectUuid !== project.uuid) throw new Error("Active document does not belong to the current project.");
  const boards = project.data.filter(board => board?.pcb?.uuid);
  const ownsActive = board => board.pcb.uuid === active.uuid ||
    (board.schematic?.page || []).some(page => page.uuid === active.uuid);
  const matching = pcbUuid ? boards.filter(board => board.pcb.uuid === pcbUuid) : boards.filter(ownsActive);
  if (matching.length !== 1) throw new Error(pcbUuid
    ? "Requested pcbUuid is not a unique PCB in the current project."
    : "Cannot select a unique PCB from the active document. Pass pcbUuid and open its schematic or PCB first.");
  const board = matching[0];
  if (board.pcb.parentProjectUuid && board.pcb.parentProjectUuid !== project.uuid) throw new Error("PCB project identity is inconsistent.");
  if (!ownsActive(board)) throw new Error("Active schematic/PCB belongs to another board; nothing was saved or imported.");
  return {
    projectUuid: project.uuid, pcbUuid: board.pcb.uuid, boardName: board.name || board.pcb.parentBoardName || null,
    schematicUuid: board.schematic?.uuid || null,
    schematicPageUuid: active.uuid === board.pcb.uuid ? null : active.uuid,
    sourceDocumentType: active.documentType,
  };
}

// This function is stringified into the page. Keep it self-contained.
async function assertDocument(r, expected) {
  const doc = await r.dmt_SelectControl.getCurrentDocumentInfo();
  if (!doc || doc.parentProjectUuid !== expected.projectUuid || doc.uuid !== expected.documentUuid ||
    (expected.documentType !== undefined && doc.documentType !== expected.documentType)) {
    throw new Error("Active document changed; stopped schematic-to-PCB update without replaying it.");
  }
  return doc;
}
const guard = expected => `await (${assertDocument.toString()})(r, ${JSON.stringify(expected)});`;

export function makeSchematicUpdater({ evalFn, openDocumentWait, pageJobs, sleep, onPcbOpened = () => {} }) {
  const { pageJobPending, runPageJob, pollPageJob } = pageJobs;
  return async ({ projectUuid, pcbUuid, autoConfirm, waitMs = 3500, openTimeoutMs = 45000 } = {}) => {
    const context = unwrap(await evalFn(`async () => {
      const r = window._EXTAPI_ROOT_;
      return { __ok: true, result: {
        project: await r.dmt_Project.getCurrentProjectInfo(),
        active: await r.dmt_SelectControl.getCurrentDocumentInfo()
      } };
    }`));
    const target = selectSchematicPcbTarget(context.project, context.active, { projectUuid, pcbUuid });
    const expected = { projectUuid: target.projectUuid, documentUuid: target.pcbUuid, documentType: 3 };
    const assertPcb = guard(expected);
    const key = `import:${target.projectUuid}:${target.pcbUuid}`;
    const pending = await pageJobPending(key);
    let schematicSaved = false;
    if (!pending && target.schematicPageUuid) {
      const expectedSource = { projectUuid: target.projectUuid, documentUuid: target.schematicPageUuid,
        documentType: target.sourceDocumentType };
      const saved = unwrap(await evalFn(`async () => { const r = window._EXTAPI_ROOT_;
        ${guard(expectedSource)}
        const saved = await r.sch_Document.save();
        if (saved === false) throw new Error("Schematic save failed; no PCB import was started.");
        return { __ok: true, result: true };
      }`));
      schematicSaved = saved === true;
    }
    // When already on the target PCB, importChanges uses that board's saved schematic.
    // In particular, never reopen an unrelated remembered schematic to save it.
    const opened = await openDocumentWait(target.pcbUuid, { timeoutMs: openTimeoutMs,
      context: "sch_update_to_pcb: opening the explicitly resolved target PCB. " });
    onPcbOpened(target.pcbUuid);
    await sleep(800);
    const clickApply = autoConfirm === false ? undefined : `async (r, job) => {
      if (!job || !job.flags.importStarted || job.flags.confirmed || job.state === "error") return;
      ${assertPcb}
      const b = [...document.querySelectorAll('button')].find(b => b.offsetParent !== null &&
        /^(应用修改|Apply Changes)$/.test((b.innerText || "").trim()));
      if (b) { b.click(); job.flags.confirmed = true; }
    }`;
    const imp = await runPageJob(key, `async (r, job) => {
      ${assertPcb}
      job.flags.importStarted = true;
      return r.pcb_Document.importChanges();
    }`,
      { timeoutMs: openTimeoutMs, stepSrc: clickApply, what: "pcb_Document.importChanges()",
        context: "sch_update_to_pcb: the target PCB is open. " });
    if (imp.value === false) throw new Error("The editor refused schematic import. Inspect the target PCB before retrying.");
    let modalConfirmed = !!imp.flags.confirmed;
    if (autoConfirm !== false && !modalConfirmed) {
      const state = await pollPageJob(key, { timeoutMs: 3000, intervalMs: 200, stepSrc: clickApply,
        until: value => !!value.flags?.confirmed });
      modalConfirmed = !!state.flags?.confirmed;
    }
    const countPads = async () => unwrap(await evalFn(`async () => {
      const r = window._EXTAPI_ROOT_; ${assertPcb}
      return { __ok: true, result: ((await r.pcb_PrimitivePad.getAll()) || []).length };
    }`));
    const t0 = Date.now();
    let previous = -1;
    while (Date.now() - t0 < waitMs) {
      await sleep(500);
      const count = await countPads();
      if (count > 0 && count === previous) break;
      previous = count;
    }
    const summary = unwrap(await evalFn(`async () => {
      const r = window._EXTAPI_ROOT_; ${assertPcb}
      const pads = (await r.pcb_PrimitivePad.getAll()) || [];
      const comps = (await r.pcb_PrimitiveComponent.getAll()) || [];
      const counts = {}; let unconnected = 0;
      for (const pad of pads) { if (pad.net) counts[pad.net] = (counts[pad.net] || 0) + 1; else unconnected++; }
      ${assertPcb}
      const saved = await r.pcb_Document.save();
      if (saved === false) throw new Error("PCB import completed but save failed. Inspect the PCB before retrying.");
      return { __ok: true, result: { pcbComps: comps.length, totalPads: pads.length,
        nets: Object.keys(counts).length, unconnectedPads: unconnected, saved: saved === true } };
    }`));
    return {
      projectUuid: target.projectUuid, pcbUuid: target.pcbUuid, boardName: target.boardName,
      schematicUuid: target.schematicUuid, schematicPageUuid: target.schematicPageUuid, schematicSaved,
      importReturned: imp.value, modalConfirmed, ...summary,
      seconds: { openPcb: opened.seconds, importChanges: imp.seconds },
      ...(opened.joined || imp.joined ? { joinedPending: { open: opened.joined, import: imp.joined } } : {}),
    };
  };
}
