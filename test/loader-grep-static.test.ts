// Static checks over roblox/loader.lua for script_grep: live bytecode search
// via getscriptbytecode, root scoping, Players character-duplicate exclusion,
// snippet reporting, and totalCount/truncated accounting.
// The loader is Luau and is never compiled by tsc, so these assertions pin the
// contract text. Erasable TS only so Node's strip-types runs it.
// Run: node --experimental-strip-types --test test/loader-grep-static.test.ts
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

const grepBlock: string = sliceBetween("HANDLERS.script_grep = function", "-- Screenshot:");

test("loader grep static: script_grep is registered and capability-gates getscriptbytecode", () => {
  assert.match(src, /HANDLERS\.script_grep\s*=\s*function\s*\(/);
  assert.match(grepBlock, /resolveName\("getscriptbytecode"\)/);
  assert.match(grepBlock, /missing capability: getscriptbytecode/);
  assert.match(grepBlock, /pcall\(bytecodeFn, inst\)/);
});

test("loader grep static: query accepts query/pattern/text aliases and is required non-empty", () => {
  assert.match(grepBlock, /payload\.query/);
  assert.match(grepBlock, /payload\.pattern/);
  assert.match(grepBlock, /payload\.text/);
  assert.match(grepBlock, /missing payload field: query \(non-empty string expected\)/);
});

test("loader grep static: roots/root scope the scan to resolved subtrees, deduped", () => {
  assert.match(grepBlock, /payload\.roots/);
  assert.match(grepBlock, /payload\.root/);
  // A-F1: resolver+arg passed separately into pcall (the old
  // pcall(resolveInstancePath(rootStr)) evaluated the resolver first, then
  // tried to call the returned Instance, rejecting every parented root).
  assert.match(grepBlock, /pcall\(resolveInstancePath, rootStr\)/);
  assert.ok(!/pcall\(resolveInstancePath\(/.test(src), "no eager-evaluation pcall(resolveInstancePath(...)) remains");
  assert.match(grepBlock, /pcall\(getDescendantsList, rootInst\)/);
  assert.match(grepBlock, /script_grep root not found/);
  assert.match(grepBlock, /collectScriptInstances\(\)/);
  assert.match(grepBlock, /seen\[inst\]/);
});

test("loader grep static: Players character duplicates are excludable via excludePlayersCharacters", () => {
  assert.match(grepBlock, /payload\.excludePlayersCharacters == true/);
  assert.match(grepBlock, /payload\.excludeCharacterDuplicates == true/);
  assert.match(grepBlock, /LC\.isCharacterPath\(path\)/);
  assert.match(grepBlock, /scriptsSkippedCharacterDuplicates/);
  // The shared path classifier keys on game.Players.<user>.Character segments.
  assert.match(src, /LC\.isCharacterPath = function\(path\)/);
  assert.match(src, /game\.Players\./);
  assert.match(src, /\.Character\./);
});

test("loader grep static: matches carry script path + sanitized snippet and honor case sensitivity", () => {
  assert.match(grepBlock, /scriptPath = path/);
  assert.match(grepBlock, /snippet = snippet/);
  assert.match(grepBlock, /offset = s/);
  assert.match(grepBlock, /payload\.caseSensitive == true/);
  assert.match(grepBlock, /string\.lower\(bc\)/);
  // Binary bytecode snippets are sanitized to printable ASCII before reporting.
  assert.match(grepBlock, /string\.byte\(c\)/);
  assert.match(grepBlock, /maxMatchesPerScript/);
});

test("loader grep static: totalCount counts every match and truncated reflects the limit cap", () => {
  assert.match(grepBlock, /totalCount = totalCount \+ 1/);
  assert.match(grepBlock, /totalCount = totalCount,/);
  assert.match(grepBlock, /truncated = totalCount > #matches/);
  assert.match(grepBlock, /scriptsScanned/);
  assert.match(grepBlock, /numField\(payload, "limit", 100\)/);
  // Counting continues past the stored-match limit (the find loop is unbounded,
  // only the insert is capped).
  const countIdx: number = grepBlock.indexOf("totalCount = totalCount + 1");
  const insertIdx: number = grepBlock.indexOf("if #matches < limit");
  assert.ok(countIdx >= 0 && insertIdx > countIdx, "totalCount increments before the capped insert");
});
