// Guard test for the cookbook module (src/analyze/cookbook.ts).
//
// The point of the cookbook is accuracy: every recipe names real MCP tools and
// every Luau snippet is paste-ready. This test therefore reads src/tools.ts and
// checks each tools[] entry against the actual regTool() registrations, so a
// renamed or invented tool name fails here instead of in a user session.
//
// Run: node --experimental-strip-types --test test/cookbook.test.ts
// Erasable TS only (type annotations / `as`) so Node's strip-types runs it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { COOKBOOK, findCookbookEntry, cookbookIds } from "../src/analyze/cookbook.ts";
import type { CookbookEntry } from "../src/analyze/cookbook.ts";

const root: string = resolve(import.meta.dirname, "..");
const toolsSrc: string = readFileSync(resolve(root, "src", "tools.ts"), "utf8");

// Every regTool("<name>" registration in src/tools.ts.
const REGISTERED: Set<string> = new Set<string>();
for (const m of toolsSrc.matchAll(/regTool\(\s*"([a-z0-9_]+)"/g)) {
  REGISTERED.add(m[1]);
}

test("cookbook: src/tools.ts registers tools (guard input is non-empty)", () => {
  assert.ok(REGISTERED.size > 50, `expected many regTool names, got ${REGISTERED.size}`);
  // Spot-check the names the recipes lean on hardest.
  for (const name of ["executor_execute", "drawing_create", "snapshot_take", "snapshot_diff", "watch_start", "remote_fire"]) {
    assert.ok(REGISTERED.has(name), `src/tools.ts still registers ${name}`);
  }
});

test("cookbook: at least 6 entries, ids unique and kebab-case", () => {
  assert.ok(COOKBOOK.length >= 6, `expected >= 6 entries, got ${COOKBOOK.length}`);
  const ids: string[] = cookbookIds();
  assert.equal(new Set(ids).size, ids.length, "cookbook ids are unique");
  for (const entry of COOKBOOK) {
    assert.match(entry.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, `id is kebab-case: ${entry.id}`);
    assert.ok(entry.id.length > 2, `id is meaningful: ${entry.id}`);
  }
  // The required recipe set is present.
  for (const id of [
    "drawing-esp-line",
    "remote-fire-captured",
    "watch-property",
    "execute-with-verify",
    "decompile-read",
    "orient-new-game",
    "screenshot-eyes",
  ]) {
    assert.ok(ids.includes(id), `cookbook contains ${id}`);
  }
});

test("cookbook: every entry has a title, a when, and a non-empty tools list", () => {
  for (const entry of COOKBOOK) {
    assert.equal(typeof entry.title, "string", `${entry.id}: title is a string`);
    assert.ok(entry.title.trim().length >= 8, `${entry.id}: title is descriptive`);
    assert.equal(typeof entry.when, "string", `${entry.id}: when is a string`);
    assert.ok(entry.when.trim().length >= 20, `${entry.id}: when explains the trigger`);
    assert.ok(Array.isArray(entry.tools), `${entry.id}: tools is an array`);
    assert.ok(entry.tools.length >= 1, `${entry.id}: tools is non-empty`);
    for (const tool of entry.tools) {
      assert.equal(typeof tool, "string", `${entry.id}: tool name is a string`);
      assert.ok(tool.trim().length > 0, `${entry.id}: no blank tool name`);
      assert.doesNotMatch(tool, /\s/, `${entry.id}: tool name has no spaces (${tool})`);
    }
    assert.equal(new Set(entry.tools).size, entry.tools.length, `${entry.id}: tools has no duplicates`);
  }
});

test("cookbook: every tools[] entry is a real regTool name in src/tools.ts", () => {
  const unknown: string[] = [];
  for (const entry of COOKBOOK) {
    for (const tool of entry.tools) {
      if (!REGISTERED.has(tool)) unknown.push(`${entry.id} -> ${tool}`);
    }
  }
  assert.deepEqual(unknown, [], `cookbook names only registered tools; unknown: ${unknown.join(", ")}`);
});

test("cookbook: luau snippets are non-empty and trimmed when present", () => {
  let withLuau: number = 0;
  for (const entry of COOKBOOK) {
    if (entry.luau === undefined) continue;
    withLuau += 1;
    assert.equal(typeof entry.luau, "string", `${entry.id}: luau is a string`);
    assert.ok(entry.luau.trim().length >= 20, `${entry.id}: luau snippet is substantive`);
    assert.equal(entry.luau, entry.luau.trim(), `${entry.id}: luau snippet is not padded`);
    assert.doesNotMatch(entry.luau, /\t/, `${entry.id}: luau snippet uses spaces, not tabs`);
    // Client-valid shape: every snippet returns a value or a drawing.
    assert.match(entry.luau, /\breturn\b/, `${entry.id}: luau snippet ends in a return`);
  }
  assert.ok(withLuau >= 3, `expected at least 3 entries to carry Luau, got ${withLuau}`);
});

test("cookbook: notes are optional but non-empty strings when present", () => {
  for (const entry of COOKBOOK) {
    if (entry.notes === undefined) continue;
    assert.ok(Array.isArray(entry.notes), `${entry.id}: notes is an array`);
    assert.ok(entry.notes.length >= 1, `${entry.id}: notes is non-empty when present`);
    for (const note of entry.notes) {
      assert.equal(typeof note, "string", `${entry.id}: note is a string`);
      assert.ok(note.trim().length >= 10, `${entry.id}: note is substantive`);
    }
  }
});

test("cookbook: findCookbookEntry resolves ids and rejects unknown ones", () => {
  for (const entry of COOKBOOK) {
    const found: CookbookEntry | undefined = findCookbookEntry(entry.id);
    assert.ok(found !== undefined, `findCookbookEntry(${entry.id}) resolves`);
    assert.equal(found?.title, entry.title);
  }
  assert.equal(findCookbookEntry("no-such-recipe"), undefined);
});
