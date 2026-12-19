// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Diff two script-profile snapshots passed in as DATA.
//
// Pure: no I/O, no timers, no bridge/client access. Snapshots are script
// inventories shaped like `{ path, hash }` entries (the GameProfileStore
// history `values` idea with a hash per script), accepted as:
//   - an array of { path, hash } entries
//   - a record mapping path -> hash
//   - a wrapper object { scripts: <either of the above> }
//
// Result:
//   - added   : path present only in `after` (with its after hash)
//   - removed : path present only in `before` (with its before hash)
//   - changed : path present in both with a different hash (before/after hashes)
//   - all three lists are sorted by path (UTF-16 code unit order)
//   - totals are honest: addedCount/removedCount/changedCount always reflect
//     the full list lengths even when `maxEntries` caps the returned arrays
//     (per-list `truncated` flags say what was cut).
//   - malformed entries (non-object, non-string/empty path or hash) are
//     ignored and counted, never thrown on. Duplicate paths in one snapshot
//     resolve last-wins and are reported in duplicatePaths.
//
// Erasable TypeScript only.

export interface ScriptEntry {
  path: string;
  hash: string;
}

export interface ScriptChange {
  path: string;
  beforeHash: string;
  afterHash: string;
}

export type ScriptSnapshotInput =
  | readonly ScriptEntry[]
  | Readonly<Record<string, string>>
  | {
      readonly scripts: readonly ScriptEntry[] | Readonly<Record<string, string>>;
    };

export interface NormalizedScriptSnapshot {
  /** Valid distinct path -> hash entries (last duplicate wins). */
  entries: Map<string, string>;
  /** Invalid entries ignored while reading the snapshot. */
  malformed: number;
  /** Paths seen more than once (each listed once, sorted). */
  duplicatePaths: string[];
}

export interface ScriptDiffOptions {
  /** Cap per returned list (default: uncapped). Counts stay honest. */
  maxEntries?: number;
}

export interface ScriptDiffResult {
  added: ScriptEntry[];
  removed: ScriptEntry[];
  changed: ScriptChange[];
  addedCount: number;
  removedCount: number;
  changedCount: number;
  unchangedCount: number;
  beforeCount: number;
  afterCount: number;
  /** True when there are no additions, removals or hash changes. */
  identical: boolean;
  truncated: { added: boolean; removed: boolean; changed: boolean };
  malformed: { before: number; after: number };
  duplicatePaths: { before: string[]; after: string[] };
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function addEntry(
  entries: Map<string, string>,
  seen: Set<string>,
  duplicates: Set<string>,
  path: unknown,
  hash: unknown,
): boolean {
  if (typeof path !== "string" || path.length === 0) return false;
  if (typeof hash !== "string" || hash.length === 0) return false;
  if (seen.has(path)) duplicates.add(path);
  seen.add(path);
  entries.set(path, hash);
  return true;
}

/** Read any accepted snapshot shape into a path->hash map. Never throws. */
export function normalizeScriptSnapshot(input: unknown): NormalizedScriptSnapshot {
  const entries = new Map<string, string>();
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  let malformed = 0;

  const readArray = (arr: readonly unknown[]): void => {
    for (const item of arr) {
      if (!isPlainRecord(item)) {
        malformed++;
        continue;
      }
      if (!addEntry(entries, seen, duplicates, item.path, item.hash)) malformed++;
    }
  };

  const readRecord = (rec: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(rec)) {
      if (!addEntry(entries, seen, duplicates, key, value)) malformed++;
    }
  };

  let source: unknown = input;
  if (isPlainRecord(source) && !Array.isArray(source) && "scripts" in source) {
    const scripts = source.scripts;
    if (Array.isArray(scripts) || isPlainRecord(scripts)) source = scripts;
  }

  if (Array.isArray(source)) {
    readArray(source);
  } else if (isPlainRecord(source)) {
    readRecord(source);
  } else if (source !== undefined && source !== null) {
    malformed++;
  }

  return {
    entries,
    malformed,
    duplicatePaths: Array.from(duplicates).sort(cmpStr),
  };
}

function normalizeCap(maxEntries: unknown): number {
  if (typeof maxEntries === "number" && Number.isFinite(maxEntries) && maxEntries >= 0) {
    return Math.floor(maxEntries);
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * Diff two snapshots. Deterministic ordering (sorted by path), honest totals,
 * never throws on malformed snapshot data.
 */
export function diffScriptSnapshots(
  before: unknown,
  after: unknown,
  opts?: ScriptDiffOptions,
): ScriptDiffResult {
  const a = normalizeScriptSnapshot(before);
  const b = normalizeScriptSnapshot(after);
  const cap = normalizeCap(opts?.maxEntries);

  const added: ScriptEntry[] = [];
  const removed: ScriptEntry[] = [];
  const changed: ScriptChange[] = [];
  let unchangedCount = 0;

  const paths = new Set<string>();
  for (const p of a.entries.keys()) paths.add(p);
  for (const p of b.entries.keys()) paths.add(p);
  const sortedPaths = Array.from(paths).sort(cmpStr);

  for (const path of sortedPaths) {
    const hasA = a.entries.has(path);
    const hasB = b.entries.has(path);
    if (!hasA && hasB) {
      added.push({ path, hash: b.entries.get(path) as string });
    } else if (hasA && !hasB) {
      removed.push({ path, hash: a.entries.get(path) as string });
    } else {
      const beforeHash = a.entries.get(path) as string;
      const afterHash = b.entries.get(path) as string;
      if (beforeHash === afterHash) unchangedCount++;
      else changed.push({ path, beforeHash, afterHash });
    }
  }

  const addedCount = added.length;
  const removedCount = removed.length;
  const changedCount = changed.length;

  return {
    added: added.slice(0, cap),
    removed: removed.slice(0, cap),
    changed: changed.slice(0, cap),
    addedCount,
    removedCount,
    changedCount,
    unchangedCount,
    beforeCount: a.entries.size,
    afterCount: b.entries.size,
    identical: addedCount === 0 && removedCount === 0 && changedCount === 0,
    truncated: {
      added: addedCount > cap,
      removed: removedCount > cap,
      changed: changedCount > cap,
    },
    malformed: { before: a.malformed, after: b.malformed },
    duplicatePaths: { before: a.duplicatePaths, after: b.duplicatePaths },
  };
}
