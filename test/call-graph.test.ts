// Tests for src/analyze/callGraph.ts: local/global/method/field defs,
// bare/obj:/obj. calls, builtin + keyword exclusion, def-line exclusion,
// masking, caps, garbage safety, cross-script queryFunction, same-name
// grouping, deterministic ordering and summary counts.
// Run: npm run build && node --experimental-strip-types --test test/call-graph.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  extractFunctionDefs,
  extractCalls,
  buildCallGraph,
  MAX_FUNCTION_DEFS_PER_SCRIPT,
  MAX_CALL_SITES_PER_SCRIPT,
} from "../dist/analyze/callGraph.js";

// ===========================================================================
// extractFunctionDefs
// ===========================================================================

test("local function def", () => {
  const defs = extractFunctionDefs("local function helper(x)\n  return x\nend", "s.a");
  assert.equal(defs.length, 1);
  assert.deepEqual(defs[0], { name: "helper", script: "s.a", line: 1, kind: "local" });
});

test("global function def", () => {
  const defs = extractFunctionDefs("function doThing(a, b)\nend", "s.a");
  assert.equal(defs.length, 1);
  assert.equal(defs[0]!.name, "doThing");
  assert.equal(defs[0]!.kind, "global");
  assert.equal(defs[0]!.line, 1);
});

test("method defs: function obj:NAME( and function obj.NAME(", () => {
  const defs = extractFunctionDefs(
    "function Shop:Buy(item)\nend\nfunction Shop.Sell(item)\nend",
    "s.a",
  );
  assert.equal(defs.length, 2);
  assert.deepEqual(
    defs.map((d) => [d.name, d.kind, d.line]),
    [
      ["Buy", "method", 1],
      ["Sell", "method", 3],
    ],
  );
});

test("field defs: obj.NAME = function( ; bare NAME = function( is global; local assign is local", () => {
  const defs = extractFunctionDefs(
    "Shop.Open = function()\nend\nPlain = function()\nend\nlocal hidden = function()\nend",
    "s.a",
  );
  assert.deepEqual(
    defs.map((d) => [d.name, d.kind, d.line]),
    [
      ["Open", "field", 1],
      ["Plain", "global", 3],
      ["hidden", "local", 5],
    ],
  );
});

test("defs inside strings/comments are masked out", () => {
  const src = '-- local function fake1()\nlocal s = "local function fake2()"\nlocal function real()\nend';
  const defs = extractFunctionDefs(src, "s.a");
  assert.deepEqual(defs.map((d) => d.name), ["real"]);
  assert.equal(defs[0]!.line, 3);
});

test("def cap is 200 per script", () => {
  const lines: string[] = [];
  for (let i = 0; i < MAX_FUNCTION_DEFS_PER_SCRIPT + 25; i++) lines.push(`local function f${i}()`);
  const defs = extractFunctionDefs(lines.join("\n"), "s.big");
  assert.equal(defs.length, MAX_FUNCTION_DEFS_PER_SCRIPT);
  assert.equal(defs[defs.length - 1]!.name, `f${MAX_FUNCTION_DEFS_PER_SCRIPT - 1}`);
});

// ===========================================================================
// extractCalls
// ===========================================================================

test("bare, colon and dotted calls; receiver recorded", () => {
  const src = "helper(1)\nshop:Buy(2)\nshop.Sell(3)\nutil.deep.Haggle(4)";
  const calls = extractCalls(src, "s.a");
  assert.deepEqual(
    calls.map((c) => [c.callee, c.receiver ?? null, c.line]),
    [
      ["helper", null, 1],
      ["Buy", "shop", 2],
      ["Sell", "shop", 3],
      ["Haggle", "util.deep", 4],
    ],
  );
});

test("nested calls are each recorded", () => {
  const calls = extractCalls("outer(inner(1), other())", "s.a");
  assert.deepEqual(calls.map((c) => c.callee), ["outer", "inner", "other"]);
});

test("builtins and keywords are not recorded (print, task.wait, ...)", () => {
  const src = [
    'print("hi")',
    'warn("x")',
    "task.wait(1)",
    "task.spawn(f)",
    "local v = math.floor(1.5)",
    "local s = string.format(x)",
    "table.insert(t, 1)",
    "local inst = Instance.new('Part')",
    "local v3 = Vector3.new(1, 2, 3)",
    "local e = Enum.Material.Plastic",
    "local t = type(x)",
    "pcall(f)",
    "require(game.ReplicatedStorage.Mod)",
    "if (ready) then",
    "while (running) do",
    "helper()",
  ].join("\n");
  const calls = extractCalls(src, "s.a");
  assert.deepEqual(calls.map((c) => c.callee), ["helper"]);
});

test("builtin members excluded for dotted calls (new/clone)", () => {
  const calls = extractCalls("local p = Instance.new('Part')\nlocal q = p:Clone()\nr:Destroy()", "s.a");
  assert.deepEqual(calls.map((c) => c.callee), ["Destroy"]);
});

test("def line's own NAME( is not a call, but calls on that line are kept", () => {
  const src = "local function helper() return inner() end\nfunction Shop.Buy() helper() end";
  const calls = extractCalls(src, "s.a");
  assert.deepEqual(
    calls.map((c) => [c.callee, c.line]),
    [
      ["inner", 1],
      ["helper", 2],
    ],
  );
});

test("calls inside strings/comments are masked out", () => {
  const src = '-- fakeCall()\nlocal s = "alsoFake()"\n--[[\nblockFake()\n]]\nrealCall()';
  const calls = extractCalls(src, "s.a");
  assert.deepEqual(calls.map((c) => [c.callee, c.line]), [["realCall", 6]]);
});

test("call cap is 300 per script", () => {
  const lines: string[] = [];
  for (let i = 0; i < MAX_CALL_SITES_PER_SCRIPT + 25; i++) lines.push(`fn${i}()`);
  const calls = extractCalls(lines.join("\n"), "s.big");
  assert.equal(calls.length, MAX_CALL_SITES_PER_SCRIPT);
  assert.equal(calls[calls.length - 1]!.callee, `fn${MAX_CALL_SITES_PER_SCRIPT - 1}`);
});

// ===========================================================================
// buildCallGraph
// ===========================================================================

test("cross-script caller found by queryFunction; defs grouped by name", () => {
  const graph = buildCallGraph({
    scripts: [
      { path: "Server.Shop", source: "local function buyItem(id)\n  return id\nend\nfunction BuyItem(id)\nend" },
      { path: "Client.UI", source: "buyItem(1)\nshop:BuyItem(2)" },
    ],
  });
  const q = graph.queryFunction("buyItem");
  assert.ok(q);
  assert.equal(q!.defs.length, 1);
  assert.equal(q!.defs[0]!.script, "Server.Shop");
  assert.equal(q!.callers.length, 1);
  assert.equal(q!.callers[0]!.script, "Client.UI");

  const q2 = graph.queryFunction("BuyItem");
  assert.ok(q2);
  assert.equal(q2!.defs.length, 1);
  assert.equal(q2!.callers.length, 1);
  assert.equal(q2!.callers[0]!.receiver, "shop");

  assert.equal(graph.queryFunction("nope"), undefined);
  assert.deepEqual(graph.callersOf("nope"), []);
});

test("same-name defs grouped (2 defs), never silently merged", () => {
  const graph = buildCallGraph({
    scripts: [
      { path: "b.Second", source: "function shared()\nend" },
      { path: "a.First", source: "local function shared()\nend" },
    ],
  });
  const defs = graph.defsByName["shared"] ?? [];
  assert.equal(defs.length, 2);
  // deterministic sort by (script, line): a.First before b.Second
  assert.deepEqual(defs.map((d) => d.script), ["a.First", "b.Second"]);
  const q = graph.queryFunction("shared");
  assert.ok(q);
  assert.equal(q!.defs.length, 2);
  assert.equal(q!.callers.length, 0);
});

test("callersOf / calleesOf / defsIn", () => {
  const graph = buildCallGraph({
    scripts: [
      { path: "s.one", source: "local function mine()\nend\ntarget()\nother()" },
      { path: "s.two", source: "target()" },
    ],
  });
  assert.deepEqual(
    graph.callersOf("target").map((c) => [c.script, c.line]),
    [
      ["s.one", 3],
      ["s.two", 1],
    ],
  );
  assert.deepEqual(graph.calleesOf("s.one").map((c) => c.callee), ["target", "other"]);
  assert.deepEqual(graph.defsIn("s.one").map((d) => d.name), ["mine"]);
  assert.deepEqual(graph.defsIn("missing"), []);
  assert.deepEqual(graph.calleesOf("missing"), []);
});

test("summary counts", () => {
  const graph = buildCallGraph({
    scripts: [
      { path: "s.one", source: "local function a()\nend\nfunction Shop:b()\nend\na()\nshop:b()\nprint('x')" },
      { path: "s.two", source: "a()\na()" },
    ],
  });
  assert.deepEqual(graph.summary(), {
    scripts: 2,
    functions: 2,
    callSites: 4,
    distinctCallees: 2,
  });
});

test("garbage source / input is safe and yields empty results", () => {
  assert.deepEqual(extractFunctionDefs("", "s"), []);
  assert.deepEqual(extractCalls("", "s"), []);
  assert.deepEqual(extractCalls("((((( :::: .... function function", "s"), []);
  assert.deepEqual(extractFunctionDefs("🎮💥{{{ )))", "s"), []);
  // Runtime garbage beyond the TS types.
  const badDefs = extractFunctionDefs(undefined as unknown as string, "s");
  const badCalls = extractCalls(null as unknown as string, "s");
  assert.deepEqual(badDefs, []);
  assert.deepEqual(badCalls, []);

  const empty = buildCallGraph();
  assert.deepEqual(empty.summary(), { scripts: 0, functions: 0, callSites: 0, distinctCallees: 0 });
  const junk = buildCallGraph({
    scripts: [
      null as unknown as { path: string; source: string },
      { path: 42 as unknown as string, source: "function f()" },
      { path: "s.ok", source: 7 as unknown as string },
    ],
  });
  assert.equal(junk.summary().scripts, 1);
  assert.equal(junk.summary().functions, 0);
});
