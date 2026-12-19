// Tests for findDeadRemotes in dist/analyze/deadRemotes.js.
// Run: npm.cmd run build && node --experimental-strip-types --test test/dead-remotes.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { findDeadRemotes, remoteLastName } from "../dist/analyze/deadRemotes.js";

test("dead: referenced alive, seen alive, dead carries both reasons", () => {
  const r = findDeadRemotes({
    profileRemotes: [
      "ReplicatedStorage.Remotes.BuyItem",
      "ReplicatedStorage.Remotes.Click",
      "ReplicatedStorage.Remotes.Ghost",
      "Remotes/Old",
    ],
    referencedNames: ["BuyItem", "OtherThing"],
    shadowSeenNames: ["Click"],
  });
  assert.deepEqual(r.summary, {
    total: 4,
    dead: 2,
    referenced: 1,
    seenInTraffic: 1,
    trafficChecked: true,
  });
  assert.deepEqual(r.dead, [
    { name: "Ghost", reasons: ["never referenced in harvested corpus", "never seen in shadow traffic"] },
    { name: "Old", reasons: ["never referenced in harvested corpus", "never seen in shadow traffic"] },
  ]);
});

test("dead: without shadow input only the corpus reason is reported", () => {
  const r = findDeadRemotes({
    profileRemotes: ["ReplicatedStorage.Remotes.BuyItem", "ReplicatedStorage.Remotes.Ghost"],
    referencedNames: ["BuyItem"],
  });
  assert.equal(r.summary.trafficChecked, false);
  assert.equal(r.summary.seenInTraffic, 0);
  assert.deepEqual(r.dead, [
    { name: "Ghost", reasons: ["never referenced in harvested corpus"] },
  ]);
});

test("dead: empty shadow list is still a checked run", () => {
  const r = findDeadRemotes({
    profileRemotes: ["Remotes.Buy"],
    referencedNames: [],
    shadowSeenNames: [],
  });
  assert.equal(r.summary.trafficChecked, true);
  assert.equal(r.summary.seenInTraffic, 0);
  assert.deepEqual(r.dead, [
    { name: "Buy", reasons: ["never referenced in harvested corpus", "never seen in shadow traffic"] },
  ]);
});

test("dead: case-insensitive fallback counts as a match, case-sensitive dedupe keeps variants", () => {
  const r = findDeadRemotes({
    profileRemotes: ["Buy", "buy", "Click"],
    referencedNames: ["BUY"],
    shadowSeenNames: ["click"],
  });
  assert.equal(r.summary.total, 3);
  assert.equal(r.summary.dead, 0);
  assert.equal(r.summary.referenced, 2);
  assert.equal(r.summary.seenInTraffic, 1);
  assert.deepEqual(r.dead, []);
});

test("dead: exact match wins and path names normalise to the last segment", () => {
  assert.equal(remoteLastName("ReplicatedStorage.Remotes.BuyItem"), "BuyItem");
  assert.equal(remoteLastName("Remotes/BuyItem"), "BuyItem");
  assert.equal(remoteLastName("Remotes\\BuyItem"), "BuyItem");
  assert.equal(remoteLastName("Remotes.BuyItem."), "BuyItem");
  assert.equal(remoteLastName("BuyItem"), "BuyItem");
  assert.equal(remoteLastName(""), "");

  const r = findDeadRemotes({
    profileRemotes: ["ReplicatedStorage.Remotes.Buy", "Remotes/Click", "Remotes\\Old", "Buy", "  "],
    referencedNames: ["Buy"],
    shadowSeenNames: ["Click", "Old"],
  });
  assert.equal(r.summary.total, 3);
  assert.equal(r.summary.dead, 0);
  assert.equal(r.summary.referenced, 1);
  assert.equal(r.summary.seenInTraffic, 2);
});

test("dead: duplicate profile names are deduped case-sensitively", () => {
  const dup = findDeadRemotes({
    profileRemotes: ["Remotes.Buy", "Remotes.Buy", "Buy"],
    referencedNames: [],
    shadowSeenNames: [],
  });
  assert.equal(dup.summary.total, 1);
  assert.equal(dup.dead.length, 1);

  const variants = findDeadRemotes({
    profileRemotes: ["Buy", "buy"],
    referencedNames: [],
    shadowSeenNames: [],
  });
  assert.equal(variants.summary.total, 2);
  assert.deepEqual(variants.dead.map((d) => d.name), ["Buy", "buy"]);
});

test("dead: garbage input never throws and returns an empty summary", () => {
  for (const bad of [undefined, null, "nope", 42, {}, { profileRemotes: "not-an-array" }, []]) {
    const r = findDeadRemotes(bad as never);
    assert.deepEqual(r.dead, []);
    assert.deepEqual(r.summary, {
      total: 0,
      dead: 0,
      referenced: 0,
      seenInTraffic: 0,
      trafficChecked: false,
    });
  }
});

test("dead: non-string list entries are ignored", () => {
  const r = findDeadRemotes({
    profileRemotes: [1, null, "Remotes.Buy", { name: "Ghost" }],
    referencedNames: [42, "Buy"],
    shadowSeenNames: [true, "Buy"],
  });
  assert.equal(r.summary.total, 1);
  assert.equal(r.summary.dead, 0);
  assert.equal(r.summary.referenced, 1);
  assert.equal(r.summary.seenInTraffic, 1);
});

test("dead: dead list is sorted by name", () => {
  const r = findDeadRemotes({
    profileRemotes: ["Zeta", "Alpha", "Remotes.Middle"],
    referencedNames: [],
    shadowSeenNames: [],
  });
  assert.deepEqual(r.dead.map((d) => d.name), ["Alpha", "Middle", "Zeta"]);
});
