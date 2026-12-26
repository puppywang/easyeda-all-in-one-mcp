import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// These errors mean the command did not reach the page; ambiguous timeouts are never replayed.
export const NOT_SENT = /Debugger session (detached: |is detached|expired)|Unknown session or session belongs/;
export const FOCUS_EMULATION_METHOD = "Emulation.setFocusEmulationEnabled";
const RENEW_MARGIN_MS = 15000;
const FOCUS_TIMEOUT_MS = 5000;

// Reuse a user-shared EDA tab without enabling a Chrome debugging port or moving it to the foreground.
export function sharedEditor(entry, { now = Date.now } = {}) {
  let client, session, connecting, closing, ttlMs = 0, lastUse = 0;

  async function call(name, args, { connection = client, timeout = 65000 } = {}) {
    const response = await connection.callTool({ name, arguments: args }, undefined, { timeout });
    const value = response.content?.[0]?.text;
    if (response.isError || typeof value !== "string") throw new Error(value || name + " failed");
    return JSON.parse(value);
  }

  function close() {
    if (closing) return closing;
    const connection = client, id = session;
    client = undefined;
    session = undefined;
    closing = (async () => {
      const result = { focusDisabled: false, detached: false, errors: [] };
      if (!connection) return result;
      if (id) {
        try {
          await call("send_cdp", { session_id: id, method: FOCUS_EMULATION_METHOD, params: { enabled: false },
            timeout_ms: FOCUS_TIMEOUT_MS }, { connection, timeout: FOCUS_TIMEOUT_MS + 2000 });
          result.focusDisabled = true;
        } catch (error) { result.errors.push("disable focus: " + String(error?.message || error)); }
        // Still detach if the disable response was lost or the lease is already gone.
        try {
          await call("detach_tab", { session_id: id }, { connection, timeout: FOCUS_TIMEOUT_MS + 2000 });
          result.detached = true;
        } catch (error) { result.errors.push("detach: " + String(error?.message || error)); }
      }
      try { await connection.close(); }
      catch (error) { result.errors.push("close bridge: " + String(error?.message || error)); }
      if (id && !result.focusDisabled && !result.detached) {
        console.error("[shared-editor] Could not confirm focus cleanup: " + result.errors.join("; "));
      }
      return result;
    })().finally(() => { closing = undefined; });
    return closing;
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
    try {
      session = (await call("attach_tab", { ...matches[0], ttl_seconds })).session_id;
    } catch (error) {
      if (/in use by another debugger session/i.test(error.message)) {
        throw new Error("[EDITOR_BUSY] " + error.message +
          ". Release the debugger in the owning client (e.g. Chrome Tabs detach_tab), keep the EDA tab shared and retry.");
      }
      throw error;
    }
    ttlMs = ttl_seconds * 1000;
    // EDA's async callbacks can be severely throttled while document.hidden is true.
    // The target-local emulation keeps callbacks active without Page.bringToFront.
    try {
      await call("send_cdp", { session_id: session, method: FOCUS_EMULATION_METHOD,
        params: { enabled: true }, timeout_ms: FOCUS_TIMEOUT_MS }, { timeout: FOCUS_TIMEOUT_MS + 2000 });
    } catch (error) {
      throw new Error("Could not enable EDA focus emulation; SDK request was not sent: " + String(error?.message || error));
    }
    lastUse = now();
  }

  async function ensureSession() {
    if (closing) await closing;
    // A session ID exists before focus setup finishes: concurrent callers must join setup first.
    if (connecting) { await connecting; return; }
    if (session && now() - lastUse > ttlMs - RENEW_MARGIN_MS) await close();
    if (session) return;
    connecting ??= connect().catch(async (error) => {
      await close();
      throw error;
    }).finally(() => { connecting = undefined; });
    await connecting;
  }

  return {
    async send(method, params, timeoutMs = 55000) {
      for (let attempt = 0; ; attempt++) {
        try { await ensureSession(); }
        catch (error) { error.notDispatched = true; throw error; }
        const id = session;
        lastUse = now();
        try {
          return await call("send_cdp", { session_id: id, method, params, timeout_ms: Math.min(timeoutMs, 55000) });
        } catch (error) {
          const message = String(error?.message || error);
          if (/detach|disconnect|unknown session|expired|timed out|timeout/i.test(message) && session === id) await close();
          if (attempt === 0 && NOT_SENT.test(message)) continue;
          if (NOT_SENT.test(message)) error.notDispatched = true;
          throw error;
        }
      }
    },
    close
  };
}
