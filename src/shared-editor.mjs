import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Errors chrome-tab-mcp raises before a command reaches the page: the session's lease lapsed (idle_timeout), it was
// detached, or the bridge restarted and no longer knows it. The command did not run, so it is safe to attach again
// and send it once more. "Debugger detached while command was running" and timeouts are ambiguous: never replayed.
export const NOT_SENT = /Debugger session (detached: |is detached|expired)|Unknown session or session belongs/;
const RENEW_MARGIN_MS = 15000;

// Reuse a user-shared EDA tab without enabling a Chrome debugging port.
export function sharedEditor(entry, { now = Date.now } = {}) {
  let client, session, connecting, ttlMs = 0, lastUse = 0;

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
    ttlMs = ttl_seconds * 1000;
    lastUse = now();
  }

  async function ensureSession() {
    // the lease lapses after ttl without a command: start a fresh one instead of failing the first call after a pause
    if (session && now() - lastUse > ttlMs - RENEW_MARGIN_MS) await close();
    if (session) return;
    connecting ??= connect().catch(async (error) => {
      await close();
      throw error;
    }).finally(() => { connecting = undefined; });
    await connecting;
  }

  return {
    async send(method, params) {
      for (let attempt = 0; ; attempt++) {
        await ensureSession();
        const id = session;
        lastUse = now(); // chrome-tab-mcp renews the lease when the command starts
        try {
          return await call("send_cdp", { session_id: id, method, params, timeout_ms: 55000 });
        } catch (error) {
          const message = String(error?.message || error);
          // drop the session only if no concurrent call has replaced it already
          if (/detach|disconnect|unknown session|expired|timed out|timeout/i.test(message) && session === id) await close();
          if (attempt === 0 && NOT_SENT.test(message)) continue; // never ran: attach again and send it once more
          throw error;
        }
      }
    },
    close
  };
}
