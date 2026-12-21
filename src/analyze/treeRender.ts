// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Readable DataModel tree renderer: text/markdown, counts, attrs/tags,
// budgeted pagination with a resumable base64url cursor ({v,r,p,i,d,s}).
// Pure TS, never throws. Grammar/sorting/budgets follow
// treeFormat{} exactly:
//   budgets default depth 3 / nodes 150 / chars 12000,
//   hard caps 10 / 2000 / 48000, minimums 0 / 1 / 256.
// Input nodes tolerate loader instance_tree payloads plus tolerant
// variants: {name, class|className, path?, children?, childCount?,
// attributes|attrs?, tags?, truncated?}.

import { Buffer } from "node:buffer";

export type TreeFormat = "text" | "markdown";
export type TreeSortMode = "canonical" | "alpha" | "none";

export interface TreeRenderOptions {
  format?: TreeFormat;
  maxDepth?: number;
  maxNodes?: number;
  maxChars?: number;
  cursor?: string;
  includeAttributes?: boolean;
  includeTags?: boolean;
  /** Extra pinned options (aliases accepted for compatibility). */
  sort?: TreeSortMode;
  sortMode?: TreeSortMode;
  showAttrs?: boolean;
  showTags?: boolean;
  foldClasses?: string[];
  foldDepthThreshold?: number;
  foldThreshold?: number;
  indent?: number;
}

export interface TreeCursor {
  v: 1;
  r: string;
  p: string;
  i: number;
  d: number;
  s: TreeSortMode;
}

export interface TreeRenderStats {
  nodesRendered: number;
  totalNodesSeen: number;
  depthReached: number;
  errors: string[];
}

export interface TreeRenderResult {
  output: string;
  truncated: boolean;
  nextCursor?: string;
  format: TreeFormat;
  stats: TreeRenderStats;
  warnings: string[];
}

// ---------------------------------------------------------------- budgets
const DEFAULT_MAX_DEPTH = 3;
const DEFAULT_MAX_NODES = 150;
const DEFAULT_MAX_CHARS = 12000;
const HARD_MAX_DEPTH = 10;
const HARD_MAX_NODES = 2000;
const HARD_MAX_CHARS = 48000;
const MIN_MAX_CHARS = 256;
const DEFAULT_FOLD_THRESHOLD = 500;

function clampBudget(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return Math.min(max, Math.max(min, floored));
}

// ---------------------------------------------------------------- cursor
const SORT_MODES: readonly TreeSortMode[] = ["canonical", "alpha", "none"];

export function encodeCursor(cursor: {
  r?: unknown;
  p?: unknown;
  i?: unknown;
  d?: unknown;
  s?: unknown;
}): string {
  const s = SORT_MODES.includes(cursor.s as TreeSortMode)
    ? (cursor.s as TreeSortMode)
    : "canonical";
  const i =
    typeof cursor.i === "number" && Number.isFinite(cursor.i) && cursor.i >= 0
      ? Math.floor(cursor.i)
      : 0;
  const d =
    typeof cursor.d === "number" && Number.isFinite(cursor.d) && cursor.d >= 0
      ? Math.floor(cursor.d)
      : 0;
  let p = typeof cursor.p === "string" && cursor.p.length > 0 ? cursor.p : "game";
  if (p === "") p = "game";
  const payload: TreeCursor = {
    v: 1,
    r: typeof cursor.r === "string" ? cursor.r : "",
    p,
    i,
    d,
    s,
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function parseCursor(token: unknown): TreeCursor | null {
  try {
    if (typeof token !== "string" || token.length === 0) return null;
    const text = Buffer.from(token, "base64url").toString("utf8");
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const o = parsed as Record<string, unknown>;
    if (o.v !== 1) return null;
    if (typeof o.r !== "string") return null;
    if (typeof o.p !== "string" || o.p.length === 0) return null;
    if (typeof o.i !== "number" || !Number.isInteger(o.i) || o.i < 0) return null;
    if (typeof o.d !== "number" || !Number.isInteger(o.d) || o.d < 0) return null;
    if (!SORT_MODES.includes(o.s as TreeSortMode)) return null;
    return { v: 1, r: o.r, p: o.p, i: o.i, d: o.d, s: o.s as TreeSortMode };
  } catch {
    return null;
  }
}

// Aliases some callers may expect.
export const decodeCursor = parseCursor;

// ---------------------------------------------------------------- sorting
const SERVICE_ORDER: readonly string[] = [
  "Workspace",
  "Players",
  "Lighting",
  "MaterialService",
  "ReplicatedFirst",
  "ReplicatedStorage",
  "ServerScriptService",
  "ServerStorage",
  "StarterGui",
  "StarterPack",
  "StarterPlayer",
  "Teams",
  "SoundService",
  "Chat",
  "TextChatService",
  "LocalizationService",
  "TestService",
];

const BAND_CONTAINERS = new Set([
  "Folder",
  "Model",
  "Configuration",
  "Actor",
  "WorldModel",
]);
const BAND_SCRIPTS = new Set(["Script", "LocalScript", "ModuleScript"]);
const BAND_REMOTES = new Set([
  "RemoteEvent",
  "UnreliableRemoteEvent",
  "RemoteFunction",
  "BindableEvent",
  "BindableFunction",
]);

function bandOf(className: string): number {
  if (BAND_CONTAINERS.has(className)) return 0;
  if (BAND_SCRIPTS.has(className)) return 1;
  if (BAND_REMOTES.has(className)) return 2;
  return 3;
}

function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function alphaCompare(a: NormNode, b: NormNode): number {
  const byName = codeUnitCompare(
    a.name.toLowerCase(),
    b.name.toLowerCase(),
  );
  return byName !== 0 ? byName : a.origIndex - b.origIndex;
}

// ---------------------------------------------------------------- internal
interface NormNode {
  name: string;
  className: string;
  rawPath: string;
  logicalPath: string;
  plainPath: string;
  children: NormNode[];
  childrenPresent: boolean;
  rawChildArrayLength: number;
  direct: number;
  childCountValid: number | undefined;
  attrs: Record<string, unknown> | undefined;
  tags: string[] | undefined;
  truncatedFlag: boolean;
  origIndex: number;
  subtreeCount: number;
  depth: number; // absolute depth from the payload root (root = 0)
  parent: NormNode | null;
}

interface Entry {
  node: NormNode;
  parentNode: NormNode | null;
  parentEntry: Entry | null;
  relDepth: number; // page-relative: root=0, or anchor's children=1
  indexInParent: number;
  isRootEntry: boolean;
  expanded: boolean;
  collapsed: boolean;
  descendants: number;
  showSigma: boolean;
  belowTruncated: boolean;
  directTruncated: boolean;
  inputTruncatedBelow: boolean;
  childrenEntries: Entry[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function extractAttrs(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const src = isPlainObject(raw.attributes)
    ? raw.attributes
    : isPlainObject(raw.attrs)
      ? raw.attrs
      : Array.isArray(raw.attributes)
        ? raw.attributes
        : Array.isArray(raw.attrs)
          ? raw.attrs
          : undefined;
  if (src === undefined) return undefined;
  if (Array.isArray(src)) {
    const out: Record<string, unknown> = {};
    for (const item of src) {
      if (Array.isArray(item) && item.length >= 2 && typeof item[0] === "string") {
        out[item[0]] = item[1];
      } else if (isPlainObject(item)) {
        const k = typeof item.name === "string" ? item.name : item.key;
        if (typeof k === "string") out[k] = "value" in item ? item.value : item.v;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  return Object.keys(src).length > 0 ? src : undefined;
}

function extractTags(raw: Record<string, unknown>): string[] | undefined {
  const src = raw.tags !== undefined ? raw.tags : raw.tag;
  if (src === undefined) return undefined;
  if (typeof src === "string") return src.length > 0 ? [src] : undefined;
  if (Array.isArray(src)) {
    const tags: string[] = [];
    for (const t of src) {
      if (
        typeof t === "string" ||
        typeof t === "number" ||
        typeof t === "boolean"
      ) {
        tags.push(String(t));
      }
    }
    return tags.length > 0 ? tags : undefined;
  }
  return undefined;
}

function sortChildren(
  children: NormNode[],
  mode: TreeSortMode,
  isDataModelRoot: boolean,
): NormNode[] {
  if (mode === "none") return children.slice();
  const arr = children.slice();
  if (mode === "alpha") {
    arr.sort(alphaCompare);
    return arr;
  }
  // canonical
  if (isDataModelRoot) {
    const rank = (n: NormNode): number => {
      const idx = SERVICE_ORDER.indexOf(n.className);
      // Known services keep SERVICE_ORDER; unknowns sort after, by alpha.
      return idx >= 0 ? idx : SERVICE_ORDER.length;
    };
    arr.sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      return alphaCompare(a, b);
    });
    return arr;
  }
  arr.sort((a, b) => {
    const ba = bandOf(a.className);
    const bb = bandOf(b.className);
    if (ba !== bb) return ba - bb;
    return alphaCompare(a, b);
  });
  return arr;
}

// ---------------------------------------------------------------- rendering helpers
function truncName(name: string): string {
  return name.length > 200 ? `${name.slice(0, 200)}…` : name;
}

function formatAttrValue(v: unknown): string {
  if (v === null || v === undefined) return "nil";
  if (typeof v === "string") {
    const t = v.length > 40 ? `${v.slice(0, 40)}…` : v;
    return JSON.stringify(t);
  }
  if (typeof v === "number") return Number.isFinite(v) ? JSON.stringify(v) : String(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  try {
    const s = JSON.stringify(v);
    if (typeof s === "string") {
      return s.length > 40 ? JSON.stringify(`${s.slice(0, 40)}…`) : s;
    }
  } catch {
    /* fall through */
  }
  const str = String(v);
  return JSON.stringify(str.length > 40 ? `${str.slice(0, 40)}…` : str);
}

function attrsString(node: NormNode): string | undefined {
  if (!node.attrs) return undefined;
  const keys = Object.keys(node.attrs).sort(codeUnitCompare);
  if (keys.length === 0) return undefined;
  return `[${keys.map((k) => `${k}=${formatAttrValue(node.attrs?.[k])}`).join(",")}]`;
}

const TAG_BARE = /^[A-Za-z0-9_.-]+$/;
function tagsString(node: NormNode): string | undefined {
  if (!node.tags || node.tags.length === 0) return undefined;
  const tags = node.tags.slice().sort(codeUnitCompare);
  return `(${tags.map((t) => (TAG_BARE.test(t) ? t : JSON.stringify(t))).join(",")})`;
}

// ---------------------------------------------------------------- main
export function renderTree(
  tree: unknown,
  opts: TreeRenderOptions = {},
): TreeRenderResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  try {
    return renderTreeInner(tree, opts ?? {}, errors, warnings);
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
    warnings.push("render-error");
    return {
      output: "",
      truncated: false,
      format: opts && opts.format === "markdown" ? "markdown" : "text",
      stats: { nodesRendered: 0, totalNodesSeen: 0, depthReached: 0, errors },
      warnings,
    };
  }
}

function renderTreeInner(
  tree: unknown,
  opts: TreeRenderOptions,
  errors: string[],
  warnings: string[],
): TreeRenderResult {
  const format: TreeFormat = opts.format === "markdown" ? "markdown" : "text";
  const maxDepth = clampBudget(opts.maxDepth, DEFAULT_MAX_DEPTH, 0, HARD_MAX_DEPTH);
  const maxNodes = clampBudget(opts.maxNodes, DEFAULT_MAX_NODES, 1, HARD_MAX_NODES);
  const maxChars = clampBudget(opts.maxChars, DEFAULT_MAX_CHARS, MIN_MAX_CHARS, HARD_MAX_CHARS);
  const includeAttributes = Boolean(opts.includeAttributes ?? opts.showAttrs ?? false);
  const includeTags = Boolean(opts.includeTags ?? opts.showTags ?? false);
  const foldClasses = new Set(
    (Array.isArray(opts.foldClasses) ? opts.foldClasses : []).filter(
      (c): c is string => typeof c === "string",
    ),
  );
  const foldThresholdRaw = opts.foldThreshold ?? opts.foldDepthThreshold;
  const foldThreshold =
    typeof foldThresholdRaw === "number" && Number.isFinite(foldThresholdRaw)
      ? Math.floor(foldThresholdRaw)
      : DEFAULT_FOLD_THRESHOLD;
  // Indent is a budget like the others above: clamp it so a huge value
  // cannot blow the char budget via lines/markers (or throw in repeat()).
  const indentRaw =
    typeof opts.indent === "number" && Number.isFinite(opts.indent) && opts.indent >= 0
      ? opts.indent
      : undefined;
  const textIndentSize = clampBudget(indentRaw, 2, 0, 8);

  const optSort: TreeSortMode = SORT_MODES.includes(
    (opts.sort ?? opts.sortMode) as TreeSortMode,
  )
    ? ((opts.sort ?? opts.sortMode) as TreeSortMode)
    : "canonical";

  // Cursor pre-parse: effective sort must match the sort that produced `i`.
  let cursor: TreeCursor | null = null;
  let staleCursor = false;
  if (opts.cursor !== undefined && opts.cursor !== null && opts.cursor !== "") {
    cursor = parseCursor(opts.cursor);
    if (cursor === null) {
      staleCursor = true;
      warnings.push("stale-cursor");
      errors.push("stale-cursor");
    }
  }
  const effectiveSort: TreeSortMode = cursor ? cursor.s : optSort;

  // ---------------- normalize (never throws on bad nodes; skips them)
  let totalNodesSeen = 0;
  const byPath = new Map<string, NormNode>();
  let rootNorm: NormNode | null = null;
  let rootRawPath: string | undefined;
  let rootCursorR = "";

  const register = (node: NormNode): void => {
    byPath.set(node.logicalPath, node);
    if (node.rawPath.length > 0 && !byPath.has(node.rawPath)) {
      byPath.set(node.rawPath, node);
    }
    if (!byPath.has(node.plainPath)) byPath.set(node.plainPath, node);
  };

  const normalize = (
    raw: unknown,
    parentLogical: string,
    parentPlain: string,
    origIndex: number,
    siblingCounts: Map<string, number> | null,
    isRoot: boolean,
    ancestors: Set<object>,
    depth: number,
    parentNode: NormNode | null,
  ): NormNode | null => {
    if (!isPlainObject(raw)) {
      errors.push("skipped non-object node");
      return null;
    }
    if (ancestors.has(raw)) {
      errors.push("skipped cyclic node");
      return null;
    }
    const nameRaw = raw.name;
    const classRaw = raw.class ?? raw.className ?? raw.ClassName ?? raw.Class;
    if (
      typeof nameRaw !== "string" ||
      typeof classRaw !== "string" ||
      classRaw.length === 0
    ) {
      errors.push("skipped node with missing/invalid name or class");
      return null;
    }
    const name = nameRaw;
    const className = classRaw;

    let rawPath = "";
    if (typeof raw.path === "string") rawPath = raw.path;
    else if (raw.path !== undefined) errors.push("node path not a string; ignored");

    let logicalPath: string;
    let plainPath: string;
    if (isRoot) {
      if (rawPath.length > 0) logicalPath = rawPath;
      else if (className === "DataModel" || name === "game") logicalPath = "game";
      else logicalPath = `game.${name}`;
      plainPath = logicalPath;
      rootRawPath = typeof raw.path === "string" ? raw.path : undefined;
      rootCursorR =
        typeof raw.path === "string"
          ? raw.path
          : logicalPath === "game"
            ? ""
            : logicalPath;
    } else {
      plainPath = `${parentPlain}.${name}`;
      let segment = name;
      if (siblingCounts) {
        const count = siblingCounts.get(name) ?? 0;
        if (count > 1) {
          const k = (siblingCounts.get(`\u0000seen:${name}`) ?? 0) + 1;
          siblingCounts.set(`\u0000seen:${name}`, k);
          segment = `${name}[${k}]`;
        }
      }
      logicalPath = `${parentLogical}.${segment}`;
    }

    let childrenPresent = false;
    let rawChildren: unknown[] = [];
    let rawChildArrayLength = 0;
    if (raw.children !== undefined) {
      if (Array.isArray(raw.children)) {
        childrenPresent = true;
        rawChildren = raw.children;
        rawChildArrayLength = raw.children.length;
      } else {
        errors.push("node children not an array; treated as leaf");
      }
    }

    let childCountValid: number | undefined;
    if (typeof raw.childCount === "number" && Number.isFinite(raw.childCount) && raw.childCount >= 0) {
      childCountValid = Math.floor(raw.childCount);
    } else if (raw.childCount !== undefined) {
      errors.push("node childCount invalid; ignored");
    }

    const node: NormNode = {
      name,
      className,
      rawPath,
      logicalPath,
      plainPath,
      children: [],
      childrenPresent,
      rawChildArrayLength,
      direct: 0,
      childCountValid,
      attrs: extractAttrs(raw),
      tags: extractTags(raw),
      truncatedFlag: raw.truncated === true,
      origIndex,
      subtreeCount: 1,
      depth,
      parent: parentNode,
    };
    totalNodesSeen += 1;
    register(node);

    if (childrenPresent && rawChildren.length > 0) {
      // Pre-count same-name siblings (original order) for Name[k] segments.
      const counts = new Map<string, number>();
      for (const c of rawChildren) {
        if (isPlainObject(c) && typeof c.name === "string") {
          counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
        }
      }
      ancestors.add(raw);
      const kids: NormNode[] = [];
      for (let idx = 0; idx < rawChildren.length; idx += 1) {
        const child = normalize(
          rawChildren[idx],
          logicalPath,
          plainPath,
          idx,
          counts,
          false,
          ancestors,
          depth + 1,
          node,
        );
        if (child) kids.push(child);
      }
      ancestors.delete(raw);
      const isDmRoot = isRoot && logicalPath === "game";
      node.children = sortChildren(kids, effectiveSort, isDmRoot);
      node.subtreeCount = 1 + kids.reduce((sum, k) => sum + k.subtreeCount, 0);
    }

    node.direct =
      childCountValid !== undefined
        ? childCountValid
        : childrenPresent
          ? node.children.length
          : 0;
    return node;
  };

  rootNorm = normalize(tree, "", "", 0, null, true, new Set(), 0, null);
  if (!rootNorm) {
    return {
      output: "",
      truncated: false,
      format,
      stats: { nodesRendered: 0, totalNodesSeen: 0, depthReached: 0, errors },
      warnings,
    };
  }
  const root: NormNode = rootNorm;
  void rootRawPath;

  // ---------------- choose anchor / start entries
  // Pure-TS resume scans the full pre-order list from the first unemitted
  // node. Invariant: absoluteLimit = depth(parent) + cursor.d, so after
  // the anchor subtree finishes, following ancestor siblings continue
  // (pages union == full render; the bridge-only resume in the pin
  // cannot see those siblings, but a pure renderer with the whole tree
  // in hand can and must for a gap-free round-trip).
  const cursorMode = cursor !== null && !staleCursor;
  let anchor: NormNode = root;
  let startNode: NormNode | null = null;
  let headerLine: string | undefined;
  let absoluteLimit = maxDepth; // expand while absDepth < absoluteLimit
  let footerDepth = maxDepth;

  if (cursorMode && cursor) {
    const found = byPath.get(cursor.p);
    if (!found) {
      staleCursor = true;
      warnings.push("stale-cursor");
      errors.push("stale-cursor");
      anchor = root;
      absoluteLimit = maxDepth;
      footerDepth = maxDepth;
    } else {
      anchor = found;
      absoluteLimit = anchor.depth + cursor.d;
      footerDepth = cursor.d;
      headerLine =
        format === "text"
          ? `# continued from ${cursor.p} child#${cursor.i} depth<=${cursor.d}`
          : `## continued — \`${cursor.p}\` children #${cursor.i}+ (depth ≤ ${cursor.d})`;
      // First unemitted node: anchor's sorted child #i, else the next
      // pre-order successor after the anchor subtree (walk up parents).
      startNode = anchor.children[cursor.i] ?? null;
      if (!startNode) {
        let cur: NormNode | null = anchor;
        while (cur && cur.parent) {
          const sibs = cur.parent.children;
          const at = sibs.indexOf(cur);
          if (at >= 0 && at + 1 < sibs.length) {
            startNode = sibs[at + 1] as NormNode;
            break;
          }
          cur = cur.parent;
        }
      }
    }
  }
  const effectiveCursorMode = cursorMode && !staleCursor && headerLine !== undefined;
  if (!effectiveCursorMode) headerLine = undefined;
  // Back-compat name used below for the absolute expansion limit.
  const expandLimit = absoluteLimit;
  const pageBaseDepth =
    effectiveCursorMode && startNode ? startNode.depth : 0;

  // ---------------- build preorder entries (full list, then slice)
  const allEntries: Entry[] = [];

  const isFolded = (node: NormNode): boolean => {
    if (foldClasses.has(node.className)) return true;
    if (foldThreshold !== 0 && node.direct > foldThreshold) return true;
    return false;
  };

  const visit = (
    node: NormNode,
    relDepth: number,
    parentNode: NormNode | null,
    parentEntry: Entry | null,
    indexInParent: number,
    isRootEntry: boolean,
  ): Entry => {
    const folded = isFolded(node);
    const expanded =
      relDepth < expandLimit && !folded && node.childrenPresent;
    const entry: Entry = {
      node,
      parentNode,
      parentEntry,
      relDepth,
      indexInParent,
      isRootEntry,
      expanded,
      collapsed:
        node.direct > 0 &&
        (!expanded ||
          folded ||
          relDepth >= expandLimit),
      descendants: 0,
      showSigma: false,
      belowTruncated: false,
      directTruncated: false,
      inputTruncatedBelow: false,
      childrenEntries: [],
    };
    // `collapsed` only when children exist in reality but are not listed:
    // depth cap, fold, or loader cut (children absent with direct>0).
    // An expanded node with an (empty) children array is not collapsed.
    if (expanded) entry.collapsed = false;
    allEntries.push(entry);
    if (expanded) {
      node.children.forEach((child, idx) => {
        const childEntry = visit(child, relDepth + 1, node, entry, idx, false);
        entry.childrenEntries.push(childEntry);
      });
    }
    return entry;
  };

  visit(root, 0, null, null, 0, true);

  // Bottom-up descendants + input-truncation propagation (reverse preorder
  // guarantees children processed before parents).
  for (let i = allEntries.length - 1; i >= 0; i -= 1) {
    const e = allEntries[i] as Entry;
    const n = e.node;
    let desc = 0;
    let truncBelow = n.truncatedFlag;
    if (e.expanded) {
      for (const c of e.childrenEntries) {
        desc += 1 + c.descendants;
        if (c.inputTruncatedBelow) truncBelow = true;
      }
      if (n.childrenPresent && n.direct > n.rawChildArrayLength) truncBelow = true;
      // Skipped bad children also make the Σ a lower bound.
      if (n.childrenPresent && n.children.length < n.rawChildArrayLength) {
        // Only counts as truncation when the shortfall is not plain depth
        // folding of the child itself (bad nodes were skipped entirely).
        truncBelow = truncBelow || n.children.length < n.rawChildArrayLength;
      }
    }
    e.descendants = desc;
    e.inputTruncatedBelow = truncBelow;
    e.belowTruncated = truncBelow;
    e.showSigma = e.expanded && desc > 0 && !e.isRootEntry;
  }

  // Page entries: full pre-order from the first unemitted node onward.
  const startAt = (() => {
    if (!effectiveCursorMode || !startNode) {
      return effectiveCursorMode ? allEntries.length : 0;
    }
    const at = allEntries.findIndex((e) => e.node === startNode);
    return at >= 0 ? at : allEntries.length;
  })();
  const entries: Entry[] = allEntries.slice(startAt);

  const anchorFetched = effectiveCursorMode ? anchor.subtreeCount : root.subtreeCount;
  const anchorInputTruncated = effectiveCursorMode
    ? entries.some((e) => e.inputTruncatedBelow) ||
      anchor.truncatedFlag ||
      (anchor.childrenPresent && anchor.direct > anchor.rawChildArrayLength)
    : root.truncatedFlag ||
      entries.some((e) => e.inputTruncatedBelow);

  // ---------------- line builders
  const rootLabel = (): string => {
    if (root.logicalPath === "game") return "game";
    return root.rawPath.length > 0 ? root.rawPath : root.logicalPath;
  };

  const textLine = (e: Entry): string => {
    const units = effectiveCursorMode
      ? Math.max(0, e.relDepth - pageBaseDepth)
      : e.relDepth;
    const indent = " ".repeat(textIndentSize * units);
    if (e.isRootEntry) {
      return `${indent}${truncName(e.node.className)} ${JSON.stringify(truncName(e.node.name))} ×${e.node.direct}${e.collapsed ? " …" : ""}`;
    }
    let line = `${indent}${truncName(e.node.className)} ${JSON.stringify(truncName(e.node.name))}`;
    if (includeAttributes) {
      const a = attrsString(e.node);
      if (a) line += ` ${a}`;
    }
    if (includeTags) {
      const t = tagsString(e.node);
      if (t) line += ` ${t}`;
    }
    line += ` ×${e.node.direct}${e.directTruncated ? "+" : ""}`;
    if (e.showSigma) line += ` Σ${e.descendants}${e.belowTruncated ? "+" : ""}`;
    if (e.collapsed) line += " …";
    return line;
  };

  const markdownLine = (e: Entry): string => {
    if (e.isRootEntry) {
      const label = rootLabel();
      const kind =
        root.className === "DataModel" || root.logicalPath === "game"
          ? "DataModel"
          : truncName(root.className);
      return `## \`${label}\` — ${kind} ×${e.node.direct}${e.collapsed ? " …" : ""}`;
    }
    const units = effectiveCursorMode
      ? Math.max(0, e.relDepth - pageBaseDepth)
      : Math.max(0, e.relDepth - 1);
    const indent = "  ".repeat(units);
    let line = `${indent}- \`${truncName(e.node.className)}\` ${JSON.stringify(truncName(e.node.name))} ×${e.node.direct}`;
    if (e.showSigma) line += ` Σ${e.descendants}${e.belowTruncated ? "+" : ""}`;
    if (includeAttributes) {
      const a = attrsString(e.node);
      if (a) line += ` ${a}`;
    }
    if (includeTags) {
      const t = tagsString(e.node);
      if (t) line += ` ${t}`;
    }
    if (e.collapsed) line += " …";
    return line;
  };

  const lineOf = (e: Entry): string =>
    format === "markdown" ? markdownLine(e) : textLine(e);

  const markerLineFor = (next: Entry): string => {
    const units = effectiveCursorMode
      ? Math.max(0, next.relDepth - pageBaseDepth)
      : next.relDepth;
    return `${" ".repeat(textIndentSize * units)}… (truncated at maxNodes)`;
  };

  const cursorFor = (next: Entry): string => {
    const parentNode = next.parentNode ?? root;
    // d = remaining expansion depth below the parent, absolute-depth
    // based so resume preserves the original absolute limit anywhere
    // in the ancestor chain (invariant: depth(parent) + d = limit).
    const d = Math.max(0, expandLimit - parentNode.depth);
    return encodeCursor({
      r: rootCursorR,
      p: parentNode.logicalPath.length > 0 ? parentNode.logicalPath : "game",
      i: next.indexInParent,
      d,
      s: effectiveSort,
    });
  };

  const footerLine = (
    emitted: number,
    truncatedFlag: boolean,
    nextCursor: string | undefined,
  ): string => {
    if (format === "markdown") {
      return `_nodes ${emitted}/${anchorFetched} · truncated=${truncatedFlag}${
        nextCursor ? ` · next=${nextCursor}` : ""
      }_`;
    }
    return `# nodes ${emitted}/${anchorFetched} · depth ${footerDepth} · sort ${effectiveSort} · truncated=${truncatedFlag}${
      nextCursor ? ` · next=${nextCursor}` : ""
    }`;
  };

  // Mutation delta (extra chars) if the page stops before `next`:
  // Σ+ on emitted Σ-bearing ancestors, ×N+ on the emitted parent (text).
  const mutationDeltaFor = (next: Entry, emittedEndExclusive: number): number => {
    let delta = 0;
    const emittedSet = new Set<Entry>();
    for (let k = 0; k < emittedEndExclusive; k += 1) {
      const en = entries[k];
      if (en) emittedSet.add(en);
    }
    let cur: Entry | null = next.parentEntry;
    while (cur) {
      if (emittedSet.has(cur)) {
        if (cur.showSigma && !cur.belowTruncated) delta += 1;
      }
      cur = cur.parentEntry;
    }
    if (format === "text" && next.parentEntry && emittedSet.has(next.parentEntry)) {
      if (!next.parentEntry.directTruncated && !next.parentEntry.isRootEntry) delta += 1;
      else if (!next.parentEntry.directTruncated && next.parentEntry.isRootEntry) {
        // Root line is `×N` as well; its ×N+ is still one char.
        delta += 1;
      }
    }
    return delta;
  };

  // ---------------- select emitted entries under node/char budgets
  const baseLines: string[] = [];
  if (headerLine !== undefined) baseLines.push(headerLine);
  let cumulative = headerLine !== undefined ? headerLine.length : 0;
  let emittedCount = 0;
  let stopIndex = entries.length; // first unemitted entry index
  let stoppedDueBudget = false;

  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx] as Entry;
    if (emittedCount >= maxNodes && emittedCount >= 1) {
      stopIndex = idx;
      stoppedDueBudget = true;
      break;
    }
    const line = lineOf(entry);
    const tentative = cumulative + (baseLines.length > 0 ? 1 : 0) + line.length;
    if (emittedCount >= 1) {
      // Project total length if we stop right after this entry.
      const nextEntry = entries[idx + 1];
      let projected: number;
      if (nextEntry) {
        const cur = cursorFor(nextEntry);
        const footer = footerLine(emittedCount + 1, true, cur);
        let total = tentative + 1 + footer.length;
        total += mutationDeltaFor(nextEntry, idx + 1);
        if (format === "text") total += 1 + markerLineFor(nextEntry).length;
        projected = total;
      } else {
        const footer = footerLine(emittedCount + 1, anchorInputTruncated, undefined);
        projected = tentative + 1 + footer.length;
      }
      if (projected > maxChars) {
        stopIndex = idx;
        stoppedDueBudget = true;
        break;
      }
    }
    baseLines.push(line);
    cumulative = tentative;
    emittedCount += 1;
  }
  if (stopIndex === entries.length && emittedCount < entries.length) {
    // Loop ended without break but not everything emitted cannot happen;
    // keep defensive consistency.
    stopIndex = emittedCount;
  }
  if (emittedCount === 0 && entries.length > 0) {
    // Soft floor of 1 is guaranteed by the loop (first entry always taken).
    stopIndex = Math.min(1, entries.length);
    emittedCount = stopIndex;
  }

  const hasMore = stopIndex < entries.length;
  const truncated = stoppedDueBudget || hasMore || anchorInputTruncated;
  let nextCursor: string | undefined;
  const nextEntry = hasMore ? entries[stopIndex] : undefined;

  // Apply pagination truncation mutations to emitted ancestors.
  if (nextEntry && stoppedDueBudget) {
    let cur: Entry | null = nextEntry.parentEntry;
    const emittedSet = new Set(entries.slice(0, emittedCount));
    while (cur) {
      if (emittedSet.has(cur) && cur.showSigma) cur.belowTruncated = true;
      cur = cur.parentEntry;
    }
    if (format === "text" && nextEntry.parentEntry && emittedSet.has(nextEntry.parentEntry)) {
      nextEntry.parentEntry.directTruncated = true;
    } else if (nextEntry.parentEntry && emittedSet.has(nextEntry.parentEntry) && nextEntry.parentEntry.showSigma) {
      nextEntry.parentEntry.belowTruncated = true;
    }
    nextCursor = cursorFor(nextEntry);
  } else if (nextEntry) {
    nextCursor = cursorFor(nextEntry);
  }
  if (!hasMore) nextCursor = undefined;

  // ---------------- assemble output
  const outLines: string[] = [];
  if (headerLine !== undefined) outLines.push(headerLine);
  for (let k = 0; k < emittedCount; k += 1) {
    const en = entries[k];
    if (en) outLines.push(lineOf(en));
  }
  if (nextEntry && stoppedDueBudget && format === "text") {
    outLines.push(markerLineFor(nextEntry));
  }
  outLines.push(footerLine(emittedCount, truncated, nextCursor));
  const output = outLines.join("\n");

  let depthReached = 0;
  for (let k = 0; k < emittedCount; k += 1) {
    const en = entries[k];
    if (!en) continue;
    const d = effectiveCursorMode
      ? Math.max(0, en.relDepth - pageBaseDepth)
      : en.relDepth;
    if (d > depthReached) depthReached = d;
  }

  const result: TreeRenderResult = {
    output,
    truncated,
    format,
    stats: {
      nodesRendered: emittedCount,
      totalNodesSeen,
      depthReached,
      errors,
    },
    warnings,
  };
  if (nextCursor !== undefined) result.nextCursor = nextCursor;
  return result;
}
