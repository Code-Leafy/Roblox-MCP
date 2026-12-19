// Tests for toReplayCode in dist/analyze/flowReplay.js.
// Run: npm.cmd run build && node --experimental-strip-types --test test/flow-replay.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { toReplayCode } from "../dist/analyze/flowReplay.js";

test("replay: fixture with 2 remotes, Fire+Invoke, table arg, Instance placeholder, FireClient skip, waits", () => {
  const events = [
    {
      t: 1000,
      remote: "ReplicatedStorage.Remotes.Buy",
      method: "FireServer",
      args: [
        { item: "Apple", qty: 2 },
        { __instance: "Part", class: "Part", path: "Workspace.Part" },
      ],
    },
    { t: 1020, remote: "ReplicatedStorage.Remotes.Buy", method: "FireServer", args: ["Apple"] },
    { t: 1200, remote: "ReplicatedStorage.Remotes.Buy", method: "InvokeServer", args: ["check"] },
    { t: 1300, remote: "ReplicatedStorage.Remotes.Buy", method: "FireClient", args: ["nope"] },
    { t: 7300, remote: "Players.LocalPlayer.Backpack.Tool", method: "FireServer", args: [] },
  ];
  const r = toReplayCode(events);
  assert.equal(r.steps, 4);
  assert.equal(r.skipped, 1);

  // Finder locals, one per distinct remote, in first-use order.
  assert.ok(
    r.code.includes(
      'local _remote0 = game:GetService("ReplicatedStorage"):WaitForChild("Remotes"):WaitForChild("Buy")',
    ),
    r.code,
  );
  assert.ok(
    r.code.includes(
      'local _remote1 = game:GetService("Players"):WaitForChild("LocalPlayer"):WaitForChild("Backpack"):WaitForChild("Tool")',
    ),
    r.code,
  );

  // Instance arg becomes an __INSTANCE placeholder (MB-40), never a bare nil.
  assert.ok(
    r.code.includes(
      '_remote0:FireServer({ item = "Apple", qty = 2 }, __INSTANCE("Part", "Part", "Workspace.Part"))',
    ),
    r.code,
  );
  assert.ok(r.code.includes('_remote0:FireServer("Apple")'), r.code);
  // delta 180ms -> 0.18s, delta 6000ms -> capped at 5s.
  assert.ok(r.code.includes("task.wait(0.18)"), r.code);
  assert.ok(r.code.includes("task.wait(5)"), r.code);
  // InvokeServer assigns a result local.
  assert.ok(r.code.includes('local _r0 = _remote0:InvokeServer("check")'), r.code);
  // Server-side method is commented, not executed.
  assert.ok(
    r.code.includes('-- skipped FireClient (server-side method): ReplicatedStorage.Remotes.Buy("nope")'),
    r.code,
  );

  assert.deepEqual(r.notes, [
    "instance arg rendered as __INSTANCE placeholder (not a live Instance; define __INSTANCE before running)",
    "event skipped: FireClient is a server-side method",
  ]);

  // Wait lines precede the step they delay.
  assert.ok(r.code.indexOf("task.wait(0.18)") < r.code.indexOf("local _r0 = _remote0:InvokeServer"));
  assert.ok(r.code.indexOf("task.wait(5)") < r.code.indexOf("_remote1:FireServer()"));
});

test("replay: garbage input never throws and yields empty code", () => {
  for (const bad of [undefined, null, "nope", 42, {}, true]) {
    const r = toReplayCode(bad);
    assert.equal(r.code, "");
    assert.equal(r.steps, 0);
    assert.equal(r.skipped, 0);
    assert.ok(r.notes.length >= 1);
  }
});

test("replay: array of malformed events skips everything with notes", () => {
  const r = toReplayCode([
    1,
    null,
    {},
    { remote: 5, method: "FireServer" },
    { remote: "", method: "FireServer" },
    { remote: "...", method: "FireServer" },
    { remote: "R", method: "Explode" },
  ]);
  assert.equal(r.steps, 0);
  assert.equal(r.skipped, 7);
  assert.ok(r.code.includes("-- no replayable steps were emitted"));
  assert.ok(r.notes.includes("event skipped: malformed event"));
  assert.ok(r.notes.includes("event skipped: empty remote path"));
  assert.ok(r.notes.includes("event skipped: remote path has no segments"));
  assert.ok(r.notes.includes('event skipped: unsupported method "Explode"'));
});

test("replay: empty event array is a no-op", () => {
  const r = toReplayCode([]);
  assert.equal(r.code, "");
  assert.equal(r.steps, 0);
  assert.equal(r.skipped, 0);
  assert.deepEqual(r.notes, ["no events to replay"]);
});

test("replay: table depth cap 2 and cycle placeholders", () => {
  const deep = toReplayCode([
    { t: 1, remote: "ReplicatedStorage.R", method: "FireServer", args: [{ a: { b: { c: 1 } } }] },
  ]);
  assert.ok(deep.code.includes("_remote0:FireServer({ a = { b = nil } })"), deep.code);

  const loop: Record<string, unknown> = { name: "loop" };
  loop.self = loop;
  const cyclic = toReplayCode([
    { t: 1, remote: "ReplicatedStorage.R", method: "FireServer", args: [loop] },
  ]);
  assert.ok(cyclic.code.includes('_remote0:FireServer({ name = "loop", self = nil })'), cyclic.code);

  // Loader cycle marker and truncated marker both collapse to nil.
  const markers = toReplayCode([
    {
      t: 1,
      remote: "ReplicatedStorage.R",
      method: "FireServer",
      args: [{ __type: "table", cycle: true }, { __type: "table", truncated: true, reason: "max depth 4" }],
    },
  ]);
  assert.ok(markers.code.includes("_remote0:FireServer(nil, nil)"), markers.code);
});

test("replay: value tags render constructors, non-replayable tags become nil + notes", () => {
  const r = toReplayCode([
    {
      t: 1,
      remote: "ReplicatedStorage.R",
      method: "FireServer",
      args: [
        { __type: "Vector3", x: 1, y: 2, z: 3 },
        { __type: "Color3", r: 1, g: 0, b: 0.5 },
        { __type: "EnumItem", name: "E", value: "Enum.KeyCode.E" },
        { __type: "BrickColor", number: 21 },
        { __type: "UDim2", xScale: 0, xOffset: 10, yScale: 1, yOffset: 0 },
        { __type: "CFrame", components: [1, 2, 3, 1, 0, 0, 0, 1, 0, 0, 0, 1] },
        { __type: "function", value: "function: 0x1" },
        { __type: "unserializable" },
        { __type: "Instance", path: "Workspace.Part" },
        { __instance: "Part", class: "Part", path: "Workspace.Part" },
      ],
    },
  ]);
  assert.ok(
    r.code.includes(
      "Vector3.new(1, 2, 3), Color3.new(1, 0, 0.5), Enum.KeyCode.E, BrickColor.new(21), " +
        "UDim2.new(0, 10, 1, 0), CFrame.new(1, 2, 3, 1, 0, 0, 0, 1, 0, 0, 0, 1), nil, nil, " +
        '__INSTANCE("Instance", "", "Workspace.Part"), __INSTANCE("Part", "Part", "Workspace.Part")',
    ),
    r.code,
  );
  assert.ok(r.notes.includes("arg skipped: function not replayable"));
  assert.ok(r.notes.includes("arg skipped: unserializable not replayable"));
  assert.ok(
    r.notes.some((n) => n.startsWith("instance arg rendered as __INSTANCE placeholder")),
    r.notes.join(" | "),
  );
});

test("replay: nested tagged value inside a table becomes nil in place", () => {
  const r = toReplayCode([
    {
      t: 1,
      remote: "ReplicatedStorage.R",
      method: "FireServer",
      args: [{ target: { __instance: "Part", class: "Part", path: "Workspace.Part" }, n: 1 }],
    },
  ]);
  assert.ok(
    r.code.includes(
      '_remote0:FireServer({ target = __INSTANCE("Part", "Part", "Workspace.Part"), n = 1 })',
    ),
    r.code,
  );
  assert.ok(
    r.notes.some((n) => n.startsWith("instance arg rendered as __INSTANCE placeholder")),
    r.notes.join(" | "),
  );
});

test("replay: wait threshold is 50ms, seconds are precise, and capped at 5", () => {
  const r = toReplayCode([
    { t: 0, remote: "ReplicatedStorage.R", method: "FireServer", args: [] },
    { t: 49, remote: "ReplicatedStorage.R", method: "FireServer", args: [] },
    { t: 99, remote: "ReplicatedStorage.R", method: "FireServer", args: [] },
    { t: 1000, remote: "ReplicatedStorage.R", method: "FireServer", args: [] },
    { t: 6000, remote: "ReplicatedStorage.R", method: "FireServer", args: [] },
  ]);
  assert.equal(r.steps, 5);
  assert.ok(!r.code.includes("task.wait(0.049)"), r.code);
  assert.ok(r.code.includes("task.wait(0.05)"), r.code); // 99 - 49
  assert.ok(r.code.includes("task.wait(0.901)"), r.code); // 1000 - 99
  assert.ok(r.code.includes("task.wait(5)"), r.code); // 5000ms capped
});

test("replay: remote path resolution variants", () => {
  const r = toReplayCode([
    { t: 1, remote: "game.Workspace.Part.Remote", method: "FireServer", args: [] },
    { t: 2, remote: "workspace.Model.Buy", method: "FireServer", args: [] },
    { t: 3, remote: "BuyItem", method: "FireServer", args: [] },
    { t: 4, remote: "Workspace", method: "FireServer", args: [] },
    { t: 5, remote: "ReplicatedStorage.My-Remotes.Buy", method: "FireServer", args: [] },
  ]);
  assert.ok(
    r.code.includes('local _remote0 = game:GetService("Workspace"):WaitForChild("Part"):WaitForChild("Remote")'),
    r.code,
  );
  // Unknown first segment falls back to property access.
  assert.ok(r.code.includes('local _remote1 = game.workspace:WaitForChild("Model"):WaitForChild("Buy")'), r.code);
  // Single bare name has no container: resolved from the game root.
  assert.ok(r.code.includes('local _remote2 = game:WaitForChild("BuyItem")'), r.code);
  assert.ok(r.code.includes('local _remote3 = game:GetService("Workspace")'), r.code);
  assert.ok(r.code.includes(':WaitForChild("My-Remotes"):WaitForChild("Buy")'), r.code);
});

test("replay: string escaping and table key forms", () => {
  const r = toReplayCode([
    {
      t: 1,
      remote: "ReplicatedStorage.R",
      method: "FireServer",
      args: ['he said "hi"\nline', { "a-b": 1, "1": "x", ok: true }],
    },
  ]);
  assert.ok(r.code.includes('_remote0:FireServer("he said \\"hi\\"\\nline"'), r.code);
  // JS orders integer-like keys first, so "1" renders before "a-b".
  assert.ok(r.code.includes('{ [1] = "x", ["a-b"] = 1, ok = true }'), r.code);
});

test("replay: timed events sort ascending, mixed timed/untimed keep recorded order", () => {
  const sorted = toReplayCode([
    { t: 300, remote: "ReplicatedStorage.B", method: "FireServer", args: [] },
    { t: 100, remote: "ReplicatedStorage.A", method: "FireServer", args: [] },
  ]);
  assert.ok(sorted.code.indexOf(":WaitForChild(\"A\")") < sorted.code.indexOf(":WaitForChild(\"B\")"));
  const aStep = sorted.code.indexOf("_remote0:FireServer()");
  const bStep = sorted.code.indexOf("_remote1:FireServer()");
  assert.ok(aStep >= 0 && bStep >= 0 && aStep < bStep, sorted.code);

  const mixed = toReplayCode([
    { remote: "ReplicatedStorage.First", method: "FireServer", args: [] },
    { t: 100, remote: "ReplicatedStorage.Second", method: "FireServer", args: [] },
  ]);
  assert.ok(mixed.code.indexOf('local _remote0 = game:GetService("ReplicatedStorage"):WaitForChild("First")') >= 0);
  assert.ok(
    mixed.code.indexOf("_remote0:FireServer()") < mixed.code.indexOf("_remote1:FireServer()"),
    mixed.code,
  );
});

test("replay: single non-array arg is rendered as one argument", () => {
  const r = toReplayCode([
    { t: 1, remote: "ReplicatedStorage.R", method: "FireServer", args: "solo" },
  ]);
  assert.ok(r.code.includes('_remote0:FireServer("solo")'), r.code);
});
