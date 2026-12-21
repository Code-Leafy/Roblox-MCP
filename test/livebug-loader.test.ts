// Static regression checks over roblox/loader.lua for the loader-side fixes of
// the live-test bug list (docs/live-test-bugs.md) owned by A0-Loader:
// MB-05/06/07/08/09/10/11/13/14/18/19/22/23/34/37/38/39/41/43/45/47/49/51.
// The loader is Luau and is never compiled by tsc, so these assertions pin the
// contract text (no Luau runtime available in this environment).
// Run: node --experimental-strip-types --test test/livebug-loader.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root: string = resolve(import.meta.dirname, "..");
const src: string = readFileSync(resolve(root, "roblox", "loader.lua"), "utf8");

function mustIdx(marker: string, from: number = 0): number {
  const i: number = src.indexOf(marker, from);
  assert.ok(i >= 0, `expected loader.lua to contain: ${marker}`);
  return i;
}

function sliceBetween(fromMarker: string, toMarker: string): string {
  const start: number = mustIdx(fromMarker);
  const end: number = mustIdx(toMarker, start + fromMarker.length);
  assert.ok(end > start, `${fromMarker} precedes ${toMarker}`);
  return src.slice(start, end);
}

function has(block: string, snippet: string, label?: string): void {
  assert.ok(block.includes(snippet), label ?? `expected snippet: ${snippet}`);
}

// ---------------------------------------------------------------------------
// Regions
// ---------------------------------------------------------------------------
const resolveBlock: string = sliceBetween("local function resolveInstancePath(pathStr)", "local function buildInstanceTree(root");
const treeBlock: string = sliceBetween("local function buildInstanceTree(root", "local function getDescendantsList(root)");
const jobTreeBlock: string = sliceBetween("local function jobInstanceTree(payload)", "HANDLERS.instance_tree = jobInstanceTree");
const searchBlock: string = sliceBetween("HANDLERS.instance_search = function", "local EXPLORER_MAX_PROPS = 200");
const remoteListBlock: string = sliceBetween("HANDLERS.remote_list = function", "HANDLERS.network_list = function");
const networkListBlock: string = sliceBetween("HANDLERS.network_list = function", "-- remote_fire: fire a RemoteEvent");
const fireBlock: string = sliceBetween("HANDLERS.remote_fire = function", "-- Remote spy");
const networkFireBlock: string = sliceBetween("HANDLERS.network_fire = function", "-- Remote spy");
const spyEventsBlock: string = sliceBetween("HANDLERS.remote_events = function", "-- Shadow jobs: hook-free additive listeners");
const shadowPushBlock: string = sliceBetween("local function shadowPushEntry", "-- Disconnect + clear a path->connection map");
const scriptListBlock: string = sliceBetween("HANDLERS.script_list = function", "HANDLERS.script_search = function");
const decompileBlock: string = sliceBetween("HANDLERS.script_decompile = function", "HANDLERS.script_grep = function");
const registryBlock: string = sliceBetween("HANDLERS.registry_table = function", "HANDLERS.connections_of = function");
const upvaluesBlock: string = sliceBetween("HANDLERS.upvalues = function", "HANDLERS.get_upvalues = HANDLERS.upvalues");
const clickBlock: string = sliceBetween("HANDLERS.click = function", "HANDLERS.key_press = function");
const typeBlock: string = sliceBetween("HANDLERS.type_text = function", "-- Console / snapshot / wait / scan");
const consoleBlock: string = sliceBetween("HANDLERS.console_read = function", "HANDLERS.console_clear = function");
const snapshotBlock: string = sliceBetween("HANDLERS.snapshot_take = function", "HANDLERS.wait_for = function");
const waitBlock: string = sliceBetween("HANDLERS.wait_for = function", "-- Round2 gated jobs (fpscap / thread identity / actors / metatable");
const gameInfoBlock: string = sliceBetween("HANDLERS.game_info = function", "-- Teleport helpers (TeleportService).");
const spyPollBlock: string = sliceBetween("HANDLERS.remote_spy_poll = function", "local DISCOVER_MAX_LIMIT = 500");
const drawingBlock: string = sliceBetween("HANDLERS.drawing_list = function", "-- WebSocket jobs: ws_connect / ws_send / ws_poll / ws_close.");
const uiBlock: string = sliceBetween("HANDLERS.ui_text = function", "-- Heap string harvest (heap_strings): gated on getgc.");
const findBlock: string = sliceBetween("HANDLERS.instance_find = function", "-- [explorer:class_histogram]");
const provenanceBlock: string = sliceBetween("HANDLERS.script_provenance = function", "HANDLERS.status_pill");
const cacheHelperBlock: string = sliceBetween("-- Bounded snapshot caches.", "-- Deterministic ordering + offset paging");
const pagingHelperBlock: string = sliceBetween("-- Deterministic ordering + offset paging for list-style jobs", "-- Client identity.");
// AI-assistance jobs (Epic 1): function-handle store + inspection, split
// mouse halves, players_snapshot/workspace_raycast, genv access, script
// sessions, hook inventory.
const fnStoreBlock: string = sliceBetween("LC.FUNCTION_HANDLE_CAP = 512", "-- Hook registry (hook_inventory)");
const serializeGraphBlock: string = sliceBetween("LC.serializeGraph = function(v, depth, seen)", "-- The executor registry table (getreg / debug.getregistry), or nil.");
const connectionsBlock: string = sliceBetween("HANDLERS.connections_of = function", "HANDLERS.upvalues = function");
const searchGcBlock: string = sliceBetween("local function gcScanHandler(payload)", "HANDLERS.gc_scan = gcScanHandler");
const mouseMoveBlock: string = sliceBetween("HANDLERS.mouse_move = function", "HANDLERS.mouse_button = function");
const mouseButtonBlock: string = sliceBetween("HANDLERS.mouse_button = function", "-- Round2 gated jobs");
const playersBlock: string = sliceBetween("HANDLERS.players_snapshot = function(payload)", "HANDLERS.workspace_raycast = function(payload)");
const raycastBlock: string = sliceBetween("HANDLERS.workspace_raycast = function(payload)", "local function functionConstantValue(v)");
const fnInfoBlock: string = sliceBetween("HANDLERS.function_info = function(payload)", "HANDLERS.function_constants = function(payload)");
const fnConstantsBlock: string = sliceBetween("HANDLERS.function_constants = function(payload)", "HANDLERS.function_protos = function(payload)");
const fnProtosBlock: string = sliceBetween("HANDLERS.function_protos = function(payload)", "local GENV_DENY_PREFIX");
const genvBlock: string = sliceBetween('local GENV_DENY_PREFIX = "__ROBLOX_MCP_"', 'local SESSIONS_ENV_KEY = "__ROBLOX_MCP_SESSIONS"');
const sessionStartBlock: string = sliceBetween("HANDLERS.script_session_start = function(payload)", "HANDLERS.script_session_stop = function(payload)");
const sessionStopBlock: string = sliceBetween("HANDLERS.script_session_stop = function(payload)", "HANDLERS.script_session_list = function(payload)");
const sessionListBlock: string = sliceBetween("HANDLERS.script_session_list = function(payload)", "HANDLERS.hook_inventory = function(payload)");
const hookInventoryBlock: string = sliceBetween("HANDLERS.hook_inventory = function(payload)", "-- Poll loop: GET /poll");
const hookRegistryBlock: string = sliceBetween("LC.hookRegistry = function()", "-- Safe serialized graph for upvalues/registry entries");

// ---------------------------------------------------------------------------
// MB-05 - filter honoured by remote_list / network_list / script_list
// ---------------------------------------------------------------------------
test("MB-05: remote_list/network_list/script_list apply filter and echo it", () => {
  for (const [name, block] of [
    ["remote_list", remoteListBlock],
    ["network_list", networkListBlock],
    ["script_list", scriptListBlock],
  ] as const) {
    has(block, "payload.filter", `${name} reads payload.filter`);
    has(block, "filter = needle", `${name} echoes the effective filter`);
  }
  // Different fields are matched, so two filters can produce different pages.
  has(remoteListBlock, "ciContains(logical, needle)", "remote_list matches the logical Network name");
  has(remoteListBlock, "ciContains(rp, needle)", "remote_list matches the path");
  has(remoteListBlock, "ciContains(cl, needle)", "remote_list matches the class");
  has(networkListBlock, "ciContains(liveName, needle)", "network_list matches the live name");
  has(scriptListBlock, "ciContains(e.name, needle)", "script_list matches the script name");
  has(scriptListBlock, "ciContains(e.path, needle)", "script_list matches the script path");
  // Filtered entries participate in totals, so totalCount differs per filter.
  has(remoteListBlock, "if match then", "remote_list gates counting on the filter");
  has(scriptListBlock, "if keep and needle ~= nil", "script_list gates keeping on the filter");
});

// ---------------------------------------------------------------------------
// MB-06 - instance_tree maxDepth/maxChildren (+ legacy depth/maxNodes)
// ---------------------------------------------------------------------------
test("MB-06: buildInstanceTree caps per-node children and echoes effective bounds", () => {
  has(treeBlock, "local function buildInstanceTree(root, depthOpt, maxNodesOpt, withPropsOpt, maxChildrenOpt)");
  has(treeBlock, "local maxChildren = tonumber(maxChildrenOpt)");
  has(treeBlock, "if childCap > maxChildren then");
  has(treeBlock, "node.childrenTruncated = true");
  has(treeBlock, "tree.truncated = truncated == true");
  has(treeBlock, "tree.effectiveDepth = depth");
  has(treeBlock, "tree.maxDepth = depth");
  has(treeBlock, "tree.effectiveMaxChildren = maxChildren");
  has(treeBlock, "tree.maxChildren = maxChildren");
  has(treeBlock, "tree.effectiveMaxNodes = maxNodes");
  // depth 0 = no children: childCount only, no children array.
  assert.match(treeBlock, /if d <= 0 then\s*\n\s*node\.childCount = kidCount\s*\n\s*return node\s*\n\s*end/);
});

test("MB-06: jobInstanceTree accepts maxDepth/maxChildren and legacy names", () => {
  has(jobTreeBlock, 'numField(payload, "maxDepth", numField(payload, "depth", 3))');
  has(jobTreeBlock, 'numField(payload, "maxChildren", 10000)');
  has(jobTreeBlock, "buildInstanceTree(treeRoot, depth, maxNodes, nil, maxChildren)");
});

// ---------------------------------------------------------------------------
// MB-07 - snapshot_take honours root/maxDepth/maxChildren
// ---------------------------------------------------------------------------
test("MB-07: snapshot_take resolves root and forwards maxDepth/maxChildren", () => {
  has(snapshotBlock, "payload = payloadTable(payload)");
  has(snapshotBlock, "local rootArg = payload.root");
  has(snapshotBlock, "snapRoot = resolveInstancePath(rootArg)");
  has(snapshotBlock, 'numField(payload, "maxDepth", numField(payload, "depth", 2))');
  has(snapshotBlock, 'numField(payload, "maxChildren", 10000)');
  has(snapshotBlock, "buildInstanceTree(snapRoot, depth, maxNodes, payload.withProps == true, maxChildren)");
  has(snapshotBlock, "tree.effectiveRoot");
  has(snapshotBlock, "tree.root = tree.effectiveRoot");
});

// ---------------------------------------------------------------------------
// MB-08 - instance_search maxResults + {value,totalCount,truncated}
// ---------------------------------------------------------------------------
test("MB-08: instance_search honours maxResults and returns totals", () => {
  has(searchBlock, 'numField(payload, "maxResults", numField(payload, "limit", 100000))');
  has(searchBlock, "value = out");
  has(searchBlock, "total = total + 1");
  has(searchBlock, "totalCount = total");
  has(searchBlock, "limit = limit");
  // A-L5: the scan is capped deterministically (200k prefix) and surfaces it;
  // totals then describe the scanned prefix. Truncation covers both the
  // output limit and the scan cap.
  has(searchBlock, "local scanCap = 200000");
  has(searchBlock, "scanLimit = math.min(#descs, scanCap)");
  has(searchBlock, "for i = 1, scanLimit do");
  has(searchBlock, "truncated = total > #out or #descs > scanCap");
  has(searchBlock, "scanned = scanLimit");
  has(searchBlock, "scanCap = scanCap");
  has(searchBlock, "scanTruncated = #descs > scanCap");
  // The scan no longer breaks at the page limit: totals cover every match
  // in the (capped) scanned prefix.
  assert.doesNotMatch(searchBlock, /if #out >= limit then break end/);
});

// ---------------------------------------------------------------------------
// MB-09 - registry_table honours limit/depth and reports truncation + hard cap
// ---------------------------------------------------------------------------
test("MB-09: registry_table honours limit/depth, discloses the 100-key cap", () => {
  has(registryBlock, 'numField(payload, "limit", 100)');
  has(registryBlock, "local hardCap = 100");
  has(registryBlock, "if effectiveLimit > hardCap then effectiveLimit = hardCap end");
  has(registryBlock, "local graphDepth = math.floor(numField(payload, \"depth\", 0))");
  has(registryBlock, "LC.serializeGraph(rawget(entry, allKeys[i]), graphDepth, {})");
  has(registryBlock, "limit = limit, effectiveLimit = effectiveLimit, hardCap = hardCap");
  has(registryBlock, "depth = graphDepth, effectiveDepth = graphDepth");
  has(registryBlock, "truncated = totalKeys > #keys");
  has(registryBlock, "for i = 1, math.min(totalKeys, effectiveLimit) do");
});

// ---------------------------------------------------------------------------
// MB-10 - GetService root resolution in resolveInstancePath
// ---------------------------------------------------------------------------
test("MB-10: resolveInstancePath resolves top-level services with GetService", () => {
  has(resolveBlock, "if cur == GAME then");
  has(resolveBlock, 'local getSvc = safeIndex(GAME, "GetService")');
  has(resolveBlock, "local okSvc, svc = pcall(getSvc, GAME, segName)");
  has(resolveBlock, "if okSvc and isInstanceValue(svc) then matched = svc end");
  // Child walk remains the fallback for non-service top-level instances.
  has(resolveBlock, "if matched == nil then");
  has(resolveBlock, "local kids = readonlyChildren(cur)");
});

// ---------------------------------------------------------------------------
// MB-11 - console_read since = monotonic seq cursor
// ---------------------------------------------------------------------------
test("MB-11: console_read treats since as a seq cursor (number or ISO timestamp)", () => {
  has(consoleBlock, "local sinceRaw = payload.since");
  has(consoleBlock, "local n = tonumber(sinceRaw)");
  has(consoleBlock, "sinceSeq = math.floor(n)");
  has(consoleBlock, "ISO-8601 timestamp");
  has(consoleBlock, "sinceSeq = cursor");
  has(consoleBlock, "(tonumber(e.seq) or 0) > sinceSeq");
  has(consoleBlock, "nextSeq = nextSeq");
  has(consoleBlock, "totalSeq = STATE.consoleSeq");
  // Unparseable values are a typed error, never silently "all" or "none".
  has(consoleBlock, "invalid_argument: since must be a seq number or ISO-8601 timestamp");
  assert.doesNotMatch(consoleBlock, /if limit < 0 then limit = 0 end/);
});

// ---------------------------------------------------------------------------
// MB-13 - limit <= 0 policy: 0 = empty page, negative = typed error
// ---------------------------------------------------------------------------
test("MB-13: touched handlers reject negative limits and keep 0 as an empty page", () => {
  for (const [name, block] of [
    ["remote_list", remoteListBlock],
    ["network_list", networkListBlock],
    ["script_list", scriptListBlock],
    ["console_read", consoleBlock],
    ["remote_events", spyEventsBlock],
    ["ui_text", uiBlock],
  ] as const) {
    has(block, "invalid_argument: limit must be >= 0", `${name} rejects negative limits`);
    assert.doesNotMatch(block, /if limit < 1 then limit = 1 end/, `${name} no longer silently clamps to 1`);
  }
});

// ---------------------------------------------------------------------------
// MB-14 - unknown fields warn instead of vanishing
// ---------------------------------------------------------------------------
test("MB-14: script_list names unknown projection fields in caveats", () => {
  has(scriptListBlock, "type(payload.fields) == \"table\"");
  has(scriptListBlock, "local known = { name = true, class = true, path = true }");
  has(scriptListBlock, "unknown field(s) ignored: ");
  has(scriptListBlock, "(known: name, class, path)");
  has(scriptListBlock, "caveats = caveats");
});

// ---------------------------------------------------------------------------
// MB-18 - decompile failure text is never returned as source
// ---------------------------------------------------------------------------
test("MB-18: decompile guard catches '-- decompile failed (HTTP 400):' and keeps bytecode fallback", () => {
  has(decompileBlock, "local firstLine = string.match(t, \"^[^\\n]*\")");
  has(decompileBlock, "local hasDecompile = string.find(firstLine, \"decompile\", 1, true) ~= nil");
  has(decompileBlock, "local hasFail = string.find(firstLine, \"fail\", 1, true) ~= nil");
  has(decompileBlock, "http 4");
  has(decompileBlock, "hasDecompile and hasFail");
  has(decompileBlock, "failed to decompile");
  // Fallback contract preserved.
  has(decompileBlock, 'mode = "bytecode", fallback = true');
  has(decompileBlock, 'errorCategory = decompileCategory or "decompile_failed"');
  assert.doesNotMatch(decompileBlock, /source = tostringSafe\(src\)/);
});

// ---------------------------------------------------------------------------
// MB-19 - game. and game:// path forms accepted
// ---------------------------------------------------------------------------
test("MB-19: resolveInstancePath normalizes game:// and game:/ spellings", () => {
  has(resolveBlock, 'string.sub(trimmed, 1, 7) == "game://"');
  has(resolveBlock, 'string.gsub(string.sub(trimmed, 8), "/+", ".")');
  has(resolveBlock, 'string.sub(trimmed, 1, 6) == "game:/"');
  has(resolveBlock, 'string.sub(trimmed, 1, 5) == "game:"');
  has(resolveBlock, 'if trimmed == "" or trimmed == "game." then return GAME end');
});

// ---------------------------------------------------------------------------
// MB-22 - upvalues accepts index/reg handles with distinct errors
// ---------------------------------------------------------------------------
test("MB-22: upvalues accepts index and distinguishes wrong-format from unknown", () => {
  has(upvaluesBlock, "local hasIndex = payload.index ~= nil");
  has(upvaluesBlock, "if hasHandle or hasIndex then");
  has(upvaluesBlock, "LC.findRegistryEntry({ index = payload.handle or payload.alias })");
  has(upvaluesBlock, "invalid registry handle");
  has(upvaluesBlock, "is not minted in this session");
  has(upvaluesBlock, "registry index '");
  has(upvaluesBlock, "no member given");
  has(upvaluesBlock, "is not a function");
  // Capability error contract preserved.
  has(upvaluesBlock, "missing capability: getupvalues");
});

// ---------------------------------------------------------------------------
// MB-23 - network_fire errors are prefixed network_fire:
// ---------------------------------------------------------------------------
test("MB-23: network_fire wraps remote_fire and re-prefixes errors", () => {
  has(networkFireBlock, "local ok, res = pcall(HANDLERS.remote_fire, payload)");
  has(networkFireBlock, 'msg = string.gsub(msg, "^remote_fire:%s*", "")');
  has(networkFireBlock, 'error("network_fire: " .. msg, 0)');
  assert.doesNotMatch(src, /HANDLERS\.network_fire = HANDLERS\.remote_fire/);
});

// ---------------------------------------------------------------------------
// MB-34 / MB-41 - shadow entries propagate truncation and direction
// ---------------------------------------------------------------------------
test("MB-34: nested arg truncation flips the event-level truncated flag", () => {
  has(shadowPushBlock, "entry.truncatedReason = truncReason");
  // The deep scan lives in shadowSerializeArgs (immediately above the push).
  const serBlock: string = sliceBetween("local function shadowSerializeArgs(argsPack)", "-- Buffer one captured event.");
  has(serBlock, "local function findNestedTruncation(v2, d2, seen2)");
  has(serBlock, "local nested = findNestedTruncation(sv, 0, {})");
  has(serBlock, 'truncReason = "nested: " .. nested');
});

test("MB-41: direction convention matches A1 modules (FireServer=out, OnClientEvent=in)", () => {
  // Shadow taps only see OnClientEvent deliveries -> "in" (module default,
  // same as BindableEvent/local events).
  has(shadowPushBlock, 'local direction = "in"');
  has(shadowPushBlock, "OnClientEvent deliveries");
  has(spyEventsBlock, "hooked = spy.hooked == true");
  const recordBlock: string = sliceBetween("local function recordRemoteCall(spy, selfInst, method, argsPack)", "local function makeSpyHook");
  has(recordBlock, 'local direction = "in"');
  has(recordBlock, 'if method == "FireServer" or method == "InvokeServer" then direction = "out" end');
  has(recordBlock, "direction = direction,");
  // network_list entries are client-initiated calls -> "out".
  has(networkListBlock, 'direction = "out",');
});

// ---------------------------------------------------------------------------
// MB-37 - wait_for accepts predicate/path/condition and actually polls
// ---------------------------------------------------------------------------
test("MB-37: wait_for accepts predicate/path/condition shapes and polls", () => {
  has(waitBlock, "local pathArg = payload.path");
  has(waitBlock, "if codeArg == nil then codeArg = payload.predicate end");
  has(waitBlock, "if codeArg == nil and type(condArg) == \"string\" then codeArg = condArg end");
  has(waitBlock, "codeArg = condArg.code or condArg.predicate");
  has(waitBlock, "local okP, instOrErr = pcall(resolveInstancePath, wantPath)");
  has(waitBlock, "local loadstringFn = requireFunction(\"loadstring\")");
  has(waitBlock, "local fn, loadErr = loadstringFn(codeArg)");
  has(waitBlock, "waitSeconds(math.min(intervalMs, math.max(timeoutMs - elapsed, 0)) / 1000)");
  has(waitBlock, "matched = true, mode = \"path\"");
  has(waitBlock, "matched = true, mode = \"predicate\"");
  has(waitBlock, "wait_for: timeout after ");
  has(waitBlock, "pollIntervalMs");
  // The dead "missing payload field: code" path is gone.
  assert.doesNotMatch(waitBlock, /missing payload field: code \(predicate string expected\)/);
});

// ---------------------------------------------------------------------------
// MB-38 - spy state is consistent across start/poll/events
// ---------------------------------------------------------------------------
test("MB-38: remote_spy_poll reports the same hook state as start/events", () => {
  has(spyPollBlock, "local spy = getRemoteSpy()");
  has(spyPollBlock, "local hooks = false");
  has(spyPollBlock, "if spy.hooked == true then hooks = true end");
  has(spyPollBlock, "local spyActive = spy.active == true");
  has(spyPollBlock, "hooks = hooks,");
  has(spyPollBlock, "active = spyActive,");
  has(spyPollBlock, "mode = spy.mode,");
  has(spyPollBlock, "filter = spy.filter,");
  has(spyPollBlock, "methods = spy.methods,");
  has(spyPollBlock, "note = hooks");
  // Start/events echo the same fields (never "hooked" then "no hooks").
  const matches: number = (src.match(/filter = spy\.filter/g) ?? []).length;
  assert.ok(matches >= 3, `filter echoed by start/poll/events (found ${matches})`);
  has(spyEventsBlock, "hooked = spy.hooked == true");
  has(spyEventsBlock, "mode = spy.mode");
});

// ---------------------------------------------------------------------------
// MB-39 - network_list is a distinct Network-module view
// ---------------------------------------------------------------------------
test("MB-39: network_list is distinct from remote_list (no byte-identical alias)", () => {
  assert.doesNotMatch(src, /HANDLERS\.network_list = HANDLERS\.remote_list/);
  has(networkListBlock, 'view = "network-module"');
  has(networkListBlock, "networkName = logical");
  has(networkListBlock, "liveName = liveName");
  has(networkListBlock, "method = cl == \"RemoteFunction\" and \"InvokeServer\" or \"FireServer\"");
  has(networkListBlock, "byClass = byClass");
  has(networkListBlock, "remote_list is the raw DataModel view");
});

// ---------------------------------------------------------------------------
// MB-43 - click moves the cursor, clamps coords, reports the GUI hit test
// ---------------------------------------------------------------------------
test("MB-43: click honours coordinates and makes a PlayerGui/centre miss diagnosable", () => {
  has(clickBlock, "local reqX, reqY = x, y");
  has(clickBlock, "clamped = clamped");
  has(clickBlock, "viewport = (viewportW ~= nil)");
  has(clickBlock, "requestedX = reqX, requestedY = reqY");
  has(clickBlock, 'rootInst:GetGuiObjectsAtPosition(x, y)');
  has(clickBlock, 'collectHits("PlayerGui", pg)');
  has(clickBlock, 'collectHits("CoreGui", hui)');
  has(clickBlock, "local moveFn = resolveName(\"mousemoveabs\")");
  has(clickBlock, "vim:SendMouseMoveEvent(x, y, false)");
  has(clickBlock, "rateLimitMs");
  has(clickBlock, "click rate-limited: retry after");
});

// ---------------------------------------------------------------------------
// MB-45 - live camera read exposed additively in game_info
// ---------------------------------------------------------------------------
test("MB-45: game_info exposes viewport/fov/CFrame/position/axes for world_to_screen", () => {
  has(gameInfoBlock, "cameraInfo.cframe = serializeValue(cf, 1, {})");
  has(gameInfoBlock, "cameraInfo.position = serializeValue(pos, 1, {})");
  has(gameInfoBlock, "cameraInfo.lookVector = serializeValue(look, 1, {})");
  has(gameInfoBlock, "cameraInfo.rightVector = serializeValue(right, 1, {})");
  has(gameInfoBlock, "cameraInfo.upVector = serializeValue(up, 1, {})");
  has(gameInfoBlock, "cameraInfo.viewport = { w = vx, h = vy, width = vx, height = vy }");
  has(gameInfoBlock, "cameraInfo.fieldOfView = fov");
  has(gameInfoBlock, "cameraInfo.fovY = fov");
});

// ---------------------------------------------------------------------------
// MB-47 - type_text verifies focus and refuses when unfocused
// ---------------------------------------------------------------------------
test("MB-47: type_text refuses without a focused TextBox and reports verification", () => {
  has(typeBlock, 'local uis = getService("UserInputService")');
  has(typeBlock, "uis:GetFocusedTextBox()");
  has(typeBlock, "type_text: refused: no focused TextBox");
  has(typeBlock, "payload.allowUnfocused ~= true");
  has(typeBlock, "res.focusVerified = focusChecked and focusedBox ~= nil");
  has(typeBlock, "res.focusedTextBox = okP and pth or instanceName(focusedBox)");
  has(typeBlock, "res.textAfter = string.sub(at, 1, 200)");
  has(typeBlock, "res.verified = at ~= beforeText");
  has(typeBlock, "the focused TextBox text did not change");
  // Every successful typed path goes through the verifier.
  assert.ok((typeBlock.match(/return finish\(/g) ?? []).length >= 4, "all typed/clipboard paths use finish()");
});

// ---------------------------------------------------------------------------
// MB-49 - drawing_list sees foreign Drawing objects or declares its scope
// ---------------------------------------------------------------------------
test("MB-49: drawing_list probes the Drawing cache/getgc and reports its scope", () => {
  has(drawingBlock, 'local scope = "tool"');
  has(drawingBlock, 'scope = "tool+drawing-cache"');
  has(drawingBlock, 'scope = scope .. "+gc-scan"');
  has(drawingBlock, "local drawingLib = resolveName(\"Drawing\")");
  has(drawingBlock, "local getgcFn = resolveName(\"getgc\")");
  has(drawingBlock, "addForeign(v, \"getgc\")");
  has(drawingBlock, "foreignCount = foreignCount");
  has(drawingBlock, "scope = scope,");
  has(drawingBlock, "scope=tool: only Drawing objects created through this loader are enumerable");
});

// ---------------------------------------------------------------------------
// MB-51 - ui_text root filter and executor CoreGui exclusion
// ---------------------------------------------------------------------------
test("MB-51: ui_text defaults to PlayerGui, gates CoreGui, excludes LoaderGate", () => {
  has(uiBlock, 'local wantPlayerGui, wantCoreGui = true, payload.includeCoreGui == true');
  has(uiBlock, "local rootsArg = payload.roots");
  has(uiBlock, 'if type(rootsArg) == "string" then return ciContains(rootsArg, name) end');
  has(uiBlock, "invalid_argument: roots must name PlayerGui and/or CoreGui");
  has(uiBlock, "local includeExecutorUi = payload.includeExecutorUi == true");
  has(uiBlock, 'local skipExecutorUi = (rootName == "CoreGui") and not includeExecutorUi');
  has(uiBlock, 'string.find(full, "LoaderGate", 1, true) ~= nil');
  has(uiBlock, "if wantPlayerGui and players ~= nil then");
  has(uiBlock, "if wantCoreGui and isFunctionValue(gethuiFn) then");
});

// ---------------------------------------------------------------------------
// MB-36a - instance_find snapshot cache (paging never re-scans)
// ---------------------------------------------------------------------------
test("MB-36a: instance_find pages a bounded, keyed snapshot cache with TTL + refresh", () => {
  // Bounded cache constants: 30s TTL, hard cap 4 snapshots.
  assert.match(src, /local INSTANCE_FIND_CACHE_TTL_MS = 30000/);
  assert.match(src, /local INSTANCE_FIND_CACHE_CAP = 4/);
  assert.match(src, /local INSTANCE_FIND_CACHE = newSnapshotCache\(INSTANCE_FIND_CACHE_CAP\)/);
  // Key covers root + every filter; limit/cursor only page the snapshot.
  const sigBlock: string = sliceBetween("local sigParts = { \"instance_find\"", "local cacheKey = snapshotSig(sigParts)");
  for (const part of ["rootPath", "className", "namePattern", "tag", "attribute", "propertyEquals"]) {
    has(sigBlock, part, `snapshot key covers ${part}`);
  }
  assert.doesNotMatch(sigBlock, /limit|cursor/, "limit/cursor are not part of the snapshot key");
  // Cache lookup is skipped on refresh, and a miss scans once then stores.
  has(findBlock, "local refresh = payload.refresh == true");
  has(findBlock, "if not refresh then");
  has(findBlock, "snapshotCacheGet(INSTANCE_FIND_CACHE, cacheKey, INSTANCE_FIND_CACHE_TTL_MS, cacheNow)");
  has(findBlock, "snapshotCachePut(INSTANCE_FIND_CACHE, cacheKey, {");
  // The cached branch reuses the match list; only the miss branch scans.
  const hitIdx: number = mustIdx("if cachedEntry ~= nil then", mustIdx("HANDLERS.instance_find = function"));
  const scanIdx: number = mustIdx("candidates = getDescendantsList(root)", hitIdx);
  has(findBlock, "matches = cachedEntry.matches");
  has(findBlock, "totalSeen = tonumber(cachedEntry.totalSeen) or 0");
  assert.ok(hitIdx < scanIdx, "descendant scan happens only on a cache miss");
  // Additive disclosure: cached flag, snapshot token, TTL and hard cap.
  has(findBlock, "cached = cachedFlag");
  has(findBlock, "snapshotId = snapshotId");
  has(findBlock, "cacheTtlMs = INSTANCE_FIND_CACHE_TTL_MS");
  has(findBlock, "cacheCap = INSTANCE_FIND_CACHE_CAP");
  has(findBlock, "refresh = refresh");
  has(findBlock, "if cachedFlag then out.cacheAgeMs = cacheAgeMs end");
});

test("MB-36a: snapshot cache expires on TTL and evicts LRU at the cap", () => {
  has(cacheHelperBlock, "local age = now - (tonumber(entry.createdAt) or 0)");
  has(cacheHelperBlock, "if age < 0 or age > ttlMs then");
  has(cacheHelperBlock, "cache.entries[key] = nil");
  has(cacheHelperBlock, "if entries[key] == nil and snapshotCacheCount(cache) >= cache.cap then");
  has(cacheHelperBlock, "local at = tonumber(e.lastUsed or e.createdAt) or 0");
  has(cacheHelperBlock, "if evictAt == nil or at < evictAt then evictKey, evictAt = k, at end");
  has(cacheHelperBlock, "entry.snapshotId = \"snap-\" .. tostring(cache.seq)");
});

// ---------------------------------------------------------------------------
// MB-36b - script_provenance warm cache
// ---------------------------------------------------------------------------
test("MB-36b: script_provenance caches the script inventory for a short TTL", () => {
  has(src, "local SCRIPT_INVENTORY_TTL_MS = 30000");
  has(src, "local SCRIPT_INVENTORY_CACHE = newSnapshotCache(1)");
  has(provenanceBlock, "local invRefresh = payload.refresh == true");
  has(provenanceBlock, "if not invRefresh then");
  has(provenanceBlock, "snapshotCacheGet(SCRIPT_INVENTORY_CACHE, \"scripts\", SCRIPT_INVENTORY_TTL_MS, invNow)");
  has(provenanceBlock, "local invCached = invEntry ~= nil");
  has(provenanceBlock, "snapshotCachePut(SCRIPT_INVENTORY_CACHE, \"scripts\", { count = #insts }, invNow)");
  has(provenanceBlock, "cached = invCached");
  has(provenanceBlock, "inventoryCached = invCached");
  has(provenanceBlock, "ttlMs = SCRIPT_INVENTORY_TTL_MS");
  // Explicit refresh bypasses the cache (never returns the stale entry).
  const refreshIdx: number = mustIdx("if not invRefresh then", mustIdx("HANDLERS.script_provenance = function"));
  const getIdx: number = mustIdx("snapshotCacheGet(SCRIPT_INVENTORY_CACHE", refreshIdx);
  assert.ok(refreshIdx < getIdx, "cache read is guarded by the refresh bypass");
});

// ---------------------------------------------------------------------------
// Wish 4 - deterministic ordering + offset/cursor pagination
// ---------------------------------------------------------------------------
test("wish 4: list ordering is deterministic (path, then name, then class)", () => {
  has(pagingHelperBlock, "local function entrySortPath(e)");
  has(pagingHelperBlock, "if type(e.remotePath) == \"string\" then return e.remotePath end");
  has(pagingHelperBlock, "if type(e.path) == \"string\" then return e.path end");
  has(pagingHelperBlock, "local function sortedByPathThenName(items)");
  has(pagingHelperBlock, "if pa ~= pb then return pa < pb end");
  has(pagingHelperBlock, "if na ~= nb then return na < nb end");
  has(pagingHelperBlock, "return tostringSafe(a.class) < tostringSafe(b.class)");
});

test("wish 4: offset/cursor paging composes after filter and limit only slices the page", () => {
  has(pagingHelperBlock, "local function pagingOffset(payload)");
  has(pagingHelperBlock, "local raw = payload.offset");
  has(pagingHelperBlock, "if raw == nil then raw = payload.cursor end");
  has(pagingHelperBlock, "error(\"invalid_argument: offset/cursor must be a non-negative integer");
  has(pagingHelperBlock, "local function attachPaging(out, offset, pageSize, total)");
  has(pagingHelperBlock, "out.offset = offset");
  has(pagingHelperBlock, "out.pageSize = pageSize");
  has(pagingHelperBlock, "out.hasMore = (offset + pageSize) < total");
  has(pagingHelperBlock, "out.nextOffset = offset + pageSize");
  has(pagingHelperBlock, "out.cursor = tostring(offset + pageSize)");
  has(pagingHelperBlock, "if out.hasMore then", "nextOffset/cursor omitted on the final page");
  for (const [name, block] of [
    ["remote_list", remoteListBlock],
    ["network_list", networkListBlock],
    ["script_list", scriptListBlock],
  ] as const) {
    has(block, "local offset = pagingOffset(payload)", `${name} accepts offset/cursor`);
    // filter collection happens before the sort, which happens before the page slice
    const sortIdx: number = block.indexOf("sortedByPathThenName(");
    const pageIdx: number = block.indexOf("for i = offset + 1,");
    assert.ok(sortIdx >= 0, `${name} sorts deterministically`);
    assert.ok(pageIdx > sortIdx, `${name} pages the sorted list`);
    assert.doesNotMatch(block, /if #out < limit then/, `${name} no longer stops collecting at the page limit`);
  }
});

test("wish 4: remote_list/network_list/script_list expose offset, nextOffset, totalCount", () => {
  has(remoteListBlock, "sortedByPathThenName(all)");
  has(remoteListBlock, "local pageEnd = offset + limit");
  has(remoteListBlock, "attachPaging(result, offset, #out, total)");
  has(remoteListBlock, "totalCount = total");
  has(networkListBlock, "sortedByPathThenName(all)");
  has(networkListBlock, "attachPaging(result, offset, #out, total)");
  has(networkListBlock, "totalCount = total");
  has(scriptListBlock, "sortedByPathThenName(kept)");
  has(scriptListBlock, "local last = offset + limit");
  has(scriptListBlock, "attachPaging(result, offset, #out, filteredTotal)");
  // Existing script_list contract kept verbatim (additive only).
  has(scriptListBlock, "truncated = filteredTotal > #out");
  has(scriptListBlock, "totalCount = filteredTotal");
});

// ---------------------------------------------------------------------------
// Safety: existing guards untouched by this wave
// ---------------------------------------------------------------------------
test("guards preserved: protocol 14, bridge token placeholder, auth header", () => {
  assert.match(src, /local PROTOCOL_VERSION = "14"/);
  assert.match(src, /local BRIDGE_TOKEN = "__ROBLOX_MCP_BRIDGE_TOKEN__"/);
  assert.match(src, /local BRIDGE_TOKEN_PLACEHOLDER = "__ROBLOX_MCP_BRIDGE_" \.\. "TOKEN__"/);
  assert.match(src, /if BRIDGE_TOKEN == BRIDGE_TOKEN_PLACEHOLDER then\s*\n\s*BRIDGE_TOKEN = nil/);
  assert.match(src, /headers\["x-roblox-mcp-token"\] = BRIDGE_TOKEN/);
});

// ---------------------------------------------------------------------------
// Luau register budget: the loader is evaluated as ONE chunk and Luau caps
// active locals at 200 per function. A live injection failed to compile at
// 221 top-level locals; self-contained sections are closure-wrapped so their
// declarations are not active in the main chunk. Guard the budget statically.
// ---------------------------------------------------------------------------
test("register budget: main-chunk top-level locals stay under Luau's 200 cap", () => {
  // Strip one-shot closure bodies (`(function() ... end)()` at column 0);
  // their locals belong to the closure, not the main chunk.
  const stripped = src.replace(/^;?\(function\(\)\r?\n[\s\S]*?^end\)\(\)\r?\n/gm, "");
  const topLevelLocals = stripped.split(/\r?\n/).filter((line) => /^local\s/.test(line));
  assert.ok(
    topLevelLocals.length <= 195,
    `main-chunk top-level locals = ${topLevelLocals.length} (must stay <= 195; Luau hard-caps at 200). Wrap self-contained sections in a one-shot closure instead of adding top-level locals.`,
  );
  const closures = src.match(/^;?\(function\(\)/gm) ?? [];
  assert.ok(closures.length >= 2, "input and discover/gc sections remain closure-wrapped");
});

// ---------------------------------------------------------------------------
// AI-assistance jobs: fn-handle store, split mouse, raycast, sessions, genv
// ---------------------------------------------------------------------------
test("ai-assistance: all 13 new HANDLERS are registered (search_gc via gcScanHandler alias)", () => {
  for (const name of [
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
  ] as const) {
    has(src, `HANDLERS.${name} = function`, `${name} handler registered`);
  }
  has(src, "HANDLERS.search_gc = gcScanHandler", "search_gc aliases the gc-scan handler");
  has(src, "HANDLERS.gc_scan = gcScanHandler", "gc_scan keeps its name");
});

test("ai-assistance: LC.registerFunction/resolveFunction mint fn_<seq> handles in a bounded store", () => {
  has(src, "functionHandles = {},", "STATE carries the function-handle map");
  has(src, "functionHandleSeq = 0,", "STATE carries the handle sequence");
  has(fnStoreBlock, "LC.FUNCTION_HANDLE_CAP = 512");
  has(fnStoreBlock, "LC.registerFunction = function(fn)");
  has(fnStoreBlock, "STATE.functionHandleSeq = STATE.functionHandleSeq + 1");
  has(fnStoreBlock, 'local handle = "fn_" .. tostring(seq)');
  has(fnStoreBlock, "handles[handle] = { fn = fn, seq = seq }");
  // Same closure keeps one handle (minted once, matched everywhere).
  has(fnStoreBlock, "if stored == fn then return h end");
  // Bounded: evict the oldest seq past the cap instead of growing forever.
  has(fnStoreBlock, "if count > LC.FUNCTION_HANDLE_CAP then");
  has(fnStoreBlock, "handles[oldestHandle] = nil");
  has(fnStoreBlock, "LC.resolveFunction = function(payload)");
  has(fnStoreBlock, "local handle = payload.functionHandle");
  has(fnStoreBlock, 'string.sub(payload.handle, 1, 3) == "fn_"');
  // Unknown/evicted handles fail typed naming the handle; no silent re-search.
  has(fnStoreBlock, "is not minted in this client session");
  has(fnStoreBlock, "re-mint it with connections_of/search_gc/upvalues/function_protos");
});

test("ai-assistance: functionHandle/handle minted in connections_of, search_gc and nested upvalue serialization", () => {
  has(connectionsBlock, "centry.functionHandle = LC.registerFunction(fn)", "connections_of mints functionHandle per connection");
  has(searchGcBlock, 'if t == "function" then item.handle = LC.registerFunction(v) end', "search_gc mints handle for function samples");
  has(serializeGraphBlock, "functionHandle = LC.registerFunction(v)", "serializeGraph mints nested functionHandle for functions inside upvalue graphs");
  has(upvaluesBlock, "functionHandle = LC.registerFunction(fn),", "upvalues returns a handle for the resolved function");
  // upvalues resolves fn_* handles through the store before the reg_* path.
  has(upvaluesBlock, 'string.sub(payload.handle, 1, 3) == "fn_"');
  has(upvaluesBlock, "LC.resolveFunction(payload)");
});

test("ai-assistance: script_decompile payload.functionHandle branch resolves, decompiles the closure and pages", () => {
  has(decompileBlock, "local fnHandle = payload.functionHandle");
  has(decompileBlock, 'string.sub(payload.handle, 1, 3) == "fn_"', "fn_* handle accepted in the handle position");
  has(decompileBlock, "if fnHandle ~= nil then", "closure-mode branch");
  has(decompileBlock, "local fn = LC.resolveFunction(payload)");
  has(decompileBlock, "pcall(decompileFn, fn)", "decompile is called on the resolved closure");
  has(decompileBlock, "chunkOf(srcFn)", "closure source uses the same paging as the instance path");
  has(decompileBlock, 'mode = "decompile_function"');
  has(decompileBlock, "functionHandle = fnHandle,");
  // Honest failure: a closure decompile error is typed, never fake source.
  has(decompileBlock, 'error("decompile failed for functionHandle "');
  has(decompileBlock, "missing capability: decompile (required for functionHandle ");
});

test("ai-assistance: search_gc upvalueContains preserves value=false (hasUpvValue) and prefers filtergc", () => {
  has(searchGcBlock, "local upvFilter = payload.upvalueContains");
  has(searchGcBlock, "local hasUpvValue = upvFilter ~= nil and upvFilter.value ~= nil", "explicit presence flag, not truthiness");
  has(searchGcBlock, "if hasUpvValue then upvValue = upvFilter.value end", "false is preserved as the filter value");
  has(searchGcBlock, "value=false is a real filter");
  has(searchGcBlock, "local hasUpvFilter = upvFilter ~= nil and (upvKey ~= nil or hasUpvValue)");
  has(searchGcBlock, "if not hasUpvValue then return true end", "key-only filter matches any value");
  has(searchGcBlock, 'resolveName("filtergc")');
  has(searchGcBlock, 'filterSource = "filtergc"');
  has(searchGcBlock, 'filterSource = "getgc-manual"');
  has(searchGcBlock, "out.upvalueContains = { key = upvKey, value = upvValue, source = filterSource }");
});

test("ai-assistance: genv_get/genv_set both deny __ROBLOX_MCP_* keys via the shared guard", () => {
  has(genvBlock, 'local GENV_DENY_PREFIX = "__ROBLOX_MCP_"');
  has(genvBlock, "string.sub(key, 1, #GENV_DENY_PREFIX) == GENV_DENY_PREFIX");
  has(genvBlock, "is loader-internal (__ROBLOX_MCP_* state:");
  has(genvBlock, "and is refused");
  has(genvBlock, 'HANDLERS.genv_get = function(payload)');
  has(genvBlock, 'genvCheckKey(payload.key, "genv_get")', "genv_get goes through the deny guard");
  has(genvBlock, 'HANDLERS.genv_set = function(payload)');
  has(genvBlock, 'genvCheckKey(payload.key, "genv_set")', "genv_set goes through the deny guard");
});

test("ai-assistance: script_session_start publishes the stop flag BEFORE loadstring/spawn, replace + spawnedOk semantics", () => {
  has(src, 'local SESSIONS_ENV_KEY = "__ROBLOX_MCP_SESSIONS"');
  has(sessionStartBlock, "local stopFlag = { stop = false }");
  has(sessionStartBlock, "envBox[id] = stopFlag", "stop flag published into __ROBLOX_MCP_SESSIONS[id]");
  // Ordering: the flag must be visible to the chunk from its first line.
  const publishIdx: number = sessionStartBlock.indexOf("envBox[id] = stopFlag");
  const loadIdx: number = sessionStartBlock.indexOf("pcall(loadstringFn, code)");
  const spawnIdx: number = sessionStartBlock.indexOf("TASK.spawn(loadedFn)");
  assert.ok(publishIdx >= 0 && loadIdx > publishIdx, "stop flag published before loadstring");
  assert.ok(spawnIdx > loadIdx, "spawn happens after loadstring");
  // Replace semantics: a running predecessor is stopped (flag + request).
  has(sessionStartBlock, "local prev = sessions[id]");
  has(sessionStartBlock, "if type(prev) == \"table\" and sessionRunning(prev) then");
  has(sessionStartBlock, "replaced = true");
  has(sessionStartBlock, "prev.stopFlag.stop = true");
  has(sessionStartBlock, "prev.stopRequested = true");
  has(sessionStartBlock, "return { id = id, ok = spawnedOk, replaced = replaced, running = rec.running }");
  // spawnedOk tracks task.spawn itself; the coroutine fallback fires only
  // when spawn was unavailable/failed (nil thread != failed spawn).
  has(sessionStartBlock, "local spawnedOk = false");
  has(sessionStartBlock, "spawnedOk = true");
  has(sessionStartBlock, "if not spawnedOk then");
  has(sessionStartBlock, "coroutine.create(loadedFn)");
  const spawnAttemptIdx: number = sessionStartBlock.indexOf("TASK.spawn(loadedFn)");
  const fallbackIdx: number = sessionStartBlock.indexOf("if not spawnedOk then");
  assert.ok(fallbackIdx > spawnAttemptIdx, "coroutine fallback is gated on failed spawn");
  has(sessionStartBlock, "rec.running = spawnedOk");
  // Stop flips the same flag; list reports running/stopRequested.
  has(sessionStopBlock, "rec.stopFlag.stop = true");
  has(sessionStopBlock, "rec.stopRequested = true");
  has(sessionListBlock, "running = sessionRunning(rec)");
  has(sessionListBlock, "stopRequested = rec.stopRequested == true");
});

test("ai-assistance: hook_inventory reads STATE.hookRegistry (via LC.hookRegistry) plus AI opt-ins", () => {
  has(hookRegistryBlock, "if type(STATE.hookRegistry) ~= \"table\" then STATE.hookRegistry = {} end");
  has(hookRegistryBlock, "return STATE.hookRegistry");
  has(hookRegistryBlock, "LC.registerHook = function(kind, id)");
  has(hookInventoryBlock, "local registry = LC.hookRegistry()", "inventory reads the STATE-backed registry");
  has(hookInventoryBlock, '"__ROBLOX_MCP_HOOKS__"', "AI-registered opt-in hooks are listed");
  has(hookInventoryBlock, "namecallConflict = conflict");
});

test("ai-assistance: workspace_raycast wantParams/okParamsSet guards and filter-container typed errors", () => {
  has(raycastBlock, "local wantParams = payload.ignoreWater == true");
  has(raycastBlock, "(resolvedFilter ~= nil and #resolvedFilter > 0)");
  has(raycastBlock, "if wantParams and params == nil then", "filter/ignoreWater without RaycastParams refuses");
  has(raycastBlock, "refusing to raycast unfiltered");
  has(raycastBlock, "local okParamsSet, paramsErr = pcall(function()");
  has(raycastBlock, "if not okParamsSet and wantParams then", "params application failure is typed when params were required");
  has(raycastBlock, "applying RaycastParams failed: ");
  // Filter must be an object / an array: a bare path or a single tagged
  // Instance silently raycasting unfiltered is the bug these strings guard.
  has(raycastBlock, 'error("invalid_argument: workspace_raycast filter must be an object like "');
  has(raycastBlock, 'error("invalid_argument: workspace_raycast filterInstances must be an array of "');
  has(raycastBlock, "and next(filterInstances) ~= nil then", "dictionary-shaped filter container rejected");
  has(raycastBlock, "(wrap a single tagged Instance in an array)");
  has(raycastBlock, "if hitRes == nil then return { hit = false } end");
});

test("ai-assistance: mouse_move/mouse_button resolution, players_snapshot caps, function_* capability gates", () => {
  has(mouseMoveBlock, 'resolveName("mousemoveabs")');
  has(mouseMoveBlock, 'resolveName("mousemoverel")');
  has(mouseMoveBlock, "vim:SendMouseMoveEvent(x, y, false)");
  has(mouseMoveBlock, "vim:SendMouseMoveDeltaEvent(x, y)");
  has(mouseButtonBlock, "invalid_argument: mouse_button button must be 1 (left) or 2 (right)");
  has(mouseButtonBlock, "invalid_argument: mouse_button action must be down|up|click");
  has(mouseButtonBlock, "tonumber(STATE.lastMouseX) or 0", "button VIM fallback reuses the last mouse_move position");
  has(playersBlock, 'getService("Players")');
  has(playersBlock, "playersSvc:GetPlayers()");
  has(playersBlock, "if cap > 64 then cap = 64 end");
  has(playersBlock, 'ch:FindFirstChildOfClass("Humanoid")');
  has(playersBlock, 'ch:FindFirstChild("Head")');
  has(playersBlock, 'ch:FindFirstChild("HumanoidRootPart")');
  has(playersBlock, "truncated = #plist > cap");
  has(fnInfoBlock, 'resolveName("debug.getinfo")');
  has(fnInfoBlock, "missing capability: debug.getinfo, getinfo");
  has(fnInfoBlock, "functionHandle = LC.registerFunction(fn),");
  has(fnConstantsBlock, "debug.getconstants");
  has(fnConstantsBlock, "debug.getconstant");
  has(fnConstantsBlock, "if cap > 500 then cap = 500 end");
  has(fnProtosBlock, "debug.getprotos");
  has(fnProtosBlock, "missing capability: debug.getprotos");
  has(fnProtosBlock, "{ index = pi, functionHandle = LC.registerFunction(child) }", "each proto child gets its own handle");
});

// ---------------------------------------------------------------------------
// Whole-file Lua block balance. Regex statics alone shipped a surplus `end`
// once, so pin the invariant structurally: strip comments/strings (same
// length, same newlines), tokenize identifiers, skip field/method names
// (immediately preceded by '.' or ':' in the ORIGINAL source), pair
// for/while with their `do`, and require the block stack to end empty
// without ever going negative (mismatched repeat/until and pending
// for/while-without-do are errors, not just depth drift).
// ---------------------------------------------------------------------------
type LuaBlockKind = "function" | "if" | "do" | "for" | "while" | "repeat" | "pending:for" | "pending:while";
interface LuaOpenBlock { kind: LuaBlockKind; index: number }

function stripLuaCommentsAndStrings(source: string): string {
  const out: string[] = source.split("");
  const blank = (from: number, to: number): void => {
    for (let j = from; j < to && j < out.length; j++) {
      if (out[j] !== "\n" && out[j] !== "\r") out[j] = " ";
    }
  };
  const longLevel = (at: number): number => {
    if (source[at] !== "[") return -1;
    let j: number = at + 1;
    while (source[j] === "=") j++;
    return source[j] === "[" ? j - at - 1 : -1;
  };
  let i: number = 0;
  while (i < source.length) {
    const ch: string = source[i]!;
    if (ch === "-" && source[i + 1] === "-") {
      const lvl: number = longLevel(i + 2);
      if (lvl >= 0) {
        const close: string = "]" + "=".repeat(lvl) + "]";
        const endIdx: number = source.indexOf(close, i + 2 + lvl + 2);
        const to: number = endIdx < 0 ? source.length : endIdx + close.length;
        blank(i, to);
        i = to;
      } else {
        let j: number = i;
        while (j < source.length && source[j] !== "\n") j++;
        blank(i, j);
        i = j;
      }
      continue;
    }
    const strLvl: number = longLevel(i);
    if (strLvl >= 0) {
      const close: string = "]" + "=".repeat(strLvl) + "]";
      const endIdx: number = source.indexOf(close, i + strLvl + 2);
      const to: number = endIdx < 0 ? source.length : endIdx + close.length;
      blank(i, to);
      i = to;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      let j: number = i + 1;
      while (j < source.length) {
        const c: string = source[j]!;
        if (c === "\\") { j += 2; continue; }
        if (c === ch) { j++; break; }
        j++;
      }
      blank(i, Math.min(j, source.length));
      i = j;
      continue;
    }
    i++;
  }
  return out.join("");
}

function luaBlockBalanceError(source: string, stripped: string): string | null {
  const lineOf = (idx: number): number => source.slice(0, idx).split("\n").length;
  const stack: LuaOpenBlock[] = [];
  const tokenRe: RegExp = /[A-Za-z_][A-Za-z0-9_]*/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(stripped)) !== null) {
    const word: string = m[0];
    const idx: number = m.index;
    // Field/method names follow a SINGLE '.' or ':' in the ORIGINAL source
    // (e.g. `t.end`, `obj:end()`): those names never open or close a block.
    // A '.' belonging to '..' concat or '...' varargs, and a ':' belonging
    // to a '::' label, do NOT make the next identifier a field - without
    // the second-char check `"y"..function() end` would skip the real
    // `function` keyword and false-pass a missing outer `end`.
    const prev: string = idx > 0 ? source[idx - 1]! : "";
    const prev2: string = idx > 1 ? source[idx - 2]! : "";
    if ((prev === "." && prev2 !== ".") || (prev === ":" && prev2 !== ":")) continue;
    if (word === "function" || word === "if" || word === "repeat") {
      stack.push({ kind: word, index: idx });
    } else if (word === "for" || word === "while") {
      stack.push({ kind: word === "for" ? "pending:for" : "pending:while", index: idx });
    } else if (word === "do") {
      const top: LuaOpenBlock | undefined = stack[stack.length - 1];
      if (top !== undefined && (top.kind === "pending:for" || top.kind === "pending:while")) {
        top.kind = top.kind.slice(8) as LuaBlockKind;
      } else {
        stack.push({ kind: "do", index: idx });
      }
    } else if (word === "end") {
      const top: LuaOpenBlock | undefined = stack.pop();
      if (top === undefined) return `surplus end at line ${lineOf(idx)}: block depth would go negative`;
      if (top.kind === "repeat") return `end at line ${lineOf(idx)} closes repeat opened at line ${lineOf(top.index)} (repeat closes with until)`;
      if (top.kind.startsWith("pending:")) return `end at line ${lineOf(idx)} closes ${top.kind} opened at line ${lineOf(top.index)} before its do`;
    } else if (word === "until") {
      const top: LuaOpenBlock | undefined = stack.pop();
      if (top === undefined) return `surplus until at line ${lineOf(idx)}: block depth would go negative`;
      if (top.kind !== "repeat") return `until at line ${lineOf(idx)} closes ${top.kind} opened at line ${lineOf(top.index)}, not a repeat`;
    }
  }
  if (stack.length > 0) {
    const top: LuaOpenBlock = stack[stack.length - 1]!;
    return `unclosed ${top.kind} opened at line ${lineOf(top.index)}: final block depth ${stack.length} (expected 0)`;
  }
  return null;
}

test("ai-assistance: roblox/loader.lua Lua block balance ends at depth 0 and never goes negative", () => {
  const stripped: string = stripLuaCommentsAndStrings(src);
  assert.equal(stripped.length, src.length, "strip preserves length 1:1");
  assert.equal((stripped.match(/\n/g) ?? []).length, (src.match(/\n/g) ?? []).length, "strip preserves newlines");

  // Strip self-checks mirroring real loader.lua features: keywords inside
  // short strings, line comments, and a --[[...]] block comment (loader.lua:14
  // has 'until' inside the header comment) must vanish from the stripped
  // text, while code after the string/comment survives (sentinelAfter).
  // The escaped-quote short string carries '--[[' (loader.lua keeps '--[['
  // inside short strings) and the backtick case mirrors the '`' short
  // string in the loader: neither may swallow the code that follows.
  const stripCases: Array<{ label: string; lua: string }> = [
    { label: "short string keywords", lua: "local s = \"end function until\"\nlocal sentinelAfter = 1\n" },
    { label: "line comment keywords", lua: "-- end function until repeat\nlocal sentinelAfter = 1\n" },
    {
      label: "block comment keywords",
      lua: "--[[\n  (scan first; gated tools stay locked until then) end function\n]]\nlocal sentinelAfter = 1\n",
    },
    {
      label: "escaped-quote short string containing --[[",
      lua: "local s = \"a \\\" --[[ end function until\"\nlocal sentinelAfter = 1\n",
    },
    { label: "backtick inside short string", lua: "local b = \"` end function until\"\nlocal sentinelAfter = 1\n" },
  ];
  for (const c of stripCases) {
    const caseStripped: string = stripLuaCommentsAndStrings(c.lua);
    assert.equal(caseStripped.length, c.lua.length, `${c.label}: strip preserves length`);
    assert.doesNotMatch(caseStripped, /\b(?:end|function|until|repeat)\b/, `${c.label}: keywords absent after stripping`);
    assert.ok(caseStripped.includes("sentinelAfter"), `${c.label}: code after the string/comment survives stripping`);
    assert.equal(luaBlockBalanceError(c.lua, caseStripped), null, `${c.label}: stripped text balances`);
  }

  // The whole loader balances under the fixed field-skip rule.
  const err: string | null = luaBlockBalanceError(src, stripped);
  assert.ok(err === null, err ?? "block balance failed");

  // The checker itself catches the failure class it exists for.
  const surplus: string = "local function f() end end\n";
  assert.match(luaBlockBalanceError(surplus, stripLuaCommentsAndStrings(surplus)) ?? "", /surplus end/);
  const unclosed: string = "if true then\n  while x do\n";
  assert.match(luaBlockBalanceError(unclosed, stripLuaCommentsAndStrings(unclosed)) ?? "", /unclosed/);
  const balanced: string = "local function f() for i = 1, 2 do if i then repeat until i end end return f end\n";
  assert.equal(luaBlockBalanceError(balanced, stripLuaCommentsAndStrings(balanced)), null);
  const fieldNamed: string = "local t = x.end\no:end()\n";
  assert.equal(luaBlockBalanceError(fieldNamed, stripLuaCommentsAndStrings(fieldNamed)), null, "field/method names after single ./: do not affect balance");

  // '..' concat (and '...') must not turn the next keyword into a "field":
  // the anonymous function after .. opens a real block, so the balanced
  // form passes and the same form minus the outer end is reported unclosed
  // instead of false-passing.
  for (const concatFn of [
    "function g() local x = \"y\"..function() return 1 end end\n",
    "function g() local x = \"y\" .. function() return 1 end end\n",
  ] as const) {
    assert.equal(
      luaBlockBalanceError(concatFn, stripLuaCommentsAndStrings(concatFn)),
      null,
      `"y"..function form balances: ${concatFn.trim()}`,
    );
    const missingOuter: string = concatFn.replace(/ end\n$/, "\n");
    assert.match(
      luaBlockBalanceError(missingOuter, stripLuaCommentsAndStrings(missingOuter)) ?? "",
      /unclosed/,
      `"y"..function without the outer end is reported unclosed, not skipped: ${missingOuter.trim()}`,
    );
  }
  const varargEnd: string = "local function f(...) return ...end\n";
  assert.equal(
    luaBlockBalanceError(varargEnd, stripLuaCommentsAndStrings(varargEnd)),
    null,
    "...end: the end after varargs closes the function (not a field name)",
  );
});
