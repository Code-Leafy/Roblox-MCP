// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Completeness accounting + readable explorer report.
// Pure TS, no I/O, never throws on malformed input.
// Reconciles histogram census vs tree node count vs truncation
// flags (same-snapshot discipline); reports coverage honestly instead
// of inflating counts.
//
// Semantics (pinned):
// - expected = histogram.total (or sum(byClass) when total absent/invalid).
// - observed = flattened tree count (explorerQuery.flattenTree), or, for a
//   treeRender payload, stats.totalNodesSeen ?? stats.nodesRendered;
//   falls back to the histogram total when no tree was supplied at all.
// - missing = max(0, expected - observed); observed > expected adds the
//   caveat "observed exceeds histogram - stale histogram?".
// - coveragePct = observed/expected*100 capped at 100, one decimal;
//   null when there is no expected total.
// - status is "complete" only when !truncated && expected != null &&
//   observed >= expected; otherwise "partial".
// - Property results: % without error; top erroring properties are named
//   in caveats (property errors do not by themselves flip status).

import { flattenTree, groupCountsByService } from "./explorerQuery.js";
import type { FlatEntry } from "./explorerQuery.js";

export interface HistogramInput {
  total: number;
  byClass: Record<string, number>;
  byService?: Record<string, number>;
  truncated?: boolean;
}

export interface CompletenessInput {
  histogram?: HistogramInput;
  tree?: unknown;
  properties?: Record<string, unknown>;
  catalogClasses?: string[];
}

export interface PerClassReport {
  className: string;
  expected?: number;
  observed: number;
  missing?: number;
}

export interface CompletenessTotals {
  histogramTotal?: number;
  treeNodes?: number;
  expected?: number;
  observed?: number;
  missingCount: number;
  coveragePct: number | null;
}

export interface CompletenessReport {
  status: "complete" | "partial";
  totals: CompletenessTotals;
  perClass: PerClassReport[];
  truncated: boolean;
  caveats: string[];
  summary: string;
  /** Observed node counts by service (first path segment), when derivable. */
  byService?: Record<string, number>;
  /** % of property results without error (one decimal), when supplied. */
  propertyCoveragePct?: number;
  /**
 * What totals.coveragePct actually compares . "tree-observed/histogram-total"
   * is a bounded tree vs a whole-game class census - never a completeness proof.
   */
  coverageBasis?: CoverageBasis;
  /** Honest human-readable label for totals.coveragePct (includes the basis). */
  coverageLabel?: string;
  /** Tree shape/limits observed in the supplied payload, when derivable. */
  treeLimits?: TreeLimits;
}

export type CoverageBasis =
  | "tree-observed/histogram-total"
  | "histogram-self"
  | "tree-observed/no-expected-total"
  | "none";

export interface TreeLimits {
  /** effectiveRoot echoed by the loader tree payload, when present. */
  root?: string;
  /** Deepest nesting level present in the supplied tree (derived from flat entries). */
  maxDepthReached?: number;
  /** Nodes at maxDepthReached that still report childCount > 0 (depth-cut signal). */
  depthCutNodes?: number;
  /** maxNodes echoed by the tree payload (node budget). */
  maxNodes?: number;
  /** nodeCount echoed by the tree payload. */
  nodeCount?: number;
  /** treeRender stats.depthReached, when a treeRender payload was supplied. */
  depthReached?: number;
  /** treeRender stats.nodesRendered, when supplied. */
  nodesRendered?: number;
  /** treeRender stats.totalNodesSeen, when supplied. */
  totalNodesSeen?: number;
}

// ---------------------------------------------------------------- helpers
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Valid non-negative count, floored; undefined for anything else. */
function countOf(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0
    ? Math.floor(v)
    : undefined;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Count record keeping only finite >=0 entries, keys sorted later by use. */
function cleanCounts(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isPlainObject(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const n = countOf(v);
    if (n !== undefined) out[k] = n;
  }
  return out;
}

// ------------------------------------------------------------ tree reading
interface TreeReading {
  nodes?: number;
  flat: FlatEntry[] | null;
  truncated: boolean;
}

function scanTruncated(tree: unknown): boolean {
  const seen = new Set<object>();
  const stack: unknown[] = [tree];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (Array.isArray(cur)) {
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const item of cur) stack.push(item);
    } else if (isPlainObject(cur)) {
      if (seen.has(cur)) continue;
      seen.add(cur);
      if (cur.truncated === true) return true;
      for (const item of Object.values(cur)) stack.push(item);
    }
  }
  return false;
}

function readTree(tree: unknown): TreeReading {
  if (tree === null || tree === undefined) {
    return { flat: null, truncated: false };
  }
  // Wrapper payloads: {tree|root: <node>} or a query page {items: [...]}.
  if (isPlainObject(tree) && !("name" in tree) && !("class" in tree) && !("className" in tree) && !("children" in tree)) {
    const inner = tree.tree ?? tree.root;
    if (isPlainObject(inner) || Array.isArray(inner)) {
      const r = readTree(inner);
      return { nodes: r.nodes, flat: r.flat, truncated: r.truncated || tree.truncated === true };
    }
    if (Array.isArray(tree.items)) {
      const flat = flattenTree(tree.items);
      return { nodes: flat.length, flat, truncated: tree.truncated === true || scanTruncated(tree.items) };
    }
  }
  // treeRender payload: {output, truncated, stats:{nodesRendered,totalNodesSeen}, ...}
  if (isPlainObject(tree) && (isPlainObject(tree.stats) || typeof tree.output === "string")) {
    const stats = isPlainObject(tree.stats) ? tree.stats : {};
    const nodes =
      countOf(stats.totalNodesSeen) ??
      countOf(stats.nodesRendered) ??
      countOf(tree.totalNodesSeen) ??
      countOf(tree.nodesRendered) ??
      countOf(tree.nodeCount) ??
      countOf(tree.total);
    return { nodes, flat: null, truncated: tree.truncated === true };
  }
  if (isPlainObject(tree) && Object.keys(tree).length === 0) {
    return { nodes: 0, flat: [], truncated: false };
  }
  const flat = flattenTree(tree);
  return { nodes: flat.length, flat, truncated: scanTruncated(tree) };
}

/**
 * derive the tree's depth/limit shape from the supplied payload so the
 * report can say WHY observed < expected (depth cut, node budget, root scope)
 * instead of presenting a 1.2% coverage number with no explanation.
 */
function treeLimitsOf(tree: unknown, flat: FlatEntry[] | null): TreeLimits {
  const limits: TreeLimits = {};
  if (isPlainObject(tree)) {
    const inner = isPlainObject(tree.tree) || Array.isArray(tree.tree)
      ? tree.tree
      : isPlainObject(tree.root) || Array.isArray(tree.root)
        ? tree.root
        : tree;
    if (isPlainObject(inner)) {
      if (typeof inner.effectiveRoot === "string" && inner.effectiveRoot.length > 0) {
        limits.root = inner.effectiveRoot;
      }
      const mn = countOf(inner.maxNodes);
      if (mn !== undefined) limits.maxNodes = mn;
      const nc = countOf(inner.nodeCount);
      if (nc !== undefined) limits.nodeCount = nc;
    }
    if (isPlainObject(tree.stats)) {
      const st = tree.stats;
      const dr = countOf(st.depthReached);
      if (dr !== undefined) limits.depthReached = dr;
      const nr = countOf(st.nodesRendered);
      if (nr !== undefined) limits.nodesRendered = nr;
      const ts = countOf(st.totalNodesSeen);
      if (ts !== undefined) limits.totalNodesSeen = ts;
    }
  }
  if (flat && flat.length > 0) {
    let maxDepth = 0;
    for (const e of flat) if (e.depth > maxDepth) maxDepth = e.depth;
    limits.maxDepthReached = maxDepth;
    let cut = 0;
    for (const e of flat) {
      if (e.depth === maxDepth && e.childCount > 0) cut += 1;
    }
    if (cut > 0) limits.depthCutNodes = cut;
  }
  return limits;
}

// -------------------------------------------------------- property coverage
function isErrorResult(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (v.ok === false) return true;
  if (typeof v.status === "string" && v.status.toLowerCase() === "error") return true;
  const err = v.error;
  return err !== null && err !== undefined && err !== false && err !== "";
}

function leafPropName(path: string): string {
  const segs = path.split(".").filter((s) => s.length > 0);
  return segs.length > 0 ? (segs[segs.length - 1] as string) : path;
}

interface PropertyCoverage {
  total: number;
  errors: number;
  okPct: number;
  top: Array<{ name: string; count: number }>;
}

function propertyCoverage(properties: Record<string, unknown>): PropertyCoverage | null {
  const entries = Object.entries(properties);
  if (entries.length === 0) return null;
  let total = 0;
  let errors = 0;
  const byProp = new Map<string, number>();
  const record = (name: string, failed: boolean): void => {
    total += 1;
    if (failed) {
      errors += 1;
      byProp.set(name, (byProp.get(name) ?? 0) + 1);
    }
  };
  for (const [path, raw] of entries) {
    const holder = isPlainObject(raw) && isPlainObject(raw.properties) ? raw.properties : raw;
    if (isPlainObject(holder)) {
      const keys = Object.keys(holder).filter((k) => k !== "properties");
      // A direct error/ok wrapper for the whole path counts once.
      if (keys.length === 0 || isErrorResult(holder)) {
        record(leafPropName(path), isErrorResult(holder));
        continue;
      }
      for (const key of keys) {
        if (isErrorResult(holder[key])) record(key, true);
        else record(key, false);
      }
    } else {
      record(leafPropName(path), false);
    }
  }
  const top = [...byProp.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || codeUnitCompare(a.name, b.name))
    .slice(0, 5);
  return { total, errors, okPct: total > 0 ? round1(((total - errors) / total) * 100) : 100, top };
}

// ------------------------------------------------------------------- build
export function buildCompletenessReport(input: CompletenessInput): CompletenessReport {
  const inp: CompletenessInput = isPlainObject(input) ? input : {};
  const caveats: string[] = [];

  // Histogram side.
  const hist = isPlainObject(inp.histogram) ? inp.histogram : undefined;
  const byClassExpected = cleanCounts(hist?.byClass);
  const byClassSum = Object.values(byClassExpected).reduce((s, n) => s + n, 0);
  const histTotalClean = countOf(hist?.total);
  const histogramTotal =
    histTotalClean ?? (Object.keys(byClassExpected).length > 0 ? byClassSum : undefined);
  const expected = histogramTotal;
  if (hist && histTotalClean !== undefined && Object.keys(byClassExpected).length > 0 && byClassSum !== histTotalClean) {
    caveats.push(`histogram total ${histTotalClean} != sum(byClass) ${byClassSum}`);
  }

  // Tree side.
  const treeReading = inp.tree === null || inp.tree === undefined
    ? { nodes: undefined, flat: null, truncated: false } as TreeReading
    : readTree(inp.tree);
  const treeNodes = treeReading.nodes;
  const truncated = hist?.truncated === true || treeReading.truncated;

  // Observed.
  const observed = treeNodes ?? histogramTotal ?? 0;
  if (expected !== undefined && observed > expected) {
    caveats.push(`observed exceeds histogram - stale histogram? (observed=${observed}, expected=${expected})`);
  }
  if (expected === undefined) {
    caveats.push("no histogram provided; expected total unknown");
  }
  if (truncated) {
    caveats.push("truncated: histogram/tree was truncated; observed is a lower bound");
  }

  const missingCount = expected !== undefined ? Math.max(0, expected - observed) : 0;
  const coveragePct =
    expected === undefined
      ? null
      : expected === 0
        ? 100
        : Math.min(100, round1((observed / expected) * 100));

 // honest coverage labels + tree-limit caveats. coveragePct is a
  // bounded-tree vs whole-game-histogram ratio, never a completeness proof.
  const treeLimits = treeLimitsOf(inp.tree, treeReading.flat);
  const coverageBasis: CoverageBasis =
    expected === undefined
      ? observed > 0
        ? "tree-observed/no-expected-total"
        : "none"
      : treeNodes === undefined
        ? "histogram-self"
        : "tree-observed/histogram-total";
  const coverageLabel =
    coverageBasis === "tree-observed/histogram-total"
      ? `coveragePct ${coveragePct}% = tree-observed ${observed} / histogram-total ${expected} (bounded tree, NOT a game-completeness proof)`
      : coverageBasis === "histogram-self"
        ? `coveragePct ${coveragePct}% = histogram-self (no tree supplied; 100% is by construction, not evidence)`
        : coverageBasis === "tree-observed/no-expected-total"
          ? `coveragePct unknown (tree observed ${observed}, no histogram total)`
          : "coveragePct unknown (no histogram/tree data)";
  if (
    expected !== undefined &&
    treeNodes !== undefined &&
    observed < expected
  ) {
    const bits: string[] = [];
    if (treeLimits.root !== undefined) bits.push(`root=${treeLimits.root}`);
    if (treeLimits.maxDepthReached !== undefined) bits.push(`depth reached ${treeLimits.maxDepthReached}`);
    if (treeLimits.depthCutNodes !== undefined) {
      bits.push(`${treeLimits.depthCutNodes} node(s) at the depth cut still report childCount>0`);
    }
    if (treeLimits.maxNodes !== undefined) bits.push(`maxNodes=${treeLimits.maxNodes}`);
    if (treeLimits.depthReached !== undefined) bits.push(`treeRender depthReached=${treeLimits.depthReached}`);
    if (treeLimits.totalNodesSeen !== undefined) bits.push(`totalNodesSeen=${treeLimits.totalNodesSeen}`);
    caveats.push(
      `coveragePct ${coveragePct}% is tree-observed/histogram-total (${observed} tree nodes vs ${expected} histogram instances), not a game-completeness claim: the histogram counts every descendant while the tree is depth/child-limited` +
        (bits.length > 0 ? ` (${bits.join("; ")})` : "") +
        `; the ${missingCount} instance(s) missing from the tree are outside its depth/child limits or root scope, not proven absent`,
    );
  }
  if (coverageBasis === "histogram-self") {
    caveats.push(
      "no tree supplied: observed mirrors the histogram total, so coveragePct is self-referential (100% by construction) and is not per-instance coverage evidence",
    );
  }

  // Per class.
  const observedByClass: Record<string, number> = {};
  if (treeReading.flat) {
    for (const e of treeReading.flat) {
      if (e.className.length > 0) observedByClass[e.className] = (observedByClass[e.className] ?? 0) + 1;
    }
  }
  const catalog = Array.isArray(inp.catalogClasses)
    ? [...new Set(inp.catalogClasses.filter((c): c is string => typeof c === "string" && c.length > 0))]
    : [];
  const classNames = new Set<string>([
    ...Object.keys(byClassExpected).filter((c) => c.length > 0),
    ...Object.keys(observedByClass),
    ...catalog,
  ]);
  const perClass: PerClassReport[] = [...classNames].sort(codeUnitCompare).map((className) => {
    const exp = byClassExpected[className];
    // No flat tree (render payload): a matching uncapped census is the
    // only per-class evidence available, so mirror the histogram counts.
    const obs = treeReading.flat
      ? (observedByClass[className] ?? 0)
      : (exp ?? 0);
    const row: PerClassReport = { className, observed: obs };
    if (exp !== undefined) {
      row.expected = exp;
      row.missing = Math.max(0, exp - obs);
    }
    return row;
  });
  for (const c of catalog) {
    const row = perClass.find((r) => r.className === c);
    if (row && row.observed === 0) {
      caveats.push(`catalog class ${c} not observed in tree`);
    }
  }

  // Per service (prefer observed tree; else histogram byService).
  let byService: Record<string, number> | undefined;
  if (treeReading.flat && treeReading.flat.length > 0) {
    byService = groupCountsByService(treeReading.flat);
  } else {
    const hs = cleanCounts(hist?.byService);
    if (Object.keys(hs).length > 0) byService = hs;
  }

  // Property coverage -> caveats.
  let propertyCoveragePct: number | undefined;
  if (isPlainObject(inp.properties)) {
    const cov = propertyCoverage(inp.properties);
    if (cov && cov.total > 0) {
      propertyCoveragePct = cov.okPct;
      if (cov.errors > 0) {
        const topStr = cov.top.map((t) => `${t.name} (${t.count})`).join(", ");
        caveats.push(
          `property errors: ${cov.errors}/${cov.total} failed (${cov.okPct.toFixed(1)}% ok); top erroring properties: ${topStr}`,
        );
      }
    }
  }

  const status: "complete" | "partial" =
    !truncated && expected !== undefined && observed >= expected ? "complete" : "partial";

  const summary =
    `status=${status} observed=${observed} expected=${expected ?? "unknown"} ` +
    `coverage=${coveragePct === null ? "unknown" : `${coveragePct.toFixed(1)}%`} ` +
    `missing=${missingCount} truncated=${truncated}`;

  const totals: CompletenessTotals = { missingCount, coveragePct };
  if (histogramTotal !== undefined) totals.histogramTotal = histogramTotal;
  if (treeNodes !== undefined) totals.treeNodes = treeNodes;
  if (expected !== undefined) totals.expected = expected;
  totals.observed = observed;

  const report: CompletenessReport = {
    status,
    totals,
    perClass,
    truncated,
    caveats,
    summary,
    coverageBasis,
    coverageLabel,
  };
  if (byService !== undefined) report.byService = byService;
  if (propertyCoveragePct !== undefined) report.propertyCoveragePct = propertyCoveragePct;
  if (Object.keys(treeLimits).length > 0) report.treeLimits = treeLimits;
  return report;
}

// ------------------------------------------------------------------ render
function sortedCountsDesc(
  counts: Record<string, number> | undefined,
): Array<{ name: string; count: number }> {
  if (!counts) return [];
  return Object.entries(counts)
    .filter(([, n]) => typeof n === "number" && Number.isFinite(n))
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || codeUnitCompare(a.name, b.name));
}

/** Deterministic short text summary for LLM consumption. Never throws. */
export function renderExplorerSummary(report: CompletenessReport): string {
  const r: CompletenessReport = isPlainObject(report) ? report : {
    status: "partial",
    totals: { missingCount: 0, coveragePct: null },
    perClass: [],
    truncated: false,
    caveats: [],
    summary: "",
  };
  const t = isPlainObject(r.totals) ? r.totals : { missingCount: 0, coveragePct: null };
  const coverage =
    typeof t.coveragePct === "number" && Number.isFinite(t.coveragePct)
      ? `${t.coveragePct.toFixed(1)}%`
      : "unknown";
  const lines: string[] = [];
  lines.push(`Explorer completeness: ${r.status === "complete" ? "complete" : "partial"}`);
  lines.push(
    `Totals: histogram=${t.histogramTotal ?? "unknown"} treeNodes=${t.treeNodes ?? "unknown"} ` +
      `expected=${t.expected ?? "unknown"} observed=${t.observed ?? 0} ` +
      `missing=${typeof t.missingCount === "number" ? t.missingCount : 0} truncated=${r.truncated === true}`,
  );
  lines.push(
    `Coverage: ${coverage}` +
      (typeof t.coveragePct === "number" && typeof t.expected === "number" && typeof t.observed === "number"
        ? ` (${t.observed}/${t.expected})`
        : typeof t.coveragePct === "number"
          ? ""
          : " (no expected total)"),
  );
  if (typeof r.coverageBasis === "string" && r.coverageBasis !== "none") {
    lines.push(
      `Coverage basis: ${r.coverageBasis}` +
        (typeof r.coverageLabel === "string" && r.coverageLabel.length > 0 ? ` - ${r.coverageLabel}` : ""),
    );
  }
  const topClasses = sortedCountsDesc(
    Object.fromEntries(
      (Array.isArray(r.perClass) ? r.perClass : [])
        .filter((row) => isPlainObject(row) && typeof row.className === "string")
        .map((row) => [row.className as string, typeof row.observed === "number" ? row.observed : 0]),
    ),
  ).slice(0, 5);
  lines.push(
    topClasses.length > 0
      ? `Top classes: ${topClasses.map((c) => `${c.name}=${c.count}`).join(", ")}`
      : "Top classes: none",
  );
  const services = sortedCountsDesc(isPlainObject(r.byService) ? r.byService : undefined);
  // Summary stays short like Top classes above (full byService remains in
  // the report object); the dropped count is disclosed, never silent.
  const servicesShown = services.slice(0, 10);
  lines.push(
    services.length > 0
      ? `Services: ${servicesShown.map((s) => `${s.name}=${s.count}`).join(", ")}` +
          (services.length > servicesShown.length
            ? ` …(+${services.length - servicesShown.length} more)`
            : "")
      : "Services: unknown",
  );
  if (typeof r.propertyCoveragePct === "number" && Number.isFinite(r.propertyCoveragePct)) {
    lines.push(`Property coverage: ${r.propertyCoveragePct.toFixed(1)}% ok`);
  }
  const caveats = (Array.isArray(r.caveats) ? r.caveats : []).filter(
    (c): c is string => typeof c === "string",
  );
  if (caveats.length > 0) {
    lines.push("Caveats:");
    for (const c of caveats) lines.push(`- ${c}`);
  } else {
    lines.push("Caveats: none");
  }
  return lines.join("\n");
}
