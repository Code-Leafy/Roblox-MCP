// Tests for buildBrief in src/analyze/brief.ts (from dist).
// Run: npm.cmd run build && node --experimental-strip-types --test test/brief.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBrief } from "../dist/analyze/brief.js";

test("brief: rich fixture headline/startHere content", () => {
  const b = buildBrief({
    placeId: 12345,
    gameName: "Cool Game",
    counts: { scripts: 42, remotes: 17, urls: 3, constants: 900 },
    topRemotes: [
      { name: "BuyItem", calls: 10 },
      { name: "Shoot", calls: 99 },
      { name: "Chat", calls: 5 },
    ],
    entryPoints: [
      { path: "StarterPlayerScripts/Main.client", inbound: 2 },
      { path: "ReplicatedStorage/Bootstrap", inbound: 31 },
    ],
    coverageSummary: { covered: 20, gated: 5, impossible: 3, percentCoveredOfPossible: 80 },
    historyTrend: [
      { at: "2026-01-01T00:00:00.000Z", scripts: 30, remotes: 10 },
      { at: "2026-01-02T00:00:00.000Z", scripts: 42, remotes: 17 },
    ],
    obfuscationHints: [],
  });
  assert.equal(b.title, "Cool Game");
  assert.match(b.headline, /Cool Game/);
  assert.match(b.headline, /42 scripts/);
  assert.match(b.headline, /17 remotes/);
  assert.equal(b.topRemotes[0]?.name, "Shoot"); // sorted desc, top 10 passthrough shape
  assert.equal(b.entryPoints[0]?.path, "ReplicatedStorage/Bootstrap");
  assert.deepEqual(b.historyTrend?.deltas, { scripts: 12, remotes: 7 });
  assert.equal(b.historyTrend?.first.at, "2026-01-01T00:00:00.000Z");
  assert.ok(b.startHere.length <= 6 && b.startHere.length > 0);
  assert.ok(b.startHere.some((s) => s.includes("Shoot")), "startHere mentions most-called remote");
  assert.ok(b.startHere.some((s) => s.includes("ReplicatedStorage/Bootstrap")), "startHere mentions entry script");
  assert.ok(b.startHere.some((s) => /ref-graph/.test(s)));
});

test("brief: empty input does not throw and caveats present", () => {
  const b = buildBrief({} as never);
  assert.equal(b.title, "Unknown place");
  assert.deepEqual(b.counts, { scripts: 0, remotes: 0, urls: 0, constants: 0 });
  assert.deepEqual(b.topRemotes, []);
  assert.deepEqual(b.entryPoints, []);
  assert.equal(b.historyTrend, null);
  assert.ok(b.caveats.length > 0);
  assert.ok(b.startHere.length > 0 && b.startHere.length <= 6);
  assert.ok(b.startHere.some((s) => /harvest/i.test(s)));
});

test("brief: garbage inputs never throw", () => {
  for (const g of [null, undefined, 42, "nope", [], { counts: "x", topRemotes: [null, { name: 1 }], historyTrend: "bad" }]) {
    const b = buildBrief(g as never);
    assert.equal(typeof b.headline, "string");
    assert.deepEqual(b.counts.scripts, 0);
  }
});

test("brief: low coverage + obfuscation + zero scripts drive suggestions/caveats", () => {
  const b = buildBrief({
    placeId: "p1",
    counts: { scripts: 0, remotes: 4, urls: 0, constants: 0 },
    coverageSummary: { covered: 1, gated: 9 },
    obfuscationHints: ["bytecode VM detected"],
  });
  assert.ok(b.startHere.some((s) => /harvest/i.test(s)));
  assert.ok(b.startHere.some((s) => /shadow-capture/i.test(s)));
  assert.ok(b.startHere.some((s) => /bytecode VM/.test(s)));
  assert.ok(b.caveats.some((c) => /coverage low/i.test(c)));
  assert.ok(b.caveats.some((c) => /obfuscation/i.test(c)));
});

test("brief: top lists capped at 10", () => {
  const b = buildBrief({
    placeId: "p2",
    counts: { scripts: 1, remotes: 20, urls: 0, constants: 0 },
    topRemotes: Array.from({ length: 20 }, (_, i) => ({ name: `R${i}`, calls: i })),
    entryPoints: Array.from({ length: 15 }, (_, i) => ({ path: `S${i}`, inbound: i })),
  });
  assert.equal(b.topRemotes.length, 10);
  assert.equal(b.entryPoints.length, 10);
  assert.equal(b.topRemotes[0]?.name, "R19");
});
