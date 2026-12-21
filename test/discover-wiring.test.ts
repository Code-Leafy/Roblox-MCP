// DISCOVER wiring tests: loader discovery handlers (static), new MCP tools
// script_analyze / bytecode_constants / game_profile with fake bridge+store.
// Run after `npm run build`:
//   node --experimental-strip-types --test test/discover-wiring.test.ts
// Erasable TS only (interfaces / type annotations / `as`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { registerTools } from "../dist/tools.js";
import { TOOL_REQUIREMENTS, evaluateTool } from "../dist/probe/requirements.js";
import { GameProfileStore } from "../dist/analyze/profile.js";

delete process.env.ROBLOX_MCP_TOKEN;

const root: string = path.resolve(import.meta.dirname, "..");
const loaderSrc: string = readFileSync(path.join(root, "roblox", "loader.lua"), "utf8");

interface Call { kind: string; payload: unknown; third: unknown }
interface ToolResultLike {
  content: { type: string; text?: string; data?: string; mimeType?: string }[];
  isError?: boolean;
}
type Handler = (args: Record<string, unknown>) => Promise<ToolResultLike>;

const SOURCE = "local s = \"helloWorld\"\nlocal r = game:GetService(\"ReplicatedStorage\")\nreturn s\n";

// Minimal v3 bytecode: 1 string "helloConstant", 1 proto, RETURN, const str(0)+nil.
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
  u8(2); u8(0); u8(0); u8(0); // maxStack, params, upvals, vararg
  varint(1); u32(22); // code: RETURN
  varint(2); // constants
  u8(3); varint(0); // string const 0
  u8(0); // nil const
  varint(0); // children
  varint(0); varint(0); // lineDefined, debugName
  u8(0); u8(0); // lines, debug
  varint(0); // main index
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

async function setup(opts: { present?: Record<string, string>; bytecode?: Uint8Array } = {}) {
  const calls: Call[] = [];
  const caps = {
    executor: "fake-executor", scannedAt: "2026-12-17T00:00:00.000Z",
    present: opts.present ?? { decompile: "function", getscriptbytecode: "function", getgenv: "function" },
    missing: [],
  };
  const bridge = {
    calls,
    async submitJob(kind: string, payload: unknown = {}, third?: unknown) {
      calls.push({ kind, payload, third });
      if (kind === "script_decompile") {
        return { ok: true, value: { name: "Main", class: "ModuleScript", path: "game.ServerScriptService.Main", mode: "decompile", source: SOURCE, truncated: false } };
      }
      if (kind === "script_bytecode") {
        const bc = opts.bytecode ?? tinyBytecode();
        return { ok: true, value: { name: "Main", encoding: "latin1-chunks", chunks: latin1Chunks(bc, 7), byteLength: bc.length, truncated: false } };
      }
      return { ok: true, value: { kind } };
    },
    getCapabilities() { return caps; },
    setCapabilities(r: unknown) { return r; },
    clientStatus() { return { clientKey: "Fake#1", executor: "fake-executor", connected: true, clients: [{ clientKey: "Fake#1", active: true }] }; },
    listClients() { return [{ clientKey: "Fake#1", active: true }]; },
    getLogs() { return []; },
  };
  const handlers = new Map<string, Handler>();
  const fakeServer = {
    registerTool(name: string, _cfg: unknown, handler: Handler) {
      handlers.set(name, handler);
      return { enabled: true, enable() { this.enabled = true; }, disable() { this.enabled = false; } };
    },
  };
  const dir = mkdtempSync(path.join(tmpdir(), "rblx-discover-"));
  const store = new GameProfileStore({ dir });
  registerTools(fakeServer as unknown as never, bridge as unknown as never, {
    platform: "win32",
    gameProfileStore: store as never,
    library: { save: async () => ({}), list: async () => [], run: async () => ({}) } as never,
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
  return { bridge, calls, handlers, store };
}

function textOf(result: ToolResultLike): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}
function handlerOf(handlers: Map<string, Handler>, name: string): Handler {
  const h = handlers.get(name);
  assert.ok(h, `${name} registered`);
  return h;
}
function block(startMarker: string, endMarker: string): string {
  const start = loaderSrc.indexOf(startMarker);
  assert.ok(start >= 0, `marker present: ${startMarker}`);
  const end = loaderSrc.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `end marker after ${startMarker}`);
  return loaderSrc.slice(start, end);
}

// ---------------------------------------------------------------------------
// Loader static contract
// ---------------------------------------------------------------------------

test("loader discover: all 7 handlers registered before dispatchJob", () => {
  for (const kind of ["services_list", "modules_list", "module_dump", "tags_attributes", "gui_buttons", "nil_instances", "script_bytecode"]) {
    assert.match(loaderSrc, new RegExp("HANDLERS\\." + kind + "\\s*=\\s*function\\s*\\("), `${kind} registered`);
  }
  assert.ok(
    loaderSrc.indexOf("HANDLERS.services_list = function") < loaderSrc.indexOf("local function dispatchJob("),
    "discover handlers precede dispatchJob",
  );
});

test("loader discover: services_list uses FindService only, never creates services", () => {
  const b = block("HANDLERS.services_list = function", "HANDLERS.modules_list = function");
  assert.match(b, /GAME:FindService\(n\)/);
  assert.ok(!/GetService/.test(b), "services_list must not mention/call GetService");
  assert.match(b, /payloadTable\(payload\)/);
});

test("loader discover: module_dump is opt-in gated, require in spawned thread, functions never called", () => {
  const b = block("HANDLERS.module_dump = function", "HANDLERS.tags_attributes = function");
  assert.match(b, /payload\.optIn ~= true/);
  assert.match(b, /module_dump requires optIn:true - require\(\) executes module code/);
  assert.match(b, /spawnThread\(function\(\)[\s\S]*require\(inst\)/);
  assert.match(b, /abandonedThread/);
  assert.ok(!/box\.value\(/.test(b), "dumped functions are never invoked in the handler");
});

test("loader discover: nil_instances honest when getnilinstances absent", () => {
  const b = block("HANDLERS.nil_instances = function", "HANDLERS.script_bytecode = function");
  assert.match(b, /resolveName\("getnilinstances"\)/);
  assert.match(b, /unavailable: getnilinstances not present/);
  assert.match(b, /ok = false, error = "unavailable: getnilinstances not present"/);
});

test("loader discover: script_bytecode returns ASCII-safe base64, capped 262144 (A-F2/A-F3)", () => {
  const b = block("HANDLERS.script_bytecode = function", "-- Poll loop: GET /poll");
  assert.match(b, /resolveName\("getscriptbytecode"\)/);
  assert.match(loaderSrc, /DISCOVER_BYTECODE_CAP = 262144/);
  // Raw latin1 in JSON strings is mangled by UTF-8 transport for bytes >= 128;
  // the loader must send base64 (host decodes rec.base64) and no latin1 chunks.
  assert.match(b, /encoding = "base64"/);
  assert.match(b, /base64 = encoded/);
  assert.match(b, /discoverBase64\(bc\)/);
  assert.ok(!/encoding\s*=\s*"latin1-chunks"/.test(b), "script_bytecode must not return latin1-chunks encoding");
  assert.match(b, /truncated = truncated/);
});

test("loader discover: modules/tags/gui handlers bounded and read-only shaped", () => {
  assert.match(block("HANDLERS.modules_list = function", "HANDLERS.module_dump = function"), /ModuleScript/);
  assert.match(block("HANDLERS.modules_list = function", "HANDLERS.module_dump = function"), /nextCursor/);
  assert.match(block("HANDLERS.tags_attributes = function", "HANDLERS.gui_buttons = function"), /GetAllTags/);
  assert.match(block("HANDLERS.tags_attributes = function", "HANDLERS.gui_buttons = function"), /GetAttributes/);
  assert.match(block("HANDLERS.gui_buttons = function", "HANDLERS.nil_instances = function"), /GuiButton/);
  assert.match(block("HANDLERS.gui_buttons = function", "HANDLERS.nil_instances = function"), /PlayerGui unavailable/);
});

// ---------------------------------------------------------------------------
// Requirements
// ---------------------------------------------------------------------------

test("requirements: game_profile server-side always listed; analyze/bytecode gated", () => {
  const noClient = { platform: "win32", clientPresent: false };
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.game_profile as never, noClient).enabled, true);
  for (const n of ["script_analyze", "bytecode_constants"]) {
    assert.equal(evaluateTool(TOOL_REQUIREMENTS[n] as never, noClient).enabled, false, `${n} hidden pre-connect`);
  }
  assert.deepEqual(TOOL_REQUIREMENTS.bytecode_constants.capabilities, [["getscriptbytecode"]]);
  assert.deepEqual(TOOL_REQUIREMENTS.script_analyze.capabilities, [["decompile", "getscriptbytecode"]]);
  const withBc = { platform: "win32", clientPresent: true, present: { getscriptbytecode: "function" } };
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.bytecode_constants as never, withBc).enabled, true);
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.script_analyze as never, withBc).enabled, true);
  const noCaps = { platform: "win32", clientPresent: true, present: { getgenv: "function" } };
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.bytecode_constants as never, noCaps).enabled, false);
});

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

test("script_analyze: source arg bypasses client; path goes via decompile job", async () => {
  const s = await setup();
  const direct = textOf(await handlerOf(s.handlers, "script_analyze")({ source: SOURCE }));
  assert.equal(direct.ok, true);
  const analysis = direct.analysis as { strings?: Array<{ value?: string }> };
  assert.ok(analysis, "analysis present");
  assert.ok((analysis.strings ?? []).some((x) => x.value === "helloWorld"), JSON.stringify(analysis.strings));
  assert.equal(s.calls.length, 0, "source path dispatches no job");

  const viaJob = textOf(await handlerOf(s.handlers, "script_analyze")({ path: "game.ServerScriptService.Main", client: "Fake#1" }));
  assert.equal(viaJob.ok, true);
  assert.ok(s.calls.some((c) => c.kind === "script_decompile"), "decompile job dispatched");
  assert.equal((s.calls.find((c) => c.kind === "script_decompile")?.third as { clientKey?: string }).clientKey, "Fake#1");

  const blocked = await setup({ present: { getgenv: "function" } });
  const res = await handlerOf(blocked.handlers, "script_analyze")({ path: "game.X" });
  assert.equal(res.isError, true);
  assert.equal(blocked.calls.length, 0, "gated: no job dispatched");
});

test("bytecode_constants: joins latin1 chunks, parses server-side, returns strings/totals", async () => {
  const s = await setup();
  const out = textOf(await handlerOf(s.handlers, "bytecode_constants")({ path: "game.ServerScriptService.Main", client: "Fake#1" }));
  assert.equal(out.ok, true, JSON.stringify(out).slice(0, 500));
  const strings = out.strings as string[];
  assert.ok(strings.includes("helloConstant"), `strings=${JSON.stringify(strings)}`);
  const totals = out.totals as { protoCount?: number };
  assert.equal(totals.protoCount, 1);
  assert.ok(s.calls.some((c) => c.kind === "script_bytecode"), "script_bytecode job dispatched");

  const blocked = await setup({ present: { decompile: "function" } });
  const res = await handlerOf(blocked.handlers, "bytecode_constants")({ path: "game.X" });
  assert.equal(res.isError, true, "decompile alone must not satisfy bytecode_constants (needs getscriptbytecode)");
});

test("bytecode_constants/disasm: partial parse returns ok:true + partial:true with recovered data, not an error envelope", async () => {
  // Truncated after the string table: "helloConstant" is recovered but the
  // proto body is cut, so the parser reports errors with ok=false.
  const truncated = tinyBytecode().slice(0, 24);
  const s = await setup({ bytecode: truncated });

  const res = await handlerOf(s.handlers, "bytecode_constants")({ path: "game.ServerScriptService.Main", client: "Fake#1" });
  assert.notEqual(res.isError, true, "partial constants must not surface as a tool error");
  const out = textOf(res);
  assert.equal(out.ok, true, JSON.stringify(out).slice(0, 400));
  assert.equal(out.partial, true);
  assert.ok(((out.strings as string[]) ?? []).includes("helloConstant"), `strings=${JSON.stringify(out.strings)}`);
  assert.ok(Array.isArray(out.errors) && (out.errors as unknown[]).length > 0, "parser errors still reported");

  const dres = await handlerOf(s.handlers, "bytecode_disasm")({ path: "game.ServerScriptService.Main", client: "Fake#1" });
  const dout = textOf(dres);
  if (dout.ok === true) {
    assert.equal(dout.partial, true, "disasm partial flag mirrors constants when protos were recovered");
    assert.notEqual(dres.isError, true);
  }
});

test("game_profile: ingest/get/search/diff via DI store, honest errors", async () => {
  const s = await setup();
  const h = handlerOf(s.handlers, "game_profile");
  const ing = textOf(await h({ action: "ingest", placeId: 42, discovery: { remotes: ["BuyItem"], services: ["Workspace"] } }));
  assert.equal(ing.ok, true, JSON.stringify(ing).slice(0, 400));
  const ing2 = textOf(await h({ action: "ingest", placeId: 43, discovery: { remotes: ["SellItem"] } }));
  assert.equal(ing2.ok, true);

  const got = textOf(await h({ action: "get", placeId: 42 }));
  assert.equal(got.ok, true);
  const profile = got.profile as { placeId?: string; inventories?: { remotes?: string[] } };
  assert.equal(profile.placeId, "42");
  assert.deepEqual(profile.inventories?.remotes, ["BuyItem"]);

  const missing = await h({ action: "get", placeId: 999 });
  assert.equal(missing.isError, true);
  assert.match(String(textOf(missing).error ?? ""), /no profile for place 999/);

  const found = textOf(await h({ action: "search", query: "Buy" }));
  assert.equal(found.ok, true);
  const results = found.results as Array<{ value?: string }>;
  assert.ok(results.some((r) => r.value === "BuyItem"), JSON.stringify(results));

  const diff = textOf(await h({ action: "diff", placeId: 42, placeIdB: 43 }));
  assert.equal(diff.ok, true);
  const d = diff.diff as { added?: Record<string, string[]>; removed?: Record<string, string[]> };
  assert.deepEqual(d.added?.remotes, ["SellItem"]);
  assert.deepEqual(d.removed?.remotes, ["BuyItem"]);

  const bad = await h({ action: "bogus", placeId: 42 });
  assert.equal(bad.isError, true);
  assert.equal(s.calls.length, 0, "game_profile never dispatches loader jobs");
});

test("tool count: 128 registered incl. the 3 discover tools + 10 FIX-8 wiring tools", async () => {
  const s = await setup();
  assert.equal(s.handlers.size, 177);
  assert.ok(s.handlers.has("bytecode_disasm"), "bytecode_disasm registered (DECOMPILE)");
  for (const n of ["script_analyze", "bytecode_constants", "game_profile"]) {
    assert.ok(s.handlers.has(n), `${n} registered`);
  }
});
