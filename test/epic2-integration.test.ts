// Epic2 cross-file consistency over the assembled surface (177 tools):
// registration == TOOL_REQUIREMENTS == smoke PINNED, every listed probe id
// exists in PROBES, every client-job resolves to a loader HANDLERS kind,
// startup-listed derives to 89 on win32, a gated tool with no scan fails
// typed without dispatching, and no out-of-scope tools are registered.
// Loads src/ directly (resolve shim maps ./x.js -> ./x.ts, as in
// ai-assistance-tools) so the working tree is tested without a dist
// rebuild. Run:
//   node --experimental-strip-types --test test/epic2-integration.test.ts
// Erasable TS only (interfaces / type annotations / `as`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import * as path from "node:path";
import { readFileSync } from "node:fs";

registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: unknown) => unknown) {
    try {
      const parent = context.parentURL;
      if (parent && parent.startsWith("file:") && specifier.startsWith(".") && specifier.endsWith(".js")) {
        const parentPath = fileURLToPath(parent).replace(/\\/g, "/");
        if (parentPath.includes("/src/")) {
          const candidate = path.resolve(path.dirname(fileURLToPath(parent)), specifier.slice(0, -3) + ".ts");
          return nextResolve(pathToFileURL(candidate).href, context);
        }
      }
    } catch { /* fall through */ }
    return nextResolve(specifier, context);
  },
});

const ROOT: string = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcUrl = (rel: string): string => pathToFileURL(path.join(ROOT, "src", rel)).href;

const { TOOL_REQUIREMENTS, evaluateTool } = (await import(srcUrl("probe/requirements.ts"))) as {
  TOOL_REQUIREMENTS: Record<string, { tool: string; kind: string; probes?: string[]; requireProbePass?: string[] }>;
  evaluateTool: (req: never, ctx: { platform: string; clientPresent: boolean }) => { enabled: boolean };
};
const { PROBES } = (await import(srcUrl("probe/probes.ts"))) as { PROBES: Array<{ name: string }> };
const { registerTools } = (await import(srcUrl("tools.ts"))) as {
  registerTools: (...a: unknown[]) => unknown;
};
const { ResultCache } = (await import(srcUrl("perf/cache.ts"))) as {
  ResultCache: new <T>() => unknown;
};
const { unwrapDeep } = (await import(srcUrl("security/envelope.ts"))) as {
  unwrapDeep: (v: unknown) => Record<string, unknown>;
};

delete process.env.ROBLOX_MCP_TOKEN;

interface Call { kind: string; payload: unknown; third: unknown }
interface ToolResultLike {
  content: { type: string; text?: string; data?: string; mimeType?: string }[];
  isError?: boolean;
}
type Handler = (args: Record<string, unknown>) => Promise<ToolResultLike>;

const toolsSrc: string = readFileSync(path.join(ROOT, "src", "tools.ts"), "utf8");
const luaSrc: string = readFileSync(path.join(ROOT, "roblox", "loader.lua"), "utf8");
const smokeSrc: string = readFileSync(path.join(ROOT, "test", "smoke.test.ts"), "utf8");

function registeredNames(): string[] {
  return [...toolsSrc.matchAll(/regTool\(\s*"([a-z0-9_]+)"/g)].map((m) => m[1] as string);
}

function pinnedNames(): string[] {
  const start: number = smokeSrc.indexOf("const PINNED_TOOLS");
  assert.ok(start >= 0, "smoke PINNED_TOOLS found");
  const end: number = smokeSrc.indexOf("];", start);
  assert.ok(end > start, "PINNED_TOOLS array closes");
  const body: string = smokeSrc.slice(start, end);
  return [...body.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1] as string);
}

// Minimal fake-bridge registration, in the epic2-tools-wiring pattern.
async function setup(present: Record<string, string>) {
  const calls: Call[] = [];
  const tree = {
    name: "game", class: "DataModel", path: "game",
    children: [{ name: "A", class: "Part", path: "game.A", children: [] }],
  };
  const bridge = {
    calls,
    async submitJob(kind: string, payload: Record<string, unknown> = {}, third?: unknown) {
      calls.push({ kind, payload, third });
      if (kind === "instance_tree") return { ok: true, value: tree };
      return { ok: true, value: { kind } };
    },
    getCapabilities() { return { executor: "fake-executor", present, missing: [] }; },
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
  registerTools(fakeServer as unknown as never, bridge as unknown as never, {
    platform: "win32",
    library: { save: async () => ({}), list: async () => [], run: async () => ({}) } as never,
    cache: new ResultCache<unknown>() as never,
    gameProfileStore: { async get() { return null; } } as never,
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
  return { calls, handlers };
}

function textOf(result: ToolResultLike): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}

test("epic2 integration: counts agree (regTool == requirements == PINNED == 177; startup derives to 89)", () => {
  const registered: string[] = registeredNames();
  assert.equal(new Set(registered).size, registered.length, "no duplicate regTool names");
  assert.equal(registered.length, 177, `regTool count ${registered.length}`);
  assert.deepEqual([...registered].sort(), Object.keys(TOOL_REQUIREMENTS).sort(), "every registered tool has a requirements entry and vice versa");

  const pinned: string[] = pinnedNames();
  assert.equal(pinned.length, 177, `smoke PINNED_TOOLS count ${pinned.length}`);
  assert.deepEqual([...pinned].sort(), [...registered].sort(), "smoke PINNED matches the registered set");

  const reqs = Object.values(TOOL_REQUIREMENTS);
  const startup: string[] = reqs
    .filter((req) => evaluateTool(req as never, { platform: "win32", clientPresent: false }).enabled)
    .map((req) => req.tool);
  assert.equal(startup.length, 89, `startup-listed (win32, no client) derived ${startup.length}`);
  assert.equal(reqs.length - startup.length, 88, "gated complement is 88");
});

test("epic2 integration: every listed probe id exists in PROBES (probeless entries allowed by design)", () => {
  assert.equal(PROBES.length, 37, `PROBES count ${PROBES.length}`);
  const probeIds = new Set(PROBES.map((p) => p.name));
  for (const req of Object.values(TOOL_REQUIREMENTS)) {
    for (const p of [...(req.probes ?? []), ...(req.requireProbePass ?? [])]) {
      assert.ok(probeIds.has(p), `${req.tool}: probe "${p}" must exist in PROBES`);
    }
  }
});

test("epic2 integration: every client-job resolves to a loader HANDLERS kind (aliases explicit)", () => {
  const handlerKinds = new Set([...luaSrc.matchAll(/HANDLERS\.([a-z0-9_]+)\s*=/g)].map((m) => m[1] as string));
  assert.ok(handlerKinds.size >= 60, `parsed ${handlerKinds.size} HANDLERS kinds`);

  // Tools whose loader job kind differs from the tool name (alias map,
  // mirrored from contract-args HANDLERS parity).
  const ALIAS: Record<string, string> = {
    executor_capabilities: "scan",
    executor_execute: "execute",
    executor_compile: "compile",
    script_library_run: "execute",
    remote_shadow_start: "shadow_start",
    remote_shadow_stop: "shadow_stop",
    remote_shadow_events: "shadow_events",
    script_beautify: "script_decompile",
    script_outline: "script_decompile",
    script_analyze: "script_decompile",
    bytecode_constants: "script_bytecode",
    bytecode_disasm: "script_bytecode",
    game_tree_render: "instance_tree",
    remote_inventory: "remote_list",
    scripts_harvest: "script_list",
    game_dump: "game_info",
    instance_undo: "instance_set_properties",
    flow_recorder: "flow_start",
    bookmark: "bookmark_list",
  };
  for (const [tool, req] of Object.entries(TOOL_REQUIREMENTS)) {
    if (req.kind !== "client-job") continue;
    const kind: string = ALIAS[tool] ?? tool;
    assert.ok(handlerKinds.has(kind), `${tool} (client-job) -> loader kind "${kind}" must exist in HANDLERS`);
  }

  const dispatched = new Set([...toolsSrc.matchAll(/(?:jobTool|dispatch)\(\s*"([a-z0-9_]+)"/g)].map((m) => m[1] as string));
  for (const k of dispatched) assert.ok(handlerKinds.has(k), `dispatched kind "${k}" must exist in HANDLERS`);
});

test("epic2 integration: no out-of-scope tools registered", () => {
  const forbidden = ["silent_aim", "aimbot", "hook_install", "setupvalue"];
  for (const name of registeredNames()) {
    for (const bad of forbidden) {
      assert.ok(!name.includes(bad), `out-of-scope tool "${name}" must not be registered (${bad})`);
    }
  }
});

test("epic2 integration: gated http_request without scan fails typed and dispatches nothing", async () => {
  const s = await setup({});
  assert.equal(s.handlers.size, 177, "all 177 tools register against the fake server");

  const http = s.handlers.get("http_request");
  assert.ok(http, "http_request registered");
  const gated = await http({ url: "https://example.invalid/", client: "Fake#1" });
  assert.equal(gated.isError, true, "gated call is an error result");
  const body = textOf(gated);
  assert.equal(body.ok, false);
  assert.equal(body.code, "capability_gate_blocked", JSON.stringify(body));
  assert.equal(s.calls.length, 0, "gated call must dispatch no bridge job");

  // Positive control: the ungated instance_tree mock path does dispatch.
  const tree = s.handlers.get("instance_tree");
  assert.ok(tree, "instance_tree registered");
  await tree({ client: "Fake#1" });
  assert.equal(s.calls.length, 1, "positive control dispatched exactly once");
  assert.equal(s.calls[0]?.kind, "instance_tree");
});

test("epic2 integration: instance_tree shape compact-path preserves paths (compact stays path-free)", async () => {
  const s = await setup({ decompile: "function" });
  const tree = s.handlers.get("instance_tree");
  assert.ok(tree, "instance_tree registered");

  const compact = textOf(await tree({ client: "Fake#1", shape: "compact" }));
  assert.equal(compact.ok, true, JSON.stringify(compact));
  const cv = unwrapDeep(compact.value as Record<string, unknown>);
  assert.equal(cv.format, "compact-v1");
  assert.equal("p" in (cv.root as Record<string, unknown>), false, "shape:\"compact\" default carries no path");

  const withPath = textOf(await tree({ client: "Fake#1", shape: "compact-path" }));
  assert.equal(withPath.ok, true, JSON.stringify(withPath));
  const pv = unwrapDeep(withPath.value as Record<string, unknown>);
  assert.equal(pv.format, "compact-v1");
  const root = pv.root as Record<string, unknown>;
  assert.equal(root.p, "game");
  const kid = (root.kids as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
  assert.equal(kid.p, "game.A");
});
