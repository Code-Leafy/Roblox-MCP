// Feature-wiring tests: registerTools with a MOCKED bridge/host/web.
// No network, no PowerShell, no timers. Run after `npm run build`:
//   node --experimental-strip-types --test test/features.test.ts
// Erasable TS only (interfaces / type annotations / `as`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerTools } from "../dist/tools.js";

delete process.env.ROBLOX_MCP_TOKEN;

const OLD_TOOLS: string[] = [
  "executor_capabilities", "executor_execute", "executor_status",
  "instance_tree", "instance_search", "remote_list", "remote_spy_start",
  "remote_spy_stop", "remote_events", "script_list", "script_search",
  "script_decompile", "screenshot", "click", "key_press", "type_text",
  "console_read", "console_clear", "snapshot_take", "snapshot_diff",
  "wait_for", "game_notes_save", "game_notes_get", "game_notes_search",
];
const NEW_TOOLS: string[] = [
  "host_list_roblox", "host_focus_roblox", "host_restart_roblox", "host_launch_uri",
  "host_screenshot", "host_click", "host_key", "host_type",
  "roblox_place_info", "roblox_servers", "roblox_search_games", "roblox_server_pick",
  "roblox_join_server",
  "game_info", "teleport_to_place", "server_hop", "remote_spy_poll",
];
const MAX_TOOLS: string[] = [
  "client_select", "script_library_save", "script_library_list", "script_library_run",
];
const META_TOOLS: string[] = ["executor_selftest", "executor_tools_status"];
// Dynamic-tools startup (no client, win32): the 23 gated client-job tools
// below (8 capability-gated + 4 explorer + 4 presentation + 2 DISCOVER + 4
// COVERAGE) are hidden until the authoritative client connects (and scans +
// probes pass for the capability-gated ones), leaving 65 of the 118 registered
// tools listed (game_explorer_report, game_profile_report, game_profile,
// remote_shadow_query, coverage_report and the FIX-8 server-side tools are
// always listed; remote_fire is the only FIX-8 client-job hidden pre-connect).
// Registration itself is not listing: this harness's fake registerTool
// captures every registered handler, so we pin 121 registered here and pin the
// 67-name startup complement in smoke.test.ts (derived from
// dist/probe/requirements.js evaluateTool).
const GATED_TOOLS: string[] = [
  "remote_spy_start", "remote_spy_stop", "remote_events", "script_decompile",
  "screenshot", "click", "key_press", "type_text",
  "instance_properties", "instance_find", "class_histogram", "services_inventory",
  "game_tree_render", "script_beautify", "script_outline", "remote_inventory",
  "script_analyze", "bytecode_constants", "bytecode_disasm",
  "remote_shadow_start", "remote_shadow_stop", "remote_shadow_events", "scripts_harvest",
];

interface Call { kind: string; payload: unknown }
interface ToolResultLike {
  content: { type: string; text?: string; data?: string; mimeType?: string }[];
  isError?: boolean;
}
type Handler = (args: Record<string, unknown>) => Promise<ToolResultLike>;

function makeBridge(capsPresent: Record<string, string> | null) {
  const calls: Call[] = [];
  const report = capsPresent === null ? null : {
    executor: "fake-executor", scannedAt: "2026-12-17T00:00:00.000Z", present: capsPresent, missing: [],
  };
  const bridge = {
    calls,
    async submitJob(kind: string, payload: unknown = {}) {
      calls.push({ kind, payload });
      return { ok: true, value: { kind, payloadEcho: payload } };
    },
    getCapabilities() { return report; },
    setCapabilities(r: unknown) { return (r as { present?: Record<string, string> }) ?? report; },
    clientStatus() { return { clientKey: "fake-key", executor: "fake-executor" }; },
    getLogs() { return []; },
  };
  return bridge;
}

function makeHost(overrides: Record<string, unknown> = {}) {
  const launched: string[] = [];
  const captured: number[] = [];
  const host = {
    launched, captured,
    listRoblox: async () => [{ pid: 111, hwnd: 222, title: "Roblox", exePath: "C:\\Roblox\\RobloxPlayerBeta.exe", isForeground: true, mainWindowHandle: 222, responding: true }],
    focus: async (t: unknown) => ({ hwnd: 222, focused: true, target: t }),
    restart: async (pid: number) => ({ pid, relaunched: true }),
    launchUri: async (uri: string) => { launched.push(uri); return { launched: true, uri }; },
    sendClick: async (a: unknown) => ({ sent: 3, expected: 3, args: a }),
    sendKey: async (a: unknown) => ({ sent: 2, expected: 2, args: a }),
    sendType: async (a: unknown) => ({ sent: 3, expected: 3, args: a }),
    captureWindow: async (hwnd: number) => {
      captured.push(hwnd);
      return { mimeType: "image/png", dataBase64: "QUJD", width: 2, height: 2, captureMethod: "printwindow", blankSuspected: false };
    },
    captureVideo: async (opts: { hwnd?: number; pid?: number }) => ({
      frames: [{ dataBase64: "QUJD", mimeType: "image/png", width: 2, height: 2, capturedAtMs: 1 }],
      frameCount: 1, fps: 5, durationMs: 2000, truncated: false, method: "printwindow", hwnd: opts.hwnd ?? null, pid: opts.pid ?? null,
    }),
    ...overrides,
  };
  return host;
}

function makeWeb() {
  return {
    placeInfo: async (placeId: number) => ({ placeId, universeId: 9, name: "Fake Game" }),
    servers: async (placeId: number) => [{ jobId: "job-1", gameInstanceId: "job-1", playing: 3, maxPlayers: 10, fps: 60, ping: 42, placeId }],
    serversPage: async (placeId: number) => ({
      servers: [{ jobId: "job-1", gameInstanceId: "job-1", playing: 3, maxPlayers: 10, fps: 60, ping: 42 }],
      previousPageCursor: null, nextPageCursor: "cursor-2", placeId,
    }),
    searchGames: async (keyword: string) => [{ universeId: 9, rootPlaceId: 123, name: `Hit:${keyword}` }],
    pickServer: async (placeId: number) => ({
      placeId, candidates: [{ jobId: "job-1", rank: 1 }], best: { jobId: "job-1", rank: 1 },
      reasoning: ["fake reasoning"],
    }),
    getCharts: async (opts?: { sort?: string; limit?: number }) => [{ placeId: 123, name: "Fake Chart", sort: opts?.sort ?? null }],
    assetInfo: async (assetId: number) => ({ assetId, id: assetId, name: "Fake Asset", type: "Place" }),
  };
}

function setup(opts: { caps?: Record<string, string> | null; host?: Record<string, unknown>; platform?: string }) {
  const bridge = makeBridge(opts.caps === undefined ? { getgenv: "function", hookmetamethod: "function" } : opts.caps);
  const host = makeHost(opts.host ?? {});
  const web = makeWeb();
  const handlers = new Map<string, Handler>();
  const schemas = new Map<string, Record<string, unknown>>();
  const fakeServer = {
    registerTool(name: string, cfg: { inputSchema: Record<string, unknown> }, handler: Handler) {
      handlers.set(name, handler);
      schemas.set(name, cfg.inputSchema);
    },
  };
  registerTools(fakeServer as unknown as never, bridge as unknown as never, {
    platform: opts.platform ?? "win32",
    host: host as unknown as never,
    web: web as unknown as never,
    buildDeepLink: (input: { placeId: number; gameInstanceId?: string }) => ({
      uri: `roblox://experiences/start?placeId=${input.placeId}${input.gameInstanceId ? `&gameInstanceId=${input.gameInstanceId}` : ""}`,
      format: "roblox", placeId: input.placeId, verified: true, notes: "fake builder note",
    }) as never,
  });
  return { bridge, host, web, handlers, schemas };
}

function textOf(result: ToolResultLike): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}

test("all 24 old tool names present unchanged (plus 17 new + 4 MAX + 5 explorer + 5 presentation + 3 DISCOVER + 6 COVERAGE + 2 meta = 66, plus 18 fix18 named + tool_search + 10 FIX-8 + bytecode_disasm + 4 round3 (roblox_charts/asset_info/executor_compat/host_video_capture) + executor_compile/reference_graph/game_brief + flow_recorder/bookmark/api_lookup + ui_text/dead_remotes + remote_template/heap_strings + 19 ai-assistance tools + 18 Epic2 tools = 177 registered; 89 listed at dynamic startup) and legacy schemas intact", () => {
  const { handlers, schemas } = setup({});
  assert.equal(OLD_TOOLS.length, 24);
  assert.equal(NEW_TOOLS.length, 17);
  assert.equal(MAX_TOOLS.length, 4);
  assert.equal(META_TOOLS.length, 2);
  assert.equal(GATED_TOOLS.length, 23);
  for (const name of OLD_TOOLS) assert.ok(handlers.has(name), `old tool ${name} present`);
  for (const name of NEW_TOOLS) assert.ok(handlers.has(name), `new tool ${name} present`);
  for (const name of MAX_TOOLS) assert.ok(handlers.has(name), `MAX tool ${name} present`);
  for (const name of META_TOOLS) assert.ok(handlers.has(name), `meta tool ${name} present`);
  for (const name of GATED_TOOLS) assert.ok(handlers.has(name), `gated tool ${name} registered (hidden at startup, not absent)`);
  assert.ok(handlers.has("game_explorer_report"), "explorer report registered (server-side, listed at startup)");
  assert.ok(handlers.has("game_profile_report"), "profile report registered (server-side, listed at startup)");
  assert.ok(handlers.has("game_profile"), "game_profile registered (server-side, listed at startup)");
  for (const n of ["remote_shadow_start", "remote_shadow_stop", "remote_shadow_events", "remote_shadow_query", "scripts_harvest", "coverage_report"]) {
    assert.ok(handlers.has(n), `${n} registered (COVERAGE tools)`);
  }
  for (const n of ["remote_fire", "watch_start", "watch_stop", "watch_events", "watch_list", "job_start", "job_status", "job_cancel", "scripts_search_corpus", "saveinstance_retrieve"]) {
    assert.ok(handlers.has(n), `${n} registered (FIX-8 wiring tools)`);
  }
  for (const n of ["roblox_charts", "asset_info", "executor_compat", "host_video_capture"]) {
    assert.ok(handlers.has(n), `${n} registered (round3 wiring)`);
  }
  assert.ok(handlers.has("ui_text") && handlers.has("dead_remotes"), "ui_text/dead_remotes registered");
  assert.ok(handlers.has("remote_template") && handlers.has("heap_strings"), "remote_template/heap_strings registered");
  // 177 registered; startup tools/list shows 177 - 88 gated = 89 on win32
  // (asserted against a real spawned server in smoke.test.ts).
  assert.equal(handlers.size, 177);
  // Legacy schemas untouched except additive optional `client` on executor_execute (spot-check the pinned shapes).
  assert.deepEqual(Object.keys(schemas.get("screenshot") ?? {}), ["timeoutMs"]);
  assert.deepEqual(Object.keys(schemas.get("executor_execute") ?? {}), ["code", "timeoutMs", "client", "broadcast", "preflight_", "preflight", "diff", "enrich", "rollback", "confirm"]);
  assert.deepEqual(Object.keys(schemas.get("click") ?? {}), ["x", "y", "button", "timeoutMs"]);
  assert.deepEqual(Object.keys(schemas.get("game_notes_get") ?? {}), ["placeId"]);
});

test("host_screenshot returns MCP image content from fake capture (pid resolution via list)", async () => {
  const { handlers, host } = setup({});
  const byDefault = await handlers.get("host_screenshot")!({});
  assert.equal(byDefault.isError, undefined);
  assert.deepEqual(byDefault.content[0], { type: "image", data: "QUJD", mimeType: "image/png" });
  assert.deepEqual(host.captured, [222]);
  const byPid = await handlers.get("host_screenshot")!({ pid: 111 });
  assert.deepEqual(byPid.content[0], { type: "image", data: "QUJD", mimeType: "image/png" });
});

test("host_screenshot with no Roblox window returns error listing listRoblox results", async () => {
  const { handlers } = setup({ host: { listRoblox: async () => [] } });
  const res = await handlers.get("host_screenshot")!({});
  assert.equal(res.isError, true);
  const body = textOf(res);
  assert.match(String(body.error), /no Roblox window found/);
  assert.deepEqual(body.clients, []);
});

test("roblox_join_server passes verified flag through and launches the built uri", async () => {
  const { handlers, host } = setup({});
  const res = await handlers.get("roblox_join_server")!({ placeId: 123, gameInstanceId: "job-1", confirm: true });
  const body = textOf(res);
  assert.equal(body.verified, true, "verified flag from builder passes through honestly");
  assert.equal(body.launched, true);
  assert.equal(body.uri, "roblox://experiences/start?placeId=123&gameInstanceId=job-1");
  assert.equal(body.notes, "fake builder note");
  assert.deepEqual(host.launched, ["roblox://experiences/start?placeId=123&gameInstanceId=job-1"]);
});

test("loader-job tools dispatch correct kinds (game_info/remote_spy_poll ungated)", async () => {
  // caps=null proves game_info + remote_spy_poll need no scan/hook gate.
  const { handlers, bridge } = setup({ caps: null });
  const info = await handlers.get("game_info")!({});
  assert.equal(textOf(info).ok, true);
  const poll = await handlers.get("remote_spy_poll")!({ windowMs: 500, intervalMs: 100 });
  assert.equal(textOf(poll).ok, true);
  assert.deepEqual(bridge.calls.map((c) => c.kind), ["game_info", "remote_spy_poll"]);
  assert.deepEqual(bridge.calls[1]?.payload, { windowMs: 500, intervalMs: 100 });
});

test("teleport_to_place and server_hop dispatch their kinds (scan-present bridge)", async () => {
  const { handlers, bridge } = setup({});
  await handlers.get("teleport_to_place")!({ placeId: 456, confirm: true });
  await handlers.get("server_hop")!({ placeId: 456, jobId: "job-9", confirm: true });
  assert.deepEqual(bridge.calls.map((c) => c.kind), ["teleport_to_place", "server_hop"]);
  assert.deepEqual(bridge.calls[0]?.payload, { placeId: 456 });
  assert.deepEqual(bridge.calls[1]?.payload, { placeId: 456, jobId: "job-9" });
});

test("win32 gate: host tools return clear error shape on non-win32 platform and never call host fns", async () => {
  let listCalls = 0;
  const { handlers } = setup({
    platform: "linux",
    host: { listRoblox: async () => { listCalls += 1; return []; } },
  });
  const res = await handlers.get("host_list_roblox")!({});
  assert.equal(res.isError, true);
  const body = textOf(res);
  assert.equal(body.ok, false);
  assert.equal(body.code, "UNSUPPORTED_PLATFORM");
  assert.match(String(body.error), /win32/);
  assert.equal(body.platform, "linux");
  assert.equal(listCalls, 0);
  const shot = await handlers.get("host_screenshot")!({});
  assert.equal(shot.isError, true);
  assert.match(String(textOf(shot).error), /win32/);
});

test("spy gate message points at hook-free remote_spy_poll (additive text)", async () => {
  const { handlers, bridge } = setup({ caps: { getgenv: "function" } });
  const res = await handlers.get("remote_spy_start")!({});
  assert.equal(res.isError, true);
  assert.match(String(textOf(res).error), /remote_spy_poll/);
  assert.equal(bridge.calls.length, 0, "gated spy never dispatched");
});

test("host control + web tools route to injected fakes", async () => {
  const { handlers, host } = setup({});
  const list = textOf(await handlers.get("host_list_roblox")!({}));
  assert.equal(list.ok, true);
  assert.ok(Array.isArray(list.clients));
  const focus = textOf(await handlers.get("host_focus_roblox")!({ pid: 111 }));
  assert.equal(focus.focused, true);
  const click = textOf(await handlers.get("host_click")!({ x: 10, y: 20, button: "left" }));
  assert.equal(click.ok, true);
  const key = textOf(await handlers.get("host_key")!({ key: "E" }));
  assert.equal(key.ok, true);
  const typed = textOf(await handlers.get("host_type")!({ text: "hi" }));
  assert.equal(typed.ok, true);
  assert.equal(host.launched.length, 0);

  const place = textOf(await handlers.get("roblox_place_info")!({ placeId: 123 }));
  assert.equal(place.name, "Fake Game");
  const servers = textOf(await handlers.get("roblox_servers")!({ placeId: 123 }));
  assert.equal((servers.servers as unknown[]).length, 1);
  assert.equal(servers.nextPageCursor, "cursor-2");
  const search = textOf(await handlers.get("roblox_search_games")!({ keyword: "obby" }));
  assert.ok(Array.isArray(search.results));
  const pick = textOf(await handlers.get("roblox_server_pick")!({ placeId: 123, prefer: { sortBy: "ping" } }));
  assert.deepEqual(pick.reasoning, ["fake reasoning"]);
  assert.ok(pick.best !== null && typeof pick.best === "object");
});
