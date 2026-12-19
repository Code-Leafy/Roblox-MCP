// Tests for buildRemoteTemplates / findTemplate in dist/analyze/remoteTemplate.js.
// Run: npm.cmd run build && node --experimental-strip-types --test test/remote-template.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildRemoteTemplates,
  findTemplate,
  renderArgsLuau,
  sanitizeVarName,
  MAX_ARGS_LUAU,
} from "../dist/analyze/remoteTemplate.js";
import { toReplayCode } from "../dist/analyze/flowReplay.js";

test("template: groups by remote+method, counts occurrences, keeps latest by t, sorts", () => {
  const templates = buildRemoteTemplates([
    { t: 100, remote: "ReplicatedStorage.Remotes.BuyItem", method: "FireServer", args: ["Apple", 2] },
    { t: 300, remote: "ReplicatedStorage.Remotes.BuyItem", method: "FireServer", args: ["Pear", 5, true] },
    { t: 200, remote: "ReplicatedStorage.Remotes.BuyItem", method: "FireServer", args: ["Stale"] },
    { t: 250, remote: "ReplicatedStorage.Remotes.SellItem", method: "InvokeServer", args: [{ item: "Apple", qty: 1 }] },
    { t: 150, remote: "Workspace.TouchPad", method: "FireServer", args: [] },
  ]);
  assert.deepEqual(
    templates.map((t) => [t.remote, t.method]),
    [
      ["ReplicatedStorage.Remotes.BuyItem", "FireServer"],
      ["ReplicatedStorage.Remotes.SellItem", "InvokeServer"],
      ["Workspace.TouchPad", "FireServer"],
    ],
  );

  const buy = templates[0];
  assert.equal(buy.count, 3);
  assert.equal(buy.lastSeenMs, 300);
  assert.deepEqual(buy.args, ["Pear", 5, true]);
  assert.equal(buy.argsLuau, '"Pear", 5, true');
  assert.equal(buy.fireCode, 'BuyItem:FireServer("Pear", 5, true)');

  const sell = templates[1];
  assert.equal(sell.count, 1);
  assert.equal(sell.lastSeenMs, 250);
  assert.deepEqual(sell.args, [{ item: "Apple", qty: 1 }]);
  assert.equal(sell.argsLuau, '{ item = "Apple", qty = 1 }');
  assert.equal(sell.fireCode, 'SellItem:InvokeServer({ item = "Apple", qty = 1 })');

  const touch = templates[2];
  assert.equal(touch.count, 1);
  assert.equal(touch.lastSeenMs, 150);
  assert.deepEqual(touch.args, []);
  assert.equal(touch.argsLuau, "");
  assert.equal(touch.fireCode, "TouchPad:FireServer()");
});

test("template: latest falls back to last-in-array for untimed; timed beats later untimed; ties use later index", () => {
  const untimed = buildRemoteTemplates([
    { remote: "ReplicatedStorage.Late", method: "InvokeServer", args: ["a"] },
    { remote: "ReplicatedStorage.Late", method: "InvokeServer", args: ["b"] },
    { remote: "ReplicatedStorage.Late", method: "InvokeServer", args: ["c"] },
  ]);
  assert.equal(untimed.length, 1);
  assert.equal(untimed[0].lastSeenMs, null);
  assert.equal(untimed[0].count, 3);
  assert.deepEqual(untimed[0].args, ["c"]);
  assert.equal(untimed[0].argsLuau, '"c"');
  assert.equal(untimed[0].fireCode, 'Late:InvokeServer("c")');

  const mixed = buildRemoteTemplates([
    { t: 100, remote: "ReplicatedStorage.R", method: "FireServer", args: ["timed"] },
    { remote: "ReplicatedStorage.R", method: "FireServer", args: ["untimed-after"] },
  ]);
  assert.equal(mixed[0].lastSeenMs, 100);
  assert.deepEqual(mixed[0].args, ["timed"]);
  assert.equal(mixed[0].count, 2);

  const ties = buildRemoteTemplates([
    { t: 100, remote: "ReplicatedStorage.R", method: "FireServer", args: ["first-at-100"] },
    { t: 100, remote: "ReplicatedStorage.R", method: "FireServer", args: ["second-at-100"] },
    { t: 50, remote: "ReplicatedStorage.R", method: "FireServer", args: ["older-ts-later-in-array"] },
  ]);
  assert.equal(ties[0].lastSeenMs, 100);
  assert.deepEqual(ties[0].args, ["second-at-100"]);
  assert.equal(ties[0].count, 3);
});

test("template: fireCode renders strings/numbers/tables with flowReplay decoding rules", () => {
  const templates = buildRemoteTemplates([
    {
      t: 10,
      remote: "ReplicatedStorage.Remotes.BuyItem",
      method: "FireServer",
      args: [
        'he said "hi"\nline',
        42,
        { a: 1, bool: true, "a-b": "x", "1": "one" },
        true,
        null,
        { __instance: "Part", class: "Part", path: "Workspace.Part" },
        { __type: "Instance", path: "Workspace.Part" },
        { __type: "Vector3", x: 1, y: 2, z: 3 },
        { __type: "Color3", r: 1, g: 0, b: 0.5 },
        { __type: "EnumItem", name: "KeyCode", value: "Enum.KeyCode.E" },
        { __type: "BrickColor", number: 21 },
        { __type: "CFrame", components: [1, 2, 3, 1, 0, 0, 0, 1, 0, 0, 0, 1] },
        { __type: "function", value: "function: 0x1" },
        { __type: "unserializable" },
        { __type: "table", cycle: true },
      ],
    },
  ]);
  assert.equal(templates.length, 1);
  const tpl = templates[0];
  assert.equal(tpl.args.length, 15);
  assert.equal(
    tpl.argsLuau,
    '"he said \\"hi\\"\\nline", 42, { [1] = "one", a = 1, bool = true, ["a-b"] = "x" }, true, ' +
      'nil, __INSTANCE("Part", "Part", "Workspace.Part"), __INSTANCE("Instance", "", "Workspace.Part"), ' +
      "Vector3.new(1, 2, 3), Color3.new(1, 0, 0.5), Enum.KeyCode.E, " +
      "BrickColor.new(21), CFrame.new(1, 2, 3, 1, 0, 0, 0, 1, 0, 0, 0, 1), nil, nil, nil",
  );
  assert.equal(tpl.fireCode, `BuyItem:FireServer(${tpl.argsLuau})`);
});

test("template: depth cap, cycles, single non-array arg, and bigint/number literals", () => {
  const deep = buildRemoteTemplates([
    { t: 1, remote: "ReplicatedStorage.R", method: "FireServer", args: [{ a: { b: { c: 1 } } }] },
  ]);
  assert.equal(deep[0].argsLuau, "{ a = { b = nil } }");

  const loop: Record<string, unknown> = { name: "loop" };
  loop.self = loop;
  const cyclic = buildRemoteTemplates([
    { t: 1, remote: "ReplicatedStorage.R", method: "FireServer", args: [loop] },
  ]);
  assert.equal(cyclic[0].argsLuau, '{ name = "loop", self = nil }');
  assert.equal((cyclic[0].args[0] as Record<string, unknown>).self, null);

  const solo = buildRemoteTemplates([
    { t: 1, remote: "ReplicatedStorage.R", method: "FireServer", args: "solo" },
  ]);
  assert.deepEqual(solo[0].args, ["solo"]);
  assert.equal(solo[0].argsLuau, '"solo"');
  assert.equal(solo[0].fireCode, 'R:FireServer("solo")');
  assert.equal(renderArgsLuau("solo"), '"solo"');
  assert.equal(
    renderArgsLuau([10n, -0, NaN, Infinity, -Infinity]),
    "10, 0, (0/0), math.huge, -math.huge",
  );
});

test("template: argsLuau matches toReplayCode decoding for Instance placeholder + tags", () => {
  const events = [
    {
      t: 1,
      remote: "ReplicatedStorage.Remotes.Buy",
      method: "FireServer",
      args: [
        "x",
        { __instance: "Part", class: "Part", path: "Workspace.Part" },
        { __type: "Vector3", x: 1, y: 2, z: 3 },
        { a: { b: { c: 1 } } },
      ],
    },
  ];
  const [tpl] = buildRemoteTemplates(events);
  const replay = toReplayCode(events);
  assert.equal(
    tpl.argsLuau,
    '"x", __INSTANCE("Part", "Part", "Workspace.Part"), Vector3.new(1, 2, 3), { a = { b = nil } }',
  );
  // MB-40: flowReplay renders the SAME __INSTANCE placeholder as argsLuau (shared
  // renderer), so the template call and the replay call pass identical arguments.
  assert.ok(replay.code.includes(`:FireServer(${tpl.argsLuau})`), replay.code);
  assert.ok(replay.code.includes('__INSTANCE("Part", "Part", "Workspace.Part")'), replay.code);
  assert.ok(
    replay.notes.some((n) => n.startsWith("instance arg rendered as __INSTANCE placeholder")),
    replay.notes.join(" | "),
  );
});

test("template: args are a deep plain copy of the latest event, isolated from input mutation", () => {
  const nested = { item: "Apple", nested: { n: 1 } };
  const original = {
    t: 1,
    remote: "ReplicatedStorage.Remotes.Buy",
    method: "FireServer",
    args: [nested] as unknown[],
  };
  const [tpl] = buildRemoteTemplates([original]);
  assert.deepEqual(tpl.args, [{ item: "Apple", nested: { n: 1 } }]);
  assert.notEqual(tpl.args[0], nested);

  nested.item = "Changed";
  nested.nested.n = 99;
  original.args.push("extra");
  assert.deepEqual(tpl.args, [{ item: "Apple", nested: { n: 1 } }]);
  assert.equal(tpl.argsLuau, '{ item = "Apple", nested = { n = 1 } }');

  (tpl.args[0] as Record<string, unknown>).item = "Mutated";
  assert.equal(nested.item, "Changed");
});

test("template: argsLuau rendering is capped and fireCode uses the capped text", () => {
  const [tpl] = buildRemoteTemplates([
    { t: 1, remote: "ReplicatedStorage.R", method: "FireServer", args: ["x".repeat(500)] },
  ]);
  assert.equal(tpl.argsLuau.length, MAX_ARGS_LUAU);
  assert.ok(tpl.argsLuau.endsWith("..."));
  assert.ok(tpl.argsLuau.startsWith('"xxx'));
  assert.equal(tpl.fireCode, `R:FireServer(${tpl.argsLuau})`);

  assert.equal(renderArgsLuau(["abcdef"], 6), '"ab...');
  assert.equal(renderArgsLuau(["abcdef"], 0), "");
  assert.equal(renderArgsLuau(["abcdef"], NaN), '"abcdef"');
});

test("template: fireCode variable name is the sanitized last remote segment", () => {
  const templates = buildRemoteTemplates([
    { t: 1, remote: "ReplicatedStorage.My-Remotes.Buy Item", method: "FireServer", args: [1] },
    { t: 2, remote: "ReplicatedStorage.123Go", method: "FireServer", args: [2] },
    { t: 3, remote: "ReplicatedStorage.end", method: "FireServer", args: [3] },
    { t: 4, remote: "ReplicatedStorage....", method: "FireServer", args: [4] },
    { t: 5, remote: "game.Workspace.Buy", method: "InvokeServer", args: [] },
  ]);
  assert.equal(
    findTemplate(templates, "ReplicatedStorage.My-Remotes.Buy Item")?.fireCode,
    "Buy_Item:FireServer(1)",
  );
  assert.equal(findTemplate(templates, "ReplicatedStorage.123Go")?.fireCode, "_123Go:FireServer(2)");
  assert.equal(findTemplate(templates, "ReplicatedStorage.end")?.fireCode, "_end:FireServer(3)");
  assert.equal(
    findTemplate(templates, "ReplicatedStorage....")?.fireCode,
    "ReplicatedStorage:FireServer(4)",
  );
  assert.equal(findTemplate(templates, "game.Workspace.Buy")?.fireCode, "Buy:InvokeServer()");
  assert.equal(sanitizeVarName("My Remote!"), "My_Remote_");
});

test("template: garbage input never throws and malformed events are skipped", () => {
  for (const bad of [undefined, null, "nope", 42, true, {}, { length: 2 }]) {
    assert.deepEqual(buildRemoteTemplates(bad), []);
  }

  const hostile: Record<string, unknown> = { method: "FireServer", t: 1 };
  Object.defineProperty(hostile, "remote", {
    get() {
      throw new Error("boom");
    },
  });

  const out = buildRemoteTemplates([
    null,
    1,
    "x",
    [],
    {},
    hostile,
    { remote: 5, method: "FireServer" },
    { remote: "R", method: null },
    { remote: "   ", method: "FireServer" },
    { remote: "R", method: "FireServer", t: NaN, args: [1] },
    { remote: "R", method: "FireServer", t: Infinity, args: [2] },
    { remote: "R", method: "FireServer", t: 10, args: [3] },
    { remote: "R", method: "FireServer", t: "20", args: [4] },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].remote, "R");
  assert.equal(out[0].count, 4);
  assert.equal(out[0].lastSeenMs, 10);
  assert.deepEqual(out[0].args, [3]);
  assert.equal(out[0].argsLuau, "3");
});

test("findTemplate: case-insensitive substring, exact remote beats earlier substring, none", () => {
  const templates = buildRemoteTemplates([
    { t: 1, remote: "ReplicatedStorage.Remove.Buy", method: "FireServer", args: [] },
    { t: 1, remote: "ReplicatedStorage.BuyItem", method: "FireServer", args: [] },
    { t: 1, remote: "Workspace.MyBuyShop", method: "FireServer", args: [] },
  ]);
  // Sorted template order: BuyItem, Remove.Buy, MyBuyShop.
  assert.equal(findTemplate(templates, "buy")?.remote, "ReplicatedStorage.BuyItem");
  assert.equal(findTemplate(templates, "BUYITEM")?.remote, "ReplicatedStorage.BuyItem");
  assert.equal(
    findTemplate(templates, "replicatedstorage.remove.buy")?.remote,
    "ReplicatedStorage.Remove.Buy",
  );
  assert.equal(findTemplate(templates, "remove")?.remote, "ReplicatedStorage.Remove.Buy");
  assert.equal(findTemplate(templates, "buyshop")?.remote, "Workspace.MyBuyShop");
  assert.equal(findTemplate(templates, "sell"), undefined);
  assert.equal(findTemplate(templates, ""), undefined);
  assert.equal(findTemplate(templates, "   "), undefined);
  assert.equal(findTemplate(templates, null as unknown as string), undefined);
  assert.equal(findTemplate(null as unknown as typeof templates, "buy"), undefined);

  // Exact remote match wins even when a substring match appears earlier.
  const reversedOrder = [
    { ...templates[0], remote: "ReplicatedStorage.BuyItem" },
    { ...templates[1], remote: "ReplicatedStorage.Buy" },
  ];
  assert.equal(
    findTemplate(reversedOrder, "ReplicatedStorage.Buy")?.remote,
    "ReplicatedStorage.Buy",
  );
  assert.equal(findTemplate(reversedOrder, "ReplicatedStorage.Bu")?.remote, "ReplicatedStorage.BuyItem");

  // Runtime junk entries are skipped rather than throwing.
  const withJunk = [
    null as unknown as (typeof templates)[number],
    { remote: 42 } as unknown as (typeof templates)[number],
    {},
    ...templates,
  ];
  assert.equal(findTemplate(withJunk, "buyshop")?.remote, "Workspace.MyBuyShop");
});
