// Tests for correlateResponses / correlateSequence in dist/analyze/causalWatch.js.
// Run: npm.cmd run build && node --experimental-strip-types --test test/causal-watch.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  correlateResponses,
  correlateSequence,
  DEFAULT_WINDOW_MS,
  MAX_ARGS_SUMMARY,
  MAX_SEQUENCE_LINKS,
} from "../dist/analyze/causalWatch.js";

test("causal: window is (atMs, atMs+window], sorted by delta, echoes included with sameRemote", () => {
  const fired = { remote: "ReplicatedStorage.Remotes.Buy", atMs: 1000 };
  const laterEvents = [
    { t: 999, remote: "ReplicatedStorage.Early", method: "FireClient", args: ["no"] },
    { t: 1000, remote: "ReplicatedStorage.Remotes.Buy", method: "FireServer", args: ["self"] },
    { t: 1100, remote: "ReplicatedStorage.Remotes.Reply", method: "FireClient", args: [{ ok: true }] },
    { t: 1500, remote: "ReplicatedStorage.Remotes.Buy", method: "FireServer", args: ["echo"] },
    { t: 3000, remote: "ReplicatedStorage.Remotes.Edge", method: "InvokeClient", args: [] },
    { t: 3001, remote: "ReplicatedStorage.Remotes.TooLate", method: "FireClient", args: [] },
    { remote: "ReplicatedStorage.Untimed", method: "FireClient", args: [] },
    null,
    "junk",
    { t: 1200, remote: "", method: "FireClient" },
    { t: 1300, remote: "ReplicatedStorage.NoMethod", method: "  " },
  ];

  const r = correlateResponses(fired, laterEvents);
  assert.equal(DEFAULT_WINDOW_MS, 2000);
  assert.equal(r.windowMs, 2000);
  assert.deepEqual(r.fired, { remote: "ReplicatedStorage.Remotes.Buy", atMs: 1000 });
  assert.deepEqual(r.candidates, [
    {
      remote: "ReplicatedStorage.Remotes.Reply",
      method: "FireClient",
      deltaMs: 100,
      argsSummary: "{ ok = true }",
      sameRemote: false,
    },
    {
      remote: "ReplicatedStorage.Remotes.Buy",
      method: "FireServer",
      deltaMs: 500,
      argsSummary: '"echo"',
      sameRemote: true,
    },
    {
      remote: "ReplicatedStorage.Remotes.Edge",
      method: "InvokeClient",
      deltaMs: 2000,
      argsSummary: "",
      sameRemote: false,
    },
  ]);
});

test("causal: custom window boundaries and invalid windows", () => {
  const fired = { remote: "R.Fire", atMs: 1000 };
  const events = [
    { t: 1100, remote: "R.A", method: "FireClient", args: [] },
    { t: 1300, remote: "R.B", method: "FireClient", args: [] },
  ];

  const dflt = correlateResponses(fired, events);
  assert.equal(dflt.windowMs, 2000);
  assert.equal(dflt.candidates.length, 2);

  const w250 = correlateResponses(fired, events, 250);
  assert.equal(w250.windowMs, 250);
  assert.deepEqual(w250.candidates.map((c) => [c.remote, c.deltaMs]), [["R.A", 100]]);

  const w100 = correlateResponses(fired, events, 100);
  assert.deepEqual(w100.candidates.map((c) => c.deltaMs), [100]);

  const w99 = correlateResponses(fired, events, 99);
  assert.deepEqual(w99.candidates, []);

  for (const badWindow of [0, -5, NaN, Infinity, "50", null]) {
    const r = correlateResponses(fired, events, badWindow as unknown as number);
    assert.equal(r.windowMs, 0);
    assert.deepEqual(r.candidates, []);
  }
});

test("causal: garbage fired input and non-array laterEvents are safe", () => {
  const badFired = [
    null,
    undefined,
    "x",
    5,
    {},
    { remote: "", atMs: 10 },
    { remote: "R", atMs: NaN },
    { remote: 5, atMs: 1 },
    { remote: "R", atMs: Infinity },
  ];
  for (const bad of badFired) {
    const r = correlateResponses(
      bad as unknown as { remote: string; atMs: number },
      [{ t: 5, remote: "R.A", method: "FireClient" }],
    );
    assert.equal(r.candidates.length, 0);
    assert.equal(r.windowMs, 2000);
    assert.equal(typeof r.fired.remote, "string");
    assert.ok(Number.isFinite(r.fired.atMs));
  }

  for (const badEvents of [undefined, null, "nope", 42, {}, true]) {
    const r = correlateResponses({ remote: "R.Fire", atMs: 100 }, badEvents);
    assert.deepEqual(r.candidates, []);
    assert.equal(r.windowMs, 2000);
  }
});

test("causal: candidates sort by delta then array order; delta 0 and out-of-window excluded", () => {
  const events = [
    { t: 50, remote: "R.T50a", method: "FireClient", args: [] },
    { t: 20, remote: "R.T20", method: "FireClient", args: [] },
    { t: 50, remote: "R.T50b", method: "FireClient", args: [] },
    { t: 30, remote: "R.T30", method: "FireClient", args: [] },
    { t: 0, remote: "R.Zero", method: "FireClient", args: [] },
    { t: 101, remote: "R.Out", method: "FireClient", args: [] },
  ];
  const r = correlateResponses({ remote: "R.Fire", atMs: 0 }, events, 100);
  assert.deepEqual(
    r.candidates.map((c) => [c.remote, c.deltaMs]),
    [
      ["R.T20", 20],
      ["R.T30", 30],
      ["R.T50a", 50],
      ["R.T50b", 50],
    ],
  );
  assert.ok(r.candidates.every((c) => c.sameRemote === false));
  assert.ok(r.candidates.every((c) => c.argsSummary === ""));
});

test("causal: argsSummary reuses Luau decode and is capped short", () => {
  const long = "z".repeat(200);
  const r = correlateResponses({ remote: "R.Fire", atMs: 100 }, [
    {
      t: 110,
      remote: "R.A",
      method: "FireClient",
      args: [long, { __instance: "Part", class: "Part", path: "Workspace.Part" }],
    },
    { t: 120, remote: "R.B", method: "FireClient", args: [{ __type: "Vector3", x: 1, y: 2, z: 3 }] },
    {
      t: 130,
      remote: "R.C",
      method: "FireClient",
      args: [{ deep: { a: { b: 1 } }, ok: true }],
    },
    { t: 140, remote: "R.D", method: "FireClient", args: "solo" },
    { t: 150, remote: "R.E", method: "FireClient" },
  ]);
  const byRemote = new Map(r.candidates.map((c) => [c.remote, c.argsSummary]));

  const a = byRemote.get("R.A") as string;
  assert.equal(a.length, MAX_ARGS_SUMMARY);
  assert.equal(MAX_ARGS_SUMMARY, 60);
  assert.ok(a.endsWith("..."));
  assert.ok(a.startsWith('"zzz'));
  assert.equal(byRemote.get("R.B"), "Vector3.new(1, 2, 3)");
  assert.equal(byRemote.get("R.C"), "{ deep = { a = nil }, ok = true }");
  assert.equal(byRemote.get("R.D"), '"solo"');
  assert.equal(byRemote.get("R.E"), "");
});

test("causal: sameRemote flags exact remote echoes only", () => {
  const r = correlateResponses({ remote: "ReplicatedStorage.Remotes.Buy", atMs: 0 }, [
    { t: 10, remote: "ReplicatedStorage.Remotes.Buy", method: "FireClient" },
    { t: 20, remote: "ReplicatedStorage.Remotes.BuyChild", method: "FireClient" },
    { t: 30, remote: "Workspace.Buy", method: "FireClient" },
    { t: 40, remote: "ReplicatedStorage.Remotes.Sell", method: "FireClient" },
  ]);
  assert.deepEqual(
    r.candidates.map((c) => [c.remote, c.sameRemote]),
    [
      ["ReplicatedStorage.Remotes.Buy", true],
      ["ReplicatedStorage.Remotes.BuyChild", false],
      ["Workspace.Buy", false],
      ["ReplicatedStorage.Remotes.Sell", false],
    ],
  );
});

test("causal: a candidate whose args getter throws is skipped, later candidates survive", () => {
  const hostile: Record<string, unknown> = { t: 110, remote: "R.Bad", method: "FireClient" };
  Object.defineProperty(hostile, "args", {
    get() {
      throw new Error("boom");
    },
  });
  const r = correlateResponses({ remote: "R.Fire", atMs: 100 }, [
    hostile,
    { t: 120, remote: "R.Good", method: "FireClient", args: ["ok"] },
  ]);
  assert.deepEqual(r.candidates.map((c) => c.remote), ["R.Good"]);
  assert.equal(r.candidates[0].argsSummary, '"ok"');
});

test("correlateSequence: fire events in input order, candidates within default window", () => {
  const events = [
    { t: 100, remote: "R.Buy", method: "FireServer", args: [1] },
    { t: 150, remote: "R.Reply", method: "FireClient", args: ["ok"] },
    { t: 400, remote: "R.Buy", method: "FireServer", args: [2] },
    { t: 500, remote: "R.Other", method: "FireClient", args: ["x"] },
    { t: 2500, remote: "R.Late", method: "FireServer", args: [3] },
    { remote: "R.Untimed", method: "FireServer", args: [] },
    { t: 2600, remote: "R.Later", method: "FireClient", args: [] },
  ];
  const seq = correlateSequence(events);
  assert.equal(seq.windowMs, 2000);
  assert.equal(seq.truncated, false);
  assert.equal(seq.links.length, 3);
  assert.deepEqual(
    seq.links.map((l) => [l.fired.remote, l.fired.method, l.fired.atMs, l.fired.index]),
    [
      ["R.Buy", "FireServer", 100, 0],
      ["R.Buy", "FireServer", 400, 2],
      ["R.Late", "FireServer", 2500, 4],
    ],
  );

  assert.deepEqual(seq.links[0].candidates, [
    { remote: "R.Reply", method: "FireClient", deltaMs: 50, argsSummary: '"ok"', sameRemote: false },
    { remote: "R.Buy", method: "FireServer", deltaMs: 300, argsSummary: "2", sameRemote: true },
    { remote: "R.Other", method: "FireClient", deltaMs: 400, argsSummary: '"x"', sameRemote: false },
  ]);
  assert.deepEqual(seq.links[1].candidates, [
    { remote: "R.Other", method: "FireClient", deltaMs: 100, argsSummary: '"x"', sameRemote: false },
  ]);
  assert.deepEqual(seq.links[2].candidates, [
    { remote: "R.Later", method: "FireClient", deltaMs: 100, argsSummary: "", sameRemote: false },
  ]);

  // Sequence candidates match correlateResponses for the same fire.
  const single = correlateResponses({ remote: "R.Buy", atMs: 100 }, events);
  assert.deepEqual(seq.links[0].candidates, single.candidates);
});

test("correlateSequence: custom window narrows candidates; invalid window still lists links", () => {
  const events = [
    { t: 100, remote: "R.Buy", method: "FireServer", args: [] },
    { t: 150, remote: "R.Reply", method: "FireClient", args: [] },
    { t: 400, remote: "R.Buy", method: "FireServer", args: [] },
    { t: 500, remote: "R.Other", method: "FireClient", args: [] },
    { t: 2500, remote: "R.Late", method: "FireServer", args: [] },
    { t: 2600, remote: "R.Later", method: "FireClient", args: [] },
  ];

  const narrow = correlateSequence(events, 90);
  assert.equal(narrow.windowMs, 90);
  assert.equal(narrow.links.length, 3);
  assert.equal(narrow.links[0].candidates.length, 1);
  assert.equal(narrow.links[0].candidates[0].remote, "R.Reply");
  assert.deepEqual(narrow.links[1].candidates, []);
  assert.deepEqual(narrow.links[2].candidates, []);

  const tight = correlateSequence(events, 100);
  assert.equal(tight.links[1].candidates.length, 1);
  assert.equal(tight.links[1].candidates[0].deltaMs, 100);
  assert.equal(tight.links[2].candidates.length, 1);

  const invalid = correlateSequence(events, NaN);
  assert.equal(invalid.windowMs, 0);
  assert.equal(invalid.links.length, 3);
  assert.ok(invalid.links.every((l) => l.candidates.length === 0));
});

test("correlateSequence: only exact FireServer / InvokeServer events become links", () => {
  const seq = correlateSequence([
    { t: 1, remote: "R.A", method: "FireClient" },
    { t: 2, remote: "R.B", method: "InvokeClient" },
    { t: 3, remote: "R.C", method: "fireserver" },
    { t: 4, remote: "R.D", method: "FireServer" },
    { t: 5, remote: "R.E", method: "InvokeServer", args: ["x"] },
  ]);
  assert.deepEqual(
    seq.links.map((l) => [l.fired.remote, l.fired.method, l.fired.index]),
    [
      ["R.D", "FireServer", 3],
      ["R.E", "InvokeServer", 4],
    ],
  );
  assert.deepEqual(seq.links[0].candidates, [
    { remote: "R.E", method: "InvokeServer", deltaMs: 1, argsSummary: '"x"', sameRemote: false },
  ]);
  assert.deepEqual(seq.links[1].candidates, []);
});

test("correlateSequence: links are capped at 20 with truncated flag", () => {
  const many = Array.from({ length: 25 }, (_, i) => ({
    t: i * 10,
    remote: `R.F${i}`,
    method: i % 2 === 0 ? "FireServer" : "InvokeServer",
    args: [i],
  }));
  const capped = correlateSequence(many);
  assert.equal(MAX_SEQUENCE_LINKS, 20);
  assert.equal(capped.windowMs, 2000);
  assert.equal(capped.links.length, 20);
  assert.equal(capped.truncated, true);
  assert.equal(capped.links[0].fired.atMs, 0);
  assert.equal(capped.links[19].fired.atMs, 190);
  assert.equal(capped.links[19].fired.index, 19);
  assert.equal(capped.links[0].candidates.length, 24);
  assert.equal(capped.links[0].candidates[0].deltaMs, 10);
  assert.equal(capped.links[0].candidates[23].deltaMs, 240);

  const exactlyTwenty = Array.from({ length: 20 }, (_, i) => ({
    t: i,
    remote: "R.X",
    method: "FireServer",
  }));
  const ok = correlateSequence(exactlyTwenty);
  assert.equal(ok.links.length, 20);
  assert.equal(ok.truncated, false);

  const few = correlateSequence([{ t: 1, remote: "R.A", method: "FireServer" }]);
  assert.equal(few.links.length, 1);
  assert.equal(few.truncated, false);
  assert.deepEqual(few.links[0].candidates, []);
});

test("correlateSequence: garbage input and hostile events are safe", () => {
  for (const bad of [undefined, null, "x", 42, {}, true]) {
    assert.deepEqual(correlateSequence(bad), { windowMs: 2000, links: [], truncated: false });
  }

  const hostile: Record<string, unknown> = { remote: "R.Hostile", method: "FireServer" };
  Object.defineProperty(hostile, "t", {
    get() {
      throw new Error("boom");
    },
  });

  const seq = correlateSequence([
    null,
    5,
    "x",
    {},
    hostile,
    { t: "bad", remote: "R.BadT", method: "FireServer" },
    { t: 10, remote: "", method: "FireServer" },
    { t: 20, remote: "R.A", method: "FireServer", args: [1] },
    { t: 30, remote: "R.B", method: "FireClient", args: ["bad-args"] },
  ]);
  assert.equal(seq.links.length, 1);
  assert.equal(seq.links[0].fired.remote, "R.A");
  assert.equal(seq.links[0].fired.atMs, 20);
  assert.deepEqual(seq.links[0].candidates, [
    {
      remote: "R.B",
      method: "FireClient",
      deltaMs: 10,
      argsSummary: '"bad-args"',
      sameRemote: false,
    },
  ]);
});
