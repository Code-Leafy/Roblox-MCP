// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Remote argument-schema learning over the server-side shadow event store
 * (`src/multi/remoteShadow.ts`).
 *
 * Input is the retained `StoredEvent` log the loader's shadow listener drains
 * into `RemoteShadowStore`; output is, per `remotePath` + direction, an
 * inferred argument schema: the type distribution per argument index,
 * whether that index is optional (absent in at least one observed call), a
 * few representative sample values, a coarse confidence, the observed
 * spy/flow `methods`, and the last N observed calls (`recentCalls`, each
 * with its inferred per-argument types). Direction comes from the event, or
 * from its spy `method` (FireServer/InvokeServer -> "out", server->client
 * deliveries -> "in"); client->server and server->client calls to the same
 * remote are NEVER merged, and bare spy/flow events (`path`/`remote` keys)
 * are accepted directly by `merge()`.
 *
 * This module is pure: no I/O, no timers, no dependency on the concrete store
 * class. `learn()` reads through a structural `{ query }` seam, so tests pass
 * a fake store and production passes a `RemoteShadowStore`.
 *
 * Type naming
 * -----------
 * One stored argument becomes exactly one type name:
 *   1. Serializer tag passthrough: a plain object with a non-empty string
 *      `__type` (the loader serializer's tag, e.g. `{__type:"Vector3",...}`)
 *      -> that tag verbatim ("Vector3"). This is how the loader preserves
 *      Roblox datatypes the server cannot reconstruct.
 *   2. Arrays -> "array" (checked before the object branch).
 *   3. Plain objects -> "table".
 *   4. Otherwise `typeof`: "string" | "number" | "boolean" | "function" |
 *      "bigint" | "symbol".
 *   5. `null` / `undefined` -> "nil" (Luau has one nil; JSON has two).
 *   6. A truncated-args marker object (`{truncated:true, reason}`) -> the
 *      event is skipped entirely (see below), so "truncated" never appears
 *      from a store that flags its events correctly.
 *
 * Events that cannot inform arity are skipped
 * -------------------------------------------
 *  - Events with `truncated === true` (the store replaced `args` with a
 *    single marker, so the real arity is unknown) are ignored: they neither
 *    count as a sample nor as evidence that an index is optional.
 *  - Events without a non-empty `remotePath`, and non-object entries in a
 *    fake store's reply, are ignored (never thrown on).
 *
 * Optionality and confidence
 * --------------------------
 *  - `optional` is true when the index is present in fewer samples than the
 *    remote's `samples` count, i.e. at least one observed call omitted it.
 *  - confidence: samples >= 10 -> "high", samples >= 3 -> "medium",
 *    otherwise "low". Confidence is per remote, not per argument.
 *
 * Samples and determinism
 * -----------------------
 *  - `sampleValues` keeps at most 3 values per index, chosen as the SMALLEST
 *    serialized forms (shortest JSON, ties broken by JSON string order), which
 *    keeps output compact and stable regardless of arrival order. Values are
 *    stored as given (not deep-copied): treat them as read-only, exactly like
 *    the store's `args` contract.
 *  - `firstSeenSeq` / `lastSeenSeq` are the min/max event sequence
 *    (`receivedAtSeq`, falling back to `id`, falling back to arrival order).
 *  - Output is ordered by `remotePath` ascending, `types` keys are sorted
 *    ascending, so equal input always yields equal output.
 *  - At most `maxRemotes` (default 500) remotes are returned: the 500 with the
 *    highest `lastSeenSeq` (most recently active) win, ties by remotePath.
 *  - Argument slots beyond index 63 are ignored (`MAX_ARG_SLOTS`), bounding
 *    memory against a remote called with a huge argument list.
 *
 * Erasable TypeScript only (no enums / namespaces / parameter properties).
 */

import { directionForMethod, normalizeDirection } from "./remoteShadow.js";
import type { ShadowDirection, StoredEvent } from "./remoteShadow.js";

// ---------------------------------------------------------------------------
// MB-19: remote path normalization
// ---------------------------------------------------------------------------
//
// Feeds disagree on how a remote path is written:
//   - `game.Workspace.GameService.Oven`   (shadow, canonical)
//   - `game://Workspace/GameService/Oven` (remote_inventory / remote_list)
//   - `Workspace.GameService.Oven`        (human / schema-style, no `game.`)
// `normalizeRemotePath` maps all three to the canonical dot form
// (`game.Workspace.GameService.Oven`); `remotePathKey` is a case-insensitive
// comparison key without the `game.` prefix so lookups match regardless of
// which form was stored or requested.

/**
 * Normalize a remote path to canonical dot form.
 *
 * Protocol-style spellings are rewritten: `game://A/B` and `game:/A/B` become
 * `game.A.B`; slash-separated paths become dotted; `game:` collapses to
 * `game.`. Bare dotted names (e.g. "Rep.Buy", "ReplicatedStorage.Remotes.Buy")
 * are returned trimmed and unchanged, because stored shadow/schema paths keep
 * their original dotted spelling (existing data + tests rely on that). The
 * optional `game.` prefix is reconciled at lookup time by `remotePathKey`.
 * Returns null for non-strings / empty strings.
 */
export function normalizeRemotePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let p = raw.trim();
  if (p.length === 0) return null;
  if (/^game:\/\//i.test(p)) {
    p = "game." + p.slice("game://".length).replace(/^\/+/, "").replace(/\/+/g, ".");
  } else if (/^game:[\\/]/i.test(p)) {
    p = "game." + p.slice("game:".length).replace(/^[\\/]+/, "").replace(/[\\/]+/g, ".");
  } else if (/^game[\\/]+/i.test(p)) {
    p = "game." + p.slice(4).replace(/^[\\/]+/, "").replace(/[\\/]+/g, ".");
  } else if (/^game:/i.test(p) && !/^game\./i.test(p)) {
    p = "game." + p.slice(5).replace(/^[./\\]+/, "").replace(/[\\/]+/g, ".");
  } else {
    // Bare path: keep its dotted spelling, only fold separators.
    p = p.replace(/^[\\/]+/, "").replace(/[\\/]+/g, ".");
  }
  p = p.replace(/\.{2,}/g, ".").replace(/\.+$/, "");
  return p.length > 0 ? p : null;
}

/** Case-insensitive comparison key for a remote path (normalized, no `game.`). */
export function remotePathKey(raw: unknown): string {
  const n = normalizeRemotePath(raw);
  if (n === null) return "";
  return n.replace(/^game\./i, "").toLowerCase();
}

/** Raw path field of a shadow/spy/flow event (same alias order as merge()). */
function eventRawPath(evt: Record<string, unknown>): unknown {
  return evt["remotePath"] ?? evt["path"] ?? evt["remote"] ?? evt["name"];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default cap on returned remotes. */
export const DEFAULT_MAX_REMOTES = 500;
/** Default number of sample values retained per argument index. */
export const DEFAULT_SAMPLE_VALUES = 3;
/** Highest argument index learned (0-based); later slots are ignored. */
export const MAX_ARG_SLOTS = 64;
/** Samples needed for "medium" confidence. */
export const MIN_SAMPLES_MEDIUM = 3;
/** Samples needed for "high" confidence. */
export const MIN_SAMPLES_HIGH = 10;
/** Default number of most-recent observed calls retained per schema (`recentCalls`). */
export const DEFAULT_RECENT_CALLS = 20;

/** One observed remote call, with the inferred type of each argument. */
export interface ObservedCall {
  /** Event sequence (receivedAtSeq/id, else arrival order) — same scale as first/lastSeenSeq. */
  seq: number;
  direction: ShadowDirection;
  /** Spy/flow method when the source carried one (e.g. "FireServer"). */
  method?: string;
  clientKey?: string;
  /** typeNameOf() per argument index, in order. */
  argTypes: string[];
}

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export type SchemaConfidence = "low" | "medium" | "high";

/** Inferred schema for one argument position. */
export interface ArgSchema {
  /** 0-based argument index. */
  index: number;
  /** Observed type name -> number of samples that used it (keys sorted). */
  types: Record<string, number>;
  /** True when at least one observed call omitted this index. */
  optional: boolean;
  /** Up to 3 smallest serialized sample values (omitted when empty). */
  sampleValues?: unknown[];
}

/** Inferred schema for one remote + direction (client->server calls never merge with server->client ones). */
export interface RemoteSchema {
  remotePath: string;
  /** Transport direction this schema was learned from ("out" = client FireServer/InvokeServer, "in" = server->client). */
  direction?: ShadowDirection;
  /** Spy/flow methods observed for this remote+direction, sorted (e.g. ["FireServer"]). */
  methods?: string[];
  /** Class from the most recent event that carried a non-empty class. */
  remoteClass: string;
  /** Number of usable events folded into this schema. */
  samples: number;
  /** Lowest event sequence seen for this remote. */
  firstSeenSeq: number;
  /** Highest event sequence seen for this remote. */
  lastSeenSeq: number;
  args: ArgSchema[];
  /** Last N observed calls (ascending seq) with inferred arg types; omitted when disabled (maxRecentCalls: 0). */
  recentCalls?: ObservedCall[];
  confidence: SchemaConfidence;
}

/**
 * Minimal event shape this learner reads. A `StoredEvent` satisfies it, and so
 * does any looser payload (fields are validated defensively).
 */
export interface ShadowEventLike {
  remotePath?: unknown;
  /** Loader aliases: full instance path / bare remote name (spy + flow feeds). */
  path?: unknown;
  remote?: unknown;
  name?: unknown;
  remoteClass?: unknown;
  className?: unknown;
  class?: unknown;
  direction?: unknown;
  /** Spy/flow method (FireServer/InvokeServer/FireClient/...); derives direction when absent. */
  method?: unknown;
  args?: unknown;
  truncated?: unknown;
  receivedAtSeq?: unknown;
  id?: unknown;
  gameTime?: unknown;
  clientKey?: unknown;
}

/** Type-level check that the concrete store's `StoredEvent` satisfies this seam. */
export type StoredEventIsShadowEventLike = StoredEvent extends ShadowEventLike ? true : false;

/** Structural store seam: anything with a `query(filter)` returning events. */
export interface RemoteSchemaStoreLike {
  query(filter?: Record<string, unknown>): unknown;
}

export interface RemoteSchemaLearnerOptions {
  store: RemoteSchemaStoreLike;
  /** Cap on returned remotes (default 500; positive integer). */
  maxRemotes?: number;
  /** Sample values kept per argument index (default 3; positive integer). */
  maxSampleValues?: number;
  /** Observed calls retained per schema in `recentCalls` (default 20; 0 disables). */
  maxRecentCalls?: number;
}

export interface RemoteSchemaStoreOptions {
  /** Cap on retained remotes (default 500; positive integer). */
  maxRemotes?: number;
  /** Optional change hook (durability): invoked on mutations; errors swallowed. */
  onChange?: () => void;
}

/** Persisted schema-store shape consumed/produced by exportState/restoreState. */
export interface RemoteSchemaPersistedState {
  schemas: RemoteSchema[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function readPositiveIntOption(name: string, value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer (got ${String(value)})`);
  }
  return value;
}

/** JSON.stringify that returns null instead of throwing. */
function tryJsonStringify(value: unknown): string | null {
  try {
    const s = JSON.stringify(value);
    return typeof s === "string" ? s : null;
  } catch {
    return null;
  }
}

/** Serializer tag (`__type`) when present, else null. */
function readTypeTag(value: unknown): string | null {
  if (!isPlainObject(value)) return null;
  const tag = value["__type"];
  return typeof tag === "string" && tag.length > 0 ? tag : null;
}

/** One stored argument -> one type name (see module header). */
export function typeNameOf(value: unknown): string {
  if (value === null || value === undefined) return "nil";
  const tag = readTypeTag(value);
  if (tag !== null) return tag;
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") {
    if (isPlainObject(value) && value["truncated"] === true && typeof value["reason"] === "string") {
      return "truncated";
    }
    return "table";
  }
  const t = typeof value;
  if (t === "string" || t === "number" || t === "boolean" || t === "function" || t === "bigint" || t === "symbol") {
    return t;
  }
  return t;
}

interface SampleValue {
  json: string;
  value: unknown;
}

interface SlotAcc {
  /** type name -> count. */
  types: Map<string, number>;
  /** Samples in which this index was present. */
  present: number;
  /** Smallest serialized sample values, kept sorted by (json length, json). */
  samples: SampleValue[];
}

interface RemoteAcc {
  remotePath: string;
  direction: ShadowDirection;
  methods: Set<string>;
  remoteClass: string;
  samples: number;
  firstSeenSeq: number;
  lastSeenSeq: number;
  slots: Map<number, SlotAcc>;
  recentCalls: ObservedCall[];
}

/** Event direction: explicit wins, else spy-method-derived, else "in" (shadow default). */
function readDirection(evt: Record<string, unknown>, method: string | undefined): ShadowDirection {
  const raw = evt["direction"] ?? evt["transport"];
  const explicit = normalizeDirection(raw);
  if (explicit !== undefined) return explicit;
  return directionForMethod(method) ?? "in";
}

function readMethod(evt: Record<string, unknown>): string | undefined {
  const v = evt["method"];
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function readClientKey(evt: Record<string, unknown>): string | undefined {
  const v = evt["clientKey"] ?? evt["client"];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function readSeq(evt: Record<string, unknown>, fallback: number): number {
  for (const key of ["receivedAtSeq", "id"]) {
    const v = evt[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return fallback;
}

function readClass(evt: Record<string, unknown>): string | null {
  for (const key of ["remoteClass", "className", "class"]) {
    const v = evt[key];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return null;
}

/** Insert one sample value, keeping only the smallest `maxSamples` serialized forms. */
function addSample(slot: SlotAcc, value: unknown, maxSamples: number): void {
  const json = tryJsonStringify(value) ?? "<unserializable>";
  if (slot.samples.some((s) => s.json === json)) return;
  slot.samples.push({ json, value });
  slot.samples.sort((a, b) => a.json.length - b.json.length || cmpStr(a.json, b.json));
  if (slot.samples.length > maxSamples) slot.samples.length = maxSamples;
}

function confidenceFor(samples: number): SchemaConfidence {
  if (samples >= MIN_SAMPLES_HIGH) return "high";
  if (samples >= MIN_SAMPLES_MEDIUM) return "medium";
  return "low";
}

// ---------------------------------------------------------------------------
// RemoteSchemaLearner
// ---------------------------------------------------------------------------

export class RemoteSchemaLearner {
  private readonly store: RemoteSchemaStoreLike;
  private readonly maxRemotes: number;
  private readonly maxSampleValues: number;
  private readonly maxRecentCalls: number;

  constructor(opts: RemoteSchemaLearnerOptions) {
    if (!isPlainObject(opts as unknown)) {
      throw new TypeError("RemoteSchemaLearner options must be an object with a store");
    }
    const store = opts.store as unknown;
    if (!isPlainObject(store) || typeof (store as { query?: unknown }).query !== "function") {
      throw new TypeError("RemoteSchemaLearner requires { store: { query(filter) } }");
    }
    this.store = opts.store;
    this.maxRemotes = readPositiveIntOption("maxRemotes", opts.maxRemotes, DEFAULT_MAX_REMOTES);
    this.maxSampleValues = readPositiveIntOption("maxSampleValues", opts.maxSampleValues, DEFAULT_SAMPLE_VALUES);
    if (opts.maxRecentCalls === undefined) {
      this.maxRecentCalls = DEFAULT_RECENT_CALLS;
    } else if (typeof opts.maxRecentCalls !== "number" || !Number.isInteger(opts.maxRecentCalls) || opts.maxRecentCalls < 0) {
      throw new RangeError(`maxRecentCalls must be a non-negative integer (got ${String(opts.maxRecentCalls)})`);
    } else {
      this.maxRecentCalls = opts.maxRecentCalls;
    }
  }

  /**
   * Learn schemas from every retained event (or only `remotePath`'s events).
   * `remotePath` must be a non-empty string when given (TypeError otherwise).
   *
   * MB-19: `remotePath` is matched by normalized form as well as verbatim, so
   * `game://Workspace/GameService/X`, `Workspace.GameService.X` and
   * `game.Workspace.GameService.X` all find the same stored events.
   *
   * MB-41: optional `opts.direction` filters to one transport direction
   * ("out" = FireServer/InvokeServer, "in" = server->client; aliases like
   * "c2s"/"s2c" accepted). An unrecognized direction is a TypeError rather
   * than a silent empty result.
   */
  learn(remotePath?: string, opts?: { direction?: unknown }): RemoteSchema[] {
    const filter: Record<string, unknown> = {};
    if (remotePath !== undefined) {
      if (typeof remotePath !== "string" || remotePath.length === 0) {
        throw new TypeError("learn(remotePath): remotePath must be a non-empty string when provided");
      }
      filter["remotePath"] = normalizeRemotePath(remotePath) ?? remotePath;
    }
    let directionFilter: ShadowDirection | undefined;
    if (opts !== undefined) {
      if (opts === null || typeof opts !== "object") {
        throw new TypeError("learn(remotePath, opts): opts must be an object when provided");
      }
      if (opts.direction !== undefined) {
        directionFilter = normalizeDirection(opts.direction);
        if (directionFilter === undefined) {
          throw new TypeError(
            `learn: direction must be "in", "out", "c2s" or "s2c" (got ${JSON.stringify(opts.direction)})`,
          );
        }
      }
    }
    if (remotePath !== undefined) {
      const requested = remotePath;
      const normalized = normalizeRemotePath(requested);
      const tryQuery = (path: string): unknown[] => {
        const res = this.store.query({ remotePath: path });
        if (!Array.isArray(res)) {
          throw new TypeError("store.query() must return an array of events");
        }
        return res as unknown[];
      };
      let events: unknown[] = tryQuery(normalized ?? requested);
      if (events.length === 0 && normalized !== requested) {
        events = tryQuery(requested); // store may hold the un-normalized spelling
      }
      if (events.length === 0) {
        // Fallback: scan all events and compare normalized keys, so any
        // equivalent spelling (game://, Workspace.X, case differences) matches.
        const wantedKey = remotePathKey(requested);
        if (wantedKey.length > 0) {
          const all = this.store.query({});
          if (!Array.isArray(all)) {
            throw new TypeError("store.query() must return an array of events");
          }
          events = (all as unknown[]).filter((e) => {
            if (!isPlainObject(e)) return false;
            return remotePathKey(eventRawPath(e)) === wantedKey;
          });
        }
      }
      const learned = this.merge(events as ShadowEventLike[]);
      return directionFilter === undefined
        ? learned
        : learned.filter((s) => (s.direction ?? "in") === directionFilter);
    }
    const allEvents = this.store.query(filter);
    if (!Array.isArray(allEvents)) {
      throw new TypeError("store.query() must return an array of events");
    }
    const learned = this.merge(allEvents as ShadowEventLike[]);
    return directionFilter === undefined
      ? learned
      : learned.filter((s) => (s.direction ?? "in") === directionFilter);
  }

  /**
   * Pure core: fold `events` into schemas. Does not read the store and keeps no
   * state between calls, so the result depends only on the events given.
   */
  merge(events: Iterable<ShadowEventLike>): RemoteSchema[] {
    const source = events as unknown;
    if (source === null || typeof source !== "object" || typeof (source as Iterable<unknown>)[Symbol.iterator] !== "function") {
      throw new TypeError("merge(events): events must be iterable");
    }

    const accs = new Map<string, RemoteAcc>();
    let arrival = 0;
    for (const raw of source as Iterable<unknown>) {
      arrival += 1;
      if (!isPlainObject(raw)) continue;
      const evt = raw;
      // Loader feeds disagree on the path key: shadow uses remotePath,
      // the spy sends path (full) + remote (bare name), flow sends remote.
      const rawPath = evt["remotePath"] ?? evt["path"] ?? evt["remote"] ?? evt["name"];
      if (typeof rawPath !== "string" || rawPath.length === 0) continue;
      // MB-19: normalize game:// and missing-game. forms to canonical dot paths.
      const path = normalizeRemotePath(rawPath) ?? rawPath;
      // Truncated args carry no usable arity: skip the whole event.
      if (evt["truncated"] === true) continue;
      const rawArgs = evt["args"];
      const args: unknown[] = rawArgs === undefined ? [] : Array.isArray(rawArgs) ? (rawArgs as unknown[]) : [rawArgs];
      const seq = readSeq(evt, arrival);
      const cls = readClass(evt);
      const method = readMethod(evt);
      const direction = readDirection(evt, method);
      // Client->server and server->client calls to the same remote carry
      // different argument shapes; never fold them into one schema.
      const groupKey = `${direction}|${path}`;

      let acc = accs.get(groupKey);
      if (!acc) {
        acc = {
          remotePath: path,
          direction,
          methods: new Set<string>(),
          remoteClass: cls ?? "Unknown",
          samples: 0,
          firstSeenSeq: seq,
          lastSeenSeq: seq,
          slots: new Map<number, SlotAcc>(),
          recentCalls: [],
        };
        accs.set(groupKey, acc);
      } else {
        if (seq < acc.firstSeenSeq) acc.firstSeenSeq = seq;
        if (seq >= acc.lastSeenSeq) {
          acc.lastSeenSeq = seq;
          // Most recent non-empty class wins (all events for a remote normally agree).
          if (cls !== null) acc.remoteClass = cls;
        } else if (acc.remoteClass === "Unknown" && cls !== null) {
          acc.remoteClass = cls;
        }
      }
      acc.samples += 1;
      if (method !== undefined) acc.methods.add(method);

      const limit = Math.min(args.length, MAX_ARG_SLOTS);
      if (this.maxRecentCalls > 0) {
        const argTypes: string[] = [];
        for (let i = 0; i < limit; i += 1) argTypes.push(typeNameOf(args[i]));
        const call: ObservedCall = { seq, direction, argTypes };
        if (method !== undefined) call.method = method;
        const ck = readClientKey(evt);
        if (ck !== undefined) call.clientKey = ck;
        acc.recentCalls.push(call);
        // Keep only the newest N by seq; arrival order is normally seq order,
        // the trim below also holds for out-of-order feeds (sorted at output).
        if (acc.recentCalls.length > this.maxRecentCalls) {
          acc.recentCalls.sort((a, b) => a.seq - b.seq);
          acc.recentCalls = acc.recentCalls.slice(-this.maxRecentCalls);
        }
      }
      for (let i = 0; i < limit; i += 1) {
        const value = args[i];
        let slot = acc.slots.get(i);
        if (!slot) {
          slot = { types: new Map<string, number>(), present: 0, samples: [] };
          acc.slots.set(i, slot);
        }
        slot.present += 1;
        const name = typeNameOf(value);
        slot.types.set(name, (slot.types.get(name) ?? 0) + 1);
        addSample(slot, value, this.maxSampleValues);
      }
    }

    let schemas: RemoteSchema[] = [];
    for (const acc of accs.values()) {
      const indexes = Array.from(acc.slots.keys()).sort((a, b) => a - b);
      const args: ArgSchema[] = [];
      for (const index of indexes) {
        const slot = acc.slots.get(index) as SlotAcc;
        const types: Record<string, number> = {};
        for (const key of Array.from(slot.types.keys()).sort(cmpStr)) {
          types[key] = slot.types.get(key) as number;
        }
        const arg: ArgSchema = { index, types, optional: slot.present < acc.samples };
        if (slot.samples.length > 0) arg.sampleValues = slot.samples.map((s) => s.value);
        args.push(arg);
      }
      const schema: RemoteSchema = {
        remotePath: acc.remotePath,
        direction: acc.direction,
        remoteClass: acc.remoteClass,
        samples: acc.samples,
        firstSeenSeq: acc.firstSeenSeq,
        lastSeenSeq: acc.lastSeenSeq,
        args,
        confidence: confidenceFor(acc.samples),
      };
      if (acc.methods.size > 0) schema.methods = Array.from(acc.methods).sort(cmpStr);
      if (this.maxRecentCalls > 0 && acc.recentCalls.length > 0) {
        schema.recentCalls = [...acc.recentCalls].sort((a, b) => a.seq - b.seq);
      }
      schemas.push(schema);
    }

    if (schemas.length > this.maxRemotes) {
      // Keep the most recently active remotes; tie-break by path+direction for determinism.
      schemas.sort((a, b) => b.lastSeenSeq - a.lastSeenSeq || cmpStr(a.remotePath, b.remotePath) || cmpStr(a.direction ?? "", b.direction ?? ""));
      schemas = schemas.slice(0, this.maxRemotes);
    }
    schemas.sort((a, b) => cmpStr(a.remotePath, b.remotePath) || cmpStr(a.direction ?? "", b.direction ?? ""));
    return schemas;
  }
}

/** Defensively normalize one persisted/learned schema; null when unusable. */
function normalizeSchema(raw: unknown, fallbackPath?: string): RemoteSchema | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const remotePath = typeof rec["remotePath"] === "string" && (rec["remotePath"] as string).length > 0
    ? (rec["remotePath"] as string)
    : fallbackPath;
  if (!remotePath) return null;
  const samplesRaw = rec["samples"];
  const samples = typeof samplesRaw === "number" && Number.isFinite(samplesRaw) && samplesRaw >= 0 ? Math.floor(samplesRaw) : 0;
  const seq = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const args: ArgSchema[] = [];
  if (Array.isArray(rec["args"])) {
    for (const rawArg of rec["args"] as unknown[]) {
      if (!rawArg || typeof rawArg !== "object" || Array.isArray(rawArg)) continue;
      const a = rawArg as Record<string, unknown>;
      if (typeof a["index"] !== "number" || !Number.isFinite(a["index"])) continue;
      const types: Record<string, number> = {};
      if (a["types"] && typeof a["types"] === "object" && !Array.isArray(a["types"])) {
        for (const [k, v] of Object.entries(a["types"] as Record<string, unknown>)) {
          if (typeof v === "number" && Number.isFinite(v)) types[k] = v;
        }
      }
      const arg: ArgSchema = { index: Math.floor(a["index"] as number), types, optional: a["optional"] === true };
      if (Array.isArray(a["sampleValues"])) arg.sampleValues = (a["sampleValues"] as unknown[]).slice();
      args.push(arg);
    }
  }
  args.sort((x, y) => x.index - y.index);
  const confRaw = rec["confidence"];
  const schema: RemoteSchema = {
    remotePath,
    remoteClass: typeof rec["remoteClass"] === "string" && (rec["remoteClass"] as string).length > 0 ? (rec["remoteClass"] as string) : "Unknown",
    samples,
    firstSeenSeq: seq(rec["firstSeenSeq"]),
    lastSeenSeq: seq(rec["lastSeenSeq"]),
    args,
    confidence: confRaw === "low" || confRaw === "medium" || confRaw === "high" ? confRaw : confidenceFor(samples),
  };
  if (rec["direction"] === "in" || rec["direction"] === "out") schema.direction = rec["direction"];
  if (Array.isArray(rec["methods"])) {
    const methods = (rec["methods"] as unknown[]).filter((m): m is string => typeof m === "string" && m.length > 0);
    if (methods.length > 0) schema.methods = [...new Set(methods)].sort(cmpStr);
  }
  if (Array.isArray(rec["recentCalls"])) {
    const recentCalls: ObservedCall[] = [];
    for (const rawCall of rec["recentCalls"] as unknown[]) {
      if (!rawCall || typeof rawCall !== "object" || Array.isArray(rawCall)) continue;
      const c = rawCall as Record<string, unknown>;
      const call: ObservedCall = {
        seq: seq(c["seq"]),
        direction: c["direction"] === "out" ? "out" : "in",
        argTypes: Array.isArray(c["argTypes"]) ? (c["argTypes"] as unknown[]).filter((t): t is string => typeof t === "string") : [],
      };
      if (typeof c["method"] === "string" && (c["method"] as string).length > 0) call.method = c["method"] as string;
      if (typeof c["clientKey"] === "string" && (c["clientKey"] as string).length > 0) call.clientKey = c["clientKey"] as string;
      recentCalls.push(call);
    }
    if (recentCalls.length > 0) schema.recentCalls = recentCalls.sort((a, b) => a.seq - b.seq);
  }
  return schema;
}

/** Internal store key: direction-split schemas for one path coexist. */
function schemaStoreKey(s: RemoteSchema): string {
  return s.direction ? `${s.direction}|${s.remotePath}` : s.remotePath;
}

function cloneSchema(s: RemoteSchema): RemoteSchema {
  return {
    ...s,
    ...(s.methods ? { methods: s.methods.slice() } : {}),
    args: s.args.map((a) => ({ ...a, types: { ...a.types }, ...(a.sampleValues ? { sampleValues: a.sampleValues.slice() } : {}) })),
    ...(s.recentCalls ? { recentCalls: s.recentCalls.map((c) => ({ ...c, argTypes: c.argTypes.slice() })) } : {}),
  };
}

/**
 * In-memory learned-schema map (remotePath -> RemoteSchema) with
 * export/import for durability. `remember()` merges freshly learned schemas;
 * `importAll()`/`restore()` replaces contents (restore-on-boot semantics).
 * Both are corrupt-tolerant (garbage entries skipped) and capped at
 * maxRemotes by most-recent activity, mirroring the learner.
 */
export class RemoteSchemaStore {
  private readonly maxRemotes: number;
  private readonly onChange: (() => void) | undefined;
  private readonly schemas = new Map<string, RemoteSchema>();

  constructor(opts: RemoteSchemaStoreOptions = {}) {
    if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
      throw new TypeError("RemoteSchemaStore options must be an object");
    }
    this.maxRemotes = readPositiveIntOption("maxRemotes", opts.maxRemotes, DEFAULT_MAX_REMOTES);
    this.onChange = typeof opts.onChange === "function" ? opts.onChange : undefined;
  }

  get size(): number { return this.schemas.size; }

  private prune(): void {
    if (this.schemas.size <= this.maxRemotes) return;
    const ranked = [...this.schemas.values()].sort((a, b) => b.lastSeenSeq - a.lastSeenSeq || cmpStr(a.remotePath, b.remotePath) || cmpStr(a.direction ?? "", b.direction ?? ""));
    const keep = new Set(ranked.slice(0, this.maxRemotes).map((s) => schemaStoreKey(s)));
    for (const key of [...this.schemas.keys()]) if (!keep.has(key)) this.schemas.delete(key);
  }

  private emitChange(): void {
    if (!this.onChange) return;
    try { this.onChange(); } catch { /* hook failures never break mutations */ }
  }

  /** Merge learned schemas into the map; returns how many were stored. */
  remember(schemas: Iterable<RemoteSchema>): number {
    let n = 0;
    try {
      for (const raw of schemas as Iterable<unknown>) {
        const s = normalizeSchema(raw);
        if (!s) continue;
        this.schemas.set(schemaStoreKey(s), s);
        n += 1;
      }
    } catch { /* non-iterable input: nothing stored */ }
    if (n > 0) { this.prune(); this.emitChange(); }
    return n;
  }

  /** All schemas sorted by remotePath, then direction (copies). */
  list(): RemoteSchema[] {
    return [...this.schemas.values()].map(cloneSchema).sort((a, b) => cmpStr(a.remotePath, b.remotePath) || cmpStr(a.direction ?? "", b.direction ?? ""));
  }

  get(remotePath?: string): RemoteSchema[] | RemoteSchema | null {
    if (remotePath === undefined) return this.list();
    const matches = [...this.schemas.values()].filter((s) => s.remotePath === remotePath).map(cloneSchema);
    if (matches.length === 0) return null;
    return matches.length === 1 ? matches[0]! : matches;
  }

  exportAll(): RemoteSchema[] { return this.list(); }
  snapshot(): RemoteSchema[] { return this.list(); }
  exportState(): RemoteSchemaPersistedState { return { schemas: this.list() }; }

  /**
   * Replace contents from an exported array, `{schemas:[...]}`, a
   * path->schema record map, or `{remoteSchemas:[...]}`. Garbage skipped.
   * Returns the number of schemas retained.
   */
  importAll(state: unknown): number {
    const items: Array<{ raw: unknown; fallbackPath?: string }> = [];
    if (Array.isArray(state)) {
      for (const raw of state) items.push({ raw });
    } else if (state && typeof state === "object") {
      const rec = state as Record<string, unknown>;
      const arr = rec["schemas"] ?? rec["remoteSchemas"];
      if (Array.isArray(arr)) {
        for (const raw of arr) items.push({ raw });
      } else {
        for (const [k, v] of Object.entries(rec)) items.push({ raw: v, fallbackPath: k });
      }
    }
    this.schemas.clear();
    for (const { raw, fallbackPath } of items) {
      const s = normalizeSchema(raw, fallbackPath);
      if (s) this.schemas.set(schemaStoreKey(s), s);
    }
    this.prune();
    if (this.schemas.size > 0) this.emitChange();
    return this.schemas.size;
  }

  restore(state: unknown): number { return this.importAll(state); }

  restoreState(state: unknown): number { return this.importAll(state); }
}

export default RemoteSchemaLearner;
