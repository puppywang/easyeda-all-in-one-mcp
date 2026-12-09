// Minimal stand-in for chrome-tab-mcp, for test/shared-editor.test.mjs. State lives in the JSON file named by
// FAKE_STATE (a reconnect starts a new process): { sendResults: ["ok" | "err:<message>", ...], log: [...] }.
import { readFileSync, writeFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const file = process.env.FAKE_STATE;
const load = () => JSON.parse(readFileSync(file, "utf-8"));
const save = (s) => writeFileSync(file, JSON.stringify(s));
const ok = (v) => ({ content: [{ type: "text", text: JSON.stringify(v) }] });
const fail = (message) => ({ isError: true, content: [{ type: "text", text: message }] });
let attaches = 0;

const server = new McpServer({ name: "fake-chrome-tab-mcp", version: "0.0.0" });
const tool = (name, shape, fn) => server.registerTool(name, { inputSchema: shape }, async (a) => {
  const s = load();
  s.log.push({ name, args: a });
  save(s);
  return fn(a, s);
});

tool("list_profiles", {}, () => ok({ profiles: [{ profile_id: "p1" }] }));
tool("list_tabs", { profile_id: z.string() }, () => ok({ tabs: [{ tab_id: 7, url: "https://pro.lceda.cn/editor#id=x" }] }));
tool("attach_tab", { profile_id: z.string(), tab_id: z.number(), ttl_seconds: z.number() },
  () => ok({ session_id: `s${process.pid}-${++attaches}` }));
tool("detach_tab", { session_id: z.string() }, () => ok({ detached: true }));
tool("send_cdp", { session_id: z.string(), method: z.string(), params: z.any(), timeout_ms: z.number() }, (a, s) => {
  const next = s.sendResults.shift() ?? "ok";
  save(s);
  if (next && typeof next === "object") return ok({ result: { value: next.value } });
  return next === "ok" ? ok({ result: { value: a.method } }) : fail(next.slice(4));
});

await server.connect(new StdioServerTransport());
