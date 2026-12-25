import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const entry = fileURLToPath(new URL("../src/index.js", import.meta.url));

test("stdio tools expose the DRC gate and CPU budget; an ambiguous page error is never doc-retried", async () => {
  const dir = mkdtempSync(join(tmpdir(), "eda-mcp-no-replay-"));
  const state = join(dir, "state.json");
  const fake = pathToFileURL(fileURLToPath(new URL("./fixtures/fake-chrome-tab-mcp.mjs", import.meta.url))).href;
  const bridge = join(dir, "bridge.mjs");
  writeFileSync(state, JSON.stringify({ sendResults: [{ value: { __error: "exception after writing a primitive" } }], log: [] }));
  writeFileSync(bridge, `process.env.FAKE_STATE = ${JSON.stringify(state)}; await import(${JSON.stringify(fake)});`);
  const client = new Client({ name: "no-replay-test", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--v8-pool-size=1", entry],
    env: { ...process.env, EASYEDA_PROFILE_ID: "p1", EASYEDA_SHARED_TAB_ID: "7", EASYEDA_CHROME_TABS_MCP: bridge },
    stderr: "pipe" });
  try {
    await client.connect(transport);
    const list = await client.listTools();
    assert.ok(list.tools.some(t => t.name === "pcb_flow_drc_gate"));
    const route = list.tools.find(t => t.name === "pcb_flow_autoroute");
    assert.ok(route.inputSchema.properties.jobs);
    assert.ok(route.inputSchema.properties.optimizerThreads);
    const update = list.tools.find(t => t.name === "sch_update_to_pcb");
    assert.ok(update.inputSchema.properties.projectUuid);
    assert.ok(update.inputSchema.properties.pcbUuid);
    const place = list.tools.find(t => t.name === "sch_place_component");
    assert.ok(place.inputSchema.properties.rotation);
    assert.ok(place.inputSchema.properties.mirror);
    const checkArrayItems = (schema, path) => {
      if (!schema || typeof schema !== "object") return;
      if (Array.isArray(schema)) { schema.forEach((v, i) => checkArrayItems(v, `${path}[${i}]`)); return; }
      if (schema.type === "array") {
        assert.ok(schema.items && typeof schema.items === "object" && Object.keys(schema.items).length > 0, `${path} array schema must declare non-empty items`);
      }
      for (const [k, v] of Object.entries(schema)) checkArrayItems(v, `${path}.${k}`);
    };
    for (const tool of list.tools) checkArrayItems(tool.inputSchema, tool.name);
    const result = await client.callTool({ name: "eda_call", arguments: { namespace: "pcb_PrimitiveLine", method: "create", args: [1, "x", true, null, { a: 1 }, [2, "y"]] } });
    assert.match(result.content[0].text, /exception after writing/);
    const log = JSON.parse(readFileSync(state, "utf8")).log;
    assert.equal(log.filter(e => e.name === "send_cdp" && e.args.method === "Runtime.evaluate").length, 1);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const scenario of ["page exception", "normal close", "focus setup failure"]) {
test("native CDP focus lifecycle and no replay: " + scenario, async () => {
  let operations = 0;
  const focus = [];
  const sockets = new Set();
  let port;
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify([{ type: "page", url: "https://pro.lceda.cn/editor", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools` }]));
  });
  const ws = new WebSocketServer({ server });
  ws.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("message", data => {
      const command = JSON.parse(data);
      if (command.method === "Emulation.setFocusEmulationEnabled") {
        focus.push(command.params.enabled);
        if (scenario === "focus setup failure" && command.params.enabled) {
          socket.send(JSON.stringify({ id: command.id, error: { message: "Focus emulation unavailable" } }));
        } else socket.send(JSON.stringify({ id: command.id, result: {} }));
        return;
      }
      operations++;
      assert.deepEqual(focus, [true], "focus must be acknowledged before the SDK request");
      const result = scenario === "page exception"
        ? { exceptionDetails: { text: "page threw after changing copper" } }
        : { result: { value: { __ok: true, result: true } } };
      socket.send(JSON.stringify({ id: command.id, result }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
  const env = { ...process.env, EASYEDA_CDP_PORT: String(port), EASYEDA_CDP_HOST: "127.0.0.1" };
  delete env.EASYEDA_CHROME_TABS_MCP;
  const client = new Client({ name: "native-no-replay-test", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: ["--v8-pool-size=1", entry], env, stderr: "pipe" });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: "eda_call", arguments: { namespace: "pcb_PrimitiveLine", method: "create", args: [] } });
    if (scenario === "normal close") {
      assert.notEqual(result.isError, true);
      assert.deepEqual(JSON.parse(result.content[0].text), { __ok: true, result: true });
    } else {
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, scenario === "page exception"
        ? /page threw after changing copper/ : /SDK request was not sent: Focus emulation unavailable/);
    }
    assert.equal(operations, scenario === "focus setup failure" ? 0 : 1);
  } finally {
    await client.close();
    for (const socket of sockets) socket.terminate();
    await new Promise(resolve => ws.close(resolve));
    await new Promise(resolve => server.close(resolve));
  }
  assert.deepEqual(focus, [true, false]);
});
}
