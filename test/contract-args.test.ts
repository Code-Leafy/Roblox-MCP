// Contract tests: tools.ts arg shapes vs roblox/loader.lua HANDLERS payloads.
// Fake bridge/server in the pattern of tools-wiring.test.ts; real
// RemoteShadowStore + ResultCache from dist. Run after `npm run build`:
//   node --experimental-strip-types --test test/contract-args.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { registerTools, preflightScan, PREFLIGHT_PATTERNS } from "../dist/tools.js";
import { TOOL_REQUIREMENTS } from "../dist/probe/requirements.js";
import { ResultCache } from "../dist/perf/cache.js";
import { RemoteShadowStore } from "../dist/multi/remoteShadow.js";
// MB-16: game-derived string leaves are deep-wrapped in envelopes.
import { unwrapDeep } from "../dist/security/envelope.js";

delete process.env.ROBLOX_MCP_TOKEN;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

interface Call { kind: string; payload: unknown; third: unknown }
interface ToolResultLike { content: { type: string; text?: string }[]; isError?: boolean }
type Handler = (args: Record<string, unknown>) => Promise<ToolResultLike>;

const CLIENTS = [
  { clientKey: "Solara#1", baseClientKey: "Solara", executor: "Solara", state: "connected", ready: true, connected: true, active: true, selected: false },
  { clientKey: "Frost#1", baseClientKey: "Frost", executor: "Frost", state: "connected", ready: true, connected: true, active: false, selected: false },
];

function setup() {
  const calls: Call[] = [];
  const watcherSpecs: Record<string, unknown>[] = [];
  const jobStarts: Array<{ kind: string; payload: unknown; opts: unknown }> = [];
  const bridge = {
    calls,
    async submitJob(kind: string, payload: unknown = {}, third?: unknown) {
      calls.push({ kind, payload, third });
      const ck = (third !== null && typeof third === "object") ? (third as { clientKey?: string }).clientKey : undefined;
      const p = (payload ?? {}) as Record<string, unknown>;
      if (kind === "shadow_events") {
        const since = typeof p.sinceSeq === "number" ? p.sinceSeq : 0;
        const seq = since + 1;
        return { ok: true, value: { events: [{ seq, remotePath: "game.ReplicatedStorage.Ping", remoteClass: "RemoteEvent", direction: "in", args: ["hello"], gameTime: 1.5, truncated: false }], count: 1, sinceSeq: since, nextSince: seq, hasMore: false } };
      }
      if (kind === "game_info") return { ok: true, value: { placeId: 123 } };
      if (kind === "script_list") return { ok: true, value: [] };
      if (kind === "instance_tree" || kind === "snapshot_take") return { ok: true, value: { path: "game", clientTag: ck ?? "default" } };
      if (kind === "script_decompile") return { ok: true, value: { source: `--for-${ck ?? "default"}` } };
      if (kind === "instance_find") return { ok: true, value: { matches: [], cursor: String(p.cursor ?? "0"), nextCursor: "20" } };
      return { ok: true, value: { kind, payloadEcho: payload } };
    },
    async submitJobMulti() { return []; },
    getCapabilities() {
      return { executor: "fake", scannedAt: "2026-12-18T00:00:00.000Z", present: { "Drawing.new": "function", decompile: "function", getscriptbytecode: "function" }, missing: [] };
    },
    setCapabilities(r: unknown) { return r; },
    clientStatus() { return { clientKey: "Solara#1", executor: "fake", connected: true, clients: CLIENTS }; },
    listClients() { return CLIENTS; },
    selectClient(k: string | null) { return k ? { clientKey: k } : null; },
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
    registerResource() { return { enabled: true, enable() { this.enabled = true; }, disable() { this.enabled = false; } }; },
  };
  const watcherEngine = {
    start(spec: Record<string, unknown>) { watcherSpecs.push(spec); return { watcherId: "w1" }; },
    stop() { return true; },
    list() { return []; },
    events() { return { events: [], truncated: false }; },
  };
  const jobRegistry = {
    start(kind: string, payload: unknown, opts: unknown) { jobStarts.push({ kind, payload, opts }); return { jobId: "job1" }; },
    status() { return null; },
    cancel() { return false; },
  };
  registerTools(fakeServer as unknown as never, bridge as unknown as never, {
    platform: "win32",
    cache: new ResultCache<unknown>() as never,
    remoteShadowStore: new RemoteShadowStore() as never,
    watcherEngine: watcherEngine as never,
    jobRegistry: jobRegistry as never,
    library: { save: async () => ({}), list: async () => [], run: async () => ({}), onClientScan: async () => ({ jobs: [], delivered: 0 }), runAutoexecFor: async () => ({ results: [] }), autoexecEnabled: false } as never,
    gameProfileStore: { get: async () => null, ingest: async () => ({}) } as never,
    corpus: { search: async () => [], put: async () => ({}) } as never,
    exportsVfs: { write: async () => {} } as never,
  });
  return { calls, handlers, schemas, watcherSpecs, jobStarts };
}

function textOf(r: ToolResultLike): Record<string, unknown> {
  return JSON.parse(r.content[0]?.text ?? "{}") as Record<string, unknown>;
}
function lastCall(s: ReturnType<typeof setup>, kind: string) {
  const c = [...s.calls].reverse().find((x) => x.kind === kind);
  assert.ok(c, `expected a ${kind} bridge call`);
  return c;
}

// ---------------------------------------------------------------- drawing

test("drawing: [x,y]/[x,y,z] From/To/Position/Size arrays convert to Vector2, [r,g,b] Color to Color3", async () => {
  const s = setup();
  const r = await s.handlers.get("drawing_create")!({
    type: "Line", client: "Solara#1",
    props: { From: [0, 0], To: [10, 20, 30], Position: [5, 6], Size: [40, 50], Color: [255, 0, 0], Visible: true, Thickness: 2 },
  });
  assert.equal(textOf(r).ok, true, JSON.stringify(textOf(r)));
  const p = lastCall(s, "drawing_create").payload as Record<string, unknown>;
  const props = p.props as Record<string, unknown>;
  assert.deepEqual(props.From, { __type: "Vector2", x: 0, y: 0 });
  assert.deepEqual(props.To, { __type: "Vector2", x: 10, y: 20 });
  assert.deepEqual(props.Position, { __type: "Vector2", x: 5, y: 6 });
  assert.deepEqual(props.Size, { __type: "Vector2", x: 40, y: 50 });
  assert.deepEqual(props.Color, { __type: "Color3", r: 255, g: 0, b: 0 });
  assert.equal(props.Visible, true);
  assert.equal(props.Thickness, 2);
});

test("drawing: canonical tagged Vector3/Color3/UDim2 passthrough (loader deserialize tags)", async () => {
  const s = setup();
  const r = await s.handlers.get("drawing_update")!({
    id: "d1", client: "Solara#1",
    props: {
      From: { __type: "Vector3", x: 1, y: 2, z: 3 },
      Color: { __type: "Color3", r: 0, g: 1, b: 0 },
    },
  });
  assert.equal(textOf(r).ok, true, JSON.stringify(textOf(r)));
  const props = (lastCall(s, "drawing_update").payload as Record<string, unknown>).props as Record<string, unknown>;
  assert.deepEqual(props.From, { __type: "Vector2", x: 1, y: 2 });
  assert.deepEqual(props.Color, { __type: "Color3", r: 0, g: 1, b: 0 });

  const r2 = await s.handlers.get("drawing_create")!({
    type: "Quad", client: "Solara#1",
    props: { Size: { __type: "UDim2", xScale: 0, xOffset: 100, yScale: 0, yOffset: 50 } },
  });
  assert.equal(textOf(r2).ok, true, JSON.stringify(textOf(r2)));
  const props2 = (lastCall(s, "drawing_create").payload as Record<string, unknown>).props as Record<string, unknown>;
  assert.deepEqual(props2.Size, { __type: "UDim2", xScale: 0, xOffset: 100, yScale: 0, yOffset: 50 });
});

test("drawing: malformed client shapes rejected tools-side before dispatch (no partial apply)", async () => {
  const s = setup();
  const badProps: Array<Record<string, unknown>> = [
    { From: [0] },                                                 // too short for Vector2
    { From: [0, 0, 0, 0] },                                        // too long
    { From: [0, 0, "x"] },
    { Color: [1, 2] },
    { From: { __type: "Vector3", x: 1, y: 2 } },                   // tagged missing z
    { From: { __type: "Nope", x: 1 } },                            // unknown tag
    { From: { x: 1, y: 2, z: 3 } },                                // untagged object
  ];
  for (const props of badProps) {
    const before = s.calls.length;
    const r = await s.handlers.get("drawing_create")!({ type: "Line", client: "Solara#1", props });
    assert.equal(r.isError, true, JSON.stringify(props));
    assert.equal(textOf(r).code, "invalid_argument", JSON.stringify(props));
    assert.equal(s.calls.length, before, `must not dispatch for ${JSON.stringify(props)}`);
  }
  const r = await s.handlers.get("drawing_update")!({ id: "d1", props: { To: [1] } });
  assert.equal(r.isError, true);
  assert.equal(textOf(r).code, "invalid_argument");
  assert.equal(s.calls.length, 0);
});

// ------------------------------------------------------------- shadow seq

test("shadow_events: sinceSeq (loader seq cursor) passthrough + nextSince round-trip; store sinceId is local only", async () => {
  const s = setup();
  const r1 = textOf(await s.handlers.get("remote_shadow_events")!({ sinceSeq: 5, limit: 3, client: "Solara#1" }));
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.deepEqual(lastCall(s, "shadow_events").payload, { sinceSeq: 5, limit: 3 });
  assert.equal(r1.nextSince, 6);
  assert.equal(r1.stored, 1);
  assert.equal((r1.events as Array<Record<string, unknown>>)[0].clientKey, "Solara#1");

  const r2 = textOf(await s.handlers.get("remote_shadow_events")!({ sinceSeq: r1.nextSince, client: "Solara#1" }));
  assert.equal(r2.ok, true);
  assert.deepEqual(lastCall(s, "shadow_events").payload, { sinceSeq: 6 });
  assert.equal(r2.nextSince, 7);

  for (const bad of [-1, 1.5]) {
    const before = s.calls.length;
    const rb = await s.handlers.get("remote_shadow_events")!({ sinceSeq: bad });
    assert.equal(rb.isError, true, `sinceSeq=${bad}`);
    assert.equal(textOf(rb).code, "invalid_argument");
    assert.equal(s.calls.length, before);
  }
});

// ------------------------------------------------------------------- watch

test("watch_start: WatcherSpec keys passthrough incl. resumeOnRestart + client->clientKey; unknown keys/type rejected", async () => {
  const s = setup();
  assert.ok("resumeOnRestart" in (s.schemas.get("watch_start") ?? {}), "schema exposes resumeOnRestart");
  const r = textOf(await s.handlers.get("watch_start")!({
    type: "property_change", path: "game.Workspace.A", property: "Anchored",
    intervalMs: 500, resumeOnRestart: true, client: "Frost#1",
  }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(s.watcherSpecs[0], {
    type: "property_change", path: "game.Workspace.A", property: "Anchored",
    intervalMs: 500, resumeOnRestart: true, clientKey: "Frost#1",
  });

  const bad = await s.handlers.get("watch_start")!({ type: "predicate", code: "return true", bogusKey: 1 });
  assert.equal(bad.isError, true);
  assert.equal(textOf(bad).code, "invalid_argument");
  assert.equal(s.watcherSpecs.length, 1, "unknown key must not start a watcher");

  const badType = await s.handlers.get("watch_start")!({ type: "nope", code: "return true" });
  assert.equal(badType.isError, true);
  assert.equal(textOf(badType).code, "invalid_argument");
  assert.equal(s.watcherSpecs.length, 1);
});

// --------------------------------------------------------------------- job

test("job_start: known loader HANDLERS kinds allowed; unknown kind typed error before registry", async () => {
  const s = setup();
  const ok = textOf(await s.handlers.get("job_start")!({ kind: "instance_tree", payload: { root: "game" }, client: "Solara#1" }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(s.jobStarts[0].kind, "instance_tree");

  const ok2 = textOf(await s.handlers.get("job_start")!({ kind: "shadow_events", payload: { sinceSeq: 0 } }));
  assert.equal(ok2.ok, true, JSON.stringify(ok2));

  const bad = await s.handlers.get("job_start")!({ kind: "definitely_not_a_job", payload: {} });
  assert.equal(bad.isError, true);
  assert.equal(textOf(bad).code, "unknown_job_kind");
  assert.equal(s.jobStarts.length, 2, "unknown kind must not reach the registry");
});

// ------------------------------------------------------------------ cursor

test("instance_find: cursor normalized to loader offset-string; malformed rejected before dispatch", async () => {
  const s = setup();
  const tool = s.handlers.get("instance_find")!;
  assert.equal(textOf(await tool({ className: "Part", cursor: 20, client: "Frost#1" })).ok, true);
  assert.equal((lastCall(s, "instance_find").payload as Record<string, unknown>).cursor, "20");

  assert.equal(textOf(await tool({ className: "Part", cursor: "20", client: "Frost#1" })).ok, true);
  assert.equal((lastCall(s, "instance_find").payload as Record<string, unknown>).cursor, "20");

  assert.equal(textOf(await tool({ className: "Part", client: "Frost#1" })).ok, true);
  assert.equal((lastCall(s, "instance_find").payload as Record<string, unknown>).cursor, undefined);

  for (const bad of [20.5, -1, "abc", "1.5", true]) {
    const before = s.calls.length;
    const r = await tool({ cursor: bad });
    assert.equal(r.isError, true, `cursor=${JSON.stringify(bad)}`);
    assert.equal(textOf(r).code, "invalid_argument");
    assert.equal(s.calls.length, before);
  }
});

// ------------------------------------------------------------------- cache

test("cache keys include effective clientKey: two clients same args -> two bridge submits, repeat still hits", async () => {
  const s = setup();
  const tree = s.handlers.get("instance_tree")!;
  const a1 = textOf(await tree({ root: "game.Workspace", client: "Solara#1" }));
  const a2 = textOf(await tree({ root: "game.Workspace", client: "Frost#1" }));
  assert.equal(a1.cache, undefined);
  assert.equal(a2.cache, undefined, "second client must not cross-hit the first client's entry");
  assert.equal(((unwrapDeep(a2.value) as Record<string, unknown>).clientTag), "Frost#1");
  assert.equal(s.calls.filter((c) => c.kind === "instance_tree").length, 2);
  const a3 = textOf(await tree({ root: "game.Workspace", client: "Solara#1" }));
  assert.equal(a3.cache, "hit");
  assert.equal(s.calls.filter((c) => c.kind === "instance_tree").length, 2);

  const dec = s.handlers.get("script_decompile")!;
  const d1 = textOf(await dec({ path: "game.A", client: "Solara#1" }));
  const d2 = textOf(await dec({ path: "game.A", client: "Frost#1" }));
  assert.equal(d1.cache, undefined);
  assert.equal(d2.cache, undefined);
  assert.equal(s.calls.filter((c) => c.kind === "script_decompile").length, 2);
  assert.match(String((unwrapDeep(d2.value) as Record<string, unknown>).source), /Frost#1/);

  const snap = s.handlers.get("snapshot_take")!;
  const s1 = textOf(await snap({ root: "game", client: "Solara#1" }));
  const s2 = textOf(await snap({ root: "game", client: "Frost#1" }));
  assert.equal(s1.cache, undefined);
  assert.equal(s2.cache, undefined, "snapshot cache must not cross clients");
});

// --------------------------------------------------------------- game_dump

test("game_dump: include defaults (harvest off, profile/report/coverage on) and malformed include rejected", async () => {
  const s = setup();
  const def = textOf(await s.handlers.get("game_dump")!({ placeId: 123, client: "Solara#1" }));
  assert.equal(def.ok, true, JSON.stringify(def));
  assert.ok("coverage" in def, "coverage defaults on");
  assert.ok("profileReport" in def, "profileReport defaults on");
  assert.equal(def.harvest, undefined, "harvest defaults off");

  const off = textOf(await s.handlers.get("game_dump")!({
    placeId: 123, client: "Solara#1",
    include: { harvest: false, profile: false, report: false, coverage: false },
  }));
  assert.equal(off.ok, true);
  assert.equal(off.coverage, undefined);
  assert.equal(off.profileReport, undefined);
  assert.equal(off.harvest, undefined);

  const on = textOf(await s.handlers.get("game_dump")!({ placeId: 123, client: "Solara#1", include: { harvest: true } }));
  assert.ok((on.harvest as Record<string, unknown>) !== undefined, "harvest:true includes harvest part");

  const before = s.calls.length;
  for (const bad of ["yes", { harvest: "yes" }, { coverage: 1 }]) {
    const r = await s.handlers.get("game_dump")!({ placeId: 123, include: bad });
    assert.equal(r.isError, true, `include=${JSON.stringify(bad)}`);
    assert.equal(textOf(r).code, "invalid_argument");
  }
  assert.equal(s.calls.length, before, "malformed include must not dispatch");
});

// --------------------------------------------------------- HANDLERS parity

test("scripted parity: registered tools == requirements; every client-job resolves to a loader HANDLERS kind; dispatch literals subset", () => {
  const toolsSrc = readFileSync(path.join(ROOT, "src/tools.ts"), "utf8");
  const luaSrc = readFileSync(path.join(ROOT, "roblox/loader.lua"), "utf8");
  const handlerKinds = new Set([...luaSrc.matchAll(/HANDLERS\.([a-z0-9_]+)\s*=/g)].map((m) => m[1]));
  assert.ok(handlerKinds.size >= 60, `parsed ${handlerKinds.size} HANDLERS kinds`);

  const registered = [...toolsSrc.matchAll(/regTool\(\s*"([a-z0-9_]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...registered].sort(), Object.keys(TOOL_REQUIREMENTS).sort(), "every registered tool has a requirements entry and vice versa");

  // Tools whose loader job kind differs from the tool name (alias map).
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
    const kind = ALIAS[tool] ?? tool;
    assert.ok(handlerKinds.has(kind), `${tool} (client-job) -> loader kind "${kind}" must exist in HANDLERS`);
  }

  const dispatched = new Set([...toolsSrc.matchAll(/(?:jobTool|dispatch)\(\s*"([a-z0-9_]+)"/g)].map((m) => m[1]));
  for (const k of dispatched) assert.ok(handlerKinds.has(k), `dispatched kind "${k}" must exist in HANDLERS`);

  // Capability names must be real gated names: verbatim in loader.lua
  // (round2GatedFn etc.) or in the probe/scan catalog gates in probes.ts
  // (e.g. screenshot alternatives probed client-side, not named in loader).
  const probesSrc = readFileSync(path.join(ROOT, "src/probe/probes.ts"), "utf8");
  // Deferred scan-only gate literals with no loader/probe catalog entry
  // (documented in src/capabilities.ts as gate literals) — exact set only.
  const DEFERRED_CAPS = new Set(["sendevent"]);
  const seenDeferredCaps = new Set<string>();
  for (const req of Object.values(TOOL_REQUIREMENTS)) {
    for (const group of req.capabilities ?? []) {
      for (const cap of group) {
        if (luaSrc.includes(cap) || probesSrc.includes(cap)) continue;
        assert.ok(DEFERRED_CAPS.has(cap), `capability "${cap}" (${req.tool}) not found in loader.lua or probes.ts`);
        seenDeferredCaps.add(cap);
      }
    }
  }
  assert.deepEqual([...seenDeferredCaps].sort(), [...DEFERRED_CAPS].sort(), "deferred capability set must stay exact");
});

test("probe names in requirements exist in probes.ts (10 round2 *_typeof probes deferred to probes.ts owner)", () => {
  const probesSrc = readFileSync(path.join(ROOT, "src/probe/probes.ts"), "utf8");
  const defined = new Set([...probesSrc.matchAll(/\bdef\(\s*"(probe\.[a-z0-9_]+)"/g)].map((m) => m[1]));
  // Deferred: round2 presence probes referenced by requirements but not yet
  // defined in probes.ts (that file is outside this cell's ownership).
  const DEFERRED = new Set([
    "probe.getfpscap_typeof", "probe.setfpscap_typeof",
    "probe.getthreadidentity_typeof", "probe.setthreadidentity_typeof",
    "probe.getactors_typeof", "probe.getrawmetatable_typeof",
    "probe.gethiddenproperty_typeof", "probe.getteleportqueue_typeof",
    "probe.clearteleportqueue_typeof", "probe.getcallingscript_typeof",
  ]);
  const seenDeferred = new Set<string>();
  for (const req of Object.values(TOOL_REQUIREMENTS)) {
    for (const p of [...(req.probes ?? []), ...(req.requireProbePass ?? [])]) {
      if (defined.has(p)) continue;
      assert.ok(DEFERRED.has(p), `${req.tool}: probe "${p}" is neither defined in probes.ts nor in the deferred set`);
      seenDeferred.add(p);
    }
  }
  assert.deepEqual([...seenDeferred].sort(), [...DEFERRED].sort(), "deferred set must stay exact");
});

test("executor_execute preflight patterns are the documented list (scan behavior)", () => {
  assert.deepEqual(PREFLIGHT_PATTERNS.map((p) => p.name).sort(), [
    "game_destroy", "kick_or_ban", "loadstring_httpget", "loadstring_remote_url",
    "mass_destroy_descendants", "os_exit", "service_remove", "shutdown",
  ]);
  assert.ok(preflightScan("game:Destroy()").includes("game_destroy"));
  assert.ok(preflightScan("os.exit(1)").includes("os_exit"));
  assert.deepEqual(preflightScan("return 1"), []);
  assert.deepEqual(preflightScan(42), []);
});
