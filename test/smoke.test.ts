// Dependency-free smoke tests run against BUILT dist/ (see README).
// Run: npm run build && node --experimental-strip-types --test test/smoke.test.ts
// Erasable TS only (interfaces / type annotations / `as`): no enums, no namespaces,
// no parameter properties — so Node's strip-types can execute this file directly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createBridge } from "../dist/bridge.js";
import { gate } from "../dist/tools.js";

const root: string = resolve(import.meta.dirname, "..");

// Bridge now always requires a token: pin a deterministic env token and wrap
// fetch so loopback calls carry it.
const TEST_TOKEN = "smoke-test-token";
process.env.ROBLOX_MCP_TOKEN = TEST_TOKEN;
const realFetch = globalThis.fetch;
const fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.includes("127.0.0.1:") && !url.includes("localhost:")) return realFetch(input, init);
  const headers = new Headers(init?.headers);
  if (!headers.has("x-roblox-mcp-token")) headers.set("x-roblox-mcp-token", TEST_TOKEN);
  return realFetch(input, { ...init, headers });
}) as typeof fetch;

interface PollJob { id: string; kind: string; payload: unknown; timeoutMs: number }
interface FakeResult { ok: boolean; value?: unknown; error?: string }

const PINNED_TOOLS: string[] = [
  "executor_capabilities",
  "executor_execute",
  "executor_status",
  "instance_tree",
  "instance_search",
  "instance_properties",
  "instance_find",
  "class_histogram",
  "services_inventory",
  "game_explorer_report",
  "remote_list",
  "remote_spy_start",
  "remote_spy_stop",
  "remote_events",
  "script_list",
  "script_search",
  "script_decompile",
  "screenshot",
  "click",
  "key_press",
  "type_text",
  "console_read",
  "console_clear",
  "snapshot_take",
  "snapshot_diff",
  "wait_for",
  "game_notes_save",
  "game_notes_get",
  "game_notes_search",
  "host_list_roblox",
  "host_focus_roblox",
  "host_restart_roblox",
  "host_launch_uri",
  "host_screenshot",
  "host_click",
  "host_key",
  "host_type",
  "roblox_place_info",
  "roblox_servers",
  "roblox_search_games",
  "roblox_server_pick",
  "roblox_join_server",
  "game_info",
  "teleport_to_place",
  "server_hop",
  "remote_spy_poll",
  "client_select",
  "script_library_save",
  "script_library_list",
  "script_library_run",
  "executor_selftest",
  "executor_tools_status",
  "game_tree_render",
  "script_beautify",
  "script_outline",
  "game_profile_report",
  "remote_inventory",
  "script_analyze",
  "bytecode_constants",
  "bytecode_disasm",
  "game_profile",
  "remote_shadow_start",
  "remote_shadow_stop",
  "remote_shadow_events",
  "remote_shadow_query",
  "scripts_harvest",
  "coverage_report",
  "drawing_create", "drawing_update", "drawing_remove", "drawing_list",
  "ws_connect", "ws_send", "ws_poll", "ws_close",
  "getconnections", "search_gc", "saveinstance_export", "telemetry",
  "instance_set_properties", "instance_create", "instance_destroy", "instance_undo",
  "host_close_roblox", "world_to_screen", "tool_search",
  "remote_fire", "watch_start", "watch_stop", "watch_events", "watch_list",
  "job_start", "job_status", "job_cancel", "scripts_search_corpus", "saveinstance_retrieve", "saveinstance_bytecode_extract",
  "remote_schema", "game_dump", "autoexec_install", "screenshot_diff", "profile_prune",
  "fpscap_get", "fpscap_set", "thread_identity_get", "thread_identity_set", "actors_list",
  "metatable_inspect", "hidden_props", "signal_extras", "teleport_queue_read", "teleport_queue_clear",
  "script_provenance", "status_pill",
  "roblox_charts", "asset_info", "executor_compat", "host_video_capture",
  "client_alias",
  "executor_compile", "reference_graph", "game_brief",
  "flow_recorder", "bookmark", "api_lookup",
  "ui_text", "dead_remotes",
  "remote_template", "heap_strings", "registry_find",
  // FIX-15 wiring tools.
  "bridge_attach", "wait_for_client", "network_list", "network_fire", "script_grep",
  "registry_table", "connections_of", "upvalues", "remote_watch", "job_poll",
  // ai-assistance tools (19).
  "screen_to_world", "module_dump", "modules_list", "gui_buttons", "nil_instances", "gethui_tree",
  "mouse_move", "mouse_button", "players_snapshot", "workspace_raycast",
  "function_info", "function_constants", "function_protos", "genv_get", "genv_set",
  "script_session_start", "script_session_stop", "script_session_list", "hook_inventory",
  // Epic2 Audit-A tools (18; 177 registered).
  "http_request", "file_read", "file_write", "file_list",
  "firesignal", "fireclickdetector", "fireproximityprompt", "firetouchinterest", "replicatesignal",
  "teleport_queue_write", "clipboard_read", "clipboard_write", "crypt_op",
  "getinstances", "getloadedmodules", "getrunnablescripts", "compareinstances", "identifyexecutor",
];

// 60 prior names (50 legacy/host/web/library/explorer + 2 meta + 5 presentation
// + 3 DISCOVER) plus the 6 COVERAGE tools = 66, plus 18 fix18 named tools +
// tool_search meta = 85 registered, plus 10 FIX-8 wiring tools = 112, plus bytecode_disasm = 113, plus 4 round3 tools = 118 registered (client_alias), plus executor_compile/reference_graph/game_brief = 121, plus flow_recorder/bookmark/api_lookup = 124, plus ui_text/dead_remotes = 126.
// At startup (default dynamic tools, no client on win32) the 8 capability-gated
// client-job tools plus the 4 explorer client-job tools plus the 4 presentation
// client-job tools plus script_analyze/bytecode_constants plus the 4 COVERAGE
// client-jobs (remote_shadow_start/stop/events, scripts_harvest) are hidden,
// while game_explorer_report, game_profile_report, game_profile,
// remote_shadow_query and coverage_report (server-side) stay listed, plus
// FIX-8 server-side tools (job x3, watch x4, scripts_search_corpus,
// saveinstance_retrieve) stay listed, while remote_fire alone is the FIX-8
// client-job hidden pre-connect (executor_compile gated on loadstring), leaving 89 listed on win32 after Epic2 (177 registered - 88 gated; the 18 Epic2 tools add three startup-listed server-side file tools and fifteen gated client jobs; after ai-assistance it was 86 listed, 159 registered, 73 gated, the 19 ai-assistance tools adding nine listed — screen_to_world server-side, module_dump/modules_list/gui_buttons/players_snapshot/workspace_raycast/hook_inventory and script_session_stop/list alwaysListed — and ten gated client jobs); ROBLOX_MCP_DYNAMIC_TOOLS=0
// lists all 177. Expected sets are derived from dist/probe/requirements.js
// below.
const GATED_TOOLS: string[] = [
  "remote_spy_start", "remote_spy_stop", "remote_events", "script_decompile",
  "click", "key_press", "type_text",
  "instance_properties", "instance_find", "class_histogram", "services_inventory",
  "game_tree_render", "script_beautify", "script_outline", "remote_inventory",
  "script_analyze", "bytecode_constants", "bytecode_disasm",
  "remote_shadow_start", "remote_shadow_stop", "remote_shadow_events", "scripts_harvest",
  "drawing_create", "drawing_update", "drawing_remove", "drawing_list",
  "ws_connect", "ws_send", "ws_poll", "ws_close",
  "getconnections", "search_gc", "telemetry",
  "instance_set_properties", "instance_create", "instance_destroy", "instance_undo",
  "heap_strings", "registry_find",
  "remote_fire", "executor_compile",
  "game_dump", "fpscap_get", "fpscap_set", "thread_identity_get", "thread_identity_set",
  "actors_list", "metatable_inspect", "hidden_props", "signal_extras",
  "teleport_queue_read", "teleport_queue_clear", "script_provenance", "status_pill",
  "flow_recorder", "bookmark", "ui_text",
  // FIX-15 loader-backed client jobs (4 capability-gated + 2 connection-gated).
  "network_list", "network_fire", "script_grep", "registry_table", "connections_of", "upvalues",
  // ai-assistance capability-gated client jobs (10; the other 9 new tools are
  // startup-listed: screen_to_world server-side, module_dump/modules_list/
  // gui_buttons/players_snapshot/workspace_raycast/hook_inventory and
  // script_session_stop/list alwaysListed scan-exists).
  "nil_instances", "gethui_tree", "mouse_move", "mouse_button",
  "function_info", "function_constants", "function_protos", "genv_get", "genv_set", "script_session_start",
  // Epic2 Audit-A capability-gated client jobs (15; file_read/file_write/
  // file_list are server-side and startup-listed).
  "http_request", "firesignal", "fireclickdetector", "fireproximityprompt", "firetouchinterest",
  "replicatesignal", "teleport_queue_write", "clipboard_read", "clipboard_write", "crypt_op",
  "getinstances", "getloadedmodules", "getrunnablescripts", "compareinstances", "identifyexecutor",
];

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

async function startBridge(): Promise<{ bridge: ReturnType<typeof createBridge>; base: string }> {
  const port: number = await freePort();
  const bridge = createBridge(port);
  await bridge.start();
  return { bridge, base: `http://127.0.0.1:${port}` };
}

// Fake Luau client: submit is pending, one long-poll delivers the job, then POST /result.
async function fakeRoundTrip(
  base: string,
  jobPromise: Promise<{ ok: boolean; value?: unknown; error?: string }>,
  result: FakeResult,
): Promise<{ ok: boolean; value?: unknown; error?: string }> {
  const pollRes: Response = await fetch(`${base}/poll?client_key=smoke-test`);
  assert.equal(pollRes.status, 200, `poll status ${pollRes.status}`);
  const job = (await pollRes.json()) as PollJob;
  assert.equal(typeof job.id, "string");
  assert.ok(job.id.length > 0);
  const postRes: Response = await fetch(`${base}/result`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: job.id, client_key: "smoke-test", ...result }),
  });
  assert.equal(postRes.status, 200, `result status ${postRes.status}`);
  return jobPromise;
}

test("bridge fake-Luau round-trip resolves submitted value", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const result = await fakeRoundTrip(base, bridge.submitJob("execute", { code: "return 42" }, 5000), { ok: true, value: 42 });
    assert.equal(result.ok, true);
    assert.equal(result.value, 42);
  } finally {
    await bridge.stop();
  }
});

test("bridge error path resolves ok:false with client error", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const result = await fakeRoundTrip(base, bridge.submitJob("execute", { code: "error('boom')" }, 5000), { ok: false, error: "boom" });
    // Actual bridge behaviour: submitJob RESOLVES with {ok:false,error} (tools.ts maps it to isError).
    assert.equal(result.ok, false);
    assert.match(String(result.error), /boom/);
  } finally {
    await bridge.stop();
  }
});

test("capabilities ingest via POST/GET and gate() blocks/passes", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const fakeReport: { present: Record<string, string>; missing: string[] } = {
      present: { getgenv: "function" },
      missing: ["decompile"],
    };
    const postRes: Response = await fetch(`${base}/capabilities`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(fakeReport),
    });
    assert.equal(postRes.status, 200);
    const posted = (await postRes.json()) as { ok: boolean; capabilities: { present: Record<string, string>; missing: string[] } };
    assert.equal(posted.ok, true);
    assert.equal(posted.capabilities.present.getgenv, "function");
    assert.deepEqual(posted.capabilities.missing, ["decompile"]);

    const getRes: Response = await fetch(`${base}/capabilities`);
    assert.equal(getRes.status, 200);
    const got = (await getRes.json()) as { ok: boolean; capabilities: { present: Record<string, string> } };
    assert.equal(got.capabilities.present.getgenv, "function");

    const report = bridge.getCapabilities();
    assert.ok(report);
    // gate() semantics: requirement list is alternatives (any-of), checked against report.present.
    const blocked = gate(["decompile", "getscriptbytecode"], report);
    assert.equal(blocked.ok, false);
    assert.match(String(blocked.message), /decompile/);
    const passes = gate(["getgenv"], report);
    assert.equal(passes.ok, true);
    const noScan = gate(["getgenv"], null);
    assert.equal(noScan.ok, false);
    assert.equal(noScan.noScan, true);
  } finally {
    await bridge.stop();
  }
});

test("GET /loader.lua returns 200 and contains BRIDGE_URL", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const res: Response = await fetch(`${base}/loader.lua`);
    assert.equal(res.status, 200);
    const text: string = await res.text();
    assert.match(text, /BRIDGE_URL/);
  } finally {
    await bridge.stop();
  }
});

test("stdlib resolver resolves getgenv present / decompile missing (if dist/capabilities.js exists)", { timeout: 15000 }, async (t) => {
  const capPath: string = resolve(root, "dist/capabilities.js");
  if (!existsSync(capPath)) {
    t.skip("dist/capabilities.js not built; resolver test skipped without blocking");
    return;
  }
  const mod = (await import("../dist/capabilities.js")) as {
    resolveCapabilities: (report: unknown) => { resolved: Record<string, { status: string }> };
  };
  const resolution = mod.resolveCapabilities({
    executor: "fake",
    scannedAt: new Date().toISOString(),
    present: { getgenv: "function" },
    missing: ["decompile"],
  });
  assert.equal(resolution.resolved.getgenv?.status, "present");
  assert.equal(resolution.resolved.decompile?.status, "missing");
});

async function listToolsViaStdio(extraEnv: Record<string, string>): Promise<string[]> {
  const port: number = await freePort();
  const env: Record<string, string> = { ...(process.env as Record<string, string>), ROBLOX_MCP_PORT: String(port), ROBLOX_MCP_TOKEN: TEST_TOKEN, ...extraEnv };
  const child = spawn(process.execPath, [resolve(root, "dist/server.js")], {
    cwd: root,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const byId = new Map<number, unknown>();
    const waiters = new Map<number, (v: unknown) => void>();
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { id?: number };
          if (typeof msg.id === "number") {
            byId.set(msg.id, msg);
            waiters.get(msg.id)?.(msg);
            waiters.delete(msg.id);
          }
        } catch { /* ignore non-JSON stdout noise */ }
      }
    });
    const waitFor = (id: number): Promise<unknown> =>
      Promise.resolve(byId.get(id)).then((v) => v ?? new Promise<unknown>((res) => waiters.set(id, res)));
    const send = (obj: unknown): void => { child.stdin.write(JSON.stringify(obj) + "\n"); };

    send({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke", version: "0.1.0" } },
    });
    const initRes = (await waitFor(1)) as { result?: unknown };
    assert.ok(initRes.result, "initialize returned a result");

    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const listRes = (await waitFor(2)) as { result?: { tools?: { name: string }[] } };
    const names: string[] = (listRes.result?.tools ?? []).map((tool) => tool.name);
    return names;
  } finally {
    child.kill();
    // Give SIGTERM handler (bridge stop) a beat; hard-kill if still alive.
    await new Promise<void>((res) => {
      const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } res(); }, 3000);
      child.once("exit", () => { clearTimeout(timer); res(); });
    });
  }
}

test("stdio tools/list at startup (dynamic, no client) returns exactly the requirements-derived always-on set (89 on win32)", { timeout: 30000 }, async () => {
  const mod = (await import("../dist/probe/requirements.js")) as {
    TOOL_REQUIREMENTS: Record<string, { tool: string }>;
    evaluateTool: (req: never, ctx: { platform: string; clientPresent: boolean }) => { enabled: boolean };
  };
  const reqs = Object.values(mod.TOOL_REQUIREMENTS);
  const expected: string[] = reqs
    .filter((req) => mod.evaluateTool(req as never, { platform: process.platform, clientPresent: false }).enabled)
    .map((req) => req.tool);
  const gated: string[] = reqs.map((r) => r.tool).filter((name) => !expected.includes(name));
  // Pin the derivation itself: the gated complement must be exactly GATED_TOOLS
  // (prior gated + remote_fire + executor_compile; game_explorer_report,
  // game_profile_report, game_profile, remote_shadow_query, coverage_report
  // and the FIX-8 server-side tools incl. watch x4 / job x3 are listed).
  assert.deepEqual([...gated].sort(), [...GATED_TOOLS].sort());
  assert.ok(expected.includes("game_explorer_report"), "game_explorer_report listed pre-connect (server-side)");
  assert.ok(expected.includes("game_profile_report"), "game_profile_report listed pre-connect (server-side)");
  assert.ok(expected.includes("game_profile"), "game_profile listed pre-connect (server-side)");
  assert.ok(expected.includes("remote_shadow_query"), "remote_shadow_query listed pre-connect (server-side)");
  assert.ok(expected.includes("coverage_report"), "coverage_report listed pre-connect (server-side)");
  if (process.platform === "win32") assert.equal(expected.length, 89, `expected 89 startup tools, derived ${expected.length}`);
  assert.ok(expected.includes("remote_template"), "remote_template listed pre-connect (server-side)");
  const names: string[] = await listToolsViaStdio({});
  assert.equal(names.length, expected.length, `expected ${expected.length} tools, got ${names.length}: ${names.join(",")}`);
  assert.deepEqual([...names].sort(), [...expected].sort());
});

test("stdio tools/list with ROBLOX_MCP_DYNAMIC_TOOLS=0 returns all 177 registered tools", { timeout: 30000 }, async () => {
  const names: string[] = await listToolsViaStdio({ ROBLOX_MCP_DYNAMIC_TOOLS: "0" });
  // PINNED_TOOLS is the full 177-name registered set; dynamic-off list equals it.
  assert.equal(names.length, 177, `expected 177 tools, got ${names.length}: ${names.join(",")}`);
  assert.ok(names.includes("bytecode_disasm"), "bytecode_disasm listed with dynamic tools off");
  assert.deepEqual([...names].sort(), [...PINNED_TOOLS].sort());
});
