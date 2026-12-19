// Tests for the curated Roblox API catalog (src/analyze/apiCatalog.ts).
// Run: npm.cmd run build && node --experimental-strip-types --test test/api-catalog.test.ts
// Imports ../dist/... per repo pattern, so `npm run build` must have emitted
// dist/analyze/apiCatalog.js first.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  API_CATALOG,
  listClasses,
  lookupClass,
  lookupMember,
  searchApi,
} from "../dist/analyze/apiCatalog.js";

const REQUIRED_CLASSES = [
  "Instance", "Player", "Humanoid", "BasePart", "Model", "Workspace", "Players",
  "ReplicatedStorage", "StarterGui", "StarterPlayer", "Lighting", "TweenService",
  "RunService", "UserInputService", "HttpService", "MarketplaceService",
  "TeleportService", "PathfindingService", "Debris", "SoundService", "TextService",
  "CollectionService", "ScreenGui", "TextLabel", "TextButton", "ImageLabel", "Frame",
  "ScrollingFrame", "RemoteEvent", "RemoteFunction", "BindableEvent",
  "BindableFunction", "Tool", "Animation", "AnimationTrack", "Sound",
  "ParticleEmitter", "Attachment", "ClickDetector", "ProximityPrompt", "CFrame",
  "Vector3", "UDim2", "Color3", "Enum",
];

test("TweenService Create is a method whose signature mentions Tween", () => {
  const create = lookupMember("TweenService", "Create");
  assert.ok(create);
  assert.equal(create.kind, "method");
  assert.ok(create.signature?.includes("Tween"), `signature: ${create.signature}`);
});

test("RemoteEvent FireServer is a method; OnClientEvent is an event", () => {
  const fire = lookupMember("RemoteEvent", "FireServer");
  assert.ok(fire);
  assert.equal(fire.kind, "method");
  const onClient = lookupMember("RemoteEvent", "OnClientEvent");
  assert.ok(onClient);
  assert.equal(onClient.kind, "event");
});

test("Humanoid Health is a property; Died is an event", () => {
  const health = lookupMember("Humanoid", "Health");
  assert.ok(health);
  assert.equal(health.kind, "property");
  const died = lookupMember("Humanoid", "Died");
  assert.ok(died);
  assert.equal(died.kind, "event");
});

test("lookupClass is case-insensitive", () => {
  assert.equal(lookupClass("humanoid")?.className, "Humanoid");
  assert.equal(lookupClass("HUMANOID")?.className, "Humanoid");
  assert.equal(lookupClass("Humanoid")?.className, "Humanoid");
  // Member lookup is case-insensitive on both arguments too.
  assert.equal(lookupMember("HUMANOID", "health")?.member, "Health");
});

test("unknown class and unknown member return undefined", () => {
  assert.equal(lookupClass("NoSuchClass"), undefined);
  assert.equal(lookupClass(""), undefined);
  assert.equal(lookupMember("Humanoid", "NoSuchMember"), undefined);
  assert.equal(lookupMember("NoSuchClass", "Health"), undefined);
});

test("searchApi('tween') hits TweenService, exact member ranked first", () => {
  const hits = searchApi("tween");
  assert.ok(hits.length > 0);
  assert.ok(hits.some((h) => h.className === "TweenService"), JSON.stringify(hits));
  // Exact-member search ranks that member first.
  const exact = searchApi("FireServer");
  assert.equal(exact[0]?.member, "FireServer");
  assert.equal(exact[0]?.className, "RemoteEvent");
  // Limit is honoured.
  assert.ok(searchApi("a", 3).length <= 3);
  assert.deepEqual(searchApi(""), []);
  assert.deepEqual(searchApi("zzz-no-such-thing-zzz"), []);
});

test("dataset sanity: >=30 classes, >=250 members, unique pairs, valid kinds", () => {
  assert.ok(API_CATALOG.length >= 30, `classes: ${API_CATALOG.length}`);
  for (const required of REQUIRED_CLASSES) {
    assert.ok(lookupClass(required), `missing required class ${required}`);
  }

  const validKinds = new Set(["method", "event", "property"]);
  const seen = new Set<string>();
  let total = 0;
  for (const entry of API_CATALOG) {
    assert.ok(entry.className.trim().length > 0, "className non-empty");
    assert.ok(!seen.has(`class:${entry.className}`), `duplicate class ${entry.className}`);
    seen.add(`class:${entry.className}`);
    for (const m of entry.members) {
      total++;
      assert.ok(m.member.trim().length > 0, `${entry.className} has empty member name`);
      assert.ok(validKinds.has(m.kind), `${entry.className}.${m.member} kind ${m.kind}`);
      const key = `${entry.className}.${m.member}`;
      assert.ok(!seen.has(key), `duplicate class+member ${key}`);
      seen.add(key);
      if (m.signature !== undefined) assert.ok(m.signature.trim().length > 0, `${key} signature`);
      if (m.summary !== undefined) assert.ok(m.summary.trim().length > 0, `${key} summary`);
    }
  }
  assert.ok(total >= 250, `members: ${total}`);
});

// Instance is the root of the hierarchy: its members are valid on every
// non-datatype receiver, and apiGuard whitelists them globally. An incomplete
// Instance entry is therefore what produced the "Unknown receiver:
// 'GetAttributes' looks like 'GetAttribute'" false positive, so completeness
// of this one class is asserted member-by-member.
const INSTANCE_METHODS = [
  "GetFullName", "FindFirstChild", "FindFirstChildOfClass", "FindFirstChildWhichIsA",
  "FindFirstDescendant", "QueryDescendants",
  "FindFirstAncestor", "FindFirstAncestorOfClass", "FindFirstAncestorWhichIsA",
  "WaitForChild", "GetChildren", "GetDescendants", "IsA", "IsDescendantOf",
  "IsAncestorOf", "Destroy", "Clone", "ClearAllChildren",
  "GetAttribute", "GetAttributes", "SetAttribute", "SetAttributes",
  "GetAttributeChangedSignal", "GetPropertyChangedSignal",
  "AddTag", "RemoveTag", "HasTag", "GetTags",
  "GetPivot", "PivotTo",
];
const INSTANCE_PROPERTIES = ["Name", "Parent", "ClassName", "Archivable"];
const INSTANCE_EVENTS = [
  "AncestryChanged", "AttributeChanged", "Changed", "ChildAdded", "ChildRemoved",
  "DescendantAdded", "DescendantRemoving", "Destroying",
];

test("Instance catalogues the complete core member surface", () => {
  for (const name of INSTANCE_METHODS) {
    const m = lookupMember("Instance", name);
    assert.ok(m, `Instance.${name} missing`);
    assert.equal(m.kind, "method", `Instance.${name} kind`);
  }
  for (const name of INSTANCE_PROPERTIES) {
    const m = lookupMember("Instance", name);
    assert.ok(m, `Instance.${name} missing`);
    assert.equal(m.kind, "property", `Instance.${name} kind`);
  }
  for (const name of INSTANCE_EVENTS) {
    const m = lookupMember("Instance", name);
    assert.ok(m, `Instance.${name} missing`);
    assert.equal(m.kind, "event", `Instance.${name} kind`);
  }
});

test("non-existent Instance API from research stays out of the catalog", () => {
  // research/explorer-props.md: GetDescendantsOfClass is absent from the docs
  // and the 978-class API dump - cataloguing it would hide a real bug.
  assert.equal(lookupMember("Instance", "GetDescendantsOfClass"), undefined);
  assert.equal(searchApi("GetDescendantsOfClass").some((h) => h.member === "GetDescendantsOfClass"), false);
});

test("GetAttributes and SetAttributes are methods, lookup is case-insensitive", () => {
  const get = lookupMember("Instance", "getattributes");
  assert.ok(get);
  assert.equal(get.member, "GetAttributes");
  assert.equal(get.kind, "method");
  assert.ok(get.signature?.includes("GetAttributes"), `signature: ${get.signature}`);
  assert.ok(get.summary && get.summary.trim().length > 0);
  const set = lookupMember("INSTANCE", "SETATTRIBUTES");
  assert.ok(set);
  assert.equal(set.member, "SetAttributes");
  assert.equal(set.kind, "method");
  assert.ok(set.signature?.includes("SetAttributes"), `signature: ${set.signature}`);
});

test("searchApi('GetAttributes') ranks Instance.GetAttributes first", () => {
  const hits = searchApi("GetAttributes");
  assert.ok(hits.length > 0);
  assert.equal(hits[0]?.className, "Instance");
  assert.equal(hits[0]?.member, "GetAttributes");
});

test("listClasses is sorted and covers the catalog", () => {
  const names = listClasses();
  const sorted = [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual(names, sorted);
  assert.equal(names.length, API_CATALOG.length);
  for (const required of REQUIRED_CLASSES) assert.ok(names.includes(required));
});
