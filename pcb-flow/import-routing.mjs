import { inspectRouteEvidence } from "./route-evidence.mjs";
import { routeImportGate } from "./router-runtime.mjs";

// Re-read both files immediately before dispatch. A stale or replaced SES/report must never reach the editor.
export async function importRoutedSession(run, args) {
  const { dsnPath, sesPath, evidenceFile, router, ses: unusedSes, ...pageArgs } = args;
  if (!dsnPath || !sesPath || !router) throw new Error("The exact DSN, SES and router result are required before routing import.");
  const captured = router.evidence;
  const originalGate = routeImportGate(router);
  if (!originalGate.pass || !/^[a-f0-9]{64}$/.test(captured?.inputDsnSha256 || "") ||
      !/^[a-f0-9]{64}$/.test(captured?.outputSesSha256 || "")) {
    throw new Error(`The original routing result must pass its bound evidence gate before import. ${originalGate.reason || "Original artifact hashes are missing."}`);
  }
  const checked = inspectRouteEvidence({ dsnPath, sesPath, evidenceFile, totalViolations: router.totalViolations,
    preExistingViolations: router.preExistingViolations ?? 0, preExistingReported: router.preExistingReported === true });
  if (checked.summary.inputDsnSha256 !== captured.inputDsnSha256 || checked.summary.outputSesSha256 !== captured.outputSesSha256) {
    throw new Error("Routing artifacts changed after the verified router result; no PCB operation was issued.");
  }
  if (checked.summary.evidenceSha256 !== captured.evidenceSha256) {
    throw new Error("Clearance evidence changed after the verified router result; no PCB operation was issued.");
  }
  const currentGate = routeImportGate({ ...router, violations: checked.summary.newCount, evidence: checked.summary });
  if (!currentGate.pass) throw new Error(currentGate.reason);
  const imported = await run("import_ses.js", { ...pageArgs, ses: checked.sesText,
    routingProof: { ...checked.proof, incomplete: router.incomplete,
      ...(router.validation?.required ? { validationRequired: true, validation: router.validation } : {}) } });
  await run("snapshot_document.js", { expected: {
    projectUuid: args.expected.projectUuid, documentUuid: args.expected.documentUuid,
  } });
  // A validated route may contain short 5mil escapes and a wider trunk on the same net. Preserve that geometry.
  return { ...imported, widthPolicy: "ses", evidence: checked.summary, evidenceFile: checked.evidenceFile,
    ...(router.validation?.required ? { validation: router.validation } : {}) };
}
