// Tests for the catalog-aware API typo guard (src/analyze/apiGuard.ts).
// Run: npm.cmd run build && node --experimental-strip-types --test test/api-guard.test.ts
// Imports ../dist/... per repo pattern, so `npm run build` must have emitted
// dist/analyze/apiGuard.js first.
import { test } from "node:test";
import assert from "node:assert/strict";
import { guardApiUsage } from "../dist/analyze/apiGuard.js";

test("TweenService:Creat( warns with suggestion Create", () => {
  const w = guardApiUsage(`local tweenService = game:GetService("TweenService")\ntweenService:Creat(part, info, {})`);
  assert.equal(w.length, 1);
  assert.equal(w[0]?.name, "Creat");
  assert.equal(w[0]?.receiverClass, "TweenService");
  assert.equal(w[0]?.suggestion, "Create");
  assert.equal(w[0]?.line, 2);
});

test("valid game.Players.LocalPlayer and GetPlayers() are silent", () => {
  assert.deepEqual(guardApiUsage(`local p = game.Players.LocalPlayer`), []);
  assert.deepEqual(guardApiUsage(`game.Players:GetPlayers()`), []);
  assert.deepEqual(guardApiUsage(`local ts = game:GetService("TweenService")\nts:Create(part, info, {})`), []);
});

test("local var shadowing is silent", () => {
  // A local named exactly like the typo on an unknown receiver.
  assert.deepEqual(guardApiUsage(`local Creat = function() end\nfoo:Creat()`), []);
  // A table literal shadowing a class-suffixed var name.
  assert.deepEqual(guardApiUsage(`local humanoid = {}\nhumanoid:TakeDamag(5)`), []);
});

test("Humanoid:TakeDamag warns with suggestion TakeDamage", () => {
  const w = guardApiUsage(`humanoid:TakeDamag(5)`);
  assert.equal(w.length, 1);
  assert.equal(w[0]?.name, "TakeDamag");
  assert.equal(w[0]?.receiverClass, "Humanoid");
  assert.equal(w[0]?.suggestion, "TakeDamage");
});

test("unknown receiver with a non-typo name does not warn", () => {
  assert.deepEqual(guardApiUsage(`foo:randomMethod()`), []);
  assert.deepEqual(guardApiUsage(`obj:SomeCustomCall()`), []);
});

test("unknown receiver at edit distance 1 from a catalog member warns", () => {
  const w = guardApiUsage(`foo:TakDamage(5)`);
  assert.equal(w.length, 1);
  assert.equal(w[0]?.name, "TakDamage");
  assert.equal(w[0]?.suggestion, "TakeDamage");
  assert.equal(w[0]?.receiverClass, undefined);
});

test("GetService-tracked var (renamed) typo warns", () => {
  const w = guardApiUsage(`local ts = game:GetService("TweenService")\nts:Creat(part, info, {})`);
  assert.equal(w.length, 1);
  assert.equal(w[0]?.receiverClass, "TweenService");
  assert.equal(w[0]?.suggestion, "Create");
});

test("member that exists on another class suggests that class", () => {
  const w = guardApiUsage(`local tweenService = game:GetService("TweenService")\ntweenService:TakeDamage(5)`);
  assert.equal(w.length, 1);
  assert.equal(w[0]?.receiverClass, "TweenService");
  assert.ok(w[0]?.suggestion?.includes("exists on Humanoid"), w[0]?.suggestion);
});

test("Instance.new tracked var: property typo warns, valid property silent", () => {
  const bad = guardApiUsage(`local label = Instance.new("TextLabel")\nlabel.Textt = "hi"`);
  assert.equal(bad.length, 1);
  assert.equal(bad[0]?.receiverClass, "TextLabel");
  assert.equal(bad[0]?.suggestion, "Text");
  assert.deepEqual(guardApiUsage(`local label = Instance.new("TextLabel")\nlabel.Text = "hi"`), []);
});

test("literal game service typo warns via levenshtein", () => {
  const w = guardApiUsage(`game.Workspace:Raycats(origin, dir)`);
  assert.equal(w.length, 1);
  assert.equal(w[0]?.receiverClass, "Workspace");
  assert.equal(w[0]?.suggestion, "Raycast");
});

test("comments and strings are masked (fake calls do not warn)", () => {
  const code = [
    `-- tweenService:Creat(x)`,
    `local s = "tweenService:Creat(x)"`,
    `local t = [[ humanoid:TakeDamag(1) ]]`,
    `--[==[ tweenService:Creat(y) ]==]`,
    `local u = 'humanoid:TakeDamag(2)'`,
  ].join("\n");
  assert.deepEqual(guardApiUsage(code), []);
});

test("constructors and GetService never warn", () => {
  assert.deepEqual(guardApiUsage(`local p = Instance.new("Part")`), []);
  assert.deepEqual(guardApiUsage(`local v = Vector3.new(1, 2, 3)`), []);
  assert.deepEqual(guardApiUsage(`local p2 = game:GetService("Players")`), []);
});

test("warnings are capped at 20 and deduped by (line, name)", () => {
  const lines: string[] = [];
  for (let i = 0; i < 30; i++) lines.push(`tweenService:Creat(x)`);
  const w = guardApiUsage(lines.join("\n"));
  assert.equal(w.length, 20);
  const dup = guardApiUsage(`tweenService:Creat(x) tweenService:Creat(y)`);
  assert.equal(dup.length, 1);
});

test("garbage inputs yield [] and never throw", () => {
  for (const bad of [null, undefined, 42, {}, [], "", true]) {
    assert.deepEqual(guardApiUsage(bad), []);
  }
  assert.doesNotThrow(() => guardApiUsage(`local s = "unterminated tweenService:Creat(`));
  assert.doesNotThrow(() => guardApiUsage(`--[[ unterminated tweenService:Creat(`));
  assert.doesNotThrow(() => guardApiUsage(`::::....((((`));
  assert.deepEqual(guardApiUsage(`::::....((((`), []);
});

// --- Regression: Instance attribute members -------------------------------
// Instance:GetAttributes() used to be reported as "Unknown receiver:
// 'GetAttributes' looks like 'GetAttribute'" because the catalog knew only the
// singular GetAttribute/SetAttribute pair. Valid Instance API must stay silent;
// only genuinely unknown members may warn.

test("Instance:GetAttributes() is a known member and stays silent", () => {
  assert.deepEqual(guardApiUsage(`Instance:GetAttributes()`), []);
  assert.deepEqual(guardApiUsage(`Instance:SetAttributes({ Coins = 1 })`), []);
});

test("GetAttributes on a tracked Instance.new var stays silent", () => {
  // Part is not itself catalogued, so the receiver resolves to "unknown"; the
  // member must still be recognised as real Instance API.
  const code = [
    `local part = Instance.new("Part")`,
    `local attrs = part:GetAttributes()`,
    `part:SetAttributes({ Coins = 5 })`,
    `part:SetAttribute("Coins", 6)`,
    `local value = part:GetAttribute("Coins")`,
    `part:GetAttributeChangedSignal("Coins"):Connect(function() print(value) end)`,
  ].join("\n");
  assert.deepEqual(guardApiUsage(code), []);
});

test("nearby Instance members and lookalikes are all silent", () => {
  const code = [
    `local p = Instance.new("Part")`,
    `p:FindFirstChild("A")`,
    `p:FindFirstChildOfClass("Part")`,
    `p:FindFirstChildWhichIsA("BasePart")`,
    `p:FindFirstDescendant("A")`,
    `p:QueryDescendants("Part")`,
    `p:FindFirstAncestor("Model")`,
    `p:FindFirstAncestorOfClass("Model")`,
    `p:FindFirstAncestorWhichIsA("Model")`,
    `p:WaitForChild("B")`,
    `p:GetChildren()`,
    `p:GetDescendants()`,
    `p:GetFullName()`,
    `p:IsA("BasePart")`,
    `p:IsDescendantOf(game)`,
    `p:IsAncestorOf(game)`,
    `p:GetTags()`,
    `p:AddTag("Loot")`,
    `p:RemoveTag("Loot")`,
    `p:HasTag("Loot")`,
    `p:ClearAllChildren()`,
    `p:GetPropertyChangedSignal("Name")`,
    `p:GetPivot()`,
    `p:PivotTo(CFrame.new())`,
    `p.Archivable = false`,
    `p.AttributeChanged:Connect(function(name) print(name) end)`,
    `p.Destroying:Connect(function() end)`,
    `p:Clone()`,
    `p:Destroy()`,
  ].join("\n");
  assert.deepEqual(guardApiUsage(code), []);
});

test("genuinely invalid members next to GetAttributes still warn", () => {
  // Unknown receiver (uncatalogued class): distance-1 typo still reported.
  const unknown = guardApiUsage(`local p = Instance.new("Part")\np:GetAttributs()`);
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0]?.name, "GetAttributs");
  assert.equal(unknown[0]?.suggestion, "GetAttribute");

  // Resolved receiver: the plural typo is not swallowed by the new members.
  const resolved = guardApiUsage(`Instance:GetAttributess()`);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0]?.name, "GetAttributess");
  assert.equal(resolved[0]?.receiverClass, "Instance");
  assert.equal(resolved[0]?.suggestion, "GetAttributes");

  // And a plain typo on the same receiver class still warns, nearest match wins.
  const plain = guardApiUsage(`Instance:GetAtributes()`);
  assert.equal(plain.length, 1);
  assert.equal(plain[0]?.suggestion, "GetAttributes"); // edit distance 1; GetAttribute is 2

  const singular = guardApiUsage(`Instance:GetAttribte()`);
  assert.equal(singular.length, 1);
  assert.equal(singular[0]?.suggestion, "GetAttribute");

  // A truly unrelated member name is not forced into a suggestion.
  assert.deepEqual(guardApiUsage(`Instance:FireAllClients()`).map((w) => w.name), ["FireAllClients"]);
});

