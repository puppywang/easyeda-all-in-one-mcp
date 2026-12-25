// Both MCP inputs feed the same local validator. No order payloads in MCP responses.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { CaptureError, captureFromChrome } from "./capture_from_chrome.mjs";

const importer = fileURLToPath(new URL("./import_snapshot.py", import.meta.url));
const modeSchema = z.enum(["validate", "publish"]).optional();
const shaSchema = z.string().regex(/^(?:[a-f0-9]{64}|absent)$/).optional();
const reply = report => ({
  content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
  ...(report.ok ? {} : { isError: true }),
});
const fail = (code, message) => reply({ ok: false, error: { code, message } });
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const canonical = path => existsSync(path) ? realpathSync(path) : resolve(path);

function runImport(inventoryPath, { snapshotPath, snapshot, mode, expectedInventorySha256 }) {
  const args = [importer, ...(snapshotPath ? ["--snapshot", snapshotPath] : ["--snapshot-stdin"]),
    "--inventory", inventoryPath, "--mode", mode,
    ...(expectedInventorySha256 ? ["--expected-sha256", expectedInventorySha256] : [])];
  const result = spawnSync(process.env.PYTHON || "python", args, {
    input: snapshot ? JSON.stringify(snapshot) : undefined,
    encoding: "utf-8", timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONDONTWRITEBYTECODE: "1" },
  });
  try {
    const report = JSON.parse(result.stdout);
    if (result.status !== 0) report.ok = false;
    return reply(report);
  } catch {
    return fail("IMPORT_PROCESS_FAILED", "No completed import result. Inspect the import lock and backups before retrying a publish.");
  }
}

export function registerInventoryRefresh(server, { inventoryPath, samplePath, invalidate }) {
  const isSample = () => canonical(inventoryPath) === canonical(samplePath);
  const privatePath = () => !!process.env.LCSC_INVENTORY && !isSample();
  const missingPath = () => fail("PRIVATE_INVENTORY_PATH_REQUIRED", "Set LCSC_INVENTORY to the private inventory JSON path.");
  let refreshing = false;

  function importData(options) {
    if (options.mode === "publish" && !privatePath()) return missingPath();
    const result = runImport(inventoryPath, options);
    if (options.mode === "publish") invalidate();
    return result;
  }

  server.registerTool("inventory_status", {
    title: "Check local LCSC inventory and find the inventory HTML page",
    description: "Read local inventory totals, update times, current SHA and inventoryHtmlUri. No browser access or sync. Quantities are cumulative order quantities.",
    inputSchema: {}, annotations: { readOnlyHint: true },
  }, async () => {
    try {
      const path = canonical(inventoryPath), html = join(dirname(path), "inventory.html");
      const bytes = existsSync(path) ? readFileSync(path) : null;
      const entries = bytes ? Object.values(JSON.parse(bytes.toString("utf8"))) : [];
      const hasHtml = !isSample() && existsSync(html);
      return reply({ ok: true, sample: isSample(), inventoryExists: !!bytes,
        currentInventorySha256: bytes ? sha(bytes) : "absent",
        updatedAt: bytes ? statSync(path).mtime.toISOString() : null,
        uniqueKinds: entries.length, totalPcs: entries.reduce((sum, e) => sum + (e.total_qty || 0), 0),
        inventoryHtmlUri: hasHtml ? pathToFileURL(html).href : null,
        htmlUpdatedAt: hasHtml ? statSync(html).mtime.toISOString() : null });
    } catch {
      return fail("INVENTORY_UNREADABLE", "Could not read the configured local inventory.");
    }
  });

  server.registerTool("inventory_import_snapshot", {
    title: "Validate or publish a complete browser-collected LCSC inventory snapshot",
    description: "Pure local import of a capture_from_chrome.mjs snapshot. Default validate checks pagination, stable first page and order history. Publish requires expectedInventorySha256 from validation and explicit LCSC_INVENTORY. Backs up and replaces companion files including inventory.html.",
    inputSchema: { snapshotPath: z.string().min(1), mode: modeSchema, expectedInventorySha256: shaSchema },
  }, async ({ snapshotPath, mode = "validate", expectedInventorySha256 }) =>
    importData({ snapshotPath, mode, expectedInventorySha256 }));

  server.registerTool("inventory_refresh_from_chrome", {
    title: "Refresh LCSC inventory and its HTML page from a shared shop tab",
    description: "Use the explicit signed-in szlcsc.com profileId and tabId from chrome-tabs list_tabs. Read orders with browser-managed login. Default validate previews counts without writing. Explicit publish validates and backs up before replacing orders, boxes, inventory.html and inventory JSON in place. Optionally pin currentInventorySha256 from a prior preview. No Cookie export or saved capture.",
    inputSchema: {
      profileId: z.string().trim().min(1).describe("Chrome profile_id of the shared LCSC shop tab"),
      tabId: z.number().int().nonnegative().safe().describe("Shared shop tab_id, not the EDA editor"),
      mode: modeSchema, expectedInventorySha256: shaSchema,
    },
  }, async ({ profileId, tabId, mode = "validate", expectedInventorySha256 }, { signal }) => {
    const bridge = process.env.EASYEDA_CHROME_TABS_MCP;
    if (!bridge) return fail("CHROME_BRIDGE_REQUIRED", "Configure EASYEDA_CHROME_TABS_MCP for the shared shop tab.");
    if (!privatePath()) return missingPath();
    if (refreshing) return fail("REFRESH_BUSY", "An LCSC browser refresh is already in progress.");
    refreshing = true;
    try {
      // Bind publication to the version that was current BEFORE the first browser request.
      const baseline = existsSync(inventoryPath) ? sha(readFileSync(inventoryPath)) : "absent";
      if (expectedInventorySha256 && expectedInventorySha256 !== baseline) {
        return fail("BASELINE_CHANGED", "The local inventory changed since the supplied preview.");
      }
      const { snapshot } = await captureFromChrome({ bridge, profileId, tabId, signal });
      if (signal.aborted) return fail("REFRESH_CANCELED", "Canceled before import.");
      return importData({ snapshot, mode, expectedInventorySha256: baseline });
    } catch (error) {
      if (error instanceof CaptureError) return fail(error.code, error.message);
      return fail("REFRESH_FAILED", "Check the local inventory path, Chrome bridge and shared shop tab.");
    } finally {
      refreshing = false;
    }
  });
}
