// Regression tests for the remaining live-test gaps on the tools modules:
//   MB-17 snapshot stable {ok,value,shapeVersion} + console_read entry alignment
//   MB-20 game_brief real place-title resolution via robloxWeb placeInfo
//   MB-29 scripts_harvest paged decompile chunks + per-script source stats
//   Wish 11 remote_template per-call depth/maxArgs controls
// Loads src/tools.ts directly (resolve shim maps ./x.js -> ./x.ts) so the
// working tree is tested without rebuilding dist:
//   node --experimental-strip-types --test test/livebug-gapfix.test.ts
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
const tplMod = (await import(pathToFileURL(path.join(ROOT, "src", "analyze", "remoteTemplate.ts")).href)) as {
  buildRemoteTemplates: (events: unknown, options?: Record<string, unknown>) => Array<Record<string, unknown>>;
  resolveTemplateOptions: (options?: unknown) => Record<string, unknown>;
  renderArgsLuau: (args: unknown, maxLength?: number, maxDepth?: number) => string;
  MAX_ARGS_LUAU: number;
  MAX_TABLE_DEPTH: number;
  MAX_DEPTH_LIMIT: number;
  MAX_ARGS_LUAU_LIMIT: number;
};

delete process.env.ROBLOX_MCP_TOKEN;

interface Call { kind: string; payload: Record<string, unknown>; third?: unknown }
interface ToolResultLike { content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError?: boolean }
type Handler = (args: Record<string, unknown>) => Promise<ToolResultLike>;

const CLIENTS = [
  { clientKey: "Solara#1", baseClientKey: "Solara", executor: "Solara", state: "connected", ready: true, connected: true, active: true, selected: false },
];

const TREE_A = { name: "game", path: "game", children: [{ name: "Part", class: "Part" }], nodeCount: 1, truncated: false };

interface SetupOpts {
  consoleEntries?: Array<Record<string, unknown>>;
  placeInfo?: (placeId: number) => Promise<unknown>;
  decompile?: (path: string, payload: Record<string, unknown>) => unknown;
  scripts?: Array<{ path: string; name?: string; className?: string }>;
  profileStore?: unknown;
  recentLogs?: Array<Record<string, unknown>>;
  shadowEvents?: Array<Record<string, unknown>>;
}

async function setup(t: { after: (fn: () => Promise<void>) => void }, opts: SetupOpts = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "rblx-gapfix-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const calls: Call[] = [];
  const corpusStore = new Map<string, string>();
  const consoleEntries = opts.consoleEntries ?? [
    { seq: 1, level: "log", message: "hello", time: "2026-12-18T18:30:00Z" },
    { seq: 2, level: "warn", message: "careful", time: "2026-12-18T18:31:00Z", jobId: "job_1" },
  ];
  const recentLogs = opts.recentLogs ?? [{ level: "info", message: "bridge ready", at: "2026-12-18T18:00:00.000Z" }];

  const caps = {
    executor: "fake-executor", scannedAt: "2026-12-18T00:00:00.000Z",
    present: { decompile: "function" },
    missing: [],
  };

  const bridge = {
    async submitJob(kind: string, payload: Record<string, unknown> = {}, third?: unknown) {
      calls.push({ kind, payload, third });
      if (kind === "console_read") {
        const since = typeof payload.since === "number" ? payload.since : typeof payload.since === "string" && /^\d+$/.test(payload.since) ? Number(payload.since) : 0;
        const entries = consoleEntries.filter((e) => Number(e.seq) > since);
        return { ok: true, value: { entries, count: entries.length, since, nextSeq: entries.length + 1 } };
      }
      if (kind === "snapshot_take") {
        return { ok: true, value: TREE_A };
      }
      if (kind === "script_list") {
        return { ok: true, value: { scripts: opts.scripts ?? [], total: (opts.scripts ?? []).length, truncated: false } };
      }
      if (kind === "script_decompile") {
        const target = String(payload.target ?? payload.path ?? "");
        if (opts.decompile) return opts.decompile(target, payload);
        return { ok: true, value: { source: 'print("ok")', totalLength: 11, truncated: false, offset: typeof payload.offset === "number" ? payload.offset : 0, nextOffset: 11 } };
      }
      return { ok: true, value: { kind } };
    },
    getCapabilities() { return caps; },
    setCapabilities(r: unknown) { return r; },
    clientStatus() { return { clientKey: "Solara#1", executor: "fake-executor", connected: true, clients: CLIENTS }; },
    listClients() { return CLIENTS; },
    getLogs() { return recentLogs; },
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

  const corpus = {
    async put(placeId: string, scriptPath: string, source: string) { corpusStore.set(`${placeId}:${scriptPath}`, source); },
    async list() { return [...corpusStore.keys()]; },
    async get(placeId: string, scriptPath: string) { return corpusStore.get(`${placeId}:${scriptPath}`) ?? ""; },
    async search() { return []; },
  };

  const library = new ScriptLibrary({ bridge: bridge as never, storeDir: dir, env: {} });
  const cache = new ResultCache<unknown>();
  const profileStore = (opts.profileStore ?? new GameProfileStore({ dir: path.join(dir, "profiles") })) as {
    get?: (id: string | number) => Promise<unknown>;
    list?: () => Promise<unknown>;
    listHistory?: (id: string | number) => Promise<unknown>;
    ingest?: (id: string | number, input: unknown) => Promise<unknown>;
  };
  const exportsVfs = new VirtualFS(path.join(dir, "exports-root"));
  const shadowEvents = opts.shadowEvents ?? [];
  const shadowStore = {
    query(filter?: { limit?: number }) {
      const lim = filter && typeof filter.limit === "number" ? filter.limit : shadowEvents.length;
      return shadowEvents.slice(0, Math.max(0, lim));
    },
    stats() { return { count: shadowEvents.length }; },
  };

  registerTools(fakeServer as unknown as never, bridge as unknown as never, {
    platform: "win32",
    library: library as never,
    cache: cache as never,
    gameProfileStore: profileStore as never,
    remoteShadowStore: shadowStore as never,
    corpus: corpus as never,
    exportsVfs: exportsVfs as never,
    web: {
      placeInfo: opts.placeInfo ?? (async () => ({})),
      servers: async () => [], serversPage: async () => ({}), searchGames: async () => [],
      pickServer: async () => ({}), getCharts: async () => [],
      assetInfo: async (assetId: number) => ({ assetId, name: "Fake Asset", type: "Asset" }),
    } as never,
  });
  return { calls, handlers, schemas, corpusStore };
}

function textOf(result: ToolResultLike, idx = 0): Record<string, unknown> {
  return JSON.parse(result.content[idx]?.text ?? "{}") as Record<string, unknown>;
}

/** Strip MB-16 untrusted envelopes so tests can compare raw game values. */
function unwrapDeep(v: unknown): unknown {
  if (v !== null && typeof v === "object" && (v as Record<string, unknown>).trusted === false && "data" in (v as Record<string, unknown>)) {
    return unwrapDeep((v as Record<string, unknown>).data);
  }
  if (Array.isArray(v)) return v.map(unwrapDeep);
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = unwrapDeep(val);
    return out;
  }
  return v;
}

// ---------------------------------------------------------------------------
// MB-17: snapshot stable {ok,value,shapeVersion} + console_read entry alignment
// ---------------------------------------------------------------------------

test("MB-17: snapshot_take and snapshot_diff expose stable {ok,value,shapeVersion} alongside flat fields", async (t) => {
  const s = await setup(t);
  const take = textOf(await s.handlers.get("snapshot_take")!({ root: "game", client: "Solara#1" }));
  assert.equal(take.ok, true);
  assert.equal(take.shapeVersion, 1);
  assert.ok(take.value && typeof take.value === "object", "stable value wrapper present");
  assert.deepEqual(unwrapDeep(take.value), take.snapshot, "value mirrors flat snapshot (envelopes unwrapped)");
  assert.ok(typeof take.snapshotId === "string" && take.snapshotId.startsWith("snap_"));
  const idA = take.snapshotId as string;

  // Cache hit keeps the same stable wrapper + shapeVersion.
  const hit = textOf(await s.handlers.get("snapshot_take")!({ root: "game", label: "again", client: "Solara#1" }));
  assert.equal(hit.cache, "hit");
  assert.equal(hit.shapeVersion, 1);
  assert.deepEqual(unwrapDeep(hit.value), hit.snapshot);

  const takeB = textOf(await s.handlers.get("snapshot_take")!({ root: "other", client: "Solara#1" }));
  const diff = textOf(await s.handlers.get("snapshot_diff")!({ idA, idB: takeB.snapshotId }));
  assert.equal(diff.ok, true);
  assert.equal(diff.shapeVersion, 1);
  const value = diff.value as Record<string, unknown>;
  assert.equal(value.fromId, idA);
  assert.equal(value.toId, takeB.snapshotId);
  assert.equal(value.changeCount, diff.changeCount);
  assert.deepEqual(value.changes, diff.changes, "value mirrors flat changes for backward compatibility");
});

test("MB-17: console_read entries align with executor_status.recentLogs fields without dropping existing fields", async (t) => {
  const s = await setup(t);
  const read = textOf(await s.handlers.get("console_read")!({ client: "Solara#1" }));
  assert.equal(read.ok, true);
  assert.equal(read.shapeVersion, 1);
  assert.deepEqual(read.entryFields, ["seq", "level", "message", "at"]);
  const entries = (unwrapDeep(read.value) as { entries: Array<Record<string, unknown>> }).entries;
  assert.equal(entries.length, 2);
  const first = entries[0];
  assert.equal(typeof first.seq, "number");
  assert.equal(typeof first.level, "string");
  assert.equal(typeof first.message, "string");
  assert.equal(typeof first.at, "string", "at alias present");
  assert.equal(typeof first.time, "string", "original time field kept");
  assert.equal(first.at, first.time, "at mirrors loader ISO time");
  assert.equal(first.at, "2026-12-18T18:30:00Z");
  const second = entries[1];
  assert.equal(second.jobId, "job_1", "original loader fields preserved");
  assert.equal(second.at, "2026-12-18T18:31:00Z");

  // executor_status.recentLogs keeps the shared level/message/at shape.
  const status = textOf(await s.handlers.get("executor_status")!({}));
  const logs = status.recentLogs as Array<Record<string, unknown>>;
  assert.equal(logs[0].level, "info");
  assert.equal(logs[0].message, "bridge ready");
  assert.equal(logs[0].at, "2026-12-18T18:00:00.000Z");
  for (const key of ["level", "message", "at"]) {
    assert.ok(key in first && key in logs[0], `shared recentLogs field ${key} exists on both shapes`);
  }
});

// ---------------------------------------------------------------------------
// MB-20: game_brief resolves the real place title via robloxWeb placeInfo
// ---------------------------------------------------------------------------

function fakeProfileStore() {
  const profile = {
    placeId: "123",
    meta: { placeName: "Stored Game Name" },
    inventories: {
      scripts: ["game.A"], remotes: ["BuyItem"], urls: [], services: [], tags: [], gui: [], modules: [],
      constants: { strings: [], numbers: [] },
    },
  };
  return {
    async get(placeId: string | number) { return String(placeId) === "123" ? profile : null; },
    async list() { return [profile]; },
    async listHistory() { return []; },
  };
}

test("MB-20: game_brief resolves real place title from placeInfo when placeId supplied", async (t) => {
  const lookups: number[] = [];
  const s = await setup(t, {
    profileStore: fakeProfileStore(),
    placeInfo: async (placeId) => {
      lookups.push(placeId);
      return { placeId, universeId: 77, name: "🍕Work at a Pizza Place", playing: 1200, visits: 99 };
    },
  });
  const r = textOf(await s.handlers.get("game_brief")!({ placeId: 123 }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(lookups, [123], "placeInfo called with the numeric placeId");
  const brief = r.brief as Record<string, unknown>;
  assert.equal(brief.title, "🍕Work at a Pizza Place", "real resolved title, not the stored placeholder");
  assert.equal(r.placeTitle, "🍕Work at a Pizza Place");
  assert.equal(r.placeTitleSource, "roblox_place_info");
  const lookup = r.placeLookup as Record<string, unknown>;
  assert.equal(lookup.ok, true);
  assert.equal(lookup.name, "🍕Work at a Pizza Place");
  assert.equal("code" in r, false, "success path carries no place_lookup_failed code");
  assert.equal((r.caveats as string[]).some((c) => c.includes("place_lookup_failed")), false);

  // String placeId is accepted and normalized to the same numeric lookup.
  const str = textOf(await s.handlers.get("game_brief")!({ placeId: "123" }));
  assert.equal(str.ok, true);
  assert.deepEqual(lookups, [123, 123]);
  assert.equal((str.brief as Record<string, unknown>).title, "🍕Work at a Pizza Place");
});

test("MB-20: game_brief place lookup failure returns typed place_lookup_failed fallback with stored name + caveat", async (t) => {
  const s = await setup(t, {
    profileStore: fakeProfileStore(),
    placeInfo: async () => { throw new Error("roblox web 503 service unavailable"); },
  });
  const r = textOf(await s.handlers.get("game_brief")!({ placeId: 123 }));
  assert.equal(r.ok, true, "brief still returns over stored data");
  assert.equal(r.code, "place_lookup_failed");
  const lookup = r.placeLookup as Record<string, unknown>;
  assert.equal(lookup.ok, false);
  assert.equal(lookup.code, "place_lookup_failed");
  assert.match(String(lookup.error), /503/);
  const brief = r.brief as Record<string, unknown>;
  assert.equal(brief.title, "Stored Game Name", "falls back to the stored profile name");
  assert.equal(r.placeTitle, "Stored Game Name");
  assert.equal(r.placeTitleSource, "stored_profile");
  const caveats = r.caveats as string[];
  assert.ok(caveats.some((c) => c.includes("place_lookup_failed") && c.includes("Stored Game Name")), JSON.stringify(caveats));
  assert.equal(JSON.stringify(r).includes("Place 123"), false, "never fabricates a Place <id> title");

  // No stored profile name either: title stays explicitly unresolved, never "Place 456".
  const empty = await setup(t, {
    profileStore: { async get() { return null; }, async list() { return []; }, async listHistory() { return []; } },
    placeInfo: async () => ({}),
  });
  const f = textOf(await empty.handlers.get("game_brief")!({ placeId: 456 }));
  assert.equal(f.ok, true);
  assert.equal(f.code, "place_lookup_failed", "empty place-info response is a typed lookup failure");
  assert.equal((f.brief as Record<string, unknown>).title, "Unknown place");
  assert.equal(JSON.stringify(f).includes("Place 456"), false, "no fabricated fallback title");
  assert.ok((f.caveats as string[]).some((c) => c.includes("place_lookup_failed")));
});

// ---------------------------------------------------------------------------
// MB-29: scripts_harvest pages decompile chunks + per-script source stats
// ---------------------------------------------------------------------------

test("MB-29: scripts_harvest pages decompile chunks, stores paged source, and flags prefix-only scripts with a corpus caveat", async (t) => {
  const chunk2 = "B".repeat(6983) + "-- FindMeAtChunk2"; // 7000 chars, marker past offset 8000
  const offsets: Record<string, number[]> = {};
  const s = await setup(t, {
    scripts: [
      { path: "game.Workspace.Big" },
      { path: "game.Workspace.Huge" },
      { path: "game.Workspace.Small" },
    ],
    decompile: (scriptPath, payload) => {
      const off = typeof payload.offset === "number" ? payload.offset : 0;
      (offsets[scriptPath] ??= []).push(off);
      if (scriptPath === "game.Workspace.Big") {
        if (off === 0) return { ok: true, value: { source: "A".repeat(8000), totalLength: 15000, truncated: true, offset: 0, nextOffset: 8000 } };
        if (off === 8000) return { ok: true, value: { source: chunk2, totalLength: 15000, truncated: false, offset: 8000, nextOffset: 15000 } };
        return { ok: false, error: `unexpected offset ${off}` };
      }
      if (scriptPath === "game.Workspace.Huge") {
        // Truncated with a stuck/non-advancing cursor: must not loop forever;
        // stored source is a prefix and flagged as such.
        return { ok: true, value: { source: "prefix", totalLength: 50000, truncated: true, offset: 0, nextOffset: 0 } };
      }
      return { ok: true, value: { source: "print(1)", totalLength: 8, truncated: false, offset: 0, nextOffset: 8 } };
    },
  });

  const r = textOf(await s.handlers.get("scripts_harvest")!({ placeId: 123, concurrency: 1 }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.corpusTruncated, true);
  assert.deepEqual([...(r.truncatedScripts as string[])].sort(), ["game.Workspace.Huge"]);

  // Chunk paging: Big was fetched at offset 0 then nextOffset 8000; Huge only once (stuck cursor breaks).
  assert.deepEqual(offsets["game.Workspace.Big"], [0, 8000]);
  assert.deepEqual(offsets["game.Workspace.Huge"], [0]);
  assert.deepEqual(offsets["game.Workspace.Small"], [0]);
  const decCall = s.calls.find((c) => c.kind === "script_decompile")!;
  assert.equal(typeof decCall.payload.offset, "number", "decompile payload carries offset");
  assert.ok(typeof decCall.payload.limit === "number" && (decCall.payload.limit as number) > 8000, "large chunk limit requested");

  const results = r.results as Array<Record<string, unknown>>;
  const byPath = new Map(results.map((x) => [String(x.path), x]));
  const big = byPath.get("game.Workspace.Big")!;
  assert.equal(big.status, "ok");
  assert.equal(big.pages, 2);
  assert.equal(big.sourceChars, 15000);
  assert.equal(big.totalLength, 15000);
  assert.equal(big.truncated, false);
  const huge = byPath.get("game.Workspace.Huge")!;
  assert.equal(huge.status, "ok");
  assert.equal(huge.pages, 1);
  assert.equal(huge.sourceChars, 6);
  assert.equal(huge.totalLength, 50000);
  assert.equal(huge.truncated, true);
  const small = byPath.get("game.Workspace.Small")!;
  assert.equal(small.sourceChars, 8);
  assert.equal(small.totalLength, 8);
  assert.equal(small.truncated, false);

  // Corpus now holds the full paged source for Big (text past the old 8000-char prefix is searchable).
  const storedBig = s.corpusStore.get("123:game.Workspace.Big") ?? "";
  assert.equal(storedBig.length, 15000);
  assert.equal(storedBig, "A".repeat(8000) + chunk2);
  assert.ok(storedBig.includes("FindMeAtChunk2"), "second-chunk content stored in corpus");
  assert.equal(s.corpusStore.get("123:game.Workspace.Huge"), "prefix");

  const caveats = r.caveats as string[];
  assert.ok(caveats.some((c) => c.startsWith("corpus:") && c.includes("game.Workspace.Huge") && c.includes("prefix")), JSON.stringify(caveats));

  // Clean run (no truncated scripts): no corpus caveat, truncatedScripts absent.
  const clean = await setup(t, { scripts: [{ path: "game.Workspace.Small" }] });
  const cr = textOf(await clean.handlers.get("scripts_harvest")!({ placeId: 123 }));
  assert.equal(cr.ok, true);
  assert.deepEqual(cr.caveats, []);
  assert.equal("corpusTruncated" in cr, false);
  assert.equal("truncatedScripts" in cr, false);
  const cleanRes = (cr.results as Array<Record<string, unknown>>)[0];
  assert.equal(cleanRes.sourceChars, 11, "default stub source 'print(\"ok\")' is 11 chars");
  assert.equal(cleanRes.totalLength, 11);
  assert.equal(cleanRes.pages, 1);
  assert.equal(cleanRes.truncated, false);
});

// ---------------------------------------------------------------------------
// Wish 11: remote_template per-call depth/maxArgs controls
// ---------------------------------------------------------------------------

test("Wish 11: buildRemoteTemplates honours per-call depth/maxArgs; defaults unchanged; options clamp", () => {
  const nested = { a: { b: { c: 1 } } };
  const longStr = "x".repeat(600);
  const events = [{ t: 1, remote: "ReplicatedStorage.R", method: "FireServer", args: [nested, longStr] }];

  // Defaults unchanged: depth 2, maxArgs MAX_ARGS_LUAU (400).
  assert.equal(tplMod.MAX_ARGS_LUAU, 400);
  assert.equal(tplMod.MAX_TABLE_DEPTH, 2);
  assert.equal(tplMod.MAX_DEPTH_LIMIT, 8);
  assert.equal(tplMod.MAX_ARGS_LUAU_LIMIT, 8000);
  const def = tplMod.buildRemoteTemplates(events)[0];
  assert.equal(String(def.argsLuau).length, 400);
  assert.ok(String(def.argsLuau).startsWith('{ a = { b = nil } }, "xxx'), String(def.argsLuau));
  assert.ok(String(def.argsLuau).endsWith("..."));
  assert.equal(def.fireCode, `R:FireServer(${def.argsLuau})`);

  // depth: 0 collapses every table arg to nil; primitives still render.
  const d0 = tplMod.buildRemoteTemplates(events, { depth: 0 })[0];
  assert.ok(String(d0.argsLuau).startsWith("nil, "), String(d0.argsLuau));
  assert.equal(tplMod.renderArgsLuau([nested], 400, 0), "nil");
  assert.equal(tplMod.renderArgsLuau(["solo"], 400, 0), '"solo"');

  // depth: 3 + maxArgs: 1000 render the full nested table and the long string.
  const wide = tplMod.buildRemoteTemplates(events, { depth: 3, maxArgs: 1000 })[0];
  const full = `{ a = { b = { c = 1 } } }, "${longStr}"`;
  assert.equal(wide.argsLuau, full);
  assert.equal(wide.fireCode, `R:FireServer(${full})`);
  assert.equal(tplMod.renderArgsLuau([nested], 400, 3), "{ a = { b = { c = 1 } } }");

  // Deep chain: depth 99 clamps to 8 levels; l8's table collapses to nil.
  let chain: unknown = 1;
  for (let i = 9; i >= 1; i--) chain = { [`l${i}`]: chain };
  const clamped = tplMod.buildRemoteTemplates([{ t: 1, remote: "ReplicatedStorage.D", method: "FireServer", args: [chain] }], { depth: 99, maxArgs: 999999 })[0];
  assert.equal(clamped.argsLuau, "{ l1 = { l2 = { l3 = { l4 = { l5 = { l6 = { l7 = { l8 = nil } } } } } } } }");

  // resolveTemplateOptions: defaults, explicit, clamped, garbage.
  assert.deepEqual(tplMod.resolveTemplateOptions(), {
    depth: 2, maxArgs: 400, depthRequested: null, maxArgsRequested: null,
    depthClamped: false, maxArgsClamped: false, depthDefaulted: true, maxArgsDefaulted: true,
  });
  assert.deepEqual(tplMod.resolveTemplateOptions({ depth: 3, maxArgs: 1000 }), {
    depth: 3, maxArgs: 1000, depthRequested: 3, maxArgsRequested: 1000,
    depthClamped: false, maxArgsClamped: false, depthDefaulted: false, maxArgsDefaulted: false,
  });
  assert.deepEqual(tplMod.resolveTemplateOptions({ depth: 99, maxArgs: 999999 }), {
    depth: 8, maxArgs: 8000, depthRequested: 99, maxArgsRequested: 999999,
    depthClamped: true, maxArgsClamped: true, depthDefaulted: false, maxArgsDefaulted: false,
  });
  assert.deepEqual(tplMod.resolveTemplateOptions({ depth: -3, maxArgs: 0 }), {
    depth: 0, maxArgs: 1, depthRequested: -3, maxArgsRequested: 0,
    depthClamped: true, maxArgsClamped: true, depthDefaulted: false, maxArgsDefaulted: false,
  });
  for (const junk of [undefined, null, "nope", 42, [], { depth: "3", maxArgs: NaN }, { depth: undefined, maxArgs: null }]) {
    const eff = tplMod.resolveTemplateOptions(junk);
    assert.equal(eff.depth, 2);
    assert.equal(eff.maxArgs, 400);
    assert.equal(eff.depthDefaulted, true);
    assert.equal(eff.maxArgsDefaulted, true);
  }
});

test("Wish 11: remote_template tool accepts depth/maxArgs per call, echoes effective values, validates typed", async (t) => {
  const longStr = "y".repeat(600);
  const s = await setup(t, {
    shadowEvents: [
      { remotePath: "game.ReplicatedStorage.Ping", remoteClass: "RemoteEvent", direction: "in", args: [{ a: { b: { c: 1 } } }, longStr], gameTime: 1.5 },
      { remotePath: "game.ReplicatedStorage.Shop", remoteClass: "RemoteFunction", direction: "in", args: [42], gameTime: 2.5 },
    ],
  });
  const schema = s.schemas.get("remote_template")!;
  assert.ok("depth" in schema && "maxArgs" in schema, "schema exposes depth/maxArgs");

  // Defaults unchanged + echoed.
  const def = textOf(await s.handlers.get("remote_template")!({}));
  assert.equal(def.ok, true, JSON.stringify(def));
  assert.equal(def.effectiveDepth, 2);
  assert.equal(def.effectiveMaxArgs, 400);
  assert.equal(def.depthRequested, null);
  assert.equal(def.depthDefaulted, true);
  assert.equal(def.depthClamped, false);
  assert.equal(def.maxArgsDefaulted, true);
  assert.equal(def.maxArgsClamped, false);
  const defTpls = def.templates as Array<Record<string, unknown>>;
  assert.equal(defTpls.length, 2);
  const ping = defTpls.find((x) => x.remote === "game.ReplicatedStorage.Ping")!;
  assert.ok(String(ping.argsLuau).startsWith('{ a = { b = nil } }, "yyy'), String(ping.argsLuau));
  assert.equal(String(ping.argsLuau).length, 400);

  // Per-call override changes the rendered output for this call.
  const wide = textOf(await s.handlers.get("remote_template")!({ remote: "Ping", depth: 3, maxArgs: 1000 }));
  assert.equal(wide.ok, true, JSON.stringify(wide));
  assert.equal(wide.effectiveDepth, 3);
  assert.equal(wide.effectiveMaxArgs, 1000);
  assert.equal(wide.depthRequested, 3);
  assert.equal(wide.depthClamped, false);
  assert.equal(wide.maxArgsRequested, 1000);
  assert.equal(wide.maxArgsClamped, false);
  const tpl = wide.template as Record<string, unknown>;
  const full = `{ a = { b = { c = 1 } } }, "${longStr}"`;
  assert.equal(tpl.argsLuau, full);
  assert.equal(tpl.fireCode, `Ping:FireServer(${full})`);

  // The override is per call: next call without args is back to defaults.
  const back = textOf(await s.handlers.get("remote_template")!({ remote: "Ping" }));
  assert.equal(back.effectiveDepth, 2);
  assert.equal(back.effectiveMaxArgs, 400);
  assert.equal(String((back.template as Record<string, unknown>).argsLuau).length, 400);

  // Out-of-range requests are clamped and the effective caps echoed.
  const clamped = textOf(await s.handlers.get("remote_template")!({ depth: 99, maxArgs: 999999 }));
  assert.equal(clamped.ok, true, JSON.stringify(clamped));
  assert.equal(clamped.effectiveDepth, 8);
  assert.equal(clamped.depthRequested, 99);
  assert.equal(clamped.depthClamped, true);
  assert.equal(clamped.effectiveMaxArgs, 8000);
  assert.equal(clamped.maxArgsClamped, true);

  // Not-found and no-traffic paths also echo the effective controls.
  const miss = textOf(await s.handlers.get("remote_template")!({ remote: "NoSuch", depth: 1 }));
  assert.equal(miss.ok, false);
  assert.equal(miss.code, "template_not_found");
  assert.equal(miss.effectiveDepth, 1);
  assert.equal(miss.depthRequested, 1);
  assert.equal(miss.effectiveMaxArgs, 400);
  const empty = await setup(t);
  const none = textOf(await empty.handlers.get("remote_template")!({ depth: 4, maxArgs: 500 }));
  assert.equal(none.ok, false);
  assert.equal(none.code, "no_traffic");
  assert.equal(none.effectiveDepth, 4);
  assert.equal(none.effectiveMaxArgs, 500);

  // Invalid depth/maxArgs fail typed before any build.
  for (const bad of [{ depth: -1 }, { depth: 1.5 }, { depth: "3" }, { maxArgs: 0 }, { maxArgs: 2.5 }, { maxArgs: "100" }, { maxArgs: -5 }]) {
    const r = await s.handlers.get("remote_template")!(bad as Record<string, unknown>);
    const body = textOf(r);
    assert.equal(r.isError, true, JSON.stringify(bad));
    assert.equal(body.ok, false, JSON.stringify(bad));
    assert.equal(body.code, "invalid_argument", `${JSON.stringify(bad)} -> ${JSON.stringify(body)}`);
    assert.ok(String(body.error).includes("remote_template:"), JSON.stringify(body));
  }
});
