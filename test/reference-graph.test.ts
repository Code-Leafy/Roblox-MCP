// Tests for src/analyze/referenceGraph.ts: remote call-site extraction
// (dotted/variable callees, all four methods, nested args, 1-based lines,
// string/comment masking, per-script cap), require edges (string/path/
// assetId/unknown), graph building (schema join, per-remote cap +
// truncatedRemotes, deterministic ordering, summary) and query helpers.
// Run: npm run build && node --experimental-strip-types --test test/reference-graph.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  extractRemoteCalls,
  extractRequires,
  buildReferenceGraph,
  queryRemote,
  queryScript,
  queryRequires,
  classifyArg,
  MAX_CALLS_PER_SCRIPT,
  MAX_CALLERS_PER_REMOTE,
} from "../dist/analyze/referenceGraph.js";

// ===========================================================================
// extractRemoteCalls
// ===========================================================================

test("dotted callee: name is last segment, arg types classified", () => {
  const calls = extractRemoteCalls('game.ReplicatedStorage.Remotes.BuyItem:FireServer("Axe", 5)', "ServerScriptService.Shop");
  assert.equal(calls.length, 1);
  const c = calls[0]!;
  assert.equal(c.script, "ServerScriptService.Shop");
  assert.equal(c.line, 1);
  assert.equal(c.method, "FireServer");
  assert.equal(c.callee, "game.ReplicatedStorage.Remotes.BuyItem");
  assert.equal(c.remoteName, "BuyItem");
  assert.equal(c.argCount, 2);
  assert.deepEqual(c.argTypes, ["string", "number"]);
});

test("variable callee: zero args", () => {
  const calls = extractRemoteCalls("local remote = x\nremote:InvokeServer()", "s");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.remoteName, "remote");
  assert.equal(calls[0]!.method, "InvokeServer");
  assert.equal(calls[0]!.argCount, 0);
  assert.deepEqual(calls[0]!.argTypes, []);
  assert.equal(calls[0]!.line, 2);
});

test("FireClient / InvokeClient are recognised with mixed arg types", () => {
  const calls = extractRemoteCalls(
    "r:FireClient(player, {a = 1}, true, nil)\nf:InvokeClient(plr, 'x')",
    "s",
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.method, "FireClient");
  assert.deepEqual(calls[0]!.argTypes, ["expr", "table", "boolean", "nil"]);
  assert.equal(calls[1]!.method, "InvokeClient");
  assert.deepEqual(calls[1]!.argTypes, ["expr", "string"]);
});

test("nested parens/braces and commas inside strings do not split args", () => {
  const calls = extractRemoteCalls('r:FireServer({x = (1), y = "a,b"}, f(1, 2))', "s");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.argCount, 2);
  assert.deepEqual(calls[0]!.argTypes, ["table", "expr"]);
});

test("calls inside strings and comments are ignored", () => {
  const src = [
    '-- r:FireServer("nope")',
    'local s = ":FireServer(1)"',
    '--[[ r:FireServer(2) ]]',
    "real:FireServer(1)",
  ].join("\n");
  const calls = extractRemoteCalls(src, "s");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.remoteName, "real");
  assert.equal(calls[0]!.line, 4);
});

test("bracketed callee unwraps to the remote name", () => {
  const calls = extractRemoteCalls('remotes["BuyItem"]:FireServer()', "s");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.remoteName, "BuyItem");
});

test("method definitions are not call sites", () => {
  const calls = extractRemoteCalls("function obj:FireServer(a)\n  return a\nend", "s");
  assert.deepEqual(calls, []);
});

test("multiple calls on one line each get their own args", () => {
  const calls = extractRemoteCalls("a:FireServer(1) b:FireServer(2, 3)", "s");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]!.argTypes, ["number"]);
  assert.deepEqual(calls[1]!.argTypes, ["number", "number"]);
});

test("per-script call cap", () => {
  const lines: string[] = [];
  for (let i = 0; i < MAX_CALLS_PER_SCRIPT + 20; i++) lines.push(`r${i}:FireServer(${i})`);
  const calls = extractRemoteCalls(lines.join("\n"), "s");
  assert.equal(calls.length, MAX_CALLS_PER_SCRIPT);
});

test("empty / garbage sources never throw", () => {
  assert.deepEqual(extractRemoteCalls("", "s"), []);
  assert.doesNotThrow(() => extractRemoteCalls("\u0000\u0001:FireServer(((((", "s"));
  assert.doesNotThrow(() => extractRemoteCalls(":FireServer(", "s"));
  assert.doesNotThrow(() => extractRemoteCalls('r:FireServer("unterminated)', "s"));
});

// ===========================================================================
// extractRequires
// ===========================================================================

test("require targets: string, path, assetId, unknown", () => {
  const src = [
    'local m = require("Modules.Util")',
    "local p = require(game.ReplicatedStorage.Shared.Config)",
    "local a = require(123456789)",
    "local u = require(someVar)",
  ].join("\n");
  const edges = extractRequires(src, "s");
  assert.equal(edges.length, 4);
  assert.deepEqual(edges.map((e) => e.targetKind), ["string", "path", "assetId", "unknown"]);
  assert.equal(edges[0]!.target, "Modules.Util");
  assert.equal(edges[1]!.target, "game.ReplicatedStorage.Shared.Config");
  assert.equal(edges[2]!.target, "123456789");
  assert.equal(edges[3]!.target, "someVar");
  assert.deepEqual(edges.map((e) => e.line), [1, 2, 3, 4]);
});

test("require inside a comment is ignored; empty source is empty", () => {
  const edges = extractRequires('-- require("Nope")\nrequire("Yes")', "s");
  assert.equal(edges.length, 1);
  assert.equal(edges[0]!.target, "Yes");
  assert.deepEqual(extractRequires("", "s"), []);
  assert.doesNotThrow(() => extractRequires("require(", "s"));
});

// ===========================================================================
// buildReferenceGraph
// ===========================================================================

test("graph joins schemas by name and keeps deterministic order", () => {
  const graph = buildReferenceGraph({
    scripts: [
      { path: "b", source: 'game.ReplicatedStorage.Remotes.BuyItem:FireServer(1)\nlocal m = require("Modules.Util")' },
      { path: "a", source: 'game.ReplicatedStorage.Remotes.BuyItem:FireServer("Axe", 5)' },
    ],
    schemas: [{ name: "BuyItem", argTypes: ["string", "number"] }],
  });
  const buy = queryRemote(graph, "BuyItem");
  assert.equal(buy.length, 2);
  assert.equal(buy[0]!.script, "a"); // sorted by script
  assert.deepEqual(buy[0]!.schemaArgTypes, ["string", "number"]);
  assert.deepEqual(buy[1]!.schemaArgTypes, ["string", "number"]);
  const s = graph.summary();
  assert.equal(s.scripts, 2);
  assert.equal(s.remoteCalls, 2);
  assert.equal(s.distinctRemotes, 1);
  assert.equal(s.requires, 1);
  assert.deepEqual(s.truncatedRemotes, []);
});

test("schema joins by remotePath suffix as well", () => {
  const graph = buildReferenceGraph({
    scripts: [{ path: "s", source: "game.ReplicatedStorage.Remotes.BuyItem:FireServer()" }],
    schemas: [{ remotePath: "ReplicatedStorage.Remotes.BuyItem", argTypes: ["number"] }],
  });
  assert.deepEqual(queryRemote(graph, "BuyItem")[0]!.schemaArgTypes, ["number"]);
});

test("schema with a non-matching name does not attach", () => {
  const graph = buildReferenceGraph({
    scripts: [{ path: "s", source: "r:FireServer()" }],
    schemas: [{ name: "Other", argTypes: ["string"] }],
  });
  assert.equal(queryRemote(graph, "r")[0]!.schemaArgTypes, undefined);
});

test("per-remote caller cap + truncatedRemotes, while summary counts all calls", () => {
  const lines: string[] = [];
  for (let i = 0; i < MAX_CALLERS_PER_REMOTE + 10; i++) lines.push("sameRemote:FireServer(1)");
  const graph = buildReferenceGraph({ scripts: [{ path: "s", source: lines.join("\n") }] });
  assert.equal(queryRemote(graph, "sameRemote").length, MAX_CALLERS_PER_REMOTE);
  const s = graph.summary();
  assert.equal(s.remoteCalls, MAX_CALLERS_PER_REMOTE + 10);
  assert.deepEqual(s.truncatedRemotes, ["sameRemote"]);
  // byScript keeps every extracted call; only byRemote is capped.
  assert.equal(queryScript(graph, "s").calls.length, MAX_CALLERS_PER_REMOTE + 10);
});

test("custom maxCallersPerRemote is honoured", () => {
  const graph = buildReferenceGraph({
    scripts: [{ path: "s", source: "r:FireServer(1)\nr:FireServer(2)\nr:FireServer(3)" }],
    maxCallersPerRemote: 2,
  });
  assert.equal(queryRemote(graph, "r").length, 2);
  assert.deepEqual(graph.summary().truncatedRemotes, ["r"]);
});

test("most-called remote ranking via byRemote sizes", () => {
  const graph = buildReferenceGraph({
    scripts: [
      {
        path: "s",
        source: "A:FireServer()\nA:FireServer()\nA:FireServer()\nB:FireServer()\nC:FireServer()\nC:FireServer()",
      },
    ],
  });
  const ranked = [...graph.byRemote.entries()].sort((x, y) => y[1].length - x[1].length);
  assert.equal(ranked[0]![0], "A");
  assert.equal(ranked[0]![1].length, 3);
  assert.equal(ranked[2]![0], "B");
});

test("requirersOf is exact; queryRequires is substring and case-insensitive", () => {
  const graph = buildReferenceGraph({
    scripts: [
      { path: "a", source: 'require("Modules.Util")' },
      { path: "b", source: 'require("Modules.Util")\nrequire("Modules.Other")' },
    ],
  });
  assert.equal(graph.requirersOf("Modules.Util").length, 2);
  assert.equal(graph.requirersOf("Modules").length, 0);
  assert.equal(queryRequires(graph, "util").length, 2);
  assert.equal(queryRequires(graph, "modules").length, 3);
  assert.equal(queryRequires(graph).length, 3);
  // sorted by (script, line)
  assert.deepEqual(queryRequires(graph).map((e) => `${e.script}:${e.line}`), ["a:1", "b:1", "b:2"]);
});

test("queryScript: present path returns copies, missing path is empty", () => {
  const graph = buildReferenceGraph({ scripts: [{ path: "s", source: "r:FireServer()\nrequire('M')" }] });
  const entry = queryScript(graph, "s");
  assert.equal(entry.calls.length, 1);
  assert.equal(entry.requires.length, 1);
  assert.deepEqual(queryScript(graph, "missing"), { calls: [], requires: [] });
  assert.deepEqual(queryRemote(graph, "missing"), []);
});

test("empty / garbage graph input never throws", () => {
  const empty = buildReferenceGraph();
  assert.equal(empty.summary().scripts, 0);
  assert.equal(empty.summary().remoteCalls, 0);
  assert.equal(empty.summary().requires, 0);
  assert.deepEqual(empty.summary().truncatedRemotes, []);
  assert.doesNotThrow(() => buildReferenceGraph(null as never));
  assert.doesNotThrow(() =>
    buildReferenceGraph({
      scripts: [null, 42, { path: 7 }, { path: "s" }] as never,
      schemas: [null, "x", { name: 5 }] as never,
    }),
  );
  const weird = buildReferenceGraph({
    scripts: [null, 42, { path: 7 }, { path: "s" }] as never,
    schemas: [null, "x", { name: 5 }] as never,
  });
  assert.equal(weird.summary().scripts, 1);
});

// ===========================================================================
// classifyArg
// ===========================================================================

test("classifyArg covers every shallow type", () => {
  assert.equal(classifyArg('"x"'), "string");
  assert.equal(classifyArg("'x'"), "string");
  assert.equal(classifyArg("[[long]]"), "string");
  assert.equal(classifyArg("42"), "number");
  assert.equal(classifyArg("-1.5"), "number");
  assert.equal(classifyArg("0xFF"), "number");
  assert.equal(classifyArg("true"), "boolean");
  assert.equal(classifyArg("false"), "boolean");
  assert.equal(classifyArg("nil"), "nil");
  assert.equal(classifyArg("{a = 1}"), "table");
  assert.equal(classifyArg("player"), "expr");
  assert.equal(classifyArg("a + b"), "expr");
});
