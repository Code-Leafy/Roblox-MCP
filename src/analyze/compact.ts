// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Compact token-economy shaping transforms. Pure TS, never throws.
//
// Key legend (compact-v1):
//   n  = node name (string, always present; "" when missing/invalid)
//   c  = className (omitted when absent/empty)
//   kids = child CompactNode[] (omitted when empty)
//   p  = source path (omitted unless opts.includePath; see compactTree)
//   attributes/tags/childCount are deliberately dropped: paths are a
//   redundant prefix in a nested tree and the other fields are not needed
//   for a structural digest. Sibling order is preserved; every node is
//   visited (no silent truncation — callers paginate upstream).
//
// Inputs follow the treeRender node shape {name, class|className, path?,
// children?, ...} and the profile shapes from analyze/profile.ts
// (GameProfile.inventories / ProfileSummary.counts). All functions are
// defensive: garbage -> safe empty shapes.

export interface CompactNode {
  n: string;
  c?: string;
  /** Source path, present only when compactTree ran with includePath. */
  p?: string;
  kids?: CompactNode[];
}

export interface CompactTreeOptions {
  /**
   * Preserve each node's source `path` as `p`. Default false keeps the
   * compact-v1 digest path-free (paths are reconstructable from nesting,
   * except duplicate sibling names, where a preserved path avoids an
   * instance_find/instance_properties refetch by name). Opt-in only:
   * existing shape:"compact" callers get byte-identical output.
   */
  includePath?: boolean;
}

export interface CompactTree {
  format: "compact-v1";
  root: CompactNode;
  nodeCount: number;
  classHistogram: Record<string, number>;
}

export interface ExpandedNode {
  name: string;
  className?: string;
  /** Present only when the compact node carried a preserved path (`p`). */
  path?: string;
  children: ExpandedNode[];
}

export interface CompactCounts {
  scripts: number;
  remotes: number;
  urls: number;
  constants: number;
}

export interface CompactProfile {
  placeId?: string;
  name?: string;
  counts: CompactCounts;
  topRemotes?: string[];
  updatedAt?: string;
}

const EMPTY_COUNTS: CompactCounts = { scripts: 0, remotes: 0, urls: 0, constants: 0 };
const TOP_REMOTE_CAP = 10;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function safeString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function emptyTree(): CompactTree {
  return { format: "compact-v1", root: { n: "" }, nodeCount: 0, classHistogram: {} };
}

/** Normalize a treeRender-shaped payload into short-key nodes + a class histogram. */
export function compactTree(tree: unknown, opts?: CompactTreeOptions): CompactTree {
  const includePath = opts?.includePath === true;
  if (!isRecord(tree)) return emptyTree();
  try {
    let nodeCount = 0;
    const classHistogram: Record<string, number> = {};
    const ancestors = new Set<object>();

    const walk = (raw: unknown): CompactNode => {
      if (isRecord(raw) && ancestors.has(raw)) return { n: "" }; // cycle: skip
      const rec = isRecord(raw) ? raw : {};
      const owns = isRecord(raw);
      if (owns) ancestors.add(raw as object);
      try {
        const name = typeof rec.name === "string" ? rec.name : "";
        const classNameRaw = rec.class ?? rec.className ?? rec.ClassName ?? rec.Class;
        const className = safeString(classNameRaw);
        nodeCount += 1;
        if (className !== undefined && !UNSAFE_KEYS.has(className)) {
          classHistogram[className] = (classHistogram[className] ?? 0) + 1;
        }
        const out: CompactNode = { n: name };
        if (className !== undefined) out.c = className;
        if (includePath) {
          const path = safeString(rec.path);
          if (path !== undefined) out.p = path;
        }
        if (Array.isArray(rec.children)) {
          const kids: CompactNode[] = [];
          for (const child of rec.children as unknown[]) kids.push(walk(child));
          if (kids.length > 0) out.kids = kids;
        }
        return out;
      } finally {
        if (owns) ancestors.delete(raw as object);
      }
    };

    return { format: "compact-v1", root: walk(tree), nodeCount, classHistogram };
  } catch {
    return emptyTree();
  }
}

/** Rebuild a readable {name, className?, children:[]} tree from compact-v1. */
export function expandCompact(compact: unknown): ExpandedNode {
  const empty = (): ExpandedNode => ({ name: "", children: [] });
  try {
    if (!isRecord(compact)) return empty();
    const root = isRecord(compact.root) ? compact.root : compact;
    const ancestors = new Set<object>();
    const walk = (raw: unknown): ExpandedNode => {
      if (!isRecord(raw)) return empty();
      if (ancestors.has(raw)) return empty();
      const name = typeof raw.n === "string" ? raw.n : "";
      const className = safeString(raw.c);
      const out: ExpandedNode = { name, children: [] };
      if (className !== undefined) out.className = className;
      const path = safeString(raw.p) ?? safeString(raw.path);
      if (path !== undefined) out.path = path;
      if (Array.isArray(raw.kids)) {
        ancestors.add(raw);
        try {
          out.children = (raw.kids as unknown[]).map(walk);
        } finally {
          ancestors.delete(raw);
        }
      } else {
        out.children = [];
      }
      return out;
    };
    return walk(root);
  } catch {
    return empty();
  }
}

function arrayLength(v: unknown): number {
  return Array.isArray(v) ? v.length : 0;
}

function nonNegativeInt(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/** Counts-only digest of a GameProfile or an already-summarized profile. */
export function compactProfile(profile: unknown): CompactProfile {
  try {
    if (!isRecord(profile)) return { counts: { ...EMPTY_COUNTS } };
    const inv = isRecord(profile.inventories) ? profile.inventories : undefined;
    const counts = isRecord(profile.counts) ? profile.counts : undefined;
    const countOf = (kind: string, invKey: string): number => {
      const summarized = counts ? nonNegativeInt(counts[kind]) : 0;
      const fromInv = inv ? arrayLength(inv[invKey]) : 0;
      return Math.max(summarized, fromInv);
    };

    let constants = countOf("constants", "constants");
    if (isRecord(inv?.constants)) {
      constants = Math.max(
        constants,
        arrayLength(inv.constants.strings) + arrayLength(inv.constants.numbers),
      );
    } else if (counts) {
      constants = Math.max(
        constants,
        nonNegativeInt(counts["constants.strings"]) + nonNegativeInt(counts["constants.numbers"]),
      );
    }

    const out: CompactProfile = {
      counts: {
        scripts: countOf("scripts", "scripts"),
        remotes: countOf("remotes", "remotes"),
        urls: countOf("urls", "urls"),
        constants,
      },
    };
    const placeId = safeString(profile.placeId);
    if (placeId !== undefined) out.placeId = placeId;
    const name = safeString(profile.name) ?? safeString(profile.placeName);
    if (name === undefined && isRecord(profile.meta)) {
      const metaName = safeString(profile.meta.placeName) ?? safeString(profile.meta.name);
      if (metaName !== undefined) out.name = metaName;
    } else if (name !== undefined) {
      out.name = name;
    }
    const updatedAt = safeString(profile.updatedAt);
    if (updatedAt !== undefined) out.updatedAt = updatedAt;

    const remotes = inv ? inv.remotes : undefined;
    const topSource = Array.isArray(remotes)
      ? remotes
      : Array.isArray(profile.topRemotes)
        ? profile.topRemotes
        : undefined;
    if (topSource) {
      const top = topSource
        .filter((r): r is string => typeof r === "string" && r.length > 0)
        .slice(0, TOP_REMOTE_CAP);
      if (top.length > 0) out.topRemotes = top;
    }
    return out;
  } catch {
    return { counts: { ...EMPTY_COUNTS } };
  }
}

/** Guarded map: a throwing `pick` yields null for that item instead of throwing. */
export function compactList(items: unknown[], pick?: (item: unknown) => unknown): unknown[] {
  if (!Array.isArray(items)) return [];
  if (typeof pick !== "function") return items.slice();
  const out: unknown[] = [];
  for (const item of items) {
    try {
      out.push(pick(item));
    } catch {
      out.push(null);
    }
  }
  return out;
}
