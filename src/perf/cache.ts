// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Server-side result cache (TTL + hash keys) for expensive client round-trips
 * such as script decompiles and full snapshots. Pure in-memory, no I/O.
 *
 * Contract (pinned by research/max-gaps.json pinnedContracts.cacheStats):
 *   stats() -> { hits, misses, entries }
 *     hits    cumulative lookups served from cache (get() hits only)
 *     misses  cumulative lookups not found or expired (get() misses only)
 *     entries live entries after expiry eviction (stats() prunes first)
 *   Initial state before any lookup is { hits: 0, misses: 0, entries: 0 }.
 *
 * Semantics:
 *  - LRU eviction by access order: get() hit and set() on an existing key
 *    both move the entry to the most-recently-used end. When maxEntries is
 *    exceeded the least-recently-used entry is evicted (evictions counter).
 *  - TTL: each entry stores an absolute expiry (now + ttlMs). get()/has()
 *    treat an entry as absent once now >= expiresAt and remove it lazily.
 *    pruneExpired() sweeps the whole map; stats() calls it so `entries` is
 *    always the live count.
 *  - has() is a side-effect-free liveness probe: it removes an expired entry
 *    but does NOT count as a hit/miss and does NOT refresh LRU order.
 *  - clear() drops all entries but keeps cumulative hits/misses/evictions.
 *  - Optional metrics Registry: counters "<prefix>.hits", "<prefix>.misses",
 *    "<prefix>.sets", "<prefix>.evictions", "<prefix>.expired" (default
 *    prefix "cache"). Counters are only touched when a Registry is supplied;
 *    without one the cache is completely self-contained.
 *  - `now` is injectable for deterministic TTL tests; defaults to Date.now.
 *
 * Erasable TS only (no enums / namespaces / parameter properties) so
 * Node --experimental-strip-types and tsc both accept it.
 */
import { createHash } from "node:crypto";
import type { Registry } from "./metrics.js";

/** Pinned stats shape (research/max-gaps.json pinnedContracts.cacheStats.fields). */
export interface CacheStats {
  hits: number;
  misses: number;
  entries: number;
}

export interface CacheSetOptions {
  /** Per-entry TTL override in milliseconds. Must be a positive finite number. */
  ttlMs?: number;
}

export interface ResultCacheOptions {
  /** Default entry TTL in ms. Default 600_000 (10 minutes, decompile cache pin). */
  ttlMs?: number;
  /** Maximum live entries; LRU evicts beyond this. Default 500. */
  maxEntries?: number;
  /** Optional perf metrics Registry; hit/miss/set/evict/expire counters are incremented on it. */
  metrics?: Registry;
  /** Counter name prefix on the metrics Registry. Default "cache". */
  metricPrefix?: string;
  /** Injectable clock (epoch ms). Default Date.now. */
  now?: () => number;
}

export const DEFAULT_CACHE_TTL_MS = 600_000;
export const DEFAULT_CACHE_MAX_ENTRIES = 500;

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

function requirePositiveFinite(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number of milliseconds`);
  }
  return value;
}

function requirePositiveInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}

/**
 * TTL + access-order LRU cache. Generic over the stored value type (default
 * unknown); no copying or serialization is performed on values.
 */
export class ResultCache<T = unknown> {
  readonly ttlMs: number;
  readonly maxEntries: number;
  private readonly entries: Map<string, CacheEntry<T>>;
  private readonly now: () => number;
  private readonly metrics: Registry | null;
  private readonly metricPrefix: string;
  private hits: number;
  private misses: number;
  private evictionCount: number;
  private expiredCount: number;

  constructor(opts: ResultCacheOptions = {}) {
    this.ttlMs = requirePositiveFinite(opts.ttlMs, DEFAULT_CACHE_TTL_MS, "ttlMs");
    this.maxEntries = requirePositiveInt(opts.maxEntries, DEFAULT_CACHE_MAX_ENTRIES, "maxEntries");
    this.now = typeof opts.now === "function" ? opts.now : Date.now;
    this.metrics = opts.metrics ?? null;
    this.metricPrefix = typeof opts.metricPrefix === "string" && opts.metricPrefix.length > 0 ? opts.metricPrefix : "cache";
    this.entries = new Map<string, CacheEntry<T>>();
    this.hits = 0;
    this.misses = 0;
    this.evictionCount = 0;
    this.expiredCount = 0;
  }

  private bump(name: string, by: number = 1): void {
    if (!this.metrics) return;
    if (by === 0) return;
    this.metrics.counter(`${this.metricPrefix}.${name}`).inc(by);
  }

  /** Look up a key. Counts one hit or one miss. Expired entries are removed and count as a miss. */
  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses += 1;
      this.bump("misses");
      return undefined;
    }
    const t = this.now();
    if (t >= entry.expiresAt) {
      this.entries.delete(key);
      this.misses += 1;
      this.expiredCount += 1;
      this.bump("misses");
      this.bump("expired");
      return undefined;
    }
    // Refresh LRU position: delete + re-insert moves the key to the newest slot.
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
    this.bump("hits");
    return entry.value;
  }

  /** Store a value. Overwrites an existing key (refreshing LRU order) and evicts LRU entries beyond maxEntries. */
  set(key: string, value: T, opts: CacheSetOptions = {}): void {
    const ttl = opts.ttlMs === undefined ? this.ttlMs : requirePositiveFinite(opts.ttlMs, this.ttlMs, "ttlMs");
    const expiresAt = this.now() + ttl;
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, { value, expiresAt });
    this.bump("sets");
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
      this.evictionCount += 1;
      this.bump("evictions");
    }
  }

  /**
   * Liveness probe. Removes an expired entry but does not affect hits/misses
   * or LRU order.
   */
  has(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key);
      this.expiredCount += 1;
      this.bump("expired");
      return false;
    }
    return true;
  }

  /** Remove a key. Returns true when an entry was present (expired or live). */
  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  /** Drop all entries. Cumulative hit/miss/eviction/expired counters are preserved. */
  clear(): void {
    this.entries.clear();
  }

  /** Sweep expired entries. Returns how many were removed. */
  pruneExpired(): number {
    const t = this.now();
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (t >= entry.expiresAt) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.expiredCount += removed;
      this.bump("expired", removed);
    }
    return removed;
  }

  /** Pinned shape: { hits, misses, entries }; entries is the live count after pruning expired entries. */
  stats(): CacheStats {
    this.pruneExpired();
    return { hits: this.hits, misses: this.misses, entries: this.entries.size };
  }

  /** Live entries after pruning expired entries. */
  get size(): number {
    this.pruneExpired();
    return this.entries.size;
  }

  /** Cumulative LRU evictions (beyond the pinned stats shape, mirrored as a metric counter). */
  get evictions(): number {
    return this.evictionCount;
  }

  /** Cumulative expired-entry removals (lazy + swept). */
  get expirations(): number {
    return this.expiredCount;
  }
}

/** Typed error thrown by cacheKeyFor when input is not stably serializable. */
export type CacheKeyErrorCode = "circular" | "unsupported_type";

export class CacheKeyError extends Error {
  readonly code: CacheKeyErrorCode;
  constructor(code: CacheKeyErrorCode, message: string) {
    super(message);
    this.name = "CacheKeyError";
    this.code = code;
  }
}

/**
 * Stable JSON serialization: object keys (own enumerable, string-keyed) are
 * sorted recursively with default UTF-16 code-unit order; arrays keep order;
 * Date -> toISOString(); objects with toJSON() are converted first.
 * Mirrors JSON.stringify(array) for primitives: undefined / function / symbol
 * inside a part array become null, non-finite numbers become null.
 * Throws CacheKeyError("circular") on a circular reference (ancestor cycle;
 * repeated non-circular references are allowed and serialized twice) and
 * CacheKeyError("unsupported_type") for bigint.
 */
function stableStringify(value: unknown, ancestors: Set<object>): string {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "string" || t === "boolean") return JSON.stringify(value);
  if (t === "number") return Number.isFinite(value as number) ? JSON.stringify(value) : "null";
  if (t === "undefined" || t === "function" || t === "symbol") return "null";
  if (t === "bigint") {
    throw new CacheKeyError("unsupported_type", "cacheKeyFor: bigint values are not supported");
  }
  const obj = value as Record<string, unknown> & { toJSON?: unknown };
  if (typeof obj.toJSON === "function") {
    return stableStringify((obj.toJSON as () => unknown).call(obj), ancestors);
  }
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (ancestors.has(obj)) {
    throw new CacheKeyError("circular", "cacheKeyFor: circular reference in key parts");
  }
  ancestors.add(obj);
  try {
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (const item of value) items.push(stableStringify(item, ancestors));
      return `[${items.join(",")}]`;
    }
    const keys = Object.keys(obj).sort();
    const props: string[] = [];
    for (const key of keys) {
      const v = obj[key];
      // Match JSON.stringify: object properties whose value is undefined/function/symbol are omitted.
      if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
      props.push(`${JSON.stringify(key)}:${stableStringify(v, ancestors)}`);
    }
    return `{${props.join(",")}}`;
  } finally {
    ancestors.delete(obj);
  }
}

/**
 * Deterministic cache key: sha256 hex of the stable JSON serialization of
 * the parts array. Key-order-insensitive for objects at every depth,
 * order-sensitive for arrays, and type-tagged sufficiently to distinguish
 * "1" (string) from 1 (number) and "true" from true.
 */
export function cacheKeyFor(...parts: unknown[]): string {
  const json = stableStringify(parts, new Set<object>());
  return createHash("sha256").update(json, "utf8").digest("hex");
}

export default ResultCache;
