// Static checks over roblox/loader.lua for the flow recorder
// (flow_start / flow_events / flow_stop) and CFrame bookmarks
// (bookmark_save / bookmark_list / bookmark_goto / bookmark_delete).
// The loader is Luau and never compiled by tsc; there is no Luau runtime in
// this repo, so these assertions pin the contract text only.
// Run: node --experimental-strip-types --test test/loader-flow-bookmark-static.test.ts
// Erasable TS only (type annotations / `as`) so Node's strip-types runs it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root: string = resolve(import.meta.dirname, "..");
const loaderPath: string = resolve(root, "roblox", "loader.lua");
const src: string = readFileSync(loaderPath, "utf8");

function mustIdx(marker: string, from: number = 0): number {
  const i: number = src.indexOf(marker, from);
  assert.ok(i >= 0, `expected loader.lua to contain: ${marker}`);
  return i;
}

function sliceBetween(startMarker: string, endMarker: string): string {
  const start: number = mustIdx(startMarker);
  const end: number = mustIdx(endMarker, start + startMarker.length);
  assert.ok(end > start, `${startMarker} precedes ${endMarker}`);
  return src.slice(start, end);
}

const FLOW_BOOKMARK_KINDS: string[] = [
  "flow_start",
  "flow_events",
  "flow_stop",
  "bookmark_save",
  "bookmark_list",
  "bookmark_goto",
  "bookmark_delete",
];

// Whole new region: flow recorder + bookmarks (ends at the poll loop section).
const region: string = sliceBetween("-- Remote flow recorder + CFrame bookmarks.", "-- Poll loop: GET /poll");
const flowStartBlock: string = sliceBetween("HANDLERS.flow_start = function", "HANDLERS.flow_events = function");
const flowEventsBlock: string = sliceBetween("HANDLERS.flow_events = function", "HANDLERS.flow_stop = function");
const flowStopBlock: string = sliceBetween("HANDLERS.flow_stop = function", "-- Bookmarks ---");
const bookmarkSaveBlock: string = sliceBetween("HANDLERS.bookmark_save = function", "HANDLERS.bookmark_list = function");
const bookmarkListBlock: string = sliceBetween("HANDLERS.bookmark_list = function", "HANDLERS.bookmark_goto = function");
const bookmarkGotoBlock: string = sliceBetween("HANDLERS.bookmark_goto = function", "HANDLERS.bookmark_delete = function");
const bookmarkDeleteBlock: string = sliceBetween("HANDLERS.bookmark_delete = function", "-- Poll loop: GET /poll");
const hookRegion: string = sliceBetween("FLOW_BM.makeHook = function(store)", "HANDLERS.flow_start = function");

// ---------------------------------------------------------------------------
// Registration + ordering
// ---------------------------------------------------------------------------

test("loader flow/bookmark static: all 7 HANDLERS are registered as functions", () => {
  for (const kind of FLOW_BOOKMARK_KINDS) {
    const re = new RegExp("HANDLERS\\." + kind + "\\s*=\\s*function\\s*\\(");
    assert.match(src, re, `HANDLERS.${kind} registered as a function`);
  }
});

test("loader flow/bookmark static: handlers precede dispatchJob and HANDLERS lookup untouched", () => {
  const flowIdx: number = mustIdx("HANDLERS.flow_start = function");
  const deleteIdx: number = mustIdx("HANDLERS.bookmark_delete = function");
  const dispatchIdx: number = mustIdx("local function dispatchJob(");
  assert.ok(flowIdx < deleteIdx, "flow_start precedes bookmark_delete");
  assert.ok(deleteIdx < dispatchIdx, "flow/bookmark handlers precede dispatchJob");
  assert.match(src, /local handler = HANDLERS\[kind\]/, "dispatch still resolves handlers from HANDLERS");
});

test("loader flow/bookmark static: section is additive inside instance_destroy .. poll loop, remote spy preserved", () => {
  const destroyEnd: number = mustIdx("HANDLERS.instance_destroy = function");
  const sectionIdx: number = mustIdx("-- Remote flow recorder + CFrame bookmarks.");
  const pollIdx: number = mustIdx("-- Poll loop: GET /poll");
  assert.ok(destroyEnd < sectionIdx && sectionIdx < pollIdx, "new section sits after instance_destroy and before poll loop");
  for (const kind of ["remote_spy_start", "remote_spy_stop", "remote_events"]) {
    assert.match(src, new RegExp("HANDLERS\\." + kind + "\\s*=\\s*function\\s*\\("), `HANDLERS.${kind} preserved`);
  }
});

// ---------------------------------------------------------------------------
// flow_start: hook install + soft failure
// ---------------------------------------------------------------------------

test("loader flow/bookmark static: flow_start resets __ROBLOX_MCP_FLOW__ and references hookmetamethod/getnamecallmethod/__namecall", () => {
  assert.match(src, /KEY = "__ROBLOX_MCP_FLOW__"/);
  assert.match(flowStartBlock, /local store = \{ recording = true, entries = \{\}, orig = nil \}/);
  assert.match(flowStartBlock, /setEnvKey\(GENv, FLOW_BM.KEY, store\)/);
  assert.match(flowStartBlock, /resolveName\("hookmetamethod"\)/);
  assert.match(flowStartBlock, /resolveName\("getnamecallmethod"\)/);
  assert.match(flowStartBlock, /pcall\(hmm, GAME, "__namecall", hookFn\)/);
  assert.match(flowStartBlock, /store\.orig = orig/);
  assert.match(flowStartBlock, /return \{ recording = true, count = 0, mode = "hookmetamethod" \}/);
});

test("loader flow/bookmark static: flow_start soft-errors when hook capabilities are missing", () => {
  assert.match(flowStartBlock, /return \{ recording = false, error = "missing capability: hookmetamethod" \}/);
  assert.match(flowStartBlock, /return \{ recording = false, error = "missing capability: getnamecallmethod" \}/);
  assert.match(flowStartBlock, /return \{ recording = false, error = "missing capability: game \(DataModel global not available\)" \}/);
  assert.match(flowStartBlock, /return \{ recording = false, error = "missing capability: hookmetamethod failed: " \.\. tostringSafe\(orig\) \}/);
  // Soft: never throws on missing hooks.
  assert.doesNotMatch(flowStartBlock, /error\("missing capability/);
});

test("loader flow/bookmark static: flow hook gates on FireServer/InvokeServer/FireClient/InvokeClient and always forwards orig", () => {
  for (const method of ["FireServer", "InvokeServer", "FireClient", "InvokeClient"]) {
    assert.match(region, new RegExp(`${method} = true`), `FLOW_METHODS includes ${method}`);
  }
  assert.match(hookRegion, /if store\.recording == true then/);
  assert.match(hookRegion, /if method == nil or FLOW_BM\.METHODS\[method\] ~= true then return end/);
  assert.match(hookRegion, /local orig = store\.orig/);
  assert.match(hookRegion, /return orig\(selfInst, \.\.\.\)/);
  assert.match(hookRegion, /if isFunctionValue\(orig\) then/);
  assert.match(hookRegion, /newcclosure/);
});

test("loader flow/bookmark static: event shape is {t, remote, method, args} with serializeValue args and per-arg cap", () => {
  assert.match(hookRegion, /t = osClockMs\(\),/);
  assert.match(hookRegion, /remote = FLOW_BM\.remoteName\(selfInst\),/);
  assert.match(hookRegion, /method = method,/);
  assert.match(hookRegion, /args = FLOW_BM\.serializeArgs\(argsPack\),/);
  assert.match(region, /FLOW_BM\.remoteName = function\(selfInst\)/);
  assert.match(region, /selfInst:GetFullName\(\)/);
  assert.match(region, /pcall\(serializeValue, argsPack\[i\], 1, \{\}\)/);
  assert.match(region, /MAX_ARGS = 16/);
  assert.match(region, /ARG_CAP = 512/);
  assert.match(region, /if type\(sv\) == "string" and #sv > FLOW_BM.ARG_CAP then/);
});

test("loader flow/bookmark static: flow buffer cap is 1000, drops oldest entries", () => {
  assert.match(region, /CAP = 50000/);
  assert.match(hookRegion, /while #entries > FLOW_BM.CAP do\s*\n\s*table\.remove\(entries, 1\)\s*\n\s*end/);
});

// ---------------------------------------------------------------------------
// flow_events / flow_stop
// ---------------------------------------------------------------------------

test("loader flow/bookmark static: flow_events slices by limit, clears on clear == true, reports recording", () => {
  assert.match(region, /DEF_LIMIT = 100/);
  assert.match(flowEventsBlock, /local limit = numField\(payload, "limit", FLOW_BM.DEF_LIMIT\)/);
  assert.match(flowEventsBlock, /if #entries > limit then startIdx = #entries - limit \+ 1 end/);
  assert.match(flowEventsBlock, /if payload\.clear == true then\s*\n\s*store\.entries = \{\}/);
  for (const field of ["events", "count", "recording", "cleared"]) {
    assert.match(flowEventsBlock, new RegExp(`\\n\\s*${field} = `), `flow_events response carries ${field}`);
  }
  assert.match(flowEventsBlock, /recording = store\.recording == true/);
});

test("loader flow/bookmark static: flow_stop sets recording=false and best-effort restorefunction with pass-through note", () => {
  assert.match(flowStopBlock, /store\.recording = false/);
  assert.match(flowStopBlock, /local rf = resolveName\("restorefunction"\)/);
  assert.match(flowStopBlock, /if isFunctionValue\(rf\) and isFunctionValue\(store\.orig\) then\s*\n\s*local ok = pcall\(rf, store\.orig\)/);
  assert.match(flowStopBlock, /count = #entries,/);
  assert.match(flowStopBlock, /recording = false,/);
  assert.match(flowStopBlock, /remains as a pass-through/);
});

test("loader flow/bookmark static: remote_spy_stop mirrors flow restore attempt (A-C2/B6)", () => {
  const spyStop: string = sliceBetween("HANDLERS.remote_spy_stop = function", "HANDLERS.remote_events");
  assert.match(spyStop, /resolveName\("restorefunction"\)/);
  assert.match(spyStop, /pcall\(rf, spy\.original\)/);
  assert.match(spyStop, /restored = restored/);
  assert.match(spyStop, /remains as a pass-through/);
});

// ---------------------------------------------------------------------------
// Bookmarks
// ---------------------------------------------------------------------------

test("loader flow/bookmark static: bookmark store key + save uses HRP CFrame GetComponents (12 numbers) + epoch at", () => {
  assert.match(region, /BM_KEY = "__ROBLOX_MCP_BOOKMARKS__"/);
  assert.match(region, /FLOW_BM\.bmStore = function\(\)/);
  assert.match(bookmarkSaveBlock, /error\("no character\/HumanoidRootPart", 0\)/);
  assert.match(bookmarkSaveBlock, /cf:GetComponents\(\)/);
  // GetComponents returns 12 VALUES, not a table: must be packed { ... }.
  assert.match(bookmarkSaveBlock, /\{ cf:GetComponents\(\) \}/);
  assert.match(bookmarkSaveBlock, /for i = 1, 12 do/);
  assert.match(bookmarkSaveBlock, /if type\(v\) ~= "number" then/);
  assert.match(bookmarkSaveBlock, /map\[name\] = \{ cf = nums, at = at \}/);
  assert.match(bookmarkSaveBlock, /return \{ name = name, savedAt = at \}/);
  assert.match(region, /FLOW_BM\.hrp = function\(\)/);
  assert.match(region, /FindFirstChild\("HumanoidRootPart"\)/);
});

test("loader flow/bookmark static: bookmark_list returns {bookmarks:[{name, at}]} sorted by name", () => {
  assert.match(bookmarkListBlock, /table\.sort\(names\)/);
  assert.match(bookmarkListBlock, /out\[i\] = \{ name = names\[i\], at = bm\.at \}/);
  assert.match(bookmarkListBlock, /return \{ bookmarks = out \}/);
});

test("loader flow/bookmark static: bookmark_goto rebuilds CFrame.new(12 comps), zeroes velocity in pcall, errors with available names", () => {
  assert.match(bookmarkGotoBlock, /error\("unknown bookmark: " \.\. tostringSafe\(name\) \.\. " \(available: "/);
  assert.match(bookmarkGotoBlock, /table\.concat\(avail, ", "\)/);
  assert.match(bookmarkGotoBlock, /error\("no character\/HumanoidRootPart", 0\)/);
  assert.match(bookmarkGotoBlock, /local cframeLib = resolveName\("CFrame"\)/);
  assert.match(bookmarkGotoBlock, /cframeLib\.new\(comps\[1\], comps\[2\], comps\[3\], comps\[4\], comps\[5\], comps\[6\],/);
  assert.match(bookmarkGotoBlock, /comps\[7\], comps\[8\], comps\[9\], comps\[10\], comps\[11\], comps\[12\]\)/);
  assert.match(bookmarkGotoBlock, /pcall\(function\(\) hrp\.CFrame = newCf end\)/);
  assert.match(bookmarkGotoBlock, /assembly|\bpcall\(function\(\)[\s\S]{0,220}AssemblyLinearVelocity = v3\.new\(0, 0, 0\)/);
  assert.match(bookmarkGotoBlock, /return \{ name = name, moved = true \}/);
});

test("loader flow/bookmark static: bookmark_delete removes the key and reports deleted bool", () => {
  assert.match(bookmarkDeleteBlock, /local existed = map\[name\] ~= nil/);
  assert.match(bookmarkDeleteBlock, /map\[name\] = nil/);
  assert.match(bookmarkDeleteBlock, /setEnvKey\(GENv, FLOW_BM.BM_KEY, map\)/);
  assert.match(bookmarkDeleteBlock, /return \{ name = name, deleted = existed \}/);
});
