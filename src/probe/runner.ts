// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Per-client capability probe runner (
 * probeRunnerDesign). Sends each probe as an "execute" job through the
 * bridge's submitJob API ({@link Bridge.submitJob}), targeting one client,
 * sequentially in PROBES order.
 *
 * Semantics:
 * - Behavioral-tier probes are skipped unless opts.deep is true; deepOnly
 *   (medium-risk: decompile, Drawing) probes additionally require deep:true
 *   (they are behavioral, so the same gate, made explicit via the flag).
 * - Results are cached in-memory under `${clientKey}|${scanVersion}`; a
 *   scanVersion bump naturally misses. Concurrent runs for the same key
 *   coalesce onto one in-flight promise (single set of submits).
 * - A deep upgrade against a cached non-deep report runs ONLY the behavioral
 *   probes and merges them in, preserving the cached presence-tier results
 *   (research: presence and behavioral evidence are separate fields; a probe
 *   never downgrades a presence entry).
 * - Per-probe timeout = min(runner timeoutMs, probe timeoutMs), enforced both
 *   as the bridge job timeout and as a local race so a hung job still yields
 *   a "fail" entry. Failures/timeouts/malformed results never throw the run.
 */
import type { JobResult, SubmitJobOptions } from "../bridge.js";
import { BEHAVIORAL_PROBES, PRELUDE, PROBES, type ProbeDef } from "./probes.js";

/** Minimum per-probe budget (ms) absent an explicit runner cap; see runOne. */
export const PROBE_TIMEOUT_FLOOR_MS = 2500;

export interface ProbeSubmitter {
  submitJob(kind: string, payload?: unknown, timeoutMs?: number): Promise<JobResult>;
  submitJob(kind: string, payload: unknown, opts: SubmitJobOptions): Promise<JobResult>;
}

export interface ProbeRunnerOptions {
  bridge: ProbeSubmitter;
  /** Loopback bridge base URL injected into the http probe snippet. */
  bridgeUrl?: string;
  /** Runner-wide per-probe timeout cap (ms); effective = min(this, probe.timeoutMs). */
  timeoutMs?: number;
  /** Fired after a completed (non-cached) run is stored; durability save hook. Errors swallowed. */
  onRunComplete?: (report: ProbeReport) => void;
}

/** Persisted last-run capture for one client: status map + provenance. */
export interface PersistedProbeRun {
  scanVersion: string;
  /** probe name -> pass/fail/skipped. */
  results: Record<string, ProbeStatus>;
  ranAt?: string;
  deep?: boolean;
}

/** Flexible seed input: entries array, a ProbeReport-like object, or a name->status map. */
export type ProbeSeedResults =
  | ProbeResultEntry[]
  | Record<string, ProbeStatus | { status?: unknown; detail?: unknown; tier?: unknown; durationMs?: unknown }>
  | { probes?: unknown; ranAt?: unknown; deep?: unknown };

export interface ProbeRunOptions {
  deep?: boolean;
  force?: boolean;
}

export type ProbeStatus = "pass" | "fail" | "skipped";

export interface ProbeResultEntry {
  name: string;
  tier: "presence" | "behavioral";
  status: ProbeStatus;
  detail?: string;
  durationMs: number;
}

export interface ProbeReport {
  clientKey: string;
  scanVersion: string;
  ranAt: string;
  probes: ProbeResultEntry[];
  summary: { pass: number; fail: number; skipped: number };
}

interface CacheEntry {
  report: ProbeReport;
  deep: boolean;
}

const DEFAULT_BRIDGE_URL = "http://127.0.0.1:8787";

function summarize(probes: ProbeResultEntry[]): ProbeReport["summary"] {
  const summary = { pass: 0, fail: 0, skipped: 0 };
  for (const p of probes) summary[p.status] += 1;
  return summary;
}

function stringifyDetail(detail: unknown): string | undefined {
  if (detail === undefined || detail === null) return undefined;
  if (typeof detail === "string") return detail;
  try {
    return JSON.stringify(detail);
  } catch {
    return String(detail);
  }
}

/**
 * Interpret one probe job result. The loader serializes the snippet's
 * returned table, so a well-formed pass is value = { ok: true, detail }.
 * Legacy shapes (value === true / "ok") also pass. Anything else is a
 * malformed/failing probe -- never a runner-level error.
 */
export function interpretProbeResult(result: JobResult): { status: ProbeStatus; detail?: string } {
  if (!result || typeof result !== "object") return { status: "fail", detail: "malformed_result" };
  if (result.ok !== true) return { status: "fail", detail: result.error ?? "job_failed" };
  const value = result.value as { ok?: unknown; detail?: unknown } | string | boolean | null | undefined;
  if (value === true || value === "ok") return { status: "pass", detail: "ok" };
  if (value && typeof value === "object" && "ok" in value) {
    const detail = stringifyDetail(value.detail);
    if (detail === "skipped_no_script_instance" || detail === "skipped_no_api") return { status: "skipped", detail };
    return value.ok === true ? { status: "pass", detail } : { status: "fail", detail: detail ?? "probe_failed" };
  }
  return { status: "fail", detail: "malformed_result" };
}

const PROBE_TIER_BY_NAME = new Map(PROBES.map((p) => [p.name, p.tier] as const));

function isProbeStatus(v: unknown): v is ProbeStatus {
  return v === "pass" || v === "fail" || v === "skipped";
}

/** Normalize any seed shape into entries; invalid entries are skipped (never throws). */
function normalizeSeedEntries(results: ProbeSeedResults): ProbeResultEntry[] {
  const out: ProbeResultEntry[] = [];
  const push = (name: unknown, status: unknown, extra?: Record<string, unknown>): void => {
    if (typeof name !== "string" || name.length === 0 || !isProbeStatus(status)) return;
    const tierRaw = extra?.["tier"];
    const tier: "presence" | "behavioral" = tierRaw === "behavioral" || tierRaw === "presence"
      ? tierRaw
      : PROBE_TIER_BY_NAME.get(name) ?? "presence";
    const entry: ProbeResultEntry = {
      name,
      tier,
      status,
      durationMs: typeof extra?.["durationMs"] === "number" && Number.isFinite(extra["durationMs"] as number)
        ? (extra["durationMs"] as number)
        : 0,
    };
    if (typeof extra?.["detail"] === "string" && (extra["detail"] as string).length > 0) entry.detail = extra["detail"] as string;
    out.push(entry);
  };
  if (Array.isArray(results)) {
    for (const raw of results as unknown[]) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Record<string, unknown>;
      push(rec["name"], rec["status"], rec);
    }
    return out;
  }
  if (results && typeof results === "object") {
    const rec = results as Record<string, unknown>;
    if (Array.isArray(rec["probes"])) return normalizeSeedEntries(rec["probes"] as ProbeResultEntry[]);
    // name -> status | {status,...} map. PROBES order first, extras sorted.
    const keys = Object.keys(rec);
    const ordered = [
      ...PROBES.map((p) => p.name).filter((n) => keys.includes(n)),
      ...keys.filter((k) => !PROBE_TIER_BY_NAME.has(k)).sort(),
    ];
    for (const name of ordered) {
      const v = rec[name];
      if (typeof v === "string") push(name, v);
      else if (v && typeof v === "object") {
        const vr = v as Record<string, unknown>;
        push(name, vr["status"], vr);
      }
    }
  }
  return out;
}

export class ProbeRunner {
  private readonly bridge: ProbeSubmitter;
  private readonly bridgeUrl: string;
  private readonly timeoutMs: number | undefined;
  private readonly onRunComplete: ((report: ProbeReport) => void) | undefined;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<ProbeReport>>();

  constructor(opts: ProbeRunnerOptions) {
    if (!opts || !opts.bridge || typeof opts.bridge.submitJob !== "function") {
      throw new Error("ProbeRunner requires opts.bridge.submitJob");
    }
    this.bridge = opts.bridge;
    this.bridgeUrl = (opts.bridgeUrl ?? DEFAULT_BRIDGE_URL).replace(/\/+$/, "");
    this.timeoutMs = opts.timeoutMs;
    this.onRunComplete = typeof opts.onRunComplete === "function" ? opts.onRunComplete : undefined;
  }

  private notifyRun(report: ProbeReport): void {
    if (!this.onRunComplete) return;
    try { this.onRunComplete(report); } catch { /* durability hook must never break a probe run */ }
  }

  /**
   * Seed the in-memory cache from a persisted last run (restore-on-boot).
   * Seeded under `${clientKey}|${scanVersion}`, so it is honored only when
   * evaluate-time scanVersion matches; a stale version naturally misses and
   * a fresh run re-probes. Never submits jobs. Corrupt results yield an
   * uncached empty report shape instead of throwing.
   */
  seedCache(
    clientKey: string,
    scanVersion: string,
    results: ProbeSeedResults,
    opts?: { ranAt?: string; deep?: boolean },
  ): ProbeReport {
    const entries = normalizeSeedEntries(results);
    let ranAt = opts?.ranAt;
    if (!ranAt && results && typeof results === "object" && !Array.isArray(results)) {
      const r = (results as Record<string, unknown>)["ranAt"];
      if (typeof r === "string") ranAt = r;
    }
    if (!ranAt || Number.isNaN(Date.parse(ranAt))) ranAt = new Date().toISOString();
    const deep = opts?.deep ?? (
      (results && typeof results === "object" && !Array.isArray(results) && (results as Record<string, unknown>)["deep"] === true)
      || entries.some((e) => e.tier === "behavioral" && e.status !== "skipped")
    );
    const report: ProbeReport = { clientKey, scanVersion, ranAt, probes: entries, summary: summarize(entries) };
    if (entries.length > 0 && typeof clientKey === "string" && clientKey.length > 0 && typeof scanVersion === "string" && scanVersion.length > 0) {
      this.cache.set(`${clientKey}|${scanVersion}`, { report, deep });
    }
    return report;
  }

  /** Last run per clientKey as {scanVersion, results(status map), ranAt, deep} for durability. */
  exportState(): Record<string, PersistedProbeRun> {
    const out: Record<string, PersistedProbeRun> = {};
    for (const [key, entry] of this.cache) {
      const sep = key.lastIndexOf("|");
      if (sep < 0) continue;
      const clientKey = key.slice(0, sep);
      const results: Record<string, ProbeStatus> = {};
      for (const p of entry.report.probes) results[p.name] = p.status;
      out[clientKey] = { scanVersion: entry.report.scanVersion, results, ranAt: entry.report.ranAt, deep: entry.deep };
    }
    return out;
  }

  exportCache(): Record<string, PersistedProbeRun> { return this.exportState(); }

  /**
   * Restore an exported state (record map, or array of
   * {clientKey, scanVersion, results|probes, ranAt, deep}). Corrupt entries
   * are skipped; returns the number of clients seeded.
   */
  restoreState(state: unknown): number {
    let seeded = 0;
    const seedOne = (clientKey: unknown, value: unknown): void => {
      if (typeof clientKey !== "string" || clientKey.length === 0) return;
      if (!value || typeof value !== "object" || Array.isArray(value)) return;
      const rec = value as Record<string, unknown>;
      const scanVersion = rec["scanVersion"];
      if (typeof scanVersion !== "string" || scanVersion.length === 0) return;
      const results = (rec["results"] ?? rec["probes"]) as ProbeSeedResults | undefined;
      if (results === undefined) return;
      const report = this.seedCache(clientKey, scanVersion, results, {
        ...(typeof rec["ranAt"] === "string" ? { ranAt: rec["ranAt"] as string } : {}),
        ...(typeof rec["deep"] === "boolean" ? { deep: rec["deep"] as boolean } : {}),
      });
      if (report.probes.length > 0) seeded += 1;
    };
    try {
      if (Array.isArray(state)) {
        for (const item of state as unknown[]) {
          if (item && typeof item === "object") seedOne((item as Record<string, unknown>)["clientKey"], item);
        }
      } else if (state && typeof state === "object") {
        for (const [k, v] of Object.entries(state as Record<string, unknown>)) seedOne(k, v);
      }
    } catch { /* corrupt-tolerant: seeding is best-effort */ }
    return seeded;
  }

  restoreCache(state: unknown): number { return this.restoreState(state); }

  async runForClient(clientKey: string, scanVersion: string, opts: ProbeRunOptions = {}): Promise<ProbeReport> {
    const key = `${clientKey}|${scanVersion}`;
    const deep = opts.deep === true;
    const force = opts.force === true;

    const pending = this.inflight.get(key);
    if (pending) return pending; // coalesce concurrent same-key runs

    const cached = this.cache.get(key);
    if (cached && !force) {
      if (!deep || cached.deep) return cached.report;
      // Deep upgrade: run only behavioral probes, preserve presence results.
      const run = this.execute(clientKey, scanVersion, BEHAVIORAL_PROBES, deep).then((behavioral) => {
        const merged = cached.report.probes.map((entry) =>
          entry.tier === "presence" ? entry : behavioral.find((b) => b.name === entry.name) ?? entry,
        );
        const report: ProbeReport = {
          clientKey,
          scanVersion,
          ranAt: new Date().toISOString(),
          probes: merged,
          summary: summarize(merged),
        };
        this.cache.set(key, { report, deep: true });
        this.notifyRun(report);
        return report;
      });
      this.inflight.set(key, run);
      run.then(
        () => this.inflight.delete(key),
        () => this.inflight.delete(key),
      );
      return run;
    }

    const run = this.execute(clientKey, scanVersion, PROBES, deep).then((probes) => {
      const report: ProbeReport = {
        clientKey,
        scanVersion,
        ranAt: new Date().toISOString(),
        probes,
        summary: summarize(probes),
      };
      this.cache.set(key, { report, deep });
      this.notifyRun(report);
      return report;
    });
    this.inflight.set(key, run);
    run.then(
      () => this.inflight.delete(key),
      () => this.inflight.delete(key),
    );
    return run;
  }

  /** Clear cached reports (and forget in-flight tracking); next run re-probes. */
  invalidate(clientKey?: string): void {
    if (clientKey === undefined) {
      this.cache.clear();
      return;
    }
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(`${clientKey}|`)) this.cache.delete(key);
    }
  }

  private probeCode(def: ProbeDef): string {
    const escapedUrl = JSON.stringify(this.bridgeUrl).slice(1, -1);
    return `${PRELUDE}\n${def.code.replaceAll("%BRIDGE_URL%", escapedUrl)}`;
  }

  private async execute(
    clientKey: string,
    scanVersion: string,
    defs: ProbeDef[],
    deep: boolean,
  ): Promise<ProbeResultEntry[]> {
    const entries: ProbeResultEntry[] = [];
    for (const def of defs) {
      const runnable = def.tier === "presence" || (deep && (!def.deepOnly || deep));
      if (!runnable) {
        entries.push({ name: def.name, tier: def.tier, status: "skipped", detail: "behavioral_not_run", durationMs: 0 });
        continue;
      }
      entries.push(await this.runOne(clientKey, def));
    }
    void scanVersion;
    return entries;
  }

  private async runOne(clientKey: string, def: ProbeDef): Promise<ProbeResultEntry> {
    const started = Date.now();
    // Floor: a probe's own budget is raised to at least PROBE_TIMEOUT_FLOOR_MS
    // so ordinary client round-trip latency (poll wake + thread spawn +
    // response on busy clients, observed >250ms on Frost) cannot starve
    // cheap presence probes into false failures. An explicit runner cap
    // still wins (tests use it to force timeouts deterministically).
    const timeoutMs = Math.min(this.timeoutMs ?? Number.POSITIVE_INFINITY, Math.max(def.timeoutMs, PROBE_TIMEOUT_FLOOR_MS));
    const job = this.bridge.submitJob("execute", { code: this.probeCode(def) }, { clientKey, timeoutMs });
    // Guard against an unhandled rejection if the race below wins first.
    job.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout_after_${timeoutMs}ms`)), timeoutMs);
    });
    try {
      const result = await Promise.race([job, timeout]);
      const interpreted = interpretProbeResult(result);
      return {
        name: def.name,
        tier: def.tier,
        status: interpreted.status,
        ...(interpreted.detail !== undefined ? { detail: interpreted.detail } : {}),
        durationMs: Date.now() - started,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // ClientRouteError (unknown_client etc.) and timeouts land here: fail
      // this probe only; the run as a whole never throws.
      const code = (err as { code?: unknown } | null)?.code;
      return {
        name: def.name,
        tier: def.tier,
        status: "fail",
        detail: typeof code === "string" ? `${code}: ${message}` : message,
        durationMs: Date.now() - started,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
