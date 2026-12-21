// Tools/server wiring tests: client targeting arg, client_select,
// script-library tools (+ autoexec summary), decompile/snapshot cache stats.
// Fake bridge/host/web deps in the pattern of features.test.ts; real
// ScriptLibrary + ResultCache from dist. Run after `npm run build`:
//   node --experimental-strip-types --test test/tools-wiring.test.ts
// Erasable TS only (interfaces / type annotations / `as`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { registerTools, computeEnabled, clampCausalWindowMs, applyListProjection, nearMatchHints, decompileErrorCategory } from "../dist/tools.js";
// MB-16: client-job values now deep-wrap game-derived string leaves; tests
// unwrap with the envelope helper's inverse when asserting raw strings.
import { unwrapDeep } from "../dist/security/envelope.js";
import { resolvePropertyList } from "../dist/analyze/propertyCatalog.js";
import { ScriptLibrary } from "../dist/multi/scriptLibrary.js";
import { ResultCache } from "../dist/perf/cache.js";
import { GameProfileStore } from "../dist/analyze/profile.js";
import { RemoteShadowStore } from "../dist/multi/remoteShadow.js";
import { ScriptCorpus } from "../dist/multi/corpus.js";
import { VirtualFS } from "../dist/host/vfs.js";
import { writeFile, mkdir } from "node:fs/promises";

delete process.env.ROBLOX_MCP_TOKEN;

interface Call { kind: string; payload: unknown; third: unknown }
interface MultiCall { kind: string; payload: unknown; opts: unknown }
interface ToolResultLike {
  content: { type: string; text?: string; data?: string; mimeType?: string }[];
  isError?: boolean;
}
type Handler = (args: Record<string, unknown>) => Promise<ToolResultLike>;

const CLIENTS = [
  { clientKey: "Solara#1", baseClientKey: "Solara", executor: "Solara", state: "connected", ready: true, connected: true, active: true, selected: false },
  { clientKey: "Frost#1", baseClientKey: "Frost", executor: "Frost", state: "connected", ready: true, connected: true, active: false, selected: false },
];

function routeErr(code: string, msg: string): Error {
  const e = new Error(msg) as Error & { code?: string };
  e.code = code;
  return e;
}

function tinyBytecode(): Uint8Array {
  const bytes: number[] = [];
  const u8 = (v: number) => { bytes.push(v & 0xff); };
  const varint = (v0: number) => {
    let n = Math.floor(v0);
    while (n >= 0x80) { u8((n % 128) | 0x80); n = Math.floor(n / 128); }
    u8(n);
  };
  const u32 = (v: number) => { u8(v); u8(v >> 8); u8(v >> 16); u8(v >> 24); };
  u8(3); // version
  varint(1);
  const s = "helloConstant";
  varint(s.length);
  for (let i = 0; i < s.length; i++) u8(s.charCodeAt(i));
  varint(1); // proto count
  u8(2); u8(0); u8(0); u8(0);
  varint(1); u32(22);
  varint(2);
  u8(3); varint(0);
  u8(0);
  varint(0);
  varint(0); varint(0);
  u8(0); u8(0);
  varint(0);
  return new Uint8Array(bytes);
}

function latin1Chunks(bytes: Uint8Array, size: number): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += size) {
    let chunk = "";
    for (let j = i; j < Math.min(i + size, bytes.length); j++) chunk += String.fromCharCode(bytes[j]);
    chunks.push(chunk);
  }
  return chunks;
}

async function setup(t: { after: (fn: () => Promise<void>) => void }, opts: { env?: Record<string, string | undefined>; present?: Record<string, string>; jobRegistry?: unknown; watcherEngine?: unknown; gameProfileStore?: unknown; hostClients?: unknown[]; flowEvents?: unknown[]; probeRunner?: unknown; capsProbeAwaitMs?: number; dynamicTools?: boolean; probeReports?: Map<string, unknown>; clients?: Array<Record<string, unknown>>; bridgeWaitForClient?: unknown; bridgeAttachmentState?: unknown } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "rblx-wiring-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const calls: Call[] = [];
  const hostCaptureCalls: Array<{ hwnd: number; maxWidth?: number }> = [];
  const multiCalls: MultiCall[] = [];
  const selectCalls: Array<string | null> = [];
  let caps: Record<string, unknown> | null = {
    executor: "fake-executor", scannedAt: "2026-12-17T00:00:00.000Z",
    present: opts.present ?? { decompile: "function", getgenv: "function", hookmetamethod: "function" }, missing: [],
  };
  let selected: string | null = null;
  let remoteFired = false;
  let rollbackMutated = false;
  let gcCounter = 0;
  const harvestSource = "local s = \"harvestString\"\nlocal m = game:GetService(\"ReplicatedStorage\")\nreturn s\n";

  const bridge = {
    calls, multiCalls, selectCalls,
    async submitJob(kind: string, payload: unknown = {}, third?: unknown) {
      calls.push({ kind, payload, third });
      const ck = (third !== null && typeof third === "object") ? (third as { clientKey?: string }).clientKey : undefined;
      if (ck === "Ghost#9") throw routeErr("unknown_client", `unknown_client: no client session "Ghost#9"`);
      if (ck === "Sleepy#1") throw routeErr("client_offline", `client_offline: client "Sleepy#1" is offline`);
      if (kind === "class_histogram") {
        return { ok: true, value: { scope: "game", total: 2, byClass: { DataModel: 1, Part: 1 }, byService: { Workspace: 1 }, truncated: false } };
      }
      if (kind === "instance_tree") {
        const root = (payload as { root?: unknown }).root;
        if (root === "game.Workspace.EffRoot") {
          return { ok: true, value: { name: "EffRoot", class: "Folder", path: "game.Workspace.EffRoot", effectiveRoot: "game.Workspace.EffRoot", children: [] } };
        }
        return { ok: true, value: { name: "game", class: "DataModel", path: "game", children: [{ name: "A", class: "Part", path: "game.A" }] } };
      }
      if (kind === "screenshot") {
        return { ok: true, value: { ok: true, base64: "QUJD", dataBase64: "QUJD", mimeType: "image/png", width: 640, height: 480, via: "takescreenshot" } };
      }
      if (kind === "script_search") {
        const q = (payload as { query?: unknown }).query;
        if (q === "zzz-none") return { ok: true, value: [] };
        return { ok: true, value: [{ name: "A", path: "game.Workspace.A" }] };
      }
      if (kind === "scan") {
        return { ok: true, value: { executor: "fake-executor", scannedAt: "2026-12-17T01:00:00.000Z", present: { decompile: "function", getgenv: "function" }, missing: [] } };
      }
      if (kind === "shadow_start") {
        return { ok: true, value: { active: true, attached: 2, skipped: 0, totalRemotes: 2, connections: 2, maxRemotes: 500, includeUnreliable: true, bufferCap: 2000, buffered: 0, scanned: 10, note: "additive taps only" } };
      }
      if (kind === "shadow_stop") {
        return { ok: true, value: { disconnected: 2, active: false, connections: 0, recorded: 0, note: "connections disconnected; buffers retained until clearAfterRead" } };
      }
      if (kind === "shadow_events") {
        return {
          ok: true,
          value: {
            events: [
              { seq: 1, remotePath: "game.ReplicatedStorage.Ping", remoteClass: "RemoteEvent", direction: "in", args: ["hello"], gameTime: 1.5, truncated: false },
              { seq: 2, remotePath: "game.ReplicatedStorage.Tick", remoteClass: "UnreliableRemoteEvent", direction: "in", args: [7], gameTime: 2.5, truncated: false },
            ],
            count: 2, sinceSeq: 0, nextSince: 2, hasMore: false, totalBuffered: 2, seq: 2, dropped: 0,
            active: true, connections: 2, cleared: 0,
          },
        };
      }
      if (kind === "remote_list") {
        return { ok: true, value: { remotes: [{ name: "A", class: "RemoteEvent", path: "game.Workspace.A" }], total: 500, truncated: true } };
      }
      if (kind === "network_list") {
        return { ok: true, value: { remotes: [
          { name: "BuyItem", remotePath: "game.ReplicatedStorage.BuyItem", class: "RemoteEvent" },
          { name: "SellItem", remotePath: "game.ReplicatedStorage.SellItem", class: "RemoteEvent" },
          { name: "GetData", remotePath: "game.ReplicatedStorage.GetData", class: "RemoteFunction" },
        ], total: 3, totalCount: 3, truncated: false } };
      }
      if (kind === "network_fire") {
        const p = payload as { path?: unknown };
        return { ok: true, value: { fired: true, path: typeof p.path === "string" ? p.path : null, remotePath: "game.ReplicatedStorage.BuyItem", name: "BuyItem" } };
      }
      if (kind === "script_grep") {
        return { ok: true, value: { matches: [{ scriptPath: "game.Workspace.A", snippet: "FireServer", offset: 12 }], totalCount: 1, truncated: false, scriptsScanned: 2 } };
      }
      if (kind === "registry_table") {
        return { ok: true, value: { handle: "reg_1", safeHandle: true, keys: ["FireServer"], totalKeys: 1, truncated: false } };
      }
      if (kind === "connections_of") {
        return { ok: true, value: { connections: [{ index: 0, enabled: true }], totalCount: 1, truncated: false, remotePath: "game.ReplicatedStorage.BuyItem" } };
      }
      if (kind === "upvalues") {
        return { ok: true, value: { upvalues: [{ index: 1, type: "string" }], count: 1 } };
      }
      if (kind === "remote_events") {
        return { ok: true, value: { events: [{ remote: "BuyItem", method: "FireServer", class: "RemoteEvent", path: "game.ReplicatedStorage.BuyItem", args: [1001, "sword"], when: "2026-12-18T00:00:00Z" }], count: 1 } };
      }
      if (kind === "script_list") {
        return {
          ok: true,
          value: [
            { name: "A", class: "LocalScript", path: "game.Workspace.A" },
            { name: "B", class: "ModuleScript", path: "game.ReplicatedStorage.B" },
          ],
        };
      }
      if (kind === "compile") {
        return { ok: true, value: { compiled: true } };
      }
      if (kind === "script_decompile") {
        const target = (payload as { target?: unknown; path?: unknown }).target ?? (payload as { path?: unknown }).path;
        if (target === "game.Workspace.Broken") {
          return { ok: false, error: "decompile boom" };
        }
        if (target === "game.Workspace.AA") {
          return { ok: false, error: "script not found: game.Workspace.AA" };
        }
        if (target === "game.Workspace.Beautify") {
          return { ok: true, value: { name: "Beautify", class: "LocalScript", path: target, mode: "decompile", source: "-- Decompiled by Tool\n[bytecode]\nlocal p = game:GetService(\"Players\")\nprint(p)", truncated: false } };
        }
        if (target === "game.Workspace.A" || target === "game.ReplicatedStorage.B") {
          return { ok: true, value: { name: String(target).split(".").pop(), class: "LocalScript", path: target, mode: "decompile", source: harvestSource, truncated: false } };
        }
        if (target === "game.Workspace.Script") {
          // MB-18 guard: a decompile value must carry source (or error signals);
          // a source-less placeholder object is a typed decompile_failed.
          return { ok: true, value: { name: "Script", class: "Script", path: target, mode: "decompile", source: "print('cached-source')", truncated: false } };
        }
        if (target === "game.Workspace.Paged") {
          const off = typeof (payload as { offset?: unknown }).offset === "number" ? (payload as { offset: number }).offset : 0;
          const lim = typeof (payload as { limit?: unknown }).limit === "number" ? (payload as { limit: number }).limit : 2000;
          const total = 10000;
          const next = off + lim;
          return { ok: true, value: { source: "x".repeat(10), totalLength: total, truncated: next < total, offset: off, limit: lim, nextOffset: next < total ? next : total } };
        }
      }
      if (kind === "script_bytecode") {
        return { ok: true, value: { encoding: "latin1-chunks", chunks: latin1Chunks(tinyBytecode(), 7), byteLength: tinyBytecode().length, truncated: false } };
      }
      if (kind === "snapshot_take") {
        if (rollbackMutated) {
          return { ok: true, value: { name: "game", path: "game", children: [
            { name: "A", path: "game.A", properties: { Label: "new", Count: 2, Mat: { x: 1 } }, children: [{ name: "X", path: "game.A.X" }] },
            { name: "B", path: "game.B" },
          ] } };
        }
        return { ok: true, value: remoteFired
          ? { name: "game", path: "game", children: [{ name: "A", path: "game.A", properties: { Label: "old", Count: 1, Mat: {} }, children: [] }, { name: "B", path: "game.B" }] }
          : { name: "game", path: "game", children: [{ name: "A", path: "game.A", properties: { Label: "old", Count: 1, Mat: {} }, children: [] }] } };
      }
      if (kind === "remote_fire") {
        remoteFired = true;
        return { ok: true, value: { fired: true, path: (payload as { path?: unknown }).path } };
      }
      if (kind === "execute") {
        const code = (payload as { code?: unknown }).code;
        if (code === "return gcinfo()") {
          gcCounter += 1;
          return { ok: true, value: gcCounter === 1 ? 1000 : 1250 };
        }
        if (typeof code === "string" && code.includes("mutateForRollback")) rollbackMutated = true;
        if (typeof code === "string" && code.includes("attempt to index nil")) {
          return { ok: false, error: "attempt to index nil with 'Foo'" };
        }
      }
      if (kind === "flow_events") {
        if (opts.flowEvents !== undefined) {
          return { ok: true, value: { events: opts.flowEvents, count: opts.flowEvents.length, recording: true, cleared: false } };
        }
        return { ok: true, value: { events: [
          { t: 1000, remote: "game.ReplicatedStorage.Ping", method: "FireServer", args: ["hi", 3] },
          { t: 1100, remote: "game.ReplicatedStorage.Ping", method: "FireServer", args: ["hi", 3] },
          { t: 1200, remote: "game.ReplicatedStorage.Shop", method: "InvokeServer", args: [42] },
        ], count: 3, recording: true, cleared: false } };
      }
      return { ok: true, value: { kind, payloadEcho: payload } };
    },
    async submitJobMulti(kind: string, payload: unknown = {}, mopts?: unknown) {
      multiCalls.push({ kind, payload, opts: mopts });
      return [
        { key: "Solara#1", ok: true, result: { ok: true, value: "multi-1" } },
        { key: "Frost#1", ok: true, result: { ok: true, value: "multi-2" } },
      ];
    },
    getCapabilities() { return caps; },
    setCapabilities(r: unknown) { caps = r as Record<string, unknown>; return caps; },
    clientStatus() {
      const clientsList = opts.clients ?? CLIENTS;
      return {
        clientKey: selected ?? (clientsList[0]?.clientKey as string | undefined) ?? null, executor: "fake-executor", connected: clientsList.length > 0,
        clients: clientsList.map((c) => ({ ...c, selected: selected === c.clientKey })),
      };
    },
    listClients() { const clientsList = opts.clients ?? CLIENTS; return clientsList.map((c) => ({ ...c, selected: selected === c.clientKey })); },
    waitForClient: opts.bridgeWaitForClient,
    attachmentState: opts.bridgeAttachmentState,
    selectClient(key: string | null) {
      selectCalls.push(key);
      if (key === null) { selected = null; return null; }
      const found = CLIENTS.find((c) => c.clientKey === key);
      if (!found) throw routeErr("unknown_client", `unknown_client: no client session "${key}"`);
      selected = key;
      return { ...found, selected: true };
    },
    getLogs() { return []; },
    metrics() {
      return { startedAt: 1, uptimeMs: 42, jobs: { submitted: 3, completed: 2, failed: 1, timedOut: 0 }, polls: 7, delivery: { viaPoll: 3 }, bytes: { inApprox: 10, outApprox: 20 }, sessions: 2 };
    },
    setClientAlias(key: string, alias: string | null) {
      if (alias !== null && !/^[A-Za-z0-9._-]{1,32}$/.test(alias)) throw routeErr("invalid_alias", `invalid_alias: alias ${JSON.stringify(alias)} is invalid`);
      const found = CLIENTS.find((c) => c.clientKey === key);
      if (!found) throw routeErr("unknown_client", `unknown_client: no client session "${key}"`);
      if (alias !== null) {
        const holder = (bridgeState.aliases.get(alias));
        if (holder && holder !== key) throw routeErr("alias_in_use", `alias_in_use: alias "${alias}" is already in use by client "${holder}"`);
      }
      for (const [a, k] of Array.from(bridgeState.aliases.entries())) if (k === key) bridgeState.aliases.delete(a);
      if (alias !== null) bridgeState.aliases.set(alias, key);
      return { ...found, alias: alias ?? undefined };
    },
  };
  const bridgeState = { aliases: new Map<string, string>([["hero", "Solara#1"]]) };

  const library = new ScriptLibrary({
    bridge: bridge as never, storeDir: dir, env: opts.env ?? {},
  });
  const cache = new ResultCache<unknown>();
  const profileStore = new GameProfileStore({ dir: path.join(dir, "profiles") });
  const shadowStore = new RemoteShadowStore();
  const corpus = new ScriptCorpus({ vfs: new VirtualFS(path.join(dir, "corpus")) });
  const exportsVfs = new VirtualFS(path.join(dir, "exports-root"));

  const handlers = new Map<string, Handler>();
  const schemas = new Map<string, Record<string, unknown>>();
  const resources = new Map<string, (uri: unknown, vars: Record<string, unknown>) => Promise<{ contents: Array<{ uri: string; mimeType: string; text: string }> }>>();
  const fakeServer = {
    registerTool(name: string, cfg: { inputSchema: Record<string, unknown> }, handler: Handler) {
      handlers.set(name, handler);
      schemas.set(name, cfg.inputSchema);
      return { enabled: true, enable() { this.enabled = true; }, disable() { this.enabled = false; } };
    },
    registerResource(name: string, _uri: unknown, _cfg: unknown, cb: never) {
      resources.set(name, cb as never);
      return { enabled: true, enable() { this.enabled = true; }, disable() { this.enabled = false; } };
    },
  };
  const handles = registerTools(fakeServer as unknown as never, bridge as unknown as never, {
    platform: "win32",
    library: library as never,
    cache: cache as never,
    gameProfileStore: (opts.gameProfileStore ?? profileStore) as never,
    jobRegistry: opts.jobRegistry as never,
    watcherEngine: opts.watcherEngine as never,
    probeRunner: opts.probeRunner as never,
    probeReports: opts.probeReports as never,
    capsProbeAwaitMs: opts.capsProbeAwaitMs,
    dynamicTools: opts.dynamicTools,
    remoteShadowStore: shadowStore as never,
    corpus: corpus as never,
    exportsVfs: exportsVfs as never,
    host: {
      listRoblox: async () => opts.hostClients ?? [], focus: async () => ({}), restart: async () => ({}),
      closeRoblox: async (pid: number) => ({ pid, exited: true, closedMainWindow: true }),
      launchUri: async () => ({}), sendClick: async () => ({}), sendKey: async () => ({}),
      sendType: async () => ({}), captureWindow: async (hwnd: number, o?: { maxWidth?: number }) => { hostCaptureCalls.push({ hwnd, maxWidth: o?.maxWidth }); return { mimeType: "image/png", dataBase64: "QQ==", width: 1, height: 1 }; },
      captureVideo: async (opts: { hwnd?: number; pid?: number; durationMs?: number; fps?: number }) => ({
        frames: [{ dataBase64: "QUJD", mimeType: "image/png", width: 2, height: 2, capturedAtMs: 1 }],
        frameCount: 1, fps: opts.fps ?? 5, durationMs: opts.durationMs ?? 2000, truncated: false, method: "printwindow", hwnd: opts.hwnd ?? null, pid: opts.pid ?? null,
      }),
    } as never,
    web: {
      placeInfo: async () => ({}), servers: async () => [], serversPage: async () => ({}),
      searchGames: async () => [], pickServer: async () => ({}),
      getCharts: async (opts?: { sort?: string; limit?: number }) => [{ placeId: 123, name: "Fake Chart", sort: opts?.sort ?? null }],
      assetInfo: async (assetId: number) => ({ assetId, id: assetId, name: "Fake Asset", type: "Place" }),
    } as never,
  });
  return { bridge, calls, multiCalls, selectCalls, hostCaptureCalls, handlers, schemas, resources, library, cache, dir, handles, profileStore, shadowStore, corpus, exportsVfs };
}

function textOf(result: ToolResultLike): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}
function thirdObj(call: Call): Record<string, unknown> {
  assert.ok(call.third !== null && typeof call.third === "object", `expected opts object, got ${JSON.stringify(call.third)}`);
  return call.third as Record<string, unknown>;
}

const FIX18_TOOLS = ["drawing_create", "drawing_update", "drawing_remove", "drawing_list", "ws_connect", "ws_send", "ws_poll", "ws_close", "getconnections", "search_gc", "saveinstance_export", "telemetry", "instance_set_properties", "instance_create", "instance_destroy", "instance_undo", "host_close_roblox", "world_to_screen", "tool_search"];

const FIX8_TOOLS = ["remote_fire", "watch_start", "watch_stop", "watch_events", "watch_list", "job_start", "job_status", "job_cancel", "scripts_search_corpus", "saveinstance_retrieve"];

test("tool count is 177 (159 prior + 18 Epic2 Audit-A tools) and client arg present on job-dispatching tools", async (t) => {
  const s = await setup(t);
  assert.equal(s.handlers.size, 177);
  assert.ok(s.handlers.has("remote_template") && s.handlers.has("heap_strings"), "remote_template/heap_strings registered");
  assert.ok(s.handlers.has("bytecode_disasm"), "bytecode_disasm registered (DECOMPILE)");
  assert.ok(s.handlers.has("executor_selftest"), "meta selftest registered");
  assert.ok(s.handlers.has("executor_tools_status"), "meta tools_status registered");
  assert.equal(s.handles.size, 177, "registerTools returns Map of handles");
  assert.ok(s.handlers.has("flow_recorder") && s.handlers.has("bookmark") && s.handlers.has("api_lookup"), "flow/bookmark/api_lookup registered");
  assert.ok(s.handlers.has("executor_compile") && s.handlers.has("reference_graph") && s.handlers.has("game_brief"), "phase-1 wiring tools registered");
  assert.ok("cleanup" in (s.schemas.get("script_beautify") ?? {}), "script_beautify schema has cleanup opt-in");
  assert.ok("rename" in (s.schemas.get("script_beautify") ?? {}), "script_beautify schema has rename opt-in");
  assert.ok("maxInstructionsPerProto" in (s.schemas.get("bytecode_disasm") ?? {}), "bytecode_disasm schema has maxInstructionsPerProto");
  for (const n of FIX8_TOOLS) assert.ok(s.handlers.has(n), `${n} registered (FIX-8 wiring)`);
  for (const n of FIX18_TOOLS) assert.ok(s.handlers.has(n), `${n} registered (fix18 wiring)`);
  for (const n of ["remote_shadow_start", "remote_shadow_stop", "remote_shadow_events", "remote_shadow_query", "scripts_harvest", "coverage_report"]) {
    assert.ok(s.handlers.has(n), `${n} registered`);
  }
  for (const n of ["script_analyze", "bytecode_constants", "game_profile"]) {
    assert.ok(s.handlers.has(n), `${n} registered`);
  }
  for (const n of ["instance_properties", "instance_find", "class_histogram", "services_inventory", "game_explorer_report"]) {
    assert.ok(s.handlers.has(n), `${n} registered`);
  }
  for (const h of s.handles.values()) assert.equal(h.enabled, true);
  assert.ok("client" in (s.schemas.get("executor_selftest") ?? {}), "selftest has client arg");
  assert.ok("deep" in (s.schemas.get("executor_selftest") ?? {}), "selftest has deep arg");
  for (const n of ["client_select", "script_library_save", "script_library_list", "script_library_run"]) {
    assert.ok(s.handlers.has(n), `${n} registered`);
  }
  for (const n of ["executor_execute", "executor_capabilities", "instance_tree", "instance_search", "remote_list", "remote_spy_start", "remote_spy_stop", "remote_events", "script_list", "script_search", "script_decompile", "console_read", "console_clear", "snapshot_take", "wait_for", "game_info", "teleport_to_place", "server_hop", "remote_spy_poll"]) {
    assert.ok("client" in (s.schemas.get(n) ?? {}), `${n} schema has client`);
  }
});

test("client arg pass-through recorded as submitJob opts; omitted = no clientKey", async (t) => {
  const s = await setup(t);
  const exec = await s.handlers.get("executor_execute")!({ code: "return 1", client: "Solara#1" });
  assert.equal(textOf(exec).ok, true);
  assert.equal(s.calls[0].kind, "execute");
  assert.deepEqual(s.calls[0].payload, { code: "return 1" });
  assert.deepEqual(thirdObj(s.calls[0]), { clientKey: "Solara#1", timeoutMs: 30000 });

  const tree = await s.handlers.get("instance_tree")!({ root: "game.Workspace", client: "Frost#1", timeoutMs: 1234 });
  assert.equal(textOf(tree).ok, true);
  assert.deepEqual(s.calls[1].payload, { root: "game.Workspace" }, "client/timeout stripped from loader payload");
  assert.deepEqual(thirdObj(s.calls[1]), { clientKey: "Frost#1", timeoutMs: 1234 });

  const info = await s.handlers.get("game_info")!({ client: "Solara#1" });
  assert.equal(textOf(info).ok, true);
  assert.deepEqual(thirdObj(s.calls[2]), { clientKey: "Solara#1", timeoutMs: 30000 });

  // Omitted client: legacy numeric timeout (or undefined), never an opts object with clientKey.
  const exec2 = await s.handlers.get("executor_execute")!({ code: "return 2" });
  assert.equal(textOf(exec2).ok, true);
  assert.equal(s.calls[3].third, 30000);
  const tree2 = await s.handlers.get("instance_tree")!({ root: "game.Workspace" });
  assert.equal(textOf(tree2).ok, true);
  assert.ok(s.calls[4].third === undefined || typeof s.calls[4].third === "number", `omitted third=${JSON.stringify(s.calls[4].third)}`);
  assert.deepEqual(s.calls[4].payload, { root: "game.Workspace" });
});

test("route errors preserve code token (unknown_client / client_offline)", async (t) => {
  const s = await setup(t);
  const r1 = await s.handlers.get("executor_execute")!({ code: "x", client: "Ghost#9" });
  assert.equal(r1.isError, true);
  const b1 = textOf(r1);
  assert.equal(b1.ok, false);
  assert.equal(b1.code, "unknown_client");
  assert.match(String(b1.error), /unknown_client/);

  const r2 = await s.handlers.get("instance_tree")!({ client: "Sleepy#1" });
  assert.equal(r2.isError, true);
  assert.equal(textOf(r2).code, "client_offline");
});

test("client_select calls bridge.selectClient; null clears; unknown surfaces code", async (t) => {
  const s = await setup(t);
  const sel = await s.handlers.get("client_select")!({ client: "Frost#1" });
  const b = textOf(sel);
  assert.equal(b.ok, true);
  assert.equal(b.selectedClientKey, "Frost#1");
  assert.deepEqual(s.selectCalls, ["Frost#1"]);

  const clr = await s.handlers.get("client_select")!({ client: null });
  assert.equal(textOf(clr).ok, true);
  assert.equal(textOf(clr).selectedClientKey, null);
  assert.deepEqual(s.selectCalls, ["Frost#1", null]);

  const bad = await s.handlers.get("client_select")!({ client: "Ghost#9" });
  assert.equal(bad.isError, true);
  assert.equal(textOf(bad).code, "unknown_client");
});

test("script_library save/list/run routing (targeted + broadcast + wildcard)", async (t) => {
  const s = await setup(t);
  const saved = textOf(await s.handlers.get("script_library_save")!({ name: "greet", source: "return 'hi'", autoRun: false }));
  assert.equal(saved.ok, true);
  assert.equal(saved.name, "greet");
  assert.equal(typeof saved.hash, "string");

  const list = textOf(await s.handlers.get("script_library_list")!({}));
  assert.equal(list.ok, true);
  assert.equal(list.count, 1);
  assert.equal((list.scripts as Array<Record<string, unknown>>)[0].name, "greet");

  const before = s.calls.length;
  const run = textOf(await s.handlers.get("script_library_run")!({ name: "greet", client: "Solara#1", confirm: true }));
  assert.equal(run.ok, true);
  assert.equal(run.broadcast, false);
  const execCall = s.calls.slice(before).find((c) => c.kind === "execute");
  assert.ok(execCall, "library run dispatched execute");
  assert.deepEqual(execCall.payload, { code: "return 'hi'" });
  assert.equal(thirdObj(execCall).clientKey, "Solara#1");

  const bc = textOf(await s.handlers.get("script_library_run")!({ name: "greet", broadcast: true, confirm: true }));
  assert.equal(bc.ok, true);
  assert.equal(bc.broadcast, true);
  assert.equal(s.multiCalls.length, 1);
  assert.equal(s.multiCalls[0].kind, "execute");
  assert.equal((bc.results as Array<Record<string, unknown>>).length, 2);

  const star = textOf(await s.handlers.get("script_library_run")!({ name: "greet", client: "*", confirm: true }));
  assert.equal(star.broadcast, true);
  assert.equal(s.multiCalls.length, 2);
});

test("autoexec env-off: capabilities scan includes skipped summary, no execute dispatched", async (t) => {
  const s = await setup(t, { env: {} });
  await s.library.save("auto1", "return 'auto'", { autoRun: true });
  const res = await s.handlers.get("executor_capabilities")!({});
  const body = textOf(res);
  assert.equal(body.ok, true);
  const autoexec = body.autoexec as Record<string, unknown>;
  assert.equal(autoexec.skipped, "autorun_disabled");
  assert.deepEqual(autoexec.results, []);
  assert.equal(s.calls.filter((c) => c.kind === "execute").length, 0, "env-off must not execute autoRun scripts");
  assert.equal(s.calls.filter((c) => c.kind === "scan").length, 1);
});

test("autoexec env-on: capabilities scan drains and executes autoRun script for effective client", async (t) => {
  const s = await setup(t, { env: { ROBLOX_MCP_LIBRARY_AUTORUN: "1" } });
  await s.library.save("auto1", "return 'auto'", { autoRun: true });
  const res = await s.handlers.get("executor_capabilities")!({ client: "Solara#1" });
  const body = textOf(res);
  assert.equal(body.ok, true);
  const autoexec = body.autoexec as Record<string, unknown>;
  assert.equal(autoexec.skipped, undefined);
  assert.equal(autoexec.count, 1);
  const execs = s.calls.filter((c) => c.kind === "execute");
  assert.equal(execs.length, 1);
  assert.deepEqual(execs[0].payload, { code: "return 'auto'" });
  assert.equal(thirdObj(execs[0]).clientKey, "Solara#1");
});

test("cache: second decompile skips bridge, hit marker, stats+clients in executor_status", async (t) => {
  const s = await setup(t);
  const args = { path: "game.Workspace.Script", client: "Solara#1" };
  const first = textOf(await s.handlers.get("script_decompile")!(args));
  assert.equal(first.ok, true);
  assert.equal(first.cache, undefined);
  const second = textOf(await s.handlers.get("script_decompile")!(args));
  assert.equal(second.ok, true);
  assert.equal(second.cache, "hit");
  assert.deepEqual(second.value, first.value);
  assert.equal(s.calls.filter((c) => c.kind === "script_decompile").length, 1, "second decompile served from cache");

  // Snapshot cache (request-args key) also skips the bridge on repeat.
  const snap1 = textOf(await s.handlers.get("snapshot_take")!({ root: "game.Workspace", maxDepth: 2, client: "Solara#1" }));
  assert.equal(snap1.ok, true);
  const snap2 = textOf(await s.handlers.get("snapshot_take")!({ root: "game.Workspace", maxDepth: 2, client: "Solara#1" }));
  assert.equal(snap2.cache, "hit");
  assert.equal(snap2.ok, true);
  assert.equal(typeof snap2.snapshotId, "string");
  assert.equal(s.calls.filter((c) => c.kind === "snapshot_take").length, 1);

  const status = textOf(await s.handlers.get("executor_status")!({}));
  assert.equal(status.ok, true);
  assert.ok(Array.isArray(status.clients), "status.clients from listClients()");
  assert.equal((status.clients as Array<Record<string, unknown>>)[0].clientKey, "Solara#1");
  const cacheStats = status.cache as Record<string, unknown>;
  assert.equal(typeof cacheStats.hits, "number");
  assert.ok((cacheStats.hits as number) >= 2, `hits=${String(cacheStats.hits)}`);
  assert.ok((cacheStats.misses as number) >= 2, `misses=${String(cacheStats.misses)}`);
  assert.ok((cacheStats.entries as number) >= 2, `entries=${String(cacheStats.entries)}`);
  assert.deepEqual(s.cache.stats(), cacheStats);
});

test("meta tools: tools_status shape + selftest without runner reports unavailable", async (t) => {
  const s = await setup(t);
  const status = textOf(await s.handlers.get("executor_tools_status")!({}));
  assert.equal(status.ok, true);
  assert.equal(typeof status.dynamicTools, "boolean");
  assert.ok(Array.isArray(status.tools), "tools_status.tools array");
  assert.equal((status.tools as Array<Record<string, unknown>>).length, 177);
  const meta = (status.tools as Array<Record<string, unknown>>).filter((x) => x.name === "executor_selftest" || x.name === "executor_tools_status");
  assert.equal(meta.length, 2);
  for (const m of meta) assert.equal(m.enabled, true, `${String(m.name)} always enabled`);
  assert.ok(Array.isArray(status.clients));
  assert.equal(typeof status.probes, "object");

  const self = await s.handlers.get("executor_selftest")!({});
  assert.equal(self.isError, true, "no probeRunner wired in this fake setup");
  assert.match(String(textOf(self).error), /probe runner unavailable/);
});

// --- Explorer tools wiring (instance_properties/find, histogram, services, report) ---

test("explorer: instance_properties catalog-list pass-through when properties omitted + useReflection:false", async (t) => {
  const s = await setup(t);
  const r = await s.handlers.get("instance_properties")!({ path: "game.Workspace.A", className: "Part", useReflection: false, client: "Solara#1" });
  assert.equal(textOf(r).ok, true);
  const call = s.calls.find((c) => c.kind === "instance_properties");
  assert.ok(call, "instance_properties job dispatched");
  const payload = call.payload as Record<string, unknown>;
  assert.deepEqual(payload.properties, resolvePropertyList("Part"), "catalog list passed explicitly");
  assert.equal(payload.propertiesSource, "catalog");
  assert.equal(payload.useReflection, undefined);
  assert.equal(payload.path, "game.Workspace.A");
  assert.equal(payload.client, undefined, "client stripped from loader payload");
  assert.equal(thirdObj(call).clientKey, "Solara#1");
});

test("explorer: instance_properties explicit properties win; default is useReflection:true", async (t) => {
  const s = await setup(t);
  await s.handlers.get("instance_properties")!({ path: "game.Workspace.A", properties: ["Name", "ClassName"], useReflection: false });
  const c1 = s.calls.find((c) => c.kind === "instance_properties")!;
  assert.deepEqual((c1.payload as Record<string, unknown>).properties, ["Name", "ClassName"]);
  assert.equal((c1.payload as Record<string, unknown>).propertiesSource, undefined);

  await s.handlers.get("instance_properties")!({ name: "A", className: "Part" });
  const c2 = s.calls.filter((c) => c.kind === "instance_properties")[1];
  const p2 = c2.payload as Record<string, unknown>;
  assert.equal(p2.useReflection, true);
  assert.equal(p2.properties, undefined);
});

test("explorer: instance_find / class_histogram / services_inventory dispatch kind+args+client", async (t) => {
  const s = await setup(t);
  const findArgs = { className: "BasePart", namePattern: "wal", tag: "enemy", attribute: { name: "Hp", value: 3 }, propertyEquals: { property: "Anchored", value: true }, limit: 10, cursor: "20", client: "Frost#1" };
  assert.equal(textOf(await s.handlers.get("instance_find")!(findArgs)).ok, true);
  const fc = s.calls.find((c) => c.kind === "instance_find");
  assert.ok(fc, "instance_find dispatched");
  const { client: _xc, ...findPayload } = findArgs;
  assert.deepEqual(fc.payload, findPayload);
  assert.equal(thirdObj(fc).clientKey, "Frost#1");

  assert.equal(textOf(await s.handlers.get("class_histogram")!({ rootPath: "game.Workspace", client: "Solara#1" })).ok, true);
  const hc = s.calls.find((c) => c.kind === "class_histogram");
  assert.ok(hc, "class_histogram dispatched");
  assert.deepEqual(hc.payload, { rootPath: "game.Workspace" });
  assert.equal(thirdObj(hc).clientKey, "Solara#1");

  assert.equal(textOf(await s.handlers.get("services_inventory")!({ services: ["Workspace", "Lighting"] })).ok, true);
  const sc = s.calls.find((c) => c.kind === "services_inventory");
  assert.ok(sc, "services_inventory dispatched");
  assert.deepEqual(sc.payload, { services: ["Workspace", "Lighting"] });
});

test("explorer: game_explorer_report payload-only needs no client/job; live-fetch fetches histogram+tree", async (t) => {
  const s = await setup(t);
  const before = s.calls.length;
  const payloadOnly = textOf(await s.handlers.get("game_explorer_report")!({
    histogram: { total: 2, byClass: { DataModel: 1, Part: 1 } },
    tree: { name: "game", class: "DataModel", path: "game", children: [{ name: "A", class: "Part", path: "game.A" }] },
    propertiesByPath: { "game.A": { Name: { value: "A" } } },
  }));
  assert.equal(payloadOnly.ok, true);
  assert.equal((payloadOnly.report as Record<string, unknown>).status, "complete");
  assert.match(String(payloadOnly.summary), /Explorer completeness: complete/);
  assert.deepEqual(payloadOnly.fetched, []);
  assert.equal(s.calls.length, before, "payload-only mode dispatches no jobs");

  const live = textOf(await s.handlers.get("game_explorer_report")!({ client: "Solara#1" }));
  assert.equal(live.ok, true);
  assert.deepEqual(live.fetched, ["class_histogram", "instance_tree"]);
  assert.ok(s.calls.some((c) => c.kind === "class_histogram"), "live fetch dispatched class_histogram");
  assert.ok(s.calls.some((c) => c.kind === "instance_tree"), "live fetch dispatched instance_tree");
  assert.equal((live.report as Record<string, unknown>).status, "complete");
});

test("explorer: startup enablement hides new client tools pre-connect, keeps game_explorer_report (server-side)", async () => {
  const ev = computeEnabled({ platform: "win32", clients: [], dynamicTools: true });
  for (const n of ["instance_properties", "instance_find", "class_histogram", "services_inventory"]) {
    assert.ok(!ev.enabled.includes(n), `${n} hidden pre-connect`);
    assert.ok(ev.disabled.some((d) => d.name === n), `${n} disabled pre-connect`);
  }
  assert.ok(ev.enabled.includes("game_explorer_report"), "game_explorer_report listed pre-connect (server-side)");
  // Presentation client-jobs hide pre-connect (128 registered - 57 gated = 71
  // startup-listed); game_profile_report and game_profile are server-side
  // and stay listed; DISCOVER client-jobs hide pre-connect; COVERAGE
  // client-jobs hide while remote_shadow_query/coverage_report stay listed.
  for (const n of ["game_tree_render", "script_beautify", "script_outline", "remote_inventory"]) {
    assert.ok(!ev.enabled.includes(n), `${n} hidden pre-connect`);
    assert.ok(ev.disabled.some((d) => d.name === n), `${n} disabled pre-connect`);
  }
  assert.ok(ev.enabled.includes("game_profile_report"), "game_profile_report listed pre-connect (server-side)");
  assert.ok(ev.enabled.includes("game_profile"), "game_profile listed pre-connect (server-side)");
  for (const n of ["script_analyze", "bytecode_constants"]) {
    assert.ok(!ev.enabled.includes(n), `${n} hidden pre-connect`);
    assert.ok(ev.disabled.some((d) => d.name === n), `${n} disabled pre-connect`);
  }
  // With a client present (no caps/probes required) the four client tools enable.
  const ev2 = computeEnabled({ platform: "win32", authoritativeKey: "Solara#1", clients: [{ clientKey: "Solara#1", active: true }], dynamicTools: true });
  for (const n of ["instance_properties", "instance_find", "class_histogram", "services_inventory", "game_explorer_report"]) {
    assert.ok(ev2.enabled.includes(n), `${n} enabled with client connected`);
  }
  // Ungated presentation jobs enable on connection alone; beautify/outline
  // additionally need decompile capability (absent here) and stay disabled.
  for (const n of ["game_tree_render", "remote_inventory", "game_profile_report"]) {
    assert.ok(ev2.enabled.includes(n), `${n} enabled with client connected`);
  }
  for (const n of ["script_beautify", "script_outline"]) {
    assert.ok(!ev2.enabled.includes(n), `${n} disabled without decompile capability`);
  }
});

test("decompile wiring: script_beautify cleanup/rename opts pass through to beautifyLuau and return additive fields", async (t) => {
  const s = await setup(t);
  // Default (opts omitted): byte-identical clean-room output, no additive fields.
  const plain = textOf(await s.handlers.get("script_beautify")!({ path: "game.Workspace.Beautify" }));
  assert.equal(plain.ok, true, JSON.stringify(plain));
  assert.equal(plain.cleanupApplied, undefined);
  assert.equal(plain.renamesApplied, undefined);
  assert.ok(String(plain.source).includes("[bytecode]"), "sentinel retained by default");
  // Opt-ins on: cleanup strips sourced artifacts, rename applies heuristic.
  const on = textOf(await s.handlers.get("script_beautify")!({ path: "game.Workspace.Beautify", cleanup: true, rename: true }));
  assert.equal(on.ok, true, JSON.stringify(on));
  assert.deepEqual(on.cleanupApplied, ["strip-sentinel-lines", "strip-provenance-header"]);
  assert.deepEqual(on.renamesApplied, [{ from: "p", to: "svc_Players", line: 1 }]);
  assert.equal(on.source, 'local svc_Players = game:GetService("Players")\nprint(svc_Players)');
  // Opt-ins off explicitly: still no additive fields (byte-identical to plain).
  const off = textOf(await s.handlers.get("script_beautify")!({ path: "game.Workspace.Beautify", cleanup: false, rename: false }));
  assert.equal(off.source, plain.source);
  assert.equal(off.cleanupApplied, undefined);
  assert.equal(off.renamesApplied, undefined);
});

test("decompile wiring: bytecode_disasm dispatches script_bytecode job and disassembles server-side; gated without getscriptbytecode", async (t) => {
  const s = await setup(t, { present: { decompile: "function", getscriptbytecode: "function" } });
  const out = textOf(await s.handlers.get("bytecode_disasm")!({ path: "game.Workspace.A", maxInstructionsPerProto: 5 }));
  assert.equal(out.ok, true, JSON.stringify(out));
  const call = s.calls.find((c) => c.kind === "script_bytecode");
  assert.ok(call, "script_bytecode job dispatched");
  assert.deepEqual(call.payload, { target: "game.Workspace.A", path: "game.Workspace.A" });
  const protos = out.protos as Array<{ instructions: Array<{ name: string; opcode: number }> }>;
  assert.equal(protos.length, 1);
  assert.equal(protos[0].instructions[0].name, "LOP_RETURN");
  assert.equal((out.disasm as { version?: number }).version, 3);
  assert.ok(out.evidence !== null && typeof out.evidence === "object", "evidence header returned");
  // Gate: decompile alone must not satisfy bytecode_disasm (needs getscriptbytecode).
  const blocked = await setup(t, { present: { decompile: "function" } });
  const res = await blocked.handlers.get("bytecode_disasm")!({ path: "game.Workspace.A" });
  assert.equal(res.isError, true, "bytecode_disasm blocked without getscriptbytecode");
  assert.equal(blocked.calls.filter((c) => c.kind === "script_bytecode").length, 0, "no job dispatched when gated");
});

test("decompile wiring: tools_status includes bytecode_disasm gated pre-connect; startup-listed derives to 89 (FIX-15 server-side tools listed; D11 saveinstance_export always listed; Epic2 file_* server-side listed)", async (t) => {
  const s = await setup(t);
  const ev = computeEnabled({ platform: "win32", clients: [], dynamicTools: true });
  assert.ok(!ev.enabled.includes("bytecode_disasm"), "bytecode_disasm hidden pre-connect (client-job gated)");
  assert.ok(ev.disabled.some((d) => d.name === "bytecode_disasm"), "bytecode_disasm listed as disabled pre-connect");
  assert.equal(ev.enabled.length, 89, "startup-listed is 89 (177 registered - 88 gated; FIX-15 bridge/job/watch tools listed server-side; D11 saveinstance_export always listed; Epic2 file_* listed)");
  assert.ok(ev.enabled.includes("api_lookup"), "api_lookup listed pre-connect (server-side)");
  assert.ok(!ev.enabled.includes("flow_recorder") && !ev.enabled.includes("bookmark"), "flow_recorder/bookmark hidden pre-connect (status_pill mirror)");
  assert.ok(ev.enabled.includes("reference_graph") && ev.enabled.includes("game_brief"), "reference_graph/game_brief server-side listed pre-connect");
  assert.ok(!ev.enabled.includes("executor_compile"), "executor_compile gated pre-connect (loadstring)");
  const status = textOf(await s.handlers.get("executor_tools_status")!({}));
  const tools = status.tools as Array<{ name: string; enabled: boolean }>;
  const entry = tools.find((x) => x.name === "bytecode_disasm");
  assert.ok(entry, "tools_status includes bytecode_disasm");
  assert.equal(entry.enabled, false, "bytecode_disasm gated in tools_status under default fake caps (no getscriptbytecode)");
});

test("coverage: remote_shadow_start/stop dispatch jobs; shadow_events drains into store and query round-trips", async (t) => {
  const s = await setup(t);
  const start = textOf(await s.handlers.get("remote_shadow_start")!({ maxRemotes: 10, includeUnreliable: true, client: "Solara#1", timeoutMs: 5000 }));
  assert.equal(start.ok, true);
  assert.equal(s.calls[0].kind, "shadow_start");
  assert.deepEqual(s.calls[0].payload, { maxRemotes: 10, includeUnreliable: true });
  assert.deepEqual(thirdObj(s.calls[0]), { clientKey: "Solara#1", timeoutMs: 5000 });
  assert.equal((start.value as Record<string, unknown>).active, true);

  const stop = textOf(await s.handlers.get("remote_shadow_stop")!({ client: "Frost#1" }));
  assert.equal(stop.ok, true);
  assert.equal(s.calls[1].kind, "shadow_stop");
  assert.deepEqual(s.calls[1].payload, {});
  assert.deepEqual(thirdObj(s.calls[1]), { clientKey: "Frost#1", timeoutMs: 30000 });

  const drained = textOf(await s.handlers.get("remote_shadow_events")!({ client: "Solara#1", limit: 5 }));
  assert.equal(drained.ok, true);
  assert.equal(drained.stored, 2);
  assert.equal(drained.skipped, 0);
  assert.equal(drained.clientKey, "Solara#1");
  assert.equal(drained.count, 2);
  assert.equal(drained.nextSince, 2);
  const events = drained.events as Array<Record<string, unknown>>;
  assert.equal(events.length, 2);
  assert.equal(events[0].remotePath, "game.ReplicatedStorage.Ping");
  assert.equal(events[0].clientKey, "Solara#1");
  assert.equal(events[1].remotePath, "game.ReplicatedStorage.Tick");
  assert.equal(events[1].id, (events[0].id as number) + 1);
  assert.equal((drained.stats as Record<string, unknown>).total, 2);
  assert.equal(s.calls[2].kind, "shadow_events");
  assert.deepEqual(s.calls[2].payload, { limit: 5 });

  const filtered = textOf(await s.handlers.get("remote_shadow_query")!({ remotePath: "game.ReplicatedStorage.Ping", clientKey: "Solara#1" }));
  assert.equal(filtered.ok, true);
  assert.equal(filtered.count, 1);
  assert.equal((filtered.events as Array<Record<string, unknown>>)[0].remotePath, "game.ReplicatedStorage.Ping");
  const all = textOf(await s.handlers.get("remote_shadow_query")!({}));
  assert.equal(all.count, 2);
  assert.equal((all.stats as Record<string, unknown>).total, 2);
});

test("coverage: scripts_harvest lists/decompiles/analyzes/ingests via injected jobs only and is resumable", async (t) => {
  const s = await setup(t);
  const bad = await s.handlers.get("scripts_harvest")!({});
  assert.equal(bad.isError, true);
  assert.equal(textOf(bad).ok, false);
  assert.match(String(textOf(bad).error), /missing placeId/);

  const r = textOf(await s.handlers.get("scripts_harvest")!({ placeId: 123, concurrency: 2 }));
  assert.equal(r.ok, true);
  assert.equal(r.placeId, "123");
  assert.equal(r.clientKey, "Solara#1");
  assert.deepEqual(r.summary, { total: 2, ok: 2, failed: 0, skipped: 0, coverage: { Workspace: 1, ReplicatedStorage: 1 }, storedSources: 2, storeErrors: 0 });
  const manifest = r.manifest as Record<string, unknown>;
  assert.equal(manifest.placeId, "123");
  assert.deepEqual(manifest.completedIds, ["game.ReplicatedStorage.B", "game.Workspace.A"]);
  const results = r.results as Array<Record<string, unknown>>;
  assert.deepEqual(results.map((x) => [x.path, x.status, x.analyzed]), [
    ["game.ReplicatedStorage.B", "ok", true],
    ["game.Workspace.A", "ok", true],
  ]);
  const kinds = s.calls.map((c) => c.kind);
  assert.ok(kinds.includes("script_list"), "script_list dispatched");
  assert.equal(kinds.filter((k) => k === "script_decompile").length, 2);
  assert.ok(!kinds.includes("script_bytecode"), "no script_bytecode job without getscriptbytecode");
  assert.ok(!kinds.includes("execute"), "scripts_harvest never dispatches host execute");
  const listCall = s.calls.find((c) => c.kind === "script_list")!;
  assert.deepEqual(listCall.payload, { limit: 1000 });
  const decCall = s.calls.find((c) => c.kind === "script_decompile")!;
  const decPayload = decCall.payload as Record<string, unknown>;
  assert.equal(decPayload.target, decPayload.path, "decompile sends target and path");
  assert.ok(["game.Workspace.A", "game.ReplicatedStorage.B"].includes(String(decPayload.path)));
  const stored = await s.profileStore.get("123");
  assert.ok(stored, "harvest ingested a profile for placeId 123");
  assert.ok(stored!.inventories.constants.strings.includes("harvestString"), "sourceAnalysis strings ingested");
  assert.deepEqual(stored!.inventories.scripts, ["game.ReplicatedStorage.B", "game.Workspace.A"], "harvested script paths recorded in profile");
  const brief = textOf(await s.handlers.get("game_brief")!({ placeId: 123 }));
  assert.equal(brief.ok, true, JSON.stringify(brief));
  assert.match(String(brief.headline), /2 scripts/);

  const beforeResume = s.calls.length;
  const second = textOf(await s.handlers.get("scripts_harvest")!({ placeId: 123, resume: manifest }));
  assert.equal(second.ok, true);
  assert.deepEqual(second.summary, { total: 2, ok: 0, failed: 0, skipped: 2, coverage: { Workspace: 1, ReplicatedStorage: 1 }, storedSources: 0, storeErrors: 0 });
  const secondResults = second.results as Array<Record<string, unknown>>;
  assert.ok(secondResults.every((x) => x.status === "skipped-done"));
  const resumeKinds = s.calls.slice(beforeResume).map((c) => c.kind);
  assert.ok(!resumeKinds.includes("script_decompile"), "resume never redecompiles completed scripts");
});

test("coverage: scripts_harvest wires script_bytecode and parses bytecode only when getscriptbytecode is scanned present", async (t) => {
  const s = await setup(t, { present: { decompile: "function", getscriptbytecode: "function" } });
  const r = textOf(await s.handlers.get("scripts_harvest")!({ placeId: "456" }));
  assert.equal(r.ok, true);
  assert.equal(r.clientKey, "Solara#1");
  assert.deepEqual(r.summary, { total: 2, ok: 2, failed: 0, skipped: 0, coverage: { Workspace: 1, ReplicatedStorage: 1 }, storedSources: 2, storeErrors: 0 });
  const kinds = s.calls.map((c) => c.kind);
  assert.equal(kinds.filter((k) => k === "script_bytecode").length, 2, "script_bytecode job used when scan has getscriptbytecode");
  const bcCall = s.calls.find((c) => c.kind === "script_bytecode")!;
  const bcPayload = bcCall.payload as Record<string, unknown>;
  assert.equal(bcPayload.target, bcPayload.path, "script_bytecode sends target and path");
  assert.ok(["game.Workspace.A", "game.ReplicatedStorage.B"].includes(String(bcPayload.path)));
  const stored = await s.profileStore.get("456");
  assert.ok(stored, "harvest ingested a profile for placeId 456");
  assert.ok(stored!.inventories.constants.strings.includes("helloConstant"), "parsed bytecode strings ingested");
  assert.deepEqual(stored!.inventories.scripts, ["game.ReplicatedStorage.B", "game.Workspace.A"], "harvested script paths recorded in profile");
});

test("coverage: coverage_report renders from effective client scan and flags caveat with no scan", async (t) => {
  const s = await setup(t);
  const withScan = textOf(await s.handlers.get("coverage_report")!({}));
  assert.equal(withScan.ok, true);
  assert.equal(withScan.clientKey, "Solara#1");
  assert.equal(withScan.executor, "fake-executor");
  assert.equal(withScan.caveat, null);
  assert.equal(withScan.markdown, withScan.rendered);
  assert.match(String(withScan.markdown), /^# Coverage Report/);
  const report = withScan.report as Record<string, unknown>;
  assert.ok(Array.isArray(report.cells) && (report.cells as unknown[]).length > 0);
  assert.ok((report.summary as Record<string, unknown>).covered !== undefined);
  assert.ok(Array.isArray(report.gaps));
  assert.equal(s.calls.some((c) => c.kind === "execute" || c.kind === "scan" || c.kind === "script_list"), false, "no job dispatched");

  s.bridge.setCapabilities(null);
  const uncapped = textOf(await s.handlers.get("coverage_report")!({}));
  assert.equal(uncapped.ok, true);
  assert.equal(uncapped.executor, null);
  assert.match(String(uncapped.caveat), /no capability scan/);
  const cells = (uncapped.report as Record<string, unknown>).cells as Array<Record<string, unknown>>;
  assert.ok(cells.every((c) => c.effective === c.verdict), "no scan leaves research verdicts untouched");
});

// --- fix18 wiring: gated loader jobs, mutation undo, projection, preflight, meta ---

const FIX18_PRESENT = { decompile: "function", getgenv: "function", "Drawing.new": "function", "WebSocket.connect": "function", getconnections: "function", getgc: "function", saveinstance: "function", getfps: "function" };

test("fix18: drawing/ws/getconnections/gc/save/telemetry dispatch loader kinds with client", async (t) => {
  const s = await setup(t, { present: FIX18_PRESENT });
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["drawing_create", { type: "Line", props: { Visible: true }, client: "Solara#1" }, "drawing_create"],
    ["drawing_update", { id: "d1", props: { Text: "x" } }, "drawing_update"],
    ["drawing_remove", { id: "d1" }, "drawing_remove"],
    ["drawing_list", {}, "drawing_list"],
    ["ws_connect", { url: "wss://example.invalid/sock" }, "ws_connect"],
    ["ws_send", { id: "ws1", message: "hello" }, "ws_send"],
    ["ws_poll", { id: "ws1", limit: 5 }, "ws_poll"],
    ["ws_close", { id: "ws1" }, "ws_close"],
    ["getconnections", { instancePath: "game.Workspace", signalName: "ChildAdded" }, "getconnections"],
    ["search_gc", { typeFilter: "function", limit: 3 }, "search_gc"],
    ["saveinstance_export", { confirm: true }, "saveinstance_export"],
    ["telemetry", {}, "telemetry"],
  ];
  for (const [tool, args, kind] of cases) {
    const before = s.calls.length;
    const r = textOf(await s.handlers.get(tool)!(args));
    assert.equal(r.ok, true, `${tool}: ${JSON.stringify(r)}`);
    assert.equal(s.calls[before].kind, kind, `${tool} dispatched ${kind}`);
  }
  const wsSend = s.calls.find((c) => c.kind === "ws_send")!;
  assert.equal((wsSend.payload as Record<string, unknown>).data, "hello", "message alias mapped to data");
  assert.equal((wsSend.payload as Record<string, unknown>).message, undefined);
  // D11: saveinstance_export dispatches the frozen §9.2 payload (exportId +
  // clamped caps + artifact hint), ungated; timeout/client never forwarded.
  const siCall = s.calls.find((c) => c.kind === "saveinstance_export")!;
  const siPayload = siCall.payload as Record<string, unknown>;
  assert.equal(typeof siPayload.exportId, "string", "exportId generated host-side");
  assert.equal(siPayload.root, "game");
  assert.equal(siPayload.format, "binary");
  assert.equal(siPayload.engine, "auto");
  assert.equal(siPayload.maxInstances, 200000);
  assert.equal(siPayload.maxBytes, 268435456);
  assert.equal(siPayload.timeBudgetMs, 600000);
  assert.equal(siPayload.timeoutMs, undefined);
  assert.equal(siPayload.client, undefined);
  assert.equal(siPayload.options, undefined);
});

test("fix18: drawing gates when Drawing.new absent (structured capability_gate_blocked code)", async (t) => {
  const s = await setup(t);
  const r = await s.handlers.get("drawing_create")!({ type: "Line" });
  assert.equal(r.isError, true);
  assert.equal(textOf(r).code, "capability_gate_blocked");
  assert.equal(s.calls.length, 0, "gate blocks dispatch");
});

test("fix18: instance_set_properties records undo (after-only caveat); instance_undo executes inverse set_properties", async (t) => {
  const s = await setup(t, { present: FIX18_PRESENT });
  const set = textOf(await s.handlers.get("instance_set_properties")!({ path: "game.Workspace.A", properties: { Anchored: true }, client: "Solara#1", confirm: true }));
  assert.equal(set.ok, true);
  assert.equal(typeof set.undoId, "string");
  assert.match(String(set.undoCaveat ?? ""), /no before-values/);
  const beforeUndo = s.calls.length;
  const undo = textOf(await s.handlers.get("instance_undo")!({ client: "Solara#1", confirm: true }));
  assert.equal(undo.ok, true, JSON.stringify(undo));
  assert.equal(s.calls[beforeUndo].kind, "instance_set_properties");
  assert.deepEqual((s.calls[beforeUndo].payload as Record<string, unknown>).path, "game.Workspace.A");
  const empty = await s.handlers.get("instance_undo")!({ client: "Solara#1", confirm: true });
  assert.equal(textOf(empty).code, "nothing_to_undo");
});

test("fix18: instance_create -> instance_undo destroys; instance_destroy -> instance_undo recreates best-effort", async (t) => {
  const s = await setup(t, { present: FIX18_PRESENT });
  const created = textOf(await s.handlers.get("instance_create")!({ className: "Folder", parentPath: "game.Workspace", name: "Made", client: "Solara#1", confirm: true }));
  assert.equal(created.ok, true);
  assert.equal(typeof created.undoId, "string");
  const undo1 = textOf(await s.handlers.get("instance_undo")!({ client: "Solara#1", confirm: true }));
  assert.equal(undo1.ok, true);
  assert.equal(s.calls[s.calls.length - 1].kind, "instance_destroy");
  const destroyed = textOf(await s.handlers.get("instance_destroy")!({ path: "game.Workspace.Old", client: "Solara#1", confirm: true }));
  assert.equal(destroyed.ok, true);
  assert.match(String(destroyed.undoCaveat ?? ""), /children/);
  const undo2 = textOf(await s.handlers.get("instance_undo")!({ client: "Solara#1", confirm: true }));
  assert.equal(undo2.ok, true, JSON.stringify(undo2));
  const last = s.calls[s.calls.length - 1];
  assert.equal(last.kind, "instance_create");
  assert.equal((last.payload as Record<string, unknown>).parentPath, "game.Workspace");
});

test("fix18: world_to_screen server-side from CFrame components; behind-camera honest nulls", async (t) => {
  const s = await setup(t);
  const camera = { __type: "CFrame", components: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] };
  const front = textOf(await s.handlers.get("world_to_screen")!({ position: [0, 0, -10], camera, viewport: { w: 800, h: 600 }, fovY: 90 }));
  assert.equal(front.ok, true);
  assert.equal(front.x, 400); assert.equal(front.y, 300); assert.equal(front.behind, false);
  // components rows give look = -back = (0,0,-1); point at +z is behind.
  const behind = textOf(await s.handlers.get("world_to_screen")!({ position: [0, 0, 10], camera, viewport: { width: 800, height: 600 }, fovY: 90 }));
  assert.equal(behind.behind, true); assert.equal(behind.x, null);
  assert.equal(s.calls.length, 0, "camera supplied: no client job");
});

test("fix18: preflight warn/block/off on executor_execute", async (t) => {
  const s = await setup(t);
  const destructive = "game:Destroy()";
  const blocked = await s.handlers.get("executor_execute")!({ code: destructive, preflight_: "block" });
  assert.equal(blocked.isError, true);
  const bb = textOf(blocked);
  assert.equal(bb.code, "preflight_blocked");
  assert.ok((bb.patterns as string[]).includes("game_destroy"));
  assert.equal(s.calls.length, 0, "block dispatches nothing");
  const unconfirmed = await s.handlers.get("executor_execute")!({ code: destructive });
  assert.equal(unconfirmed.isError, true);
  const uc = textOf(unconfirmed);
  assert.equal(uc.code, "confirmation_required");
  assert.equal(uc.confirmationTier, "destructive");
  assert.ok((uc.patterns as string[]).includes("game_destroy"));
  assert.ok((uc.preflightWarnings as string[]).includes("game_destroy"));
  assert.equal(s.calls.length, 0, "unconfirmed warn-mode dispatch refused before any snapshot/dispatch");
  const warned = textOf(await s.handlers.get("executor_execute")!({ code: destructive, confirm: true }));
  assert.equal(warned.ok, true);
  assert.ok((warned.preflightWarnings as string[]).includes("game_destroy"));
  const callsAfterConfirm = s.calls.length;
  assert.ok(callsAfterConfirm > 0, "confirm:true warn-mode hit dispatches");
  const legacy = textOf(await s.handlers.get("executor_execute")!({ code: destructive, confirmed: true }));
  assert.equal(legacy.ok, true, JSON.stringify(legacy));
  assert.ok(s.calls.length > callsAfterConfirm, "legacy confirmed:true also dispatches");
  const off = textOf(await s.handlers.get("executor_execute")!({ code: destructive, preflight_: "off" }));
  assert.equal(off.preflightWarnings, undefined);
  const beforeClean = s.calls.length;
  const clean = textOf(await s.handlers.get("executor_execute")!({ code: "return 1" }));
  assert.equal(clean.preflightWarnings, undefined);
  assert.ok(s.calls.length > beforeClean, "clean code with no confirm still dispatches");
  // A destructive-looking string literal is NOT a preflight hit (patterns match
  // calls): it must dispatch without confirm and carry no preflightWarnings.
  const beforeLiteral = s.calls.length;
  const literal = textOf(await s.handlers.get("executor_execute")!({ code: 'local s = "os.exit" return s' }));
  assert.equal(literal.ok, true, JSON.stringify(literal));
  assert.equal(literal.preflightWarnings, undefined);
  assert.equal(literal.code, undefined);
  assert.ok(s.calls.length > beforeLiteral, "string-literal code dispatches (no preflight hit)");
});

test("fix18: tool_search returns matches with enabled state; host_close_roblox + shareLink join", async (t) => {
  const s = await setup(t);
  const search = textOf(await s.handlers.get("tool_search")!({ query: "drawing" }));
  assert.equal(search.ok, true);
  const names = (search.tools as Array<Record<string, unknown>>).map((x) => x.name);
  assert.ok(names.includes("drawing_create") && names.includes("drawing_list"), names.join(","));
  const entry = (search.tools as Array<Record<string, unknown>>).find((x) => x.name === "drawing_create")!;
  assert.equal(typeof entry.enabled, "boolean");
  assert.equal(entry.kind, "client-job");
  assert.ok("client" in (s.schemas.get("drawing_create") ?? {}));
  assert.ok("shareLink" in (s.schemas.get("roblox_join_server") ?? {}), "roblox_join_server gained shareLink");
  assert.ok("preflight_" in (s.schemas.get("executor_execute") ?? {}), "executor_execute gained preflight_");
  const closed = textOf(await s.handlers.get("host_close_roblox")!({ pid: 4242, confirm: true }));
  assert.equal(closed.ok, true);
  assert.equal(closed.pid, 4242);
  const share = textOf(await s.handlers.get("roblox_join_server")!({ shareLink: "https://www.roblox.com/share?code=0123456789abcdef0123456789abcdef&type=Server", confirm: true }));
  assert.equal(share.ok, true, JSON.stringify(share));
  assert.equal(share.verified, true, "opaque share link verified passthrough via resolveJoinInput");
  assert.match(String(share.uri), /\/share\?code=/);
});

// --- FIX-8 wiring: remote_fire (+shadow replay), watch_*, job_*, corpus, saveinstance ---

test("fix8: remote_fire dispatches loader job; eventId replays path/args from shadow store", async (t) => {
  const s = await setup(t);
  const direct = textOf(await s.handlers.get("remote_fire")!({ path: "game.ReplicatedStorage.Ping", args: [1, "x"], client: "Solara#1" }));
  assert.equal(direct.ok, true);
  assert.equal(s.calls[0].kind, "remote_fire");
  assert.deepEqual(s.calls[0].payload, { path: "game.ReplicatedStorage.Ping", args: [1, "x"] });
  // Seed the shadow store, then replay by id.
  const rec = s.shadowStore.record({ remotePath: "game.ReplicatedStorage.Tick", remoteClass: "RemoteEvent", args: [7, "hi"] });
  const replay = textOf(await s.handlers.get("remote_fire")!({ eventId: rec.id, client: "Solara#1" }));
  assert.equal(replay.ok, true, JSON.stringify(replay));
  const replayCall = s.calls.find((c) => c.kind === "remote_fire" && (c.payload as Record<string, unknown>).path === "game.ReplicatedStorage.Tick")!;
  assert.deepEqual((replayCall.payload as Record<string, unknown>).args, [7, "hi"]);
  const missing = await s.handlers.get("remote_fire")!({ eventId: 99999 });
  assert.equal(textOf(missing).code, "not_found");
  const noPath = await s.handlers.get("remote_fire")!({});
  assert.equal(textOf(noPath).code, "invalid_argument");
});

test("fix8: watch_start/list/events/stop round-trip over the bridge; job_start/status/cancel lifecycle", async (t) => {
  const s = await setup(t);
  const started = textOf(await s.handlers.get("watch_start")!({ type: "predicate", code: "return true", intervalMs: 250, client: "Solara#1" }));
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(typeof started.watcherId, "string");
  const listed = textOf(await s.handlers.get("watch_list")!({}));
  assert.equal(listed.ok, true);
  assert.equal((listed.watchers as Array<Record<string, unknown>>).length, 1);
  const events = textOf(await s.handlers.get("watch_events")!({ id: started.watcherId }));
  assert.equal(events.ok, true);
  assert.ok(Array.isArray(events.events));
  const stopped = textOf(await s.handlers.get("watch_stop")!({ id: started.watcherId }));
  assert.equal(stopped.stopped, true);
  const badEvents = await s.handlers.get("watch_events")!({ id: "watcher-nope" });
  assert.equal(textOf(badEvents).code, "not_found");
  // Server-side listing honesty: with no executor connected, watch_start
  // refuses with no_client instead of starting a watcher that can only error.
  const b = s.bridge as unknown as { listClients?: () => unknown[]; clientStatus?: () => unknown };
  const origList = b.listClients;
  const origStatus = b.clientStatus;
  b.listClients = () => [];
  b.clientStatus = () => ({ clientKey: null, clients: [] });
  try {
    const noClient = await s.handlers.get("watch_start")!({ type: "predicate", code: "return true" });
    assert.equal(textOf(noClient).code, "no_client");
  } finally {
    b.listClients = origList;
    b.clientStatus = origStatus;
  }

  const job = textOf(await s.handlers.get("job_start")!({ kind: "instance_tree", payload: { root: "game" }, client: "Solara#1" }));
  assert.equal(job.ok, true);
  assert.equal(job.status, "running");
  assert.equal(typeof job.jobId, "string");
  await new Promise((r) => setTimeout(r, 10));
  const status = textOf(await s.handlers.get("job_status")!({ jobId: job.jobId }));
  assert.equal(status.ok, true);
  assert.equal(status.status, "done");
  const cancelled = textOf(await s.handlers.get("job_cancel")!({ jobId: job.jobId }));
  assert.equal(cancelled.cancelled, false, "finished job cannot be cancelled");
  const missing = await s.handlers.get("job_status")!({ jobId: "job-nope" });
  assert.equal(textOf(missing).code, "not_found");
});

test("fix8: scripts_harvest fills corpus; scripts_search_corpus finds harvested source", async (t) => {
  const s = await setup(t);
  const r = textOf(await s.handlers.get("scripts_harvest")!({ placeId: 123 }));
  assert.equal(r.ok, true);
  assert.equal((r.summary as Record<string, unknown>).storedSources, 2);
  const search = textOf(await s.handlers.get("scripts_search_corpus")!({ query: "harvestString", placeId: 123 }));
  assert.equal(search.ok, true);
  assert.equal(search.count, 2);
  const hits = search.hits as Array<Record<string, unknown>>;
  assert.equal(hits[0].placeId, "123");
  assert.match(String(hits[0].snippet), /harvestString/);
});

test("fix8: saveinstance_retrieve honest not-found lists searchedDirs; found file stored under exports/", async (t) => {
  const s = await setup(t);
  const emptyDir = path.join(s.dir, "no-exports-here");
  await mkdir(emptyDir, { recursive: true });
  const notFound = textOf(await s.handlers.get("saveinstance_retrieve")!({ candidateDirs: [emptyDir] }));
  assert.equal(notFound.ok, false);
  assert.equal(notFound.code, "not_found");
  assert.deepEqual(notFound.found, []);
  assert.ok((notFound.searchedDirs as string[]).some((d) => d.includes("no-exports-here")), `searchedDirs=${JSON.stringify(notFound.searchedDirs)}`);

  const candDir = path.join(s.dir, "cand");
  await mkdir(candDir, { recursive: true });
  // R5: a .rbxm retrieve must be structurally complete; use a minimal binary
  // artifact (arbitrary payload bytes + well-formed END chunk) instead of the
  // legacy "FAKE-RBXMX" text stub, which the completeness check now refuses.
  const endChunk = Buffer.concat([
    Buffer.from("END\0", "latin1"),
    (() => { const b = Buffer.alloc(4); b.writeUInt32LE(0, 0); return b; })(),
    (() => { const b = Buffer.alloc(4); b.writeUInt32LE(9, 0); return b; })(),
    Buffer.alloc(4),
    Buffer.from("</roblox>", "latin1"),
  ]);
  const fakeBinary = Buffer.concat([Buffer.from("FAKE-RBXMX", "latin1"), endChunk]);
  await writeFile(path.join(candDir, "dump.rbxm"), fakeBinary);
  const got = textOf(await s.handlers.get("saveinstance_retrieve")!({ candidateDirs: [candDir] }));
  assert.equal(got.ok, true, JSON.stringify(got));
  assert.equal(got.storedPath, "exports/dump.rbxm");
  assert.equal(got.size, fakeBinary.length);
  assert.equal(got.complete, true);
  assert.equal(got.correlation, "mtime-window");
  assert.equal(typeof got.sha256, "string");
  assert.equal((got.sha256 as string).length, 64);
  const storedText = await s.exportsVfs.readfile("exports/dump.rbxm");
  assert.equal(storedText, fakeBinary.toString("utf8"));
});

// --- Round2 wiring: remote_schema, game_dump, autoexec_install,
// screenshot_diff, profile_prune, gated loader jobs, MCP prompts ---

const ROUND2_TOOLS = ["remote_schema", "game_dump", "autoexec_install", "screenshot_diff", "profile_prune", "fpscap_get", "fpscap_set", "thread_identity_get", "thread_identity_set", "actors_list", "metatable_inspect", "hidden_props", "signal_extras", "teleport_queue_read", "teleport_queue_clear", "script_provenance", "status_pill"];
const ROUND2_PRESENT = { getfpscap: "function", setfpscap: "function", getthreadidentity: "function", setthreadidentity: "function", getactors: "function", getrawmetatable: "function", gethiddenproperty: "function", getteleportqueue: "function", clearteleportqueue: "function", getcallingscript: "function", decompile: "function" };

test("round2: all 17 tools registered; gated loader jobs dispatch kinds; gate blocks without caps", async (t) => {
  const s = await setup(t, { present: ROUND2_PRESENT });
  for (const n of ROUND2_TOOLS) assert.ok(s.handlers.has(n), `${n} registered`);
  const cases: Array<[string, Record<string, unknown>]> = [
    ["fpscap_get", {}], ["fpscap_set", { value: 60 }],
    ["thread_identity_get", {}], ["thread_identity_set", { value: 8 }],
    ["actors_list", { limit: 5 }], ["metatable_inspect", { path: "game.Workspace.A" }],
    ["hidden_props", { path: "game.Workspace.A", properties: ["Anchored"] }],
    ["signal_extras", { path: "game.Workspace.A", signalName: "ChildAdded" }],
    ["teleport_queue_read", {}], ["teleport_queue_clear", {}],
    ["script_provenance", {}], ["status_pill", { show: true, text: "hi" }],
  ];
  for (const [tool, args] of cases) {
    const before = s.calls.length;
    const r = textOf(await s.handlers.get(tool)!({ ...args, client: "Solara#1" }));
    assert.equal(r.ok, true, `${tool}: ${JSON.stringify(r)}`);
    assert.equal(s.calls[before].kind, tool, `${tool} dispatched loader kind ${tool}`);
    assert.ok("client" in (s.schemas.get(tool) ?? {}), `${tool} schema has client`);
  }
  const s2 = await setup(t);
  const gated = await s2.handlers.get("fpscap_get")!({});
  assert.equal(gated.isError, true);
  assert.equal(textOf(gated).code, "capability_gate_blocked");
  assert.equal(s2.calls.length, 0, "gate blocks dispatch without getfpscap");
});

test("round2: remote_schema learns from shadow store; screenshot_diff + profile_prune server-side", async (t) => {
  const s = await setup(t);
  s.shadowStore.record({ remotePath: "game.ReplicatedStorage.Ping", remoteClass: "RemoteEvent", args: ["hello", 7], clientKey: "Solara#1" });
  s.shadowStore.record({ remotePath: "game.ReplicatedStorage.Ping", remoteClass: "RemoteEvent", args: ["world"], clientKey: "Solara#1" });
  const schema = textOf(await s.handlers.get("remote_schema")!({ remotePath: "game.ReplicatedStorage.Ping" }));
  assert.equal(schema.ok, true, JSON.stringify(schema));
  const schemas = schema.schemas as Array<Record<string, unknown>>;
  assert.equal(schemas.length, 1);
  assert.equal((schemas[0].args as Array<Record<string, unknown>>)[0].types !== undefined, true);
  // 1x1 red RGB (colorType 2, 8-bit) PNG, diffed against itself.
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
  const diff = textOf(await s.handlers.get("screenshot_diff")!({ beforeBase64: png, afterBase64: png }));
  assert.equal(diff.ok, true, JSON.stringify(diff));
  assert.equal(diff.sameSize, true);
  assert.equal(diff.changedPixels, 0);
  const badDiff = await s.handlers.get("screenshot_diff")!({ beforeBase64: "AAAA", afterBase64: png });
  assert.equal(badDiff.isError, true);
  await s.profileStore.ingest(777, { meta: { placeName: "PruneMe" } });
  const pruned = textOf(await s.handlers.get("profile_prune")!({ maxProfiles: 0, maxAgeMs: 0, confirm: true }));
  assert.equal(pruned.ok, true, JSON.stringify(pruned));
  assert.ok(((pruned.result as Record<string, unknown>).removed as string[]).includes("777"));
  assert.equal(s.calls.length, 0, "server-side round2 tools dispatch no client jobs");
});

test("round2: game_dump bundles live parts + bounded harvest + coverage with caveats[]", async (t) => {
  const s = await setup(t);
  const dump = textOf(await s.handlers.get("game_dump")!({ placeId: 123, include: { harvest: true }, client: "Solara#1" }));
  assert.equal(dump.ok, true, JSON.stringify(dump));
  assert.ok(Array.isArray(dump.caveats));
  assert.ok("coverage" in dump, "coverage section present");
  const harvest = dump.harvest as Record<string, unknown>;
  assert.equal(harvest.listed, 2);
  assert.equal(harvest.ok, 2, "bounded harvest decompiled both fake scripts");
  assert.ok(s.calls.some((c) => c.kind === "script_list"));
  assert.equal(s.calls.filter((c) => c.kind === "script_decompile").length, 2);
  assert.ok("histogram" in dump && "services" in dump && "remotes" in dump, "live sections present");
});

test("round2: autoexec_install requires confirmed; dir install backs up existing loader", async (t) => {
  const s = await setup(t);
  const refused = textOf(await s.handlers.get("autoexec_install")!({ dir: s.dir }));
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "confirmation_required");
  const targetDir = path.join(s.dir, "autoexec");
  await mkdir(targetDir, { recursive: true });
  const { writeFile: wf } = await import("node:fs/promises");
  await wf(path.join(targetDir, "roblox-mcp-loader.lua"), "OLD LOADER", "utf8");
  const installed = textOf(await s.handlers.get("autoexec_install")!({ confirmed: true, dir: targetDir, executor: "solara" }));
  assert.equal(installed.ok, true, JSON.stringify(installed));
  assert.equal(installed.created, true);
  assert.equal(typeof installed.backupPath, "string", "existing loader backed up");
  const now = await (await import("node:fs/promises")).readFile(path.join(targetDir, "roblox-mcp-loader.lua"), "utf8");
  assert.match(now, /HANDLERS|loader/i, "installed content is the real loader.lua from cwd");
});

test("round2: MCP prompts registerPrompt (analyze-game/dump-game) when server supports it", async (t) => {
  const s = await setup(t);
  const prompts = new Map<string, { config: Record<string, unknown>; cb: (a: Record<string, unknown>) => Promise<{ messages: Array<{ role: string; content: { type: string; text: string } }> }> }>();
  const fakeServer = {
    registerTool() { return { enabled: true, enable() { this.enabled = true; }, disable() { this.enabled = false; } }; },
    registerPrompt(name: string, config: Record<string, unknown>, cb: never) { prompts.set(name, { config, cb }); },
  };
  registerTools(fakeServer as unknown as never, s.bridge as unknown as never, {
    platform: "win32", library: s.library as never, cache: s.cache as never,
    gameProfileStore: s.profileStore as never, remoteShadowStore: s.shadowStore as never,
    corpus: s.corpus as never, exportsVfs: s.exportsVfs as never,
  });
  assert.ok(prompts.has("analyze-game"), "analyze-game prompt registered");
  assert.ok(prompts.has("dump-game"), "dump-game prompt registered");
  const analyzed = await prompts.get("analyze-game")!.cb({ placeId: "123" });
  assert.match(analyzed.messages[0].content.text, /executor_capabilities/);
  assert.match(analyzed.messages[0].content.text, /scripts_harvest/);
  const dumped = await prompts.get("dump-game")!.cb({});
  assert.match(dumped.messages[0].content.text, /game_dump/);
});

test("round3: roblox_charts/asset_info/executor_compat dispatch fakes (no client jobs)", async (t) => {
  const s = await setup(t);
  const charts = textOf(await s.handlers.get("roblox_charts")!({ sort: "top-trending", limit: 5 }));
  assert.equal(charts.ok, true, JSON.stringify(charts));
  assert.equal((charts.charts as Array<Record<string, unknown>>)[0].name, "Fake Chart");
  assert.equal(charts.count, 1);
  const asset = textOf(await s.handlers.get("asset_info")!({ assetId: 42 }));
  assert.equal(asset.ok, true);
  assert.equal(asset.assetId, 42);
  assert.equal(asset.name, "Fake Asset");
  const bad = textOf(await s.handlers.get("asset_info")!({}));
  assert.equal(bad.ok, false);
  const compatOne = textOf(await s.handlers.get("executor_compat")!({ name: "solara" }));
  assert.equal(compatOne.ok, true, JSON.stringify(compatOne));
  assert.equal(compatOne.name, "Solara");
  const compatAll = textOf(await s.handlers.get("executor_compat")!({}));
  assert.equal(compatAll.ok, true);
  assert.ok(Array.isArray(compatAll.executors) && (compatAll.executors as unknown[]).length > 0);
  assert.equal(s.calls.length, 0, "round3 web/server-side tools dispatch no client jobs");
});

test("round3: executor_execute{broadcast:true} and remote_fire{broadcast:true} hit submitJobMulti", async (t) => {
  const s = await setup(t);
  const exec = textOf(await s.handlers.get("executor_execute")!({ code: "return 1", broadcast: true }));
  assert.equal(exec.ok, true, JSON.stringify(exec));
  assert.equal(exec.broadcast, true);
  assert.equal(exec.count, 2);
  assert.deepEqual((exec.results as Array<Record<string, unknown>>)[0].value, { trusted: false, source: "game", publisher: "Solara#1", data: "multi-1" });
  assert.equal(s.multiCalls.length, 1);
  assert.equal(s.multiCalls[0].kind, "execute");
  assert.equal(s.calls.filter((c) => c.kind === "execute").length, 0, "broadcast does not use targeted submitJob");
  const fire = textOf(await s.handlers.get("remote_fire")!({ path: "game.ReplicatedStorage.Ping", args: [1], broadcast: true }));
  assert.equal(fire.ok, true, JSON.stringify(fire));
  assert.equal(fire.broadcast, true);
  assert.equal(s.multiCalls.length, 2);
  assert.equal(s.multiCalls[1].kind, "remote_fire");
  // Absent broadcast keeps targeted path.
  const targeted = textOf(await s.handlers.get("executor_execute")!({ code: "return 2", client: "Solara#1" }));
  assert.equal(targeted.ok, true);
  assert.equal(s.multiCalls.length, 2, "no broadcast flag => no multi dispatch");
  assert.equal(s.calls.filter((c) => c.kind === "execute").length, 1);
});

test("round3: instance_tree cache hit skips bridge; mutation invalidates", async (t) => {
  const s = await setup(t);
  const a1 = textOf(await s.handlers.get("instance_tree")!({ root: "game.Workspace", client: "Solara#1" }));
  assert.equal(a1.ok, true);
  assert.equal(a1.cache, undefined);
  const a2 = textOf(await s.handlers.get("instance_tree")!({ root: "game.Workspace", client: "Solara#1" }));
  assert.equal(a2.cache, "hit", JSON.stringify(a2));
  assert.equal(s.calls.filter((c) => c.kind === "instance_tree").length, 1, "second tree call served from cache");
  const mut = textOf(await s.handlers.get("instance_set_properties")!({ path: "game.Workspace.A", properties: { Transparency: 0.5 }, client: "Solara#1", confirm: true }));
  assert.equal(mut.ok, true, JSON.stringify(mut));
  const a3 = textOf(await s.handlers.get("instance_tree")!({ root: "game.Workspace", client: "Solara#1" }));
  assert.equal(a3.ok, true);
  assert.equal(a3.cache, undefined, "mutation cleared tree cache");
  assert.equal(s.calls.filter((c) => c.kind === "instance_tree").length, 2, "tree re-dispatched after mutation");
});

test("round3: host_video_capture maps captureVideo fake to JSON frames (no image blocks)", async (t) => {
  const s = await setup(t);
  const res = await s.handlers.get("host_video_capture")!({ hwnd: 123, durationMs: 2000, fps: 5 });
  const v = textOf(res);
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(v.frameCount, 1);
  assert.equal((v.frames as Array<Record<string, unknown>>)[0].dataBase64, "QUJD");
  assert.equal(res.content[0].type, "text", "video returned as JSON text, not multi-image blocks");
});

test("round3: resources roblox://remotes/{placeId}, roblox://scripts/{placeId}, roblox://tools read via fake", async (t) => {
  const s = await setup(t);
  assert.ok(s.resources.has("roblox-place-remotes"), "remotes resource registered");
  assert.ok(s.resources.has("roblox-place-scripts"), "scripts resource registered");
  assert.ok(s.resources.has("roblox-tools"), "tools resource registered");
  const remotes = await s.resources.get("roblox-place-remotes")!("roblox://remotes/123", { placeId: "123" });
  const rb = JSON.parse(remotes.contents[0].text) as Record<string, unknown>;
  assert.equal(rb.placeId, "123");
  assert.ok(Array.isArray(rb.remotes));
  const scripts = await s.resources.get("roblox-place-scripts")!("roblox://scripts/123", { placeId: "123" });
  const sb = JSON.parse(scripts.contents[0].text) as Record<string, unknown>;
  assert.equal(sb.placeId, "123");
  assert.ok(Array.isArray(sb.scripts));
  const toolsRes = await s.resources.get("roblox-tools")!("roblox://tools", {});
  const tb = JSON.parse(toolsRes.contents[0].text) as Record<string, unknown>;
  assert.ok("tools" in tb || "ok" in tb || Object.keys(tb).length > 0, JSON.stringify(tb).slice(0, 200));
});

test("wiring: job_start steps/stopOnError/delayMs pass through to registry opts; delayMs>600000 rejected pre-dispatch", async (t) => {
  const starts: Array<{ kind: string; payload: unknown; opts: unknown }> = [];
  const fakeRegistry = {
    start(kind: string, payload: unknown, opts: unknown) { starts.push({ kind, payload, opts }); return { jobId: "job-fake-1" }; },
    status() { return { jobId: "job-fake-1", kind: "execute", status: "scheduled", startedAt: 1, truncated: false, scheduledFor: 999, delayMs: 500, steps: [] }; },
    cancel() { return true; },
  };
  const s = await setup(t, { jobRegistry: fakeRegistry });
  assert.ok("steps" in (s.schemas.get("job_start") ?? {}), "job_start schema has steps");
  assert.ok("delayMs" in (s.schemas.get("job_start") ?? {}), "job_start schema has delayMs");
  assert.ok("stopOnError" in (s.schemas.get("job_start") ?? {}), "job_start schema has stopOnError");
  const ok = textOf(await s.handlers.get("job_start")!({
    kind: "execute", payload: { code: "return 1" }, delayMs: 500, stopOnError: true,
    steps: [{ kind: "execute", payload: { code: "a" } }, { kind: "instance_tree", clientKey: "Frost#1" }],
  }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(starts.length, 1);
  const opts = starts[0].opts as Record<string, unknown>;
  assert.equal(opts.delayMs, 500);
  assert.equal(opts.stopOnError, true);
  assert.deepEqual(opts.steps, [{ kind: "execute", payload: { code: "a" } }, { kind: "instance_tree", clientKey: "Frost#1" }]);
  const bad = textOf(await s.handlers.get("job_start")!({ kind: "execute", payload: {}, delayMs: 600001 }));
  assert.equal(bad.ok, false, JSON.stringify(bad));
  assert.equal(bad.code, "invalid_argument");
  assert.equal(starts.length, 1, "delayMs validation rejects pre-dispatch (registry not called again)");
  const tooMany = textOf(await s.handlers.get("job_start")!({ kind: "execute", steps: Array.from({ length: 21 }, () => ({ kind: "execute" })) }));
  assert.equal(tooMany.ok, false);
  assert.equal(starts.length, 1, "steps>20 rejected pre-dispatch");
  // job_status passes through steps/scheduledFor/delayMs (cloned)
  const st = textOf(await s.handlers.get("job_status")!({ jobId: "job-fake-1" }));
  assert.equal(st.ok, true, JSON.stringify(st));
  assert.equal(st.scheduledFor, 999);
  assert.equal(st.delayMs, 500);
  assert.deepEqual(st.steps, []);
});

test("wiring: client_alias dispatch + alias_in_use/invalid_alias/unknown_client surface codes", async (t) => {
  const s = await setup(t);
  assert.ok(s.handlers.has("client_alias"), "client_alias registered");
  const schema = s.schemas.get("client_alias") ?? {};
  assert.ok("client" in schema && "alias" in schema, "client_alias schema has client+alias");
  const ok = textOf(await s.handlers.get("client_alias")!({ client: "Frost#1", alias: "backup" }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.alias, "backup");
  const inUse = textOf(await s.handlers.get("client_alias")!({ client: "Frost#1", alias: "hero" }));
  assert.equal(inUse.ok, false, JSON.stringify(inUse));
  assert.equal(inUse.code, "alias_in_use");
  const invalid = textOf(await s.handlers.get("client_alias")!({ client: "Frost#1", alias: "bad alias!" }));
  assert.equal(invalid.code, "invalid_alias", JSON.stringify(invalid));
  const unknown = textOf(await s.handlers.get("client_alias")!({ client: "Ghost#9", alias: "x1" }));
  assert.equal(unknown.code, "unknown_client", JSON.stringify(unknown));
  const cleared = textOf(await s.handlers.get("client_alias")!({ client: "Frost#1", alias: null }));
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  assert.equal(cleared.alias, null);
});

test("wiring: game_profile history/diff_history dispatch to fake store", async (t) => {
  const calls: Array<{ m: string; args: unknown[] }> = [];
  const fakeStore = {
    async get() { return null; },
    async listHistory(placeId: string | number) { calls.push({ m: "listHistory", args: [placeId] }); return [{ at: "2026-01-01T00:00:00.000Z", hash: "abc", summary: { scripts: 1 } }]; },
    async diffHistory(placeId: string | number, a?: number, b?: number) { calls.push({ m: "diffHistory", args: [placeId, a, b] }); return { placeId: String(placeId), changed: true, counts: {}, added: {}, removed: {} }; },
  };
  const s = await setup(t, { gameProfileStore: fakeStore });
  assert.ok("fromIndex" in (s.schemas.get("game_profile") ?? {}) && "toIndex" in (s.schemas.get("game_profile") ?? {}), "game_profile schema has fromIndex/toIndex for diff_history");
  const hist = textOf(await s.handlers.get("game_profile")!({ action: "history", placeId: "123" }));
  assert.equal(hist.ok, true, JSON.stringify(hist));
  assert.equal((hist.history as unknown[]).length, 1);
  const diff = textOf(await s.handlers.get("game_profile")!({ action: "diff_history", placeId: "123", fromIndex: 0, toIndex: 1 }));
  assert.equal(diff.ok, true, JSON.stringify(diff));
  assert.deepEqual(calls, [
    { m: "listHistory", args: ["123"] },
    { m: "diffHistory", args: ["123", 0, 1] },
  ]);
});

test("wiring: executor_status surfaces metrics when bridge fake provides metrics()", async (t) => {
  const s = await setup(t);
  const v = textOf(await s.handlers.get("executor_status")!({}));
  assert.equal(v.ok, true, JSON.stringify(v));
  const metrics = v.metrics as { jobs?: { submitted?: number }; polls?: number } | undefined;
  assert.ok(metrics, "top-level metrics present");
  assert.equal(metrics.jobs?.submitted, 3);
  assert.equal(metrics.polls, 7);
});

// --- Phase-1 wiring: compile / execute diff / semantic / fallback / graph /
// brief / compact shape / what_changed / cookbook ---

test("phase1: executor_compile dispatches compile job (no preflight scan) and passes verdict through; empty code + gate block dispatch nothing", async (t) => {
  const s = await setup(t, { present: { loadstring: "function", decompile: "function" } });
  // Destructive-looking code still compiles: compile never runs code, no preflight.
  const r = textOf(await s.handlers.get("executor_compile")!({ code: "game:Destroy()", client: "Solara#1" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.compiled, true);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].kind, "compile");
  assert.deepEqual(s.calls[0].payload, { code: "game:Destroy()" });
  const empty = await s.handlers.get("executor_compile")!({ code: "   " });
  assert.equal(empty.isError, true);
  assert.equal(textOf(empty).code, "invalid_argument");
  assert.equal(s.calls.length, 1, "empty code dispatches nothing");
  const gated = await setup(t, { present: { decompile: "function" } });
  const blocked = await gated.handlers.get("executor_compile")!({ code: "return 1" });
  assert.equal(blocked.isError, true);
  assert.equal(textOf(blocked).code, "capability_gate_blocked");
  assert.equal(gated.calls.length, 0, "loadstring gate blocks dispatch");
});

test("phase1: executor_execute{diff:true} orders snapshot->execute->snapshot; preflight block dispatches nothing; diff:false is plain execute", async (t) => {
  const s = await setup(t);
  const r = textOf(await s.handlers.get("executor_execute")!({ code: "return 1", diff: true }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(s.calls.map((c) => c.kind), ["snapshot_take", "execute", "snapshot_take"]);
  const diff = r.diff as Record<string, unknown>;
  assert.equal(typeof diff.beforeId, "string");
  assert.equal(typeof diff.afterId, "string");
  assert.notEqual(diff.beforeId, diff.afterId);
  assert.equal(diff.changeCount, 0, "identical fake snapshots diff empty");
  assert.deepEqual(diff.changes, []);
  // diff omitted/false: byte-identical single execute dispatch.
  const before = s.calls.length;
  const plain = textOf(await s.handlers.get("executor_execute")!({ code: "return 2" }));
  assert.equal(plain.ok, true);
  assert.equal(plain.diff, undefined);
  assert.deepEqual(s.calls.slice(before).map((c) => c.kind), ["execute"]);
  // Preflight block still wins before any snapshot/dispatch.
  const beforeBlock = s.calls.length;
  const blocked = await s.handlers.get("executor_execute")!({ code: "game:Destroy()", preflight_: "block", diff: true });
  assert.equal(blocked.isError, true);
  assert.equal(textOf(blocked).code, "preflight_blocked");
  assert.equal(s.calls.length, beforeBlock, "preflight block dispatches no snapshots");
  assert.ok("diff" in (s.schemas.get("executor_execute") ?? {}), "executor_execute schema has diff");
});

test("phase1: scripts_search_corpus semantic mode returns score/matchedTerms; substring default unchanged", async (t) => {
  const s = await setup(t);
  await s.corpus.put("123", "game.Workspace.A", "local s = \"harvestStringValue\"\nreturn s\n");
  const sub = textOf(await s.handlers.get("scripts_search_corpus")!({ query: "harvestStringValue", placeId: "123" }));
  assert.equal(sub.ok, true);
  assert.equal(sub.count, 1);
  // MB-31: substring default now echoes mode:"substring" plus truncation/limit
  // diagnostics from corpus.searchDetailed (additive; previously absent).
  assert.equal(sub.mode, "substring");
  const sem = textOf(await s.handlers.get("scripts_search_corpus")!({ query: "harvestStringValue", placeId: "123", mode: "semantic" }));
  assert.equal(sem.ok, true, JSON.stringify(sem));
  assert.equal(sem.mode, "semantic");
  const hits = sem.hits as Array<Record<string, unknown>>;
  assert.ok(hits.length >= 1);
  assert.equal(typeof hits[0].score, "number");
  assert.ok((hits[0].matchedTerms as string[]).length >= 1);
  assert.ok("diff" in (s.schemas.get("executor_execute") ?? {}));
  assert.ok("mode" in (s.schemas.get("scripts_search_corpus") ?? {}), "scripts_search_corpus schema has mode");
});

test("phase1: script_decompile bytecode fallback on decompile error (getscriptbytecode scanned); honest fallbackError when bytecode absent", async (t) => {
  const s = await setup(t, { present: { decompile: "function", getscriptbytecode: "function" } });
  const r = textOf(await s.handlers.get("script_decompile")!({ path: "game.Workspace.Broken" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.source, null, "never fabricates source");
  const fb = r.fallback as Record<string, unknown>;
  assert.equal(fb.kind, "bytecode-constants");
  assert.equal(fb.version, 3);
  assert.ok((fb.constants as unknown[]).includes("helloConstant"), `constants=${JSON.stringify(fb.constants)}`);
  assert.match(String(fb.note), /decompile failed: decompile boom; bytecode fallback \(no source available\)/);
  assert.ok(s.calls.some((c) => c.kind === "script_bytecode"), "script_bytecode fallback job dispatched");
  // Without getscriptbytecode scanned: original error shape unchanged, no fallback job.
  const s2 = await setup(t, { present: { decompile: "function" } });
  const r2 = await s2.handlers.get("script_decompile")!({ path: "game.Workspace.Broken" });
  assert.equal(r2.isError, true);
  const b2 = textOf(r2);
  assert.equal(b2.ok, false);
  assert.equal(b2.error, "decompile boom");
  assert.equal(b2.fallback, undefined);
  assert.equal(s2.calls.filter((c) => c.kind === "script_bytecode").length, 0);
});

test("phase1: reference_graph no_corpus typed error; summary/remote/script/requires over fake corpus sources", async (t) => {
  const s = await setup(t);
  const empty = await s.handlers.get("reference_graph")!({ action: "summary" });
  assert.equal(empty.isError, true);
  assert.equal(textOf(empty).code, "no_corpus");
  assert.match(String(textOf(empty).error), /scripts_harvest/);
  const src = "local rs = game:GetService(\"ReplicatedStorage\")\nlocal m = require(rs.Modules.Shop)\nrs.BuyItem:FireServer(\"sword\", 3)\nrs.BuyItem:FireServer(\"shield\", 1)\n";
  await s.corpus.put("123", "game.Workspace.Shop", src);
  const summary = textOf(await s.handlers.get("reference_graph")!({ action: "summary", placeId: "123" }));
  assert.equal(summary.ok, true, JSON.stringify(summary));
  const sum = summary.summary as Record<string, unknown>;
  assert.equal(sum.scripts, 1);
  assert.equal(sum.remoteCalls, 2);
  assert.equal(sum.distinctRemotes, 1);
  assert.equal(((summary.topRemotes as Array<Record<string, unknown>>)[0]).name, "BuyItem");
  const remote = textOf(await s.handlers.get("reference_graph")!({ action: "remote", name: "BuyItem", placeId: "123" }));
  assert.equal(remote.ok, true);
  assert.equal(remote.count, 2);
  const script = textOf(await s.handlers.get("reference_graph")!({ action: "script", path: "game.Workspace.Shop", placeId: "123" }));
  assert.equal(script.ok, true);
  assert.equal((script.calls as unknown[]).length, 2);
  assert.equal((script.requires as Array<Record<string, unknown>>)[0].targetKind, "path");
  const req = textOf(await s.handlers.get("reference_graph")!({ action: "requires", target: "Shop", placeId: "123" }));
  assert.equal(req.ok, true);
  assert.equal(req.count, 1);
});

test("phase1: game_brief dispatch over fake profile store (+ history trend, counts); missing profile caveats", async (t) => {
  const fakeProfile = {
    placeId: "123",
    updatedAt: "2026-01-02T00:00:00.000Z",
    meta: { placeName: "FakeGame" },
    inventories: {
      scripts: ["game.A", "game.B"], remotes: ["BuyItem"], urls: ["https://example.invalid/x"],
      services: [], tags: [], gui: [], modules: [],
      constants: { strings: ["s1"], numbers: [7] },
    },
  };
  const fakeStore = {
    async get(placeId: string | number) { return String(placeId) === "123" ? fakeProfile : null; },
    async listHistory() { return [{ at: "2026-01-01T00:00:00.000Z", hash: "a", summary: { scripts: 1, remotes: 0 } }, { at: "2026-01-02T00:00:00.000Z", hash: "b", summary: { scripts: 2, remotes: 1 } }]; },
  };
  const s = await setup(t, { gameProfileStore: fakeStore });
  const r = textOf(await s.handlers.get("game_brief")!({ placeId: "123" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const brief = r.brief as Record<string, unknown>;
  assert.equal(brief.title, "FakeGame");
  assert.deepEqual(brief.counts, { scripts: 2, remotes: 1, urls: 1, constants: 2 });
  const trend = brief.historyTrend as Record<string, unknown> | null;
  assert.ok(trend, "historyTrend present from listHistory");
  assert.deepEqual(trend!.deltas, { scripts: 1, remotes: 1 });
  assert.equal(s.calls.length, 0, "game_brief dispatches no client jobs");
  const missing = textOf(await s.handlers.get("game_brief")!({ placeId: "999" }));
  assert.equal(missing.ok, true);
  assert.ok(((missing.caveats as string[]).join(" ")).includes("no stored profile"), JSON.stringify(missing.caveats));
});

test("phase1: instance_tree shape compact returns compactTree digest; default identical; game_profile shape compact + what_changed dispatch", async (t) => {
  const s = await setup(t);
  const plain = textOf(await s.handlers.get("instance_tree")!({ root: "game", client: "Solara#1" }));
  assert.equal(plain.ok, true);
  assert.equal(((plain.value as Record<string, unknown>).children as unknown[]).length, 1, "default full tree unchanged");
  const compact = textOf(await s.handlers.get("instance_tree")!({ root: "game", client: "Frost#1", shape: "compact" }));
  assert.equal(compact.ok, true, JSON.stringify(compact));
  const cv = unwrapDeep(compact.value as Record<string, unknown>);
  assert.equal(cv.format, "compact-v1");
  assert.equal(cv.nodeCount, 2);
  assert.equal("p" in (cv.root as Record<string, unknown>), false, "shape:\"compact\" stays path-free by default");
  assert.ok("shape" in (s.schemas.get("instance_tree") ?? {}), "instance_tree schema has shape");
  // Epic2 final: shape:"compact-path" (additive) preserves source paths as `p`.
  const compactPath = textOf(await s.handlers.get("instance_tree")!({ root: "game", client: "Frost#1", shape: "compact-path" }));
  assert.equal(compactPath.ok, true, JSON.stringify(compactPath));
  const cpv = unwrapDeep(compactPath.value as Record<string, unknown>);
  assert.equal(cpv.format, "compact-v1");
  const cpRoot = cpv.root as Record<string, unknown>;
  assert.equal(cpRoot.p, "game");
  const cpKid = (cpRoot.kids as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
  assert.equal(cpKid.p, "game.A");
  // game_profile compact get + what_changed (real store seeded via ingest).
  await s.profileStore.ingest("123", { discovery: { scripts: ["game.A"], remotes: ["BuyItem"] } });
  await s.profileStore.ingest("123", { discovery: { scripts: ["game.B"], remotes: ["SellItem"] } });
  const cp = textOf(await s.handlers.get("game_profile")!({ action: "get", placeId: "123", shape: "compact" }));
  assert.equal(cp.ok, true, JSON.stringify(cp));
  assert.deepEqual((cp.profile as Record<string, unknown>).counts, { scripts: 2, remotes: 2, urls: 0, constants: 0 });
  const wc = textOf(await s.handlers.get("game_profile")!({ action: "what_changed", placeId: "123" }));
  assert.equal(wc.ok, true, JSON.stringify(wc));
  const changed = wc.whatChanged as { changes: { addedScripts: string[]; addedRemotes: string[] } };
  assert.deepEqual(changed.changes.addedScripts, ["game.B"]);
  assert.deepEqual(changed.changes.addedRemotes, ["SellItem"]);
  assert.ok("what_changed" !== undefined && (s.schemas.get("game_profile") ?? {}).action !== undefined, "game_profile schema present");
});

test("phase1: cookbook prompt (index + by id) and roblox://cookbook resource register in guarded blocks", async (t) => {
  const s = await setup(t);
  const prompts = new Map<string, { config: Record<string, unknown>; cb: (a: Record<string, unknown>) => Promise<{ messages: Array<{ role: string; content: { type: string; text: string } }> }> }>();
  const resources = new Map<string, (uri: unknown, vars: Record<string, unknown>) => Promise<{ contents: Array<{ uri: string; mimeType: string; text: string }> }>>();
  const fakeServer = {
    registerTool() { return { enabled: true, enable() { this.enabled = true; }, disable() { this.enabled = false; } }; },
    registerPrompt(name: string, config: Record<string, unknown>, cb: never) { prompts.set(name, { config, cb }); },
    registerResource(name: string, _uri: unknown, _cfg: unknown, cb: never) { resources.set(name, cb as never); },
  };
  registerTools(fakeServer as unknown as never, s.bridge as unknown as never, {
    platform: "win32", library: s.library as never, cache: s.cache as never,
    gameProfileStore: s.profileStore as never, remoteShadowStore: s.shadowStore as never,
    corpus: s.corpus as never, exportsVfs: s.exportsVfs as never,
  });
  assert.ok(prompts.has("cookbook"), "cookbook prompt registered");
  assert.ok(resources.has("roblox-cookbook"), "roblox-cookbook resource registered");
  const index = await prompts.get("cookbook")!.cb({});
  assert.match(index.messages[0].content.text, /drawing-esp-line/);
  assert.match(index.messages[0].content.text, /orient-new-game/);
  const one = await prompts.get("cookbook")!.cb({ id: "orient-new-game" });
  assert.match(one.messages[0].content.text, /Orient on an unfamiliar game/);
  assert.match(one.messages[0].content.text, /game_dump/);
  const unknown = await prompts.get("cookbook")!.cb({ id: "nope-nope" });
  assert.match(unknown.messages[0].content.text, /Unknown cookbook entry/);
  const res = await resources.get("roblox-cookbook")!("roblox://cookbook", {});
  const body = JSON.parse(res.contents[0].text) as { ok: boolean; count: number; entries: Array<{ id: string }> };
  assert.equal(body.ok, true);
  assert.ok(body.count >= 7);
  assert.ok(body.entries.some((e) => e.id === "execute-with-verify"));
});

test("screenshot routing: no capture API in scan (setclipboard-only) -> hostCapture fake + image content, no job", async (t) => {
  const s = await setup(t, {
    present: { setclipboard: "function", getgenv: "function" },
    hostClients: [{ pid: 4242, hwnd: 777, isForeground: true }],
  });
  const res = await s.handlers.get("screenshot")!({});
  assert.equal(res.content[0].type, "image", JSON.stringify(res));
  assert.equal(res.content[0].data, "QQ==");
  assert.equal(res.content[0].mimeType, "image/png");
  assert.deepEqual(s.hostCaptureCalls, [{ hwnd: 777, maxWidth: undefined }]);
  assert.equal(s.calls.filter((c) => c.kind === "screenshot").length, 0, "executor job not dispatched");
});

test("screenshot routing: capture API present -> bridge submitJob kind=screenshot recorded, hostCapture NOT called", async (t) => {
  const s = await setup(t, {
    present: { takescreenshot: "function", getgenv: "function" },
    hostClients: [{ pid: 4242, hwnd: 777, isForeground: true }],
  });
  const res = await s.handlers.get("screenshot")!({});
  assert.equal(res.content[0].type, "image", "executor path returns an image block like the host path");
  assert.equal(res.content[0].data, "QUJD");
  const r = JSON.parse(res.content[1]?.text ?? "{}") as Record<string, unknown>;
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.source, "executor", "executor screenshot meta marks source=executor");
  assert.equal(r.base64, "QUJD");
  assert.equal((r.value as Record<string, unknown>).base64, "QUJD", "screenshot_diff-compatible value.base64");
  assert.equal(s.calls.filter((c) => c.kind === "screenshot").length, 1, "executor screenshot job dispatched");
  assert.equal(s.hostCaptureCalls.length, 0, "hostCapture not called on executor path");
});

// --- Phase-2 wiring: remote_fire verify / flow_recorder / api_lookup /
// bookmark / execute enrichment / harvest incremental ---

test("phase2: remote_fire verify orders snapshot->fire->snapshot and sets accepted", async (t) => {
  const s = await setup(t);
  const r = textOf(await s.handlers.get("remote_fire")!({ path: "game.ReplicatedStorage.Ping", args: ["x"], verify: true }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(s.calls.map((c) => c.kind), ["snapshot_take", "remote_fire", "snapshot_take"]);
  const verify = r.verify as Record<string, unknown>;
  assert.equal(verify.accepted, true, "post-fire snapshot differs (fake adds child B)");
  assert.equal(typeof verify.beforeId, "string");
  assert.equal(typeof verify.afterId, "string");
  assert.notEqual(verify.beforeId, verify.afterId);
  assert.equal((verify.summary as Record<string, unknown>).changeCount, 1);
  assert.ok("verify" in (s.schemas.get("remote_fire") ?? {}), "remote_fire schema has verify");
  // verify absent: byte-identical single fire dispatch, no verify field.
  const plain = await setup(t);
  const p = textOf(await plain.handlers.get("remote_fire")!({ path: "game.ReplicatedStorage.Ping" }));
  assert.equal(p.ok, true);
  assert.equal(p.verify, undefined);
  assert.deepEqual(plain.calls.map((c) => c.kind), ["remote_fire"]);
});

test("wire: executor_execute/executor_compile carry apiWarnings only when non-empty (TweenService:Creat typo)", async (t) => {
  const s = await setup(t, { present: { loadstring: "function", decompile: "function" } });
  const typo = 'local ts = game:GetService("TweenService")\nts:Creat(0, 1)';
  const r = textOf(await s.handlers.get("executor_execute")!({ code: typo }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const warnings = r.apiWarnings as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(warnings) && warnings.length >= 1, JSON.stringify(r.apiWarnings));
  assert.ok(warnings.some((w) => w.name === "Creat" && String(w.suggestion ?? "").includes("Create")), JSON.stringify(warnings));
  const clean = textOf(await s.handlers.get("executor_execute")!({ code: "return 1" }));
  assert.equal(clean.apiWarnings, undefined, "apiWarnings omitted when empty (documented decision)");
  const comp = textOf(await s.handlers.get("executor_compile")!({ code: typo }));
  assert.equal(comp.ok, true, JSON.stringify(comp));
  const cw = comp.apiWarnings as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(cw) && cw.some((w) => w.name === "Creat"), JSON.stringify(comp.apiWarnings));
});

test("wire: remote_template builds templates from fake shadow; not_found + no_traffic honest", async (t) => {
  const s = await setup(t);
  const noTraffic = textOf(await s.handlers.get("remote_template")!({}));
  assert.equal(noTraffic.ok, false);
  assert.equal(noTraffic.code, "no_traffic");
  assert.ok(String(noTraffic.guidance ?? "").includes("remote_shadow_start"), "no_traffic guidance");
  s.shadowStore.record({ remotePath: "game.ReplicatedStorage.Ping", remoteClass: "RemoteEvent", direction: "in", args: ["hi", 3], gameTime: 1.5 });
  s.shadowStore.record({ remotePath: "game.ReplicatedStorage.Shop", remoteClass: "RemoteFunction", direction: "in", args: [42], gameTime: 2.5 });
  const list = textOf(await s.handlers.get("remote_template")!({}));
  assert.equal(list.ok, true, JSON.stringify(list));
  assert.equal(list.count, 2);
  const single = textOf(await s.handlers.get("remote_template")!({ remote: "Ping" }));
  assert.equal(single.ok, true, JSON.stringify(single));
  const tpl = single.template as Record<string, unknown>;
  assert.equal(tpl.method, "FireServer");
  assert.equal(tpl.fireCode, 'Ping:FireServer("hi", 3)');
  const miss = textOf(await s.handlers.get("remote_template")!({ remote: "NoSuchRemote" }));
  assert.equal(miss.ok, false);
  assert.equal(miss.code, "template_not_found");
  assert.deepEqual(miss.availableRemotes, ["game.ReplicatedStorage.Ping", "game.ReplicatedStorage.Shop"]);
});

test("wire: remote_fire causal (verify-gated) returns sequence candidates post-watermark; window clamp", async (t) => {
  assert.equal(clampCausalWindowMs(10), 250);
  assert.equal(clampCausalWindowMs(99999), 5000);
  assert.equal(clampCausalWindowMs(undefined), 1500);
  const s = await setup(t);
  s.shadowStore.record({ remotePath: "game.ReplicatedStorage.Before", remoteClass: "RemoteEvent", direction: "in", args: [1], gameTime: 1 });
  const pending = s.handlers.get("remote_fire")!({ path: "game.ReplicatedStorage.Ping", args: ["x"], verify: true, causal: true, causalWindowMs: 10 });
  await new Promise((res) => setTimeout(res, 30));
  s.shadowStore.record({ remotePath: "game.ReplicatedStorage.Pong", remoteClass: "RemoteEvent", direction: "in", args: ["after"], gameTime: 2 });
  const r = textOf(await pending);
  assert.equal(r.ok, true, JSON.stringify(r));
  const causal = (r.verify as Record<string, unknown>).causal as Record<string, unknown>;
  assert.equal(causal.windowMs, 250, "causalWindowMs 10 clamped to 250");
  assert.equal(causal.mode, "sequence", "shadow gameTime is os.clock seconds -> sequence fallback noted");
  const candidates = causal.candidates as Array<Record<string, unknown>>;
  assert.equal(candidates.length, 1, JSON.stringify(causal));
  assert.equal(candidates[0].remote, "game.ReplicatedStorage.Pong");
  assert.equal(candidates[0].deltaMs, null);
  // causal without verify is ignored (no verify/causal fields, no sleep).
  const plain = textOf(await s.handlers.get("remote_fire")!({ path: "game.ReplicatedStorage.Ping", causal: true }));
  assert.equal(plain.verify, undefined);
});

test("wire: heap_strings dispatches heap_strings loader job gated on getgc", async (t) => {
  const s = await setup(t, { present: { getgc: "function", decompile: "function" } });
  const r = textOf(await s.handlers.get("heap_strings")!({ query: "Token", limit: 5, maxScan: 100, client: "Solara#1" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const call = s.calls.find((c) => c.kind === "heap_strings");
  assert.ok(call, "heap_strings job dispatched");
  assert.deepEqual(call.payload, { query: "Token", limit: 5, maxScan: 100 });
  const gated = await setup(t, { present: { decompile: "function" } });
  const blocked = await gated.handlers.get("heap_strings")!({ query: "Token" });
  assert.equal(blocked.isError, true);
  assert.equal(textOf(blocked).code, "capability_gate_blocked");
  assert.equal(gated.calls.filter((c) => c.kind === "heap_strings").length, 0, "getgc gate blocks dispatch");
});

test("phase2: flow_recorder start/stop dispatch; events attaches summary; summary strips raw events", async (t) => {
  const s = await setup(t);
  const start = textOf(await s.handlers.get("flow_recorder")!({ action: "start", client: "Solara#1" }));
  assert.equal(start.ok, true, JSON.stringify(start));
  assert.equal(s.calls[0].kind, "flow_start");

  const ev = textOf(await s.handlers.get("flow_recorder")!({ action: "events", limit: 10, clear: true }));
  assert.equal(ev.ok, true, JSON.stringify(ev));
  assert.equal(s.calls[1].kind, "flow_events");
  assert.deepEqual(s.calls[1].payload, { limit: 10, clear: true });
  const summary = ev.summary as Record<string, unknown>;
  assert.equal(summary.totalEvents, 3);
  assert.equal((summary.steps as unknown[]).length, 2, "duplicate consecutive events compress to one step");
  assert.equal(summary.recipe, '1. FireServer game.ReplicatedStorage.Ping("hi", 3) @+0ms\n2. InvokeServer game.ReplicatedStorage.Shop(42) @+200ms');

  const sum = textOf(await s.handlers.get("flow_recorder")!({ action: "summary" }));
  assert.equal(sum.ok, true, JSON.stringify(sum));
  assert.deepEqual(s.calls[2].payload, { clear: false }, "summary fetches with clear:false");
  assert.equal(sum.value, undefined, "summary action carries no raw events dump");
  assert.equal((sum.summary as Record<string, unknown>).totalEvents, 3);

  const stop = textOf(await s.handlers.get("flow_recorder")!({ action: "stop" }));
  assert.equal(stop.ok, true);
  assert.equal(s.calls[3].kind, "flow_stop");
  const bad = await s.handlers.get("flow_recorder")!({ action: "bogus" });
  assert.equal(bad.isError, true);
  assert.equal(textOf(bad).code, "invalid_argument");
});

test("phase2: api_lookup class/member/search dispatch server-side; miss returns result:null + suggestions", async (t) => {
  const s = await setup(t);
  const cls = textOf(await s.handlers.get("api_lookup")!({ action: "class", className: "RemoteEvent" }));
  assert.equal(cls.ok, true, JSON.stringify(cls));
  assert.equal((cls.result as Record<string, unknown>).className, "RemoteEvent");

  const mem = textOf(await s.handlers.get("api_lookup")!({ action: "member", className: "RemoteEvent", member: "FireServer" }));
  assert.equal(mem.ok, true);
  const memRes = mem.result as Record<string, unknown>;
  assert.equal(memRes.className, "RemoteEvent");
  assert.equal(memRes.member, "FireServer");

  const search = textOf(await s.handlers.get("api_lookup")!({ action: "search", query: "FireServer", limit: 5 }));
  assert.equal(search.ok, true);
  assert.ok((search.result as Array<Record<string, unknown>>).some((x) => x.member === "FireServer"));

  const miss = textOf(await s.handlers.get("api_lookup")!({ action: "class", className: "NoSuchClassXYZ" }));
  assert.equal(miss.ok, true, "miss is ok:true, not an error");
  assert.equal(miss.result, null);
  assert.ok(Array.isArray(miss.suggestions), "miss carries suggestions");

  const missMem = textOf(await s.handlers.get("api_lookup")!({ action: "member", className: "RemoteEvent", member: "Fire" }));
  assert.equal(missMem.ok, true);
  assert.equal(missMem.result, null);
  assert.ok((missMem.suggestions as unknown[]).length >= 1, "member typo suggests via search fallback");
  assert.equal(s.calls.length, 0, "api_lookup dispatches no client jobs");
});

test("phase2: bookmark dispatches bookmark_<action> per action with name payload", async (t) => {
  const s = await setup(t);
  for (const [action, args] of [
    ["save", { name: "spawn" }],
    ["list", {}],
    ["goto", { name: "spawn" }],
    ["delete", { name: "spawn" }],
  ] as Array<[string, Record<string, unknown>]>) {
    const before = s.calls.length;
    const r = textOf(await s.handlers.get("bookmark")!({ action, ...args, client: "Frost#1" }));
    assert.equal(r.ok, true, `${action}: ${JSON.stringify(r)}`);
    assert.equal(s.calls[before].kind, `bookmark_${action}`);
    assert.equal(thirdObj(s.calls[before]).clientKey, "Frost#1");
    if (action !== "list") assert.deepEqual(s.calls[before].payload, { name: "spawn" });
    else assert.deepEqual(s.calls[before].payload, {});
  }
  const bad = await s.handlers.get("bookmark")!({ action: "save" });
  assert.equal(bad.isError, true);
  assert.equal(textOf(bad).code, "invalid_argument");
});

test("phase2: executor_execute always carries elapsedMs; errorHint on nil-index error", async (t) => {
  const s = await setup(t);
  const ok = textOf(await s.handlers.get("executor_execute")!({ code: "return 1" }));
  assert.equal(ok.ok, true);
  assert.equal(typeof ok.elapsedMs, "number");
  assert.ok((ok.elapsedMs as number) >= 0);

  const errRes = await s.handlers.get("executor_execute")!({ code: "return x.Y -- attempt to index nil" });
  assert.equal(errRes.isError, true);
  const err = textOf(errRes);
  assert.equal(err.ok, false);
  assert.equal(typeof err.elapsedMs, "number");
  const hint = err.errorHint as Record<string, unknown>;
  assert.ok(hint, "errorHint attached");
  assert.equal(hint.category, "nil-index");
  assert.match(String(hint.hint), /existence check|FindFirstChild|nil test/);
});

test("phase2: executor_execute enrich adds memoryDeltaKb from gcinfo jobs (gcinfo scanned)", async (t) => {
  const s = await setup(t, { present: { gcinfo: "function", decompile: "function" } });
  const r = textOf(await s.handlers.get("executor_execute")!({ code: "return 1", enrich: true, client: "Solara#1" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.memoryDeltaKb, 250, "1250 - 1000 from fake gcinfo sequence");
  const gcCalls = s.calls.filter((c) => c.kind === "execute" && (c.payload as { code?: unknown }).code === "return gcinfo()");
  assert.equal(gcCalls.length, 2, "gcinfo jobs before and after dispatch");
  assert.deepEqual(
    s.calls.filter((c) => c.kind === "execute").map((c) => (c.payload as { code?: unknown }).code),
    ["return gcinfo()", "return 1", "return gcinfo()"],
    "gcinfo jobs bracket the main execute",
  );
  assert.ok("enrich" in (s.schemas.get("executor_execute") ?? {}), "executor_execute schema has enrich");
  // Without gcinfo in scan: no gcinfo jobs, field omitted with note.
  const s2 = await setup(t, { present: { decompile: "function" } });
  const r2 = textOf(await s2.handlers.get("executor_execute")!({ code: "return 1", enrich: true }));
  assert.equal(r2.ok, true);
  assert.equal(r2.memoryDeltaKb, undefined);
  assert.match(String(r2.enrichNote), /gcinfo/);
  assert.equal(s2.calls.filter((c) => (c.payload as { code?: unknown }).code === "return gcinfo()").length, 0);
});

test("phase2: scripts_harvest incremental passthrough (handler-level: unchanged skip via manifest entries)", async (t) => {
  const s = await setup(t);
  assert.ok("incremental" in (s.schemas.get("scripts_harvest") ?? {}), "scripts_harvest schema has incremental");
  const first = textOf(await s.handlers.get("scripts_harvest")!({ placeId: 123, concurrency: 2 }));
  assert.equal(first.ok, true, JSON.stringify(first));
  const manifest = first.manifest as Record<string, unknown>;
  assert.ok(manifest.entries !== undefined, "manifest records entries even without incremental");
  const before = s.calls.length;
  const second = textOf(await s.handlers.get("scripts_harvest")!({ placeId: 123, incremental: true, resume: manifest }));
  assert.equal(second.ok, true, JSON.stringify(second));
  const summary = second.summary as Record<string, unknown>;
  assert.equal(summary.skippedUnchanged, 2, "incremental mode re-fingerprints and skips unchanged");
  assert.equal(summary.storedSources, 0, "unchanged scripts are not re-stored");
  const results = second.results as Array<Record<string, unknown>>;
  assert.ok(results.every((x) => x.status === "ok" && x.unchanged === true && x.analyzed === false), JSON.stringify(results));
  const kinds = s.calls.slice(before).map((c) => c.kind);
  assert.ok(kinds.includes("script_decompile"), "incremental still decompiles to fingerprint");
});

test("wiring: executor_execute rollback orders snapshot->execute->snapshot->destroy(deepest)->restore; execute error still reverts", async (t) => {
  const s = await setup(t);
  const r = textOf(await s.handlers.get("executor_execute")!({ code: "mutateForRollback()", rollback: true }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(s.calls.map((c) => c.kind), ["snapshot_take", "execute", "snapshot_take", "instance_destroy", "instance_destroy", "instance_set_properties"]);
  assert.deepEqual(s.calls[3].payload, { path: "game.A.X" }, "deepest added instance destroyed first");
  assert.deepEqual(s.calls[4].payload, { path: "game.B" });
  assert.deepEqual(s.calls[5].payload, { path: "game.A", properties: { Label: "old", Count: 1 } }, "changed scalar props restored with before-values");
  const rb = r.rollback as Record<string, unknown>;
  assert.deepEqual(rb.reverted, { destroyed: 2, restored: 2, skipped: 1 });
  assert.deepEqual(rb.errors, []);
  const rbd = rb.diff as Record<string, unknown>;
  assert.equal(rbd.changeCount, 5);
  assert.equal(typeof rbd.beforeId, "string");
  assert.equal(typeof rbd.afterId, "string");
  assert.equal(r.diff, undefined, "rollback without diff:true adds no top-level diff");
  assert.ok("rollback" in (s.schemas.get("executor_execute") ?? {}), "executor_execute schema has rollback");
  // Execute errored (partial mutation) still reverts.
  const s2 = await setup(t);
  const res2 = await s2.handlers.get("executor_execute")!({ code: "mutateForRollback() -- attempt to index nil", rollback: true });
  assert.equal(res2.isError, true);
  const r2 = textOf(res2);
  assert.equal(r2.ok, false);
  assert.deepEqual(s2.calls.map((c) => c.kind), ["snapshot_take", "execute", "snapshot_take", "instance_destroy", "instance_destroy", "instance_set_properties"], "revert attempted despite execute error");
  assert.deepEqual((r2.rollback as Record<string, unknown>).reverted, { destroyed: 2, restored: 2, skipped: 1 });
});

test("wiring: ui_text dispatches ui_text job with limit/includeHidden payload (client routed, timeout stripped)", async (t) => {
  const s = await setup(t);
  const r = textOf(await s.handlers.get("ui_text")!({ limit: 25, includeHidden: true, timeoutMs: 1234, client: "Solara#1" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].kind, "ui_text");
  // MB-51: ui_text pins PlayerGui-only roots explicitly so the default is visible.
  assert.deepEqual(s.calls[0].payload, { limit: 25, includeHidden: true, roots: ["PlayerGui"], includeCoreGui: false });
  assert.equal(thirdObj(s.calls[0]).clientKey, "Solara#1");
  assert.ok("includeHidden" in (s.schemas.get("ui_text") ?? {}), "ui_text schema has includeHidden");
});

test("wiring: reference_graph function/callers over fake corpus; no_corpus typed error preserved", async (t) => {
  const s = await setup(t);
  const empty = await s.handlers.get("reference_graph")!({ action: "function", name: "BuyItem" });
  assert.equal(empty.isError, true);
  assert.equal(textOf(empty).code, "no_corpus");
  await s.corpus.put("123", "game.Workspace.Shop", "local function BuyItem(x) return x end\nlocal y = BuyItem(3)\nshop:BuyItem(4)\n");
  const fn = textOf(await s.handlers.get("reference_graph")!({ action: "function", name: "BuyItem", placeId: "123" }));
  assert.equal(fn.ok, true, JSON.stringify(fn));
  assert.equal(((fn.defs as Array<Record<string, unknown>>)[0]).name, "BuyItem");
  assert.equal(((fn.defs as Array<Record<string, unknown>>)[0]).kind, "local");
  assert.equal((fn.callers as unknown[]).length, 2);
  const callers = textOf(await s.handlers.get("reference_graph")!({ action: "callers", name: "BuyItem", placeId: "123" }));
  assert.equal(callers.ok, true);
  assert.equal(callers.count, 2);
  assert.equal(((callers.callers as Array<Record<string, unknown>>)[1]).receiver, "shop");
  const missing = await s.handlers.get("reference_graph")!({ action: "function", placeId: "123" });
  assert.equal(missing.isError, true);
  assert.equal(textOf(missing).code, "invalid_argument");
});

test("wiring: flow_recorder replay attaches replay code; execute:true runs it; preflight-blocked replay executes nothing", async (t) => {
  const s = await setup(t);
  const r = textOf(await s.handlers.get("flow_recorder")!({ action: "replay", limit: 10 }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const replay = r.replay as Record<string, unknown>;
  assert.match(String(replay.code), /FireServer\(/);
  assert.equal(replay.steps, 3);
  assert.deepEqual(s.calls.map((c) => c.kind), ["flow_events"], "replay without execute dispatches no execute job");
  assert.deepEqual(s.calls[0].payload, { limit: 10, clear: false });
  const refused = await s.handlers.get("flow_recorder")!({ action: "replay", execute: true });
  assert.equal(refused.isError, true);
  assert.equal(textOf(refused).code, "confirmation_required");
  const exec = textOf(await s.handlers.get("flow_recorder")!({ action: "replay", execute: true, confirm: true }));
  assert.equal(exec.ok, true, JSON.stringify(exec));
  assert.equal(s.calls[s.calls.length - 1].kind, "execute");
  assert.match(String((s.calls[s.calls.length - 1].payload as { code?: unknown }).code), /_remote0:FireServer\("hi", 3\)/);
  assert.ok("execute" in (s.schemas.get("flow_recorder") ?? {}), "flow_recorder schema has execute");
  // Preflight-block case: recorded arg carries a destructive pattern into replay code.
  const s2 = await setup(t, { flowEvents: [{ t: 1, remote: "game.ReplicatedStorage.Ping", method: "FireServer", args: ["game:Destroy()"] }] });
  const blockedRes = await s2.handlers.get("flow_recorder")!({ action: "replay", execute: true, confirm: true });
  assert.equal(blockedRes.isError, true);
  const blocked = textOf(blockedRes);
  assert.equal(blocked.code, "preflight_blocked");
  assert.ok(((blocked.patterns as string[]) ?? []).includes("game_destroy"));
  assert.deepEqual(s2.calls.map((c) => c.kind), ["flow_events"], "preflight blocks before any execute job");
});

test("wiring: scripts_search_corpus constants mode dispatch returns matchedConstants hits", async (t) => {
  const s = await setup(t);
  await s.corpus.put("123", "game.Workspace.A", "local s = \"ConstantsNeedleValue\"\nreturn s\n");
  const r = textOf(await s.handlers.get("scripts_search_corpus")!({ query: "ConstantsNeedle", placeId: "123", mode: "constants" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.mode, "constants");
  const hits = r.hits as Array<Record<string, unknown>>;
  assert.ok(hits.length >= 1);
  assert.ok(((hits[0].matchedConstants as string[]) ?? []).some((c) => c.includes("ConstantsNeedleValue")), JSON.stringify(hits[0]));
  assert.equal(typeof hits[0].score, "number");
});

test("wiring: dead_remotes fake-store join (profile remotes vs corpus refs vs shadow seen)", async (t) => {
  const fakeProfile = {
    placeId: "123",
    inventories: {
      scripts: ["game.A"], remotes: ["game.ReplicatedStorage.BuyItem", "game.ReplicatedStorage.SellItem", "game.ReplicatedStorage.GhostItem", "game.ReplicatedStorage.SeenItem"],
      urls: [], services: [], tags: [], gui: [], modules: [], constants: { strings: [], numbers: [] },
    },
  };
  const fakeStore = { async get(placeId: string | number) { return String(placeId) === "123" ? fakeProfile : null; } };
  const s = await setup(t, { gameProfileStore: fakeStore });
  await s.corpus.put("123", "game.Workspace.Shop", "rs.BuyItem:FireServer(1)\n");
  s.shadowStore.record({ remotePath: "game.ReplicatedStorage.SeenItem" } as never);
  const r = textOf(await s.handlers.get("dead_remotes")!({ placeId: "123" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const summary = r.summary as Record<string, unknown>;
  assert.equal(summary.total, 4);
  assert.equal(summary.referenced, 1, "BuyItem referenced in corpus");
  assert.equal(summary.seenInTraffic, 1, "SeenItem seen in shadow traffic");
  assert.equal(summary.trafficChecked, true);
  const dead = r.dead as Array<Record<string, unknown>>;
  assert.deepEqual(dead.map((d) => d.name), ["GhostItem", "SellItem"]);
  const missingRes = await s.handlers.get("dead_remotes")!({ placeId: "999" });
  assert.equal(missingRes.isError, true, "missing profile is a typed prerequisite error");
  const missing = textOf(missingRes);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "not_found");
  assert.equal(((missing.summary as Record<string, unknown>).total), 0);
});

// --- Friction fixes: caps-await-probes, summaryOnly, job wait, search hint,
// harvest pathPrefix, decompile paging, tree effectiveRoot ---

test("friction: executor_capabilities awaits probe runner (runForClient called, probesSummary returned); dynamic-off skips", async (t) => {
  const runCalls: Array<{ clientKey: string; scanVersion: string }> = [];
  const report = { clientKey: "Solara#1", scanVersion: "v1", ranAt: "2026-12-18T00:00:00.000Z", probes: [{ name: "probe.x", tier: "presence" as const, status: "pass" as const, durationMs: 1 }], summary: { pass: 1, fail: 0, skipped: 0 } };
  const fakeRunner = { async runForClient(clientKey: string, scanVersion: string) { runCalls.push({ clientKey, scanVersion }); return report; } };
  const probeReports = new Map<string, unknown>();
  const s = await setup(t, { probeRunner: fakeRunner, probeReports });
  const body = textOf(await s.handlers.get("executor_capabilities")!({ client: "Solara#1" }));
  assert.equal(body.ok, true, JSON.stringify(body));
  assert.equal(runCalls.length, 1, "probe runner runForClient called by caps");
  assert.equal(runCalls[0].clientKey, "Solara#1");
  assert.deepEqual(body.probesSummary, { pass: 1, fail: 0, skipped: 0 });
  assert.equal(body.probesPending, undefined);
  assert.ok(probeReports.has("Solara#1"), "probe report stored (mirrors selftest)");
  const offCalls: string[] = [];
  const offRunner = { async runForClient(clientKey: string) { offCalls.push(clientKey); return report; } };
  const sOff = await setup(t, { probeRunner: offRunner, dynamicTools: false });
  const offBody = textOf(await sOff.handlers.get("executor_capabilities")!({ client: "Solara#1" }));
  assert.equal(offBody.ok, true);
  assert.equal(offCalls.length, 0, "dynamic-tools-off skips probe await");
});

test("friction: executor_capabilities probe timeout returns scan + probesPending:true (bounded)", async (t) => {
  let ran = 0;
  const hangingRunner = { runForClient(_clientKey: string, _scanVersion: string) { ran += 1; return new Promise<never>(() => undefined); } };
  const s = await setup(t, { probeRunner: hangingRunner, capsProbeAwaitMs: 50 });
  const started = Date.now();
  const body = textOf(await s.handlers.get("executor_capabilities")!({ client: "Solara#1" }));
  assert.ok(Date.now() - started < 5000, "caps returns promptly after bound, not 20s");
  assert.equal(ran, 1, "runner was called");
  assert.equal(body.ok, true, "scan result still returned on probe timeout");
  assert.equal(body.probesPending, true);
  assert.equal(typeof body.presentCount, "number");
});

test("friction: executor_tools_status summaryOnly shape; absent summaryOnly keeps full shape", async (t) => {
  const report = { clientKey: "Solara#1", scanVersion: "v1", ranAt: "2026-12-18T00:00:00.000Z", probes: [{ name: "probe.x", tier: "presence" as const, status: "pass" as const, durationMs: 1 }], summary: { pass: 1, fail: 0, skipped: 0 } };
  const probeReports = new Map<string, unknown>([["Solara#1", report]]);
  const s = await setup(t, { probeReports });
  assert.ok("summaryOnly" in (s.schemas.get("executor_tools_status") ?? {}), "tools_status schema has summaryOnly");
  const full = textOf(await s.handlers.get("executor_tools_status")!({}));
  assert.ok(Array.isArray(full.tools), "full shape keeps tools array");
  const sum = textOf(await s.handlers.get("executor_tools_status")!({ summaryOnly: true }));
  assert.equal(sum.ok, true, JSON.stringify(sum));
  assert.equal(typeof sum.dynamicTools, "boolean");
  assert.equal(sum.authoritativeKey, "Solara#1");
  assert.equal(typeof sum.enabledCount, "number");
  assert.equal(typeof sum.disabledCount, "number");
  assert.equal((sum.enabledCount as number) + (sum.disabledCount as number), 177);
  const fullDisabled = (full.tools as Array<{ name: string; enabled: boolean }>).filter((x) => !x.enabled).map((x) => x.name);
  assert.deepEqual(sum.disabled, fullDisabled, "disabled is names-only list matching full tools");
  assert.equal(sum.tools, undefined, "summaryOnly omits full tools array");
  assert.equal(sum.probes, undefined, "summaryOnly omits full probes map");
  assert.equal(sum.probesPending, undefined, "probe report present => not pending");
  assert.deepEqual(sum.probesSummary, { pass: 1, fail: 0, skipped: 0 });
});

test("friction: job_status wait calls waitFor with clamped bound and returns record; unknown id errors as today", async (t) => {
  const waitCalls: Array<{ jobId: string; bound: number | undefined }> = [];
  const record = { jobId: "job-9", kind: "execute", status: "done", startedAt: 1, finishedAt: 2, truncated: false, result: { ok: true } };
  const fakeRegistry = {
    start() { return { jobId: "job-9" }; },
    status(jobId: string) { return jobId === "job-9" ? { ...record, status: "running" } : null; },
    cancel() { return false; },
    async waitFor(jobId: string, bound?: number) {
      waitCalls.push({ jobId, bound });
      if (jobId !== "job-9") { const e = new Error(`unknown job "${jobId}"`) as Error & { code?: string }; e.code = "not_found"; throw e; }
      return record;
    },
  };
  const s = await setup(t, { jobRegistry: fakeRegistry });
  assert.ok("wait" in (s.schemas.get("job_status") ?? {}), "job_status schema has wait");
  // No wait: immediate status path, waitFor untouched.
  const now = textOf(await s.handlers.get("job_status")!({ jobId: "job-9" }));
  assert.equal(now.status, "running");
  assert.equal(waitCalls.length, 0);
  // wait:true with tiny timeoutMs clamps to 250.
  const waited = textOf(await s.handlers.get("job_status")!({ jobId: "job-9", wait: true, timeoutMs: 10 }));
  assert.equal(waited.ok, true, JSON.stringify(waited));
  assert.equal(waited.status, "done");
  assert.deepEqual(waitCalls, [{ jobId: "job-9", bound: 250 }]);
  // wait:true without timeoutMs defaults to 15000.
  await s.handlers.get("job_status")!({ jobId: "job-9", wait: true });
  assert.deepEqual(waitCalls[1], { jobId: "job-9", bound: 15000 });
  // Unknown id with wait errors as today (not_found shape).
  const missing = await s.handlers.get("job_status")!({ jobId: "job-missing", wait: true });
  assert.equal(missing.isError, true);
  const mb = textOf(missing);
  assert.equal(mb.ok, false);
  assert.equal(mb.code, "not_found");
  assert.equal(mb.jobId, "job-missing");
});

test("friction: script_search empty result carries corpus hint + corpusCount; non-empty has no hint", async (t) => {
  const s = await setup(t);
  const empty = textOf(await s.handlers.get("script_search")!({ query: "zzz-none" }));
  assert.equal(empty.ok, true, JSON.stringify(empty));
  assert.deepEqual(empty.value, []);
  assert.match(String(empty.hint), /script_search matches script NAMES only; for source content use scripts_search_corpus \(semantic\/constants\)/);
  assert.equal(empty.corpusCount, 0, "corpus list count surfaced (empty fake corpus)");
  const hit = textOf(await s.handlers.get("script_search")!({ query: "A" }));
  assert.equal(hit.ok, true);
  assert.equal(hit.hint, undefined, "non-empty result carries no hint");
});

test("friction: scripts_harvest pathPrefix passthrough filters listed scripts and records manifest prefix", async (t) => {
  const s = await setup(t);
  assert.ok("pathPrefix" in (s.schemas.get("scripts_harvest") ?? {}), "scripts_harvest schema has pathPrefix");
  const r = textOf(await s.handlers.get("scripts_harvest")!({ placeId: 123, pathPrefix: "game.Workspace" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const summary = r.summary as Record<string, unknown>;
  assert.equal(summary.total, 1, "only Workspace script harvested");
  assert.equal(summary.filteredOut, 1, "ReplicatedStorage script filtered out");
  const manifest = r.manifest as Record<string, unknown>;
  assert.equal(manifest.pathPrefix, "game.Workspace");
  assert.deepEqual(manifest.completedIds, ["game.Workspace.A"]);
  const decPaths = s.calls.filter((c) => c.kind === "script_decompile").map((c) => (c.payload as { path?: unknown }).path);
  assert.deepEqual(decPaths, ["game.Workspace.A"]);
});

test("friction: script_decompile offset/limit passthrough + totalLength/truncated/nextOffset mirrored top-level", async (t) => {
  const s = await setup(t);
  assert.ok("offset" in (s.schemas.get("script_decompile") ?? {}) && "limit" in (s.schemas.get("script_decompile") ?? {}), "script_decompile schema has offset/limit");
  const r = textOf(await s.handlers.get("script_decompile")!({ path: "game.Workspace.Paged", offset: 2000, limit: 2000, client: "Solara#1" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const call = s.calls.find((c) => c.kind === "script_decompile");
  assert.ok(call, "script_decompile job dispatched");
  const payload = call.payload as Record<string, unknown>;
  assert.equal(payload.offset, 2000, "offset passthrough in loader payload");
  assert.equal(payload.limit, 2000, "limit passthrough in loader payload");
  assert.equal(payload.client, undefined, "client stripped from payload");
  assert.equal(r.totalLength, 10000, "totalLength mirrored top-level");
  assert.equal(r.truncated, true, "truncated mirrored top-level");
  assert.equal(r.nextOffset, 4000, "nextOffset mirrored top-level");
  assert.equal(r.offset, 2000);
  const v = r.value as Record<string, unknown>;
  assert.equal(v.totalLength, 10000, "value still carries loader paging fields");
});

test("friction: remote_list unwraps loader totals (never silent truncation)", async (t) => {
  const s = await setup(t);
  const r = textOf(await s.handlers.get("remote_list")!({ limit: 1, client: "Solara#1" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(Array.isArray(r.value), "value stays the bare array");
  assert.equal((r.value as unknown[]).length, 1);
  assert.equal(r.totalCount, 500, "totalCount mirrored from loader total");
  assert.equal(r.truncated, true, "truncated mirrored from loader");
});

test("friction: registry_find dispatches loader job when getreg scanned", async (t) => {
  const s = await setup(t, { present: { getreg: "function", decompile: "function" } });
  const r = textOf(await s.handlers.get("registry_find")!({ keys: ["FireServer", "BindEvents"], client: "Solara#1" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(s.calls.some((c) => c.kind === "registry_find"), "registry_find job dispatched");
});

test("friction: script_decompile without offset auto-paginates (paged:true)", async (t) => {
  const s = await setup(t);
  const r = textOf(await s.handlers.get("script_decompile")!({ path: "game.Workspace.Paged", client: "Solara#1" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.paged, true, "auto-pagination engaged");
  assert.equal(r.totalLength, 10000);
  const v = unwrapDeep(r.value as Record<string, unknown>);
  assert.equal(typeof v.source, "string");
  assert.equal(s.calls.filter((c) => c.kind === "script_decompile").length, 1, "single chunk sufficed at 190k limit");
});

test("friction: instance_tree effectiveRoot mirrored top-level (incl. cache hit)", async (t) => {
  const s = await setup(t);
  const r = textOf(await s.handlers.get("instance_tree")!({ root: "game.Workspace.EffRoot", client: "Solara#1" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.effectiveRoot, "game.Workspace.EffRoot", "effectiveRoot mirrored top-level from job result");
  assert.equal((unwrapDeep(r.value) as Record<string, unknown>).effectiveRoot, "game.Workspace.EffRoot");
  const hit = textOf(await s.handlers.get("instance_tree")!({ root: "game.Workspace.EffRoot", client: "Solara#1" }));
  assert.equal(hit.cache, "hit");
  assert.equal(hit.effectiveRoot, "game.Workspace.EffRoot", "cache-hit path also mirrors effectiveRoot");
});

// --- FIX FIFTEEN wiring: bridge_attach / wait_for_client, network_list/fire,
// script_grep, registry_table, connections_of/upvalues, remote_watch,
// job_poll, list projections, decompile hints/category, execute logs,
// remote_events -> remote_schema feed. ---

const FIFTEEN_TOOLS = ["bridge_attach", "wait_for_client", "network_list", "network_fire", "script_grep", "registry_table", "connections_of", "upvalues", "remote_watch", "job_poll"];

test("fifteen: all 10 new tools registered with canonical schemas", async (t) => {
  const s = await setup(t);
  for (const n of FIFTEEN_TOOLS) assert.ok(s.handlers.has(n), `${n} registered`, n);
  assert.ok("waitMs" in (s.schemas.get("bridge_attach") ?? {}) || "timeoutMs" in (s.schemas.get("bridge_attach") ?? {}), "bridge_attach can wait");
  assert.ok("timeoutMs" in (s.schemas.get("wait_for_client") ?? {}), "wait_for_client timeoutMs");
  for (const f of ["fields", "summaryOnly", "maxChars"]) {
    assert.ok(f in (s.schemas.get("network_list") ?? {}), `network_list ${f}`);
    assert.ok(f in (s.schemas.get("script_list") ?? {}), `script_list ${f}`);
    assert.ok(f in (s.schemas.get("remote_list") ?? {}), `remote_list ${f}`);
  }
  for (const f of ["path", "remotePath", "name"]) assert.ok(f in (s.schemas.get("network_fire") ?? {}), `network_fire ${f}`);
  for (const f of ["query", "pattern", "roots", "excludePlayersCharacters"]) assert.ok(f in (s.schemas.get("script_grep") ?? {}), `script_grep ${f}`);
  for (const f of ["exclude", "className", "root", "gameOnly"]) assert.ok(f in (s.schemas.get("script_list") ?? {}), `script_list filter ${f}`);
  assert.ok("handle" in (s.schemas.get("registry_table") ?? {}) && "index" in (s.schemas.get("registry_table") ?? {}), "registry_table handle/index");
  assert.ok("signalName" in (s.schemas.get("connections_of") ?? {}), "connections_of signalName");
  assert.ok("handle" in (s.schemas.get("upvalues") ?? {}), "upvalues handle");
  assert.ok("action" in (s.schemas.get("remote_watch") ?? {}), "remote_watch action");
  assert.ok("jobId" in (s.schemas.get("job_poll") ?? {}), "job_poll jobId");
});

test("fifteen: bridge_attach reports attachmentState when the bridge provides it; derives state otherwise", async (t) => {
  const attachment = { attached: true, protocolVersion: "14", connectedClients: 2, attachedClients: 1, heartbeatAt: "2026-12-18T00:00:00.000Z", heartbeatAgeMs: 12 };
  const s = await setup(t, { bridgeAttachmentState: () => attachment });
  const r = textOf(await s.handlers.get("bridge_attach")!({}));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.attached, true);
  assert.deepEqual(r.attachment, attachment);
  assert.equal((r.clients as unknown[]).length, 2);
  const s2 = await setup(t);
  const r2 = textOf(await s2.handlers.get("bridge_attach")!({}));
  assert.equal(r2.ok, true);
  assert.equal(r2.attached, true, "derived from connected fake clients");
  assert.equal(((r2.attachment as Record<string, unknown>).protocolVersion), "14");
});

test("fifteen: wait_for_client delegates to bridge.waitForClient when present (timeout + clientKey)", async (t) => {
  const calls: unknown[] = [];
  const fakeWait = async (o: unknown) => {
    calls.push(o);
    return { connected: true, timedOut: false, aborted: false, waitedMs: 3, client: { clientKey: "Solara#1", attached: true }, status: { attachment: { attached: true, protocolVersion: "14" }, clients: [{ clientKey: "Solara#1" }] } };
  };
  const s = await setup(t, { bridgeWaitForClient: fakeWait });
  const r = textOf(await s.handlers.get("wait_for_client")!({ client: "Solara#1", timeoutMs: 5000 }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.connected, true);
  assert.equal(r.attached, true);
  assert.equal((r.client as Record<string, unknown>).clientKey, "Solara#1");
  assert.deepEqual(calls, [{ timeoutMs: 5000, clientKey: "Solara#1", requireReady: false, pollIntervalMs: undefined }].map((x) => Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined))));
});

test("fifteen: wait_for_client timeout is a typed wait_timeout error (bridge-reported and polling fallback)", async (t) => {
  const fakeWait = async () => ({ connected: false, timedOut: true, aborted: false, waitedMs: 250, client: null, status: { attachment: { attached: false, protocolVersion: "14" }, clients: [] } });
  const s = await setup(t, { bridgeWaitForClient: fakeWait });
  const miss = await s.handlers.get("wait_for_client")!({ timeoutMs: 250 });
  assert.equal(miss.isError, true);
  const mb = textOf(miss);
  assert.equal(mb.ok, false);
  assert.equal(mb.code, "wait_timeout");
  assert.equal(mb.timedOut, true);
  // No bridge.waitForClient: tools-side polling fallback resolves promptly...
  const s2 = await setup(t);
  const hit = textOf(await s2.handlers.get("wait_for_client")!({ timeoutMs: 2000 }));
  assert.equal(hit.ok, true, JSON.stringify(hit));
  assert.equal(hit.connected, true);
  // ...and honestly times out with no clients at all.
  const s3 = await setup(t, { clients: [] });
  const t0 = Date.now();
  const none = await s3.handlers.get("wait_for_client")!({ timeoutMs: 150, pollIntervalMs: 25 });
  assert.equal(none.isError, true);
  assert.ok(Date.now() - t0 >= 120, "fallback actually waited");
  assert.equal(textOf(none).code, "wait_timeout");
});

test("fifteen: network_list dispatches + unwraps {name,remotePath,class} with totalCount; projections apply", async (t) => {
  const s = await setup(t);
  const plain = textOf(await s.handlers.get("network_list")!({ client: "Solara#1" }));
  assert.equal(plain.ok, true, JSON.stringify(plain));
  assert.equal((plain.value as unknown[]).length, 3);
  assert.equal(plain.totalCount, 3);
  assert.equal(plain.truncated, false);
  assert.equal((unwrapDeep(plain.value) as Array<Record<string, unknown>>)[0].remotePath, "game.ReplicatedStorage.BuyItem");
  const projected = textOf(await s.handlers.get("network_list")!({ fields: ["name"], client: "Solara#1" }));
  assert.deepEqual(unwrapDeep(projected.value), [{ name: "BuyItem" }, { name: "SellItem" }, { name: "GetData" }]);
  const summary = textOf(await s.handlers.get("network_list")!({ summaryOnly: true, client: "Solara#1" }));
  const sv = summary.value as Record<string, unknown>;
  assert.equal(sv.count, 3);
  assert.equal(sv.totalCount, 3);
  assert.equal(summary.totalCount, 3);
  const capped = textOf(await s.handlers.get("network_list")!({ maxChars: 40, client: "Solara#1" }));
  assert.equal(capped.truncated, true);
  assert.ok(JSON.stringify(unwrapDeep(capped.value)).length <= 40, `maxChars respected: ${JSON.stringify(unwrapDeep(capped.value))}`);
  assert.equal(capped.totalCount, 3, "totalCount survives maxChars trimming");
  // Projection args are tools-side only: never sent to the loader.
  const call = s.calls.filter((c) => c.kind === "network_list").at(-1)!;
  const payload = call.payload as Record<string, unknown>;
  assert.equal(payload.fields, undefined);
  assert.equal(payload.summaryOnly, undefined);
  assert.equal(payload.maxChars, undefined);
});

test("fifteen: list projection helper (fields/summaryOnly/maxChars) is pure and never silent", () => {
  const items = [{ name: "A", secret: "x" }, { name: "B", secret: "y" }];
  const full = applyListProjection({ items, total: 9, truncated: true }, { arrayKey: "items" });
  assert.deepEqual(full.value, items);
  assert.equal(full.totalCount, 9);
  assert.equal(full.truncated, true);
  const picked = applyListProjection({ items, total: 2, truncated: false }, { arrayKey: "items", fields: ["name"] });
  assert.deepEqual(picked.value, [{ name: "A" }, { name: "B" }]);
  const summary = applyListProjection({ items, total: 2, truncated: false }, { arrayKey: "items", summaryOnly: true });
  assert.equal((summary.value as Record<string, unknown>).count, 2);
  const capped = applyListProjection({ items, total: 2, truncated: false }, { arrayKey: "items", maxChars: 20 });
  assert.equal(capped.truncated, true);
  assert.ok(JSON.stringify(capped.value).length <= 20);
});

test("fifteen: network_fire canonicalizes path/remotePath/name into payload.path; missing target errors typed", async (t) => {
  const s = await setup(t);
  const byRemotePath = textOf(await s.handlers.get("network_fire")!({ remotePath: "game.ReplicatedStorage.BuyItem", args: [1], client: "Solara#1" }));
  assert.equal(byRemotePath.ok, true, JSON.stringify(byRemotePath));
  let call = s.calls.filter((c) => c.kind === "network_fire").at(-1)!;
  assert.equal((call.payload as Record<string, unknown>).path, "game.ReplicatedStorage.BuyItem");
  const byName = textOf(await s.handlers.get("network_fire")!({ name: "BuyItem", args: [2], client: "Solara#1" }));
  assert.equal(byName.ok, true);
  call = s.calls.filter((c) => c.kind === "network_fire").at(-1)!;
  assert.equal((call.payload as Record<string, unknown>).path, "BuyItem");
  const before = s.calls.filter((c) => c.kind === "network_fire").length;
  const missing = await s.handlers.get("network_fire")!({ args: [] });
  assert.equal(missing.isError, true);
  assert.equal(textOf(missing).code, "invalid_argument");
  assert.equal(s.calls.filter((c) => c.kind === "network_fire").length, before, "no dispatch without a target");
});

test("fifteen: script_grep aliases query<-pattern/text, passes roots/exclude flags, gates on getscriptbytecode", async (t) => {
  const s = await setup(t, { present: { decompile: "function", getscriptbytecode: "function" } });
  const r = textOf(await s.handlers.get("script_grep")!({ pattern: "FireServer", roots: ["game.Workspace"], excludePlayersCharacters: true, client: "Solara#1" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal((r.value as unknown[]).length, 1);
  assert.equal(r.totalCount, 1);
  const call = s.calls.filter((c) => c.kind === "script_grep").at(-1)!;
  const payload = call.payload as Record<string, unknown>;
  assert.equal(payload.query, "FireServer");
  assert.deepEqual(payload.roots, ["game.Workspace"]);
  assert.equal(payload.excludePlayersCharacters, true);
  const noQuery = await s.handlers.get("script_grep")!({ client: "Solara#1" });
  assert.equal(noQuery.isError, true);
  assert.equal(textOf(noQuery).code, "invalid_argument");
  const s2 = await setup(t, { present: { decompile: "function" } });
  const gated = textOf(await s2.handlers.get("script_grep")!({ query: "x", client: "Solara#1" }));
  assert.equal(gated.ok, false);
  assert.equal(gated.code, "capability_gate_blocked");
  assert.equal(s2.calls.filter((c) => c.kind === "script_grep").length, 0);
});

test("fifteen: script_list filters pass through and projections apply; remote_list projections apply", async (t) => {
  const s = await setup(t);
  const filtered = textOf(await s.handlers.get("script_list")!({ exclude: ["game.Players"], className: "ModuleScript", root: "game.Workspace", gameOnly: true, fields: ["name", "path"], client: "Solara#1" }));
  assert.equal(filtered.ok, true, JSON.stringify(filtered));
  assert.deepEqual(unwrapDeep(filtered.value), [{ name: "A", path: "game.Workspace.A" }, { name: "B", path: "game.ReplicatedStorage.B" }]);
  const call = s.calls.filter((c) => c.kind === "script_list").at(-1)!;
  const payload = call.payload as Record<string, unknown>;
  assert.deepEqual(payload.exclude, ["game.Players"]);
  assert.equal(payload.className, "ModuleScript");
  assert.equal(payload.root, "game.Workspace");
  assert.equal(payload.gameOnly, true);
  assert.equal(payload.fields, undefined, "projection stripped from loader payload");
  const remotes = textOf(await s.handlers.get("remote_list")!({ summaryOnly: true, client: "Solara#1" }));
  assert.equal((remotes.value as Record<string, unknown>).totalCount, 500);
  assert.equal(remotes.totalCount, 500);
  assert.equal(remotes.truncated, true);
});

test("fifteen: registry_table / connections_of / upvalues dispatch their loader kinds behind capability gates", async (t) => {
  const s = await setup(t, { present: { getreg: "function", getconnections: "function", getupvalues: "function" } });
  const reg = textOf(await s.handlers.get("registry_table")!({ handle: "reg_1", client: "Solara#1" }));
  assert.equal(reg.ok, true, JSON.stringify(reg));
  assert.equal(((unwrapDeep(reg.value) as Record<string, unknown>).handle), "reg_1");
  assert.equal(((reg.value as Record<string, unknown>).safeHandle), true);
  assert.ok(s.calls.some((c) => c.kind === "registry_table"));
  const conns = textOf(await s.handlers.get("connections_of")!({ path: "game.ReplicatedStorage.BuyItem", client: "Solara#1" }));
  assert.equal(conns.ok, true, JSON.stringify(conns));
  assert.ok(s.calls.some((c) => c.kind === "connections_of"));
  const ups = textOf(await s.handlers.get("upvalues")!({ path: "game.Workspace.A", client: "Solara#1" }));
  assert.equal(ups.ok, true, JSON.stringify(ups));
  assert.ok(s.calls.some((c) => c.kind === "upvalues"));
  // Schema passthrough pin: the SDK strips undeclared keys before dispatch,
  // so every loader-read field must be declared (member/invoke/signal/listen
  // were silently dropped in live use — handle+member upvalues could never
  // resolve, and connections_of's signalName alias never reached the loader).
  for (const [tool, keys] of [
    ["registry_table", ["member", "name", "invoke", "action", "args", "keys", "alias"]],
    ["upvalues", ["member", "name", "signal", "remotePath", "target"]],
    ["connections_of", ["name", "target", "signal", "event", "signalName", "limit", "listen", "windowMs"]],
  ] as const) {
    const schema = s.schemas.get(tool) ?? {};
    for (const k of keys) assert.ok(k in schema, `${tool} schema declares ${k} (else stripped pre-dispatch)`);
  }
  // signalName alias normalizes to the loader's `signal` field pre-dispatch.
  await s.handlers.get("connections_of")!({ path: "game.ReplicatedStorage.BuyItem", signalName: "OnClientEvent", client: "Solara#1" });
  const connCall = s.calls.filter((c) => c.kind === "connections_of").at(-1);
  assert.equal((connCall?.payload as Record<string, unknown>)?.signal, "OnClientEvent", "signalName normalized to signal");
  const s2 = await setup(t, { present: { decompile: "function" } });
  for (const [tool, args] of [["registry_table", { handle: "reg_1" }], ["connections_of", { path: "game.X" }], ["upvalues", { path: "game.X" }]] as const) {
    const blocked = textOf(await s2.handlers.get(tool)!(args));
    assert.equal(blocked.code, "capability_gate_blocked", `${tool} gate blocks without its capability`);
  }
  assert.equal(s2.calls.length, 0, "no dispatch behind a blocked gate");
});

test("fifteen: remote_watch wraps the watcher engine as remote_activity (start/events/stop/list)", async (t) => {
  const specs: unknown[] = [];
  const fakeEngine = {
    start(spec: unknown) { specs.push(spec); return { watcherId: "watch-1" }; },
    stop() { return true; },
    list() { return [{ id: "watch-1", type: "remote_activity", status: "running" }]; },
    events() { return { events: [{ id: 1, kind: "sample" }], truncated: false }; },
  };
  const s = await setup(t, { watcherEngine: fakeEngine });
  const started = textOf(await s.handlers.get("remote_watch")!({ action: "start", intervalMs: 500, client: "Solara#1" }));
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.watcherId, "watch-1");
  assert.equal((specs[0] as Record<string, unknown>).type, "remote_activity");
  assert.equal((specs[0] as Record<string, unknown>).clientKey, "Solara#1");
  const events = textOf(await s.handlers.get("remote_watch")!({ action: "events", id: "watch-1" }));
  assert.equal((events.events as unknown[]).length, 1);
  const stopped = textOf(await s.handlers.get("remote_watch")!({ action: "stop", watcherId: "watch-1" }));
  assert.equal(stopped.stopped, true);
  const listed = textOf(await s.handlers.get("remote_watch")!({ action: "list" }));
  assert.equal((listed.watchers as unknown[]).length, 1);
  const bogus = await s.handlers.get("remote_watch")!({ action: "explode" });
  assert.equal(textOf(bogus).code, "invalid_argument");
});

test("fifteen: job_poll mirrors job_status incl. wait clamping, id alias, and not_found", async (t) => {
  const waitCalls: Array<{ jobId: string; bound: number | undefined }> = [];
  const record = { jobId: "job-7", kind: "execute", status: "done", startedAt: 1, finishedAt: 2, truncated: false, result: { ok: true } };
  const fakeRegistry = {
    start() { return { jobId: "job-7" }; },
    status(jobId: string) { return jobId === "job-7" ? { ...record, status: "running" } : null; },
    cancel() { return false; },
    async waitFor(jobId: string, bound?: number) {
      waitCalls.push({ jobId, bound });
      if (jobId !== "job-7") { const e = new Error(`unknown job "${jobId}"`) as Error & { code?: string }; e.code = "not_found"; throw e; }
      return record;
    },
  };
  const s = await setup(t, { jobRegistry: fakeRegistry });
  const now = textOf(await s.handlers.get("job_poll")!({ id: "job-7" }));
  assert.equal(now.ok, true);
  assert.equal(now.status, "running");
  const waited = textOf(await s.handlers.get("job_poll")!({ jobId: "job-7", wait: true, timeoutMs: 10 }));
  assert.equal(waited.status, "done");
  assert.deepEqual(waitCalls, [{ jobId: "job-7", bound: 250 }]);
  const missing = await s.handlers.get("job_poll")!({ jobId: "job-nope", wait: true });
  assert.equal(textOf(missing).code, "not_found");
});

test("fifteen: remote_events feeds the shadow store so remote_schema learns spy calls (direction-aware)", async (t) => {
  const s = await setup(t);
  const drained = textOf(await s.handlers.get("remote_events")!({ client: "Solara#1" }));
  assert.equal(drained.ok, true, JSON.stringify(drained));
  assert.equal((drained.schemaFeed as Record<string, unknown>).stored, 1);
  const stored = s.shadowStore.query({ clientKey: "Solara#1" }) as Array<Record<string, unknown>>;
  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.direction, "out", "FireServer spy event stored as client->server");
  const schema = textOf(await s.handlers.get("remote_schema")!({ client: "Solara#1" }));
  const schemas = schema.schemas as Array<Record<string, unknown>>;
  assert.equal(schemas.length, 1);
  assert.equal(schemas[0]!.remotePath, "game.ReplicatedStorage.BuyItem");
  assert.equal(schemas[0]!.direction, "out");
  assert.deepEqual(schemas[0]!.methods, ["FireServer"]);
  const recent = schemas[0]!.recentCalls as Array<Record<string, unknown>>;
  assert.deepEqual(recent.map((c) => c.argTypes), [["number", "string"]]);
  // Direction filter keeps inbound and outbound schemas separate.
  s.shadowStore.record({ remotePath: "game.ReplicatedStorage.BuyItem", remoteClass: "RemoteEvent", direction: "in", args: ["hi"] } as never);
  const inbound = textOf(await s.handlers.get("remote_schema")!({ direction: "in" }));
  const inSchemas = inbound.schemas as Array<Record<string, unknown>>;
  assert.equal(inSchemas.length, 1);
  assert.equal(inSchemas[0]!.direction, "in");
});

test("fifteen: script_decompile not-found carries errorCategory + near-match hints from script_list", async (t) => {
  const s = await setup(t, { present: { decompile: "function" } });
  const failed = await s.handlers.get("script_decompile")!({ path: "game.Workspace.AA", client: "Solara#1" });
  assert.equal(failed.isError, true);
  const body = textOf(failed);
  assert.equal(body.ok, false);
  assert.equal(body.errorCategory, "not_found");
  assert.ok((body.nearMatches as string[]).includes("game.Workspace.A"), `nearMatches=${JSON.stringify(body.nearMatches)}`);
  assert.ok(s.calls.some((c) => c.kind === "script_list"), "hints resolved via a script_list job");
  assert.equal(decompileErrorCategory("script not found: X"), "not_found");
  assert.equal(decompileErrorCategory("timed out after 30s"), "timeout");
  assert.equal(decompileErrorCategory("decompile boom"), "decompile_failed");
  assert.ok(nearMatchHints("game.Workspace.AA", ["game.Workspace.A", "game.ReplicatedStorage.B"]).includes("game.Workspace.A"));
  assert.deepEqual(nearMatchHints("zzzz", ["game.Workspace.A"]), []);
});

test("fifteen: executor_execute always populates logs (targeted and broadcast)", async (t) => {
  const s = await setup(t);
  const targeted = textOf(await s.handlers.get("executor_execute")!({ code: "return 1", client: "Solara#1" }));
  assert.deepEqual(targeted.logs, [], "logs is an array even when the loader sent none");
  const broadcast = textOf(await s.handlers.get("executor_execute")!({ code: "return 1", broadcast: true }));
  assert.equal(broadcast.broadcast, true);
  assert.ok(Array.isArray(broadcast.logs), "broadcast execute logs populated");
});

test("fifteen: game_dump projection params (fields keep-list, summaryOnly strips bulk, maxChars caps)", async (t) => {
  const s = await setup(t);
  const picked = textOf(await s.handlers.get("game_dump")!({ fields: ["caveats"], client: "Solara#1" }));
  assert.equal(picked.ok, true, JSON.stringify(picked));
  assert.deepEqual(Object.keys(picked).sort(), ["caveats", "ok"]);
  const summary = textOf(await s.handlers.get("game_dump")!({ summaryOnly: true, client: "Solara#1" }));
  const remotes = summary.remotes as Record<string, unknown>;
  assert.equal(typeof remotes.count, "number", "summaryOnly replaces bulk remotes with a count");
  const capped = textOf(await s.handlers.get("game_dump")!({ maxChars: 200, client: "Solara#1" }));
  assert.equal(capped.ok, true);
  assert.ok(JSON.stringify(capped).length <= 600, `maxChars dump stays bounded: ${JSON.stringify(capped).length}`);
});

test("safety: per-client token bucket refuses excess input/remote calls without dispatching", async (t) => {
  const s = await setup(t);
  const prevCap = process.env.ROBLOX_MCP_RATE_LIMIT_CAPACITY;
  const prevRefill = process.env.ROBLOX_MCP_RATE_LIMIT_REFILL_PER_SEC;
  process.env.ROBLOX_MCP_RATE_LIMIT_CAPACITY = "1";
  process.env.ROBLOX_MCP_RATE_LIMIT_REFILL_PER_SEC = "0.0001";
  try {
    const first = textOf(await s.handlers.get("remote_fire")!({ path: "game.ReplicatedStorage.Ping", args: [1], client: "Solara#1" }));
    assert.equal(first.ok, true, JSON.stringify(first));
    const before = s.calls.length;
    const secondRes = await s.handlers.get("remote_fire")!({ path: "game.ReplicatedStorage.Ping", args: [2], client: "Solara#1" });
    assert.equal(secondRes.isError, true);
    const second = textOf(secondRes);
    assert.equal(second.ok, false);
    assert.equal(second.code, "rate_limited");
    assert.ok(typeof second.retryAfterMs === "number" && (second.retryAfterMs as number) > 0, "retryAfterMs present");
    assert.equal(s.calls.length, before, "rate-limited call never dispatches");
    const other = textOf(await s.handlers.get("remote_fire")!({ path: "game.ReplicatedStorage.Ping", args: [3], client: "Frost#1" }));
    assert.equal(other.ok, true, JSON.stringify(other));
  } finally {
    if (prevCap === undefined) delete process.env.ROBLOX_MCP_RATE_LIMIT_CAPACITY; else process.env.ROBLOX_MCP_RATE_LIMIT_CAPACITY = prevCap;
    if (prevRefill === undefined) delete process.env.ROBLOX_MCP_RATE_LIMIT_REFILL_PER_SEC; else process.env.ROBLOX_MCP_RATE_LIMIT_REFILL_PER_SEC = prevRefill;
  }
});

test("safety: audit log appends argsHash/argsLen only and executor_status exposes tail", async (t) => {
  const s = await setup(t);
  const prevAudit = process.env.ROBLOX_MCP_AUDIT_LOG;
  const auditPath = path.join(s.dir, "audit.jsonl");
  process.env.ROBLOX_MCP_AUDIT_LOG = auditPath;
  try {
    const secret = "SECRET_CELL_9f3a";
    const refused = textOf(await s.handlers.get("console_clear")!({ client: "Solara#1" }));
    assert.equal(refused.code, "confirmation_required");
    const exec = textOf(await s.handlers.get("executor_execute")!({ code: `return "${secret}"`, preflight_: "off", client: "Solara#1" }));
    assert.equal(exec.ok, true, JSON.stringify(exec));
    const statusRes = await s.handlers.get("executor_status")!({});
    assert.equal(statusRes.isError, undefined);
    const body = textOf(statusRes);
    assert.ok(Array.isArray(body.auditTail), "executor_status exposes auditTail additively");
    await new Promise((r) => setTimeout(r, 100));
    const raw = await readFile(auditPath, "utf8");
    assert.ok(!raw.includes(secret), "raw code is never stored in the audit log");
    const lines = raw.trim().split(/\r?\n/).map((l) => JSON.parse(l) as Record<string, unknown>);
    const refusal = lines.find((l) => l.tool === "console_clear");
    assert.ok(refusal, "refusal audited");
    assert.equal(refusal.code, "confirmation_required");
    assert.equal(refusal.ok, false);
    assert.equal(refusal.tier, "destructive");
    assert.equal((refusal.argsHash as string).length, 64);
    assert.equal(typeof refusal.argsLen, "number");
    const ex = lines.find((l) => l.tool === "executor_execute");
    assert.ok(ex, "execute audited");
    assert.equal(ex.ok, true);
    assert.equal(ex.tier, "destructive");
    const tail = body.auditTail as Array<Record<string, unknown>>;
    assert.ok(tail.length >= 2, "tail has audit entries");
    assert.ok(tail.some((l) => l.tool === "console_clear"));
    assert.ok(tail.some((l) => l.tool === "executor_execute"));
  } finally {
    if (prevAudit === undefined) delete process.env.ROBLOX_MCP_AUDIT_LOG; else process.env.ROBLOX_MCP_AUDIT_LOG = prevAudit;
  }
});

test("safety: tier metadata + warnings additive; conditional destructive tools require confirm", async (t) => {
  const s = await setup(t);
  const fire = textOf(await s.handlers.get("remote_fire")!({ path: "game.ReplicatedStorage.Ping", args: [1], client: "Solara#1" }));
  assert.equal(fire.ok, true, JSON.stringify(fire));
  assert.equal(fire.confirmationTier, "mutating");
  assert.ok(Array.isArray(fire.warnings) && (fire.warnings as string[]).some((w) => w.includes("mutating")));
  const read = textOf(await s.handlers.get("instance_tree")!({ root: "game.Workspace", client: "Solara#1" }));
  assert.equal(read.confirmationTier, undefined, "read-only tools stay unchanged");
  assert.equal(read.warnings, undefined);
  assert.ok("confirm" in (s.schemas.get("console_clear") ?? {}), "console_clear schema declares confirm");
  assert.ok("confirm" in (s.schemas.get("executor_execute") ?? {}), "executor_execute schema declares confirm");
  assert.ok("confirm" in (s.schemas.get("instance_destroy") ?? {}), "instance_destroy schema declares confirm");
  const beforeRefused = s.calls.length;
  const regInvoke = await s.handlers.get("registry_table")!({ handle: "reg_1", member: "Foo", invoke: true, client: "Solara#1" });
  assert.equal(regInvoke.isError, true);
  assert.equal(textOf(regInvoke).code, "confirmation_required");
  assert.equal(s.calls.length, beforeRefused, "refused destructive calls dispatch nothing");
});

// ---------------------------------------------------------------------------
// Tier-A / Tier-BC validation tests (A-P1, A-P2, A-P3, A-E1, A-M1, A-L1, A-L6)
// ---------------------------------------------------------------------------

test("tier-A A-P1: game_explorer_report surfaces partial status + coverage/tree/property caveats", async (t) => {
  const s = await setup(t);
  const body = textOf(await s.handlers.get("game_explorer_report")!({
    histogram: { total: 10, byClass: { DataModel: 1, Part: 9 } },
    tree: { name: "game", class: "DataModel", path: "game", children: [{ name: "A", class: "Part", path: "game.A" }] },
    propertiesByPath: { "game.A": { Size: { error: "not accessible" }, Name: { value: "A" } } },
  }));
  assert.equal(body.ok, true, JSON.stringify(body));
  const report = body.report as Record<string, unknown>;
  assert.equal(report.status, "partial", "honest partial status when tree observed < histogram total");
  assert.equal(report.coverageBasis, "tree-observed/histogram-total");
  assert.match(String(report.coverageLabel), /NOT a game-completeness proof/);
  const caveats = (report.caveats as string[]).join(" ");
  assert.match(caveats, /lower bound|tree-observed\/histogram-total/i, "coverage caveat explains bounded tree");
  assert.match(caveats, /property errors/i, "property error caveat present");
  assert.match(String(body.summary), /Explorer completeness: partial/);
  assert.match(String(body.summary), /Coverage basis:/);
  assert.equal(s.calls.length, 0, "payload-only report dispatches no jobs");
});

test("tier-A A-P2: game_brief missing-profile/lookup/corpus caveats are explicit, title never fabricated", async (t) => {
  const s = await setup(t);
  const missing = textOf(await s.handlers.get("game_brief")!({ placeId: "999" }));
  assert.equal(missing.ok, true, JSON.stringify(missing));
  const caveats = (missing.caveats as string[]).join(" ");
  assert.match(caveats, /no stored profile for place 999/);
  assert.match(caveats, /place title lookup failed \(place_lookup_failed\)/);
  assert.match(caveats, /title left unresolved \(not fabricated from the id\)/);
  assert.match(caveats, /no corpus sources/);
  const brief = missing.brief as Record<string, unknown>;
  assert.equal(brief.title, "Unknown place", "no fabricated Place <id> title");
  assert.equal((brief.caveats as string[]).join(" "), caveats, "brief carries the combined caveats");

  const invalid = await s.handlers.get("game_brief")!({ placeId: "not-a-place" });
  assert.equal(invalid.isError, true);
  assert.equal(textOf(invalid).code, "invalid_argument");
  assert.equal(s.calls.length, 0, "game_brief dispatches no client jobs");
});

test("tier-A A-P3: game_dump summaryOnly is a declared reduction (caveat + no silent drop)", async (t) => {
  const s = await setup(t);
  const summary = textOf(await s.handlers.get("game_dump")!({ summaryOnly: true, client: "Solara#1" }));
  assert.equal(summary.ok, true, JSON.stringify(summary));
  const caveats = (summary.caveats as string[]).join(" ");
  assert.match(caveats, /summaryOnly: collapsed bulk sections/);
  const remotes = summary.remotes as Record<string, unknown>;
  assert.equal(typeof remotes.count, "number");
  assert.equal(remotes.summaryOnly, true, "collapsed section is marked summaryOnly");
});

test("tier-A A-E1: empty search/list results are honest ok:true empties", async (t) => {
  const s = await setup(t);
  const notes = textOf(await s.handlers.get("game_notes_search")!({ query: "zzz-no-such-note-zzz" }));
  assert.deepEqual(notes, { ok: true, count: 0, notes: [] });
  const profSearch = textOf(await s.handlers.get("game_profile")!({ action: "search", query: "zzz-no-such-profile-zzz" }));
  assert.equal(profSearch.ok, true);
  assert.equal(profSearch.action, "search");
  assert.deepEqual(profSearch.results, []);
  const lib = textOf(await s.handlers.get("script_library_list")!({}));
  assert.equal(lib.ok, true);
  assert.equal(lib.count, 0);
  assert.deepEqual(lib.scripts, []);
  const watchers = textOf(await s.handlers.get("watch_list")!({}));
  assert.equal(watchers.ok, true);
  assert.deepEqual(watchers.watchers, []);
  assert.equal(watchers.count, 0);
});

test("tier-A A-M1: missing profile/note errors are typed (not_found / invalid_argument) with unchanged prose", async (t) => {
  const s = await setup(t);
  const report = await s.handlers.get("game_profile_report")!({ placeId: "999" });
  assert.equal(report.isError, true);
  const reportBody = textOf(report);
  assert.equal(reportBody.ok, false);
  assert.equal(reportBody.code, "not_found");
  assert.match(String(reportBody.error), /no profile for place 999 - run harvest\/profile ingest first/);

  const reportMissing = await s.handlers.get("game_profile_report")!({});
  assert.equal(reportMissing.isError, true);
  assert.equal(textOf(reportMissing).code, "invalid_argument");

  const getMissingProfile = await s.handlers.get("game_profile")!({ action: "get", placeId: 999 });
  assert.equal(getMissingProfile.isError, true);
  const gmp = textOf(getMissingProfile);
  assert.equal(gmp.code, "not_found");
  assert.match(String(gmp.error), /no profile for place 999 - run game_profile ingest first/);

  const getMissingArg = await s.handlers.get("game_profile")!({ action: "get" });
  assert.equal(getMissingArg.isError, true);
  assert.equal(textOf(getMissingArg).code, "invalid_argument");

  const searchMissingArg = await s.handlers.get("game_profile")!({ action: "search" });
  assert.equal(searchMissingArg.isError, true);
  assert.equal(textOf(searchMissingArg).code, "invalid_argument");

  const noteMissing = await s.handlers.get("game_notes_get")!({ placeId: 987654321 });
  assert.equal(noteMissing.isError, true);
  const nm = textOf(noteMissing);
  assert.equal(nm.code, "not_found");
  assert.match(String(nm.error), /no note for placeId 987654321/);

  const noteMissingArg = await s.handlers.get("game_notes_get")!({});
  assert.equal(noteMissingArg.isError, true);
  assert.equal(textOf(noteMissingArg).code, "invalid_argument");
  assert.equal(s.calls.length, 0, "missing-data paths dispatch no jobs");
});

test("tier-A A-L1: executor_selftest shallow scope caveat; executor_compat catalog-not-certification scope", async (t) => {
  const runOpts: Array<{ deep?: boolean } | undefined> = [];
  const fakeRunner = {
    async runForClient(_clientKey: string, _scanVersion: string, opts?: { deep?: boolean }) {
      runOpts.push(opts);
      return {
        clientKey: "Solara#1", scanVersion: "v1", ranAt: "2026-12-20T00:00:00.000Z",
        probes: [{ name: "probe.x", tier: "presence" as const, status: "pass" as const, durationMs: 1 }],
        summary: { pass: 1, fail: 0, skipped: 0 },
      };
    },
  };
  const s = await setup(t, { probeRunner: fakeRunner, probeReports: new Map<string, unknown>() });
  const shallow = textOf(await s.handlers.get("executor_selftest")!({ client: "Solara#1" }));
  assert.equal(shallow.ok, true, JSON.stringify(shallow));
  assert.equal(shallow.deep, false);
  assert.equal(shallow.scope, "presence");
  assert.match((shallow.caveats as string[]).join(" "), /shallow run \(deep:false\): behavioral-tier probes .* were not run/);
  const deep = textOf(await s.handlers.get("executor_selftest")!({ client: "Solara#1", deep: true }));
  assert.equal(deep.ok, true, JSON.stringify(deep));
  assert.equal(deep.deep, true);
  assert.equal(deep.scope, "presence+behavioral");
  assert.equal(deep.caveats, undefined, "deep run has no shallow-scope caveat");
  assert.deepEqual(runOpts.map((o) => o?.deep), [false, true], "runner receives deep flag honestly");

  const compatAll = textOf(await s.handlers.get("executor_compat")!({}));
  assert.equal(compatAll.ok, true);
  assert.match(String(compatAll.scope), /local researched dataset/i);
  assert.match(String(compatAll.caveat), /not a live certification/i);
  const compatCap = textOf(await s.handlers.get("executor_compat")!({ capability: "Drawing" }));
  assert.equal(compatCap.ok, true);
  assert.match(String(compatCap.caveat), /not a live certification/i);
  const compatOne = textOf(await s.handlers.get("executor_compat")!({ name: "solara" }));
  assert.equal(compatOne.ok, true);
  assert.match(String(compatOne.caveat), /not a live certification/i);
  const compatMiss = textOf(await s.handlers.get("executor_compat")!({ name: "NoSuchExecutorXYZ" }));
  assert.equal(compatMiss.ok, false);
  assert.equal(compatMiss.code, "not_found");
  assert.match(String(compatMiss.caveat), /not a live certification/i);
  assert.equal(s.calls.length, 0, "selftest/compat dispatch no loader jobs");
});

test("tier-A A-L6: telemetry passes loader per-field source body through; api_lookup miss keeps result:null + suggestions", async (t) => {
  const s = await setup(t, { present: FIX18_PRESENT });
  const before = s.calls.length;
  const telemetry = textOf(await s.handlers.get("telemetry")!({ client: "Solara#1" }));
  assert.equal(telemetry.ok, true, JSON.stringify(telemetry));
  assert.equal(s.calls[before].kind, "telemetry");
  const value = unwrapDeep(telemetry.value as Record<string, unknown>) as Record<string, unknown>;
  assert.equal(value.kind, "telemetry", "loader body is passed through, not rewritten");
  assert.equal("sources" in (s.calls[before].payload as Record<string, unknown>), false, "handler injects no fabricated sources");

  const miss = textOf(await s.handlers.get("api_lookup")!({ action: "class", className: "NoSuchClassXYZ" }));
  assert.equal(miss.ok, true, "api_lookup miss stays ok:true (documented contract)");
  assert.equal(miss.result, null);
  assert.ok(Array.isArray(miss.suggestions));
  const badAction = await s.handlers.get("api_lookup")!({ action: "list" });
  assert.equal(badAction.isError, true);
  assert.equal(textOf(badAction).action, undefined);
  assert.equal(s.calls.length, before + 1, "api_lookup dispatches no jobs");
});

// ---------------------------------------------------------------------------
// Empty-semantics consistency (remote_shadow_query, scripts_search_corpus,
// dead_remotes, remote_schema) — validated against sibling typed no-data codes
// ---------------------------------------------------------------------------

test("tier-A empty-semantics 1: remote_shadow_query on empty store is typed no_traffic; filter miss on non-empty store stays ok:true count:0", async (t) => {
  const s = await setup(t);
  const empty = await s.handlers.get("remote_shadow_query")!({});
  assert.equal(empty.isError, true);
  const e = textOf(empty);
  assert.equal(e.ok, false);
  assert.equal(e.code, "no_traffic");
  assert.deepEqual(e.events, []);
  assert.equal(e.count, 0);
  assert.equal((e.stats as Record<string, unknown>).total, 0);
  assert.match(String(e.error), /remote_shadow_start/);
  assert.match(String(e.guidance), /remote_shadow_events/);

  s.shadowStore.record({ remotePath: "game.ReplicatedStorage.Ping", remoteClass: "RemoteEvent", args: ["x"] } as never);
  const filteredOut = textOf(await s.handlers.get("remote_shadow_query")!({ remotePath: "game.ReplicatedStorage.NoSuch" }));
  assert.equal(filteredOut.ok, true, "non-empty store filter miss is a meaningful empty result");
  assert.equal(filteredOut.count, 0);
  assert.deepEqual(filteredOut.events, []);
});

test("tier-A empty-semantics 2: scripts_search_corpus semantic/constants on empty corpus are typed no_corpus (MB-31 parity)", async (t) => {
  const s = await setup(t);
  for (const mode of ["semantic", "constants"]) {
    const res = await s.handlers.get("scripts_search_corpus")!({ query: "Something", placeId: "404", mode });
    assert.equal(res.isError, true, `${mode} empty corpus must error`);
    const body = textOf(res);
    assert.equal(body.ok, false);
    assert.equal(body.code, "no_corpus");
    assert.equal(body.mode, mode);
    assert.equal(body.placeId, "404");
    assert.match(String(body.error), /no corpus entries for place 404/);
  }
  const blank = await s.handlers.get("scripts_search_corpus")!({ query: "   ", mode: "semantic" });
  assert.equal(blank.isError, true);
  const b = textOf(blank);
  assert.equal(b.code, "invalid_argument");
  assert.equal(b.mode, "semantic");

  await s.corpus.put("123", "game.Workspace.A", "local s = \"NeedleValue\"\nreturn s\n");
  const ok = textOf(await s.handlers.get("scripts_search_corpus")!({ query: "Needle", placeId: "123", mode: "semantic" }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.ok((ok.hits as unknown[]).length >= 1, "populated corpus semantic mode still works");
});

test("tier-A empty-semantics 3: dead_remotes types missing profile (not_found) / missing corpus (no_corpus); ok:true only when genuinely computed", async (t) => {
  const s = await setup(t);
  const noProfile = await s.handlers.get("dead_remotes")!({ placeId: "999" });
  assert.equal(noProfile.isError, true);
  const np = textOf(noProfile);
  assert.equal(np.ok, false);
  assert.equal(np.code, "not_found");
  assert.deepEqual(np.dead, []);
  assert.match(String(np.error), /no stored profile for place 999/);
  assert.match((np.caveats as string[]).join(" "), /no stored profile for place 999/);
  assert.match((np.caveats as string[]).join(" "), /no corpus sources/);

  const fakeProfile = {
    placeId: "123",
    inventories: {
      remotes: ["game.ReplicatedStorage.Ghost"], scripts: [], urls: [], services: [], tags: [], gui: [], modules: [],
      constants: { strings: [], numbers: [] },
    },
  };
  const fakeStore = { async get(id: string | number) { return String(id) === "123" ? fakeProfile : null; } };
  const s2 = await setup(t, { gameProfileStore: fakeStore });
  const noCorpus = await s2.handlers.get("dead_remotes")!({ placeId: "123" });
  assert.equal(noCorpus.isError, true);
  const nc = textOf(noCorpus);
  assert.equal(nc.ok, false);
  assert.equal(nc.code, "no_corpus");
  assert.match(String(nc.error), /run scripts_harvest first/);
  assert.match((nc.caveats as string[]).join(" "), /no corpus sources/);

  await s2.corpus.put("123", "game.Workspace.Shop", "rs.Ghost:FireServer(1)\n");
  const computed = await s2.handlers.get("dead_remotes")!({ placeId: "123" });
  assert.notEqual(computed.isError, true);
  const c = textOf(computed);
  assert.equal(c.ok, true);
  assert.deepEqual(c.dead, [], "profile + corpus present and every remote referenced -> genuinely computed empty");
  assert.equal((c.summary as Record<string, unknown>).total, 1);
});

test("tier-A empty-semantics 4: remote_schema zero-traffic typed no_traffic; traffic-but-no-schemas ok:true empty + caveat; path miss typed", async (t) => {
  const s = await setup(t);
  const empty = await s.handlers.get("remote_schema")!({});
  assert.equal(empty.isError, true);
  const e = textOf(empty);
  assert.equal(e.ok, false);
  assert.equal(e.code, "no_traffic");
  assert.match(String(e.error), /remote_shadow_start/);

  s.shadowStore.record({ remotePath: "game.ReplicatedStorage.Ping", remoteClass: "RemoteEvent", args: ["x"], clientKey: "Solara#1" } as never);
  const filteredOut = textOf(await s.handlers.get("remote_schema")!({ client: "Frost#1" }));
  assert.equal(filteredOut.ok, true, "traffic exists but filter matches none -> ok:true empty");
  assert.deepEqual(filteredOut.schemas, []);
  assert.equal(filteredOut.count, 0);
  assert.match(String(filteredOut.caveat), /no shadow events matched; schemas is empty/);

  const miss = await s.handlers.get("remote_schema")!({ remotePath: "game.Workspace.NoSuchRemote" });
  assert.equal(miss.isError, true);
  assert.equal(textOf(miss).code, "remote_path_not_found");
});
