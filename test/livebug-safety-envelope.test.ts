// Regression tests for live-test bug fixes MB-01, MB-02, MB-03, MB-16, MB-17:
//   (a) MB-01: roblox_join_server / teleport_to_place / server_hop require
//       confirm:true pre-dispatch (confirmation_required, tier destructive,
//       zero bridge/host side effects); confirm:true dispatches.
//   (b) MB-02: executor_execute never both warns "requires explicit
//       confirm:true before dispatch" and dispatches; preflight-hit code still
//       refuses without confirm; confirm:true / confirmed:true dispatch.
//   (c) MB-03: read actions of game_profile, flow_recorder, signal_extras,
//       registry_table carry no destructive/mutating warning; conditional
//       gates still refuse.
//   (d) MB-16: wrapGameResultBody deep-wraps every game-derived string leaf
//       (tables/arrays/nested) while keeping the plain-string case.
//   (e) MB-17: stable {ok,value} envelope shapes (null/missing/number/envelope).
// Imports compiled dist (run `npm run build` first, like tools-wiring.test.ts):
//   node --experimental-strip-types --test test/livebug-safety-envelope.test.ts
// Erasable TS only (interfaces / type annotations / `as`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { registerTools } from "../dist/tools.js";
import { ScriptLibrary } from "../dist/multi/scriptLibrary.js";
import { ResultCache } from "../dist/perf/cache.js";
import { GameProfileStore } from "../dist/analyze/profile.js";
import { RemoteShadowStore } from "../dist/multi/remoteShadow.js";
import { ScriptCorpus } from "../dist/multi/corpus.js";
import { VirtualFS } from "../dist/host/vfs.js";
import {
  isUntrustedEnvelope,
  unwrapDeep,
  wrapGameResultBody,
  wrapGameValue,
  wrapUntrusted,
} from "../dist/security/envelope.js";
import {
  STATIC_DESTRUCTIVE_TOOLS,
  confirmationWarnings,
  requiresStaticConfirmation,
  tierForCall,
  tierForTool,
} from "../dist/security/confirmation.js";

delete process.env.ROBLOX_MCP_TOKEN;

interface Call { kind: string; payload: unknown }
interface ToolResultLike { content: { type: string; text?: string }[]; isError?: boolean }
type Handler = (args: Record<string, unknown>) => Promise<ToolResultLike>;

const CLIENTS = [
  { clientKey: "Solara#1", baseClientKey: "Solara", executor: "Solara", state: "connected", ready: true, connected: true, active: true, selected: false },
];

async function setup(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(path.join(tmpdir(), "rblx-livebug-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const calls: Call[] = [];
  const launched: string[] = [];
  const caps = {
    executor: "fake-executor", scannedAt: "2026-12-18T00:00:00.000Z",
    present: {
      decompile: "function", getgenv: "function", hookmetamethod: "function",
      getreg: "function", getconnections: "function", getupvalues: "function",
    },
    missing: [],
  };

  const bridge = {
    async submitJob(kind: string, payload: unknown = {}) {
      calls.push({ kind, payload });
      if (kind === "execute") {
        const code = (payload as { code?: unknown }).code;
        if (typeof code === "string" && code.includes("return table")) {
          return { ok: true, value: { a: "nested-string", nest: { deep: "deep-string" }, rows: [{ label: "row-1" }, "plain"] } };
        }
        return { ok: true, value: "ok" };
      }
      if (kind === "ui_text") {
        return { ok: true, value: { entries: [{ text: "Play", className: "TextLabel", path: "game.PlayerGui.Frame.Label" }], count: 1 } };
      }
      if (kind === "instance_properties") {
        return { ok: true, value: { name: "Part", className: "Part", properties: { Name: "Part", Position: { x: 1, y: 2 } } } };
      }
      if (kind === "flow_events") {
        return { ok: true, value: { events: [
          { t: 1000, remote: "game.ReplicatedStorage.Ping", method: "FireServer", args: ["hi", 3] },
        ], count: 1, recording: true, cleared: false } };
      }
      if (kind === "signal_extras") {
        return { ok: true, value: { signalName: "Touched", type: "RBXScriptSignal", extras: { arguments: ["part"] } } };
      }
      if (kind === "registry_table") {
        return { ok: true, value: { handle: "reg_1", safeHandle: true, keys: ["FireServer"], totalKeys: 1, truncated: false } };
      }
      return { ok: true, value: { kind, echo: "game-string" } };
    },
    getCapabilities() { return caps; },
    setCapabilities(r: unknown) { return r; },
    clientStatus() {
      return { clientKey: "Solara#1", executor: "fake-executor", connected: true, clients: CLIENTS };
    },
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
    host: {
      listRoblox: async () => [], focus: async () => ({}), restart: async () => ({}),
      closeRoblox: async (pid: number) => ({ pid, exited: true }),
      launchUri: async (uri: string) => { launched.push(uri); return {}; },
      sendClick: async () => ({}), sendKey: async () => ({}), sendType: async () => ({}),
      captureWindow: async () => ({ mimeType: "image/png", dataBase64: "QQ==", width: 1, height: 1 }),
      captureVideo: async () => ({ frames: [], frameCount: 0, fps: 5, durationMs: 0, truncated: false }),
    } as never,
    web: {
      placeInfo: async () => ({}), servers: async () => [], serversPage: async () => ({}),
      searchGames: async () => [], pickServer: async () => ({}), getCharts: async () => [], assetInfo: async () => ({}),
    } as never,
  });
  return { calls, launched, handlers, schemas };
}

function textOf(result: ToolResultLike): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}
function allStrings(values: string[]): string[] {
  return values;
}
function isRequiresConfirmWarning(w: unknown): boolean {
  return typeof w === "string" && /requires explicit confirm:true before dispatch/.test(w);
}

// ---------------------------------------------------------------------------
// (a) MB-01: join / teleport / server_hop require confirm:true pre-dispatch
// ---------------------------------------------------------------------------

test("MB-01: roblox_join_server / teleport_to_place / server_hop refuse without confirm and dispatch nothing", async (t) => {
  const s = await setup(t);
  for (const tool of ["roblox_join_server", "teleport_to_place", "server_hop"]) {
    assert.ok(requiresStaticConfirmation(tool), `${tool} is statically gated`);
    assert.ok(STATIC_DESTRUCTIVE_TOOLS.has(tool), `${tool} listed in STATIC_DESTRUCTIVE_TOOLS`);
    assert.equal(tierForTool(tool), "destructive", `${tool} canonical tier is destructive`);
    assert.ok("confirm" in (s.schemas.get(tool) ?? {}), `${tool} schema declares confirm`);
  }
  const before = s.calls.length;
  const joinRefused = await s.handlers.get("roblox_join_server")!({ placeId: 123, gameInstanceId: "job-1" });
  const tpRefused = await s.handlers.get("teleport_to_place")!({ placeId: 456 });
  const hopRefused = await s.handlers.get("server_hop")!({ placeId: 456, jobId: "job-9" });
  for (const [tool, res] of [["roblox_join_server", joinRefused], ["teleport_to_place", tpRefused], ["server_hop", hopRefused]] as const) {
    assert.equal(res.isError, true, `${tool} refusal is an error`);
    const body = textOf(res);
    assert.equal(body.ok, false);
    assert.equal(body.code, "confirmation_required", `${tool} refusal code`);
    assert.equal(body.tier, "destructive", `${tool} refusal tier`);
    assert.equal(body.tool, tool);
  }
  assert.equal(s.calls.length, before, "no bridge job dispatched on refusal");
  assert.deepEqual(s.launched, [], "no host launch on refusal (join)");

  // Explicit confirm:true passes the gate and dispatches as before.
  const joinOk = textOf(await s.handlers.get("roblox_join_server")!({ placeId: 123, gameInstanceId: "job-1", confirm: true }));
  assert.equal(joinOk.ok, true, JSON.stringify(joinOk));
  assert.equal(joinOk.launched, true);
  assert.equal(s.launched.length, 1, "confirmed join launches the deeplink exactly once");
  const tpOk = textOf(await s.handlers.get("teleport_to_place")!({ placeId: 456, confirm: true }));
  assert.equal(tpOk.ok, true, JSON.stringify(tpOk));
  const hopOk = textOf(await s.handlers.get("server_hop")!({ placeId: 456, jobId: "job-9", confirm: true }));
  assert.equal(hopOk.ok, true, JSON.stringify(hopOk));
  assert.deepEqual(s.calls.map((c) => c.kind).slice(-2), ["teleport_to_place", "server_hop"]);
});

// ---------------------------------------------------------------------------
// (b) MB-02: executor_execute policy is consistent (no warn-then-dispatch)
// ---------------------------------------------------------------------------

test("MB-02: executor_execute never warns requires-confirm on a dispatched call; preflight hits still refuse", async (t) => {
  const s = await setup(t);
  // Benign code without confirm: our policy is to dispatch as "mutating" -
  // never carrying the destructive requires-confirm warning.
  const benign = await s.handlers.get("executor_execute")!({ code: "return 1+1" });
  const benignBody = textOf(benign);
  const benignDispatched = benign.isError !== true && benignBody.ok === true;
  const benignWarnings = Array.isArray(benignBody.warnings) ? benignBody.warnings : [];
  if (benignDispatched) {
    assert.ok(!benignWarnings.some(isRequiresConfirmWarning), `dispatched call must not carry requires-confirm warning: ${JSON.stringify(benignWarnings)}`);
    assert.notEqual(benignBody.confirmationTier, "destructive", "dispatch without confirm is not labelled destructive");
    assert.equal(benignBody.confirmationTier, "mutating");
  } else {
    assert.equal(benignBody.code, "confirmation_required");
  }

  // Preflight-hit code without confirm always refuses pre-dispatch.
  for (const code of ["os.exit(0)", "game:Destroy()", 'loadstring(HttpGet("http://x"))']) {
    const refused = await s.handlers.get("executor_execute")!({ code });
    assert.equal(refused.isError, true, `${code} refused`);
    const body = textOf(refused);
    assert.equal(body.code, "confirmation_required", `${code} refusal code`);
    assert.equal(body.confirmationTier, "destructive");
    assert.ok(Array.isArray(body.patterns) && (body.patterns as string[]).length > 0, `${code} names matched patterns`);
  }
  const beforeConfirm = s.calls.length;
  const withConfirm = textOf(await s.handlers.get("executor_execute")!({ code: "os.exit(0)", confirm: true }));
  assert.equal(withConfirm.ok, true, JSON.stringify(withConfirm));
  assert.ok(s.calls.length > beforeConfirm, "confirm:true dispatches destructive code");
  const legacy = textOf(await s.handlers.get("executor_execute")!({ code: "game:Destroy()", confirmed: true }));
  assert.equal(legacy.ok, true, JSON.stringify(legacy));
});

// ---------------------------------------------------------------------------
// (c) MB-03: per-action tier decoration
// ---------------------------------------------------------------------------

test("MB-03: read actions of game_profile/flow_recorder/signal_extras/registry_table carry no destructive or mutating warning", async (t) => {
  const s = await setup(t);
  const profileReads: Array<Record<string, unknown>> = [
    { action: "get", placeId: "no-such-place" },
    { action: "search", query: "nothing" },
    { action: "history", placeId: "no-such-place" },
    { action: "what_changed", placeId: "no-such-place" },
    { action: "diff", placeId: "a", placeIdB: "b" },
    { action: "diff_history", placeId: "no-such-place" },
  ];
  for (const args of profileReads) {
    const body = textOf(await s.handlers.get("game_profile")!(args));
    assert.equal(body.confirmationTier, undefined, `game_profile ${String(args.action)} carries no tier: ${JSON.stringify(body)}`);
    assert.equal(body.warnings, undefined, `game_profile ${String(args.action)} carries no warnings`);
  }

  const flowReads: Array<Record<string, unknown>> = [
    { action: "summary" }, { action: "events" }, { action: "replay" },
  ];
  for (const args of flowReads) {
    const body = textOf(await s.handlers.get("flow_recorder")!(args));
    assert.equal(body.ok, true, `flow_recorder ${String(args.action)} ok: ${JSON.stringify(body)}`);
    assert.equal(body.confirmationTier, undefined, `flow_recorder ${String(args.action)} carries no tier`);
    assert.equal(body.warnings, undefined, `flow_recorder ${String(args.action)} carries no warnings`);
  }

  const sigRead = textOf(await s.handlers.get("signal_extras")!({ path: "game.Workspace.Part", signalName: "Touched" }));
  assert.equal(sigRead.ok, true, JSON.stringify(sigRead));
  assert.equal(sigRead.confirmationTier, undefined, "signal_extras read carries no tier");
  assert.equal(sigRead.warnings, undefined, "signal_extras read carries no warnings");

  const regRead = textOf(await s.handlers.get("registry_table")!({ handle: "reg_1" }));
  assert.equal(regRead.ok, true, JSON.stringify(regRead));
  assert.equal(regRead.confirmationTier, undefined, "registry_table read carries no tier");
  assert.equal(regRead.warnings, undefined, "registry_table read carries no warnings");

  // Conditional gates that already refuse keep refusing pre-dispatch.
  const before = s.calls.length;
  const replayExec = textOf(await s.handlers.get("flow_recorder")!({ action: "replay", execute: true }));
  assert.equal(replayExec.code, "confirmation_required");
  const regInvoke = textOf(await s.handlers.get("registry_table")!({ handle: "reg_1", member: "Foo", invoke: true }));
  assert.equal(regInvoke.code, "confirmation_required");
  const prune = textOf(await s.handlers.get("profile_prune")!({ maxProfiles: 1 }));
  assert.equal(prune.code, "confirmation_required");
  assert.equal(s.calls.length, before, "refused conditional gates dispatch nothing");

  // Pure tier helper agrees with the responses.
  assert.equal(tierForCall("game_profile", { action: "get" }), "read-only");
  assert.equal(tierForCall("game_profile", { action: "ingest" }), "mutating");
  assert.equal(tierForCall("flow_recorder", { action: "replay" }), "read-only");
  assert.equal(tierForCall("flow_recorder", { action: "replay", execute: true }), "destructive");
  assert.equal(tierForCall("flow_recorder", { action: "start" }), "mutating");
  assert.equal(tierForCall("signal_extras", {}), "read-only");
  assert.equal(tierForCall("signal_extras", { enabled: true }), "mutating");
  assert.equal(tierForCall("registry_table", { handle: "reg_1" }), "read-only");
  assert.equal(tierForCall("registry_table", { invoke: true }), "destructive");
  assert.equal(tierForCall("executor_execute", {}), "mutating");
  assert.equal(tierForCall("executor_execute", { confirm: true }), "destructive");
  assert.equal(confirmationWarnings("read-only", "game_profile").length, 0);
});

// ---------------------------------------------------------------------------
// (d) MB-16: deep envelope wrapping of game-derived string leaves
// ---------------------------------------------------------------------------

test("MB-16: wrapGameResultBody deep-wraps every string leaf in tables/arrays/nested objects", () => {
  const publisher = "Solara#1";
  // Historical top-level plain-string case stays a single envelope.
  const top = wrapGameResultBody({ ok: true, value: "hello-pill" }, publisher);
  assert.deepEqual(top.value, { trusted: false, source: "game", publisher, data: "hello-pill" });

  const tableBody = wrapGameResultBody({
    ok: true,
    value: {
      a: "nested-string",
      n: 7,
      flag: true,
      nil: null,
      nest: { deep: "deep-string", list: ["arr-string", 3, { inner: "inner-string" }] },
      rows: [{ label: "row-1" }, ["row-2"]],
    },
  }, publisher);
  const v = tableBody.value as Record<string, unknown>;
  assert.deepEqual(v.a, { trusted: false, source: "game", publisher, data: "nested-string" });
  assert.equal(v.n, 7, "numbers untouched");
  assert.equal(v.flag, true, "booleans untouched");
  assert.equal(v.nil, null, "nulls untouched");
  const nest = v.nest as Record<string, unknown>;
  assert.deepEqual(nest.deep, { trusted: false, source: "game", publisher, data: "deep-string" });
  assert.deepEqual(nest.list, [
    { trusted: false, source: "game", publisher, data: "arr-string" },
    3,
    { inner: { trusted: false, source: "game", publisher, data: "inner-string" } },
  ]);
  const rows = v.rows as unknown[];
  assert.deepEqual(rows, [
    { label: { trusted: false, source: "game", publisher, data: "row-1" } },
    [{ trusted: false, source: "game", publisher, data: "row-2" }],
  ]);
  assert.deepEqual(unwrapDeep(v), {
    a: "nested-string", n: 7, flag: true, nil: null,
    nest: { deep: "deep-string", list: ["arr-string", 3, { inner: "inner-string" }] },
    rows: [{ label: "row-1" }, ["row-2"]],
  }, "unwrapDeep is the exact inverse");
});

test("MB-16: dispatched table returns, ui_text entries, and instance properties wrap at every leaf", async (t) => {
  const s = await setup(t);
  const exec = textOf(await s.handlers.get("executor_execute")!({ code: "return table", client: "Solara#1" }));
  const execValue = exec.value as Record<string, unknown>;
  assert.equal(isUntrustedEnvelope(execValue.a), true, "table string leaf wrapped");
  const nest = execValue.nest as Record<string, unknown>;
  assert.equal(isUntrustedEnvelope(nest.deep), true, "nested string leaf wrapped");
  const rows = execValue.rows as unknown[];
  assert.equal(isUntrustedEnvelope((rows[0] as Record<string, unknown>).label), true, "array-of-tables leaf wrapped");
  assert.equal(isUntrustedEnvelope(rows[1]), true, "bare array string wrapped");

  const ui = textOf(await s.handlers.get("ui_text")!({ client: "Solara#1" }));
  const entries = (ui.value as Record<string, unknown>).entries as Array<Record<string, unknown>>;
  assert.equal(isUntrustedEnvelope(entries[0].text), true, "ui_text entry text wrapped");
  assert.equal(isUntrustedEnvelope(entries[0].className), true, "ui_text entry class wrapped");

  const props = textOf(await s.handlers.get("instance_properties")!({ path: "game.Workspace.Part", client: "Solara#1" }));
  const propValue = props.value as Record<string, unknown>;
  assert.equal(isUntrustedEnvelope(propValue.name), true, "instance_properties name wrapped");
  const inner = propValue.properties as Record<string, unknown>;
  assert.equal(isUntrustedEnvelope(inner.Name), true, "nested property string wrapped");
  assert.equal((inner.Position as Record<string, unknown>).x, 1, "numeric props unchanged");
});

// ---------------------------------------------------------------------------
// (e) MB-17: stable envelope shapes
// ---------------------------------------------------------------------------

test("MB-17: stable shape helpers keep null/missing/number/envelope values unchanged", () => {
  const publisher = "Solara#1";
  const nullBody = { ok: true, value: null };
  assert.deepEqual(wrapGameResultBody(nullBody, publisher), { ok: true, value: null }, "null image value stays null");
  const missing = { ok: true };
  assert.deepEqual(wrapGameResultBody(missing, publisher), { ok: true }, "missing value stays missing (no shape flip)");
  const numBody = { ok: true, value: 42 };
  assert.deepEqual(wrapGameResultBody(numBody, publisher), { ok: true, value: 42 }, "number unchanged");
  const existing = wrapUntrusted("already", publisher, "game");
  const alreadyBody = { ok: true, value: existing };
  assert.deepEqual(wrapGameResultBody(alreadyBody, publisher), alreadyBody, "already-enveloped value not re-wrapped");
  assert.deepEqual(wrapGameValue(existing, publisher, "game"), existing, "wrapGameValue leaves envelopes alone");
  assert.equal(isUntrustedEnvelope(null), false);
  assert.equal(isUntrustedEnvelope([existing]), false);
  assert.equal(isUntrustedEnvelope({ trusted: true }), false);
  assert.deepEqual(unwrapDeep({ a: wrapUntrusted("x", publisher), n: 2 }), { a: "x", n: 2 });
  // Envelope shape is a fixed four-key object at every leaf.
  const wrapped = wrapGameValue({ s: "v" }, publisher) as Record<string, unknown>;
  assert.deepEqual(Object.keys(wrapped.s as Record<string, unknown>).sort(), ["data", "publisher", "source", "trusted"]);
  assert.deepEqual(allStrings([publisher]), ["Solara#1"]);
});
