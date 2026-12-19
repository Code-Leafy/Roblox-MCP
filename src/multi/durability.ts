// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Debounced, atomic state snapshots + restore for the multi modules.
 *
 * `DurabilityStore` coalesces bursts of `schedule(snapshot)` calls into a
 * single delayed write (timer unref'd so the process can exit), and `flush()`
 * writes immediately. Writes are atomic (tmp file + rename, same pattern as
 * profile.ts / undoLedger.ts): a crash mid-write never leaves a torn
 * `state.json`. Payloads are opaque — the store passes `watchers`, `jobs`,
 * `shadow` and `logs` through untouched (except capping a shadow
 * `{events}` list to its last 2000 events), so module export formats live
 * with their modules (`exportState()` / `restoreState(state)`).
 *
 * Logs seam (dependency, landing in parallel in bridge.ts): when a bridge
 * exposing structural `{ exportLogs(), restoreLogs(logs) }` is supplied via
 * `opts.logs`, `flush()` prefers `exportLogs()` over `snapshot.logs`, and
 * `restore()` feeds the persisted `logs` back through `restoreLogs()`
 * (failures become warnings, never throws). Until that seam lands, callers
 * pass logs opaquely through `StateSnapshot.logs`.
 *
 * Restore semantics: missing file, unparseable JSON, non-object payload, or
 * an unsupported `schemaVersion` all yield `{ restored: false, warnings }`
 * and never throw. A valid file yields the parsed snapshot (with the
 * envelope fields stripped) for the caller to hand to each module's
 * `restoreState()`.
 *
 * Erasable TS only (no enums/namespaces/parameter properties).
 */

import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/** Opaque per-module payloads; each module's exportState() shape is its own. */
export interface StateSnapshot {
  watchers?: unknown;
  jobs?: unknown;
  shadow?: unknown;
  logs?: unknown;
  /** Last probe run per clientKey ({scanVersion, results, ranAt}); opaque here. */
  probes?: unknown;
  /** Learned remote schemas; opaque here. */
  schemas?: unknown;
}

/** On-disk envelope written to `<dir>/state.json`. */
export interface PersistedState extends StateSnapshot {
  schemaVersion: 1;
  savedAt: number;
}

/** Structural bridge log seam (both methods optional; see module docstring). */
export interface LogsSeam {
  exportLogs?: () => unknown;
  restoreLogs?: (logs: unknown) => void;
}

/** Injectable fs surface (defaults wrap node:fs/promises) for tests. */
export interface DurabilityFsDeps {
  mkdir: (path: string, opts?: { recursive: boolean }) => Promise<unknown>;
  writeFile: (path: string, data: string) => Promise<unknown>;
  rename: (from: string, to: string) => Promise<unknown>;
  readFile: (path: string, encoding: "utf8") => Promise<string>;
  unlink?: (path: string) => Promise<unknown>;
}

export interface DurabilityStoreOptions {
  /** Directory holding state.json (default `.roblox-mcp` under cwd). */
  dir?: string;
  /** Debounce window for schedule() (default 250ms). */
  debounceMs?: number;
  nowFn?: () => number;
  fsDeps?: Partial<DurabilityFsDeps>;
  /** Optional bridge log seam; preferred over snapshot.logs on flush. */
  logs?: LogsSeam;
}

export interface RestoreResult {
  restored: boolean;
  snapshot?: StateSnapshot;
  warnings: string[];
}

export const STATE_SCHEMA_VERSION = 1;
export const STATE_FILENAME = "state.json";
export const MAX_SHADOW_EVENTS_PERSISTED = 2000;

const defaultFs: DurabilityFsDeps = {
  mkdir: async (p, o) => mkdir(p, o),
  writeFile: async (p, d) => writeFile(p, d, "utf8"),
  rename: async (f, t) => rename(f, t),
  readFile: async (p, e) => readFile(p, e),
  unlink: async (p) => unlink(p),
};

function capShadow(shadow: unknown): unknown {
  if (Array.isArray(shadow)) {
    return { events: shadow.slice(-MAX_SHADOW_EVENTS_PERSISTED) };
  }
  if (shadow && typeof shadow === "object") {
    const rec = shadow as Record<string, unknown>;
    if (Array.isArray(rec["events"])) {
      return { ...rec, events: (rec["events"] as unknown[]).slice(-MAX_SHADOW_EVENTS_PERSISTED) };
    }
  }
  return shadow;
}

export class DurabilityStore {
  private readonly dir: string;
  private readonly debounceMs: number;
  private readonly nowFn: () => number;
  private readonly fs: DurabilityFsDeps;
  private readonly logsSeam: LogsSeam | undefined;
  private timer: ReturnType<typeof setTimeout> | null;
  private pending: StateSnapshot | null;
  private last: StateSnapshot | null;
  private writeChain: Promise<void>;
  private tmpCounter: number;

  constructor(opts: DurabilityStoreOptions = {}) {
    if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
      throw new TypeError("DurabilityStore options must be an object");
    }
    this.dir = resolve(typeof opts.dir === "string" && opts.dir.length > 0 ? opts.dir : ".roblox-mcp");
    const debounce = opts.debounceMs === undefined ? 250 : opts.debounceMs;
    if (typeof debounce !== "number" || !Number.isFinite(debounce) || debounce < 0) {
      throw new TypeError(`debounceMs must be a finite number >= 0 (got ${String(debounce)})`);
    }
    this.debounceMs = Math.floor(debounce);
    this.nowFn = typeof opts.nowFn === "function" ? opts.nowFn : () => Date.now();
    this.fs = { ...defaultFs, ...(opts.fsDeps ?? {}) };
    this.logsSeam = opts.logs && typeof opts.logs === "object" &&
      (typeof opts.logs.exportLogs === "function" || typeof opts.logs.restoreLogs === "function")
      ? opts.logs
      : undefined;
    this.timer = null;
    this.pending = null;
    this.last = null;
    this.writeChain = Promise.resolve();
    this.tmpCounter = 0;
  }

  /** Full path of the persisted file. */
  get filePath(): string {
    return join(this.dir, STATE_FILENAME);
  }

  /** Coalesce a snapshot into a debounced write (latest snapshot wins). */
  schedule(snapshot: StateSnapshot): void {
    this.pending = snapshot ?? {};
    this.last = this.pending;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().catch(() => { /* debounced write failures are swallowed; explicit flush() surfaces them */ });
    }, this.debounceMs);
    if (typeof (this.timer as { unref?: unknown }).unref === "function") {
      (this.timer as { unref: () => void }).unref();
    }
  }

  /** Cancel a pending debounced write without flushing. */
  cancelScheduled(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = null;
  }

  /** Write the latest scheduled snapshot immediately (atomic tmp+rename). */
  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const snap = this.pending ?? this.last;
    this.pending = null;
    if (!snap) return;
    this.last = snap;
    const run = async (): Promise<void> => {
      const state: PersistedState = { schemaVersion: STATE_SCHEMA_VERSION, savedAt: this.nowFn() };
      if (snap.watchers !== undefined) state.watchers = snap.watchers;
      if (snap.jobs !== undefined) state.jobs = snap.jobs;
      if (snap.shadow !== undefined) state.shadow = capShadow(snap.shadow);
      if (snap.probes !== undefined) state.probes = snap.probes;
      if (snap.schemas !== undefined) state.schemas = snap.schemas;
      const logs = this.logsSeam && typeof this.logsSeam.exportLogs === "function" ? this.logsSeam.exportLogs() : snap.logs;
      if (logs !== undefined) state.logs = logs;
      const body = JSON.stringify(state, null, 2);
      await this.fs.mkdir(this.dir, { recursive: true });
      this.tmpCounter += 1;
      const tmp = join(this.dir, `${STATE_FILENAME}.tmp-${process.pid}-${this.tmpCounter}-${Math.floor(this.nowFn())}`);
      try {
        await this.fs.writeFile(tmp, body);
        await this.fs.rename(tmp, this.filePath);
      } catch (e) {
        if (this.fs.unlink) {
          try { await this.fs.unlink(tmp); } catch { /* best-effort cleanup */ }
        }
        throw e;
      }
    };
    // Serialize writes so renames never interleave.
    const next = this.writeChain.then(run, run);
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  /**
   * Load and validate state.json. Never throws: missing/corrupt/unsupported
   * files return `{ restored: false, warnings }`.
   */
  async restore(): Promise<RestoreResult> {
    let raw: string;
    try {
      raw = await this.fs.readFile(this.filePath, "utf8");
    } catch (e) {
      const code = (e as { code?: unknown })?.code;
      const detail = code === "ENOENT" ? "state file missing; starting fresh" : `state file unreadable (${e instanceof Error ? e.message : String(e)})`;
      return { restored: false, warnings: [detail] };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      return { restored: false, warnings: [`state file corrupt (invalid JSON): ${e instanceof Error ? e.message : String(e)}`] };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { restored: false, warnings: ["state file corrupt: top level is not an object"] };
    }
    const rec = parsed as Record<string, unknown>;
    if (rec["schemaVersion"] !== STATE_SCHEMA_VERSION) {
      return { restored: false, warnings: [`unsupported schemaVersion ${JSON.stringify(rec["schemaVersion"])} (expected ${STATE_SCHEMA_VERSION})`] };
    }
    const snapshot: StateSnapshot = {};
    if ("watchers" in rec) snapshot.watchers = rec["watchers"];
    if ("jobs" in rec) snapshot.jobs = rec["jobs"];
    if ("shadow" in rec) snapshot.shadow = rec["shadow"];
    if ("logs" in rec) snapshot.logs = rec["logs"];
    if ("probes" in rec) snapshot.probes = rec["probes"];
    if ("schemas" in rec) snapshot.schemas = rec["schemas"];
    const warnings: string[] = [];
    if (this.logsSeam && typeof this.logsSeam.restoreLogs === "function" && snapshot.logs !== undefined) {
      try {
        this.logsSeam.restoreLogs(snapshot.logs);
      } catch (e) {
        warnings.push(`logs restore failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { restored: true, snapshot, warnings };
  }
}

export default DurabilityStore;
