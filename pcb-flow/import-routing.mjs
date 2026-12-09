// A verified SES may contain different widths on the same net, e.g. a short legal pad escape.
// Keep the router's exact geometry; normalizing widths per net here can create clearance violations.
export async function importRoutedSession(run, args) {
  const imported = await run("import_ses.js", args);
  await run("snapshot_document.js", { expected: {
    projectUuid: args.expected.projectUuid, documentUuid: args.expected.documentUuid,
  } });
  return { ...imported, widthPolicy: "ses" };
}
