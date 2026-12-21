// Epic2 analyze shaping pins (final phase): the Audit-B economy behaviors
// landed in phase 1, committed as real tests against src/ directly
// (resolve shim maps ./x.js -> ./x.ts, as in livebug-modules) so they run
// without a dist rebuild:
//   node --experimental-strip-types --test test/epic2-analyze.test.ts
// Erasable TS only (type annotations / `as`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import * as path from "node:path";

registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: unknown) => unknown) {
    try {
      const parent = context.parentURL;
      if (parent && parent.startsWith("file:") && specifier.startsWith(".") && specifier.endsWith(".js")) {
        const parentPath = fileURLToPath(parent).replace(/\\/g, "/");
        if (parentPath.includes("/src/")) {
          const candidate = path.resolve(path.dirname(fileURLToPath(parent)), specifier.slice(0, -3) + ".ts");
          return nextResolve(pathToFileURL(candidate).href, context);
        }
      }
    } catch { /* fall through */ }
    return nextResolve(specifier, context);
  },
});

const ROOT: string = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcUrl = (rel: string): string => pathToFileURL(path.join(ROOT, "src", rel)).href;

const { compactTree, expandCompact } = (await import(srcUrl("analyze/compact.ts"))) as typeof import("../src/analyze/compact.ts");
const { buildBrief } = (await import(srcUrl("analyze/brief.ts"))) as typeof import("../src/analyze/brief.ts");
const { reportCoverage, renderCoverageMarkdown } = (await import(srcUrl("analyze/coverage.ts"))) as typeof import("../src/analyze/coverage.ts");
const { buildCompletenessReport, renderExplorerSummary } = (await import(srcUrl("analyze/explorerReport.ts"))) as typeof import("../src/analyze/explorerReport.ts");
const { renderTree } = (await import(srcUrl("analyze/treeRender.ts"))) as typeof import("../src/analyze/treeRender.ts");

// ---------------------------------------------------------------- compact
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
    { name: "Players", class: "Players", children: [] },
  ],
};

test("epic2-analyze compact: default digest is path-free and byte-stable (356 chars on the fixture)", () => {
  const compact = compactTree(fixture);
  assert.equal(compact.format, "compact-v1");
  assert.equal(compact.nodeCount, 7);
  assert.deepEqual(compact.classHistogram, {
    DataModel: 1, Workspace: 1, Folder: 2, Part: 1, Script: 1, Players: 1,
  });
  const text = JSON.stringify(compact);
  assert.equal(text.length, 356, "default compact digest length pin");
  assert.ok(text.length < JSON.stringify(fixture).length, "strictly smaller than the raw fixture");
  assert.ok(!text.includes("path"));
  assert.ok(!text.includes("attributes"));
  assert.equal("path" in compact.root, false);
  assert.equal("p" in compact.root, false);
  assert.equal("kids" in compact.root.kids![1]!, false, "empty kids omitted");
  assert.deepEqual(expandCompact(compact).children[0]?.children[0]?.children.map((c) => c.name), ["Floor", "Main"]);
  assert.equal("path" in expandCompact(compact).children[0]!, false, "no path leaks into the default expansion");
});

test("epic2-analyze compact: includePath opt-in preserves p and round-trips through expandCompact", () => {
  const withPath = compactTree(fixture, { includePath: true });
  assert.equal(withPath.root.p, "game");
  assert.equal(withPath.root.kids![0]!.kids![0]!.kids![1]!.p, "game.Workspace.Map.Main");
  assert.ok(JSON.stringify(withPath).length < JSON.stringify(fixture).length, "opt-in still smaller than raw (attrs/tags dropped)");
  const expanded = expandCompact(withPath);
  assert.equal(expanded.path, "game");
  assert.equal(expanded.children[0]?.children[0]?.children[1]?.path, "game.Workspace.Map.Main");
  // Garbage/absent opts behave exactly like the default.
  assert.equal(compactTree(fixture, undefined).root.p, undefined);
  assert.equal(compactTree(fixture, {}).root.p, undefined);
  assert.equal(compactTree(null as unknown).nodeCount, 0);
});

// ------------------------------------------------------------------- brief
test("epic2-analyze brief: top-list truncation caveats fire only above the cap of 10, with totals", () => {
  const b = buildBrief({
    placeId: 1,
    gameName: "G",
    counts: { scripts: 1, remotes: 1, urls: 0, constants: 0 },
    topRemotes: Array.from({ length: 500 }, (_, i) => ({ name: `R${i}`, calls: i })),
    entryPoints: Array.from({ length: 500 }, (_, i) => ({ path: `S${i}`, inbound: i })),
  });
  assert.equal(b.topRemotes.length, 10);
  assert.equal(b.topRemotes[0]?.name, "R499");
  assert.equal(b.entryPoints.length, 10);
  assert.ok(b.caveats.includes("top remotes truncated: showing 10 of 500"), b.caveats.join(" | "));
  assert.ok(b.caveats.includes("entry points truncated: showing 10 of 500"), b.caveats.join(" | "));

  const small = buildBrief({
    placeId: 12345,
    gameName: "Cool Game",
    counts: { scripts: 42, remotes: 17, urls: 3, constants: 900 },
    topRemotes: [
      { name: "BuyItem", calls: 10 },
      { name: "Shoot", calls: 99 },
    ],
    entryPoints: [{ path: "ReplicatedStorage/Bootstrap", inbound: 31 }],
  });
  assert.equal(small.topRemotes.length, 2);
  assert.ok(!small.caveats.some((c) => c.includes("truncated: showing")), "no truncation caveat at or under the cap");
});

// ---------------------------------------------------------------- coverage
test("epic2-analyze coverage: markdown gaps are keys-only; JSON report and table reasons unchanged", () => {
  const report = reportCoverage();
  assert.equal(report.cells.length, 120);
  assert.equal(report.gaps.length, 31);
  assert.deepEqual(
    { covered: report.summary.covered, gated: report.summary.gated, impossible: report.summary.impossible },
    { covered: 89, gated: 30, impossible: 1 },
  );
  const md = renderCoverageMarkdown(report);
  assert.equal(md, renderCoverageMarkdown(report), "deterministic");
  assert.ok(md.includes("CoreGui / scripts_bytecode (impossible -> impossible)"), "pinned gap line prefix retained");
  assert.ok(md.includes("_Reason detail is in the area tables above._"), "gaps section points at the tables");
  const gapsSection = md.slice(md.indexOf("## Gaps"));
  assert.ok(gapsSection.length < 2000, `gaps section keys-only, got ${gapsSection.length} chars`);
  // A long reason appears exactly once (in its area table), not repeated in Gaps.
  assert.equal(md.split("STREAMING CAVEAT").length - 1, 1, "reason detail is not duplicated into the gaps list");
  const rows = md.split("\n").filter((l) => /^\| (instances_props|scripts_bytecode|remotes_in|remotes_out|bindables|gui|media_asset_ids|attributes_tags|lighting_atmosphere|replicated_player_data) \|/.test(l));
  assert.equal(rows.length, 120, "one table row per cell retained");
});

// ---------------------------------------------------------------- explorer
test("epic2-analyze explorer: summary Services slice(10) discloses the dropped count; small case unchanged", () => {
  const byService: Record<string, number> = {};
  for (let i = 0; i < 500; i += 1) byService[`Svc${i}`] = i + 1;
  const big = buildCompletenessReport({ histogram: { total: 1000, byClass: { Part: 1000 }, byService } });
  const bigText = renderExplorerSummary(big);
  const line = bigText.split("\n").find((l) => l.startsWith("Services:")) ?? "";
  assert.ok(line.includes("Svc499=500"), line);
  assert.ok(line.endsWith("…(+490 more)"), `dropped count disclosed: ${line.slice(-40)}`);
  assert.equal(line.split("Svc").length - 1, 10, "exactly 10 services shown");
  assert.ok(bigText.length < 2000, `summary stays short, got ${bigText.length} chars`);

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
  };
  const small = buildCompletenessReport({
    histogram: { total: 4, byClass: { DataModel: 1, Workspace: 1, Part: 2 } },
    tree: tree4,
  });
  assert.equal(small.status, "complete");
  assert.match(renderExplorerSummary(small), /Services: Workspace=3, game=1$/m);
});

// --------------------------------------------------------------- treeRender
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

test("epic2-analyze treeRender: indent is clamped to 0..8 (default 2 preserved; huge values cannot blow the budget)", () => {
  assert.equal(renderTree(treeA).output, TEXT_GOLDEN, "default render unchanged");
  assert.equal(renderTree(treeA, { indent: -5 }).output, TEXT_GOLDEN, "negative indent falls back to the default 2");
  const custom = renderTree(treeA, { indent: 3 });
  assert.ok(custom.output.includes('\n   Workspace "Workspace"'), "in-range indent honored");

  const huge = renderTree(treeA, { indent: 100000 });
  assert.ok(huge.output.length > TEXT_GOLDEN.length && huge.output.length < 1000, `clamped output, got ${huge.output.length} chars`);
  const overflow = renderTree(treeA, { indent: 2_000_000_000 });
  assert.ok(overflow.output.length > 0, "overflow indent still renders (no repeat() failure)");
  assert.deepEqual(overflow.stats.errors, []);
});

test("epic2-analyze treeRender: className display is truncated like names; normal classes untouched", () => {
  const big = renderTree(
    { name: "game", class: "x".repeat(250), children: [{ name: "A", class: "Folder", children: [] }] },
    { maxChars: 256 },
  );
  assert.ok(big.output.includes("x".repeat(200) + "…"), "class display cut at 200 chars with ellipsis");
  assert.ok(!big.output.includes("x".repeat(201)), "no over-long class string in output");
  assert.equal(renderTree(treeA, { maxDepth: 3 }).output, TEXT_GOLDEN, "short class names render as before");
});
