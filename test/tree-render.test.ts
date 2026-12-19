// DataModel tree renderer tests. Pure TS, fixtures are plain objects.
// Run: npm run build && node --experimental-strip-types --test test/tree-render.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  encodeCursor,
  parseCursor,
  renderTree,
} from "../dist/analyze/treeRender.js";

const treeA = {
  name: "game",
  class: "DataModel",
  path: "",
  children: [
    {
      name: "Workspace",
      class: "Workspace",
      children: [
        {
          name: "Map",
          class: "Folder",
          children: [
            { name: "Floor", class: "Part" },
            { name: "Main", class: "Script" },
          ],
        },
        { name: "Deep", class: "Folder", childCount: 5 },
      ],
    },
    { name: "Players", class: "Players", children: [] },
  ],
};

const TEXT_GOLDEN = [
  'DataModel "game" ×2',
  '  Workspace "Workspace" ×2 Σ4',
  '    Folder "Deep" ×5 …',
  '    Folder "Map" ×2 Σ2',
  '      Script "Main" ×0',
  '      Part "Floor" ×0',
  '  Players "Players" ×0',
  "# nodes 7/7 · depth 3 · sort canonical · truncated=false",
].join("\n");

const MD_GOLDEN = [
  "## `game` — DataModel ×2",
  '- `Workspace` "Workspace" ×2 Σ4',
  '  - `Folder` "Deep" ×5 …',
  '  - `Folder` "Map" ×2 Σ2',
  '    - `Script` "Main" ×0',
  '    - `Part` "Floor" ×0',
  '- `Players` "Players" ×0',
  "_nodes 7/7 · truncated=false_",
].join("\n");

test("text golden: nesting, rolled-up Σ counts, collapsed …", () => {
  const r = renderTree(treeA, { maxDepth: 3 });
  assert.equal(r.output, TEXT_GOLDEN);
  assert.equal(r.truncated, false);
  assert.equal(r.nextCursor, undefined);
  assert.equal(r.stats.nodesRendered, 7);
  assert.equal(r.stats.totalNodesSeen, 7);
  assert.equal(r.stats.depthReached, 3);
  assert.deepEqual(r.stats.errors, []);
});

test("markdown golden: H2 root + bullets", () => {
  const r = renderTree(treeA, { maxDepth: 3, format: "markdown" });
  assert.equal(r.output, MD_GOLDEN);
  assert.equal(r.format, "markdown");
});

test("defaults: depth 3 / nodes 150 / chars 12000 fit the fixture", () => {
  const r = renderTree(treeA);
  assert.equal(r.output, TEXT_GOLDEN);
});

test("maxDepth folds non-leaves at the cap", () => {
  const r = renderTree(treeA, { maxDepth: 1 });
  assert.ok(r.output.includes('Workspace "Workspace" ×2 …'));
  assert.ok(!r.output.includes('"Map"'));
  assert.equal(r.stats.depthReached, 1);
  assert.equal(r.stats.nodesRendered, 3);
  const r0 = renderTree(treeA, { maxDepth: 0 });
  assert.equal(r0.stats.nodesRendered, 1);
  assert.ok(r0.output.startsWith('DataModel "game" ×2 …'));
});

test("foldClasses collapses matching subtrees (Σ of ancestors only counts them as 1)", () => {
  const r = renderTree(treeA, { maxDepth: 3, foldClasses: ["Folder"] });
  assert.ok(r.output.includes('Folder "Map" ×2 …'));
  assert.ok(r.output.includes('Workspace "Workspace" ×2 Σ2'));
  assert.ok(!r.output.includes('"Floor"'));
});

test("canonical sort: SERVICE_ORDER at root, bands below, alpha within band", () => {
  const tree = {
    name: "game",
    class: "DataModel",
    path: "",
    children: [
      { name: "Players", class: "Players" },
      {
        name: "Workspace",
        class: "Workspace",
        children: [
          { name: "BPart", class: "Part" },
          { name: "MRemote", class: "RemoteEvent" },
          { name: "AScript", class: "Script" },
          { name: "ZFolder", class: "Folder" },
          { name: "AFolder", class: "Folder" },
        ],
      },
      { name: "CustomThing", class: "CustomService" },
    ],
  };
  const r = renderTree(tree, {});
  const names = [...r.output.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(names, [
    "game",
    "Workspace",
    "AFolder",
    "ZFolder",
    "AScript",
    "MRemote",
    "BPart",
    "Players",
    "CustomThing",
  ]);
});

test("alpha and none sort modes", () => {
  const tree = {
    name: "game",
    class: "DataModel",
    path: "",
    children: [
      { name: "beta", class: "Folder" },
      { name: "Alpha", class: "Folder" },
      { name: "gamma", class: "Folder" },
    ],
  };
  const alpha = renderTree(tree, { sort: "alpha" });
  assert.deepEqual(
    [...alpha.output.matchAll(/"([^"]+)"/g)].map((m) => m[1]),
    ["game", "Alpha", "beta", "gamma"],
  );
  const none = renderTree(tree, { sort: "none" });
  assert.deepEqual(
    [...none.output.matchAll(/"([^"]+)"/g)].map((m) => m[1]),
    ["game", "beta", "Alpha", "gamma"],
  );
  assert.ok(alpha.output.includes("sort alpha"));
  assert.ok(none.output.includes("sort none"));
});

const attrsTree = {
  name: "game",
  class: "DataModel",
  path: "",
  children: [
    {
      name: "Workspace",
      class: "Workspace",
      attributes: { b: "x y", a: 1, c: true, d: null },
      tags: ["zTag", "a-tag"],
      children: [
        {
          name: "F",
          class: "Folder",
          attributes: { s: "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ" },
          tags: ["bad tag"],
          children: [],
        },
      ],
    },
  ],
};

test("attributes/tags in text grammar (before ×N), sorted keys, 40-char string cut", () => {
  const r = renderTree(attrsTree, { includeAttributes: true, includeTags: true });
  assert.ok(
    r.output.includes(
      'Workspace "Workspace" [a=1,b="x y",c=true,d=nil] (a-tag,zTag) ×1 Σ1',
    ),
  );
  assert.ok(
    r.output.includes(
      'Folder "F" [s="abcdefghijklmnopqrstuvwxyz0123456789ABCD…"] ("bad tag") ×0',
    ),
  );
});

test("attributes/tags in markdown grammar (after Σ), absent by default", () => {
  const md = renderTree(attrsTree, {
    format: "markdown",
    includeAttributes: true,
    includeTags: true,
  });
  assert.ok(
    md.output.includes(
      '- `Workspace` "Workspace" ×1 Σ1 [a=1,b="x y",c=true,d=nil] (a-tag,zTag)',
    ),
  );
  assert.ok(md.output.includes('[s="abcdefghijklmnopqrstuvwxyz0123456789ABCD…"]'));
  const plain = renderTree(attrsTree, {});
  assert.ok(!plain.output.includes("[a="));
  assert.ok(!plain.output.includes("(a-tag"));
  const plainMd = renderTree(attrsTree, { format: "markdown" });
  assert.ok(!plainMd.output.includes("a-tag"));
});

function nodeLines(output: string): string[] {
  return output
    .split("\n")
    .filter(
      (l) =>
        l.includes("×") &&
        !l.startsWith("#") &&
        !l.startsWith("_") &&
        !l.startsWith("…"),
    )
    .map((l) => l.trim().replace(/(\d)\+/g, "$1"));
}

test("pagination round-trip: 3 pages, no overlap, union == full render", () => {
  const tree = {
    ...treeA,
    children: [
      treeA.children[0],
      {
        name: "Players",
        class: "Players",
        children: [{ name: "P1", class: "Player" }],
      },
    ],
  };
  const full = renderTree(tree, {});
  assert.equal(full.truncated, false);
  const fullLines = nodeLines(full.output);
  assert.equal(fullLines.length, 8);

  const pages: string[] = [];
  let cursor: string | undefined;
  let pageCount = 0;
  for (let guard = 0; guard < 10; guard += 1) {
    const page = renderTree(tree, { maxNodes: 3, cursor });
    pageCount += 1;
    pages.push(...nodeLines(page.output));
    if (pageCount === 1) {
      assert.equal(page.truncated, true);
      assert.deepEqual(parseCursor(page.nextCursor), {
        v: 1,
        r: "",
        p: "game.Workspace",
        i: 1,
        d: 2,
        s: "canonical",
      });
    }
    if (!page.nextCursor) {
      assert.equal(page.truncated, false);
      break;
    }
    cursor = page.nextCursor;
  }
  assert.equal(pageCount, 3);
  assert.deepEqual(pages, fullLines); // same order, no gap
  assert.equal(new Set(pages).size, pages.length); // no overlap
});

test("budgets: maxNodes truncates with marker + cursor; maxChars stays in budget", () => {
  const one = renderTree(treeA, { maxNodes: 1 });
  assert.equal(one.stats.nodesRendered, 1);
  assert.equal(one.truncated, true);
  assert.ok(one.nextCursor);
  assert.ok(one.output.includes("… (truncated at maxNodes)"));

  const byChars = renderTree(treeA, { maxChars: 300 });
  assert.equal(byChars.truncated, true);
  assert.ok(byChars.nextCursor);
  assert.ok(byChars.output.length <= 300, `len=${byChars.output.length}`);
  assert.ok(byChars.stats.nodesRendered >= 1);

  // Char-budget cursor also resumes to completion without overlap.
  const rest = renderTree(treeA, { maxChars: 400, cursor: byChars.nextCursor });
  assert.equal(rest.nextCursor, undefined);
  const union = [
    ...nodeLines(byChars.output),
    ...nodeLines(rest.output),
  ];
  assert.equal(new Set(union).size, union.length);
  assert.deepEqual(
    union.map((l) => l.replace(/ \+\d/g, "")).sort(),
    nodeLines(renderTree(treeA, {}).output).sort(),
  );
});

test("hard caps clamp budgets (depth 99 -> footer depth 10)", () => {
  const r = renderTree(treeA, { maxDepth: 99, maxNodes: 99999, maxChars: 999999 });
  assert.ok(r.output.includes("depth 10"));
  assert.equal(r.truncated, false);
});

test("cursor helpers: pinned base64url token round-trips", () => {
  const token = encodeCursor({
    r: "",
    p: "game.Workspace.Map",
    i: 1,
    d: 2,
    s: "canonical",
  });
  assert.equal(
    token,
    "eyJ2IjoxLCJyIjoiIiwicCI6ImdhbWUuV29ya3NwYWNlLk1hcCIsImkiOjEsImQiOjIsInMiOiJjYW5vbmljYWwifQ",
  );
  assert.deepEqual(parseCursor(token), {
    v: 1,
    r: "",
    p: "game.Workspace.Map",
    i: 1,
    d: 2,
    s: "canonical",
  });
  assert.equal(parseCursor("!!!garbage"), null);
  assert.equal(parseCursor(""), null);
  assert.equal(parseCursor(undefined), null);
  assert.equal(parseCursor(42), null);
  // Valid base64url but wrong version.
  const badV = Buffer.from(JSON.stringify({ v: 2, r: "", p: "game", i: 0, d: 1, s: "alpha" }), "utf8").toString("base64url");
  assert.equal(parseCursor(badV), null);
});

test("stale cursor falls back to first page with warning, never throws", () => {
  const fresh = renderTree(treeA, {});
  const r = renderTree(treeA, { cursor: "not-a-cursor" });
  assert.equal(r.output, fresh.output);
  assert.ok(r.warnings.includes("stale-cursor"));
  assert.ok(r.stats.errors.includes("stale-cursor"));
});

test("empty / malformed inputs never throw and count errors", () => {
  for (const bad of [null, undefined, {}, [], "nope", 42]) {
    const r = renderTree(bad);
    assert.equal(r.output, "", `input=${String(bad)}`);
    assert.equal(r.stats.nodesRendered, 0);
    assert.ok(r.stats.errors.length > 0);
  }
  const mixed = renderTree({
    name: "game",
    class: "DataModel",
    children: [
      null,
      42,
      { name: 123, class: "Folder" },
      { name: "Ok", class: "Folder", children: "nope" },
      { name: "Leaf", class: "Part" },
    ],
  });
  assert.ok(mixed.output.includes('Folder "Ok" ×0'));
  assert.ok(mixed.output.includes('Part "Leaf" ×0'));
  assert.equal(mixed.stats.totalNodesSeen, 3);
  assert.ok(mixed.stats.errors.length >= 4);
});

test("path-rooted root renders its own line / markdown heading", () => {
  const tree = {
    name: "Workspace",
    class: "Workspace",
    path: "game.Workspace",
    children: [{ name: "Map", class: "Folder", children: [] }],
  };
  const text = renderTree(tree, {});
  assert.ok(text.output.startsWith('Workspace "Workspace" ×1'));
  const md = renderTree(tree, { format: "markdown" });
  assert.ok(md.output.startsWith("## `game.Workspace` — Workspace ×1"));
});

test("input truncated flag marks Σ as lower bound (+)", () => {
  const tree = {
    name: "game",
    class: "DataModel",
    path: "",
    children: [
      {
        name: "Workspace",
        class: "Workspace",
        truncated: true,
        children: [{ name: "Only", class: "Folder" }],
      },
    ],
  };
  const r = renderTree(tree, {});
  assert.ok(r.output.includes('Workspace "Workspace" ×1 Σ1+'), r.output);
  assert.equal(r.truncated, true);
});

test("long names are cut at 200 chars inside the quotes", () => {
  const r = renderTree({
    name: "game",
    class: "DataModel",
    children: [{ name: "x".repeat(250), class: "Folder" }],
  });
  assert.ok(r.output.includes(`"${"x".repeat(200)}…"`));
  assert.ok(!r.output.includes("x".repeat(201)));
});
