// Tests for summarizeFlow and hintForError in dist/analyze/*.
// Run: npm.cmd run build && node --experimental-strip-types --test test/flow-summary.test.ts test/error-hints.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeFlow } from "../dist/analyze/flowSummary.js";

test("flow: fixture with 3 remotes, timestamps, collapse, args, recipe, counts", () => {
  const events = [
    { t: 1000, remote: "Click", method: "FireServer", args: ["Apple", 2] },
    { t: 1010, remote: "Click", method: "FireServer", args: ["Apple", 2] },
    { t: 1025, remote: "Click", method: "FireServer", args: ["Apple", 2] },
    { t: 1100, remote: "Buy", method: "InvokeServer", args: [{ id: 1, name: "x" }, null, true] },
    { t: 1250, remote: "Click", method: "FireServer", args: ["Apple", 2] },
  ];
  const s = summarizeFlow(events);
  assert.equal(s.totalEvents, 5);
  assert.equal(s.durationMs, 250);
  assert.equal(s.truncated, false);
  assert.equal(s.steps.length, 3);

  assert.deepEqual(s.steps[0], {
    remote: "Click",
    method: "FireServer",
    argsSummary: '"Apple", 2',
    atMs: 1000,
    deltaMs: null,
    repeat: 3,
  });
  assert.deepEqual(s.steps[1], {
    remote: "Buy",
    method: "InvokeServer",
    argsSummary: "table(2 keys), nil, true",
    atMs: 1100,
    deltaMs: 100,
  });
  assert.deepEqual(s.steps[2], {
    remote: "Click",
    method: "FireServer",
    argsSummary: '"Apple", 2',
    atMs: 1250,
    deltaMs: 150,
  });
  assert.equal(s.steps[2].repeat, undefined);

  assert.deepEqual(s.counts, { "FireServer Click": 4, "InvokeServer Buy": 1 });
  assert.equal(
    s.recipe,
    [
      '1. FireServer Click("Apple", 2) @+0ms',
      "2. InvokeServer Buy(table(2 keys), nil, true) @+100ms",
      '3. FireServer Click("Apple", 2) @+250ms',
    ].join("\n"),
  );
});

test("flow: sorts by t ascending and keeps ties stable; untimed events trail", () => {
  const events = [
    { t: 300, remote: "C", method: "FireServer", args: [] },
    { remote: "U", method: "FireServer", args: [] },
    { t: 100, remote: "A", method: "FireServer", args: [] },
    { t: 200, remote: "B1", method: "FireServer", args: [] },
    { t: 200, remote: "B2", method: "FireServer", args: [] },
  ];
  const s = summarizeFlow(events);
  assert.deepEqual(
    s.steps.map((x) => x.remote),
    ["A", "B1", "B2", "C", "U"],
  );
  assert.equal(s.steps[0].atMs, 100);
  assert.equal(s.steps[0].deltaMs, null);
  assert.equal(s.steps[1].deltaMs, 100);
  assert.equal(s.steps[2].deltaMs, 0);
  assert.equal(s.steps[3].deltaMs, 100);
  assert.equal(s.steps[4].atMs, null);
  assert.equal(s.steps[4].deltaMs, null);
  assert.equal(s.durationMs, 200);
  assert.equal(
    s.recipe,
    [
      "1. FireServer A() @+0ms",
      "2. FireServer B1() @+100ms",
      "3. FireServer B2() @+100ms",
      "4. FireServer C() @+200ms",
      "5. FireServer U()",
    ].join("\n"),
  );
});

test("flow: no timestamps gives null atMs/deltaMs/duration and no @ suffix", () => {
  const s = summarizeFlow([
    { remote: "Ping", method: "FireServer", args: ["ok"] },
    { remote: "Ping", method: "FireServer", args: ["ok"] },
    { remote: "Pong", method: "InvokeServer" },
  ]);
  assert.equal(s.durationMs, null);
  assert.equal(s.steps.length, 2);
  assert.equal(s.steps[0].atMs, null);
  assert.equal(s.steps[0].deltaMs, null);
  assert.equal(s.steps[0].repeat, 2);
  assert.equal(s.steps[1].argsSummary, "");
  assert.equal(s.recipe, '1. FireServer Ping("ok")\n2. InvokeServer Pong()');
});

test("flow: junk entries are skipped and non-array input is safe", () => {
  for (const bad of [null, undefined, 42, "nope", {}, { length: 2 }]) {
    const s = summarizeFlow(bad);
    assert.deepEqual(s, {
      steps: [],
      counts: {},
      totalEvents: 0,
      durationMs: null,
      recipe: "",
      truncated: false,
    });
  }

  const s = summarizeFlow([
    null,
    "junk",
    42,
    { remote: "OnlyRemote" },
    { method: "OnlyMethod" },
    { remote: 1, method: "FireServer" },
    { remote: "R", method: 2 },
    { remote: "   ", method: "FireServer" },
    { remote: "Good", method: "FireServer", args: ["a"] },
    { t: "not-a-number", remote: "Good", method: "FireServer", args: ["b"] },
  ]);
  assert.equal(s.totalEvents, 2);
  assert.deepEqual(
    s.steps.map((x) => x.argsSummary),
    ['"a"', '"b"'],
  );
  assert.deepEqual(s.counts, { "FireServer Good": 2 });
  assert.equal(s.steps[0].atMs, null);
});

test("flow: args rendering quotes, escapes, truncates, tables, nil and primitives", () => {
  const longString = "x".repeat(60);
  const s = summarizeFlow([
    {
      t: 0,
      remote: "R",
      method: "FireServer",
      args: [
        longString,
        "a\"b\nc",
        3.5,
        false,
        [1, 2, 3],
        { a: 1 },
        null,
        undefined,
        -Infinity,
        NaN,
      ],
    },
  ]);
  const step = s.steps[0];
  assert.equal(step.argsSummary.length <= 120, true);
  const expectedString = `"${"x".repeat(37)}..."`;
  assert.ok(step.argsSummary.startsWith(expectedString));
  assert.match(step.argsSummary, /"a\\"b\\nc"/);
  assert.match(step.argsSummary, /3\.5/);
  assert.match(step.argsSummary, /false/);
  assert.match(step.argsSummary, /table\(3 keys\)/);
  assert.match(step.argsSummary, /table\(1 keys\)/);
  assert.match(step.argsSummary, /nil/);
  assert.match(step.argsSummary, /-inf/);
  assert.match(step.argsSummary, /nan/);
  assert.equal(step.argsSummary.length <= 120, true);

  const capped = summarizeFlow([
    {
      remote: "R",
      method: "FireServer",
      args: ["a".repeat(30), "b".repeat(30), "c".repeat(30), "d".repeat(30)],
    },
  ]);
  assert.equal(capped.steps[0].argsSummary.length, 120);
  assert.ok(capped.steps[0].argsSummary.endsWith("..."));
});

test("flow: recipe caps at 200 steps and flags truncated while steps keep all entries", () => {
  const events = [];
  for (let i = 0; i < 205; i++) {
    events.push({ t: i * 10, remote: `Remote${i}`, method: "FireServer", args: [i] });
  }
  const s = summarizeFlow(events);
  assert.equal(s.totalEvents, 205);
  assert.equal(s.steps.length, 205);
  assert.equal(s.truncated, true);
  const lines = s.recipe.split("\n");
  assert.equal(lines.length, 200);
  assert.equal(lines[0], "1. FireServer Remote0(0) @+0ms");
  assert.equal(lines[199], "200. FireServer Remote199(199) @+1990ms");
  assert.ok(!s.recipe.includes("Remote200"));
});

test("flow: exactly 200 steps is not truncated", () => {
  const events = [];
  for (let i = 0; i < 200; i++) {
    events.push({ remote: `R${i}`, method: "InvokeServer" });
  }
  const s = summarizeFlow(events);
  assert.equal(s.truncated, false);
  assert.equal(s.recipe.split("\n").length, 200);
  assert.equal(s.durationMs, null);
});
