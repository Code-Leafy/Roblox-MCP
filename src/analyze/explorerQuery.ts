// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Explorer query engine over instance-tree + property payloads.
// Pure TS, no I/O. Input tolerates loader `instance_tree` nodes
// ({name, class, path, children?, childCount?}) plus enriched variants
// carrying className / attributes|attrs / tags|tag / properties.
//
// Semantics (pinned):
// - Filters are AND-combined.
// - text: case-insensitive substring on name / className / path.
// - classes: exact className set membership (empty array matches nothing).
// - pathPrefix: literal `path.startsWith(prefix)`.
// - tag: exact membership in entry.tags (entries without tags never match).
// - attribute: entry must own the attribute; `value` (when the key is
//   present on the query) is compared by stable-JSON deep equality.
// - propertyEquals: effective properties are entry.properties merged with
//   query.propertiesByPath[path] (byPath wins per key); the property must
//   be present and stable-JSON deep-equal to `value`.
// - Sorting happens before pagination so pages are deterministic.
//   Default sort is by path ascending (code-unit), aligning with the
//   deterministic pre-pagination pin in treeFormat. name/className sorts
//   use lower-cased code-unit compare (treeFormat alpha pin); ties always
//   break by path ascending, then original flatten index. `desc` reverses
//   only the primary key, never the path tie-break. Sorting by a property
//   places entries missing that property last in both directions.
// - Invalid query arguments throw ExplorerQueryError (never a bare Error).

export interface FlatEntry {
  name: string;
  className: string;
  path: string;
  depth: number;
  childCount: number;
  attributes?: Record<string, unknown>;
  tags?: string[];
  properties?: Record<string, unknown>;
}

/** Tolerant input node shape (loader payload + enriched variants). */
export interface ExplorerTreeNode {
  name?: unknown;
  class?: unknown;
  className?: unknown;
  path?: unknown;
  children?: unknown;
  childCount?: unknown;
  attributes?: unknown;
  attrs?: unknown;
  tags?: unknown;
  tag?: unknown;
  properties?: unknown;
  propertyValues?: unknown;
  [key: string]: unknown;
}

export type ExplorerSortBy = "path" | "name" | "className" | "property";
export type ExplorerSortDir = "asc" | "desc";

export interface ExplorerSort {
  by: ExplorerSortBy;
  property?: string;
  dir?: ExplorerSortDir;
}

export interface ExplorerQuery {
  text?: string;
  classes?: string[];
  pathPrefix?: string;
  tag?: string;
  attribute?: { name: string; value?: unknown };
  propertyEquals?: { property: string; value: unknown };
  propertiesByPath?: Record<string, Record<string, unknown>>;
  sort?: ExplorerSort;
  limit?: number;
  offset?: number;
}

export interface ExplorerQueryResult {
  items: FlatEntry[];
  total: number;
  nextOffset?: number;
  truncated: boolean;
}

/** Typed validation error thrown for every invalid query argument. */
export class ExplorerQueryError extends Error {
  readonly code: string = "explorer-query-invalid";
  constructor(message: string) {
    super(message);
    this.name = "ExplorerQueryError";
  }
}

// ---------------------------------------------------------------- helpers
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Stable JSON: object keys sorted, JSON omission rules for undefined. */
export function stableStringify(value: unknown): string {
  const seen = new Set<object>();
  const enc = (v: unknown): string => {
    if (v === null) return "null";
    if (typeof v === "number") return Number.isFinite(v) ? JSON.stringify(v) : String(v);
    if (typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
    if (typeof v === "bigint") return `"${v.toString()}n"`;
    if (typeof v !== "object") return "null"; // undefined/function/symbol in value position
    if (seen.has(v)) return '"__circular__"';
    seen.add(v);
    try {
      if (Array.isArray(v)) return `[${v.map((item) => enc(item)).join(",")}]`;
      const parts: string[] = [];
      for (const k of Object.keys(v).sort(codeUnitCompare)) {
        const item = (v as Record<string, unknown>)[k];
        if (item === undefined || typeof item === "function" || typeof item === "symbol") {
          continue;
        }
        parts.push(`${JSON.stringify(k)}:${enc(item)}`);
      }
      return `{${parts.join(",")}}`;
    } finally {
      seen.delete(v);
    }
  };
  return enc(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

function extractAttrs(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const src = isPlainObject(raw.attributes)
    ? raw.attributes
    : isPlainObject(raw.attrs)
      ? raw.attrs
      : undefined;
  if (!src || Object.keys(src).length === 0) return undefined;
  return { ...src };
}

function extractTags(raw: Record<string, unknown>): string[] | undefined {
  const src = raw.tags !== undefined ? raw.tags : raw.tag;
  if (typeof src === "string") return src.length > 0 ? [src] : undefined;
  if (Array.isArray(src)) {
    const tags: string[] = [];
    for (const t of src) {
      if (typeof t === "string" && t.length > 0) tags.push(t);
      else if (typeof t === "number" || typeof t === "boolean") tags.push(String(t));
    }
    return tags.length > 0 ? tags : undefined;
  }
  return undefined;
}

function extractProperties(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const src = isPlainObject(raw.properties)
    ? raw.properties
    : isPlainObject(raw.propertyValues)
      ? raw.propertyValues
      : undefined;
  if (!src || Object.keys(src).length === 0) return undefined;
  return { ...src };
}

// ---------------------------------------------------------------- flatten
/**
 * Pre-order flatten. Malformed nodes are tolerated, never thrown on:
 * non-object nodes are skipped; missing/invalid name/class become "";
 * missing children means leaf; a valid numeric childCount (loader
 * depth-cut nodes) wins over the expanded children length. Cyclic
 * references are cut. Missing paths are derived by dot-joining names.
 */
export function flattenTree(tree: unknown): FlatEntry[] {
  const out: FlatEntry[] = [];
  const visit = (
    raw: unknown,
    depth: number,
    parentPath: string,
    ancestors: Set<object>,
  ): void => {
    if (!isPlainObject(raw)) return;
    if (ancestors.has(raw)) return;
    const name = typeof raw.name === "string" ? raw.name : "";
    const classRaw = raw.class ?? raw.className ?? raw.ClassName ?? raw.Class;
    const className = typeof classRaw === "string" ? classRaw : "";
    let path: string;
    if (typeof raw.path === "string" && raw.path.length > 0) {
      path = raw.path;
    } else if (depth === 0) {
      path = className === "DataModel" || name === "game" || name === "" ? "game" : `game.${name}`;
    } else {
      path = name === "" ? parentPath : `${parentPath}.${name}`;
    }
    const children = Array.isArray(raw.children) ? raw.children : undefined;
    const childCount =
      typeof raw.childCount === "number" && Number.isFinite(raw.childCount) && raw.childCount >= 0
        ? Math.floor(raw.childCount)
        : children !== undefined
          ? children.length
          : 0;
    const entry: FlatEntry = { name, className, path, depth, childCount };
    const attributes = extractAttrs(raw);
    if (attributes !== undefined) entry.attributes = attributes;
    const tags = extractTags(raw);
    if (tags !== undefined) entry.tags = tags;
    const properties = extractProperties(raw);
    if (properties !== undefined) entry.properties = properties;
    out.push(entry);
    if (children !== undefined && children.length > 0) {
      ancestors.add(raw);
      try {
        for (const child of children) visit(child, depth + 1, path, ancestors);
      } finally {
        ancestors.delete(raw);
      }
    }
  };
  if (Array.isArray(tree)) {
    for (const root of tree) visit(root, 0, "", new Set());
  } else {
    visit(tree, 0, "", new Set());
  }
  return out;
}

// ---------------------------------------------------------------- validation
function fail(message: string): never {
  throw new ExplorerQueryError(message);
}

const SORT_BYS: readonly string[] = ["path", "name", "className", "property"];

interface ValidatedQuery {
  text?: string;
  classes?: string[];
  pathPrefix?: string;
  tag?: string;
  attribute?: { name: string; hasValue: boolean; value?: unknown };
  propertyEquals?: { property: string; value: unknown };
  propertiesByPath?: Record<string, Record<string, unknown>>;
  sort?: ExplorerSort;
  limit?: number;
  offset: number;
}

function validateQuery(query: unknown): ValidatedQuery {
  if (query === undefined || query === null) return { offset: 0 };
  if (!isPlainObject(query)) fail("query must be an object");
  const q = query as Record<string, unknown>;
  const out: ValidatedQuery = { offset: 0 };

  if (q.text !== undefined) {
    if (typeof q.text !== "string") fail("query.text must be a string");
    out.text = q.text;
  }
  if (q.classes !== undefined) {
    if (!Array.isArray(q.classes) || q.classes.some((c) => typeof c !== "string")) {
      fail("query.classes must be an array of strings");
    }
    out.classes = q.classes as string[];
  }
  if (q.pathPrefix !== undefined) {
    if (typeof q.pathPrefix !== "string") fail("query.pathPrefix must be a string");
    out.pathPrefix = q.pathPrefix;
  }
  if (q.tag !== undefined) {
    if (typeof q.tag !== "string" || q.tag.length === 0) fail("query.tag must be a non-empty string");
    out.tag = q.tag;
  }
  if (q.attribute !== undefined) {
    if (!isPlainObject(q.attribute)) fail("query.attribute must be an object {name, value?}");
    const a = q.attribute as Record<string, unknown>;
    if (typeof a.name !== "string" || a.name.length === 0) {
      fail("query.attribute.name must be a non-empty string");
    }
    out.attribute = {
      name: a.name,
      hasValue: "value" in a,
      value: a.value,
    };
  }
  if (q.propertyEquals !== undefined) {
    if (!isPlainObject(q.propertyEquals)) fail("query.propertyEquals must be an object {property, value}");
    const p = q.propertyEquals as Record<string, unknown>;
    if (typeof p.property !== "string" || p.property.length === 0) {
      fail("query.propertyEquals.property must be a non-empty string");
    }
    if (!("value" in p)) fail("query.propertyEquals.value is required (may be null)");
    out.propertyEquals = { property: p.property, value: p.value };
  }
  if (q.propertiesByPath !== undefined) {
    if (!isPlainObject(q.propertiesByPath)) {
      fail("query.propertiesByPath must be a record of records");
    }
    for (const [path, props] of Object.entries(q.propertiesByPath)) {
      if (!isPlainObject(props)) fail(`query.propertiesByPath[${JSON.stringify(path)}] must be an object`);
    }
    out.propertiesByPath = q.propertiesByPath as Record<string, Record<string, unknown>>;
  }
  if (q.sort !== undefined) {
    if (!isPlainObject(q.sort)) fail("query.sort must be an object {by, property?, dir?}");
    const s = q.sort as Record<string, unknown>;
    if (typeof s.by !== "string" || !SORT_BYS.includes(s.by)) {
      fail('query.sort.by must be one of "path" | "name" | "className" | "property"');
    }
    if (s.dir !== undefined && s.dir !== "asc" && s.dir !== "desc") {
      fail('query.sort.dir must be "asc" or "desc"');
    }
    if (s.by === "property" && (typeof s.property !== "string" || s.property.length === 0)) {
      fail("query.sort.property must be a non-empty string when by is \"property\"");
    }
    if (s.property !== undefined && typeof s.property !== "string") {
      fail("query.sort.property must be a string");
    }
    out.sort = {
      by: s.by as ExplorerSortBy,
      property: typeof s.property === "string" ? s.property : undefined,
      dir: (s.dir as ExplorerSortDir | undefined) ?? "asc",
    };
  }
  if (q.limit !== undefined) {
    if (typeof q.limit !== "number" || !Number.isInteger(q.limit) || q.limit < 1) {
      fail("query.limit must be an integer >= 1");
    }
    out.limit = q.limit;
  }
  if (q.offset !== undefined) {
    if (typeof q.offset !== "number" || !Number.isInteger(q.offset) || q.offset < 0) {
      fail("query.offset must be an integer >= 0");
    }
    out.offset = q.offset;
  }
  return out;
}

// ---------------------------------------------------------------- query
function effectiveProperties(
  entry: FlatEntry,
  byPath: Record<string, Record<string, unknown>> | undefined,
): Record<string, unknown> | undefined {
  const extra = byPath !== undefined ? byPath[entry.path] : undefined;
  if (entry.properties === undefined && extra === undefined) return undefined;
  if (extra === undefined) return entry.properties;
  return { ...(entry.properties ?? {}), ...extra };
}

function comparePropertyValues(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number" && Number.isFinite(a) && Number.isFinite(b)) {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === "string" && typeof b === "string") return codeUnitCompare(a, b);
  if (typeof a === "boolean" && typeof b === "boolean") return a === b ? 0 : a ? 1 : -1;
  return codeUnitCompare(stableStringify(a), stableStringify(b));
}

interface IndexedEntry {
  entry: FlatEntry;
  props: Record<string, unknown> | undefined;
  index: number;
}

/**
 * Filter (AND), sort, then paginate a flattened tree.
 * Throws ExplorerQueryError on any invalid query argument.
 */
export function queryExplorer(tree: unknown, query?: ExplorerQuery): ExplorerQueryResult {
  const q = validateQuery(query);
  const flat = flattenTree(tree);
  let rows: IndexedEntry[] = flat.map((entry, index) => {
    const props = effectiveProperties(entry, q.propertiesByPath);
    const enriched: FlatEntry =
      props !== undefined && props !== entry.properties ? { ...entry, properties: props } : entry;
    return { entry: enriched, props, index };
  });

  const text = q.text !== undefined && q.text.length > 0 ? q.text.toLowerCase() : undefined;
  const classSet = q.classes !== undefined ? new Set(q.classes) : undefined;
  rows = rows.filter(({ entry, props }) => {
    if (text !== undefined) {
      const hit =
        entry.name.toLowerCase().includes(text) ||
        entry.className.toLowerCase().includes(text) ||
        entry.path.toLowerCase().includes(text);
      if (!hit) return false;
    }
    if (classSet !== undefined && !classSet.has(entry.className)) return false;
    if (q.pathPrefix !== undefined && !entry.path.startsWith(q.pathPrefix)) return false;
    if (q.tag !== undefined && !(entry.tags !== undefined && entry.tags.includes(q.tag))) return false;
    if (q.attribute !== undefined) {
      const attrs = entry.attributes;
      if (attrs === undefined || !Object.prototype.hasOwnProperty.call(attrs, q.attribute.name)) {
        return false;
      }
      if (q.attribute.hasValue && !deepEqual(attrs[q.attribute.name], q.attribute.value)) return false;
    }
    if (q.propertyEquals !== undefined) {
      if (props === undefined || !Object.prototype.hasOwnProperty.call(props, q.propertyEquals.property)) {
        return false;
      }
      if (!deepEqual(props[q.propertyEquals.property], q.propertyEquals.value)) return false;
    }
    return true;
  });

  const sort: ExplorerSort = q.sort ?? { by: "path", dir: "asc" };
  const dirSign = sort.dir === "desc" ? -1 : 1;
  rows.sort((x, y) => {
    let primary = 0;
    if (sort.by === "path") {
      primary = codeUnitCompare(x.entry.path, y.entry.path);
    } else if (sort.by === "name") {
      primary = codeUnitCompare(x.entry.name.toLowerCase(), y.entry.name.toLowerCase());
    } else if (sort.by === "className") {
      primary = codeUnitCompare(x.entry.className.toLowerCase(), y.entry.className.toLowerCase());
    } else {
      const prop = sort.property as string;
      const xv = x.props !== undefined && Object.prototype.hasOwnProperty.call(x.props, prop);
      const yv = y.props !== undefined && Object.prototype.hasOwnProperty.call(y.props, prop);
      if (!xv && !yv) primary = 0;
      else if (!xv) return 1; // missing always last, either direction
      else if (!yv) return -1;
      else primary = comparePropertyValues(x.props?.[prop], y.props?.[prop]);
    }
    if (primary !== 0) return primary * dirSign;
    const byPathTie = codeUnitCompare(x.entry.path, y.entry.path);
    if (byPathTie !== 0) return byPathTie;
    return x.index - y.index;
  });

  const total = rows.length;
  const offset = q.offset;
  const page =
    q.limit === undefined ? rows.slice(offset) : rows.slice(offset, offset + q.limit);
  const consumed = offset + page.length;
  const truncated = consumed < total;
  const result: ExplorerQueryResult = {
    items: page.map((r) => r.entry),
    total,
    truncated,
  };
  if (truncated) result.nextOffset = consumed;
  return result;
}

// ---------------------------------------------------------------- grouping
/** First path segment is the service, skipping a leading `game` root. */
export function serviceOf(entry: { path?: unknown }): string {
  const path = typeof entry?.path === "string" ? entry.path : "";
  const segments = path.split(".").filter((s) => s.length > 0);
  if (segments.length === 0) return "";
  if (segments[0] === "game") return segments[1] ?? "game";
  return segments[0] as string;
}

type Groupable = { className?: unknown; path?: unknown };

/**
 * Count by className (default) or, with by="service", by the first
 * path segment (see serviceOf). Insertion order follows item order.
 */
export function groupCounts(items: readonly Groupable[], by: "className" | "service" = "className"): Record<string, number> {
  const out: Record<string, number> = {};
  if (!Array.isArray(items)) return out;
  for (const item of items) {
    if (!isPlainObject(item)) continue;
    const key =
      by === "service"
        ? serviceOf(item)
        : typeof item.className === "string"
          ? item.className
          : "";
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

/** Count items by service (first path segment, skipping a `game` root). */
export function groupCountsByService(items: readonly Groupable[]): Record<string, number> {
  return groupCounts(items, "service");
}

/** Alias helper: count by service/first path segment. */
export function byService(items: readonly Groupable[]): Record<string, number> {
  return groupCounts(items, "service");
}
