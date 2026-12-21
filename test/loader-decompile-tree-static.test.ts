// Static checks over roblox/loader.lua for script_decompile source paging +
// empty-decompile errors and instance_tree root honoring/effectiveRoot echo.
// The loader is Luau and is never compiled by tsc, so these assertions pin the
// contract text. Erasable TS only so Node's strip-types runs it.
// Run: node --experimental-strip-types --test test/loader-decompile-tree-static.test.ts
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

function sliceBetween(fromMarker: string, toMarker: string): string {
  const start: number = mustIdx(fromMarker);
  const end: number = mustIdx(toMarker, start + fromMarker.length);
  assert.ok(end > start, `${fromMarker} precedes ${toMarker}`);
  return src.slice(start, end);
}

const dispatchBlock: string = sliceBetween("local function dispatchJob(ticket)", "runJobThread = function(ticket)");
const decompileBlock: string = sliceBetween("HANDLERS.script_decompile = function(payload)", "-- Screenshot:");
const treeBlock: string = sliceBetween("local function jobInstanceTree(payload)", "HANDLERS.instance_tree = jobInstanceTree");
const flowRegion: string = sliceBetween("local FLOW_BM = {", "UI text extraction");
// End at the AI-assistance header: the sections after heap_strings are
// closure-wrapped with their own top-level locals (see heap-static).
const heapRegion: string = sliceBetween("-- Heap string harvest", "-- AI-assistance jobs: players_snapshot");

// ---------------------------------------------------------------------------
// script_decompile: offset/limit chunking
// ---------------------------------------------------------------------------

test("loader decompile static: offset default 0, limit default 8000 clamped <=20000 then serialized-string cap", () => {
  assert.match(decompileBlock, /local limit = numField\(payload, "limit", 8000\)/);
  assert.match(decompileBlock, /limit = math\.floor\(limit\)/);
  assert.match(decompileBlock, /if limit > 200000 then limit = 200000 end/);
  assert.match(decompileBlock, /if limit > SERIALIZE_STRING_LIMIT then limit = SERIALIZE_STRING_LIMIT end/);
  assert.match(decompileBlock, /if limit < 1 then limit = 1 end/);
  assert.match(decompileBlock, /local offset = numField\(payload, "offset", 0\)/);
  assert.match(decompileBlock, /offset = math\.floor\(offset\)/);
  assert.match(decompileBlock, /if offset < 0 then offset = 0 end/);
  // Old whole-source truncation is gone from both modes.
  assert.doesNotMatch(decompileBlock, /truncateString\(src, limit\)/);
  assert.doesNotMatch(decompileBlock, /truncateString\(bc, limit\)/);
});

test("loader decompile static: handler-local chunkOf slices with string.sub and computes nextOffset/truncated", () => {
  assert.match(decompileBlock, /local function chunkOf\(src\)/);
  assert.match(decompileBlock, /local total = #src/);
  assert.match(decompileBlock, /if offset < total then\s*\n\s*slice = string\.sub\(src, offset \+ 1, offset \+ limit\)\s*\n\s*end/);
  assert.match(decompileBlock, /local nextOffset = offset \+ #slice/);
  assert.match(decompileBlock, /return slice, total, nextOffset, nextOffset < total/);
});

test("loader decompile static: result preserves legacy fields and adds totalLength/offset/nextOffset", () => {
  assert.match(
    decompileBlock,
    /mode = "decompile",\s*\n\s*source = slice,\s*\n\s*truncated = more,\s*\n\s*byteLength = total,\s*\n\s*totalLength = total,\s*\n\s*offset = offset,\s*\n\s*nextOffset = nextOff,/,
  );
  // Bytecode fallback gets the same paging contract.
  assert.match(
    decompileBlock,
    /mode = "bytecode", fallback = true,\s*\n\s*note = "decompile unavailable or failed \(" \.\. tostringSafe\(decompileErr\)\s*\n\s*\.\. "\); returning raw bytecode from getscriptbytecode",/,
  );
  assert.match(
    decompileBlock,
    /source = slice,\s*\n\s*truncated = more,\s*\n\s*byteLength = total,\s*\n\s*totalLength = total,\s*\n\s*offset = offset,\s*\n\s*nextOffset = nextOff,/,
  );
});

test("loader decompile static: empty/whitespace decompile result is a typed error, not empty ok", () => {
  assert.match(
    decompileBlock,
    /if trimString\(src\) == "" then\s*\n\s*error\("empty decompile result for " \.\. tostringSafe\(entry\.path\)\s*\n\s*\.\. " \(script may be a shell\/clone with no source\)", 0\)\s*\n\s*end/,
  );
  // Checked before any successful decompile return.
  assert.ok(
    decompileBlock.indexOf('if trimString(src) == "" then') < decompileBlock.indexOf("local slice, total, nextOff, more = chunkOf(src)"),
    "empty check precedes the decompile slice return",
  );
});

test("loader decompile static: the 20000000-char cap lives in dispatchJob's serializeValue, not decompile()", () => {
  // serializeValue caps every string at SERIALIZE_STRING_LIMIT (20000000;
  // Epic2 raised it from 200000, while the handler's own 200000 chunk
  // clamp above is unchanged). Boundary-pinned so a prefix cannot pass.
  assert.match(src, /local SERIALIZE_STRING_LIMIT = 20000000(?!\d)/);
  assert.match(src, /if tv == "string" then\s*\n\s*return truncateString\(v, SERIALIZE_STRING_LIMIT\)/);
  // dispatchJob serializes the handler result through serializeValue before POST.
  assert.match(dispatchBlock, /local sv = serializeValue\(valueOrErr, 0, \{\}\)/);
  assert.match(dispatchBlock, /if sv ~= nil then result\.value = sv end/);
  // The handler therefore clamps chunks to that limit and documents it.
  assert.match(decompileBlock, /serializeValue\(\),\s*\n\s*-- which caps every string at SERIALIZE_STRING_LIMIT \(20000000\)/);
});

// ---------------------------------------------------------------------------
// instance_tree: payload.root + payload.path root resolution
// ---------------------------------------------------------------------------

test("loader tree static: jobInstanceTree honors payload.root and payload.path, defaulting to game", () => {
  assert.match(treeBlock, /local rootArg = payload\.root/);
  assert.match(treeBlock, /if rootArg == nil or rootArg == "" then\s*\n\s*rootArg = payload\.path\s*\n\s*end/);
  assert.match(treeBlock, /if rootArg ~= nil and rootArg ~= "" then\s*\n\s*treeRoot = resolveInstancePath\(rootArg\)\s*\n\s*end/);
  assert.match(treeBlock, /treeRoot = GAME/);
  assert.match(treeBlock, /missing capability: game \(DataModel global not available\)/);
});

test("loader tree static: effectiveRoot echoed as resolved path / game / gethui; depth+maxNodes preserved", () => {
  assert.match(
    treeBlock,
    /if treeRootMode == "gethui" then\s*\n\s*tree\.effectiveRoot = "gethui"\s*\n\s*elseif treeRoot == GAME then\s*\n\s*tree\.effectiveRoot = "game"\s*\n\s*else\s*\n\s*tree\.effectiveRoot = instancePath\(treeRoot\)/,
  );
  assert.match(treeBlock, /if treeRootMode ~= nil then tree\.root = treeRootMode end/);
  assert.match(treeBlock, /local depth = numField\(payload, "maxDepth", numField\(payload, "depth", 3\)\)/);
  assert.match(treeBlock, /local maxChildren = numField\(payload, "maxChildren", 10000\)/);
  assert.match(treeBlock, /local maxNodes = numField\(payload, "maxNodes", 10000\)/);
  assert.match(treeBlock, /local tree = buildInstanceTree\(treeRoot, depth, maxNodes, nil, maxChildren\)/);
  // gethui branch unchanged (gated, pcall, Instance-checked).
  assert.match(treeBlock, /payload\.root == "gethui"/);
  assert.match(treeBlock, /resolveName\("gethui"\)/);
  assert.match(treeBlock, /error\("missing capability: gethui", 0\)/);
  assert.match(treeBlock, /pcall\(gethuiFn\)/);
  assert.match(treeBlock, /isInstanceValue\(hui\)/);
});

test("loader tree static: instance_tree and gethui_tree registrations preserved", () => {
  assert.match(src, /HANDLERS\.instance_tree = jobInstanceTree/);
  const alias: string = sliceBetween("HANDLERS.gethui_tree = function", "HANDLERS.instance_search = function");
  assert.match(alias, /payload\.root = "gethui"/);
  assert.match(alias, /jobInstanceTree\(payload\)/);
});

// ---------------------------------------------------------------------------
// Register discipline: zero new top-level locals (Luau 200-register cap)
// ---------------------------------------------------------------------------

test("loader decompile/tree static: new regions add no top-level locals; FLOW_BM usage + heap discipline pinned", () => {
  const treeBody: string = treeBlock.slice(treeBlock.indexOf("\n") + 1);
  assert.doesNotMatch(decompileBlock, /^local /m, "script_decompile region adds no top-level local");
  assert.doesNotMatch(treeBody, /^local /m, "jobInstanceTree body adds no top-level local");
  // FLOW_BM consolidation: exactly one top-level local in the section and the
  // FLOW_BM token usage count unchanged.
  assert.match(src, /local FLOW_BM = \{/);
  assert.equal((flowRegion.match(/^local /gm) ?? []).length, 1, "flow/bookmark region keeps exactly one top-level local (FLOW_BM)");
  assert.equal((flowRegion.match(/FLOW_BM/g) ?? []).length, 36, "FLOW_BM usage count stays 36");
  // Heap section adds no top-level locals.
  assert.equal((heapRegion.match(/^local /gm) ?? []).length, 0, "heap_strings section adds no top-level locals");
  assert.doesNotMatch(src, /^local function heap/m, "no top-level local function for heap helpers");
});
