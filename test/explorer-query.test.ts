// Explorer query engine tests. Pure TS, fixtures are plain objects.
// Run: npm run build && node --experimental-strip-types --test test/explorer-query.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ExplorerQueryError,
  byService,
  flattenTree,
  groupCounts,
  groupCountsByService,
  queryExplorer,
} from "../dist/analyze/explorerQuery.js";

const tree = {
  name: "game",
  class: "DataModel",
  path: "game",
  children: [
    {
      name: "Workspace",
      class: "Workspace",
      path: "game.Workspace",
      tags: ["world"],
      children: [
        {
          name: "Map",
          class: "Folder",
          path: "game.Workspace.Map",
          attributes: { Biome: "Forest", Tier: 2 },
          tags: ["world", "zone"],
          properties: {
            Size: { x: 4, y: 2 },
            Label: "spawn",
          },
          children: [
            {
              name: "Floor",
              class: "Part",
              path: "game.Workspace.Map.Floor",
              properties: { Anchored: true, Color: { r: 1, g: 0, b: 0 } },
            },
            {
              name: "Main",
              class: "Script",
              path: "game.Workspace.Map.Main",
              attributes: { Author: "ada" },
              properties: { Enabled: true },
            },
            {
              name: "Door",
              class: "Part",
              path: "game.Workspace.Map.Door",
              properties: { Anchored: false, Label: "door-a" },
            },
            {
              name: "Door",
              class: "Part",
              path: "game.Workspace.Map.Door[2]",
              properties: { Anchored: true, Label: "door-b" },
            },
          ],
        },
        { name: "Deep", class: "Folder", path: "game.Workspace.Deep", childCount: 5 },
      ],
    },
    {
      name: "ReplicatedStorage",
      class: "ReplicatedStorage",
      path: "game.ReplicatedStorage",
      children: [
        {
          name: "Remotes",
          class: "Folder",
          path: "game.ReplicatedStorage.Remotes",
          children: [
            {
              name: "Buy",
              class: "RemoteEvent",
              path: "game.ReplicatedStorage.Remotes.Buy",
              attributes: { Cooldown: 0.5 },
              tags: ["remote"],
            },
            {
              name: "Admin Panel",
              class: "TextLabel",
              path: "game.ReplicatedStorage.Remotes.Admin Panel",
              attributes: { Visible: true },
              tags: ["remote", "ui"],
            },
          ],
        },
      ],
    },
    {
      name: "Players",
      class: "Players",
      path: "game.Players",
      children: [],
      properties: { MaxPlayers: 12 },
    },
  ],
};

const paths = (items: { path: string }[]): string[] => items.map((i) => i.path);

// ---------------------------------------------------------------- flatten
test("flattenTree: preorder entries with depth and childCount", () => {
  const flat = flattenTree(tree);
  assert.equal(flat.length, 13);
  assert.deepEqual(flat[0], {
    name: "game",
    className: "DataModel",
    path: "game",
    depth: 0,
    childCount: 3,
  });
  const map = flat.find((e) => e.path === "game.Workspace.Map")!;
  assert.equal(map.depth, 2);
  assert.equal(map.childCount, 4);
  assert.deepEqual(map.attributes, { Biome: "Forest", Tier: 2 });
  assert.deepEqual(map.tags, ["world", "zone"]);
  assert.deepEqual(map.properties, { Size: { x: 4, y: 2 }, Label: "spawn" });
  // Loader depth-cut node: childCount present, no children array.
  const deep = flat.find((e) => e.path === "game.Workspace.Deep")!;
  assert.equal(deep.childCount, 5);
  assert.equal(deep.attributes, undefined);
  assert.equal(deep.tags, undefined);
  assert.equal(deep.properties, undefined);
});

test("flattenTree: malformed nodes tolerated, paths derived", () => {
  const bad = {
    name: "game",
    class: "DataModel",
    children: [
      { class: "Folder", children: [{ name: "Kid", class: "Part" }] },
      { name: "NoClass" },
      { name: "BadKids", class: "Folder", children: "nope" },
      null,
      42,
    ],
  };
  const flat = flattenTree(bad);
  // Root + unnamed Folder + Kid + NoClass + BadKids; null/42 skipped.
  assert.equal(flat.length, 5);
  assert.equal(flat[1]!.name, "");
  assert.equal(flat[1]!.path, "game"); // empty name derives to parent path
  assert.equal(flat[2]!.path, "game.Kid");
  assert.equal(flat[3]!.className, "");
  assert.equal(flat[4]!.childCount, 0);
  assert.deepEqual(flattenTree(null), []);
  assert.deepEqual(flattenTree(undefined), []);
  assert.deepEqual(queryExplorer(null, {}), { items: [], total: 0, truncated: false });
});

// ---------------------------------------------------------------- filters
test("text: case-insensitive substring on name, class, and path", () => {
  assert.deepEqual(paths(queryExplorer(tree, { text: "FLOOR" }).items), [
    "game.Workspace.Map.Floor",
  ]);
  assert.deepEqual(paths(queryExplorer(tree, { text: "remoteevent" }).items), [
    "game.ReplicatedStorage.Remotes.Buy",
  ]);
  assert.deepEqual(paths(queryExplorer(tree, { text: "workspace.map" }).items), [
    "game.Workspace.Map",
    "game.Workspace.Map.Door",
    "game.Workspace.Map.Door[2]",
    "game.Workspace.Map.Floor",
    "game.Workspace.Map.Main",
  ]);
});

test("classes: exact class set (empty set matches nothing)", () => {
  const r = queryExplorer(tree, { classes: ["Part", "Script"] });
  assert.deepEqual(paths(r.items), [
    "game.Workspace.Map.Door",
    "game.Workspace.Map.Door[2]",
    "game.Workspace.Map.Floor",
    "game.Workspace.Map.Main",
  ]);
  assert.equal(queryExplorer(tree, { classes: [] }).total, 0);
  assert.equal(queryExplorer(tree, { classes: ["part"] }).total, 0);
});

test("pathPrefix: literal dotted prefix", () => {
  const r = queryExplorer(tree, { pathPrefix: "game.Workspace.Map" });
  assert.equal(r.total, 5);
  assert.ok(paths(r.items).includes("game.Workspace.Map"));
  assert.equal(queryExplorer(tree, { pathPrefix: "game.Workspace2" }).total, 0);
});

test("tag and attribute filters (presence and value)", () => {
  assert.deepEqual(paths(queryExplorer(tree, { tag: "remote" }).items), [
    "game.ReplicatedStorage.Remotes.Admin Panel",
    "game.ReplicatedStorage.Remotes.Buy",
  ]);
  // Attribute presence only.
  assert.deepEqual(paths(queryExplorer(tree, { attribute: { name: "Author" } }).items), [
    "game.Workspace.Map.Main",
  ]);
  // Attribute with deep-equal value.
  assert.deepEqual(
    paths(queryExplorer(tree, { attribute: { name: "Tier", value: 2 } }).items),
    ["game.Workspace.Map"],
  );
  assert.equal(queryExplorer(tree, { attribute: { name: "Tier", value: 3 } }).total, 0);
  assert.deepEqual(
    paths(queryExplorer(tree, { attribute: { name: "Biome", value: "Forest" } }).items),
    ["game.Workspace.Map"],
  );
});

test("propertyEquals: nested serialized values, key order irrelevant", () => {
  // Node-carried properties, keys reordered vs the payload.
  assert.deepEqual(
    paths(queryExplorer(tree, { propertyEquals: { property: "Color", value: { b: 0, r: 1, g: 0 } } }).items),
    ["game.Workspace.Map.Floor"],
  );
  assert.deepEqual(
    paths(queryExplorer(tree, { propertyEquals: { property: "Anchored", value: true } }).items),
    ["game.Workspace.Map.Door[2]", "game.Workspace.Map.Floor"],
  );
  // propertiesByPath supplies properties the tree payload does not carry.
  const byPath = {
    "game.ReplicatedStorage.Remotes.Buy": { CooldownMs: 500, Nested: { a: [1, 2] } },
    "game.Players": { MaxPlayers: 12 },
  };
  assert.deepEqual(
    paths(queryExplorer(tree, {
      propertiesByPath: byPath,
      propertyEquals: { property: "Nested", value: { a: [1, 2] } },
    }).items),
    ["game.ReplicatedStorage.Remotes.Buy"],
  );
  // byPath overlays node properties in returned items.
  const r = queryExplorer(tree, {
    propertiesByPath: { "game.Workspace.Map.Floor": { Anchored: false, Extra: 1 } },
    propertyEquals: { property: "Extra", value: 1 },
  });
  assert.deepEqual(r.items[0]!.properties, {
    Anchored: false,
    Color: { r: 1, g: 0, b: 0 },
    Extra: 1,
  });
});

test("filters combine with AND", () => {
  const r = queryExplorer(tree, {
    text: "door",
    classes: ["Part"],
    pathPrefix: "game.Workspace",
    propertyEquals: { property: "Anchored", value: true },
  });
  assert.deepEqual(paths(r.items), ["game.Workspace.Map.Door[2]"]);
  const r2 = queryExplorer(tree, { tag: "remote", classes: ["RemoteEvent"] });
  assert.deepEqual(paths(r2.items), ["game.ReplicatedStorage.Remotes.Buy"]);
  const r3 = queryExplorer(tree, { text: "door", classes: ["Script"] });
  assert.equal(r3.total, 0);
});

// ---------------------------------------------------------------- sorting
test("sort: default is path ascending", () => {
  const r = queryExplorer(tree, {});
  assert.deepEqual(paths(r.items), [...paths(r.items)].sort());
  assert.equal(paths(r.items)[0], "game");
});

test("sort: name asc/desc with path tie-break", () => {
  const asc = queryExplorer(tree, { sort: { by: "name" } });
  assert.deepEqual(
    asc.items.map((i) => i.name),
    ["Admin Panel", "Buy", "Deep", "Door", "Door", "Floor", "game", "Main", "Map", "Players", "Remotes", "ReplicatedStorage", "Workspace"].filter((n) => asc.items.some((i) => i.name === n)),
  );
  // Duplicate names tie-break by path ascending in both directions.
  const doors = asc.items.filter((i) => i.name === "Door").map((i) => i.path);
  assert.deepEqual(doors, ["game.Workspace.Map.Door", "game.Workspace.Map.Door[2]"]);
  const desc = queryExplorer(tree, { sort: { by: "name", dir: "desc" } });
  assert.equal(desc.items[0]!.name, "Workspace");
  assert.deepEqual(
    desc.items.filter((i) => i.name === "Door").map((i) => i.path),
    ["game.Workspace.Map.Door", "game.Workspace.Map.Door[2]"],
  );
});

test("sort: className asc/desc", () => {
  const asc = queryExplorer(tree, { sort: { by: "className" }, classes: ["Part", "Folder", "Script"] });
  assert.deepEqual(
    asc.items.map((i) => i.className),
    ["Folder", "Folder", "Folder", "Part", "Part", "Part", "Script"],
  );
  const desc = queryExplorer(tree, {
    sort: { by: "className", dir: "desc" },
    classes: ["Part", "Folder", "Script"],
  });
  assert.deepEqual(
    desc.items.map((i) => i.className),
    ["Script", "Part", "Part", "Part", "Folder", "Folder", "Folder"],
  );
});

test("sort: property numeric, missing last in both directions", () => {
  const byPath = {
    "game.Workspace.Map": { Tier: 2 },
    "game.Players": { Tier: 10 },
    "game.Workspace.Map.Floor": { Tier: 1 },
  };
  const asc = queryExplorer(tree, {
    propertiesByPath: byPath,
    sort: { by: "property", property: "Tier" },
  });
  assert.deepEqual(paths(asc.items).slice(0, 3), [
    "game.Workspace.Map.Floor",
    "game.Workspace.Map",
    "game.Players",
  ]);
  assert.ok(!paths(asc.items.slice(3)).includes("game.Players"));
  assert.ok(!paths(asc.items.slice(3)).includes("game.Workspace.Map"));
  const desc = queryExplorer(tree, {
    propertiesByPath: byPath,
    sort: { by: "property", property: "Tier", dir: "desc" },
  });
  assert.deepEqual(paths(desc.items).slice(0, 3), [
    "game.Players",
    "game.Workspace.Map",
    "game.Workspace.Map.Floor",
  ]);
  // Missing-property entries still sort last (never first) under desc.
  assert.ok(!paths(desc.items.slice(3)).includes("game.Players"));
  assert.ok(!paths(desc.items.slice(3)).includes("game.Workspace.Map.Floor"));
  // String property values sort by code unit.
  const labels = queryExplorer(tree, { sort: { by: "property", property: "Label" } });
  assert.deepEqual(paths(labels.items).slice(0, 3), [
    "game.Workspace.Map.Door",
    "game.Workspace.Map.Door[2]",
    "game.Workspace.Map",
  ]);
});

// ---------------------------------------------------------------- grouping
test("groupCounts by className and by service", () => {
  const all = flattenTree(tree);
  assert.deepEqual(groupCounts(all), {
    DataModel: 1,
    Workspace: 1,
    Folder: 3,
    Part: 3,
    Script: 1,
    ReplicatedStorage: 1,
    RemoteEvent: 1,
    TextLabel: 1,
    Players: 1,
  });
  const bySvc: Record<string, number> = {
    game: 1,
    Workspace: 7,
    ReplicatedStorage: 4,
    Players: 1,
  };
  assert.deepEqual(groupCountsByService(all), bySvc);
  assert.deepEqual(byService(all), bySvc);
  assert.deepEqual(groupCounts(all, "service"), bySvc);
  assert.deepEqual(groupCounts([]), {});
});

// ---------------------------------------------------------------- pagination
test("pagination: total, nextOffset, truncated, offset beyond end", () => {
  const page1 = queryExplorer(tree, { limit: 4 });
  assert.equal(page1.total, 13);
  assert.equal(page1.items.length, 4);
  assert.equal(page1.truncated, true);
  assert.equal(page1.nextOffset, 4);

  const page2 = queryExplorer(tree, { limit: 4, offset: page1.nextOffset });
  assert.equal(page2.items.length, 4);
  assert.equal(page2.nextOffset, 8);
  assert.equal(page2.truncated, true);
  assert.deepEqual(paths(page2.items), paths(page1.items).concat(paths(page2.items)).slice(4));

  const last = queryExplorer(tree, { limit: 4, offset: 9 });
  assert.equal(last.items.length, 4);
  assert.equal(last.truncated, false);
  assert.equal(last.nextOffset, undefined);

  const exact = queryExplorer(tree, { limit: 13 });
  assert.equal(exact.truncated, false);
  assert.equal(exact.nextOffset, undefined);

  const beyond = queryExplorer(tree, { limit: 4, offset: 99 });
  assert.deepEqual(beyond.items, []);
  assert.equal(beyond.total, 13);
  assert.equal(beyond.truncated, false);
  assert.equal(beyond.nextOffset, undefined);

  const noLimit = queryExplorer(tree, { offset: 9 });
  assert.equal(noLimit.items.length, 4);
  assert.equal(noLimit.truncated, false);
});

// ---------------------------------------------------------------- validation
test("invalid query args throw typed ExplorerQueryError", () => {
  const bad: [string, unknown][] = [
    ["limit 0", { limit: 0 }],
    ["limit fractional", { limit: 1.5 }],
    ["limit negative", { limit: -2 }],
    ["limit NaN", { limit: Number.NaN }],
    ["offset negative", { offset: -1 }],
    ["offset fractional", { offset: 0.5 }],
    ["text non-string", { text: 42 }],
    ["classes non-array", { classes: "Part" }],
    ["classes non-string member", { classes: ["Part", 3] }],
    ["pathPrefix non-string", { pathPrefix: 7 }],
    ["tag empty", { tag: "" }],
    ["tag non-string", { tag: 5 }],
    ["attribute missing name", { attribute: { value: 1 } }],
    ["attribute empty name", { attribute: { name: "" } }],
    ["propertyEquals missing value", { propertyEquals: { property: "Anchored" } }],
    ["propertyEquals missing property", { propertyEquals: { value: true } }],
    ["propertiesByPath non-object value", { propertiesByPath: { "game.X": 3 } }],
    ["sort by bogus", { sort: { by: "depth" } }],
    ["sort dir bogus", { sort: { by: "name", dir: "down" } }],
    ["sort property without property name", { sort: { by: "property" } }],
  ];
  for (const [label, q] of bad) {
    assert.throws(
      () => queryExplorer(tree, q as never),
      (e: unknown) => e instanceof ExplorerQueryError && (e as Error).name === "ExplorerQueryError",
      label,
    );
  }
  assert.throws(() => queryExplorer(tree, "nope" as never), ExplorerQueryError);
  // Sanity: valid edge forms do not throw.
  assert.doesNotThrow(() => queryExplorer(tree, { propertyEquals: { property: "X", value: null } }));
  assert.doesNotThrow(() => queryExplorer(tree, { attribute: { name: "Tier" }, text: "" }));
});
