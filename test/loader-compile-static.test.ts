// Static checks over roblox/loader.lua for the compile-check job
// (HANDLERS.compile). The loader is Luau and is never compiled by tsc, and there
// is no Luau runtime in this repo, so these assertions pin the contract text:
// loadstring only, syntax errors are a soft verdict, and the chunk produced by
// loadstring is never invoked.
// Run: node --experimental-strip-types --test test/loader-compile-static.test.ts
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

// Handler region: HANDLERS.compile up to the next HANDLERS.<kind> registration,
// narrowed to the next local helper when one sits in between.
const compileStart: number = mustIdx("HANDLERS.compile = function");
const nextHandler: number = mustIdx("HANDLERS.", compileStart + 1);
const nextHelper: number = src.indexOf("local function jobInstanceTree", compileStart);
const compileEnd: number =
  nextHelper > compileStart && nextHelper < nextHandler ? nextHelper : nextHandler;
const compileBlock: string = src.slice(compileStart, compileEnd);

// Code lines only: the handler note is a comment and may name the patterns the
// test forbids ("never invoked, not inside pcall").
const compileCode: string = compileBlock
  .split("\n")
  .filter((line: string) => {
    const t: string = line.trim();
    return t.length > 0 && !t.startsWith("--");
  })
  .join("\n");

test("loader compile static: HANDLERS.compile is registered as a function", () => {
  assert.match(src, /HANDLERS\.compile\s*=\s*function\s*\(/, "HANDLERS.compile registered as a function");
});

test("loader compile static: compile sits directly after HANDLERS.execute, before the next handler", () => {
  const executeIdx: number = mustIdx("HANDLERS.execute = function");
  assert.ok(executeIdx < compileStart, "compile is additive after execute");
  assert.ok(nextHandler > compileStart, "compile region ends at the next HANDLERS. registration");
  assert.ok(compileEnd - compileStart < 1200, "compile handler stays small");
  // Still dispatched through the shared HANDLERS table.
  assert.match(src, /local handler = HANDLERS\[kind\]/, "dispatch still resolves handlers from HANDLERS");
});

test("loader compile static: loadstring capability is gated exactly like execute", () => {
  assert.match(compileCode, /local loadstringFn = requireFunction\("loadstring"\)/);
  assert.match(compileCode, /local fn, loadErr = loadstringFn\(code\)/);
  // Capability gate throws (requireFunction), it is not softened into a verdict.
  assert.match(src, /local function requireFunction\(name\)[\s\S]{0,120}error\("missing capability: " \.\. name, 0\)/);
});

test("loader compile static: payload.code required with the execute error text", () => {
  assert.match(compileCode, /local code = payload\.code/);
  assert.match(compileCode, /if type\(code\) ~= "string" then\s*\n\s*error\("missing payload field: code \(string expected\)", 0\)\s*\n\s*end/);
  // Reuses the shared payload helper instead of re-implementing table checks.
  assert.match(compileCode, /payload = payloadTable\(payload\)/);
  assert.match(src, /local function payloadTable\(p\)/);
});

test("loader compile static: the produced chunk is NEVER invoked", () => {
  // No direct call of the chunk value.
  assert.doesNotMatch(compileCode, /(?<![A-Za-z0-9_])fn\s*\(/, "chunk fn is never called");
  assert.doesNotMatch(compileCode, /(?<![A-Za-z0-9_])chunk\s*\(/, "no chunk() call");
  // No indirect invocation either: pcall/xpcall/task.spawn/coroutine around the chunk.
  assert.doesNotMatch(compileCode, /pcall\s*\(\s*fn\b/, "no pcall(fn)");
  assert.doesNotMatch(compileCode, /xpcall\s*\(\s*fn\b/, "no xpcall(fn)");
  assert.doesNotMatch(compileCode, /coroutine\.(wrap|resume|create)\s*\(\s*fn\b/, "no coroutine wrap of the chunk");
  assert.doesNotMatch(compileCode, /task\.(spawn|defer|delay)\s*\(\s*fn\b/, "no task spawn of the chunk");
  // Contrast: execute is the only handler that runs a chunk.
  const executeBlock: string = src.slice(mustIdx("HANDLERS.execute = function"), compileStart);
  assert.match(executeBlock, /pcall\(fn\)/, "execute still runs the chunk (compile must not)");
});

test("loader compile static: syntax errors are a soft verdict, not a throw", () => {
  assert.match(compileCode, /if not isFunctionValue\(fn\) then\s*\n\s*return \{ compiled = false, error = tostringSafe\(loadErr\) \}\s*\n\s*end/);
  // The failure path returns; it must not error() on a loadstring miss.
  const failPath: string = compileCode.slice(compileCode.indexOf("if not isFunctionValue(fn)"));
  assert.doesNotMatch(failPath, /error\s*\(/, "loadstring syntax failure returns instead of throwing");
  assert.match(compileCode, /return \{ compiled = true \}/);
});

test("loader compile static: verdict field names are present for the caller contract", () => {
  for (const field of ["compiled", "error"]) {
    assert.ok(compileBlock.includes(`${field} =`), `compile result carries ${field}`);
  }
  assert.ok(!compileBlock.includes("compiled = false, error = nil"), "no placeholder verdict");
});
