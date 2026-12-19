// Regression tests for tools-side arg/pagination wiring fixes (B1-Args):
// MB-05, MB-06, MB-07, MB-08, MB-09, MB-11, MB-12, MB-13, MB-14, MB-15,
// MB-17 (tools part), MB-28, MB-36 (tools part), wish-list 4 & 15.
// Loads src/tools.ts directly (resolve shim maps ./x.js -> ./x.ts) so the
// working tree is tested without rebuilding dist:
//   node --experimental-strip-types --test test/livebug-tools-args.test.ts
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
import { unwrapDeep } from "../dist/security/envelope.js";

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
const { registerTools, applyListProjection } = (await import(pathToFileURL(path.join(ROOT, "src", "tools.ts")).href)) as {
  registerTools: (...a: unknown[]) => void;
  applyListProjection: (input: unknown, opts?: unknown) => { value: unknown; totalCount: number; truncated: boolean; unknownFields?: string[] };
};

delete process.env.ROBLOX_MCP_TOKEN;

interface Call { kind: string; payload: Record<string, unknown> }
interface ToolResultLike { content: { type: string; text?: string }[]; isError?: boolean }
type Handler = (args: Record<string, unknown>) => Promise<ToolResultLike>;

const CLIENTS = [
  { clientKey: "Solara#1", baseClientKey: "Solara", executor: "Solara", state: "connected", ready: true, connected: true, active: true, selected: false },
];

const REMOTES = [
  { name: "DialogOpen", remotePath: "game.ReplicatedStorage.DialogOpen", path: "game.ReplicatedStorage.DialogOpen", class: "RemoteEvent" },
  { name: "OvenPizzaReadyAnimation", remotePath: "game.ReplicatedStorage.OvenPizzaReadyAnimation", path: "game.ReplicatedStorage.OvenPizzaReadyAnimation", class: "RemoteEvent" },
  { name: "CashierTip", remotePath: "game.ReplicatedStorage.CashierTip", path: "game.ReplicatedStorage.CashierTip", class: "RemoteFunction" },
];

const SCRIPTS = [
  { name: "Pathfinder", class: "Script", path: "game.Workspace.Pathfinder" },
  { name: "DialogService", class: "ModuleScript", path: "game.ReplicatedStorage.DialogService" },
];

const CONSOLE_ENTRIES = Array.from({ length: 6 }, (_, i) => ({ seq: i + 1, level: "log", message: `line-${i + 1}`, time: `2026-12-18T18:3${i}:00Z` }));

function filterRems(needle: unknown, all: typeof REMOTES = REMOTES) {
  if (typeof needle !== "string" || needle.trim() === "") return all;
  const n = needle.toLowerCase();
  return all.filter((r) => r.name.toLowerCase().includes(n) || r.path.toLowerCase().includes(n) || r.class.toLowerCase().includes(n));
}

async function setup(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(path.join(tmpdir(), "rblx-args-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const calls: Call[] = [];
  const caps = {
    executor: "fake-executor", scannedAt: "2026-12-18T00:00:00.000Z",
    present: { decompile: "function", getgenvar: "function", getreg: "function", getconnections: "function", getupvalues: "function" },
    missing: [],
  };

  const treeFor = (p: Record<string, unknown>) => {
    const depth = typeof p.depth === "number" ? p.depth : typeof p.maxDepth === "number" ? p.maxDepth : 3;
    const maxChildren = typeof p.maxChildren === "number" ? p.maxChildren : 10000;
    const maxNodes = typeof p.maxNodes === "number" ? p.maxNodes : 10000;
    const root = typeof p.root === "string" && p.root ? p.root : typeof p.path === "string" && p.path ? p.path : "game";
    return {
      path: root, effectiveRoot: root === "game" ? "game" : `game.${root}`,
      children: depth > 0 ? [{ class: "Part", childCount: maxChildren > 0 ? maxChildren : 0 }] : undefined,
      childCount: maxChildren > 0 ? maxChildren : 0,
      effectiveDepth: Math.max(0, Math.min(10, depth)), maxDepth: depth,
      effectiveMaxChildren: maxChildren, maxChildren,
      effectiveMaxNodes: maxNodes, maxNodes,
      nodeCount: 1, truncated: false,
    };
  };

  const bridge = {
    async submitJob(kind: string, payload: Record<string, unknown> = {}) {
      calls.push({ kind, payload });
      if (kind === "instance_tree" || kind === "snapshot_take") return { ok: true, value: treeFor(payload) };
      if (kind === "instance_search") {
        const cap = typeof payload.maxResults === "number" ? payload.maxResults : typeof payload.limit === "number" ? payload.limit : 100000;
        const all = Array.from({ length: 20 }, (_, i) => ({ name: `Pizza${i}`, class: "Part", path: `game.Workspace.Pizza${i}` }));
        const out = all.slice(0, cap);
        return { ok: true, value: { value: out, results: out, matches: out, total: all.length, totalCount: all.length, truncated: all.length > out.length, limit: cap } };
      }
      if (kind === "remote_list" || kind === "network_list") {
        const out = filterRems(payload.filter);
        return { ok: true, value: { remotes: out, total: out.length, totalCount: out.length, truncated: false, filter: typeof payload.filter === "string" ? payload.filter : null } };
      }
      if (kind === "script_list") {
        const f = typeof payload.filter === "string" && payload.filter ? payload.filter.toLowerCase() : "";
        const out = f ? SCRIPTS.filter((s) => s.name.toLowerCase().includes(f) || s.path.toLowerCase().includes(f)) : SCRIPTS;
        return { ok: true, value: { scripts: out, total: out.length, totalCount: out.length, truncated: false } };
      }
      if (kind === "registry_table") {
        const limit = typeof payload.limit === "number" ? Math.floor(payload.limit) : 100;
        const allKeys = ["A", "B", "C", "D", "E", "F"];
        const keys = allKeys.slice(0, Math.max(0, Math.min(100, limit)));
        return { ok: true, value: { handle: "reg_1", keys, totalKeys: allKeys.length, truncated: allKeys.length > keys.length, depth: typeof payload.depth === "number" ? payload.depth : 0 } };
      }
      if (kind === "console_read") {
        let since = typeof payload.since === "number" ? payload.since : 0;
        if (typeof payload.since === "string") {
          const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(payload.since.slice(0, 19));
          if (iso) since = 2; // simulated ISO -> seq cursor conversion by loader
        }
        const entries = CONSOLE_ENTRIES.filter((e) => e.seq > since);
        return { ok: true, value: { entries, count: entries.length } };
      }
      if (kind === "script_grep") return { ok: true, value: { matches: [], totalCount: 0, truncated: false } };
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
      placeInfo: async () => ({}),
      servers: async () => [],
      serversPage: async (_placeId: number, opts: { limit?: number }) => {
        const requested = typeof opts?.limit === "number" ? opts.limit : null;
        const effective = requested === null ? 10 : Math.min(100, Math.max(10, Math.floor(requested)));
        return {
          servers: [{ id: "job-1", playing: 3 }], previousPageCursor: null, nextPageCursor: "cur-2",
          limitRequested: requested, effectiveLimit: effective,
          limitClamped: requested !== null && requested !== effective,
          limitDefaulted: requested === null,
        };
      },
      searchGames: async () => [], pickServer: async () => ({}), getCharts: async () => [], assetInfo: async () => ({}),
    } as never,
    host: {} as never,
  });
  return { calls, handlers, schemas };
}

function textOf(result: ToolResultLike): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}
const lastCall = (s: { calls: Call[] }, kind: string): Call => {
  const c = s.calls.filter((x) => x.kind === kind).at(-1);
  assert.ok(c, `no ${kind} call recorded`);
  return c;
};

// ---------------------------------------------------------------------------
// MB-05: filter forwarded for remote_list / network_list / script_list
// ---------------------------------------------------------------------------

test("MB-05: filter passes through and differing filters produce different pages", async (t) => {
  const s = await setup(t);
  for (const tool of ["remote_list", "network_list"] as const) {
    const a = textOf(await s.handlers.get(tool)!({ filter: "Dialog", limit: 15, client: "Solara#1" }));
    assert.equal(lastCall(s, tool).payload.filter, "Dialog", `${tool} filter forwarded`);
    const b = textOf(await s.handlers.get(tool)!({ filter: "OvenPizza", limit: 15, client: "Solara#1" }));
    assert.equal(lastCall(s, tool).payload.filter, "OvenPizza");
    assert.notDeepEqual(a.value, b.value, `${tool} differing filters differ`);
    assert.deepEqual((unwrapDeep(a.value) as Array<Record<string, unknown>>).map((r) => r.name), ["DialogOpen"]);
    assert.deepEqual((unwrapDeep(b.value) as Array<Record<string, unknown>>).map((r) => r.name), ["OvenPizzaReadyAnimation"]);
  }
  const l = textOf(await s.handlers.get("script_list")!({ filter: "Dialog", limit: 5, client: "Solara#1" }));
  assert.equal(lastCall(s, "script_list").payload.filter, "Dialog", "script_list filter forwarded");
  assert.deepEqual((unwrapDeep(l.value) as Array<Record<string, unknown>>).map((r) => r.name), ["DialogService"]);
});

// ---------------------------------------------------------------------------
// MB-06: instance_tree maxDepth/maxChildren forwarding + effective echoes
// ---------------------------------------------------------------------------

test("MB-06: instance_tree maps maxDepth->depth, forwards maxChildren, echoes effective bounds", async (t) => {
  const s = await setup(t);
  const r = textOf(await s.handlers.get("instance_tree")!({ root: "Lighting", maxDepth: 0, maxChildren: 1, client: "Solara#1" }));
  assert.equal(r.ok, true);
  const p = lastCall(s, "instance_tree").payload;
  assert.equal(p.depth, 0, "maxDepth mapped to canonical depth");
  assert.equal(p.maxDepth, undefined, "legacy/tool key stripped from payload");
  assert.equal(p.maxChildren, 1, "per-node maxChildren forwarded");
  assert.equal(r.effectiveDepth, 0, "effectiveDepth echoed");
  assert.equal(r.effectiveMaxChildren, 1, "effectiveMaxChildren echoed");
  assert.equal(r.effectiveRoot, "game.Lighting", "effectiveRoot surfaced");
  assert.equal(r.truncated, false);
});

// ---------------------------------------------------------------------------
// MB-07: snapshot_take root/path/bounds forwarded + cache + echo (MB-17 value)
// ---------------------------------------------------------------------------

test("MB-07: snapshot_take forwards root/maxDepth/maxChildren and echoes effective bounds", async (t) => {
  const s = await setup(t);
  const a = textOf(await s.handlers.get("snapshot_take")!({ root: "workspace", maxDepth: 1, maxChildren: 3, label: "first", client: "Solara#1" }));
  assert.equal(a.ok, true);
  const p = lastCall(s, "snapshot_take").payload;
  assert.equal(p.root, "workspace", "root forwarded");
  assert.equal(p.depth, 1, "maxDepth mapped to depth");
  assert.equal(p.maxChildren, 3, "maxChildren forwarded");
  assert.equal(p.maxDepth, undefined);
  assert.equal(a.effectiveRoot, "game.workspace");
  assert.equal(a.effectiveDepth, 1);
  assert.equal(a.effectiveMaxChildren, 3);
  assert.ok(a.value !== undefined, "MB-17: stable value envelope present");
  assert.deepEqual(unwrapDeep(a.value), unwrapDeep(a.snapshot));
  // Cache: same request args hit, different root does not.
  const b = textOf(await s.handlers.get("snapshot_take")!({ root: "workspace", maxDepth: 1, maxChildren: 3, label: "second", client: "Solara#1" }));
  assert.equal(b.cache, "hit");
  assert.equal(s.calls.filter((c) => c.kind === "snapshot_take").length, 1);
  await s.handlers.get("snapshot_take")!({ root: "Lighting", maxDepth: 1, maxChildren: 3, client: "Solara#1" });
  assert.equal(s.calls.filter((c) => c.kind === "snapshot_take").length, 2);
});

// ---------------------------------------------------------------------------
// MB-08: instance_search maxResults -> limit and {value,totalCount,truncated}
// ---------------------------------------------------------------------------

test("MB-08: instance_search honours maxResults and returns totals envelope", async (t) => {
  const s = await setup(t);
  const r = textOf(await s.handlers.get("instance_search")!({ query: "Pizza", maxResults: 5, client: "Solara#1" }));
  assert.equal(r.ok, true);
  assert.equal((r.value as unknown[]).length, 5, "capped at maxResults");
  assert.equal(r.totalCount, 20, "totalCount from loader");
  assert.equal(r.truncated, true, "truncated disclosed");
  const p = lastCall(s, "instance_search").payload;
  assert.equal(p.limit, 5, "maxResults mapped to loader limit");
  // legacy limit also honoured
  const legacy = textOf(await s.handlers.get("instance_search")!({ query: "Pizza", limit: 3, client: "Solara#1" }));
  assert.equal((legacy.value as unknown[]).length, 3);
  assert.equal(lastCall(s, "instance_search").payload.maxResults, 3);
});

// ---------------------------------------------------------------------------
// MB-09: registry_table limit/depth forwarded; truncated passes through
// ---------------------------------------------------------------------------

test("MB-09: registry_table forwards limit/depth and surfaces truncated/totalKeys", async (t) => {
  const s = await setup(t);
  const r = textOf(await s.handlers.get("registry_table")!({ index: "153", depth: 0, limit: 3, client: "Solara#1" }));
  assert.equal(r.ok, true);
  const p = lastCall(s, "registry_table").payload;
  assert.equal(p.limit, 3);
  assert.equal(p.depth, 0);
  const v = r.value as Record<string, unknown>;
  assert.equal((v.keys as unknown[]).length, 3);
  assert.equal(v.totalKeys, 6);
  assert.equal(v.truncated, true, "truncated true when limit < totalKeys");
});

// ---------------------------------------------------------------------------
// MB-11: console_read since: numeric seq + ISO string accepted; garbage typed
// ---------------------------------------------------------------------------

test("MB-11: console_read since numeric/ISO filtering and typed invalid_argument", async (t) => {
  const s = await setup(t);
  assert.ok(s.schemas.get("console_read") && "since" in (s.schemas.get("console_read") ?? {}));
  const all = textOf(await s.handlers.get("console_read")!({ client: "Solara#1" }));
  assert.equal((all.value as { entries: unknown[] }).entries.length, 6);
  const one = textOf(await s.handlers.get("console_read")!({ since: 1, client: "Solara#1" }));
  assert.equal(lastCall(s, "console_read").payload.since, 1);
  assert.deepEqual((one.value as { entries: Array<{ seq: number }> }).entries.map((e) => e.seq), [2, 3, 4, 5, 6]);
  const future = textOf(await s.handlers.get("console_read")!({ since: 999999, client: "Solara#1" }));
  assert.equal((future.value as { entries: unknown[] }).entries.length, 0);
  const iso = textOf(await s.handlers.get("console_read")!({ since: "2026-12-18T00:00:00Z", client: "Solara#1" }));
  assert.equal(lastCall(s, "console_read").payload.since, "2026-12-18T00:00:00Z", "ISO string reaches loader, not stripped");
  assert.deepEqual((iso.value as { entries: Array<{ seq: number }> }).entries.map((e) => e.seq), [3, 4, 5, 6], "ISO converted to seq cursor");
  const before = s.calls.length;
  for (const bad of ["not-a-date", "2026-12-18Tnotatime"]) {
    const r = await s.handlers.get("console_read")!({ since: bad, client: "Solara#1" });
    assert.equal(r.isError, true, `since=${String(bad)} rejected`);
    assert.equal(textOf(r).code, "invalid_argument");
  }
  assert.equal(s.calls.length, before, "invalid since never dispatches");
});

// ---------------------------------------------------------------------------
// MB-12: game_dump unknown include key -> typed invalid_argument, no dispatch
// ---------------------------------------------------------------------------

test("MB-12: game_dump unknown include key rejected typed before any dispatch", async (t) => {
  const s = await setup(t);
  const before = s.calls.length;
  const r = await s.handlers.get("game_dump")!({ placeId: 123, include: { bogus: true }, client: "Solara#1" });
  assert.equal(r.isError, true);
  const body = textOf(r);
  assert.equal(body.code, "invalid_argument");
  assert.match(String(body.error), /bogus/);
  assert.match(String(body.error), /harvest.*profile.*report.*coverage/);
  assert.equal(s.calls.length, before, "no job dispatched on invalid include");
  // schema must not strip unknown keys before the handler (passthrough object)
  const inc = (s.schemas.get("game_dump") ?? {}).include as { _def?: { unknownKeys?: string } } | undefined;
  assert.notEqual(inc?._def?.unknownKeys, "strip", "include schema uses passthrough so unknown keys reach handler");
});

// ---------------------------------------------------------------------------
// MB-13: uniform limit<=0 policy (typed invalid_argument, no clamping)
// ---------------------------------------------------------------------------

test("MB-13: limit 0 / negative rejected typed on every limit-taking tool", async (t) => {
  const s = await setup(t);
  const cases: Array<[string, Record<string, unknown>]> = [
    ["script_list", { limit: 0 }],
    ["script_list", { limit: -5 }],
    ["remote_list", { limit: 0 }],
    ["network_list", { limit: -1 }],
    ["script_search", { query: "x", limit: 0 }],
    ["scripts_search_corpus", { query: "x", limit: 0 }],
    ["tool_search", { query: "x", limit: 0 }],
    ["tool_search", { query: "x", limit: -2 }],
    ["instance_search", { query: "x", maxResults: 0 }],
    ["instance_find", { className: "Part", limit: 0 }],
    ["registry_table", { index: "1", limit: 0 }],
    ["console_read", { limit: 0 }],
    ["remote_events", { limit: -1 }],
    ["connections_of", { path: "x", limit: 0 }],
  ];
  const before = s.calls.length;
  for (const [tool, args] of cases) {
    const r = await s.handlers.get(tool)!({ ...args, client: "Solara#1" });
    assert.equal(r.isError, true, `${tool} ${JSON.stringify(args)}`);
    assert.equal(textOf(r).code, "invalid_argument", `${tool} ${JSON.stringify(args)} code`);
  }
  assert.equal(s.calls.length, before, "no dispatch on invalid limit");
  // tool_search default with no limit still works and reports totals
  const ok = textOf(await s.handlers.get("tool_search")!({ query: "script" }));
  assert.equal(ok.ok, true);
  assert.equal(typeof ok.totalCount, "number");
  assert.equal(typeof ok.truncated, "boolean");
});

// ---------------------------------------------------------------------------
// MB-14: unknown fields named in caveats/unknownFields
// ---------------------------------------------------------------------------

test("MB-14: unknown projection fields are disclosed (caveat + unknownFields)", async (t) => {
  const s = await setup(t);
  const r = textOf(await s.handlers.get("script_list")!({ fields: ["nope", "name"], limit: 2, client: "Solara#1" }));
  assert.deepEqual(unwrapDeep(r.value), [{ name: "Pathfinder" }, { name: "DialogService" }]);
  assert.deepEqual(r.unknownFields, ["nope"]);
  assert.ok(Array.isArray(r.caveats) && (r.caveats as string[]).some((c) => /nope/.test(c)), "caveat names dropped field");
  // Known-only fields emit no caveat.
  const ok = textOf(await s.handlers.get("script_list")!({ fields: ["name"], limit: 2, client: "Solara#1" }));
  assert.equal(ok.unknownFields, undefined);
  assert.equal(ok.caveats, undefined);
});

// ---------------------------------------------------------------------------
// MB-15: roblox_servers effective-limit echo
// ---------------------------------------------------------------------------

test("MB-15: roblox_servers echoes limitRequested/effectiveLimit/limitClamped/limitDefaulted", async (t) => {
  const s = await setup(t);
  const clamped = textOf(await s.handlers.get("roblox_servers")!({ placeId: 123, limit: 5 }));
  assert.equal(clamped.ok, true);
  assert.equal(clamped.limitRequested, 5);
  assert.equal(clamped.effectiveLimit, 10);
  assert.equal(clamped.limitClamped, true);
  assert.equal(clamped.limitDefaulted, false);
  assert.equal((clamped.servers as unknown[]).length, 1);
  const def = textOf(await s.handlers.get("roblox_servers")!({ placeId: 123 }));
  assert.equal(def.limitRequested, null);
  assert.equal(def.effectiveLimit, 10);
  assert.equal(def.limitDefaulted, true);
  assert.equal(def.limitClamped, false);
});

// ---------------------------------------------------------------------------
// MB-17: world_to_screen stable value envelope (flat keys preserved)
// ---------------------------------------------------------------------------

test("MB-17: world_to_screen returns under value while keeping flat keys", async (t) => {
  const s = await setup(t);
  const camera = { __type: "CFrame", components: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] };
  const r = textOf(await s.handlers.get("world_to_screen")!({ position: [0, 0, -10], camera, viewport: { w: 800, h: 600 }, fovY: 90 }));
  assert.equal(r.ok, true);
  assert.equal(r.x, 400); assert.equal(r.y, 300);
  const v = r.value as Record<string, unknown>;
  assert.ok(v && typeof v === "object");
  assert.equal(v.x, 400); assert.equal(v.y, 300);
  assert.equal(v.behind, false);
  assert.equal(v.cameraSource, "arg");
});

// ---------------------------------------------------------------------------
// MB-28: maxChars truncates on item boundary / marker, never mid-token
// ---------------------------------------------------------------------------

test("MB-28: maxChars keeps value valid JSON on item boundary; summaryOnly marker", () => {
  const items = [
    { name: "Alpha", remotePath: "game.ReplicatedStorage.Alpha", class: "RemoteEvent" },
    { name: "Beta", remotePath: "game.ReplicatedStorage.Beta", class: "RemoteEvent" },
    { name: "Gamma", remotePath: "game.ReplicatedStorage.Gamma", class: "RemoteEvent" },
  ];
  for (const limit of [5, 20, 40, 80, 120]) {
    const p = applyListProjection({ items, total: 3 }, { maxChars: limit });
    const parsed = JSON.parse(JSON.stringify(p.value));
    assert.ok(Array.isArray(parsed), `maxChars=${limit}: value parses to a JSON array`);
    assert.ok(JSON.stringify(p.value).length <= Math.max(2, limit), `maxChars=${limit}: within budget (${JSON.stringify(p.value).length})`);
  }
  const small = applyListProjection({ items, total: 3 }, { maxChars: 40 });
  assert.equal(small.truncated, true);
  assert.equal(small.totalCount, 3);
  assert.ok(Array.isArray(small.value));
  const full = applyListProjection({ items, total: 3 }, { maxChars: 5000 });
  assert.deepEqual(full.value, items);
  assert.equal(full.truncated, false);
  const sum = applyListProjection({ items, total: 3 }, { summaryOnly: true, maxChars: 20 });
  assert.equal(sum.truncated, true);
  assert.deepEqual(JSON.parse(JSON.stringify(sum.value)), { truncated: true });
});

test("MB-28: remote_list maxChars output is parsable JSON (tool path)", async (t) => {
  const s = await setup(t);
  const r = textOf(await s.handlers.get("remote_list")!({ filter: "game", maxChars: 80, client: "Solara#1" }));
  assert.equal(r.truncated, true);
  assert.equal(r.totalCount, 3);
  assert.ok(JSON.stringify(r.value).length <= 80);
  const parsed = JSON.parse(JSON.stringify(r.value));
  assert.ok(Array.isArray(parsed));
});

// ---------------------------------------------------------------------------
// MB-36: instance_find cursor normalized + passed through
// ---------------------------------------------------------------------------

test("MB-36: instance_find forwards normalized cursor and rejects malformed", async (t) => {
  const s = await setup(t);
  const r = textOf(await s.handlers.get("instance_find")!({ className: "Part", limit: 10, cursor: 25, client: "Solara#1" }));
  assert.equal(r.ok, true);
  const p = lastCall(s, "instance_find").payload;
  assert.equal(p.cursor, "25", "numeric cursor normalized to offset string");
  assert.equal(p.limit, 10);
  const before = s.calls.length;
  const bad = await s.handlers.get("instance_find")!({ className: "Part", cursor: "not-a-cursor", client: "Solara#1" });
  assert.equal(bad.isError, true);
  assert.equal(textOf(bad).code, "invalid_argument");
  assert.equal(s.calls.length, before);
});
