// Static checks over roblox/loader.lua for the fix18 gated jobs + scan parity:
// 121-name unc-proof scan (25 dotted probes), CLIENT_KEY "#rand4" suffix,
// Drawing / WebSocket / getconnections / GC scan / gethui / saveinstance /
// telemetry / instance mutation handlers. The loader is Luau and is never
// compiled by tsc, so these assertions pin the contract text only.
// Run: node --experimental-strip-types --test test/loader-fix18-static.test.ts
// Erasable TS only (type annotations / `as`) so Node's strip-types runs it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root: string = resolve(import.meta.dirname, "..");
const loaderPath: string = resolve(root, "roblox", "loader.lua");
const src: string = readFileSync(loaderPath, "utf8");
const polySrc: string = readFileSync(resolve(root, "roblox", "polyfills.lua"), "utf8");
const unc: any = JSON.parse(readFileSync(resolve(root, "test", "fixtures", "unc-proof.json"), "utf8"));
const uncNames: string[] = (unc.items as any[]).map((i: any) => i.name as string);

function mustIdx(marker: string, from: number = 0): number {
  const i: number = src.indexOf(marker, from);
  assert.ok(i >= 0, `expected loader.lua to contain: ${marker}`);
  return i;
}

function slice(fromMarker: string, toMarker: string): string {
  const start: number = mustIdx(fromMarker);
  const end: number = mustIdx(toMarker, start + fromMarker.length);
  assert.ok(end > start, `${fromMarker} precedes ${toMarker}`);
  return src.slice(start, end);
}

function catalogNames(): string[] {
  const start: number = mustIdx("local CATALOG = {");
  const end: number = mustIdx("\n}\n", start);
  const block: string = src.slice(start, end);
  return [...block.matchAll(/"([^"]+)"/g)].map((m: RegExpMatchArray) => m[1] as string);
}

// ---------------------------------------------------------------------------
// Handler registrations
// ---------------------------------------------------------------------------

const FIX18_KINDS: string[] = [
  "drawing_create", "drawing_update", "drawing_remove", "drawing_list",
  "ws_connect", "ws_send", "ws_poll", "ws_close",
  "getconnections", "gc_scan", "search_gc", "saveinstance_export",
  "telemetry", "instance_set_properties", "instance_create", "instance_destroy",
  "gethui_tree",
];

test("fix18 static: all drawing/ws/connections/gc/save/telemetry/mutation HANDLERS registered", () => {
  for (const kind of FIX18_KINDS) {
    const re = new RegExp("HANDLERS\\." + kind + "\\s*=");
    assert.match(src, re, `HANDLERS.${kind} registered`);
  }
  // Function-shaped registrations (gc_scan/search_gc share one handler fn).
  for (const kind of ["drawing_create", "drawing_update", "drawing_remove", "drawing_list",
    "ws_connect", "ws_send", "ws_poll", "ws_close", "getconnections",
    "saveinstance_export", "telemetry", "instance_set_properties",
    "instance_create", "instance_destroy"]) {
    assert.match(src, new RegExp("HANDLERS\\." + kind + "\\s*=\\s*function\\s*\\("), `${kind} is a function handler`);
  }
  assert.match(src, /HANDLERS\.gc_scan\s*=\s*gcScanHandler/);
  assert.match(src, /HANDLERS\.search_gc\s*=\s*gcScanHandler/);
  assert.match(src, /HANDLERS\.instance_tree\s*=\s*jobInstanceTree/, "instance_tree preserved");
  assert.match(src, /HANDLERS\.gethui_tree\s*=\s*function/, "gethui_tree registered");
});

test("fix18 static: fix18 handlers sit before dispatchJob and dispatch wiring untouched", () => {
  const dispatchIdx: number = mustIdx("local function dispatchJob(");
  for (const kind of FIX18_KINDS) {
    const idx: number = src.indexOf(`HANDLERS.${kind} =`);
    assert.ok(idx >= 0 && idx < dispatchIdx, `${kind} precedes dispatchJob`);
  }
  assert.match(src, /local handler = HANDLERS\[kind\]/, "dispatch still resolves via HANDLERS");
  const pollIdx: number = mustIdx("-- Poll loop: GET /poll");
  assert.ok(mustIdx("HANDLERS.instance_destroy = function") < pollIdx, "mutation handlers precede poll loop");
});

// ---------------------------------------------------------------------------
// 121-name scan parity
// ---------------------------------------------------------------------------

test("fix18 static: CATALOG is exactly the 121 unc-proof names, in order, 25 dotted", () => {
  assert.equal(uncNames.length, 121, "unc-proof.json carries 121 items");
  const cat: string[] = catalogNames();
  assert.equal(cat.length, 121, "CATALOG has 121 entries");
  assert.deepEqual(cat, uncNames, "CATALOG matches unc-proof items[].name exactly, in order");
  assert.equal(cat.filter((n: string) => n.includes(".")).length, 25, "25 dotted namespace probes");
  assert.equal(cat.filter((n: string) => !n.includes(".")).length, 96, "96 plain globals");
  // No duplicates.
  assert.equal(new Set(cat).size, 121);
});

test("fix18 static: dotted spot checks crypt.hash / syn.request / Drawing.new / WebSocket.connect", () => {
  const cat: string[] = catalogNames();
  for (const dotted of ["crypt.hash", "syn.request", "Drawing.new", "WebSocket.connect",
    "Drawing.Fonts", "cache.invalidate", "debug.getproto", "crypt.base64encode"]) {
    assert.ok(cat.includes(dotted), `CATALOG contains dotted probe ${dotted}`);
  }
  for (const plain of ["getgc", "getconnections", "gethui", "Drawing", "WebSocket", "identifyexecutor"]) {
    assert.ok(cat.includes(plain), `CATALOG contains plain global ${plain}`);
  }
});

test("fix18 static: dotted probe requires parent table typeof, then member read in pcall", () => {
  const probe: string = slice("local function probeDottedMember(name)", "local function scanCapabilities()");
  assert.match(probe, /string\.find\(name, "\.", 1, true\)/, "dotted split on first dot (plain find)");
  assert.match(probe, /resolveName\(head\)/, "parent resolved via resolveName");
  assert.match(probe, /typeofSafe\(parent\) ~= "table"/, "parent must be a table");
  assert.match(probe, /parent_missing/, "missing parent reported distinctly");
  assert.match(probe, /pcall\(function\(\) return parent\[member\] end\)/, "member read inside pcall (metatable-safe)");
});

test("fix18 static: scanCapabilities probes dotted via helper, globals via resolveName, additive report shape", () => {
  const scan: string = slice("local function scanCapabilities()", "local function scanAndPost()");
  assert.match(scan, /probeDottedMember\(name\)/, "dotted names go through probeDottedMember");
  assert.match(scan, /resolveName\(name\)/, "plain names resolve as globals");
  assert.match(scan, /present\[name\] = typeofSafe\(v\)/, "present keys are canonical names with typeof");
  assert.match(scan, /scanCount = #CATALOG/, "raw.scanCount is the 121 parity count");
  assert.match(scan, /legacyCount = #LEGACY_CATALOG/, "legacy extras counted separately, never in scanCount");
  assert.match(scan, /totalProbed = #allNames/);
  assert.match(scan, /parentMissing/, "parent-missing dotted names listed additively");
  // Report shape preserved.
  assert.match(scan, /executor = executor/);
  assert.match(scan, /scannedAt = osDateISO\(\)/);
  assert.match(scan, /present = present/);
  assert.match(scan, /missing = missing/);
  assert.match(scan, /raw = raw/);
  // Legacy extras exist but are a separate table.
  assert.match(src, /local LEGACY_CATALOG = \{/);
  assert.match(src, /"VirtualInputManager"/, "legacy VIM/keypress gates still probed");
  assert.match(src, /"WebSocket\.new"/, "legacy WS factory still probed");
  assert.match(src, /"saveinstance"/, "saveinstance still probed");
});

test("fix18 static: scan report uses suffixed CLIENT_KEY in body and %23-encoded query", () => {
  const scanPost: string = slice("local function scanAndPost()", "local function readonlyChildren");
  assert.match(scanPost, /report\.client_key\s*=\s*CLIENT_KEY/);
  assert.match(scanPost, /"\/capabilities\?client_key="\s*\.\.\s*CLIENT_KEY_ENC/);
});

// ---------------------------------------------------------------------------
// CLIENT_KEY suffix
// ---------------------------------------------------------------------------

test("fix18 static: CLIENT_KEY keeps unknown literal, then appends #rand4 once before encoding", () => {
  assert.match(src, /local CLIENT_KEY\s*=\s*"unknown"/, "unknown literal preserved (loader-static pins it)");
  assert.match(src, /CLIENT_KEY = CLIENT_KEY \.\. "#" \.\. suffix/, "suffix appended with # separator");
  assert.match(src, /math\.randomseed\(seed\)/, "seeded once");
  assert.match(src, /os\.time\(\) \+ math\.floor\(os\.clock\(\) \* 1000\)/, "seed from os.time+clock");
  assert.match(src, /math\.random\(1000, 9999\)/, "4-digit random");
  assert.match(src, /string\.format\("%04d"/, "zero-padded 4 digits");
  const litIdx: number = mustIdx('local CLIENT_KEY = "unknown"');
  const suffixIdx: number = mustIdx('CLIENT_KEY = CLIENT_KEY .. "#" .. suffix', litIdx);
  const encIdx: number = mustIdx("local CLIENT_KEY_ENC = urlEncode(CLIENT_KEY)", suffixIdx);
  const pollIdx: number = mustIdx('"/poll?client_key="', encIdx);
  assert.ok(litIdx < suffixIdx && suffixIdx < encIdx && encIdx < pollIdx,
    "order: literal -> #suffix -> urlEncode -> poll URL (# becomes %23 on the wire)");
  assert.match(src, /STATE\.clientKey = CLIENT_KEY/, "STATE captures suffixed key");
  assert.match(src, /STATE\.sessionKey = CLIENT_KEY \.\. "@" \.\. osDateISO\(\)/);
});

// ---------------------------------------------------------------------------
// Drawing jobs
// ---------------------------------------------------------------------------

test("fix18 static: drawing_* gated on Drawing.new (typeof before call), caps + scalar props", () => {
  const gate: string = slice("local function requireDrawingNew()", "-- Apply scalar props");
  assert.match(gate, /resolveName\("Drawing\.new"\)/);
  assert.match(gate, /isFunctionValue\(newFn\)/, "typeof/isFunction gate before any call");
  assert.match(gate, /error\("missing capability: Drawing\.new", 0\)/, "structured missing-capability error, never faked");

  const create: string = slice("HANDLERS.drawing_create = function", "HANDLERS.drawing_update = function");
  assert.match(create, /requireDrawingNew\(\)/);
  assert.match(src, /local DRAWING_MAX_OBJECTS = 64/, "cap constant in shared fix18 constants block");
  assert.match(create, /if live >= DRAWING_MAX_OBJECTS/, "live-object cap enforced");
  assert.match(create, /pcall\(newFn, drawType\)/, "Drawing.new called only under pcall after gate");
  assert.match(create, /STATE\.drawings\[id\] = \{/);
  assert.match(create, /STATE\.drawingSeq = STATE\.drawingSeq \+ 1/);

  const apply: string = slice("local function drawingApplyProps", "HANDLERS.drawing_create = function");
  assert.match(apply, /tv ~= "boolean" and tv ~= "number" and tv ~= "string"/, "scalar props only");
  assert.match(apply, /pcall\(function\(\) obj\[propName\] = value end\)/, "per-prop pcall write");
  assert.match(apply, /unsupported property value type/, "non-scalar per-prop error");

  const remove: string = slice("HANDLERS.drawing_remove = function", "HANDLERS.drawing_list = function");
  assert.match(remove, /requireDrawingNew\(\)/);
  assert.match(remove, /unknown drawing id/);
  assert.match(remove, /rec\.obj:Destroy\(\)/, "Destroy under handler");
  assert.match(remove, /STATE\.drawings\[id\] = nil/, "slot freed");

  assert.match(src, /HANDLERS\.drawing_update = function/, "drawing_update registered");
  assert.match(src, /HANDLERS\.drawing_list = function/, "drawing_list registered");
});

// ---------------------------------------------------------------------------
// WebSocket jobs
// ---------------------------------------------------------------------------

test("fix18 static: ws_* gated on WebSocket.connect then WebSocket.new, capped buffer", () => {
  const factory: string = slice("local function resolveWebSocketFactory()", "local function wsPushMessage");
  assert.match(factory, /resolveName\("WebSocket\.connect"\)/, "connect tried first");
  assert.match(factory, /resolveName\("WebSocket\.new"\)/, "new as fallback");
  assert.match(factory, /isFunctionValue\(connectFn\)/);
  assert.match(factory, /isFunctionValue\(newFn\)/);
  assert.match(factory, /missing capability: WebSocket\.connect \(WebSocket\.new also unavailable\)/);

  assert.match(src, /local WS_MAX_SOCKETS = 16/);
  assert.match(src, /local WS_MESSAGE_CAP = 200/);
  assert.match(src, /local WS_POLL_MAX = 200/);

  const connect: string = slice("HANDLERS.ws_connect = function", "HANDLERS.ws_send = function");
  assert.match(connect, /requireWebSocketFactory\(\)/);
  assert.match(connect, /string\.sub\(url, 1, 5\) ~= "ws:\/\/" and string\.sub\(url, 1, 6\) ~= "wss:\/\/" /, "ws:// or wss:// only");
  assert.match(connect, /pcall\(factory, url\)/, "factory called under pcall after gate");
  assert.match(connect, /STATE\.websockets\[id\] = rec/);

  const push: string = slice("local function wsPushMessage", "-- Attach OnMessage");
  assert.match(push, /#rec\.messages >= WS_MESSAGE_CAP/, "message buffer cap with drop-oldest");
  assert.match(push, /rec\.dropped/, "dropped counted");

  const close: string = slice("HANDLERS.ws_close = function", "-- getconnections: gated");
  assert.match(close, /rec\.sock:Close/, "Close invoked");
  assert.match(close, /STATE\.websockets\[id\] = nil/, "state removed on close");

  assert.match(src, /HANDLERS\.ws_send = function/);
  assert.match(src, /HANDLERS\.ws_poll = function/);
  assert.match(src, /rec\.sock:Send\(data\)/, "send via socket under handler");
  assert.match(src, /OnMessage/, "incoming messages tapped via OnMessage when present");
});

// ---------------------------------------------------------------------------
// getconnections / GC scan / saveinstance / gethui
// ---------------------------------------------------------------------------

test("fix18 static: getconnections gated, read-only descriptors, connection.Function never called", () => {
  const block: string = slice("HANDLERS.getconnections = function", "-- GC scan (gc_scan");
  assert.match(block, /resolveName\("getconnections"\)/);
  assert.match(block, /isFunctionValue\(gcsFn\)/);
  assert.match(block, /error\("missing capability: getconnections", 0\)/);
  assert.match(block, /pcall\(gcsFn, signal\)/, "getconnections called under pcall after gate");
  assert.match(src, /local CONNECTIONS_CAP = 200/, "cap constant in shared fix18 constants block");
  assert.match(block, /#descriptors >= CONNECTIONS_CAP/, "descriptor cap");
  assert.match(block, /pcall\(function\(\) return conn\.Function end\)/, "Function read in pcall only");
  assert.ok(!/conn\.Function\s*\(/.test(block), "connection.Function is NEVER called");
  assert.ok(!/:Fire\(|:Disconnect\(/.test(block), "Fire/Disconnect never invoked");
  assert.match(block, /connection\.Function is never called/);
});

test("fix18 static: gc_scan/search_gc gated on getgc, histogram + capped sample, closures never called", () => {
  // End at the serializer section header: the built-in serializer (which
  // legitimately writes via scan-gated writefile/appendfile) follows gcScanHandler.
  const block: string = slice("local function gcScanHandler(payload)", "-- saveinstance_export: built-in pure-Luau serializer");
  assert.match(block, /resolveName\("getgc"\)/);
  assert.match(block, /isFunctionValue\(getgcFn\)/);
  assert.match(block, /error\("missing capability: getgc", 0\)/);
  assert.match(block, /pcall\(getgcFn, includeTables\)/, "getgc(includeTables) under pcall");
  assert.match(block, /okGc, heap = pcall\(getgcFn\)/, "no-arg fallback for executors without the param");
  assert.match(src, /local GC_SCAN_ENTRY_CAP = 200000/, "cap constant in shared fix18 constants block");
  assert.match(src, /local GC_SAMPLE_MAX = 200/);
  assert.match(block, /histogram\[t\] = \(histogram\[t\] or 0\) \+ 1/, "type histogram");
  assert.match(block, /pcall\(serializeValue, v, 2, \{\}\)/, "sample values serialized read-only");
  assert.match(block, /never called/, "sampled functions described, never executed");
  assert.match(block, /typeFilter/, "optional type filter");
  assert.ok(!/writefile/.test(block), "gc scan never writes");
});

test("fix18 static: saveinstance_export is the built-in serializer (design D1/D4/D6), executor only as scan-gated fallback", () => {
  const block: string = slice("HANDLERS.saveinstance_export = function", "-- telemetry:");
  // Built-in pure-Luau serializer runs under pcall; executor saveinstance()
  // is only the scan-gated arg-free fallback inside siRunExecutor.
  assert.match(block, /pcall\(siRunBuiltin, ctx\)/, "built-in serializer runs under pcall");
  assert.match(block, /siRunExecutor\(ctx, attempts\)/, "executor fallback exists");
  assert.match(src, /resolveName\("saveinstance"\)/, "executor detection is scan-gated (siRunExecutor)");
  assert.match(src, /pcall\(saveFn\)/, "executor called arg-free under pcall");
  assert.match(block, /serializer_unavailable/, "typed serializer_unavailable failure");
  assert.match(block, /export_in_progress/, "single-flight export guard");
  assert.match(block, /siFailureResult\(/, "typed failure result (five-code taxonomy)");
  assert.match(block, /siProgress\(/, "progress rides existing /log");
  // FS-slice transport (D6): the handler itself never calls writefile(
  // directly — slices go through siSinkEmit/siSinkFlush — but scan-gated
  // writefile/appendfile prove the primary transport in the serializer.
  assert.ok(!/writefile\s*\(/.test(block), "handler does not call writefile( directly (sink does)");
  assert.match(src, /resolveName\("writefile"\)/, "writefile scan-gated for FS slices");
  assert.match(src, /resolveName\("appendfile"\)/, "appendfile scan-gated for FS slices");
  assert.match(src, /pcall\(ctx\.writeFn, ctx\.artifactPath, chunk\)/, "first slice via writefile");
  assert.match(src, /pcall\(ctx\.appendFn, ctx\.artifactPath, chunk\)/, "later slices via appendfile");
  assert.match(src, /siEmitChunk\(ctx, "END", "<\/roblox>"\)/, "binary END chunk written");
  // Legacy bounded-inventory helper retained for older static consumers, but
  // the serializer histogram now respects maxInstances (no fixed 50k cap).
  assert.match(src, /local function buildInventorySummary\(\)/);
  assert.match(src, /INVENTORY_SUMMARY_CAP = 50000/, "legacy fallback histogram cap retained");
  assert.match(src, /byClass = counts/, "legacy fallback is counts-only histogram");
  assert.match(src, /local function siHistogram\(ctx\)/, "serializer histogram exists");
  assert.match(src, /counted >= ctx\.maxInstances/, "serializer histogram capped by maxInstances, not 50k");
});

test("fix18 static: gethui_tree gated on gethui, Instance-checked, root mode supported in jobInstanceTree", () => {
  const tree: string = slice("local function jobInstanceTree(payload)", "HANDLERS.instance_search = function");
  assert.match(tree, /payload\.root == "gethui"/, "instance_tree root=gethui routes to gethui");
  assert.match(tree, /resolveName\("gethui"\)/);
  assert.match(tree, /isFunctionValue\(gethuiFn\)/);
  assert.match(tree, /error\("missing capability: gethui", 0\)/);
  assert.match(tree, /pcall\(gethuiFn\)/, "gethui called under pcall after gate");
  assert.match(tree, /isInstanceValue\(hui\)/, "result type-checked as Instance");
  assert.match(tree, /missing capability: game \(DataModel global not available\)/, "game guard preserved for default root");
  const alias: string = slice("HANDLERS.gethui_tree = function", "HANDLERS.instance_search = function");
  assert.match(alias, /payload\.root = "gethui"/, "alias defaults root to gethui");
  assert.match(alias, /jobInstanceTree\(payload\)/);
});

// ---------------------------------------------------------------------------
// Telemetry
// ---------------------------------------------------------------------------

test("fix18 static: telemetry returns fps/pingMs/memoryKb with named sources, honest unavailable", () => {
  const block: string = slice("HANDLERS.telemetry = function", "-- Instance mutation:");
  assert.match(block, /fps = nil/);
  assert.match(block, /pingMs = nil/);
  assert.match(block, /memoryKb = nil/);
  assert.match(block, /sources = \{ fps = "unavailable", pingMs = "unavailable", memoryKb = "unavailable" \}/,
    "unavailable values stay nil with source=unavailable (never faked)");
  // Sources, all pcall/type-gated.
  assert.match(block, /resolveName\("getfps"\)/);
  assert.match(block, /FramesPerSecond/, "Stats FPS fallback");
  assert.match(block, /GetRealPhysicsFPS/, "Workspace physics FPS fallback");
  assert.match(block, /resolveName\("getping"\)/);
  assert.match(block, /GetNetworkPing\(\)/, "LocalPlayer ping fallback (seconds -> ms)");
  assert.match(block, /resolveName\("getmemoryusage"\)/, "executor memory source probed");
  assert.match(block, /pcall\(function\(\) return gcinfo end\)/, "gcinfo read pcall-isolated");
  assert.match(block, /GetTotalMemoryUsageMb\(\)/, "Stats memory fallback (MB -> KB)");
  assert.match(block, /out\.sources\.fps = fpsSrc/);
  assert.match(block, /out\.sources\.pingMs = pingSrc/);
  assert.match(block, /out\.sources\.memoryKb = memSrc/);
});

// ---------------------------------------------------------------------------
// Instance mutation
// ---------------------------------------------------------------------------

test("fix18 static: instance_set_properties per-key pcall writes, capped, game root refused", () => {
  const block: string = slice("HANDLERS.instance_set_properties = function", "HANDLERS.instance_create = function");
  assert.match(block, /payload = payloadTable\(payload\)/);
  assert.match(block, /if GAME == nil then\s*\n\s*error\("missing capability: game/);
  assert.match(block, /refusing to mutate the DataModel root/);
  assert.match(src, /local MUTATION_MAX_PROPERTIES = 100/, "cap constant in shared fix18 constants block");
  assert.match(block, /processed >= MUTATION_MAX_PROPERTIES/, "property cap enforced");
  assert.match(block, /pcall\(function\(\) inst\[propName\] = value end\)/, "per-key pcall write");
  assert.match(block, /results\[propName\] = \{ ok = false, error = /, "per-key error results");
  assert.match(block, /decodePropertyValue\(rawValue\)/, "typed values decoded before write");
  assert.match(block, /undo ledger/, "client-side undo explicitly not tracked");
});

test("fix18 static: instance_create gates Instance.new, parents last, refuses DataModel", () => {
  const block: string = slice("HANDLERS.instance_create = function", "HANDLERS.instance_destroy = function");
  assert.match(block, /missing payload field: className/);
  assert.match(block, /refusing to create a DataModel instance/);
  assert.match(block, /missing capability: Instance\.new/);
  assert.match(block, /isFunctionValue\(safeIndex\(InstanceCtor, "new"\)\)/, "Instance.new typeof-gated");
  assert.match(block, /pcall\(function\(\) return InstanceCtor\.new\(className\) end\)/, "create under pcall after gate");
  assert.match(block, /inst\.Parent = parent/, "parented last");
  assert.match(block, /processed >= MUTATION_MAX_PROPERTIES/, "initial props capped");
  assert.match(block, /use className\/parentPath fields for ClassName\/Parent/, "ClassName/Parent writes refused");
});

test("fix18 static: instance_destroy refuses the DataModel root, destroys under pcall", () => {
  const block: string = slice("HANDLERS.instance_destroy = function", "-- Poll loop: GET /poll");
  assert.match(block, /refusing to destroy the DataModel root/);
  assert.match(block, /instanceClass\(inst\) == "DataModel"/);
  assert.match(block, /pcall\(function\(\) return inst:Destroy\(\) end\)/);
  assert.match(block, /destroyed = true/);
  assert.match(block, /cannot be destroyed/, "empty path error names the root rule");
});

// ---------------------------------------------------------------------------
// Preservation: prior handlers, empty-Headers, service probe, polyfill shells
// ---------------------------------------------------------------------------

test("fix18 static: prior handler kinds intact (additive only)", () => {
  const PRIOR: string[] = [
    "execute", "scan", "instance_tree", "instance_search", "remote_list",
    "remote_spy_start", "remote_spy_stop", "remote_events", "script_list",
    "script_search", "script_decompile", "screenshot", "click", "key_press",
    "type_text", "console_read", "console_clear", "snapshot_take", "wait_for",
    "shutdown", "game_info", "teleport_to_place", "server_hop", "remote_spy_poll",
    "instance_properties", "instance_find", "class_histogram", "services_inventory",
    "shadow_start", "shadow_stop", "shadow_events", "bindable_listen",
    "services_list", "modules_list", "module_dump", "tags_attributes",
    "gui_buttons", "nil_instances", "script_bytecode",
  ];
  for (const kind of PRIOR) {
    const re = new RegExp("HANDLERS\\." + kind + "\\s*=");
    assert.match(src, re, `HANDLERS.${kind} still registered`);
  }
});

test("fix18 static: empty-Headers Solara guard and FindService-only service probes intact", () => {
  assert.match(src, /if next\(headers\) ~= nil then opts\.Headers = headers end/);
  const services: string = slice("HANDLERS.services_inventory = function", "HANDLERS.remote_list = function");
  assert.ok(!/GetService/.test(services), "services_inventory never creates services via GetService");
  assert.match(services, /GAME:FindService\(n\)/);
  const slist: string = slice("HANDLERS.services_list = function", "HANDLERS.modules_list = function");
  assert.ok(!/GetService/.test(slist), "services_list never calls GetService");
  assert.match(slist, /GAME:FindService\(n\)/);
});

test("fix18 static: polyfills unchanged shells + scan parity note (no behavior change)", () => {
  assert.match(polySrc, /SCAN PARITY NOTE/, "polyfills header documents scan parity");
  assert.match(polySrc, /assignGlobal\("Drawing", \{\}\)/, "Drawing shell unchanged");
  assert.match(polySrc, /assignGlobal\("WebSocket", \{\}\)/, "WebSocket shell unchanged");
  assert.ok(polySrc.includes("syn.request"), "syn.request alias note present");
  assert.ok(!/pollLoop|dispatchJob|httpPostJson/.test(polySrc), "polyfills stay standalone (no poll/dispatch coupling; header comment may mention /poll)");
});
