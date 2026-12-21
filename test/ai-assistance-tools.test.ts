// AI-assistance tools wiring tests (Epic 1 integration A): the new typed
// tools are registered, and screen_to_world is a server-side mirror of
// world_to_screen (explicit camera -> no client job, shared input
// resolution, typed errors). Loads src/tools.ts directly (resolve shim
// maps ./x.js -> ./x.ts, as in livebug-tools-args) so the working tree is
// tested without rebuilding dist while other workers own dist/.
// Run: node --experimental-strip-types --test test/ai-assistance-tools.test.ts
// Erasable TS only (interfaces / type annotations / `as`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import * as path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { ScriptLibrary } from "../dist/multi/scriptLibrary.js";
import { ResultCache } from "../dist/perf/cache.js";
import { GameProfileStore } from "../dist/analyze/profile.js";
import { RemoteShadowStore } from "../dist/multi/remoteShadow.js";
import { ScriptCorpus } from "../dist/multi/corpus.js";
import { VirtualFS } from "../dist/host/vfs.js";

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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { registerTools } = (await import(pathToFileURL(path.join(ROOT, "src", "tools.ts")).href)) as {
  registerTools: (...a: unknown[]) => unknown;
};
const { TOOL_REQUIREMENTS } = (await import(pathToFileURL(path.join(ROOT, "src", "probe", "requirements.ts")).href)) as {
  TOOL_REQUIREMENTS: Record<string, { kind: string }>;
};

delete process.env.ROBLOX_MCP_TOKEN;

interface Call { kind: string; payload: Record<string, unknown> }
interface ToolResultLike { content: { type: string; text?: string }[]; isError?: boolean }
type Handler = (args: Record<string, unknown>) => Promise<ToolResultLike>;

const CLIENTS = [
  { clientKey: "Solara#1", baseClientKey: "Solara", executor: "Solara", state: "connected", ready: true, connected: true, active: true, selected: false },
];

async function setup(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(path.join(tmpdir(), "rblx-aiassist-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const calls: Call[] = [];
  const bridge = {
    async submitJob(kind: string, payload: Record<string, unknown> = {}) {
      calls.push({ kind, payload });
      return { ok: true, value: { kind } };
    },
    getCapabilities() { return { executor: "fake-executor", present: {}, missing: [] }; },
    setCapabilities(r: unknown) { return r; },
    clientStatus() { return { clientKey: "Solara#1", executor: "fake-executor", connected: true, clients: CLIENTS }; },
    listClients() { return CLIENTS; },
    getLogs() { return []; },
  };

  const handlers = new Map<string, Handler>();
  const fakeServer = {
    registerTool(name: string, _cfg: unknown, handler: Handler) {
      handlers.set(name, handler);
      return { enabled: true, enable() { this.enabled = true; }, disable() { this.enabled = false; } };
    },
    registerResource() { return { enabled: true, enable() {}, disable() {} }; },
  };

  const library = new ScriptLibrary({ bridge: bridge as never, storeDir: dir, env: {} });
  const cache = new ResultCache<unknown>();
  const profileStore = new GameProfileStore({ dir: path.join(dir, "profiles") });
  const shadowStore = new RemoteShadowStore();
  const corpus = new ScriptCorpus({ vfs: new VirtualFS(path.join(dir, "corpus")) });
  const exportsVfs = new VirtualFS(path.join(dir, "exports-root"));

  registerTools(fakeServer as unknown as never, bridge as unknown as never, {
    platform: "win32",
    library: library as never,
    cache: cache as never,
    gameProfileStore: profileStore as never,
    remoteShadowStore: shadowStore as never,
    corpus: corpus as never,
    exportsVfs: exportsVfs as never,
    web: {
      placeInfo: async () => ({}), servers: async () => [], serversPage: async () => ({}),
      searchGames: async () => [], pickServer: async () => ({}), getCharts: async () => [], assetInfo: async () => ({}),
    } as never,
    host: {} as never,
  });
  return { calls, handlers };
}

function textOf(result: ToolResultLike): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}

function closeTo(actual: unknown, expected: number, eps: number, label: string): void {
  assert.equal(typeof actual, "number", `${label}: expected a number, got ${String(actual)}`);
  assert.ok(Math.abs((actual as number) - expected) <= eps, `${label}: expected ~${expected}, got ${String(actual)}`);
}

const IDENTITY_COMPONENTS = { __type: "CFrame", components: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] };

test("ai-assistance: all 19 new tools are registered server-side (screen_to_world mirrors world_to_screen)", async (t) => {
  const s = await setup(t);
  for (const name of [
    "screen_to_world",
    "module_dump",
    "modules_list",
    "gui_buttons",
    "nil_instances",
    "gethui_tree",
    "mouse_move",
    "mouse_button",
    "players_snapshot",
    "workspace_raycast",
    "function_info",
    "function_constants",
    "function_protos",
    "genv_get",
    "genv_set",
    "script_session_start",
    "script_session_stop",
    "script_session_list",
    "hook_inventory",
    "world_to_screen",
  ] as const) {
    assert.ok(s.handlers.has(name), `${name} registered`);
  }
  assert.equal(TOOL_REQUIREMENTS["screen_to_world"]?.kind, "server-side", "screen_to_world is server-side like world_to_screen");
  assert.equal(TOOL_REQUIREMENTS["world_to_screen"]?.kind, "server-side");
  assert.equal(TOOL_REQUIREMENTS["hook_inventory"]?.kind, "client-job");
});

test("ai-assistance: screen_to_world with explicit camera casts a ray with no client job and inverts under world_to_screen", async (t) => {
  const s = await setup(t);
  const body = textOf(await s.handlers.get("screen_to_world")!({
    screen: [600, 150], camera: IDENTITY_COMPONENTS, viewport: { w: 800, h: 600 }, fovY: 90, distance: 10,
  }));
  assert.equal(body.ok, true, JSON.stringify(body));
  assert.equal(s.calls.length, 0, "explicit camera/viewport: server-side, no client job submitted");
  assert.equal(body.cameraSource, "arg");
  assert.equal(body.viewportSource, "arg");
  assert.equal(body.fovSource, "arg:fovY");
  const origin = body.origin as Record<string, unknown>;
  closeTo(origin.x, 0, 1e-12, "origin x");
  closeTo(origin.y, 0, 1e-12, "origin y");
  closeTo(origin.z, 0, 1e-12, "origin z");
  // ndc=(0.5,0.5), fovY=90 (tanHalf=1), aspect=4/3: dir ~ normalize(2/3, 1/2, -1).
  const rawLen: number = Math.sqrt((2 / 3) ** 2 + 0.5 ** 2 + 1);
  const direction = body.direction as Record<string, unknown>;
  closeTo(direction.x, (2 / 3) / rawLen, 1e-12, "direction x");
  closeTo(direction.y, 0.5 / rawLen, 1e-12, "direction y");
  closeTo(direction.z, -1 / rawLen, 1e-12, "direction z");
  const point = body.point as Record<string, unknown>;
  closeTo(point.x, ((2 / 3) / rawLen) * 10, 1e-9, "point x at distance 10");
  closeTo(point.y, (0.5 / rawLen) * 10, 1e-9, "point y at distance 10");
  closeTo(point.z, (-1 / rawLen) * 10, 1e-9, "point z at distance 10");
  const value = body.value as Record<string, unknown>;
  assert.deepEqual(value.origin, body.origin, "stable value envelope mirrors flat keys");
  assert.deepEqual(value.direction, body.direction);

  // Mirror: world_to_screen of the ray point lands back on the same pixel.
  const back = textOf(await s.handlers.get("world_to_screen")!({
    position: point, camera: IDENTITY_COMPONENTS, viewport: { w: 800, h: 600 }, fovY: 90,
  }));
  assert.equal(back.ok, true, JSON.stringify(back));
  closeTo(back.x, 600, 1e-6, "world_to_screen(ray point) x");
  closeTo(back.y, 150, 1e-6, "world_to_screen(ray point) y");
  assert.equal(back.behind, false);
  assert.equal(s.calls.length, 0, "both directions stay server-side with an explicit camera");
});

test("ai-assistance: screen_to_world accepts screenX/screenY and centre pixel casts the look axis", async (t) => {
  const s = await setup(t);
  const body = textOf(await s.handlers.get("screen_to_world")!({
    screenX: 400, screenY: 300, camera: IDENTITY_COMPONENTS, viewport: { width: 800, height: 600 }, fovY: 90,
  }));
  assert.equal(body.ok, true, JSON.stringify(body));
  const direction = body.direction as Record<string, unknown>;
  closeTo(direction.x, 0, 1e-12, "centre direction x");
  closeTo(direction.y, 0, 1e-12, "centre direction y");
  closeTo(direction.z, -1, 1e-12, "centre direction z (look axis)");
  assert.equal(body.point, undefined, "no distance -> no point");
  assert.equal(s.calls.length, 0);
});

test("ai-assistance: screen_to_world without a screen point is a typed invalid_argument (no job submitted)", async (t) => {
  const s = await setup(t);
  const bad = await s.handlers.get("screen_to_world")!({
    camera: IDENTITY_COMPONENTS, viewport: { w: 800, h: 600 }, fovY: 90,
  });
  assert.equal(bad.isError, true);
  const body = textOf(bad);
  assert.equal(body.ok, false);
  assert.equal(body.code, "invalid_argument");
  assert.match(String(body.error ?? ""), /screen_to_world requires screen \[x,y\]/);
  assert.equal(s.calls.length, 0, "validation fails before any client job");
});

// Live-only (never faked here): the loader-side handlers behind
// mouse_move/players_snapshot/function_*/genv_*/script_session_*/hook_inventory
// run inside a real executor client; hermetic coverage is the static
// handler-block assertions in test/livebug-loader.test.ts.
