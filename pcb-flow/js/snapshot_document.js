async (a) => {
  const readIdentity = async () => {
    const doc = await r.dmt_SelectControl.getCurrentDocumentInfo();
    const pcb = await r.dmt_Pcb.getCurrentPcbInfo();
    if (doc?.documentType !== 3 || !doc.uuid || !doc.parentProjectUuid ||
        pcb?.uuid !== doc.uuid || pcb.parentProjectUuid !== doc.parentProjectUuid) {
      throw new Error("The active document is not an identified PCB; open the intended PCB explicitly.");
    }
    return { projectUuid: doc.parentProjectUuid, documentUuid: doc.uuid };
  };
  const identity = await readIdentity();
  if (a.expected && (a.expected.projectUuid !== identity.projectUuid || a.expected.documentUuid !== identity.documentUuid)) {
    throw new Error("Active PCB changed; the operation was stopped before modifying it.");
  }
  if (!a.withSource) return { identity };
  let source = await r.sys_FileManager.getDocumentSource();
  if (source && typeof source.text === "function") source = await source.text();
  if (typeof source !== "string" || source.length === 0) throw new Error("Could not snapshot the current PCB document source.");
  const after = await readIdentity();
  if (identity.projectUuid !== after.projectUuid || identity.documentUuid !== after.documentUuid) {
    throw new Error("Active PCB changed during the snapshot.");
  }
  const normalized = normalizePcbSource(source, identity.documentUuid);
  const hash = async text => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map(v => v.toString(16).padStart(2, "0")).join("");
  };
  const rawSha256 = await hash(source);
  const fingerprint = { strategy: pcbSourceHashStrategy, sha256: await hash(normalized) };
  return { identity, source, sha256: rawSha256, rawSha256, fingerprint };
}
