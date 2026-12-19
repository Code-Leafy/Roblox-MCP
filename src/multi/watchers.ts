// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Persistent watcher engine over the bridge `submitJob` API.
 *
 * Each watcher polls one loader job on an interval (in-flight guarded, timer
 * unref'd so the process can exit) and appends to a bounded per-watcher event
 * ring:
 *
 *  - `property_change`: polls `instance_properties` for a single property of
 *    `path`. The first successful poll establishes the baseline (no event);
 *    each later value that differs (stable-JSON deep-equal) emits one
 *    `change` event `{ path, property, previous, value }`. Repeated identical
 *    values emit nothing.
 *  - `remote_activity`: polls `remote_spy_poll` with `windowMs = intervalMs`
 *    and records each poll's payload as a `sample` event
 *    `{ windowMs, data }`.
 *  - `predicate`: polls `execute` with the supplied Luau `code` (expected to
 *    return a bool-ish value). First poll is the baseline; every flip emits
 *    one `change` event `{ previous, value }`.
 *
 * Errors (rejected submitJob, or a settled `ok:false` result) emit `error`
 * events, but consecutive identical errors are COLLAPSED: the existing tail
 * error event's `data.count` is incremented instead of spamming new events.
 * A successful poll resets the collapse. `lastError` on the watcher summary
 * always reflects the most recent error message.
 *
 * Durability: `resumeOnRestart:true` watchers restart on restoreState()
 * (baseline re-established); others stay stopped. See restoreState().
 * Timers: one `setInterval` per watcher, `unref()`'d. `stop(id)` clears it;
 * a poll already in flight when stopped is discarded (no event recorded).
 *
 * Intervals: `intervalMs` defaults to 1000 and must be >= `minIntervalMs`
 * (default 250) — pass a smaller `minIntervalMs` in tests/short-lived tooling.
 * All validation failures throw `WatcherError` with a machine-readable `code`.
 * Erasable TS only (no enums/namespaces/parameter properties).
 */

import type { JobResultLike, JobSubmitterBridge } from "./jobRegistry.js";

export type WatcherType = "property_change" | "remote_activity" | "predicate";
export type WatcherStatus = "running" | "stopped";
export type WatcherEventKind = "change" | "sample" | "error";

export interface WatcherSpec {
  type: WatcherType;
  /** instance path (property_change; optional filter/passthrough for remote_activity). */
  path?: string;
  /** property name (property_change, required). */
  property?: string;
  /** Luau code returning a bool-ish value (predicate, required). */
  code?: string;
  /** Poll interval ms (default 1000, minimum `minIntervalMs`, default 250). */
  intervalMs?: number;
  clientKey?: string;
  timeoutMs?: number;
  /** Opt-in: restart polling after a durability restoreState() (default false). */
  resumeOnRestart?: boolean;
}

export interface WatcherEvent {
  /** Per-watcher sequential id (starts at 1, never reused). */
  id: number;
  watcherId: string;
  at: number;
  kind: WatcherEventKind;
  data: unknown;
}

export interface WatcherSummary {
  id: string;
  type: WatcherType;
  status: WatcherStatus;
  /** Number of retained events (ring length, not lifetime count). */
  events: number;
  lastPollAt: number | null;
  lastError?: string;
  intervalMs: number;
  resumeOnRestart: boolean;
  path?: string;
  property?: string;
  clientKey?: string;
}

/** Additive restore summary: also carries `restored` count (see restoreState). */
export interface WatcherRestoreSummary {
  restored: number;
  resumed: string[];
  stayedStopped: string[];
}

/** restoreState returns the restored count as a PLAIN number primitive (legacy
 *  strict-equality callers); the additive summary is engine.lastRestoreSummary. */
export type WatcherRestoreResult = number;

export interface WatcherEngineOptions {
  bridge: JobSubmitterBridge;
  maxWatchers?: number;
  eventCapPerWatcher?: number;
  /** Minimum allowed intervalMs (default 250; lower it in tests). */
  minIntervalMs?: number;
  nowFn?: () => number;
  /** Optional change hook (durability): invoked on mutations; errors swallowed. */
  onChange?: () => void;
}

/** Persisted watcher state produced by exportState() / consumed by restoreState(). */
export interface WatcherPersistedState {
  counter: number;
  watchers: Array<{
    id: string;
    spec: WatcherSpec;
    status: WatcherStatus;
    events: WatcherEvent[];
    nextEventId: number;
    lastPollAt: number | null;
    lastError?: string;
    baselineValue?: unknown;
    hasBaseline?: boolean;
  }>;
}

export class WatcherError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "WatcherError";
    this.code = code;
  }
}

interface WatcherState {
  id: string;
  spec: WatcherSpec;
  type: WatcherType;
  intervalMs: number;
  status: WatcherStatus;
  timer: ReturnType<typeof setInterval> | null;
  inFlight: boolean;
  events: WatcherEvent[];
  nextEventId: number;
  /** Stable-stringify signature of the last observed value, null before baseline. */
  baselineSig: string | null;
  baselineValue: unknown;
  lastPollAt: number | null;
  lastError: string | undefined;
  /** Message of the current collapsed-error streak, null when healthy. */
  errorStreak: string | null;
}

function readPositiveInt(name: string, value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new WatcherError("invalid_option", `${name} must be a positive integer (got ${String(value)})`);
  }
  return value;
}

/** JSON stringify with recursively sorted object keys; cycles/bigints degrade gracefully. */
export function stableStringify(value: unknown): string {
  const seen = new Set<object>();
  const render = (v: unknown): string => {
    if (v === null || v === undefined) return "null";
    if (typeof v === "number") return Number.isFinite(v) ? String(v) : "null";
    if (typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
    if (typeof v === "bigint") return `"bigint:${String(v)}"`;
    if (typeof v === "object") {
      if (seen.has(v as object)) return '"[cycle]"';
      seen.add(v as object);
      try {
        if (Array.isArray(v)) return `[${v.map(render).join(",")}]`;
        const keys = Object.keys(v as Record<string, unknown>).sort();
        return `{${keys.map((k) => `${JSON.stringify(k)}:${render((v as Record<string, unknown>)[k])}`).join(",")}}`;
      } finally {
        seen.delete(v as object);
      }
    }
    return JSON.stringify(String(v));
  };
  return render(value);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Extract the observed value from an instance_properties result payload. */
function extractPropertyValue(payload: unknown, property: string): unknown {
  if (isRecord(payload)) {
    if (property in payload) return payload[property];
    const props = payload["properties"];
    if (isRecord(props) && property in props) return props[property];
    if (Array.isArray(props)) {
      for (const entry of props) {
        if (isRecord(entry) && (entry["property"] === property || entry["name"] === property)) {
          return entry["value"];
        }
      }
    }
  }
  return payload;
}

/** Coerce an execute result payload to a boolean ("bool-ish" Luau return). */
export function toBoolish(payload: unknown): boolean {
  if (typeof payload === "boolean") return payload;
  if (typeof payload === "number") return payload !== 0;
  if (typeof payload === "string") {
    const s = payload.trim().toLowerCase();
    if (s === "true" || s === "1" || s === "yes") return true;
    if (s === "false" || s === "0" || s === "" || s === "no") return false;
    return true;
  }
  return Boolean(payload);
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export class WatcherEngine {
  private readonly bridge: JobSubmitterBridge;
  private readonly maxWatchers: number;
  private readonly eventCapPerWatcher: number;
  private readonly minIntervalMs: number;
  private readonly nowFn: () => number;
  private readonly onChange: (() => void) | undefined;
  private counter: number;
  private readonly watchers: Map<string, WatcherState>;
  /** Plain-object summary of the most recent restoreState() (all fields plain primitives/arrays). */
  lastRestoreSummary: WatcherRestoreSummary = { restored: 0, resumed: [], stayedStopped: [] };

  constructor(opts: WatcherEngineOptions) {
    if (!opts || typeof opts !== "object" || typeof opts.bridge?.submitJob !== "function") {
      throw new WatcherError("invalid_option", "WatcherEngine requires { bridge: { submitJob } }");
    }
    this.bridge = opts.bridge;
    this.maxWatchers = readPositiveInt("maxWatchers", opts.maxWatchers, 16);
    this.eventCapPerWatcher = readPositiveInt("eventCapPerWatcher", opts.eventCapPerWatcher, 200);
    this.minIntervalMs = readPositiveInt("minIntervalMs", opts.minIntervalMs, 250);
    this.nowFn = typeof opts.nowFn === "function" ? opts.nowFn : () => Date.now();
    this.onChange = typeof opts.onChange === "function" ? opts.onChange : undefined;
    this.counter = 0;
    this.watchers = new Map<string, WatcherState>();
  }

  /**
   * Start a watcher. Validates the spec (throwing WatcherError on bad input),
   * schedules polling, and kicks an immediate first poll (which establishes
   * the baseline for property_change/predicate).
   */
  start(spec: WatcherSpec): { watcherId: string } {
    const normalized = this.validateSpec(spec);
    if (this.watchers.size >= this.maxWatchers) {
      throw new WatcherError("max_watchers", `maxWatchers (${this.maxWatchers}) reached; stop a watcher first`);
    }
    this.counter += 1;
    const watcherId = `watcher-${this.counter}`;
    const state: WatcherState = {
      id: watcherId,
      spec: normalized.spec,
      type: normalized.type,
      intervalMs: normalized.intervalMs,
      status: "running",
      timer: null,
      inFlight: false,
      events: [],
      nextEventId: 1,
      baselineSig: null,
      baselineValue: undefined,
      lastPollAt: null,
      lastError: undefined,
      errorStreak: null,
    };
    this.watchers.set(watcherId, state);
    this.schedulePolling(state);
    this.emitChange();
    void this.poll(state);
    return { watcherId };
  }

  /** Stop a watcher (clears its interval). False when unknown/already stopped. */
  stop(watcherId: string): boolean {
    const w = this.watchers.get(watcherId);
    if (!w || w.status === "stopped") return false;
    w.status = "stopped";
    if (w.timer) {
      clearInterval(w.timer);
      w.timer = null;
    }
    this.emitChange();
    return true;
  }

  private schedulePolling(w: WatcherState): void {
    const timer = setInterval(() => { void this.poll(w); }, w.intervalMs);
    if (typeof (timer as { unref?: unknown }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
    w.timer = timer;
  }

  private emitChange(): void {
    if (!this.onChange) return;
    try { this.onChange(); } catch { /* hook failures never break mutations */ }
  }

  /** Snapshot specs + retained events (<= eventCapPerWatcher) for durability. */
  exportState(): WatcherPersistedState {
    return {
      counter: this.counter,
      watchers: Array.from(this.watchers.values()).map((w) => {
        const entry: WatcherPersistedState["watchers"][number] = {
          id: w.id,
          spec: { ...w.spec },
          status: w.status,
          events: w.events.map((e) => ({ ...e, data: isRecord(e.data) ? { ...e.data } : e.data })),
          nextEventId: w.nextEventId,
          lastPollAt: w.lastPollAt,
          ...(w.lastError !== undefined ? { lastError: w.lastError } : {}),
          ...(w.baselineSig !== null ? { baselineValue: w.baselineValue, hasBaseline: true } : {}),
        };
        return entry;
      }),
    };
  }

  /**
   * Restore exported watchers (invalid entries skipped). Unflagged watchers
   * stay STOPPED (existing behavior; specs/events/baselines preserved).
   * Watchers with spec.resumeOnRestart === true are RESTARTED: status running,
   * timer scheduled, immediate poll, and baseline cleared so the first poll
   * after restore is baseline-only (no change event) even if the value moved
   * while offline. Returns the restored count as a plain number primitive
   * (legacy strict-equality preserved); additive summary of plain fields
   * { restored, resumed[], stayedStopped[] } is set on `lastRestoreSummary`.
   */
  restoreState(state: unknown): WatcherRestoreResult {
    const finish = (restored: number, resumed: string[], stayedStopped: string[]): WatcherRestoreResult => {
      this.lastRestoreSummary = { restored, resumed, stayedStopped };
      return restored;
    };
    if (!state || typeof state !== "object") return finish(0, [], []);
    const rec = state as Record<string, unknown>;
    const list = Array.isArray(rec["watchers"]) ? (rec["watchers"] as unknown[]) : [];
    let restored = 0;
    const resumed: string[] = [];
    const stayedStopped: string[] = [];
    for (const raw of list) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const e = raw as Record<string, unknown>;
      const id = typeof e["id"] === "string" && e["id"].length > 0 ? e["id"] : undefined;
      const specRaw = e["spec"];
      if (!id || !specRaw || typeof specRaw !== "object" || this.watchers.has(id)) continue;
      let normalized: ReturnType<WatcherEngine["validateSpec"]>;
      // Entry-level resumeOnRestart is honoured as fallback when spec omits it.
      const specForValidate: Record<string, unknown> = { ...(specRaw as Record<string, unknown>) };
      if (specForValidate["resumeOnRestart"] === undefined && e["resumeOnRestart"] !== undefined) {
        specForValidate["resumeOnRestart"] = e["resumeOnRestart"];
      }
      try { normalized = this.validateSpec(specForValidate as unknown as WatcherSpec); } catch { continue; }
      const rawEvents = Array.isArray(e["events"]) ? (e["events"] as unknown[]) : [];
      const events: WatcherEvent[] = [];
      for (const re of rawEvents.slice(-this.eventCapPerWatcher)) {
        if (!re || typeof re !== "object") continue;
        const ev = re as Record<string, unknown>;
        if (typeof ev["id"] !== "number" || typeof ev["at"] !== "number") continue;
        const kind = ev["kind"];
        if (kind !== "change" && kind !== "sample" && kind !== "error") continue;
        events.push({ id: ev["id"], watcherId: id, at: ev["at"], kind, data: ev["data"] });
      }
      const maxEventId = events.reduce((m, ev) => Math.max(m, ev.id), 0);
      const nextEventId = typeof e["nextEventId"] === "number" && Number.isFinite(e["nextEventId"])
        ? Math.max(1, Math.floor(e["nextEventId"] as number), maxEventId + 1)
        : maxEventId + 1;
      const hasBaseline = e["hasBaseline"] === true;
      const baselineValue = e["baselineValue"];
      const resume = normalized.spec.resumeOnRestart === true;
      const restoredState: WatcherState = {
        id, spec: normalized.spec, type: normalized.type, intervalMs: normalized.intervalMs,
        status: resume ? "running" : "stopped", timer: null, inFlight: false, events, nextEventId,
        // Resumed: baseline cleared so first post-restore poll is baseline-only.
        baselineSig: resume ? null : (hasBaseline ? stableStringify(baselineValue) : null),
        baselineValue: resume ? undefined : (hasBaseline ? baselineValue : undefined),
        lastPollAt: typeof e["lastPollAt"] === "number" ? (e["lastPollAt"] as number) : null,
        lastError: typeof e["lastError"] === "string" ? (e["lastError"] as string) : undefined,
        errorStreak: null,
      };
      this.watchers.set(id, restoredState);
      const m = /^watcher-(\d+)$/.exec(id);
      if (m) this.counter = Math.max(this.counter, Number(m[1]));
      restored += 1;
      if (resume) {
        resumed.push(id);
        this.schedulePolling(restoredState);
        void this.poll(restoredState);
      } else {
        stayedStopped.push(id);
      }
    }
    const c = rec["counter"];
    if (typeof c === "number" && Number.isFinite(c)) this.counter = Math.max(this.counter, Math.floor(c));
    if (restored > 0) this.emitChange();
    return finish(restored, resumed, stayedStopped);
  }

  /** Stop every watcher. Returns how many were running. */
  stopAll(): number {
    let n = 0;
    for (const w of this.watchers.values()) {
      if (this.stop(w.id)) n += 1;
    }
    return n;
  }

  /** Summaries for every known watcher (running and stopped), in start order. */
  list(): WatcherSummary[] {
    const out: WatcherSummary[] = [];
    for (const w of this.watchers.values()) {
      const summary: WatcherSummary = {
        id: w.id,
        type: w.type,
        status: w.status,
        events: w.events.length,
        lastPollAt: w.lastPollAt,
        intervalMs: w.intervalMs,
        resumeOnRestart: w.spec.resumeOnRestart === true,
      };
      if (w.lastError !== undefined) summary.lastError = w.lastError;
      if (w.spec.path !== undefined) summary.path = w.spec.path;
      if (w.spec.property !== undefined) summary.property = w.spec.property;
      if (w.spec.clientKey !== undefined) summary.clientKey = w.spec.clientKey;
      out.push(summary);
    }
    return out;
  }

  /**
   * Retained events for a watcher, oldest-first. `sinceId` is exclusive.
   * `truncated` is true when the ring has evicted events at or below the
   * requested window (i.e. `sinceId` predates the oldest retained event).
   * Throws WatcherError(not_found) for an unknown watcher.
   */
  events(
    watcherId: string,
    opts: { sinceId?: number; limit?: number } = {},
  ): { events: WatcherEvent[]; truncated: boolean } {
    const w = this.watchers.get(watcherId);
    if (!w) throw new WatcherError("not_found", `unknown watcher "${watcherId}"`);
    const sinceId = typeof opts?.sinceId === "number" && Number.isFinite(opts.sinceId) ? opts.sinceId : undefined;
    const limit = typeof opts?.limit === "number" && Number.isFinite(opts.limit) ? Math.max(0, Math.floor(opts.limit)) : undefined;
    const oldestId = w.events.length > 0 ? w.events[0]!.id : undefined;
    const truncated =
      oldestId !== undefined && sinceId !== undefined && sinceId < oldestId - 1;
    const out: WatcherEvent[] = [];
    if (limit === 0) return { events: out, truncated };
    for (const e of w.events) {
      if (sinceId !== undefined && e.id <= sinceId) continue;
      out.push({ ...e, data: isRecord(e.data) ? { ...e.data } : e.data });
      if (limit !== undefined && out.length >= limit) break;
    }
    return { events: out, truncated };
  }

  private validateSpec(spec: WatcherSpec): { spec: WatcherSpec; type: WatcherType; intervalMs: number } {
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      throw new WatcherError("invalid_spec", "start(spec): spec must be an object");
    }
    const type = spec.type;
    if (type !== "property_change" && type !== "remote_activity" && type !== "predicate") {
      throw new WatcherError("invalid_spec", `start(spec): type must be property_change|remote_activity|predicate (got ${String(type)})`);
    }
    if (type === "property_change") {
      if (typeof spec.path !== "string" || spec.path.length === 0) {
        throw new WatcherError("invalid_spec", "property_change watcher requires a non-empty path");
      }
      if (typeof spec.property !== "string" || spec.property.length === 0) {
        throw new WatcherError("invalid_spec", "property_change watcher requires a non-empty property");
      }
    }
    if (type === "predicate") {
      if (typeof spec.code !== "string" || spec.code.length === 0) {
        throw new WatcherError("invalid_spec", "predicate watcher requires non-empty Luau code");
      }
    }
    if (spec.intervalMs !== undefined) {
      if (typeof spec.intervalMs !== "number" || !Number.isFinite(spec.intervalMs) || spec.intervalMs < this.minIntervalMs) {
        throw new WatcherError(
          "invalid_spec",
          `intervalMs must be a finite number >= ${this.minIntervalMs} (got ${String(spec.intervalMs)})`,
        );
      }
    }
    if (spec.clientKey !== undefined && (typeof spec.clientKey !== "string" || spec.clientKey.length === 0)) {
      throw new WatcherError("invalid_spec", "clientKey must be a non-empty string when provided");
    }
    if (spec.resumeOnRestart !== undefined && typeof spec.resumeOnRestart !== "boolean") {
      throw new WatcherError("invalid_spec", `resumeOnRestart must be a boolean when provided (got ${String(spec.resumeOnRestart)})`);
    }
    const intervalMs = spec.intervalMs !== undefined ? Math.floor(spec.intervalMs) : 1000;
    const normalized: WatcherSpec = { type, intervalMs };
    if (spec.path !== undefined) normalized.path = spec.path;
    if (spec.property !== undefined) normalized.property = spec.property;
    if (spec.code !== undefined) normalized.code = spec.code;
    if (spec.clientKey !== undefined) normalized.clientKey = spec.clientKey;
    if (spec.timeoutMs !== undefined) normalized.timeoutMs = spec.timeoutMs;
    normalized.resumeOnRestart = spec.resumeOnRestart === true;
    return { spec: normalized, type, intervalMs };
  }

  private async poll(w: WatcherState): Promise<void> {
    if (w.status !== "running" || w.inFlight) return; // in-flight guard: skip tick
    w.inFlight = true;
    try {
      const opts: { clientKey?: string; timeoutMs?: number } = {};
      if (w.spec.clientKey !== undefined) opts.clientKey = w.spec.clientKey;
      if (typeof w.spec.timeoutMs === "number" && Number.isFinite(w.spec.timeoutMs) && w.spec.timeoutMs > 0) {
        opts.timeoutMs = w.spec.timeoutMs;
      }
      let kind: string;
      let payload: unknown;
      if (w.type === "property_change") {
        kind = "instance_properties";
        payload = { path: w.spec.path, properties: [w.spec.property] };
      } else if (w.type === "remote_activity") {
        kind = "remote_spy_poll";
        payload = { windowMs: w.intervalMs, ...(w.spec.path !== undefined ? { path: w.spec.path } : {}) };
      } else {
        kind = "execute";
        payload = { code: w.spec.code };
      }
      let res: JobResultLike;
      try {
        res = await this.bridge.submitJob(kind, payload, opts);
      } catch (e) {
        this.recordError(w, errorMessage(e));
        return;
      }
      if (w.status !== "running") return; // stopped while in flight: discard
      if (res && typeof res === "object" && "ok" in res && res.ok === false) {
        this.recordError(w, typeof res.error === "string" && res.error.length > 0 ? res.error : `${kind} failed`);
        return;
      }
      w.errorStreak = null;
      const value: unknown = res && typeof res === "object" && "value" in res ? res.value : res;
      if (w.type === "remote_activity") {
        this.pushEvent(w, "sample", { windowMs: w.intervalMs, data: value });
        return;
      }
      const observed = w.type === "predicate" ? toBoolish(value) : extractPropertyValue(value, w.spec.property as string);
      const sig = stableStringify(observed);
      if (w.baselineSig === null) {
        w.baselineSig = sig;
        w.baselineValue = observed;
        this.emitChange();
        return;
      }
      if (sig !== w.baselineSig) {
        const data =
          w.type === "predicate"
            ? { previous: w.baselineValue, value: observed }
            : { path: w.spec.path, property: w.spec.property, previous: w.baselineValue, value: observed };
        this.pushEvent(w, "change", data);
        w.baselineSig = sig;
        w.baselineValue = observed;
      }
    } finally {
      w.inFlight = false;
      if (w.status === "running") w.lastPollAt = this.nowFn();
    }
  }

  private recordError(w: WatcherState, message: string): void {
    if (w.status !== "running") return;
    w.lastError = message;
    const tail = w.events.length > 0 ? w.events[w.events.length - 1]! : undefined;
    if (
      w.errorStreak === message &&
      tail !== undefined &&
      tail.kind === "error" &&
      isRecord(tail.data) &&
      tail.data["error"] === message
    ) {
      tail.data = { ...tail.data, count: (typeof tail.data["count"] === "number" ? tail.data["count"] : 1) + 1 };
      this.emitChange();
      return;
    }
    w.errorStreak = message;
    this.pushEvent(w, "error", { error: message, count: 1 });
  }

  private pushEvent(w: WatcherState, kind: WatcherEventKind, data: unknown): void {
    const evt: WatcherEvent = { id: w.nextEventId, watcherId: w.id, at: this.nowFn(), kind, data };
    w.nextEventId += 1;
    w.events.push(evt);
    while (w.events.length > this.eventCapPerWatcher) w.events.shift();
    this.emitChange();
  }
}

export default WatcherEngine;
