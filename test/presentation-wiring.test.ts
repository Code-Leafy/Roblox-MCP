// Presentation-tools wiring tests: game_tree_render / script_beautify /
// script_outline / game_profile_report / remote_inventory with fake
// bridge + fake profile store. Run after `npm run build`:
//   node --experimental-strip-types --test test/presentation-wiring.test.ts
// Erasable TS only (interfaces / type annotations / `as`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerTools } from "../dist/tools.js";
import { TOOL_REQUIREMENTS, evaluateTool } from "../dist/probe/requirements.js";
import { ResultCache } from "../dist/perf/cache.js";

delete process.env.ROBLOX_MCP_TOKEN;

interface Call { kind: string; payload: unknown; third: unknown }
interface ToolResultLike {
  content: { type: string; text?: string; data?: string; mimeType?: string }[];
  isError?: boolean;
}
type Handler = (args: Record<string, unknown>) => Promise<ToolResultLike>;

const TREE = {
  name: "game", class: "DataModel", path: "game",
  children: [
    {
      name: "Workspace", class: "Workspace", path: "game.Workspace", childCount: 1,
      children: [{ name: "PartA", class: "Part", path: "game.Workspace.PartA", childCount: 0, children: [] }],
    },
  ],
};
const SOURCE = "local function Foo()\nif true then\nreturn 1\nend\nend\nreturn Foo\n";

const PROFILE = {
  schemaVersion: 1, placeId: "123", updatedAt: "2026-12-17T00:00:00.000Z",
  meta: { placeName: "FakePlace" },
  inventories: {
    scripts: ["game.ServerScriptService.Main"], remotes: ["game.ReplicatedStorage.Hit"],
    urls: [], services: ["Workspace"], tags: [], gui: [], modules: [],
    constants: { strings: [], numbers: [] },
  },
  truncated: false, truncatedKinds: [],
};

async function setup(opts: { present?: Record<string, string> } = {}) {
  const calls: Call[] = [];
  const caps = {
    executor: "fake-executor", scannedAt: "2026-12-17T00:00:00.000Z",
    present: opts.present ?? { decompile: "function", getgenv: "function" }, missing: [],
  };
  const bridge = {
    calls,
    async submitJob(kind: string, payload: unknown = {}, third?: unknown) {
      calls.push({ kind, payload, third });
      if (kind === "instance_tree") return { ok: true, value: TREE };
      if (kind === "script_decompile") {
        return { ok: true, value: { name: "Main", class: "ModuleScript", path: "game.ServerScriptService.Main", mode: "decompile", source: SOURCE, truncated: false } };
      }
      if (kind === "remote_list") {
        return {
          ok: true,
          value: [
            { name: "Hit", class: "RemoteEvent", path: "game.ReplicatedStorage.Hit" },
            { name: "Tick", class: "UnreliableRemoteEvent", path: "game.ReplicatedStorage.Tick" },
          ],
        };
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
  const fakeLibrary = {
    save: async () => ({}), list: async () => [], run: async () => ({}),
  };
  const fakeStore = {
    async get(placeId: string | number) { return String(placeId) === "123" ? PROFILE : null; },
  };
  const handles = registerTools(fakeServer as unknown as never, bridge as unknown as never, {
    platform: "win32",
    library: fakeLibrary as never,
    cache: new ResultCache<unknown>() as never,
    gameProfileStore: fakeStore as never,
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
  return { bridge, calls, handlers, handles };
}

function textOf(result: ToolResultLike): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}
function handlerOf(handlers: Map<string, Handler>, name: string): Handler {
  const h = handlers.get(name);
  assert.ok(h, `${name} registered`);
  return h;
}

test("128 tools registered incl. the 5 presentation tools + 10 FIX-8 wiring tools", async () => {
  const s = await setup();
  assert.equal(s.handlers.size, 140);
  for (const n of ["game_tree_render", "script_beautify", "script_outline", "game_profile_report", "remote_inventory"]) {
    assert.ok(s.handlers.has(n), `${n} registered`);
  }
});

test("requirements: profile report server-side always listed; 4 client-job hidden pre-connect; beautify needs decompile", () => {
  const noClient = { platform: "win32", clientPresent: false };
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.game_profile_report as never, noClient).enabled, true);
  for (const n of ["game_tree_render", "script_beautify", "script_outline", "remote_inventory"]) {
    assert.equal(evaluateTool(TOOL_REQUIREMENTS[n] as never, noClient).enabled, false, `${n} hidden pre-connect`);
  }
  const noCaps = { platform: "win32", clientPresent: true, present: { getgenv: "function" } };
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.script_beautify as never, noCaps).enabled, false);
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.script_outline as never, noCaps).enabled, false);
  const withDecompile = { platform: "win32", clientPresent: true, present: { decompile: "function" } };
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.script_beautify as never, withDecompile).enabled, true);
  // Ungated presentation client-jobs enable on connection alone.
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.game_tree_render as never, { platform: "win32", clientPresent: true, present: {} }).enabled, true);
  assert.equal(evaluateTool(TOOL_REQUIREMENTS.remote_inventory as never, { platform: "win32", clientPresent: true, present: {} }).enabled, true);
});

test("game_tree_render fetches instance_tree job and renders server-side", async () => {
  const s = await setup();
  const out = textOf(await handlerOf(s.handlers, "game_tree_render")({ client: "Fake#1", maxDepth: 3 }));
  assert.equal(out.ok, true);
  const rendered = String(out.rendered ?? out.output ?? "");
  assert.match(rendered, /DataModel/);
  assert.match(rendered, /Workspace/);
  assert.equal(typeof out.truncated, "boolean");
  assert.ok("nextCursor" in out);
  const stats = out.stats as { nodesRendered?: number };
  assert.ok((stats.nodesRendered ?? 0) >= 2);
  const call = s.calls.find((c) => c.kind === "instance_tree");
  assert.ok(call, "instance_tree job dispatched");
  assert.deepEqual((call.third as { clientKey?: string }).clientKey, "Fake#1");
});

test("script_beautify decompiles then beautifies; gated without decompile capability", async () => {
  const s = await setup();
  const out = textOf(await handlerOf(s.handlers, "script_beautify")({ path: "game.ServerScriptService.Main" }));
  assert.equal(out.ok, true);
  assert.equal(typeof out.source, "string");
  assert.match(String(out.source), /local function Foo\(\)/);
  assert.match(String(out.source), /\n\s+return 1/);
  assert.ok(out.mode === "cleanroom" || out.mode === "stylua", `mode=${String(out.mode)}`);
  assert.equal(out.changed, true);
  assert.ok(s.calls.some((c) => c.kind === "script_decompile"), "script_decompile job dispatched");

  const blocked = await setup({ present: { getgenv: "function" } });
  const res = await handlerOf(blocked.handlers, "script_beautify")({ name: "Main" });
  assert.equal(res.isError, true);
  assert.match(String(textOf(res).error ?? ""), /decompile/);
  assert.equal(blocked.calls.some((c) => c.kind === "script_decompile"), false, "no job dispatched when gated");
});

test("script_outline from source arg directly (no job) and via decompile job", async () => {
  const s = await setup();
  const direct = textOf(await handlerOf(s.handlers, "script_outline")({ source: SOURCE }));
  assert.equal(direct.ok, true);
  const outline = direct.outline as { functions?: Array<{ name?: string }>; topLevel?: unknown[] };
  assert.ok(outline, "outline present");
  assert.ok(Array.isArray(outline.functions) && outline.functions.some((f) => f.name === "Foo"), "Foo outlined from source");
  assert.deepEqual(direct.functions, outline.functions, "top-level outline fields also exposed");
  assert.equal(s.calls.length, 0, "source path dispatches no job");

  const viaJob = textOf(await handlerOf(s.handlers, "script_outline")({ path: "game.ServerScriptService.Main" }));
  assert.equal(viaJob.ok, true);
  assert.ok(s.calls.some((c) => c.kind === "script_decompile"), "decompile job dispatched");
  const outline2 = viaJob.outline as { scriptPath?: string };
  assert.equal(outline2?.scriptPath, "game.ServerScriptService.Main");
});

test("game_profile_report renders stored profile; clear error when none stored", async () => {
  const s = await setup();
  const found = textOf(await handlerOf(s.handlers, "game_profile_report")({ placeId: 123 }));
  assert.equal(found.ok, true);
  assert.match(String(found.markdown ?? ""), /Game profile report/);
  assert.match(String(found.markdown ?? ""), /FakePlace|123/);
  assert.equal(s.calls.length, 0, "payload-only: no live fetch job");

  const res = await handlerOf(s.handlers, "game_profile_report")({ placeId: "999" });
  assert.equal(res.isError, true);
  assert.match(String(textOf(res).error ?? ""), /no profile for place 999 - run harvest\/profile ingest first/);
});

test("remote_inventory builds grouped inventory incl. UnreliableRemoteEvent, markdown rendered", async () => {
  const s = await setup();
  const out = textOf(await handlerOf(s.handlers, "remote_inventory")({ client: "Fake#1" }));
  assert.equal(out.ok, true);
  const inv = out.inventory as { total?: number; byClass?: Record<string, number> };
  assert.equal(inv.total, 2);
  assert.equal(inv.byClass?.UnreliableRemoteEvent, 1);
  assert.equal(inv.byClass?.RemoteEvent, 1);
  assert.match(String(out.rendered ?? ""), /Tick/);
  assert.match(String(out.rendered ?? ""), /UnreliableRemoteEvent/);
  assert.ok(s.calls.some((c) => c.kind === "remote_list"), "remote_list job dispatched");
});
