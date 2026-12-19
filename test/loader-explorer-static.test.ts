// Static checks over roblox/loader.lua for the explorer jobs:
// instance_properties, instance_find, class_histogram, services_inventory.
// The loader is Luau and is never compiled by tsc, so these assertions pin
// the contract text (no Luau runtime available here - static only).
// Run: node --experimental-strip-types --test test/loader-explorer-static.test.ts
// Erasable TS only (type annotations / `as`) so Node's strip-types runs it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root: string = resolve(import.meta.dirname, "..");
const loaderPath: string = resolve(root, "roblox", "loader.lua");
const src: string = readFileSync(loaderPath, "utf8");

function idx(marker: string, from: number = 0): number {
  return src.indexOf(marker, from);
}

function mustIdx(marker: string, from: number = 0): number {
  const i = idx(marker, from);
  assert.ok(i >= 0, `expected loader.lua to contain: ${marker}`);
  return i;
}

function sliceBetween(startMarker: string, endMarker: string): string {
  const start = mustIdx(startMarker);
  const end = mustIdx(endMarker, start + startMarker.length);
  assert.ok(end > start, `${startMarker} precedes ${endMarker}`);
  return src.slice(start, end);
}

const EXPLORER_KINDS: string[] = [
  "instance_properties",
  "instance_find",
  "class_histogram",
  "services_inventory",
];

// Region holding the explorer helpers + the 4 handlers (ends at remote_list).
const explorerRegion: string = sliceBetween(
  "-- Explorer jobs: instance_properties / instance_find / class_histogram /",
  "HANDLERS.remote_list = function",
);
const propsBlock: string = sliceBetween("HANDLERS.instance_properties = function", "-- [explorer:instance_find]");
const findBlock: string = sliceBetween("HANDLERS.instance_find = function", "-- [explorer:class_histogram]");
const histoBlock: string = sliceBetween("HANDLERS.class_histogram = function", "-- [explorer:services_inventory]");
const servicesBlock: string = sliceBetween("HANDLERS.services_inventory = function", "HANDLERS.remote_list = function");

test("loader explorer static: the 4 explorer HANDLERS are registered as functions", () => {
  for (const kind of EXPLORER_KINDS) {
    const re = new RegExp("HANDLERS\\." + kind + "\\s*=\\s*function\\s*\\(");
    assert.match(src, re, `HANDLERS.${kind} registered as a function`);
  }
});

test("loader explorer static: prior handler kinds remain registered (additive only)", () => {
  const PRIOR: string[] = [
    "execute",
    "instance_tree",
    "instance_search",
    "remote_list",
    "remote_spy_start",
    "remote_spy_stop",
    "remote_events",
    "script_list",
    "script_search",
    "script_decompile",
    "screenshot",
    "click",
    "key_press",
    "type_text",
    "console_read",
    "console_clear",
    "snapshot_take",
    "wait_for",
    "scan",
    "shutdown",
    "game_info",
    "teleport_to_place",
    "server_hop",
    "remote_spy_poll",
  ];
  for (const kind of PRIOR) {
    const re = new RegExp("HANDLERS\\." + kind + "\\s*=\\s*(function|jobInstanceTree)");
    assert.match(src, re, `HANDLERS.${kind} still registered`);
  }
  // Explorer block must sit before dispatchJob and not replace dispatch wiring.
  const explorerIdx = mustIdx("HANDLERS.instance_properties = function");
  const dispatchIdx = mustIdx("local function dispatchJob(");
  assert.ok(explorerIdx < dispatchIdx, "explorer handlers precede dispatchJob");
  assert.match(src, /local handler = HANDLERS\[kind\]/, "dispatch still resolves handlers from HANDLERS");
});

test("loader explorer static: no GetDescendantsOfClass call (not a real API)", () => {
  assert.equal(src.indexOf("GetDescendantsOfClass"), -1, "GetDescendantsOfClass must not appear in loader.lua");
});

test("loader explorer static: instance_properties uses ReflectionService behind pcall, reflection-first", () => {
  // Acquired by name (it is NotReplicated), inside pcall, and GetPropertiesOfClass pcall'd.
  const svcIdx = mustIdx('GAME:GetService("ReflectionService")', mustIdx("-- Explorer jobs:"));
  const regionStart = mustIdx("-- Explorer jobs:");
  const svcRel = svcIdx - regionStart;
  const svcPcall = explorerRegion.lastIndexOf("pcall(", svcRel);
  assert.ok(svcPcall >= 0 && svcRel - svcPcall < 60, "ReflectionService acquisition is inside a pcall");
  const gpIdx = mustIdx("GetPropertiesOfClass", svcIdx);
  const gpRel = gpIdx - regionStart;
  const gpPcall = explorerRegion.lastIndexOf("pcall(", gpRel);
  assert.ok(gpPcall >= 0, "GetPropertiesOfClass call is pcall-wrapped");
  assert.ok(gpRel - gpPcall < 160, "pcall immediately encloses GetPropertiesOfClass");
  // Handler calls the reflection probe before falling back to "none"
  // (no embedded catalog).
  const callIdx = mustIdx("explorerReflectPropertyNames(className)", mustIdx("HANDLERS.instance_properties = function"));
  const noneIdx = mustIdx('source = "none"', callIdx);
  assert.ok(callIdx < noneIdx, "reflection attempt happens before the empty fallback");
  assert.match(propsBlock, /if \#payloadNames > 0 then[\s\S]*source = "payload"/, "explicit payload.properties wins");
  assert.match(propsBlock, /if useReflection == nil then useReflection = true end/, "useReflection defaults true");
  assert.match(propsBlock, /if useReflection ~= false then[\s\S]*explorerReflectPropertyNames/, "reflection gated by useReflection");
  assert.match(propsBlock, /propertySource = source/, "propertySource reported");
  assert.match(propsBlock, /reflectionError = /, "reflectionError surfaced");
});

test("loader explorer static: instance_properties pcall-reads each property and serializes values", () => {
  const readIdx = mustIdx("local okRead, v = pcall(function() return inst[prop] end)", mustIdx("HANDLERS.instance_properties = function"));
  const propsIdx = mustIdx("props[prop] =", readIdx);
  assert.ok(propsIdx > readIdx, "per-property result built after pcall read");
  assert.match(propsBlock, /value = serializeValue\(v, 1, \{\}\)/, "successful read serialized");
  assert.match(propsBlock, /error = truncateString\(tostringSafe\(v\), 300\)/, "failed read records error string");
  assert.match(propsBlock, /valueType = typeofSafe\(v\)/, "valueType recorded");
  // Target resolution: path via resolveInstancePath, selector via descendants first-match.
  assert.match(explorerRegion, /local function explorerResolveTarget\(payload\)/);
  assert.match(explorerRegion, /resolveInstancePath\(pathStr\)/);
  assert.match(explorerRegion, /local descs = getDescendantsList\(GAME\)/);
  assert.match(explorerRegion, /if nameSel == nil and classSel == nil then return GAME end/);
  // Output shape
  assert.match(propsBlock, /className = className/);
  assert.match(propsBlock, /path = instancePath\(inst\)/);
  assert.match(propsBlock, /name = instanceName\(inst\)/);
  // No embedded 488-entry catalog: handler only consumes payload.properties.
  assert.ok(!/propsCatalog|PROPERTY_CATALOG|488/.test(explorerRegion), "no embedded property catalog in loader");
});

test("loader explorer static: instance_properties caps (maxProps default 100, hard cap 200)", () => {
  assert.match(explorerRegion, /local EXPLORER_MAX_PROPS = 200/);
  assert.match(propsBlock, /numField\(payload, "maxProps", 100\)/);
  assert.match(propsBlock, /if maxProps > EXPLORER_MAX_PROPS then maxProps = EXPLORER_MAX_PROPS end/);
  assert.match(propsBlock, /if \#capped >= maxProps then[\s\S]*listTruncated = true/, "property list truncated at maxProps");
  assert.match(propsBlock, /if listTruncated then out\.propertiesTruncated = true end/);
});

test("loader explorer static: instance_find filters via GetDescendants + IsA, tag via CollectionService:GetTagged", () => {
  // Traversal: GetDescendants list + IsA (never a GetDescendantsOfClass call).
  assert.match(findBlock, /candidates = getDescendantsList\(root\)/);
  assert.match(explorerRegion, /inst:IsA\(className\)/);
  assert.match(findBlock, /explorerClassMatches\(inst, className\)/);
  // CollectionService obtained with FindService (pcall), GetTagged pcall'd.
  assert.match(findBlock, /GAME:FindService\("CollectionService"\)/);
  assert.match(findBlock, /cs:GetTagged\(tag\)/);
  assert.match(findBlock, /inst:IsDescendantOf\(root\)/, "tagged candidates restricted to root");
  // Attribute filter (presence + value) and propertyEquals via pcall read.
  assert.match(findBlock, /inst:GetAttribute\(attribute\.name\)/);
  assert.match(findBlock, /inst\[propertyEquals\.property\]/);
  assert.match(findBlock, /explorerValuesMatch\(actual, attribute\.value\)/);
  assert.match(findBlock, /explorerValuesMatch\(actual, propertyEquals\.value\)/);
  // Name filter is plain case-insensitive substring (ciContains exists).
  assert.match(findBlock, /ciContains\(instanceName\(inst\), namePattern\)/);
  // Result rows: name, className, path.
  assert.match(findBlock, /name = instanceName\(inst\)/);
  assert.match(findBlock, /className = instanceClass\(inst\)/);
  assert.match(findBlock, /path = instancePath\(inst\)/);
});

test("loader explorer static: instance_find cursor pagination, limits and caps", () => {
  assert.match(explorerRegion, /local EXPLORER_FIND_MAX_LIMIT = 500/);
  assert.match(explorerRegion, /local EXPLORER_FIND_MATCH_CAP = 10000/);
  assert.match(explorerRegion, /local EXPLORER_SCAN_CAP = 200000/);
  assert.match(findBlock, /numField\(payload, "limit", 100000\)/);
  assert.match(findBlock, /if limit > EXPLORER_FIND_MAX_LIMIT then limit = EXPLORER_FIND_MAX_LIMIT end/);
  assert.match(findBlock, /math\.floor\(numField\(payload, "cursor", 0\)\)/);
  assert.match(findBlock, /local pageStart = cursor \+ 1/);
  assert.match(findBlock, /if pageEnd < totalMatches then nextCursor = tostring\(pageEnd\) end/);
  assert.match(findBlock, /if nextCursor ~= nil then out\.nextCursor = nextCursor end/);
  assert.match(findBlock, /totalSeen = totalSeen/);
  assert.match(findBlock, /matches = page/);
  assert.match(findBlock, /totalMatches = totalMatches/);
  assert.match(findBlock, /truncated = \(scanTruncated or matchCapReached\)/);
  assert.match(findBlock, /if totalSeen >= EXPLORER_SCAN_CAP then/, "scan bounded by EXPLORER_SCAN_CAP");
  assert.match(findBlock, /if \#matches >= EXPLORER_FIND_MATCH_CAP then/, "match list bounded");
  assert.match(findBlock, /cursorNote = "offset into the filtered matches/, "cursor semantics documented");
});

test("loader explorer static: class_histogram single GetDescendants pass, counts only, 200k cap", () => {
  const descCalls = histoBlock.match(/:GetDescendants\(\)/g) ?? [];
  assert.equal(descCalls.length, 1, "exactly one GetDescendants call in class_histogram");
  assert.match(histoBlock, /numField\(payload, "maxNodes", EXPLORER_SCAN_CAP\)/);
  assert.match(histoBlock, /if cap > EXPLORER_SCAN_CAP then cap = EXPLORER_SCAN_CAP end/);
  assert.match(histoBlock, /if limit > cap then[\s\S]*limit = cap[\s\S]*truncated = true/, "truncated once over cap");
  assert.match(histoBlock, /byClass\[cl\] = \(byClass\[cl\] or 0\) \+ 1/);
  assert.match(histoBlock, /byService\[bucket\] = \(byService\[bucket\] or 0\) \+ 1/);
  assert.match(histoBlock, /local cl = instanceClass\(inst\)/, "exact ClassName buckets");
  assert.match(histoBlock, /total = scanned/);
  assert.match(histoBlock, /byClass = byClass/);
  assert.match(histoBlock, /byService = byService/);
  assert.match(histoBlock, /truncated = truncated/);
  // No instance references in the returned table: counts only.
  assert.ok(!/path = instancePath/.test(histoBlock), "histogram returns no instance rows");
  assert.ok(!/table\.insert\(/.test(histoBlock), "histogram accumulates counts, not instances");
  // Scope root support + service attribution via Parent walk.
  assert.match(histoBlock, /root = resolveInstancePath\(payload\.rootPath\)/);
  assert.match(histoBlock, /local par = instanceParent\(top\)/);
  assert.match(explorerRegion, /local EXPLORER_SCAN_CAP = 200000/);
});

test("loader explorer static: services_inventory probes with FindService only (no GetService in section)", () => {
  assert.ok(!/GetService/.test(servicesBlock), "services_inventory section never mentions/calls GetService");
  assert.ok(!/GetService/.test(explorerRegion.slice(explorerRegion.indexOf("-- [explorer:services_inventory]"))), "no GetService after services_inventory header");
  assert.match(servicesBlock, /GAME:FindService\(n\)/);
  const servicesStart = mustIdx("HANDLERS.services_inventory = function");
  const fsIdx = mustIdx("GAME:FindService(n)", servicesStart);
  const fsRel = fsIdx - servicesStart;
  const fsPcall = servicesBlock.lastIndexOf("pcall(", fsRel);
  assert.ok(fsPcall >= 0 && fsRel - fsPcall < 90, "FindService is pcall-wrapped");
  // Default candidate list copied from research/discover-runtime.json.
  for (const svc of [
    "Workspace",
    "Lighting",
    "ReplicatedStorage",
    "ReplicatedFirst",
    "Players",
    "StarterGui",
    "StarterPack",
    "StarterPlayer",
    "TweenService",
    "MarketplaceService",
    "RunService",
    "SoundService",
    "CollectionService",
    "HttpService",
    "DataStoreService",
    "MemoryStoreService",
    "MessagingService",
    "TextChatService",
    "UserInputService",
    "PhysicsService",
    "ProximityPromptService",
    "GuiService",
    "Teams",
    "CoreGui",
    "VirtualInputManager",
    "ServerScriptService",
    "ServerStorage",
    "ReflectionService",
  ]) {
    assert.ok(explorerRegion.includes(`"${svc}"`), `default candidate list contains ${svc}`);
  }
  assert.match(servicesBlock, /local requested = payload\.services/);
  assert.match(servicesBlock, /table\.insert\(present, \{ name = n, className = instanceClass\(svc\) \}\)/);
  assert.match(servicesBlock, /table\.insert\(absent, \{ name = n, reason = "FindService returned nil/);
  assert.match(servicesBlock, /table\.insert\(absent, \{ name = n, reason = truncateString\(tostringSafe\(svc\), 300\) \}\)/);
  assert.match(servicesBlock, /present = present/);
  assert.match(servicesBlock, /absent = absent/);
  assert.match(servicesBlock, /probed = #names/);
  assert.ok(!/:(AddTag|RemoveTag|SetAttribute|Destroy)\s*\(/.test(explorerRegion), "explorer region performs no mutations");
});

test("loader explorer static: payloadTable used, game capability checked first in each handler", () => {
  for (const kind of EXPLORER_KINDS) {
    const start = mustIdx(`HANDLERS.${kind} = function`);
    const head = src.slice(start, start + 420);
    assert.match(head, /payload = payloadTable\(payload\)/, `${kind} normalizes payload`);
    assert.match(head, /if GAME == nil then\s*\n\s*error\("missing capability: game/, `${kind} capability-checks game first`);
  }
});
