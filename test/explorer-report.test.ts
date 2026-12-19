// Explorer completeness report tests. Pure TS fixtures.
// Run: npm run build && node --experimental-strip-types --test test/explorer-report.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildCompletenessReport,
  renderExplorerSummary,
} from "../dist/analyze/explorerReport.js";

const tree4 = {
  name: "game",
  class: "DataModel",
  path: "game",
  children: [
    {
      name: "Workspace",
      class: "Workspace",
      path: "game.Workspace",
      children: [
        { name: "A", class: "Part", path: "game.Workspace.A" },
        { name: "B", class: "Part", path: "game.Workspace.B" },
      ],
    },
  ],
}; // 4 nodes: DataModel, Workspace, Part x2

test("complete when histogram and tree totals match", () => {
  const r = buildCompletenessReport({
    histogram: { total: 4, byClass: { DataModel: 1, Workspace: 1, Part: 2 } },
    tree: tree4,
  });
  assert.equal(r.status, "complete");
  assert.equal(r.truncated, false);
  assert.equal(r.totals.histogramTotal, 4);
  assert.equal(r.totals.treeNodes, 4);
  assert.equal(r.totals.expected, 4);
  assert.equal(r.totals.observed, 4);
  assert.equal(r.totals.missingCount, 0);
  assert.equal(r.totals.coveragePct, 100);
  assert.deepEqual(r.caveats, []);
  const part = r.perClass.find((c) => c.className === "Part");
  assert.deepEqual(part, { className: "Part", expected: 2, observed: 2, missing: 0 });
  assert.match(r.summary, /^status=complete observed=4 expected=4 coverage=100\.0% missing=0 truncated=false$/);
});

test("partial on truncated flag (histogram and tree payload)", () => {
  const r = buildCompletenessReport({
    histogram: { total: 4, byClass: { Part: 2 }, truncated: true },
    tree: tree4,
  });
  assert.equal(r.status, "partial");
  assert.equal(r.truncated, true);
  assert.ok(r.caveats.some((c) => c.includes("truncated")));

  const payload = buildCompletenessReport({
    histogram: { total: 4, byClass: { DataModel: 1, Workspace: 1, Part: 2 } },
    tree: {
      output: "game\n",
      truncated: true,
      format: "text",
      stats: { nodesRendered: 4, totalNodesSeen: 4, depthReached: 1, errors: [] },
      warnings: [],
    },
  });
  assert.equal(payload.status, "partial");
  assert.equal(payload.truncated, true);
  assert.equal(payload.totals.treeNodes, 4);
  assert.equal(payload.totals.observed, 4);
});

test("missing classes reported: totals, perClass, and catalog zero-observed", () => {
  const r = buildCompletenessReport({
    histogram: { total: 5, byClass: { DataModel: 1, Folder: 1, Part: 3 } },
    tree: {
      name: "game",
      class: "DataModel",
      path: "game",
      children: [{ name: "Only", class: "Part", path: "game.Only" }],
    },
    catalogClasses: ["Part", "Sound"],
  });
  assert.equal(r.status, "partial");
  assert.equal(r.totals.observed, 2);
  assert.equal(r.totals.expected, 5);
  assert.equal(r.totals.missingCount, 3);
  assert.equal(r.totals.coveragePct, 40);
  const part = r.perClass.find((c) => c.className === "Part");
  assert.deepEqual(part, { className: "Part", expected: 3, observed: 1, missing: 2 });
  const folder = r.perClass.find((c) => c.className === "Folder");
  assert.deepEqual(folder, { className: "Folder", expected: 1, observed: 0, missing: 1 });
  const sound = r.perClass.find((c) => c.className === "Sound");
  assert.deepEqual(sound, { className: "Sound", observed: 0 });
  assert.ok(r.caveats.some((c) => c.includes("catalog class Sound not observed")));
});

test("observed > expected: clamped missing, stale-histogram caveat", () => {
  const r = buildCompletenessReport({
    histogram: { total: 1, byClass: { Part: 1 } },
    tree: tree4,
  });
  assert.equal(r.totals.observed, 4);
  assert.equal(r.totals.missingCount, 0);
  assert.equal(r.totals.coveragePct, 100); // capped
  assert.ok(r.caveats.some((c) => c.includes("observed exceeds histogram - stale histogram?")));
});

test("empty inputs: partial, null coverage, no throw", () => {
  const r = buildCompletenessReport({});
  assert.equal(r.status, "partial");
  assert.equal(r.truncated, false);
  assert.equal(r.totals.coveragePct, null);
  assert.equal(r.totals.missingCount, 0);
  assert.equal(r.totals.observed, 0);
  assert.equal(r.totals.expected, undefined);
  assert.equal(r.totals.histogramTotal, undefined);
  assert.equal(r.totals.treeNodes, undefined);
  assert.deepEqual(r.perClass, []);
  assert.match(r.summary, /expected=unknown/);
  assert.match(r.summary, /coverage=unknown/);
  assert.doesNotThrow(() => buildCompletenessReport({ tree: null as unknown, histogram: undefined }));
  assert.match(renderExplorerSummary(r), /Coverage: unknown \(no expected total\)/);
});

test("property error caveats: coverage % and top erroring properties", () => {
  const r = buildCompletenessReport({
    histogram: { total: 4, byClass: { DataModel: 1, Workspace: 1, Part: 2 } },
    tree: tree4,
    properties: {
      "game.Workspace.A": { Anchored: { value: true }, Size: { error: "not accessible" } },
      "game.Workspace.B": { Size: { error: "not accessible" }, Color: { value: 1 } },
    },
  });
  assert.equal(r.propertyCoveragePct, 50);
  const caveat = r.caveats.find((c) => c.includes("property errors"));
  assert.ok(caveat);
  assert.match(caveat as string, /2\/4 failed \(50\.0% ok\)/);
  assert.match(caveat as string, /top erroring properties: Size \(2\)/);
  assert.match(renderExplorerSummary(r), /Property coverage: 50\.0% ok/);
});

test("renderExplorerSummary: deterministic readable text with golden substrings", () => {
  const r = buildCompletenessReport({
    histogram: { total: 4, byClass: { DataModel: 1, Workspace: 1, Part: 2 } },
    tree: tree4,
  });
  const text = renderExplorerSummary(r);
  assert.equal(text, renderExplorerSummary(r)); // deterministic
  assert.match(text, /^Explorer completeness: complete$/m);
  assert.match(text, /Totals: histogram=4 treeNodes=4 expected=4 observed=4 missing=0 truncated=false/);
  assert.match(text, /Coverage: 100\.0% \(4\/4\)/);
  assert.match(text, /Top classes: Part=2, DataModel=1, Workspace=1/);
  assert.match(text, /Services: Workspace=3, game=1/);
  assert.match(text, /^Caveats: none$/m);

  const partial = renderExplorerSummary(
    buildCompletenessReport({
      histogram: { total: 4, byClass: { Part: 2 }, truncated: true },
      tree: tree4,
    }),
  );
  assert.match(partial, /^Explorer completeness: partial$/m);
  assert.match(partial, /^- truncated: .*lower bound$/m);
});

// ---------------------------------------------------------------------------
// MB-26: bounded-tree coverage is labelled honestly, never a completeness claim
// ---------------------------------------------------------------------------

test("MB-26: depth/budget-limited tree discloses treeLimits and coverageBasis instead of bare 1% coverage", () => {
  // 3-node tree where the deepest node still reports childCount=4 (loader
  // depth cut) against a 50-instance whole-game histogram.
  const limitedTree = {
    name: "game",
    class: "DataModel",
    path: "game",
    effectiveRoot: "game",
    maxNodes: 500,
    nodeCount: 3,
    children: [
      {
        name: "Workspace",
        class: "Workspace",
        path: "game.Workspace",
        children: [{ name: "Folder", class: "Folder", path: "game.Workspace.Folder", childCount: 4 }],
      },
    ],
  };
  const r = buildCompletenessReport({
    histogram: { total: 50, byClass: { DataModel: 1, Workspace: 1, Folder: 1, Part: 47 } },
    tree: limitedTree,
  });
  assert.equal(r.status, "partial");
  assert.equal(r.totals.observed, 3);
  assert.equal(r.totals.expected, 50);
  assert.equal(r.totals.coveragePct, 6);
  assert.equal(r.coverageBasis, "tree-observed/histogram-total");
  assert.match(String(r.coverageLabel), /bounded tree, NOT a game-completeness proof/);
  assert.deepEqual(r.treeLimits, {
    root: "game",
    maxNodes: 500,
    nodeCount: 3,
    maxDepthReached: 2,
    depthCutNodes: 1,
  });
  const caveat = r.caveats.find((c) => c.includes("not a game-completeness claim"));
  assert.ok(caveat, "depth-limited gap caveat present");
  assert.match(caveat as string, /tree-observed\/histogram-total \(3 tree nodes vs 50 histogram instances\)/);
  assert.match(caveat as string, /root=game/);
  assert.match(caveat as string, /depth reached 2/);
  assert.match(caveat as string, /1 node\(s\) at the depth cut still report childCount>0/);
  assert.match(caveat as string, /maxNodes=500/);
  assert.match(caveat as string, /47 instance\(s\) missing from the tree/);
});

test("MB-26: histogram-only coverage is labelled histogram-self (self-referential), not evidence", () => {
  const r = buildCompletenessReport({
    histogram: { total: 4, byClass: { Part: 4 } },
  });
  assert.equal(r.coverageBasis, "histogram-self");
  assert.match(String(r.coverageLabel), /histogram-self/);
  assert.match(String(r.coverageLabel), /not evidence/);
  assert.ok(r.caveats.some((c) => c.includes("self-referential") && c.includes("not per-instance coverage evidence")));

  // No expected total + no tree: basis "none", never a fabricated percentage.
  const none = buildCompletenessReport({});
  assert.equal(none.coverageBasis, "none");
  assert.equal(none.totals.coveragePct, null);
  assert.match(String(none.coverageLabel), /no histogram\/tree data/);
});
