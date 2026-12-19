// Compact shaping transforms: token-economy tree/profile digests.
// Run: npm run build && node --experimental-strip-types --test test/compact-shaping.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  compactTree,
  expandCompact,
  compactProfile,
  compactList,
} from "../dist/analyze/compact.js";
import { renderTree } from "../dist/analyze/treeRender.js";

// Real treeRender node shape (path/attributes/tags are tolerated by renderer).
const fixture = {
  name: "game",
  class: "DataModel",
  path: "game",
  children: [
    {
      name: "Workspace",
      class: "Workspace",
      path: "game.Workspace",
      children: [
        {
          name: "Map",
          class: "Folder",
          path: "game.Workspace.Map",
          attributes: { ExperienceScale: 1, Material: "Neon" },
          tags: ["map"],
          children: [
            { name: "Floor", class: "Part", path: "game.Workspace.Map.Floor" },
            { name: "Main", class: "Script", path: "game.Workspace.Map.Main" },
          ],
        },
        { name: "Deep", class: "Folder", path: "game.Workspace.Deep", childCount: 5 },
      ],
    },
    { name: "Players", class: "Players", path: "game.Players", children: [] },
  ],
};

function readableShape(raw: any): any {
  const out: any = {
    name: typeof raw.name === "string" ? raw.name : "",
    children: Array.isArray(raw.children) ? raw.children.map(readableShape) : [],
  };
  if (typeof raw.class === "string" && raw.class.length > 0) out.className = raw.class;
  return out;
}

test("treeRender accepts the fixture (real node shape)", () => {
  const r = renderTree(fixture, { maxDepth: 3 });
  assert.equal(r.stats.totalNodesSeen, 7);
  assert.equal(r.stats.errors.length, 0);
});

test("compactTree: short keys, no path/attrs, strictly smaller JSON", () => {
  const compact = compactTree(fixture);
  assert.equal(compact.format, "compact-v1");
  assert.equal(compact.nodeCount, 7);
  assert.deepEqual(compact.classHistogram, {
    DataModel: 1,
    Workspace: 1,
    Folder: 2,
    Part: 1,
    Script: 1,
    Players: 1,
  });
  const text = JSON.stringify(compact);
  assert.ok(text.length < JSON.stringify(fixture).length, `${text.length} vs ${JSON.stringify(fixture).length}`);
  assert.ok(!text.includes("path"));
  assert.ok(!text.includes("attributes"));
  assert.equal(compact.root.n, "game");
  assert.equal(compact.root.c, "DataModel");
  assert.equal(compact.root.kids?.[0]?.n, "Workspace");
  assert.equal(compact.root.kids?.[1]?.n, "Players");
  assert.equal("kids" in compact.root.kids![1], false); // empty kids omitted
  assert.equal("path" in compact.root, false);
});

test("expandCompact round-trips names/classes/order; accepts bare node", () => {
  const compact = compactTree(fixture);
  assert.deepEqual(expandCompact(compact), readableShape(fixture));
  assert.deepEqual(expandCompact(compact.root), readableShape(fixture));
  assert.deepEqual(expandCompact(compact.root.kids), { name: "", children: [] });
});

test("garbage tree/profile inputs never throw and yield safe empty shapes", () => {
  const garbage = [null, undefined, [], {}, 42, "x", { children: "x" }, { name: 5, class: 3, children: [null, 42] }];
  for (const g of garbage) {
    const c = compactTree(g);
    assert.equal(c.format, "compact-v1");
    assert.equal(typeof c.root.n, "string");
    assert.ok(c.nodeCount >= 0);
    assert.deepEqual(c.classHistogram, {});
    assert.equal(expandCompact(g).name, "");
    assert.deepEqual(expandCompact(g).children, []);
  }
  const cyclic: any = { name: "a", class: "Folder" };
  cyclic.children = [cyclic];
  assert.equal(compactTree(cyclic).nodeCount, 1);
  assert.deepEqual(compactProfile(null), { counts: { scripts: 0, remotes: 0, urls: 0, constants: 0 } });
  assert.deepEqual(compactProfile([]).counts, { scripts: 0, remotes: 0, urls: 0, constants: 0 });
  assert.deepEqual(compactProfile({ inventories: null, counts: "x" }).counts, compactProfile({}).counts);
  assert.equal("topRemotes" in compactProfile({}), false);
});

test("compactProfile: counts-only digest + summarized input tolerance", () => {
  const profile = {
    schemaVersion: 1,
    placeId: "123",
    updatedAt: "2026-01-01T00:00:00.000Z",
    meta: { placeName: "My Place" },
    inventories: {
      scripts: ["a", "b"],
      remotes: ["Fire", "Bind", "Ping"],
      urls: ["https://example.com"],
      services: [], tags: [], gui: [], modules: [],
      constants: { strings: ["s1", "s2", "s3"], numbers: [1, 2] },
    },
    truncated: false,
    truncatedKinds: [],
  };
  assert.deepEqual(compactProfile(profile), {
    placeId: "123",
    name: "My Place",
    counts: { scripts: 2, remotes: 3, urls: 1, constants: 5 },
    topRemotes: ["Fire", "Bind", "Ping"],
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  assert.deepEqual(
    compactProfile({ placeId: "9", updatedAt: "t", counts: { scripts: 2, remotes: 1, urls: 0, constants: 7 } }),
    { placeId: "9", updatedAt: "t", counts: { scripts: 2, remotes: 1, urls: 0, constants: 7 } },
  );
});

test("compactList: guarded per-item mapping", () => {
  assert.deepEqual(compactList([1, 2, 3], (x) => (x as number) * 2), [2, 4, 6]);
  assert.deepEqual(compactList([1, 2, 3], (x) => {
    if (x === 2) throw new Error("bad item");
    return x;
  }), [1, null, 3]);
  assert.deepEqual(compactList([1, 2]), [1, 2]);
  assert.deepEqual(compactList(null as unknown as unknown[]), []);
});
