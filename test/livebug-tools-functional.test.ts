// Regression tests for tools-side functional wiring fixes (B2-Functional):
// MB-04, MB-18, MB-19, MB-20, MB-21, MB-29, MB-31, MB-32, MB-35, MB-37, MB-45,
// MB-48, MB-49, MB-50, MB-51, MB-52 and wish-list 15.
// Loads src/tools.ts directly (resolve shim maps ./x.js -> ./x.ts) so the
// working tree is tested without rebuilding dist:
//   node --experimental-strip-types --test test/livebug-tools-functional.test.ts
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
  registerTools: (...a: unknown[]) => void;
};
// HostError must come from the SAME resolved src module tools.ts imports so
// `instanceof HostError` / isHostError() match inside hostErrorResult.
const { HostError } = (await import(pathToFileURL(path.join(ROOT, "src", "host", "windows.ts")).href)) as {
  HostError: new (code: string, message: string, details?: unknown) => Error & { code: string; details?: unknown };
};

delete process.env.ROBLOX_MCP_TOKEN;

interface Call { kind: string; payload: Record<string, unknown>; third?: unknown }
interface ToolResultLike { content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean }
type Handler = (args: Record<string, unknown>) => Promise<ToolResultLike>;

const CLIENTS = [
  { clientKey: "Solara#1", baseClientKey: "Solara", executor: "Solara", state: "connected", ready: true, connected: true, active: true, selected: false },
];

const CAMERA_GAME_INFO = {
  placeId: 123,
  camera: {
    cframe: { components: [0, 0, 10, 1, 0, 0, 0, 1, 0, 0, 0, 1] },
    position: [0, 0, 10],
    viewport: { width: 1280, height: 720 },
    fovY: 70,
  },
};

const TREE_A = { name: "game", children: [{ name: "Workspace", children: [{ name: "Part", Name: "Old" }] }] };
const TREE_B = { name: "game", children: [{ name: "Workspace", children: [{ name: "Part", Name: "New" }] }] };

function bulkyRemotes() {
  return Array.from({ length: 60 }, (_, i) => ({
    name: `Remote_${i}`,
    remotePath: `game.ReplicatedStorage.Remote_${i}_${"c".repeat(60)}`,
    class: "RemoteEvent",
  }));
}
function bulkyHistogram() {
  return Array.from({ length: 120 }, (_, i) => ({ class: `Class_${i}_${"a".repeat(30)}`, count: i }));
}
function bulkyServices() {
  return Array.from({ length: 60 }, (_, i) => ({ name: `Service_${i}_${"b".repeat(40)}`, className: "Service", childCount: i }));
}

const SHADOW_EVENTS = [
  {
    id: 1, remotePath: "game.Workspace.GameService.OvenPizzaReadyAnimation", remoteClass: "RemoteEvent",
    args: [1, "x"], direction: "in", truncated: false, receivedAtSeq: 1,
  },
];

const REF_SOURCE = [
  "local loaded = false",
  "local Clicked = false",
  'local FilterString = ""',
  "local IsNewPlayer = true",
  'game:GetService("Players").PlayerAdded:Connect(function()',
  "  if not loaded then loaded = true end",
  "end)",
  "loaded:FireServer()",
  "Clicked:FireServer()",
  'FilterString:FireServer("x")',
  "IsNewPlayer:FireServer()",
  'game.ReplicatedStorage.Remotes.BuyItem:FireServer("Axe", 5)',
].join("\n");

interface SetupOpts { host?: Record<string, unknown> }

async function setup(t: { after: (fn: () => Promise<void>) => void }, opts: SetupOpts = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "rblx-func-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const calls: Call[] = [];
  const hostCalls: Array<{ fn: string; args: unknown }> = [];
  const captureCalls: Array<{ hwnd: number; maxWidth?: number }> = [];
  const state: { gameInfo: unknown } = { gameInfo: CAMERA_GAME_INFO };

  const caps = {
    executor: "fake-executor", scannedAt: "2026-12-18T00:00:00.000Z",
    present: {
      decompile: "function", getgenvar: "function", getreg: "function",
      getconnections: "function", getupvalues: "function", "Drawing.new": "function",
      saveinstance: "function",
    },
    missing: [],
  };

  const bridge = {
    async submitJob(kind: string, payload: Record<string, unknown> = {}, third?: unknown) {
      calls.push({ kind, payload, third });
      if (kind === "game_info") return { ok: true, value: state.gameInfo };
      if (kind === "script_decompile") {
        const target = String(payload.target ?? payload.path ?? "");
        if (target === "game.Workspace.Broken") {
          return {
            ok: true,
            value: {
              ok: false, errorCategory: "decompile_failed",
              error: "bad request: control-flow structuring failed", fallback: true, constants: ["FAIL"],
            },
          };
        }
        if (target === "game.Workspace.LegacyBroken") {
          return { ok: true, value: "-- decompile failed (HTTP 400): bad request: control-flow structuring failed" };
        }
        if (target === "game.Workspace.PagedScript") {
          // MB-29: loader returned only the first chunk of a large source.
          return { ok: true, value: { source: "print(1)", totalLength: 900000, truncated: true, offset: 0, nextOffset: 199000 } };
        }
        return { ok: true, value: { source: 'print("ok")', totalLength: 12, truncated: false, offset: 0, nextOffset: 12 } };
      }
      if (kind === "saveinstance_export") {
        // Design §9.2: no `options` passthrough — the mock keys off explicit
        // payload fields (root sentinel) to simulate timeout/missing/success.
        const root = String(payload.root ?? "");
        if (root === "sim:timeout") {
          return { ok: false, error: 'job "saveinstance_export" (job_9) timed out after 5000ms waiting for Roblox client result (is the loader running and polling /poll?)' };
        }
        if (root === "sim:missing") {
          return { ok: false, error: "saveinstance unavailable: saveinstance is not a function" };
        }
        return {
          ok: true,
          value: {
            ok: true,
            exportId: payload.exportId,
            engine: "builtin",
            transport: "fs",
            format: "binary",
            complete: true,
            artifactPath: ".roblox-mcp/exports/fake.rbxm.partial",
            artifactName: "fake.rbxm.partial",
            sizeBytes: 123,
            sha256: null,
            capsEffective: payload.capsEffective ?? {},
            attempts: [{ engine: "builtin", outcome: "ok" }],
          },
        };
      }
      if (kind === "snapshot_take") {
        const root = typeof payload.root === "string" ? payload.root : "game";
        if (root === "alpha") return { ok: true, value: TREE_A };
        if (root === "beta") return { ok: true, value: TREE_B };
        return { ok: true, value: { path: "game", children: [{ class: "Part" }], nodeCount: 1, truncated: false } };
      }
      if (kind === "class_histogram") return { ok: true, value: { items: bulkyHistogram() } };
      if (kind === "services_inventory") return { ok: true, value: { services: bulkyServices() } };
      if (kind === "remote_list") {
        const remotes = bulkyRemotes();
        return { ok: true, value: { remotes, total: remotes.length, totalCount: remotes.length, truncated: false } };
      }
      if (kind === "ui_text") return { ok: true, value: { roots: payload.roots, items: [] } };
      if (kind === "wait_for") return { ok: true, value: { matched: true, mode: "predicate", elapsedMs: 1 } };
      return { ok: true, value: { kind } };
    },
    getCapabilities() { return caps; },
    setCapabilities(r: unknown) { return r; },
    clientStatus() { return { clientKey: "Solara#1", executor: "fake-executor", connected: true, clients: CLIENTS }; },
    listClients() { return CLIENTS; },
    getLogs() { return []; },
  };

  const handlers = new Map<string, Handler>();
  const schemas = new Map<string, Record<string, unknown>>();
  const fakeServer = {
    registerTool(name: string, cfg: { inputSchema: Record<string, unknown> }, handler: Handler) {
      handlers.set(name, handler);
      schemas.set(name, cfg.inputSchema);
      return { enabled: true, enable() { this.enabled = true; }, disable() { this.enabled = false; } };
    },
    registerResource() { return { enabled: true, enable() {}, disable() {} }; },
  };

  // Fake server-side corpus covering scripts_search_corpus + reference_graph.
  const corpus = {
    async searchDetailed(o: { query: string; placeId?: string; limit?: number }) {
      if (typeof o?.query !== "string" || o.query.trim() === "") {
        const e = new Error("searchDetailed: query must be a non-empty string") as Error & { code?: string };
        e.code = "invalid_arg";
        throw e;
      }
      if (o.placeId === "404") {
        const e = new Error("no script corpus stored for place 404") as Error & { code?: string };
        e.code = "no_corpus";
        throw e;
      }
      return {
        hits: [{ path: "game.Workspace.A", line: 2, snippet: "x", matches: 1 }],
        totalHits: 3, truncated: true, limitRequested: o.limit ?? null, effectiveLimit: o.limit ?? 20,
        limitClamped: false, scannedBytes: 123, scanTruncated: false,
      };
    },
    async list(placeId?: string) { return [{ placeId: placeId ?? "777", path: "s" }]; },
    async get(_placeId: string, p: string) { return p === "s" ? REF_SOURCE : ""; },
    async search() { return []; },
  };

  const shadowStore = {
    query(filter?: Record<string, unknown>) {
      let out = SHADOW_EVENTS;
      if (filter && typeof filter.clientKey === "string") out = out.filter((e) => (e as { clientKey?: string }).clientKey === filter.clientKey);
      return out;
    },
  };

  const notForegroundDetails = {
    ok: false, code: "NOT_FOREGROUND", foreground: false,
    foregroundProcess: "notepad.exe", foregroundPid: 1, foregroundTitle: "notepad",
    windowRect: { left: 0, top: 0, width: 800, height: 600 },
    virtualScreen: { x: 0, y: 0, width: 1920, height: 1080 },
    deliveryVerified: false, deliveryNote: "SendInput only proves queueing",
  };
  const fakeHost: Record<string, unknown> = {
    listRoblox: async () => { hostCalls.push({ fn: "listRoblox", args: [] }); return [{ pid: 5, hwnd: 1234, isForeground: true, title: "Roblox" }]; },
    focus: async () => ({}),
    restart: async () => ({}),
    closeRoblox: async (pid: number) => ({ pid, exited: true }),
    launchUri: async () => ({}),
    sendClick: async (args: unknown) => {
      hostCalls.push({ fn: "sendClick", args });
      throw new HostError("NOT_FOREGROUND", "refusing host input: foreground window is 'notepad.exe' (pid 1)", notForegroundDetails);
    },
    sendKey: async (args: unknown) => { hostCalls.push({ fn: "sendKey", args }); return {}; },
    sendType: async (args: unknown) => { hostCalls.push({ fn: "sendType", args }); return {}; },
    captureWindow: async (hwnd: number, o?: { maxWidth?: number }) => {
      captureCalls.push({ hwnd, maxWidth: o?.maxWidth });
      return {
        mimeType: "image/png", dataBase64: "QUJD", width: 800, height: 600,
        sourceWidth: 800, sourceHeight: 600, captureMethod: "printwindow",
        clientRect: { left: 0, top: 0, width: 800, height: 600 }, viewportOffset: { x: 0, y: 0 },
      };
    },
    captureVideo: async () => ({ frames: [], frameCount: 0, fps: 5, durationMs: 0, truncated: false }),
    ...(opts.host ?? {}),
  };

  const library = new ScriptLibrary({ bridge: bridge as never, storeDir: dir, env: {} });
  const cache = new ResultCache<unknown>();
  const profileStore = new GameProfileStore({ dir: path.join(dir, "profiles") });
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
      searchGames: async () => [], pickServer: async () => ({}), getCharts: async () => [],
      assetInfo: async (assetId: number) => ({ assetId, name: "Fake Asset", type: "Asset" }),
    } as never,
    host: fakeHost as never,
  });
  return { calls, hostCalls, captureCalls, handlers, schemas, state };
}

function textOf(result: ToolResultLike, idx = 0): Record<string, unknown> {
  return JSON.parse(result.content[idx]?.text ?? "{}") as Record<string, unknown>;
}
const lastCall = (s: { calls: Call[] }, kind: string): Call => {
  const c = s.calls.filter((x) => x.kind === kind).at(-1);
  assert.ok(c, `no ${kind} call recorded`);
  return c;
};

// ---------------------------------------------------------------------------
// MB-18: decompile_failed propagates as typed isError (never ok:true source)
// ---------------------------------------------------------------------------

test("MB-18: script_decompile/script_beautify surface decompile_failed (value table + legacy string)", async (t) => {
  const s = await setup(t);

  const dec = await s.handlers.get("script_decompile")!({ path: "game.Workspace.Broken", client: "Solara#1" });
  assert.equal(dec.isError, true);
  const d = textOf(dec);
  assert.equal(d.ok, false);
  assert.equal(d.errorCategory, "decompile_failed");
  assert.equal(typeof d.error, "string");
  assert.ok(String(d.error).includes("control-flow structuring failed"));
  assert.equal(d.fallback, true);
  assert.deepEqual(d.constants, ["FAIL"]);

  const legacy = await s.handlers.get("script_decompile")!({ path: "game.Workspace.LegacyBroken", client: "Solara#1" });
  assert.equal(legacy.isError, true);
  const l = textOf(legacy);
  assert.equal(l.ok, false);
  assert.equal(l.errorCategory, "decompile_failed");

  const beaut = await s.handlers.get("script_beautify")!({ path: "game.Workspace.Broken", client: "Solara#1" });
  assert.equal(beaut.isError, true);
  const b = textOf(beaut);
  assert.equal(b.ok, false);
  assert.equal(b.errorCategory, "decompile_failed");
  assert.equal(b.source, undefined, "no source returned on decompile failure");
});

// ---------------------------------------------------------------------------
// MB-45: world_to_screen position-only game_info fallback + value envelope
// ---------------------------------------------------------------------------

test("MB-45: world_to_screen position-only fills camera/viewport/fov from game_info", async (t) => {
  const s = await setup(t);
  const raw = await s.handlers.get("world_to_screen")!({ position: [0, 0, 0] });
  assert.notEqual(raw.isError, true);
  const r = textOf(raw);
  assert.equal(r.ok, true);
  assert.equal(r.x, 640);
  assert.equal(r.y, 360);
  assert.equal(r.behind, false);
  assert.equal(r.cameraSource, "game_info");
  assert.equal(r.viewportSource, "game_info");
  assert.equal(r.fovSource, "game_info");
  assert.equal(r.fovY, 70);
  assert.deepEqual(r.viewport, { width: 1280, height: 720 });
  const val = r.value as Record<string, unknown>;
  assert.equal(val.x, 640);
  assert.equal(val.y, 360);
  assert.equal(val.cameraSource, "game_info");
  assert.equal(val.fovY, 70);
  assert.deepEqual(val.viewport, { width: 1280, height: 720 });
  assert.equal(lastCall(s, "game_info").kind, "game_info");

  // game_info without any usable camera -> typed no_camera, not a division artifact
  s.state.gameInfo = { placeId: 1 };
  const bad = await s.handlers.get("world_to_screen")!({ position: [0, 0, 0] });
  assert.equal(bad.isError, true);
  const body = textOf(bad);
  assert.equal(body.ok, false);
  assert.equal(body.code, "no_camera");
});

// ---------------------------------------------------------------------------
// MB-50: snapshot_diff requires both ids + resolves instancePath
// ---------------------------------------------------------------------------

test("MB-50: snapshot_diff missing idB is typed invalid_argument and changes carry instancePath", async (t) => {
  const s = await setup(t);
  const takeA = textOf(await s.handlers.get("snapshot_take")!({ root: "alpha", client: "Solara#1" }));
  const takeB = textOf(await s.handlers.get("snapshot_take")!({ root: "beta", client: "Solara#1" }));
  const idA = takeA.snapshotId as string;
  const idB = takeB.snapshotId as string;
  assert.ok(idA && idB && idA !== idB);

  const missing = await s.handlers.get("snapshot_diff")!({ idA });
  assert.equal(missing.isError, true);
  const m = textOf(missing);
  assert.equal(m.ok, false);
  assert.equal(m.code, "invalid_argument");
  assert.ok(Array.isArray(m.missing) && (m.missing as string[]).includes("to (idB/toId/b)"));
  assert.ok(Array.isArray(m.known) && (m.known as string[]).includes(idA) && (m.known as string[]).includes(idB));
  assert.ok(String(m.error).includes("known snapshots"));

  const unknown = await s.handlers.get("snapshot_diff")!({ fromId: idA, toId: "snap_nope" });
  assert.equal(unknown.isError, true);
  const u = textOf(unknown);
  assert.equal(u.ok, false);
  assert.equal(u.code, "not_found");
  assert.deepEqual(u.unknownIds, [{ role: "to", id: "snap_nope" }]);

  const diff = await s.handlers.get("snapshot_diff")!({ idA, idB });
  const d = textOf(diff);
  assert.equal(d.ok, true);
  assert.equal(d.fromId, idA);
  assert.equal(d.toId, idB);
  const changes = d.changes as Array<Record<string, unknown>>;
  assert.equal(changes.length, 1);
  assert.equal(changes[0].type, "changed");
  assert.equal(changes[0].before, "Old");
  assert.equal(changes[0].after, "New");
  assert.equal(changes[0].instancePath, "game.Workspace.Part.Name");
});

// ---------------------------------------------------------------------------
// MB-21: asset_info does not fabricate placeId when assetId was supplied
// ---------------------------------------------------------------------------

test("MB-21: asset_info emits placeId only for placeId requests", async (t) => {
  const s = await setup(t);
  const asset = textOf(await s.handlers.get("asset_info")!({ assetId: 42 }));
  assert.equal(asset.ok, true);
  assert.equal(asset.assetId, 42);
  assert.equal(asset.name, "Fake Asset");
  assert.equal("placeId" in asset, false, "assetId request must not fabricate placeId");

  const place = textOf(await s.handlers.get("asset_info")!({ placeId: 99 }));
  assert.equal(place.ok, true);
  assert.equal(place.placeId, 99);
  assert.equal(place.assetId, 99);
});

// ---------------------------------------------------------------------------
// MB-32: game_dump summaryOnly actually bounds + maxChars trims incrementally
// ---------------------------------------------------------------------------

test("MB-32: game_dump summaryOnly collapses bulk sections and maxChars bounds output incrementally", async (t) => {
  const s = await setup(t);
  const inc = { profile: false, report: false, coverage: false };

  const fullRaw = await s.handlers.get("game_dump")!({ include: inc });
  const full = textOf(fullRaw);
  assert.equal(full.ok, true);
  assert.equal((full.remotes as Record<string, unknown>).remotes instanceof Array, true);
  const fullLen = JSON.stringify(full).length;
  assert.ok(fullLen > 8000, `expected bulky full dump, got ${fullLen}`);

  const sum = textOf(await s.handlers.get("game_dump")!({ include: inc, summaryOnly: true }));
  assert.equal(sum.ok, true);
  const remotes = sum.remotes as Record<string, unknown>;
  assert.equal(remotes.summaryOnly, true);
  assert.equal(remotes.count, 60);
  assert.equal(remotes.totalCount, 60);
  assert.equal(Array.isArray(remotes.remotes), false);
  const histogram = sum.histogram as Record<string, unknown>;
  assert.equal(histogram.summaryOnly, true);
  assert.equal((histogram.items as Record<string, unknown>).count, 120);
  const services = sum.services as Record<string, unknown>;
  assert.equal(services.summaryOnly, true);
  assert.equal((services.services as Record<string, unknown>).count, 60);
  assert.ok((sum.caveats as string[]).some((c) => c.startsWith("summaryOnly: collapsed bulk sections")));
  const sumLen = JSON.stringify(sum).length;
  assert.ok(sumLen < fullLen / 2, `summaryOnly should bound output (${fullLen} -> ${sumLen})`);

  const capped = textOf(await s.handlers.get("game_dump")!({ include: inc, maxChars: 2000 }));
  assert.equal(capped.ok, true);
  assert.equal(capped.truncated, true);
  assert.equal(capped.placeId, "123");
  assert.ok(Array.isArray(capped.trimmedSections) && (capped.trimmedSections as unknown[]).length > 0);
  assert.ok((capped.caveats as string[]).some((c) => c.includes("capped at 2000")));
  const cappedLen = JSON.stringify(capped).length;
  assert.ok(cappedLen <= 2000, `maxChars output ${cappedLen} exceeds 2000`);
  assert.ok(cappedLen > 100, "capped dump must not degrade to an empty stub");
  assert.equal((capped.caveats as string[]).some((c) => c.includes("fields:[...]") || c.includes("raise maxChars")), true);
});

// ---------------------------------------------------------------------------
// MB-48: screenshot value shape in the second text block
// ---------------------------------------------------------------------------

test("MB-48: screenshot keeps image block first and appends JSON value shape", async (t) => {
  const s = await setup(t);
  const res = await s.handlers.get("screenshot")!({});
  assert.equal(res.content.length, 2);
  assert.equal(res.content[0].type, "image");
  assert.equal(res.content[0].data, "QUJD");
  assert.equal(res.content[0].mimeType, "image/png");
  assert.equal(res.content[1].type, "text");
  const body = textOf(res, 1);
  assert.equal(body.ok, true);
  assert.equal(body.base64, "QUJD");
  assert.equal(body.dataBase64, "QUJD");
  assert.equal(body.mimeType, "image/png");
  assert.equal(body.width, 800);
  assert.equal(body.height, 600);
  assert.equal(body.captureMethod, "printwindow");
  assert.ok(String(body.id).startsWith("shot_"));
  const value = body.value as Record<string, unknown>;
  assert.equal(value.base64, "QUJD");
  assert.equal(value.dataBase64, "QUJD");
  assert.equal(value.mimeType, "image/png");
  assert.equal(value.width, 800);
  assert.equal(value.height, 600);
  assert.deepEqual(body.viewport, {
    width: 800, height: 600,
    clientRect: { left: 0, top: 0, width: 800, height: 600 },
    offset: { x: 0, y: 0 },
  });
  assert.equal(s.captureCalls.length, 1);
  assert.equal(s.captureCalls[0].hwnd, 1234);
  assert.ok(s.hostCalls.some((c) => c.fn === "listRoblox"));
});

// ---------------------------------------------------------------------------
// MB-51: ui_text pins PlayerGui default roots; includeCoreGui adds CoreGui
// ---------------------------------------------------------------------------

test("MB-51: ui_text pins roots explicitly (PlayerGui default, CoreGui opt-in, explicit override)", async (t) => {
  const s = await setup(t);
  const h = s.handlers.get("ui_text")!;
  await h({});
  assert.deepEqual(lastCall(s, "ui_text").payload, { roots: ["PlayerGui"], includeCoreGui: false });

  await h({ includeCoreGui: true });
  assert.deepEqual(lastCall(s, "ui_text").payload, { includeCoreGui: true, roots: ["PlayerGui", "CoreGui"] });

  await h({ includeCoreGui: false, limit: 50 });
  assert.deepEqual(lastCall(s, "ui_text").payload, { roots: ["PlayerGui"], includeCoreGui: false, limit: 50 });

  await h({ roots: ["ReplicatedStorage"] });
  assert.deepEqual(lastCall(s, "ui_text").payload, { roots: ["ReplicatedStorage"] });
});

// ---------------------------------------------------------------------------
// MB-37: wait_for schema accepts code/condition and rejects empty condition
// ---------------------------------------------------------------------------

test("MB-37: wait_for schema exposes code/condition and empty condition fails typed", async (t) => {
  const s = await setup(t);
  const schema = s.schemas.get("wait_for")!;
  for (const key of ["predicate", "path", "code", "condition", "timeoutMs"]) {
    assert.ok(key in schema, `wait_for schema missing ${key}`);
  }
  const bad = await s.handlers.get("wait_for")!({});
  assert.equal(bad.isError, true);
  const b = textOf(bad);
  assert.equal(b.ok, false);
  assert.equal(b.code, "invalid_argument");
  assert.equal(b.error, "wait_for requires predicate, path, or code (non-empty string)");
  assert.equal(s.calls.filter((c) => c.kind === "wait_for").length, 0, "no dispatch on empty wait_for");

  const okCode = await s.handlers.get("wait_for")!({ code: "return true", timeoutMs: 1000 });
  assert.notEqual(okCode.isError, true);
  assert.equal(textOf(okCode).ok, true);
  const call = lastCall(s, "wait_for");
  assert.equal(call.payload.code, "return true");
  assert.equal(call.payload.timeoutMs, undefined, "timeoutMs stripped from loader payload");
  assert.equal(call.third, 6000, "dispatch timeout = inner + 5000");

  const okPath = await s.handlers.get("wait_for")!({ path: "game.Workspace.Part" });
  assert.equal(textOf(okPath).ok, true);
  assert.equal(lastCall(s, "wait_for").payload.path, "game.Workspace.Part");
});

// ---------------------------------------------------------------------------
// MB-52: job_start createdAt/startedAt + scheduled + compound + cancel codes
// ---------------------------------------------------------------------------

test("MB-52: job_start echoes createdAt/startedAt; scheduled null startedAt; compound; cancelOutcome", async (t) => {
  const s = await setup(t);
  const hStart = s.handlers.get("job_start")!;
  const hCancel = s.handlers.get("job_cancel")!;

  const immediate = textOf(await hStart({ kind: "class_histogram" }));
  assert.equal(immediate.ok, true);
  assert.equal(typeof immediate.jobId, "string");
  assert.equal(typeof immediate.createdAt, "number");
  assert.equal(immediate.startedAt, immediate.createdAt, "immediate job started at creation");
  assert.equal(immediate.compound, undefined);

  const scheduled = textOf(await hStart({ kind: "class_histogram", delayMs: 60000 }));
  assert.equal(scheduled.ok, true);
  assert.equal(scheduled.status, "scheduled");
  assert.equal(scheduled.startedAt, null, "scheduled job has not started yet");
  assert.equal(scheduled.delayMs, 60000);
  assert.equal(typeof scheduled.scheduledFor, "number");
  assert.equal(scheduled.scheduledFor, (scheduled.createdAt as number) + 60000);
  const callsBeforeCancel = s.calls.filter((c) => c.kind === "class_histogram").length;
  const cancelScheduled = textOf(await hCancel({ jobId: scheduled.jobId }));
  assert.equal(cancelScheduled.ok, true);
  assert.equal(cancelScheduled.cancelled, true);
  assert.equal(cancelScheduled.code, "cancelled");
  assert.equal(cancelScheduled.status, "cancelled");
  assert.equal(s.calls.filter((c) => c.kind === "class_histogram").length, callsBeforeCancel, "cancelled scheduled job never dispatches");

  const compound = textOf(await hStart({ steps: [{ kind: "class_histogram" }, { kind: "game_info" }] }));
  assert.equal(compound.ok, true);
  assert.equal(compound.compound, true);
  assert.equal(compound.stepCount, 2);
  assert.equal(typeof compound.createdAt, "number");
  assert.equal(compound.startedAt, compound.createdAt);

  const unknown = textOf(await hCancel({ jobId: "job-does-not-exist" }));
  assert.equal(unknown.ok, false);
  assert.equal(unknown.cancelled, false);
  assert.equal(unknown.code, "not_found");
  assert.equal(unknown.status, null);
  assert.ok(String(unknown.error).includes("unknown job"));
});

// ---------------------------------------------------------------------------
// MB-04: host_click NOT_FOREGROUND refusal mapping + pid/hwnd forwarding
// ---------------------------------------------------------------------------

test("MB-04: host_click NOT_FOREGROUND yields typed refusal and forwards pid/hwnd", async (t) => {
  const s = await setup(t);
  const res = await s.handlers.get("host_click")!({ x: 10, y: 20, pid: 5 });
  assert.equal(res.isError, true);
  const b = textOf(res);
  assert.equal(b.ok, false);
  assert.equal(b.code, "NOT_FOREGROUND");
  assert.equal(b.error, "refusing host input: foreground window is 'notepad.exe' (pid 1)");
  assert.equal(b.foreground, false);
  assert.equal(b.foregroundProcess, "notepad.exe");
  assert.equal(b.sent, 0);
  assert.equal(b.expected, 0);
  assert.equal(b.deliveryVerified, false);
  assert.deepEqual(s.hostCalls.find((c) => c.fn === "sendClick")?.args, { x: 10, y: 20, button: "left", pid: 5 });

  await s.handlers.get("host_click")!({ x: 1, y: 2, hwnd: 777, pid: 5 });
  const clicks = s.hostCalls.filter((c) => c.fn === "sendClick");
  assert.equal(clicks.length, 2);
  assert.deepEqual(clicks[1].args, { x: 1, y: 2, button: "left", hwnd: 777 });
});

// ---------------------------------------------------------------------------
// MB-31: scripts_search_corpus typed invalid_argument / no_corpus + detail echoes
// ---------------------------------------------------------------------------

test("MB-31: scripts_search_corpus returns typed errors and searchDetailed echoes", async (t) => {
  const s = await setup(t);
  const h = s.handlers.get("scripts_search_corpus")!;

  const empty = await h({ query: "", placeId: "777" });
  assert.equal(empty.isError, true);
  const e = textOf(empty);
  assert.equal(e.ok, false);
  assert.equal(e.code, "invalid_argument");
  assert.equal(e.mode, "substring");

  const missing = await h({ query: "x", placeId: "404" });
  assert.equal(missing.isError, true);
  const m = textOf(missing);
  assert.equal(m.ok, false);
  assert.equal(m.code, "no_corpus");
  assert.equal(m.placeId, "404");

  const ok = await h({ query: "x", limit: 1 });
  assert.notEqual(ok.isError, true);
  const r = textOf(ok);
  assert.equal(r.ok, true);
  assert.equal(r.count, 1);
  assert.equal(r.totalHits, 3);
  assert.equal(r.truncated, true);
  assert.equal(r.limitRequested, 1);
  assert.equal(r.effectiveLimit, 1);
  assert.equal(r.limitClamped, false);
  assert.equal(r.scannedBytes, 123);
  assert.equal(r.scanTruncated, false);
});

// ---------------------------------------------------------------------------
// MB-19: remote_schema normalizes paths and lists known paths on miss
// ---------------------------------------------------------------------------

test("MB-19: remote_schema normalizes game:// paths and answers misses with knownRemotePaths", async (t) => {
  const s = await setup(t);
  const h = s.handlers.get("remote_schema")!;
  const ok = textOf(await h({ remotePath: "game://Workspace/GameService/OvenPizzaReadyAnimation" }));
  assert.equal(ok.ok, true);
  assert.equal(ok.remotePath, "game.Workspace.GameService.OvenPizzaReadyAnimation");
  assert.equal(ok.requestedRemotePath, "game://Workspace/GameService/OvenPizzaReadyAnimation");
  assert.equal(ok.count, 1);
  const schemas = ok.schemas as Array<Record<string, unknown>>;
  assert.equal(schemas[0].remotePath, "game.Workspace.GameService.OvenPizzaReadyAnimation");
  assert.ok(Number(schemas[0].samples) >= 1);

  const miss = await h({ remotePath: "game://Workspace/GameService/Nope" });
  assert.equal(miss.isError, true);
  const m = textOf(miss);
  assert.equal(m.ok, false);
  assert.equal(m.code, "remote_path_not_found");
  assert.equal(m.remotePath, "game.Workspace.GameService.Nope");
  assert.equal(m.requestedRemotePath, "game://Workspace/GameService/Nope");
  assert.deepEqual(m.knownRemotePaths, ["game.Workspace.GameService.OvenPizzaReadyAnimation"]);
  assert.equal(m.knownCount, 1);
  assert.ok(String(m.error).includes("game.Workspace.GameService.OvenPizzaReadyAnimation"));
});

// ---------------------------------------------------------------------------
// MB-20: game_brief rejects non-numeric placeId instead of fabricating a brief
// ---------------------------------------------------------------------------

test("MB-20: game_brief invalid placeId fails typed before any work", async (t) => {
  const s = await setup(t);
  const bad = await s.handlers.get("game_brief")!({ placeId: "not-a-number" });
  assert.equal(bad.isError, true);
  const b = textOf(bad);
  assert.equal(b.ok, false);
  assert.equal(b.code, "invalid_argument");
  assert.ok(String(b.error).includes("positive integer"));
  assert.equal(b.placeId, "not-a-number");
  const zero = textOf(await s.handlers.get("game_brief")!({ placeId: 0 }));
  assert.equal(zero.code, "invalid_argument");
  assert.equal(s.calls.length, 0, "no bridge dispatch for invalid placeId");
});

// ---------------------------------------------------------------------------
// MB-49: drawing_list declares scope:"tool" + caveat
// ---------------------------------------------------------------------------

test("MB-49: drawing_list declares scope tool and caveat", async (t) => {
  const s = await setup(t);
  const res = await s.handlers.get("drawing_list")!({});
  assert.notEqual(res.isError, true);
  const b = textOf(res);
  assert.equal(b.ok, true);
  assert.equal(b.scope, "tool");
  assert.equal(b.foreignObjectsIncluded, false);
  const caveats = b.caveats as string[];
  assert.ok(Array.isArray(caveats) && caveats.some((c) => c.includes('scope is "tool"') && c.includes("foreign Drawing.new() objects")));
  assert.equal(lastCall(s, "drawing_list").kind, "drawing_list");
});

// ---------------------------------------------------------------------------
// MB-24 / wish-15: reference_graph summary surfaces local callee caveats
// ---------------------------------------------------------------------------

test("MB-24: reference_graph summary reports excluded local callees + caveat", async (t) => {
  const s = await setup(t);
  const res = await s.handlers.get("reference_graph")!({ action: "summary", placeId: "777" });
  assert.notEqual(res.isError, true);
  const b = textOf(res);
  assert.equal(b.ok, true);
  assert.equal(b.action, "summary");
  assert.equal(b.placeId, "777");
  assert.equal(b.localCalleeCalls, 4);
  assert.deepEqual([...(b.excludedLocalCallees as string[])].sort(), ["Clicked", "FilterString", "IsNewPlayer", "loaded"]);
  assert.ok((b.caveats as string[]).some((c) => c.includes("local-variable callee")));
  assert.deepEqual(b.topRemotes, [{ name: "BuyItem", calls: 1 }]);
});

// ---------------------------------------------------------------------------
// MB-35 (superseded by frozen design §5.7/§9): saveinstance_export honours
// timeoutMs, derives it from timeBudgetMs when unset, and maps failures to
// the five-code typed taxonomy (no `options` passthrough, no bounded hint).
// ---------------------------------------------------------------------------

test("MB-35: saveinstance_export honours timeoutMs now typed timeout/bridge_timeout + io/executor_failed", async (t) => {
  const s = await setup(t);

  // Success: timeoutMs echoed (explicit, timeoutDerived:false), §9.2 payload
  // (exportId/root/format/engine/caps/scripts) with timeout/client stripped.
  const okRes = await s.handlers.get("saveinstance_export")!({ confirm: true, timeoutMs: 120000, client: "Solara#1" });
  assert.notEqual(okRes.isError, true);
  const ok = textOf(okRes);
  assert.equal(ok.ok, true);
  assert.equal(ok.timeoutMs, 120000);
  assert.equal(ok.timeoutDerived, false);
  assert.equal(typeof ok.exportId, "string");
  assert.equal(ok.engine, "builtin");
  assert.equal(ok.complete, true);
  assert.deepEqual(ok.attempts, [{ engine: "builtin", outcome: "ok" }]);
  const okCall = lastCall(s, "saveinstance_export");
  const okPayload = okCall.payload as Record<string, unknown>;
  assert.equal(okPayload.root, "game");
  assert.equal(okPayload.format, "binary");
  assert.equal(okPayload.engine, "auto");
  assert.equal(okPayload.maxInstances, 200000);
  assert.equal(okPayload.maxBytes, 268435456);
  assert.equal(okPayload.timeBudgetMs, 600000);
  assert.equal(okPayload.options, undefined, "legacy options passthrough removed");
  assert.equal(okPayload.timeoutMs, undefined, "timeoutMs never forwarded to the loader payload");
  assert.equal(okPayload.client, undefined, "client never forwarded to the loader payload");
  assert.deepEqual(okCall.third, { clientKey: "Solara#1", timeoutMs: 120000 }, "timeoutMs honoured in targeted dispatch (not forced to 30s)");

  // Timeout: typed code:"timeout" reason:"bridge_timeout" + attempts/partial.
  const timedOutRes = await s.handlers.get("saveinstance_export")!({ root: "sim:timeout", confirm: true, timeoutMs: 5000, client: "Solara#1" });
  assert.equal(timedOutRes.isError, true);
  const to = textOf(timedOutRes);
  assert.equal(to.ok, false);
  assert.equal(to.code, "timeout");
  assert.equal(to.reason, "bridge_timeout");
  assert.equal(to.timeoutMs, 5000);
  assert.match(String(to.error), /timed out/i);
  assert.deepEqual(to.attempts, []);
  assert.equal(to.partial, null);
  const toCall = lastCall(s, "saveinstance_export");
  assert.deepEqual(toCall.third, { clientKey: "Solara#1", timeoutMs: 5000 });
  assert.equal((toCall.payload as Record<string, unknown>).timeoutMs, undefined, "timeoutMs never forwarded to the loader payload");
  assert.equal((toCall.payload as Record<string, unknown>).client, undefined, "client never forwarded to the loader payload");

  // Non-timeout failure: error preserved as typed io/executor_failed, NOT
  // relabelled timeout; timeoutMs still echoed on failures.
  const missingRes = await s.handlers.get("saveinstance_export")!({ root: "sim:missing", confirm: true, timeoutMs: 10000 });
  assert.equal(missingRes.isError, true);
  const m = textOf(missingRes);
  assert.equal(m.ok, false);
  assert.equal(m.code, "io");
  assert.equal(m.reason, "executor_failed");
  assert.notEqual(m.code, "timeout");
  assert.equal(m.timeoutMs, 10000, "timeoutMs still echoed on non-timeout failures");
  assert.match(String(m.error), /saveinstance unavailable/);
  assert.equal(lastCall(s, "saveinstance_export").third, 10000, "default targeted dispatch passes timeoutMs numerically");
});

// ---------------------------------------------------------------------------
// MB-29: outline/analyze disclose source stats when only a paged slice was read
// ---------------------------------------------------------------------------

test("MB-29: script_outline/script_analyze disclose sourceChars/totalLength/truncated/nextOffset", async (t) => {
  const s = await setup(t);
  const src = 'local url = "https://example.com/api"\nprint(url)';

  // Direct source arg: stats mirror the supplied source.
  const out = textOf(await s.handlers.get("script_outline")!({ source: src }));
  assert.equal(out.ok, true);
  assert.equal(out.sourceChars, src.length);
  assert.equal(out.totalLength, src.length);
  assert.equal(out.truncated, false);

  const an = textOf(await s.handlers.get("script_analyze")!({ source: src }));
  assert.equal(an.ok, true);
  assert.equal(an.sourceChars, src.length);
  assert.equal(an.totalLength, src.length);
  assert.equal(an.truncated, false);

  // Paged decompile: only the 8-char slice was outlined/analyzed, but totalLength/truncated/nextOffset expose it.
  const paged = textOf(await s.handlers.get("script_outline")!({ path: "game.Workspace.PagedScript", client: "Solara#1" }));
  assert.equal(paged.ok, true);
  assert.equal(paged.sourceChars, "print(1)".length, "sourceChars is the sliced length actually outlined");
  assert.equal(paged.totalLength, 900000, "full source length disclosed");
  assert.equal(paged.truncated, true);
  assert.equal(paged.offset, 0);
  assert.equal(paged.nextOffset, 199000);

  const pagedAn = textOf(await s.handlers.get("script_analyze")!({ path: "game.Workspace.PagedScript", client: "Solara#1" }));
  assert.equal(pagedAn.ok, true);
  assert.equal(pagedAn.sourceChars, "print(1)".length);
  assert.equal(pagedAn.totalLength, 900000);
  assert.equal(pagedAn.truncated, true);
  assert.equal(pagedAn.nextOffset, 199000);
});
