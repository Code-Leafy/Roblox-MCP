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
  const stripped = src.replace(/^\(function\(\)\r?\n[\s\S]*?^end\)\(\)\r?\n/gm, "");
  const topLevelLocals = stripped.split(/\r?\n/).filter((line) => /^local\s/.test(line));
  assert.ok(
    topLevelLocals.length <= 195,
    `main-chunk top-level locals = ${topLevelLocals.length} (must stay <= 195; Luau hard-caps at 200). Wrap self-contained sections in a one-shot closure instead of adding top-level locals.`,
  );
  const closures = src.match(/^\(function\(\)/gm) ?? [];
  assert.ok(closures.length >= 2, "input and discover/gc sections remain closure-wrapped");
});
