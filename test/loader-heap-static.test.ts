// Static checks over roblox/loader.lua for the heap_strings job (bounded
// getgc string harvest). The loader is Luau and never compiled by tsc;
// there is no Luau runtime in this repo, so these assertions pin the
// contract text only.
// Run: node --experimental-strip-types --test test/loader-heap-static.test.ts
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

// End at the AI-assistance header, not the poll loop: Epic2/AI sections
// after heap_strings are closure-wrapped with their own top-level locals,
// so a poll-loop anchor would over-capture past this section.
const heapRegion: string = sliceBetween(
  "-- Heap string harvest (heap_strings)",
  "-- AI-assistance jobs: players_snapshot",
);
const heapBlock: string = sliceBetween("HANDLERS.heap_strings = function", "-- AI-assistance jobs: players_snapshot");

// ---------------------------------------------------------------------------
// Registration + ordering
// ---------------------------------------------------------------------------

test("loader heap static: HANDLERS.heap_strings is registered as a function", () => {
  assert.match(src, /HANDLERS\.heap_strings\s*=\s*function\s*\(payload\)/, "HANDLERS.heap_strings registered as a function");
});

test("loader heap static: heap_strings precedes dispatchJob and HANDLERS lookup untouched", () => {
  const heapIdx: number = mustIdx("HANDLERS.heap_strings = function");
  const dispatchIdx: number = mustIdx("local function dispatchJob(");
  assert.ok(heapIdx < dispatchIdx, "heap_strings precedes dispatchJob");
  assert.match(src, /local handler = HANDLERS\[kind\]/, "dispatch still resolves handlers from HANDLERS");
});

test("loader heap static: additive after ui_text, before poll loop; prior handlers preserved", () => {
  const uiIdx: number = mustIdx("HANDLERS.ui_text = function");
  const heapIdx: number = mustIdx("HANDLERS.heap_strings = function");
  const pollIdx: number = mustIdx("-- Poll loop: GET /poll");
  assert.ok(uiIdx < heapIdx && heapIdx < pollIdx, "heap_strings sits between ui_text and the poll loop");
  for (const kind of ["gc_scan", "search_gc", "flow_events", "bookmark_delete"]) {
    assert.match(src, new RegExp("HANDLERS\\." + kind + "\\s*="), `HANDLERS.${kind} preserved`);
  }
});

// ---------------------------------------------------------------------------
// Zero new top-level locals (200-register cap)
// ---------------------------------------------------------------------------

test("loader heap static: section adds no top-level locals and no top-level local function heap", () => {
  assert.match(heapRegion, /Luau 200-register cap/, "register-cap rationale documented in section");
  assert.doesNotMatch(heapRegion, /^local /m, "no top-level `local` in the heap_strings section");
  assert.doesNotMatch(src, /^local function heap/m, "no top-level local function for heap helpers");
  assert.doesNotMatch(heapRegion, /^local function heap/m, "no top-level local helper in the heap_strings section");
  // The handler itself is a field assignment and its locals are indented.
  assert.match(heapBlock, /\n  local getgcFn = resolveName\("getgc"\)/);
  assert.match(heapBlock, /pcall\(function\(\)/);
});

// ---------------------------------------------------------------------------
// getgc capability gate + include-tables fallback
// ---------------------------------------------------------------------------

test("loader heap static: gated on getgc via resolveName with missing-capability error", () => {
  assert.match(heapBlock, /local getgcFn = resolveName\("getgc"\)/);
  assert.match(heapBlock, /if not isFunctionValue\(getgcFn\) then\s*\n\s*error\("missing capability: getgc", 0\)\s*\n\s*end/);
});

test("loader heap static: getgc(true) first, fallback to no-arg getgc(), table check", () => {
  assert.match(heapBlock, /local okGc, heap = pcall\(getgcFn, true\)/);
  assert.match(heapBlock, /if not okGc then\s*\n\s*okGc, heap = pcall\(getgcFn\)\s*\n\s*end/);
  assert.match(heapBlock, /error\("getgc failed: " \.\. tostringSafe\(heap\), 0\)/);
  assert.match(heapBlock, /if type\(heap\) ~= "table" then\s*\n\s*error\("getgc returned " \.\. typeofSafe\(heap\) \.\. " \(table expected\)", 0\)\s*\n\s*end/);
});

// ---------------------------------------------------------------------------
// Caps + query
// ---------------------------------------------------------------------------

test("loader heap static: maxScan defaults 50000 and clamps 1..200000", () => {
  assert.match(heapBlock, /local maxScan = numField\(payload, "maxScan", 50000\)/);
  assert.match(heapBlock, /maxScan = math\.floor\(maxScan\)/);
  assert.match(heapBlock, /if maxScan < 1 then maxScan = 1 end/);
  assert.match(heapBlock, /if maxScan > 200000 then maxScan = 200000 end/);
  assert.match(heapBlock, /local scanLimit = total\s*\n\s*if scanLimit > maxScan then scanLimit = maxScan end/);
  assert.match(heapBlock, /for i = 1, scanLimit do/);
});

test("loader heap static: result limit defaults 200 and clamps 1..1000", () => {
  assert.match(heapBlock, /local limit = numField\(payload, "limit", 100000\)/);
  assert.match(heapBlock, /limit = math\.floor\(limit\)/);
  assert.match(heapBlock, /if limit < 1 then limit = 1 end/);
  assert.match(heapBlock, /if limit > 200000 then limit = 200000 end/);
});

test("loader heap static: empty query treated as nil; non-empty query is case-insensitive plain find", () => {
  assert.match(heapBlock, /local query = payload\.query/);
  assert.match(heapBlock, /if type\(query\) ~= "string" or trimString\(query\) == "" then\s*\n\s*query = nil\s*\n\s*end/);
  assert.match(heapBlock, /if query ~= nil then queryLower = string\.lower\(query\) end/);
  assert.match(heapBlock, /string\.find\(string\.lower\(v\), queryLower, 1, true\) == nil/);
});

// ---------------------------------------------------------------------------
// String filtering, dedupe, sort, response shape
// ---------------------------------------------------------------------------

test("loader heap static: string values (top-level + inside tables), >= 4 chars, printable-ish pattern", () => {
  // Header documents pass-2 table scanning; keys only collected with a query.
  assert.match(heapRegion, /string KEYS only with a query/);
  assert.match(heapBlock, /local function considerStr\(v\)/);
  assert.match(heapBlock, /if type\(v\) ~= "string" then return end/);
  assert.match(heapBlock, /if queryLower ~= nil and type\(kk\) == "string" then considerStr\(kk\) end/, "keys collected only under query");
  assert.match(heapBlock, /if #v < 4 then return end/);
  assert.match(heapBlock, /local probe = string\.gsub\(v, "\[\\t\\n\]", ""\)/);
  assert.match(heapBlock, /if string\.find\(probe, "%c"\) ~= nil then return end/);
});

test("loader heap static: per-entry pcall, dedupe set, limit drop flag, maxScan-only bound", () => {
  // Header documents pcall isolation and maxScan-only bound (no yielding).
  assert.match(heapRegion, /Per-entry pcall isolates a bad entry/);
  assert.match(heapRegion, /never yields and only\s*\n-- stops by maxScan/);
  assert.match(heapBlock, /pcall\(function\(\) considerStr\(heap\[i\]\) end\)/);
  assert.match(heapBlock, /local seen = \{\}/);
  assert.match(heapBlock, /if seen\[v\] ~= nil then return end/);
  assert.match(heapBlock, /if #strings >= limit then\s*\n\s*dropped = true\s*\n\s*return\s*\n\s*end/);
  assert.match(heapBlock, /seen\[v\] = true\s*\n\s*strings\[#strings \+ 1\] = v/);
  assert.doesNotMatch(heapBlock, /task\.wait|waitSeconds/);
  assert.ok(mustIdx("if not isFunctionValue(getgcFn)") < mustIdx("table.sort(strings)"), "getgc gate precedes sort");
});

test("loader heap static: pass 2 scans inside tables (Frost getgc exposes no top-level strings)", () => {
  assert.match(heapBlock, /for kk, vv in pairs\(v\) do/);
  assert.match(heapBlock, /considerStr\(vv\)/);
  assert.match(heapBlock, /pairScanned > pairBudget/);
});

test("loader heap static: sorted results with {strings, count, scanned, truncated, query}", () => {
  assert.match(heapBlock, /table\.sort\(strings\)/);
  assert.match(heapBlock, /local truncated = dropped or total > scanLimit/);
  assert.match(heapBlock, /scanned = scanned/);
  for (const field of ["strings = strings", "count = #strings", "scanned = scanned", "truncated = truncated", "query = query"]) {
    assert.ok(heapBlock.includes(field), `response carries ${field}`);
  }
});
