import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("sch_delete dispatches a scalar or batch once, rejects empty IDs, and never repeats an uncertain delete", { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "eda-mcp-delete-"));
  const state = join(dir, "state.json");
  const entry = fileURLToPath(new URL("../src/index.js", import.meta.url));
  const fake = pathToFileURL(fileURLToPath(new URL("./fixtures/fake-chrome-tab-mcp.mjs", import.meta.url))).href;
  const bridge = join(dir, "bridge.mjs");
  const successful = { value: { __ok: true, result: true } };
  writeFileSync(state, JSON.stringify({
    sendResults: [
      successful, successful, successful, successful, successful,
      { value: { __error: "delete response lost after changing the document" } },
    ], log: [],
  }));
  writeFileSync(bridge, "process.env.FAKE_STATE = " + JSON.stringify(state) + "; await import(" + JSON.stringify(fake) + ");");
  const client = new Client({ name: "schematic-delete-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["--v8-pool-size=1", entry],
    env: { ...process.env, EASYEDA_PROFILE_ID: "p1", EASYEDA_SHARED_TAB_ID: "7", EASYEDA_CHROME_TABS_MCP: bridge },
    stderr: "pipe",
  });
  const sent = () => JSON.parse(readFileSync(state, "utf8")).log.filter(e => e.name === "send_cdp" && e.args.method === "Runtime.evaluate");
  try {
    await client.connect(transport);
    const cases = [
      [{ primitiveId: "component-one" }, "sch_PrimitiveComponent"],
      [{ primitiveId: ["c1", "c2"], kind: "component" }, "sch_PrimitiveComponent"],
      [{ primitiveId: ["w1", "w2", "w3"], kind: "wire" }, "sch_PrimitiveWire"],
      [{ primitiveId: ["r1", "r2"], kind: "rectangle" }, "sch_PrimitiveRectangle"],
      [{ primitiveId: ["t1", "t2"], kind: "text" }, "sch_PrimitiveText"],
    ];
    for (const [args, namespace] of cases) {
      const before = sent().length;
      const result = await client.callTool({ name: "sch_delete", arguments: args });
      assert.notEqual(result.isError, true);
      assert.equal(JSON.parse(result.content[0].text), true);
      assert.equal(sent().length, before + 1);
      const calls = [];
      await runInNewContext(sent().at(-1).args.params.expression, {
        window: { _EXTAPI_ROOT_: { [namespace]: {
          async delete(ids) { calls.push(ids); return true; },
        } } },
      });
      assert.deepEqual(JSON.parse(JSON.stringify(calls)), [args.primitiveId]);
    }
    for (const primitiveId of [[], [""], ""]) {
      const before = sent().length;
      const result = await client.callTool({ name: "sch_delete", arguments: { primitiveId, kind: "wire" } });
      assert.equal(result.isError, true);
      assert.equal(sent().length, before, "invalid IDs must fail before a browser call");
    }
    const before = sent().length;
    const uncertain = await client.callTool({
      name: "sch_delete", arguments: { primitiveId: ["remaining-a", "remaining-b"], kind: "wire" },
    });
    assert.equal(uncertain.isError, true);
    assert.match(uncertain.content[0].text, /delete response lost after changing the document/);
    assert.equal(sent().length, before + 1);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
