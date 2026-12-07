import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Reuse a user-shared EDA tab without enabling a Chrome debugging port.
export function sharedEditor(entry) {
  let client, session, connecting;

  async function call(name, args) {
    const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 65000 });
    const value = response.content?.[0]?.text;
    if (response.isError || typeof value !== "string") throw new Error(value || name + " failed");
    return JSON.parse(value);
  }

  async function close() {
    const id = session;
    session = undefined;
    if (client && id) await call("detach_tab", { session_id: id }).catch(() => {});
    if (client) await client.close().catch(() => {});
    client = undefined;
  }

  async function connect() {
    client = new Client({ name: "easyeda-shared-editor", version: "1.0.0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], stderr: "ignore" }));
    const { profiles } = await call("list_profiles", {});
    const matches = [];
    const selectedProfile = process.env.EASYEDA_PROFILE_ID;
    const selectedTab = process.env.EASYEDA_SHARED_TAB_ID;
    for (const profile of profiles) {
      if (selectedProfile && profile.profile_id !== selectedProfile) continue;
      const { tabs } = await call("list_tabs", { profile_id: profile.profile_id });
      for (const tab of tabs) {
        if (selectedTab && String(tab.tab_id) !== selectedTab) continue;
        if (!URL.canParse(tab.url)) continue;
        const url = new URL(tab.url);
        if (url.origin === "https://pro.lceda.cn" && url.pathname.replace(/\/$/, "") === "/editor") {
          matches.push({ profile_id: profile.profile_id, tab_id: tab.tab_id });
        }
      }
    }
    if (matches.length !== 1) {
      throw new Error(`Expected one shared pro.lceda.cn/editor tab, found ${matches.length}. Select EASYEDA_PROFILE_ID and EASYEDA_SHARED_TAB_ID.`);
    }
    const rawTtl = Number(process.env.EASYEDA_ATTACH_TTL || 600);
    const ttl_seconds = Math.min(1800, Math.max(30, Number.isFinite(rawTtl) ? Math.round(rawTtl) : 600));
    session = (await call("attach_tab", { ...matches[0], ttl_seconds })).session_id;
  }

  return {
    async send(method, params) {
      if (!session) {
        connecting ??= connect().catch(async error => {
          await close();
          throw error;
        }).finally(() => { connecting = undefined; });
        await connecting;
      }
      // Never replay an ambiguous edit after a timeout or detachment.
      try {
        return await call("send_cdp", { session_id: session, method, params, timeout_ms: 55000 });
      } catch (error) {
        if (/detach|disconnect|unknown session|expired|timed out|timeout/i.test(String(error))) await close();
        throw error;
      }
    },
    close
  };
}
