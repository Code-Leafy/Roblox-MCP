// Coverage matrix/report tests. Pure TS, plain-object fixtures.
// Run: npm run build && node --experimental-strip-types --test test/coverage.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  COVERAGE_AREAS,
  COVERAGE_CONTENT_TYPES,
  buildMatrix,
  reportCoverage,
  renderCoverageMarkdown,
} from "../dist/analyze/coverage.js";
import type { CoverageCell } from "../dist/analyze/coverage.js";

test("matrix shape: 120 cells, 12 areas, 10 content types, verdicts 89/30/1", () => {
  const cells = buildMatrix();
  assert.equal(cells.length, 120);
  assert.equal(COVERAGE_AREAS.length, 12);
  assert.equal(COVERAGE_CONTENT_TYPES.length, 10);
  assert.equal(new Set(cells.map((c) => c.area)).size, 12);
  assert.equal(new Set(cells.map((c) => c.contentType)).size, 10);
  // every area x every content type exactly once
  const keys = new Set(cells.map((c) => `${c.area}|${c.contentType}`));
  assert.equal(keys.size, 120);
  for (const a of COVERAGE_AREAS)
    for (const t of COVERAGE_CONTENT_TYPES) assert.ok(keys.has(`${a}|${t}`), `${a}/${t}`);
  const counts = { covered: 0, gated: 0, impossible: 0 };
  for (const c of cells) counts[c.verdict] += 1;
  assert.deepEqual(counts, { covered: 89, gated: 30, impossible: 1 });
  // the single impossible cell is CoreGui scripts_bytecode, with a reason
  const imp = cells.filter((c) => c.verdict === "impossible");
  assert.equal(imp.length, 1);
  assert.deepEqual([imp[0]!.area, imp[0]!.contentType], ["CoreGui", "scripts_bytecode"]);
  assert.ok(imp[0]!.reason && imp[0]!.reason.length > 0);
  // every gated cell carries an ANY-OF requires list; covered carry none
  for (const c of cells) {
    if (c.verdict === "gated") assert.ok(c.requires && c.requires.length > 0, `${c.area}/${c.contentType}`);
    if (c.verdict === "covered") assert.equal(c.requires, undefined, `${c.area}/${c.contentType}`);
  }
  // buildMatrix returns fresh copies
  const copy = buildMatrix();
  copy[0]!.verdict = "impossible";
  assert.notEqual(buildMatrix()[0]!.verdict, "impossible");
});

test("no report: research verdicts pass through, honest summary math", () => {
  const r = reportCoverage();
  assert.equal(r.cells.length, 120);
  for (const c of r.cells) assert.equal(c.effective, c.verdict);
  assert.deepEqual(
    { covered: r.summary.covered, gated: r.summary.gated, impossible: r.summary.impossible },
    { covered: 89, gated: 30, impossible: 1 },
  );
  // gated excluded from numerator, impossible excluded from denominator:
  // 89 / (89+30) = 74.79
  assert.equal(r.summary.percentCoveredOfPossible, 74.79);
  assert.equal(r.gaps.length, 31); // 30 gated + 1 impossible
  assert.equal(reportCoverage(null).summary.covered, 89);
});

test("Solara-like report (no hooks, no decompile): gated stay gated, nothing upgrades", () => {
  const solara = {
    executor: "Solara",
    present: {
      gethui: "function",
      decompile: "nil", // nil counts as absent
      hookmetamethod: "nil",
      hookfunction: "nil",
      getscriptbytecode: "undefined",
      request: "function",
    },
  };
  const r = reportCoverage(solara);
  const byKey = new Map(r.cells.map((c) => [`${c.area}|${c.contentType}`, c] as const));
  // remotes_out: hooks missing -> stays gated in every area
  for (const a of COVERAGE_AREAS) {
    const cell = byKey.get(`${a}|remotes_out`)!;
    if (cell.verdict === "gated") assert.equal(cell.effective, "gated", a);
  }
  // scripts_bytecode: decompile/getscriptbytecode absent -> stays gated
  assert.equal(byKey.get("Workspace|scripts_bytecode")!.effective, "gated");
  // CoreGui gui: gethui present -> upgrades to covered
  assert.equal(byKey.get("CoreGui|gui")!.effective, "covered");
  // standard-Luau covered cells unaffected; impossible never covered
  assert.equal(byKey.get("Workspace|instances_props")!.effective, "covered");
  assert.equal(byKey.get("CoreGui|scripts_bytecode")!.effective, "impossible");
  // summary recomputed from effective verdicts only
  assert.equal(r.summary.covered + r.summary.gated + r.summary.impossible, 120);
  assert.equal(
    r.summary.percentCoveredOfPossible,
    Math.round((r.summary.covered / (r.summary.covered + r.summary.gated)) * 100 * 100) / 100,
  );
  assert.ok(r.summary.covered > 89); // only gethui-driven CoreGui/TextChat upgrades
  assert.ok(r.summary.covered < 89 + 30); // hooks/decompile cells did NOT upgrade
});

test("full-hook report upgrades gated cells; impossible NEVER becomes covered", () => {
  const full = {
    executor: "Full",
    present: {
      hookmetamethod: "function",
      decompile: "function",
      gethui: "function",
      getconnections: "function",
      getinstances: "function",
    },
  };
  const r = reportCoverage(full);
  assert.equal(r.summary.impossible, 1);
  const imp = r.cells.find((c) => c.verdict === "impossible")!;
  assert.equal(imp.effective, "impossible");
  // every gated cell except none-without-requires upgrades (all gated carry requires)
  assert.equal(r.summary.gated, 0);
  assert.equal(r.summary.covered, 119);
  assert.equal(r.summary.percentCoveredOfPossible, 100);
  assert.equal(r.gaps.length, 1); // only the impossible cell
});

test("covered cell relying on a missing executor API downgrades to gated (synthetic matrix)", () => {
  const matrix: CoverageCell[] = [
    { area: "Workspace", contentType: "remotes_out", verdict: "covered", requires: ["hookmetamethod", "hookfunction"], reason: "needs a hook" },
    { area: "Workspace", contentType: "gui", verdict: "covered", reason: "standard Luau" },
    { area: "CoreGui", contentType: "scripts_bytecode", verdict: "impossible", requires: ["decompile"], reason: "never" },
    { area: "CoreGui", contentType: "gui", verdict: "gated", requires: ["gethui"], reason: "coregui" },
  ];
  const noHooks = reportCoverage({ present: {} }, matrix);
  assert.deepEqual(noHooks.cells.map((c) => c.effective), ["gated", "covered", "impossible", "gated"]);
  const withHooks = reportCoverage({ present: { hookfunction: "function", gethui: "function", decompile: "function" } }, matrix);
  assert.deepEqual(withHooks.cells.map((c) => c.effective), ["covered", "covered", "impossible", "covered"]); // impossible stays despite decompile present
  // no report: synthetic verdicts unchanged
  assert.deepEqual(reportCoverage(null, matrix).cells.map((c) => c.effective), ["covered", "covered", "impossible", "gated"]);
});

test("markdown contains summary, every area heading/row, and gaps; deterministic", () => {
  const md = renderCoverageMarkdown(reportCoverage());
  const md2 = renderCoverageMarkdown(reportCoverage());
  assert.equal(md, md2);
  assert.match(md, /Covered: 89/);
  assert.match(md, /Gated: 30/);
  assert.match(md, /Impossible: 1/);
  for (const a of COVERAGE_AREAS) {
    assert.ok(md.includes(`## ${a}`), `heading ${a}`);
    assert.ok(md.includes(`| ${a} |`) || md.includes(`${a} /`), `row ${a}`);
  }
  for (const t of COVERAGE_CONTENT_TYPES) assert.ok(md.includes(t), t);
  assert.ok(md.includes("## Gaps"));
  assert.ok(md.includes("CoreGui / scripts_bytecode (impossible -> impossible)"));
  // 120 table rows: one per cell
  const rows = md.split("\n").filter((l) => /^\| (instances_props|scripts_bytecode|remotes_in|remotes_out|bindables|gui|media_asset_ids|attributes_tags|lighting_atmosphere|replicated_player_data) \|/.test(l));
  assert.equal(rows.length, 120);
});
