// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Server-side shadow event store.
 *
 * In-memory, bounded store of incoming remote/bindable traffic observed by the
 * hook-free shadow listener (`research/coverage-shadow.json` -> `shadowDesign`;
 * loader jobs `shadow_start` / `shadow_stop` / `shadow_events`). The store is
 * pure TypeScript with no I/O and no timers: the loader holds the client-side
 * ring; this is the MCP-server-side retention buffer that drains
 * `shadow_events` pages into one queryable, capped log.
 *
 * Entry shape (accepted defensively, see `normalizeEvent`):
 *   { remotePath, remoteClass?, direction?: "in"|"out", args?: [serialized...],
 *     gameTime?, clientKey?, truncated? }
 * Aliases tolerated for convenience with other loader payloads:
 *   remotePath <- path <- remote; remoteClass <- class <- className;
 *   direction <- transport; gameTime <- when (finite number only);
 *   clientKey <- client.
 * Anything else unknown is ignored. `args` is normalized to an array: arrays
 * are copied, `undefined` -> `[]`, any other value -> `[value]`.
 *
 * Remote-spy feed (client -> server calls)
 * ----------------------------------------
 * The hook-based spy (`remote_spy_start` / `remote_events` in the loader)
 * records the game's own FireServer/InvokeServer calls as
 * `{remote, method, class, path, args, when}`. Those normalize here too:
 * `path` (full instance path) wins over the bare `remote` name, `class`
 * becomes `remoteClass`, `method` is preserved on the stored event, and the
 * direction is derived from the method unless an explicit direction was
 * given: FireServer/InvokeServer -> "out" (client -> server), FireClient /
 * InvokeClient / OnClientEvent -> "in" (server -> client). Feed a drained
 * spy/shadow page with `recordMany(events, {clientKey})`; per-remote recent
 * calls are read back with `recent(remotePath, opts)` (newest-first, with
 * honest `totalCount`/`truncated` — never a silent cap).
 *
 * Caps and accounting
 * -------------------
 *  - perRemoteCap (default 200): ring per `remotePath`; the newest N events
 *    for that remote are kept, older ones are evicted.
 *  - globalCap (default 10000): ring across the whole store; the oldest event
 *    overall is evicted first. Per-remote rings are kept in sync, so an event
 *    evicted globally never leaks back through a per-remote view.
 *  - Every eviction (per-remote or global) increments `stats().dropped`.
 *  - maxArgBytes (default 16 KiB): size estimate for one event's `args`,
 *    measured as `JSON.stringify(args).length` (UTF-16 code units, a cheap
 *    length estimate rather than an exact byte count). Over budget, `args` is
 *    replaced by a single bounded marker `[TruncatedArgsMarker]` (JSON prefix
 *    preview of at most `maxArgBytes` chars) and the event is flagged
 *    `truncated: true`. Args that cannot be JSON-serialized at all (cycles,
 *    BigInt, throwing toJSON) also become a marker (`reason:"unserializable"`)
 *    instead of throwing.
 *  - `stats().truncated` counts recorded events that were stored truncated
 *    (including events the loader already marked `truncated: true`).
 *  - `stats().dropped` and `stats().truncated` are lifetime counters: they are
 *    NOT reset by `clear()` (same convention as ResultCache hit/miss counters).
 *    An event can count in both (truncated at record time, evicted later).
 *
 * Ordering and ids
 * ----------------
 *  - `id` is a deterministic per-store counter starting at 1, never reused,
 *    never reset by `clear()`. `receivedAtSeq` is the store receipt sequence
 *    and mirrors `id` (arrival order). Both stay strictly monotonic.
 *  - Query/snapshot output is oldest-first (ascending id).
 *  - Returned events are shallow copies: mutating the event object or its
 *    `args` array does not affect the store. Nested values inside `args` are
 *    shared and must be treated as read-only.
 *
 * Erasable TS only (no enums / namespaces / parameter properties) so Node
 * --experimental-strip-types and tsc both accept it.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default max events retained per remotePath (mirrors loader perRemoteCap cap). */
export const DEFAULT_PER_REMOTE_CAP = 200;
/** Default max events retained across the whole store. */
export const DEFAULT_GLOBAL_CAP = 10000;
/** Default max JSON-length estimate for one event's args (16 KiB). */
export const DEFAULT_MAX_ARG_BYTES = 16 * 1024;
/** Default cap on events emitted by exportState() for durability (newest kept). */
export const MAX_PERSISTED_SHADOW_EVENTS = 2000;
/** remoteClass used when the incoming event does not carry one. */
export const DEFAULT_REMOTE_CLASS = "Unknown";

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

/**
 * Direction convention (MB-41), used identically by the shadow store, the
 * schema learner, templates and the spy: direction is the TRANSPORT direction
 * of the call relative to the client.
 *   - "out" = client -> server: FireServer / InvokeServer
 *   - "in"  = server -> client: FireClient / InvokeClient / OnClientEvent
 * Aliases accepted on input (`normalizeDirection`): c2s/request -> "out",
 * s2c/response -> "in". Unknown values are rejected/ignored rather than
 * guessed so traffic is never silently reclassified.
 */
export type ShadowDirection = "in" | "out";

/** Input aliases accepted by normalizeDirection() (MB-41). */
export type ShadowDirectionInput =
  | ShadowDirection
  | "c2s"
  | "s2c"
  | "client->server"
  | "server->client"
  | "request"
  | "response"
  | "client_to_server"
  | "server_to_client";

/** Normalize a direction value/alias to the canonical transport direction. */
export function normalizeDirection(raw: unknown): ShadowDirection | undefined {
  if (typeof raw !== "string") return undefined;
  switch (raw.trim().toLowerCase()) {
    case "in":
    case "s2c":
    case "server->client":
    case "server_to_client":
    case "response":
      return "in";
    case "out":
    case "c2s":
    case "client->server":
    case "client_to_server":
    case "request":
      return "out";
    default:
      return undefined;
  }
}

export interface RemoteShadowStoreOptions {
  /** Max events retained per remotePath (default 200; positive integer). */
  perRemoteCap?: number;
  /** Max events retained across the whole store (default 10000; positive integer). */
  globalCap?: number;
  /** Max JSON-length estimate for one event's args (default 16384; positive integer). */
  maxArgBytes?: number;
  /** Optional change hook (durability): invoked on mutations; errors swallowed. */
  onChange?: () => void;
}

/** Persisted shadow state: bounded events + lifetime counters. */
export interface ShadowPersistedState {
  events: StoredEvent[];
  stats: { dropped: number; truncated: number };
}

/** Incoming event as delivered by the loader (`shadow_events` entry / serializer). */
export interface ShadowEventInput {
  remotePath: string;
  remoteClass?: string;
  direction?: "in" | "out";
  args?: unknown;
  gameTime?: number;
  clientKey?: string;
  /** Set by the loader when its own serializer already truncated the args. */
  truncated?: boolean;
  /** Unknown extra fields are ignored. */
  [extra: string]: unknown;
}

/** Stored event. Fields are normalized: always an array `args`, always a boolean `truncated`. */
export interface StoredEvent {
  /** Deterministic per-store sequential id (starts at 1, never reused, survives clear()). */
  id: number;
  remotePath: string;
  remoteClass: string;
  direction: ShadowDirection;
  args: unknown[];
  truncated: boolean;
  /** Spy/flow method when the source carried one (e.g. "FireServer", "InvokeServer", "OnClientEvent"). */
  method?: string;
  gameTime?: number;
  clientKey?: string;
  /** Store receipt sequence (mirrors id: monotonic arrival order). */
  receivedAtSeq: number;
}

/** Result of recordMany(): a drained spy/shadow page folded into the ring. */
export interface ShadowIngestResult {
  /** Events stored (== ids handed out). */
  stored: number;
  /** Entries skipped (non-objects, missing remotePath, ...); never throws per-entry. */
  skipped: number;
  /** First id assigned by this batch, or null when nothing was stored. */
  firstId: number | null;
  /** Last id assigned by this batch, or null when nothing was stored. */
  lastId: number | null;
}

export interface ShadowRecentOptions {
  /** Max events returned, newest first (floored; <= 0 returns none). Omit = all matching retained. */
  limit?: number;
  clientKey?: string;
  direction?: ShadowDirection;
  className?: string;
}

/** Recent-calls page: totalCount counts ALL matching retained events before limit. */
export interface ShadowRecentResult {
  events: StoredEvent[];
  totalCount: number;
  truncated: boolean;
}

/**
 * Transport direction for a remote-call method name: client-initiated calls
 * (FireServer/InvokeServer) are "out"; server-initiated deliveries
 * (OnClientEvent/FireClient/InvokeClient) are "in". Unknown/missing -> undefined.
 */
export function directionForMethod(method: unknown): ShadowDirection | undefined {
  if (typeof method !== "string") return undefined;
  switch (method) {
    case "FireServer":
    case "InvokeServer":
      return "out";
    case "FireClient":
    case "InvokeClient":
    case "OnClientEvent":
      return "in";
    default:
      return undefined;
  }
}

/**
 * Replacement payload for args that exceeded `maxArgBytes` or could not be
 * JSON-serialized. `estimatedBytes` is the JSON-length estimate of the
 * original args (UTF-16 code units), or -1 when it could not be estimated.
 */
export interface TruncatedArgsMarker {
  truncated: true;
  estimatedBytes: number;
  preview: string;
  reason: "oversize" | "unserializable";
}

export interface ShadowQueryFilter {
  /** Exact remotePath match. */
  remotePath?: string;
  /** Exact remoteClass match (event's `remoteClass`, not the filter key name). */
  className?: string;
  /** Exact clientKey match; events without a clientKey never match. */
  clientKey?: string;
  /** Exclusive lower bound: only events with `id > sinceId`. */
  sinceId?: number;
  /** Max events returned (numbers are floored; <= 0 returns nothing). Omit for all. */
  limit?: number;
  [extra: string]: unknown;
}

export interface ShadowStoreStats {
  /** Events currently retained in the store (== snapshot().length). */
  total: number;
  /** Lifetime count of events evicted by per-remote or global caps. */
  dropped: number;
  /** Lifetime count of recorded events stored with truncated args. */
  truncated: number;
  /** Retained event counts keyed by remotePath. */
  byRemote: Record<string, number>;
  /** Retained event counts keyed by remoteClass. */
  byClass: Record<string, number>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface NormalizedEvent {
  remotePath: string;
  remoteClass: string;
  direction: ShadowDirection;
  args: unknown[];
  method?: string;
  gameTime?: number;
  clientKey?: string;
  truncated: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPositiveIntOption(name: string, value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer (got ${String(value)})`);
  }
  return value;
}

function normalizeEvent(evt: unknown): NormalizedEvent {
  if (!isPlainObject(evt)) {
    throw new TypeError("record(evt): evt must be an object");
  }
  const rawPath = evt["remotePath"] ?? evt["path"] ?? evt["remote"];
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new TypeError("record(evt): remotePath must be a non-empty string");
  }
  const rawClass = evt["remoteClass"] ?? evt["class"] ?? evt["className"];
  const remoteClass = typeof rawClass === "string" && rawClass.length > 0 ? rawClass : DEFAULT_REMOTE_CLASS;
  const rawMethod = evt["method"];
  const method = typeof rawMethod === "string" && rawMethod.trim().length > 0 ? rawMethod.trim() : undefined;
  const rawDirection = evt["direction"] ?? evt["transport"];
  // Explicit direction wins (aliases normalized); otherwise derive from the
  // spy method (FireServer/InvokeServer are client->server "out"); default "in".
  const explicitDirection = normalizeDirection(rawDirection);
  const direction: ShadowDirection =
    explicitDirection !== undefined
      ? explicitDirection
      : (directionForMethod(method) ?? "in");
  const rawArgs = evt["args"];
  const args: unknown[] = rawArgs === undefined ? [] : Array.isArray(rawArgs) ? rawArgs.slice() : [rawArgs];
  const rawGameTime = evt["gameTime"] ?? evt["when"];
  const gameTime = typeof rawGameTime === "number" && Number.isFinite(rawGameTime) ? rawGameTime : undefined;
  const rawClientKey = evt["clientKey"] ?? evt["client"];
  const clientKey = typeof rawClientKey === "string" && rawClientKey.length > 0 ? rawClientKey : undefined;
  // MB-34: event-level truncation is true when the loader flagged the event OR
  // any nested serialized value carries its own truncated:true marker.
  const truncated = evt["truncated"] === true || hasNestedTruncation(args);
  const out: NormalizedEvent = { remotePath: rawPath, remoteClass, direction, args, truncated };
  if (method !== undefined) out.method = method;
  if (gameTime !== undefined) out.gameTime = gameTime;
  if (clientKey !== undefined) out.clientKey = clientKey;
  return out;
}

/**
 * True when any nested plain object/array inside `args` carries its own
 * `truncated: true` marker (e.g. the loader's `{__type:"table",truncated:true}`
 * at max depth). MB-34: such an event must not report event-level
 * `truncated:false`. Breadth-first with a node cap so cyclic/huge args stay
 * cheap; the serializer has already bounded depth before this runs.
 */
function hasNestedTruncation(args: unknown[]): boolean {
  const stack: unknown[] = args.slice();
  const seen = new Set<object>();
  let visited = 0;
  while (stack.length > 0 && visited < 4096) {
    const cur = stack.pop();
    if (cur === null || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);
    visited += 1;
    if (Array.isArray(cur)) {
      for (const item of cur) {
        if (item !== null && typeof item === "object") stack.push(item);
      }
      continue;
    }
    const obj = cur as Record<string, unknown>;
    // Only count serializer-style truncation markers, not arbitrary game data
    // that happens to have a `truncated` field.
    if (
      obj["truncated"] === true &&
      ("__type" in obj || "reason" in obj || "estimatedBytes" in obj || "preview" in obj)
    ) {
      return true;
    }
    for (const key of Object.keys(obj)) {
      const val = obj[key];
      if (val !== null && typeof val === "object") stack.push(val);
    }
  }
  return false;
}

/** JSON.stringify that returns null instead of throwing (cycles, BigInt, bad toJSON). */
function tryJsonStringify(value: unknown): string | null {
  try {
    const s = JSON.stringify(value);
    return typeof s === "string" ? s : null;
  } catch {
    return null;
  }
}

/** Shallow copy of an event (args array copied too); nested args values stay shared. */
function cloneEvent(e: StoredEvent): StoredEvent {
  const copy: StoredEvent = {
    id: e.id,
    remotePath: e.remotePath,
    remoteClass: e.remoteClass,
    direction: e.direction,
    args: e.args.slice(),
    truncated: e.truncated,
    receivedAtSeq: e.receivedAtSeq,
  };
  if (e.method !== undefined) copy.method = e.method;
  if (e.gameTime !== undefined) copy.gameTime = e.gameTime;
  if (e.clientKey !== undefined) copy.clientKey = e.clientKey;
  return copy;
}

// ---------------------------------------------------------------------------
// RemoteShadowStore
// ---------------------------------------------------------------------------

export class RemoteShadowStore {
  private readonly perRemoteCap: number;
  private readonly globalCap: number;
  private readonly maxArgBytes: number;
  /** Next id to hand out (starts at 1; never reset by clear()). */
  private nextId: number;
  /** Authoritative ordered store: insertion order == arrival order (ascending id). */
  private readonly events: Map<number, StoredEvent>;
  /** Per-remote ring (ascending id), always in sync with `events`. */
  private readonly remoteQueues: Map<string, StoredEvent[]>;
  private droppedCount: number;
  private truncatedCount: number;
  private readonly onChange: (() => void) | undefined;

  constructor(opts: RemoteShadowStoreOptions = {}) {
    const raw: unknown = opts;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new TypeError("RemoteShadowStore options must be an object");
    }
    this.perRemoteCap = readPositiveIntOption("perRemoteCap", opts.perRemoteCap, DEFAULT_PER_REMOTE_CAP);
    this.globalCap = readPositiveIntOption("globalCap", opts.globalCap, DEFAULT_GLOBAL_CAP);
    this.maxArgBytes = readPositiveIntOption("maxArgBytes", opts.maxArgBytes, DEFAULT_MAX_ARG_BYTES);
    this.nextId = 1;
    this.events = new Map<number, StoredEvent>();
    this.remoteQueues = new Map<string, StoredEvent[]>();
    this.droppedCount = 0;
    this.truncatedCount = 0;
    this.onChange = typeof opts.onChange === "function" ? opts.onChange : undefined;
  }

  /** Events currently retained (== stats().total). */
  get size(): number {
    return this.events.size;
  }

  /**
   * Record one incoming event. Normalizes the entry shape, assigns the next
   * deterministic sequential id, applies the args size cap, and enforces the
   * per-remote and global rings (evicting oldest, counting `dropped`).
   * Throws TypeError only for a non-object event or a missing/empty remotePath;
   * exotic args never throw (they become a truncated marker).
   */
  record(evt: ShadowEventInput): StoredEvent {
    const normalized = normalizeEvent(evt as unknown);
    const id = this.nextId;
    this.nextId += 1;

    const capped = this.capArgs(normalized.args, normalized.truncated);
    const stored: StoredEvent = {
      id,
      remotePath: normalized.remotePath,
      remoteClass: normalized.remoteClass,
      direction: normalized.direction,
      args: capped.args,
      truncated: capped.truncated,
      receivedAtSeq: id,
    };
    if (normalized.method !== undefined) stored.method = normalized.method;
    if (normalized.gameTime !== undefined) stored.gameTime = normalized.gameTime;
    if (normalized.clientKey !== undefined) stored.clientKey = normalized.clientKey;

    // Global ring first, then per-remote ring; evictions keep both structures in sync.
    this.events.set(id, stored);
    if (capped.truncated) this.truncatedCount += 1;

    let queue = this.remoteQueues.get(stored.remotePath);
    if (!queue) {
      queue = [];
      this.remoteQueues.set(stored.remotePath, queue);
    }
    queue.push(stored);

    // Per-remote eviction: keep the newest `perRemoteCap` events for this remote.
    while (queue.length > this.perRemoteCap) {
      const evicted = queue.shift();
      if (!evicted) break;
      this.events.delete(evicted.id);
      this.droppedCount += 1;
    }

    // Global eviction: drop the oldest events overall (Map insertion order).
    while (this.events.size > this.globalCap) {
      const oldest = this.events.values().next().value;
      if (!oldest) break;
      this.events.delete(oldest.id);
      const ownerQueue = this.remoteQueues.get(oldest.remotePath);
      if (ownerQueue) {
        const idx = ownerQueue.indexOf(oldest);
        if (idx >= 0) ownerQueue.splice(idx, 1);
        if (ownerQueue.length === 0) this.remoteQueues.delete(oldest.remotePath);
      }
      this.droppedCount += 1;
    }

    this.emitChange();
    return cloneEvent(stored);
  }

  /**
   * Fold a drained page of spy/shadow events into the store (the feed that
   * makes remote_schema learn real shapes: remote_spy `remote_events` pages
   * and `remote_shadow_events` pages both normalize through record()).
   * Per-entry failures are counted as `skipped`, never thrown; a non-iterable
   * feed is a programmer error and throws TypeError. `clientKey`, when given,
   * overrides any clientKey on the entries (the draining client owns them).
   */
  recordMany(events: Iterable<unknown>, opts?: { clientKey?: string }): ShadowIngestResult {
    if (events === null || events === undefined || typeof (events as Iterable<unknown>)[Symbol.iterator] !== "function") {
      throw new TypeError("recordMany(events): events must be iterable");
    }
    const overrideKey = typeof opts?.clientKey === "string" && opts.clientKey.length > 0 ? opts.clientKey : undefined;
    let stored = 0;
    let skipped = 0;
    let firstId: number | null = null;
    let lastId: number | null = null;
    for (const raw of events) {
      if (!isPlainObject(raw)) { skipped += 1; continue; }
      try {
        const evt: Record<string, unknown> = overrideKey !== undefined ? { ...raw, clientKey: overrideKey } : raw;
        const rec = this.record(evt as ShadowEventInput);
        if (firstId === null) firstId = rec.id;
        lastId = rec.id;
        stored += 1;
      } catch { skipped += 1; }
    }
    return { stored, skipped, firstId, lastId };
  }

  /**
   * Most recent retained calls for one remote, newest-first. `totalCount`
   * is the full matching retained count before `limit` is applied and
   * `truncated` reports whether limit cut the page — no silent caps.
   * Omit `limit` for every matching retained event (bounded by the rings).
   */
  recent(remotePath: string, opts: ShadowRecentOptions = {}): ShadowRecentResult {
    if (typeof remotePath !== "string" || remotePath.length === 0) {
      throw new TypeError("recent(remotePath): remotePath must be a non-empty string");
    }
    const queue = this.remoteQueues.get(remotePath) ?? [];
    const clientKey = typeof opts.clientKey === "string" && opts.clientKey.length > 0 ? opts.clientKey : undefined;
    const direction = opts.direction === "in" || opts.direction === "out" ? opts.direction : undefined;
    const className = typeof opts.className === "string" && opts.className.length > 0 ? opts.className : undefined;
    const matching: StoredEvent[] = [];
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      const e = queue[i]!;
      if (clientKey !== undefined && e.clientKey !== clientKey) continue;
      if (direction !== undefined && e.direction !== direction) continue;
      if (className !== undefined && e.remoteClass !== className) continue;
      matching.push(e);
    }
    const totalCount = matching.length;
    const limit = typeof opts.limit === "number" && Number.isFinite(opts.limit) ? Math.max(0, Math.floor(opts.limit)) : undefined;
    const page = limit === undefined ? matching : matching.slice(0, limit);
    return { events: page.map(cloneEvent), totalCount, truncated: page.length < totalCount };
  }

  private emitChange(): void {
    if (!this.onChange) return;
    try { this.onChange(); } catch { /* hook failures never break mutations */ }
  }

  /**
   * Filtered query, oldest-first. `sinceId` is exclusive (only id > sinceId);
   * `limit` caps the number of returned events. Unknown filter fields and
   * wrong-typed filter values are ignored (no filter for that field).
   */
  query(filter: ShadowQueryFilter = {}): StoredEvent[] {
    const rawFilter: unknown = filter;
    let f: Record<string, unknown>;
    if (rawFilter === undefined || rawFilter === null) {
      f = {};
    } else if (typeof rawFilter === "object" && !Array.isArray(rawFilter)) {
      f = rawFilter as Record<string, unknown>;
    } else {
      throw new TypeError("query(filter): filter must be an object");
    }

    const remotePath = typeof f["remotePath"] === "string" ? (f["remotePath"] as string) : undefined;
    const className = typeof f["className"] === "string" ? (f["className"] as string) : undefined;
    const clientKey = typeof f["clientKey"] === "string" ? (f["clientKey"] as string) : undefined;
    const rawSince = f["sinceId"];
    const sinceId = typeof rawSince === "number" && Number.isFinite(rawSince) ? rawSince : undefined;
    const rawLimit = f["limit"];
    const limit =
      typeof rawLimit === "number" && Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : undefined;

    const out: StoredEvent[] = [];
    if (limit === 0) return out;
    for (const e of this.events.values()) {
      if (sinceId !== undefined && e.id <= sinceId) continue;
      if (remotePath !== undefined && e.remotePath !== remotePath) continue;
      if (className !== undefined && e.remoteClass !== className) continue;
      if (clientKey !== undefined && e.clientKey !== clientKey) continue;
      out.push(cloneEvent(e));
      if (limit !== undefined && out.length >= limit) break;
    }
    return out;
  }

  /**
   * Store statistics. `total` / `byRemote` / `byClass` describe what is
   * currently retained; `dropped` and `truncated` are lifetime counters that
   * survive clear().
   */
  stats(): ShadowStoreStats {
    const byRemote = new Map<string, number>();
    const byClass = new Map<string, number>();
    for (const e of this.events.values()) {
      byRemote.set(e.remotePath, (byRemote.get(e.remotePath) ?? 0) + 1);
      byClass.set(e.remoteClass, (byClass.get(e.remoteClass) ?? 0) + 1);
    }
    return {
      total: this.events.size,
      dropped: this.droppedCount,
      truncated: this.truncatedCount,
      byRemote: Object.fromEntries(byRemote),
      byClass: Object.fromEntries(byClass),
    };
  }

  /**
   * Remove events: `clear(remotePath)` removes every retained event for that
   * remote only; `clear()` with no argument removes everything. Returns the
   * number of events removed. Ids are not reset; lifetime counters are kept.
   */
  clear(remotePath?: string): number {
    if (remotePath === undefined) {
      const n = this.events.size;
      this.events.clear();
      this.remoteQueues.clear();
      if (n > 0) this.emitChange();
      return n;
    }
    if (typeof remotePath !== "string" || remotePath.length === 0) {
      throw new TypeError("clear(remotePath): remotePath must be a non-empty string when provided");
    }
    const queue = this.remoteQueues.get(remotePath);
    if (!queue) return 0;
    let n = 0;
    for (const e of queue) {
      if (this.events.delete(e.id)) n += 1;
    }
    this.remoteQueues.delete(remotePath);
    if (n > 0) this.emitChange();
    return n;
  }

  /**
   * Bounded copy of retained events + lifetime counters for durability.
   * Defaults to the newest MAX_PERSISTED_SHADOW_EVENTS (2000) events — the
   * persisted ring size — preserving their ids so restore keeps seq continuity.
   */
  exportState(limit?: number): ShadowPersistedState {
    const n = typeof limit === "number" && Number.isFinite(limit) && limit > 0
      ? Math.floor(limit)
      : MAX_PERSISTED_SHADOW_EVENTS;
    const all = this.snapshot();
    return {
      events: all.length > n ? all.slice(-n) : all,
      stats: { dropped: this.droppedCount, truncated: this.truncatedCount },
    };
  }

  /**
   * Replace store contents from an exported state (or a bare event array).
   * Invalid entries are skipped; ids are preserved when present and the id
   * counter advances past the highest restored id. Entries are inserted in
   * ascending-id order so cap eviction always drops the oldest ids first,
   * regardless of snapshot ordering. Lifetime counters are monotonic: a
   * provided `stats` snapshot can only raise them (never regress below the
   * current lifetime values, mirroring clear()). For a bare event array (no
   * stats), truncated events that are restored increment `truncated`.
   * Returns the number of events RETAINED after cap enforcement (not the
   * pre-eviction input count); restore evictions count as `dropped`.
   */
  restoreState(state: unknown): number {
    const source = Array.isArray(state)
      ? state
      : state && typeof state === "object" && Array.isArray((state as Record<string, unknown>)["events"])
        ? ((state as Record<string, unknown>)["events"] as unknown[])
        : [];
    const hasStats = !!state && typeof state === "object" && !Array.isArray(state) &&
      !!(state as Record<string, unknown>)["stats"] && typeof (state as Record<string, unknown>)["stats"] === "object";
    this.events.clear();
    this.remoteQueues.clear();
    let restored = 0;
    let restoredTruncated = 0;
    let evicted = 0;
    // Ascending-id insertion: invalid ids sort last (assigned fresh ids).
    const ordered = [...source].sort((a, b) => {
      const ia = a && typeof a === "object" && typeof (a as Record<string, unknown>)["id"] === "number" ? (a as Record<string, unknown>)["id"] as number : Number.POSITIVE_INFINITY;
      const ib = b && typeof b === "object" && typeof (b as Record<string, unknown>)["id"] === "number" ? (b as Record<string, unknown>)["id"] as number : Number.POSITIVE_INFINITY;
      return ia - ib;
    });
    for (const raw of ordered) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const e = raw as Record<string, unknown>;
      const remotePath = typeof e["remotePath"] === "string" ? (e["remotePath"] as string) : undefined;
      if (!remotePath) continue;
      const rawId = e["id"];
      const id = typeof rawId === "number" && Number.isFinite(rawId) && rawId >= 1 ? Math.floor(rawId) : this.nextId;
      if (this.events.has(id)) continue;
      const direction: ShadowDirection = e["direction"] === "out" ? "out" : "in";
      const args = Array.isArray(e["args"]) ? (e["args"] as unknown[]).slice() : [];
      const stored: StoredEvent = {
        id,
        remotePath,
        remoteClass: typeof e["remoteClass"] === "string" && e["remoteClass"].length > 0 ? (e["remoteClass"] as string) : DEFAULT_REMOTE_CLASS,
        direction,
        args,
        truncated: e["truncated"] === true,
        receivedAtSeq: typeof e["receivedAtSeq"] === "number" ? (e["receivedAtSeq"] as number) : id,
      };
      if (typeof e["method"] === "string" && (e["method"] as string).length > 0) stored.method = e["method"] as string;
      if (typeof e["gameTime"] === "number") stored.gameTime = e["gameTime"] as number;
      if (typeof e["clientKey"] === "string") stored.clientKey = e["clientKey"] as string;
      this.events.set(id, stored);
      let queue = this.remoteQueues.get(remotePath);
      if (!queue) { queue = []; this.remoteQueues.set(remotePath, queue); }
      queue.push(stored);
      this.nextId = Math.max(this.nextId, id + 1);
      restored += 1;
      if (stored.truncated) restoredTruncated += 1;
    }
    if (!hasStats) {
      // Bare array: no snapshot counters — account restored truncated events
      // the way record() would (they were truncated at record time).
      this.truncatedCount += restoredTruncated;
    }
    if (state && typeof state === "object" && !Array.isArray(state)) {
      const s = (state as Record<string, unknown>)["stats"];
      if (s && typeof s === "object") {
        const sr = s as Record<string, unknown>;
        // Lifetime counters are monotonic: never regress below current values.
        if (typeof sr["dropped"] === "number" && Number.isFinite(sr["dropped"])) this.droppedCount = Math.max(this.droppedCount, Math.floor(sr["dropped"] as number));
        if (typeof sr["truncated"] === "number" && Number.isFinite(sr["truncated"])) this.truncatedCount = Math.max(this.truncatedCount, Math.floor(sr["truncated"] as number));
      }
    }
    // Enforce caps after bulk restore (evictions are accounted as dropped).
    for (const [path, queue] of this.remoteQueues) {
      while (queue.length > this.perRemoteCap) {
        const ev = queue.shift();
        if (!ev) break;
        this.events.delete(ev.id);
        this.droppedCount += 1;
        evicted += 1;
      }
      if (queue.length === 0) this.remoteQueues.delete(path);
    }
    while (this.events.size > this.globalCap) {
      const oldest = this.events.values().next().value;
      if (!oldest) break;
      this.events.delete(oldest.id);
      const q = this.remoteQueues.get(oldest.remotePath);
      if (q) {
        const idx = q.indexOf(oldest);
        if (idx >= 0) q.splice(idx, 1);
        if (q.length === 0) this.remoteQueues.delete(oldest.remotePath);
      }
      this.droppedCount += 1;
      evicted += 1;
    }
    if (restored > 0) this.emitChange();
    return restored - evicted;
  }

  /** Bounded copy of every retained event, oldest-first. Size <= globalCap. */
  snapshot(): StoredEvent[] {
    const out: StoredEvent[] = [];
    for (const e of this.events.values()) out.push(cloneEvent(e));
    return out;
  }

  /** Apply the args size cap: oversize or unserializable args -> marker. */
  private capArgs(args: unknown[], alreadyTruncated: boolean): { args: unknown[]; truncated: boolean } {
    const json = tryJsonStringify(args);
    if (json === null) {
      const marker: TruncatedArgsMarker = {
        truncated: true,
        estimatedBytes: -1,
        preview: "",
        reason: "unserializable",
      };
      return { args: [marker], truncated: true };
    }
    if (json.length <= this.maxArgBytes) {
      return { args, truncated: alreadyTruncated };
    }
    const marker: TruncatedArgsMarker = {
      truncated: true,
      estimatedBytes: json.length,
      preview: json.slice(0, this.maxArgBytes),
      reason: "oversize",
    };
    return { args: [marker], truncated: true };
  }
}

export default RemoteShadowStore;
