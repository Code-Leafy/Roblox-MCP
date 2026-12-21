// Epic2 Audit-B tools economy wiring: game_tree_render cache reuse across
// cursor pages, script_decompile/tool_search/top-10 description truth and
// trims, LOADER_JOB_KINDS sync, executor_execute huge-string bound.
// Fake bridge in the presentation-wiring pattern. Run after `npm run build`:
//   node --experimental-strip-types --test test/epic2-tools-wiring.test.ts
// Erasable TS only (interfaces / type annotations / `as`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { registerTools, LOADER_JOB_KINDS } from "../dist/tools.js";
import { ResultCache } from "../dist/perf/cache.js";
import { unwrapDeep } from "../dist/security/envelope.js";
import { VirtualFS } from "../dist/host/vfs.js";
import { tierForTool } from "../dist/security/confirmation.js";

delete process.env.ROBLOX_MCP_TOKEN;

interface Call { kind: string; payload: unknown; third: unknown }
interface ToolResultLike {
  content: { type: string; text?: string; data?: string; mimeType?: string }[];
  isError?: boolean;
}
type Handler = (args: Record<string, unknown>) => Promise<ToolResultLike>;

const PARTS = Array.from({ length: 8 }, (_, i) => ({
  name: `Part${i}`, class: "Part", path: `game.Workspace.Part${i}`, childCount: 0, children: [] as unknown[],
}));
const BIG_TREE = {
  name: "game", class: "DataModel", path: "game", childCount: 1,
  children: [{ name: "Workspace", class: "Workspace", path: "game.Workspace", childCount: 8, children: PARTS }],
};
const HUGE = "x".repeat(250_000);
const HUGE_ERROR = "e".repeat(250_000);
const EXEC_LOGS = [{ level: "info", message: "log-line", seq: 1 }];

interface SetupOpts {
  present?: Record<string, string>;
  vfs?: unknown;
  bridgeVfs?: unknown;
  screenshot?: unknown;
}

async function setup(opts: SetupOpts = {}) {
  const calls: Call[] = [];
  const hostCalls: string[] = [];
  const caps = {
    executor: "fake-executor", scannedAt: "2026-12-17T00:00:00.000Z",
    present: opts.present ?? { decompile: "function", getgenv: "function" }, missing: [],
  };
  const bridge = {
    calls,
    async submitJob(kind: string, payload: unknown = {}, third?: unknown) {
      calls.push({ kind, payload, third });
      if (kind === "instance_tree") return { ok: true, value: BIG_TREE };
      if (kind === "screenshot") return opts.screenshot ?? { ok: true, value: { ok: true, base64: "QUJD", dataBase64: "QUJD", mimeType: "image/png", width: 800, height: 600, via: "takescreenshot", byteLength: 3 } };
      if (kind === "execute") {
        const code = (payload as { code?: unknown }).code;
        if (code === "return huge") return { ok: true, value: HUGE, logs: EXEC_LOGS };
        if (code === "errorhuge") return { ok: false, error: HUGE_ERROR, logs: EXEC_LOGS };
        return { ok: true, value: "hello", logs: [] };
      }
      return { ok: true, value: { kind } };
    },
    getCapabilities() { return caps; },
    setCapabilities(r: unknown) { return r; },
    clientStatus() { return { clientKey: "Fake#1", executor: "fake-executor", connected: true, clients: [{ clientKey: "Fake#1", active: true }] }; },
    listClients() { return [{ clientKey: "Fake#1", active: true }]; },
    getLogs() { return []; },
    ...(opts.bridgeVfs !== undefined ? { vfs: opts.bridgeVfs } : {}),
  };
  const handlers = new Map<string, Handler>();
  const cfgs = new Map<string, { description?: string }>();
  const fakeServer = {
    registerTool(name: string, cfg: { description?: string }, handler: Handler) {
      handlers.set(name, handler);
      cfgs.set(name, cfg);
      return { enabled: true, enable() { this.enabled = true; }, disable() { this.enabled = false; } };
    },
  };
  const fakeLibrary = { save: async () => ({}), list: async () => [], run: async () => ({}) };
  const fakeStore = { async get() { return null; } };
  const handles = registerTools(fakeServer as unknown as never, bridge as unknown as never, {
    platform: "win32",
    library: fakeLibrary as never,
    cache: new ResultCache<unknown>() as never,
    gameProfileStore: fakeStore as never,
    ...(opts.vfs !== undefined ? { vfs: opts.vfs } : {}),
    host: {
      listRoblox: async () => { hostCalls.push("listRoblox"); return []; }, focus: async () => ({}), restart: async () => ({}),
      launchUri: async () => ({}), sendClick: async () => ({}), sendKey: async () => ({}),
      sendType: async () => ({}), captureWindow: async () => { hostCalls.push("captureWindow"); return { mimeType: "image/png", dataBase64: "QQ==", width: 1, height: 1 }; },
    } as never,
    web: {
      placeInfo: async () => ({}), servers: async () => [], serversPage: async () => ({}),
      searchGames: async () => [], pickServer: async () => ({}),
    } as never,
  });
  return { bridge, calls, handlers, cfgs, handles, hostCalls };
}

function textOf(result: ToolResultLike): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}
function handlerOf(handlers: Map<string, Handler>, name: string): Handler {
  const h = handlers.get(name);
  assert.ok(h, `${name} registered`);
  return h;
}
function treeCalls(calls: Call[]): Call[] { return calls.filter((c) => c.kind === "instance_tree"); }

test("game_tree_render: cursor pages reuse one cached instance_tree fetch", async () => {
  const s = await setup();
  const render = handlerOf(s.handlers, "game_tree_render");
  const page1 = textOf(await render({ client: "Fake#1", maxDepth: 2, maxNodes: 2 }));
  assert.equal(page1.ok, true);
  assert.equal(page1.truncated, true);
  assert.equal(typeof page1.nextCursor, "string");
  assert.equal(treeCalls(s.calls).length, 1, "first page fetches once");
  const fetchPayload = treeCalls(s.calls)[0]!.payload as Record<string, unknown>;
  assert.equal(fetchPayload.maxNodes, 10000, "single fetch at the loader cap");
  assert.equal(fetchPayload.depth, 2);
  assert.equal("cursor" in fetchPayload, false, "cursor is render-side, not in the fetch payload");

  const page2 = textOf(await render({ client: "Fake#1", maxDepth: 2, maxNodes: 2, cursor: page1.nextCursor }));
  assert.equal(page2.ok, true);
  assert.equal(page2.cache, "hit", "second page served from the tree cache");
  assert.equal(treeCalls(s.calls).length, 1, "no refetch for page 2");
  assert.notEqual(String(page2.output), String(page1.output), "page 2 renders the next nodes");

  const page3 = textOf(await render({ client: "Fake#1", maxDepth: 2, maxNodes: 2, cursor: page2.nextCursor }));
  assert.equal(page3.ok, true);
  assert.equal(treeCalls(s.calls).length, 1, "no refetch for page 3");
});

test("game_tree_render: teleport success clears the shared tree cache", async () => {
  const s = await setup();
  const render = handlerOf(s.handlers, "game_tree_render");
  await render({ client: "Fake#1", maxDepth: 2, maxNodes: 2 });
  assert.equal(treeCalls(s.calls).length, 1);
  const tele = textOf(await handlerOf(s.handlers, "teleport_to_place")({ placeId: 123, confirm: true, client: "Fake#1" }));
  assert.equal(tele.ok, true, JSON.stringify(tele).slice(0, 200));
  await render({ client: "Fake#1", maxDepth: 2, maxNodes: 2 });
  assert.equal(treeCalls(s.calls).length, 2, "post-teleport render refetches");
});

test("descriptions: script_decompile paging truth, no false 2000-char claim", async () => {
  const s = await setup();
  const desc = s.cfgs.get("script_decompile")!.description ?? "";
  assert.equal(desc.includes("2000 effective"), false);
  assert.match(desc, /190k/);
  assert.match(desc, /5M/);
  assert.match(desc, /8000/);
});

test("descriptions: top-10 trimmed with gates/caps/errors retained", async () => {
  const s = await setup();
  // Audit-B baseline lengths (chars) for the ten longest descriptions.
  const baseline: Record<string, number> = {
    saveinstance_bytecode_extract: 1692, saveinstance_retrieve: 1413, saveinstance_export: 1366,
    executor_execute: 1352, remote_template: 1284, remote_fire: 1122, remote_schema: 865,
    network_list: 831, scripts_search_corpus: 827, flow_recorder: 818,
  };
  // Load-bearing needles that must survive every trim.
  const needles: Record<string, string[]> = {
    saveinstance_bytecode_extract: ["268435456", "1073741824", "8MiB", "unsupported_format", "entriesTruncated", "incomplete_artifact"],
    saveinstance_retrieve: ["268435456", "incomplete_artifact", "lz4", "exportId"],
    saveinstance_export: ["3660000", "not_found", "too_large", "invalid_argument"],
    executor_execute: ["preflight_blocked", "200000", "valueTruncated"],
    remote_template: ["template_not_found", "no_traffic", "0..8", "8000"],
    remote_fire: ["250..5000", "timedOut/pending", "verify:{accepted"],
    remote_schema: ["remote_path_not_found", "no_traffic"],
    network_list: ["network-module", "unknownFields", "pagingNote"],
    scripts_search_corpus: ["no_corpus", "effectiveLimit", "scanTruncated"],
    flow_recorder: ["hookmetamethod", "preflight_blocked"],
  };
  for (const [name, orig] of Object.entries(baseline)) {
    const desc = s.cfgs.get(name)?.description ?? "";
    assert.ok(desc.length > 0, `${name} description present`);
    assert.ok(desc.length <= Math.floor(orig * 0.75), `${name} trimmed: ${desc.length} <= 75% of ${orig}`);
    for (const needle of needles[name]!) assert.ok(desc.includes(needle), `${name} keeps claim "${needle}"`);
  }
});

test("tool_search: hits truncated at ~200 chars with params, ranking intact", async () => {
  const s = await setup();
  const search = handlerOf(s.handlers, "tool_search");
  const out = textOf(await search({ query: "saveinstance_bytecode" }));
  assert.equal(out.ok, true);
  const tools = out.tools as Array<Record<string, unknown>>;
  const hit = tools.find((t) => t.name === "saveinstance_bytecode_extract");
  assert.ok(hit, "bytecode_extract hit present");
  const desc = String(hit.description ?? "");
  assert.ok(desc.length <= 201, `hit description truncated (${desc.length} chars)`);
  assert.equal(desc.charCodeAt(desc.length - 1), 0x2026, "truncation marker appended");
  assert.equal(hit.descriptionTruncated, true);
  assert.equal(typeof hit.enabled, "boolean", "enabled state preserved");
  const params = hit.params as string[];
  assert.ok(Array.isArray(params) && params.includes("exportId") && params.includes("storedPath"), `params from inputSchema: ${JSON.stringify(params)}`);

  const short = textOf(await search({ query: "executor_status" }));
  const shortTools = short.tools as Array<Record<string, unknown>>;
  const shortHit = shortTools.find((t) => t.name === "executor_status");
  assert.ok(shortHit, "executor_status hit present");
  assert.equal(shortHit.descriptionTruncated, undefined, "short descriptions unmarked");
  assert.equal(String(shortHit.description ?? "").length < 200, true);
  assert.deepEqual(shortHit.params, [], "empty schema yields empty params");

  // Regression: plain-literal schemas declaring a `shape` parameter must
  // not be unwrapped as ZodObjects (params leaked def/type/unwrap).
  for (const [query, toolName, realKeys] of [
    ["instance_tree", "instance_tree", ["shape", "root", "maxDepth"]],
    ["game_profile", "game_profile", ["shape", "action"]],
  ] as Array<[string, string, string[]]>) {
    const res = textOf(await search({ query }));
    const found = (res.tools as Array<Record<string, unknown>>).find((t) => t.name === toolName);
    assert.ok(found, `${toolName} hit present`);
    const foundParams = found.params as string[];
    for (const k of realKeys) assert.ok(foundParams.includes(k), `${toolName} params contain real key "${k}": ${JSON.stringify(foundParams)}`);
    for (const leaked of ["def", "type", "unwrap"]) assert.equal(foundParams.includes(leaked), false, `${toolName} params must not leak zod-internal "${leaked}"`);
  }

  const drawing = textOf(await search({ query: "drawing" }));
  const names = (drawing.tools as Array<{ name: string }>).map((t) => t.name);
  assert.ok(names.includes("drawing_create") && names.includes("drawing_list"), `ranking intact: ${names.join(",")}`);
});

test("LOADER_JOB_KINDS: dedicated kinds + aliases accepted by job_start, unknown still typed", async () => {
  const s = await setup();
  for (const kind of ["network_list", "network_fire", "script_grep", "registry_table", "connections_of", "upvalues", "executor_execute", "get_upvalues"]) {
    assert.ok(LOADER_JOB_KINDS.includes(kind), `${kind} in LOADER_JOB_KINDS`);
  }
  assert.equal(new Set(LOADER_JOB_KINDS).size, LOADER_JOB_KINDS.length, "no duplicate kinds");
  const jobStart = handlerOf(s.handlers, "job_start");
  const ok = textOf(await jobStart({ kind: "network_list", payload: {}, client: "Fake#1" }));
  assert.notEqual(ok.code, "unknown_job_kind", JSON.stringify(ok).slice(0, 200));
  const alias = textOf(await jobStart({ kind: "get_upvalues", payload: {}, client: "Fake#1" }));
  assert.notEqual(alias.code, "unknown_job_kind", JSON.stringify(alias).slice(0, 200));
  const before = s.calls.length;
  const bad = await jobStart({ kind: "definitely_not_a_job", payload: {} });
  assert.equal(textOf(bad).code, "unknown_job_kind");
  assert.equal(s.calls.length, before, "unknown kind never dispatches");
});

test("executor_execute: huge returned strings bounded, logs/error untouched, small values unchanged", async () => {
  const s = await setup();
  const exec = handlerOf(s.handlers, "executor_execute");

  const huge = textOf(await exec({ code: "return huge", client: "Fake#1" }));
  assert.equal(huge.ok, true);
  assert.equal(huge.valueTruncated, true);
  assert.equal(huge.valueTruncatedOriginalChars, 250_000);
  const hugeValue = unwrapDeep(huge.value) as string;
  assert.equal(typeof hugeValue, "string");
  assert.ok(hugeValue.length <= 200_100, `bounded value (${hugeValue.length} chars)`);
  assert.ok(hugeValue.endsWith("[truncated by executor_execute: original 250000 chars]"), "honest truncation marker");
  assert.deepEqual(huge.logs, EXEC_LOGS, "logs array semantics unchanged");

  const small = textOf(await exec({ code: "return small", client: "Fake#1" }));
  assert.equal(small.ok, true);
  assert.equal("valueTruncated" in small, false, "under-cap results carry no truncation flag");
  assert.equal(unwrapDeep(small.value), "hello", "under-cap value passes through unchanged");
  assert.deepEqual(small.logs, [], "logs still always present");

  const errRes = await exec({ code: "errorhuge", client: "Fake#1" });
  assert.equal(errRes.isError, true);
  const errBody = textOf(errRes);
  assert.equal(String(errBody.error ?? "").length, 250_000, "error path untouched");
  assert.equal("valueTruncated" in errBody, false);
});

// --- Phase 2: Epic2 Audit-A registration ---

const PHASE2_CLIENT_JOBS: Array<[string, Record<string, unknown>, Record<string, unknown>, string[]]> = [
  // [tool, args, expected loader payload, caps that must be scanned]
  ["http_request", { url: "https://example.test/x", method: "post", headers: { A: "b" }, body: "hi" }, { url: "https://example.test/x", method: "post", headers: { A: "b" }, body: "hi" }, ["request"]],
  ["firesignal", { path: "game.Workspace.Btn", signalName: "Clicked", args: [1, "a"] }, { path: "game.Workspace.Btn", signalName: "Clicked", args: [1, "a"] }, ["firesignal"]],
  ["replicatesignal", { path: "game.Workspace.Btn", signalName: "Triggered" }, { path: "game.Workspace.Btn", signalName: "Triggered" }, ["replicatesignal"]],
  ["fireclickdetector", { path: "game.Workspace.Det", distance: 10, event: "MouseClick" }, { path: "game.Workspace.Det", distance: 10, event: "MouseClick" }, ["fireclickdetector"]],
  ["fireproximityprompt", { path: "game.Workspace.Prompt" }, { path: "game.Workspace.Prompt" }, ["fireproximityprompt"]],
  ["firetouchinterest", { partPath: "game.Workspace.Part", targetPath: "game.Workspace.Target", toggle: false }, { partPath: "game.Workspace.Part", targetPath: "game.Workspace.Target", toggle: false }, ["firetouchinterest"]],
  ["teleport_queue_write", { code: "print(1)" }, { code: "print(1)" }, ["queue_on_teleport"]],
  ["clipboard_read", {}, {}, ["getclipboard"]],
  ["clipboard_write", { text: "copied" }, { text: "copied" }, ["setclipboard"]],
  ["crypt_op", { op: "base64encode", args: { data: "hi" } }, { op: "base64encode", args: { data: "hi" } }, ["crypt.base64encode"]],
  ["crypt_op", { op: "hash", data: "x", algorithm: "md5" }, { op: "hash", data: "x", algorithm: "md5" }, ["crypt.hash"]],
  ["getinstances", { limit: 5, offset: 2 }, { limit: 5, offset: 2 }, ["getinstances"]],
  ["getloadedmodules", { cursor: "3" }, { cursor: "3" }, ["getloadedmodules"]],
  ["getrunnablescripts", {}, {}, ["getrunnablescripts"]],
  ["compareinstances", { a: "game.A", b: "game.B" }, { a: "game.A", b: "game.B" }, ["compareinstances"]],
  ["identifyexecutor", {}, {}, ["identifyexecutor"]],
];

test("phase2: client-job tools dispatch kind==tool with exact payload when gate passes", async () => {
  for (const [tool, args, expectedPayload, caps] of PHASE2_CLIENT_JOBS) {
    const present: Record<string, string> = {};
    for (const c of caps) present[c] = "function";
    const s = await setup({ present });
    const res = await handlerOf(s.handlers, tool)({ ...args, client: "Fake#1", timeoutMs: 1234 });
    assert.equal(textOf(res).ok, true, `${tool} ok`);
    assert.equal(s.calls.length, 1, `${tool} dispatched once`);
    assert.equal(s.calls[0]!.kind, tool, `${tool} job kind == tool name`);
    assert.deepEqual(s.calls[0]!.payload, expectedPayload, `${tool} payload passthrough (client/timeout stripped)`);
    assert.deepEqual((s.calls[0]!.third as { clientKey?: string }).clientKey, "Fake#1", `${tool} targeted client`);
  }
});

test("phase2: client-job tools are capability-gated (blocked pre-dispatch when scan lacks the cap)", async () => {
  for (const [tool, args] of PHASE2_CLIENT_JOBS) {
    const s = await setup({ present: {} });
    const res = await handlerOf(s.handlers, tool)({ ...args, client: "Fake#1" });
    assert.equal(res.isError, true, `${tool} blocked`);
    assert.equal(textOf(res).code, "capability_gate_blocked", `${tool} typed gate code`);
    assert.equal(s.calls.length, 0, `${tool} never dispatched when gated`);
  }
});

test("phase2: getinstances-family limit policy + upvalues paging passthrough", async () => {
  const limited = await setup({ present: { getinstances: "function" } });
  const bad = await handlerOf(limited.handlers, "getinstances")({ limit: 0, client: "Fake#1" });
  assert.equal(bad.isError, true);
  assert.equal(textOf(bad).code, "invalid_argument");
  assert.equal(limited.calls.length, 0, "limit 0 rejected pre-dispatch");

  for (const tool of ["getloadedmodules", "getrunnablescripts"]) {
    const s2 = await setup({ present: { [tool]: "function" } });
    const r2 = await handlerOf(s2.handlers, tool)({ limit: -1, client: "Fake#1" });
    assert.equal(textOf(r2).code, "invalid_argument", `${tool} negative limit rejected`);
    assert.equal(s2.calls.length, 0);
  }

  const ups = await setup({ present: { getupvalues: "function", "debug.getupvalues": "function" } });
  const r3 = await handlerOf(ups.handlers, "upvalues")({ handle: "fn_1", offset: 2, limit: 3, client: "Fake#1" });
  assert.equal(textOf(r3).ok, true);
  assert.deepEqual(ups.calls[0]!.payload, { handle: "fn_1", offset: 2, limit: 3 }, "upvalues offset/limit reach the loader");
});

test("phase2: LOADER_JOB_KINDS gains the 15 Audit-A loader kinds (file_* are server-side, not loader kinds)", async () => {
  for (const kind of ["http_request", "firesignal", "fireclickdetector", "fireproximityprompt", "firetouchinterest", "replicatesignal", "teleport_queue_write", "clipboard_read", "clipboard_write", "crypt_op", "getinstances", "getloadedmodules", "getrunnablescripts", "compareinstances", "identifyexecutor"]) {
    assert.ok(LOADER_JOB_KINDS.includes(kind), `${kind} in LOADER_JOB_KINDS`);
  }
  for (const notKind of ["file_read", "file_write", "file_list"]) {
    assert.equal(LOADER_JOB_KINDS.includes(notKind), false, `${notKind} is server-side, not a loader kind`);
  }
  assert.equal(new Set(LOADER_JOB_KINDS).size, LOADER_JOB_KINDS.length, "no duplicate kinds");
});

test("phase2: screenshot executor path reshapes to hostScreenshot-like image+JSON content", async () => {
  const s = await setup({ present: { screenshot: "function" } });
  const res = await handlerOf(s.handlers, "screenshot")({});
  assert.equal(res.isError, undefined);
  assert.equal(res.content.length, 2);
  assert.equal(res.content[0]!.type, "image");
  assert.equal(res.content[0]!.data, "QUJD");
  assert.equal(res.content[0]!.mimeType, "image/png");
  const meta = JSON.parse(res.content[1]!.text ?? "{}") as Record<string, unknown>;
  assert.equal(meta.ok, true);
  assert.equal(meta.base64, "QUJD");
  assert.equal(meta.dataBase64, "QUJD");
  assert.equal(meta.mimeType, "image/png");
  assert.equal(meta.width, 800);
  assert.equal(meta.height, 600);
  assert.equal(meta.source, "executor");
  assert.match(String(meta.id ?? ""), /^shot_/);
  const value = meta.value as Record<string, unknown>;
  assert.equal(value.base64, "QUJD", "value.base64 present for screenshot_diff");
  assert.equal(value.dataBase64, "QUJD");
  assert.equal(s.calls.filter((c) => c.kind === "screenshot").length, 1, "executor screenshot job dispatched");
  assert.deepEqual(s.hostCalls, [], "host capture untouched on executor path");
});

test("phase2: screenshot executor failures surface as-is (no silent host fallback); unscanned routes to host", async () => {
  const jobErr = await setup({ present: { screenshot: "function" }, screenshot: { ok: false, error: "screenshot job exploded" } });
  const r1 = await handlerOf(jobErr.handlers, "screenshot")({});
  assert.equal(r1.isError, true);
  assert.match(String(textOf(r1).error ?? ""), /screenshot job exploded/);
  assert.equal(r1.content[0]!.type, "text", "no image block on executor failure");
  assert.deepEqual(jobErr.hostCalls, [], "host capture not attempted after executor-path selection");

  const softFail = await setup({ present: { screenshot: "function" }, screenshot: { ok: true, value: { ok: false, error: "missing capability: takescreenshot" } } });
  const r2 = await handlerOf(softFail.handlers, "screenshot")({});
  assert.equal(r2.isError, true);
  assert.match(String(textOf(r2).error ?? ""), /missing capability/);
  assert.deepEqual(softFail.hostCalls, [], "loader soft-fail also surfaces as-is");

  const hostPath = await setup({ present: {} });
  const r3 = await handlerOf(hostPath.handlers, "screenshot")({});
  assert.equal(hostPath.calls.filter((c) => c.kind === "screenshot").length, 0, "no executor job when capture API unscanned");
  assert.ok(hostPath.hostCalls.includes("listRoblox"), "host path taken when unscanned");
  assert.notEqual(r3.content[0]!.type, "image", "host path with no window errors instead of fabricating an image");
});

test("phase2: file_read/file_write/file_list over a real VirtualFS (deps seam) with typed errors", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "rblx-epic2-fs-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const s = await setup({ vfs: new VirtualFS(dir) });

  const w = textOf(await handlerOf(s.handlers, "file_write")({ path: "notes/a.txt", content: "hello" }));
  assert.equal(w.ok, true);
  assert.equal(w.confirmationTier, "mutating", "file_write carries the mutating tier decoration");
  const r = textOf(await handlerOf(s.handlers, "file_read")({ path: "notes/a.txt" }));
  assert.deepEqual(r, { ok: true, content: "hello" });
  const l = textOf(await handlerOf(s.handlers, "file_list")({ path: "notes" }));
  assert.equal(l.ok, true);
  assert.deepEqual(l.entries, ["notes/a.txt"]);
  const rootList = textOf(await handlerOf(s.handlers, "file_list")({}));
  assert.equal(rootList.ok, true);
  assert.ok((rootList.entries as string[]).includes("notes/a.txt"), "root listing is recursive");

  const trav = await handlerOf(s.handlers, "file_read")({ path: "../secret.txt" });
  assert.equal(trav.isError, true);
  assert.equal(textOf(trav).code, "traversal", "VFS traversal code passes through");
  const missing = await handlerOf(s.handlers, "file_read")({ path: "nope.txt" });
  assert.equal(textOf(missing).code, "not_found", "VFS not_found passes through");
  const noPath = await handlerOf(s.handlers, "file_write")({ path: "x.txt" });
  assert.equal(textOf(noPath).code, "invalid_argument", "missing content rejected typed");
});

test("phase2: file_* resolve the bridge /fs sandbox when no deps seam is supplied", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "rblx-epic2-bridgefs-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const s = await setup({ bridgeVfs: new VirtualFS(dir) });
  const w = textOf(await handlerOf(s.handlers, "file_write")({ path: "b.txt", content: "via-bridge" }));
  assert.equal(w.ok, true);
  const r = textOf(await handlerOf(s.handlers, "file_read")({ path: "b.txt" }));
  assert.equal(r.content, "via-bridge");
});

test("phase2: confirmation tiers for the new tools", () => {
  for (const tool of ["firesignal", "fireclickdetector", "fireproximityprompt", "firetouchinterest", "replicatesignal", "teleport_queue_write", "clipboard_write", "file_write", "http_request"]) {
    assert.equal(tierForTool(tool), "mutating", `${tool} is mutating`);
  }
  for (const tool of ["crypt_op", "clipboard_read", "file_read", "file_list", "getinstances", "getloadedmodules", "getrunnablescripts", "compareinstances", "identifyexecutor"]) {
    assert.equal(tierForTool(tool), "read-only", `${tool} stays read-only`);
  }
});
