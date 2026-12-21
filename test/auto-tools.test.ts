// Dynamic tool enable/disable integration tests (probe-driven registry).
// In-process McpServer + SDK Client over InMemoryTransport (robust observable
// route for list_changed: Client.setNotificationHandler with
// ToolListChangedNotificationSchema), a REAL Bridge on a free port, and a
// fake loader that polls /poll and answers probe execute jobs.
// Run: npm run build && node --experimental-strip-types --test test/auto-tools.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { createBridge } from "../dist/bridge.js";
import { registerTools, installDynamicToolWiring, computeEnabled, applyEnablement } from "../dist/tools.js";
import { ProbeRunner } from "../dist/probe/runner.js";
import { ScriptLibrary } from "../dist/multi/scriptLibrary.js";

// Bridge now always requires a token: pin a deterministic env token and wrap
// fetch so loopback calls carry it.
const TEST_TOKEN = "auto-tools-test-token";
process.env.ROBLOX_MCP_TOKEN = TEST_TOKEN;
const realFetch = globalThis.fetch;
const fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.includes("127.0.0.1:") && !url.includes("localhost:")) return realFetch(input, init);
  const headers = new Headers(init?.headers);
  if (!headers.has("x-roblox-mcp-token")) headers.set("x-roblox-mcp-token", TEST_TOKEN);
  return realFetch(input, { ...init, headers });
}) as typeof fetch;

interface LoaderState { failDecompile: boolean; failDrawing: boolean; hooksPresent: boolean }
interface CallOut { text: string; json: Record<string, unknown>; isError?: boolean }

function sleep(ms: number): Promise<void> { return new Promise<void>((r) => setTimeout(r, ms)); }

function freePort(): Promise<number> {
  return new Promise<number>((res, rej) => {
    const srv = createServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => res(port));
    });
  });
}

async function makeEnv(opts: { dynamicTools?: boolean } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "rblx-autotools-"));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const bridge = createBridge(port);
  await bridge.start();
  const server = new McpServer({ name: "roblox-mcp-test", version: "0.0.0" });
  const probeRunner = new ProbeRunner({ bridge, bridgeUrl: base });
  const probeReports = new Map();
  const capabilitiesByClient = new Map();
  const library = new ScriptLibrary({ bridge: bridge as never, storeDir: dir, env: {} });
  const handles = registerTools(server, bridge as never, {
    platform: "win32",
    library: library as never,
    probeRunner,
    probeReports,
    capabilitiesByClient,
    ...(opts.dynamicTools !== undefined ? { dynamicTools: opts.dynamicTools } : {}),
    host: {
      listRoblox: async () => [], focus: async () => ({}), restart: async () => ({}),
      launchUri: async () => ({}), sendClick: async () => ({}), sendKey: async () => ({}),
      sendType: async () => ({}), captureWindow: async () => ({ mimeType: "image/png", dataBase64: "QQ==", width: 1, height: 1 }),
    } as never,
    web: {
      placeInfo: async () => ({}), servers: async () => [], serversPage: async () => ({}),
      searchGames: async () => [], pickServer: async () => ({}),
    } as never,
  });
  const wiring = installDynamicToolWiring({
    server, bridge, handles, probeRunner, probeReports, capabilitiesByClient, platform: "win32",
    ...(opts.dynamicTools !== undefined ? { dynamicTools: opts.dynamicTools } : {}),
  });

  const client = new Client({ name: "auto-tools-test", version: "0.0.0" });
  let listChanged = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { listChanged += 1; });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const state: LoaderState = { failDecompile: false, failDrawing: false, hooksPresent: false };
  const abort = new AbortController();
  async function loaderLoop(): Promise<void> {
    while (!abort.signal.aborted) {
      try {
        const res = await fetch(`${base}/poll?client_key=${encodeURIComponent("Solara#1")}`, { signal: abort.signal });
        if (res.status === 204) continue;
        if (!res.ok) { await sleep(20); continue; }
        const job = await res.json() as { id: string; kind: string; payload?: { code?: string } };
        const code = String(job.payload?.code ?? "");
        const m = code.match(/-- probe:(\S+)/);
        let value: unknown = { echo: job.kind };
        if (job.kind === "execute" && m) {
          const id = m[1] ?? "";
          let ok = true;
          if (id === "probe.hooks_presence") ok = state.hooksPresent;
          if (id === "probe.decompile_first_script") ok = !state.failDecompile;
          // No registered tool is gated on probe.drawing_new_temp in
          // src/probe/requirements.ts; its failure is asserted via the
          // tools_status probe summary, while the decompile behavioral
          // failure (same deep tier) asserts the disable mechanism.
          if (id === "probe.drawing_new_temp") ok = !state.failDrawing;
          value = { ok, detail: `fake:${id}` };
        }
        await fetch(`${base}/result`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: job.id, ok: true, value, client_key: "Solara#1" }),
        });
      } catch {
        if (abort.signal.aborted) break;
        await sleep(20);
      }
    }
  }
  let loaderPromise: Promise<void> | null = null;
  function startLoader(): void { if (!loaderPromise) loaderPromise = loaderLoop(); }

  async function listNames(): Promise<string[]> {
    const r = await client.listTools();
    return r.tools.map((t) => t.name);
  }
  async function waitForList(pred: (names: string[]) => boolean, what: string): Promise<string[]> {
    const deadline = Date.now() + 12_000;
    let last: string[] = [];
    while (Date.now() < deadline) {
      last = await listNames();
      if (pred(last)) return last;
      await sleep(100);
    }
    throw new Error(`timeout waiting for tools/list (${what}); last=${last.join(",")}`);
  }
  async function callTool(name: string, args: Record<string, unknown> = {}): Promise<CallOut> {
    const r = await client.callTool({ name, arguments: args }) as { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
    const text = String(r.content?.[0]?.text ?? "");
    let json: Record<string, unknown> = {};
    try { json = JSON.parse(text) as Record<string, unknown>; } catch { json = { raw: text }; }
    return { text, json, isError: r.isError === true };
  }
  async function cleanup(): Promise<void> {
    abort.abort();
    try { wiring.dispose(); } catch { /* ignore */ }
    try { await client.close(); } catch { /* ignore */ }
    try { await server.close(); } catch { /* ignore */ }
    if (loaderPromise) { try { await loaderPromise; } catch { /* ignore */ } }
    try { await bridge.stop(); } catch { /* ignore */ }
    await rm(dir, { recursive: true, force: true });
  }
  return { bridge, base, server, client, handles, wiring, state, startLoader, listNames, waitForList, callTool, cleanup, listChanged: () => listChanged };
}

test("dynamic tools: pessimistic startup -> Solara caps+probes enable decompile -> behavioral failure disables", { timeout: 40000 }, async () => {
  const env = await makeEnv();
  try {
    // Startup: 177 registered - 88 gated = 89 listed on win32 (D11 ungates
    // saveinstance_export: pure-Luau builtin, always listed). FIX-15 adds
    // four server-side tools (bridge_attach/wait_for_client/remote_watch/
    // job_poll) and six hidden client jobs; Epic2 adds three server-side
    // file tools (listed) and fifteen gated client jobs (hidden).
    const start = await env.listNames();
    assert.equal(start.length, 89, `startup listed=${start.join(",")}`);
    assert.ok(start.includes("bridge_attach") && start.includes("wait_for_client") && start.includes("remote_watch") && start.includes("job_poll"));
    assert.ok(!start.includes("network_list") && !start.includes("network_fire") && !start.includes("script_grep"), "FIX-15 loader jobs hidden at startup");
    assert.ok(start.includes("remote_template") && !start.includes("heap_strings"), "remote_template listed / heap_strings hidden at startup");
    assert.ok(start.includes("dead_remotes") && !start.includes("ui_text"), "dead_remotes listed / ui_text hidden at startup");
    assert.ok(start.includes("screenshot"), "screenshot server-side listed at startup (host fallback)");
    assert.ok(start.includes("roblox_charts") && start.includes("asset_info") && start.includes("executor_compat") && start.includes("host_video_capture"), "round3 tools listed at startup on win32");
    assert.ok(start.includes("job_start") && start.includes("watch_start") && start.includes("scripts_search_corpus") && start.includes("saveinstance_retrieve"), "FIX-8 server-side tools listed at startup");
    assert.ok(!start.includes("remote_fire"), "FIX-8 client-job remote_fire hidden at startup");
    assert.ok(start.includes("host_screenshot"), "host tool present on win32");
    assert.ok(start.includes("host_close_roblox") && start.includes("world_to_screen") && start.includes("tool_search"), "fix18 always-listed tools present at startup");
    assert.ok(!start.includes("drawing_create") && !start.includes("instance_undo"), "fix18 gated tools hidden at startup");
    assert.ok(start.includes("executor_selftest") && start.includes("executor_tools_status"), "meta tools always listed");
    assert.ok(start.includes("executor_capabilities"), "scan trigger listed");
    assert.ok(start.includes("game_explorer_report"), "server-side explorer report always listed");
    assert.ok(start.includes("game_profile_report"), "server-side profile report always listed");
    assert.ok(start.includes("game_profile"), "server-side game_profile always listed");
    assert.ok(start.includes("saveinstance_export"), "D11: saveinstance_export always listed pre-connect (pure-Luau builtin)");
    for (const gated of ["script_decompile", "remote_spy_start", "remote_spy_stop", "remote_events", "click", "key_press", "type_text", "instance_properties", "instance_find", "class_histogram", "services_inventory", "game_tree_render", "script_beautify", "script_outline", "remote_inventory", "script_analyze", "bytecode_constants", "bytecode_disasm", "remote_shadow_start", "remote_shadow_stop", "remote_shadow_events", "scripts_harvest"]) {
      assert.ok(!start.includes(gated), `${gated} absent at startup`);
    }

    // Fake loader connects (polling session), then POSTs Solara-like caps:
    // decompile present, hooks absent.
    env.startLoader();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && env.bridge.listClients().length === 0) await sleep(50);
    assert.ok(env.bridge.listClients().length > 0, "loader session registered");
    const post = await fetch(`${env.base}/capabilities`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_key: "Solara#1", executor: "Solara", scannedAt: new Date().toISOString(),
        present: { decompile: "function", getscriptbytecode: "function", getscripts: "function", Drawing: "table", screenshot: "function", VirtualInputManager: "table", getgenv: "function" },
        missing: ["hookmetamethod", "hookfunction"],
      }),
    });
    assert.equal(post.status, 200);

    const after = await env.waitForList((n) => n.includes("script_decompile"), "script_decompile enabled");
    assert.ok(!after.includes("remote_spy_start") && !after.includes("remote_spy_stop") && !after.includes("remote_events"), "hook tools stay excluded (hooks absent)");
    assert.ok(env.listChanged() >= 1, `list_changed observed via SDK client handler (count=${env.listChanged()})`);

    // Disabled tool call is rejected by the SDK (isError result).
    let disabledText = "";
    try {
      const r = await env.callTool("remote_spy_start", {});
      disabledText = r.text;
      assert.equal(r.isError, true);
    } catch (e) {
      disabledText = e instanceof Error ? e.message : String(e);
    }
    assert.match(disabledText, /disabled/, "disabled call rejected");

    // tools_status carries the capability reason for the hook tools.
    const st1 = await env.callTool("executor_tools_status");
    const tools1 = st1.json.tools as Array<{ name: string; enabled: boolean; reasons: string[] }>;
    assert.equal(st1.json.dynamicTools, true);
    assert.equal(tools1.find((t) => t.name === "script_decompile")?.enabled, true);
    const spy = tools1.find((t) => t.name === "remote_spy_start");
    assert.equal(spy?.enabled, false);
    assert.ok((spy?.reasons ?? []).some((r) => r.includes("hookmetamethod")), `spy reasons=${(spy?.reasons ?? []).join(";")}`);

    // Behavioral probe failure (deep selftest): Drawing probe fails AND the
    // decompile behavioral probe fails -> script_decompile disabled with reason.
    env.state.failDecompile = true;
    env.state.failDrawing = true;
    // The runner coalesces same-client runs, so a background non-deep refresh
    // still in flight (list polls trigger these) makes a deep selftest return
    // "behavioral_not_run" skipped entries. Retry until the behavioral tier
    // actually ran for this client.
    const deepDeadline = Date.now() + 10_000;
    let self = await env.callTool("executor_selftest", { deep: true });
    let probes = self.json.probes as Array<{ name: string; status: string }>;
    const behavioralSkipped = (ps: Array<{ name: string; status: string }>) =>
      ["probe.decompile_first_script", "probe.drawing_new_temp"].some((n) => ps.find((p) => p.name === n)?.status === "skipped");
    while (Date.now() < deepDeadline && behavioralSkipped(probes)) {
      await sleep(200);
      self = await env.callTool("executor_selftest", { deep: true });
      probes = self.json.probes as Array<{ name: string; status: string }>;
    }
    assert.equal(self.json.ok, true, `selftest body=${self.text.slice(0, 400)}`);
    assert.equal(probes.find((p) => p.name === "probe.decompile_first_script")?.status, "fail");
    assert.equal(probes.find((p) => p.name === "probe.drawing_new_temp")?.status, "fail");

    const afterFail = await env.waitForList((n) => !n.includes("script_decompile"), "script_decompile disabled after behavioral failure");
    assert.ok(!afterFail.includes("script_decompile"));
    const st2 = await env.callTool("executor_tools_status");
    const tools2 = st2.json.tools as Array<{ name: string; enabled: boolean; reasons: string[] }>;
    const dec = tools2.find((t) => t.name === "script_decompile");
    assert.equal(dec?.enabled, false);
    assert.ok((dec?.reasons ?? []).some((r) => r.includes("behavioral probe failed: probe.decompile_first_script")), `dec reasons=${(dec?.reasons ?? []).join(";")}`);
    const probesByClient = st2.json.probes as Record<string, { results: Record<string, string> }>;
    assert.equal(probesByClient["Solara#1"]?.results["probe.drawing_new_temp"], "fail", "drawing probe failure recorded in tools_status");
  } finally {
    await env.cleanup();
  }
});

test("dynamic tools off (ROBLOX_MCP_DYNAMIC_TOOLS=0 escape): all 177 listed at startup", { timeout: 20000 }, async () => {
  const env = await makeEnv({ dynamicTools: false });
  try {
    const names = await env.listNames();
    assert.equal(names.length, 177, `listed=${names.join(",")}`);
    assert.ok(names.includes("script_decompile") && names.includes("remote_spy_start"));
  } finally {
    await env.cleanup();
  }
  // computeEnabled honours the env escape directly; applyEnablement is a no-op.
  const saved = process.env.ROBLOX_MCP_DYNAMIC_TOOLS;
  process.env.ROBLOX_MCP_DYNAMIC_TOOLS = "0";
  try {
    const ev = computeEnabled({ platform: "win32", clients: [], authoritativeKey: null });
    assert.equal(ev.dynamicTools, false);
    assert.equal(ev.tools.length, 177);
    assert.ok(ev.tools.every((t) => t.enabled));
    let enables = 0;
    const handle = { enabled: false, enable() { enables += 1; this.enabled = true; }, disable() { this.enabled = false; } };
    const res = applyEnablement(new Map([["script_decompile", handle]]), ev.tools, { dynamicTools: false });
    assert.deepEqual(res.changed, []);
    assert.equal(enables, 0, "applyEnablement no-op when dynamic tools off");
  } finally {
    if (saved === undefined) delete process.env.ROBLOX_MCP_DYNAMIC_TOOLS;
    else process.env.ROBLOX_MCP_DYNAMIC_TOOLS = saved;
  }
});
