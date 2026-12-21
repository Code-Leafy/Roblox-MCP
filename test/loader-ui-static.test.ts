// Static checks over roblox/loader.lua for the ui_text job (readable text
// from PlayerGui + CoreGui). The loader is Luau and never compiled by tsc;
// there is no Luau runtime in this repo, so these assertions pin the
// contract text only.
// Run: node --experimental-strip-types --test test/loader-ui-static.test.ts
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

// End at the heap_strings header, not the poll loop: Epic2 inserted the
// heap/AI-assistance/Epic2 sections between ui_text and the poll loop, so
// a poll-loop anchor would capture those sections' top-level locals too.
const uiRegion: string = sliceBetween(
  "-- UI text extraction: readable text from PlayerGui + CoreGui.",
  "-- Heap string harvest (heap_strings): gated on getgc.",
);
const uiBlock: string = sliceBetween("HANDLERS.ui_text = function", "-- Heap string harvest (heap_strings): gated on getgc.");

// ---------------------------------------------------------------------------
// Registration + ordering
// ---------------------------------------------------------------------------

test("loader ui static: HANDLERS.ui_text is registered as a function", () => {
  assert.match(src, /HANDLERS\.ui_text\s*=\s*function\s*\(/, "HANDLERS.ui_text registered as a function");
});

test("loader ui static: ui_text precedes dispatchJob and HANDLERS lookup untouched", () => {
  const uiIdx: number = mustIdx("HANDLERS.ui_text = function");
  const dispatchIdx: number = mustIdx("local function dispatchJob(");
  assert.ok(uiIdx < dispatchIdx, "ui_text precedes dispatchJob");
  assert.match(src, /local handler = HANDLERS\[kind\]/, "dispatch still resolves handlers from HANDLERS");
});

test("loader ui static: additive after bookmark_delete, before the poll loop; prior handlers preserved", () => {
  const deleteIdx: number = mustIdx("HANDLERS.bookmark_delete = function");
  const uiIdx: number = mustIdx("HANDLERS.ui_text = function");
  const pollIdx: number = mustIdx("-- Poll loop: GET /poll");
  assert.ok(deleteIdx < uiIdx && uiIdx < pollIdx, "ui_text sits between bookmark_delete and the poll loop");
  for (const kind of ["instance_tree", "status_pill", "shadow_events", "flow_events"]) {
    assert.match(src, new RegExp("HANDLERS\\." + kind + "\\s*="), `HANDLERS.${kind} preserved`);
  }
});

// ---------------------------------------------------------------------------
// Zero new top-level locals (200-register cap)
// ---------------------------------------------------------------------------

test("loader ui static: FLOW_BM consolidation comment present and ui section adds no top-level locals", () => {
  // The register-cap rationale is pinned where FLOW_BM consolidated its locals.
  assert.match(src, /-- Consolidated into ONE table local: Luau caps a chunk at 200 local\s*\n-- registers and this loader is close; per-name locals here broke compile\./);
  assert.match(src, /local FLOW_BM = \{/);
  // The ui section references the same discipline in its own header comment...
  assert.match(uiRegion, /FLOW_BM/);
  assert.match(uiRegion, /zero|ZERO/);
  // ...and every `local` it adds is indented (inside the handler body): no
  // new chunk-level local declaration in the section.
  assert.doesNotMatch(uiRegion, /^local /m, "no top-level `local` in the ui_text section");
});

// ---------------------------------------------------------------------------
// Roots: PlayerGui + gethui CoreGui
// ---------------------------------------------------------------------------

test("loader ui static: roots are LocalPlayer.PlayerGui and gethui() CoreGui", () => {
  assert.match(uiBlock, /local players = getService\("Players"\)/);
  assert.match(uiBlock, /pcall\(function\(\) return players\.LocalPlayer\.PlayerGui end\)/);
  assert.match(uiBlock, /walk\(pg, "PlayerGui"\)/);
  assert.match(uiBlock, /safeIndex\(GENv, "gethui"\) or safeIndex\(_G, "gethui"\)/);
  assert.match(uiBlock, /if wantCoreGui and isFunctionValue\(gethuiFn\) then/);
  assert.match(uiBlock, /local okHui, hui = pcall\(gethuiFn\)/);
  assert.match(uiBlock, /if okHui and isInstanceValue\(hui\) then walk\(hui, "CoreGui"\) end/);
  // Descendants walk is pcall-guarded per root.
  assert.match(uiBlock, /local okDesc, descs = pcall\(function\(\) return root:GetDescendants\(\) end\)/);
});

test("loader ui static: neither root available throws a missing-capability error", () => {
  assert.match(uiBlock, /if #roots == 0 then/);
  assert.match(uiBlock, /error\("missing capability: PlayerGui\/gethui \(no UI root available\)", 0\)/);
});

// ---------------------------------------------------------------------------
// Text collection
// ---------------------------------------------------------------------------

test("loader ui static: collects TextLabel/TextButton/TextBox with non-empty trimmed Text", () => {
  assert.match(uiBlock, /inst:IsA\("TextLabel"\) or inst:IsA\("TextButton"\) or inst:IsA\("TextBox"\)/);
  assert.match(uiBlock, /local text = readProp\(inst, "Text"\)/);
  assert.match(uiBlock, /if type\(text\) == "string" and trimString\(text\) ~= "" then/);
});

test("loader ui static: entry shape is {path, name, className, text capped at 200}", () => {
  assert.match(uiBlock, /path = entryPath\(inst\),\s*\n\s*name = instanceName\(inst\),\s*\n\s*className = instanceClass\(inst\),\s*\n\s*text = string\.sub\(text, 1, 200\),/);
  // Path is GetFullName via pcall, falling back to Name.
  assert.match(uiBlock, /local ok, full = pcall\(function\(\) return inst:GetFullName\(\) end\)/);
  assert.match(uiBlock, /if ok and type\(full\) == "string" and full ~= "" then return full end/);
  assert.match(uiBlock, /return instanceName\(inst\)/);
});

// ---------------------------------------------------------------------------
// Visibility filtering
// ---------------------------------------------------------------------------

test("loader ui static: hidden entries skipped unless includeHidden, lenient on read errors", () => {
  assert.match(uiBlock, /local includeHidden = payload\.includeHidden == true/);
  // pcall property reads: errors return nil (treated as visible).
  assert.match(uiBlock, /local ok, v = pcall\(function\(\) return inst\[prop\] end\)/);
  assert.match(uiBlock, /if ok then return v end\s*\n\s*return nil/);
  // Self + ancestor Visible == false hides; ancestors walked via Parent.
  assert.match(uiBlock, /local function visibleChain\(inst, root\)/);
  assert.match(uiBlock, /if readProp\(cur, "Visible"\) == false then return false end/);
  assert.match(uiBlock, /cur = readProp\(cur, "Parent"\)/);
  // Zero AbsoluteSize is hidden too; only filtered when includeHidden is off.
  assert.match(uiBlock, /local function zeroAbsoluteSize\(inst\)/);
  assert.match(uiBlock, /local abs = readProp\(inst, "AbsoluteSize"\)/);
  assert.match(uiBlock, /return w == 0 and h == 0/);
  assert.match(uiBlock, /if not includeHidden then\s*\n\s*if not visibleChain\(inst, root\) then keep = false end\s*\n\s*if keep and zeroAbsoluteSize\(inst\) then keep = false end\s*\n\s*end/);
});

// ---------------------------------------------------------------------------
// Limit, truncation, sort, response shape
// ---------------------------------------------------------------------------

test("loader ui static: limit defaults 500, rejects negative typed, clamps at 200000, truncates after sorting by path", () => {
  // The ui handler rejects negative limits typed and allows 0; its old
  // `< 1` floor assert was accidentally satisfied by the heap section's
  // clamp through the overrunning poll-loop slice, not by ui_text itself.
  assert.match(uiBlock, /local limit = numField\(payload, "limit", 500\)/);
  assert.match(uiBlock, /if limit < 0 then error\("invalid_argument: limit must be >= 0 \(got " \.\. tostring\(limit\) \.\. "\)", 0\) end/);
  assert.match(uiBlock, /if limit > 200000 then limit = 200000 end/);
  assert.match(uiBlock, /table\.sort\(entries, function\(a, b\) return a\.path < b\.path end\)/);
  assert.match(uiBlock, /local truncated = #entries > limit/);
  assert.match(uiBlock, /for i = 1, limit do kept\[i\] = entries\[i\] end/);
});

test("loader ui static: response carries entries, count, truncated, roots", () => {
  assert.match(uiBlock, /return \{ entries = entries, count = #entries, truncated = truncated, roots = roots \}/);
  assert.match(uiBlock, /local entries = \{\}/);
  assert.match(uiBlock, /local roots = \{\}/);
  assert.match(uiBlock, /roots\[#roots \+ 1\] = rootName/);
});
