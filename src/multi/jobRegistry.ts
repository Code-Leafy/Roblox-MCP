// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Async job registry over the bridge `submitJob` API.
 *
 * `start()` is fire-and-forget: it kicks off `submitJob(kind, payload, opts)`
 * without awaiting it and records the eventual settlement on an in-memory
 * record. Callers poll `status(jobId)` / `list()` instead of holding the
 * promise. Pure TS over an injected submitter; no I/O, no timers of its own.
 *
 * Cancel semantics — ABANDON, honestly documented:
 * `cancel(jobId)` only marks the registry record `cancelled`; the underlying
 * bridge promise is NOT (and cannot be) aborted from here, and its late
 * settlement is IGNORED by the registry (the record stays `cancelled`).
 * The Luau thread on the Roblox client may therefore still run to completion
 * client-side — cancel is a server-side bookkeeping promise, not a kill.
 *
 * Cooperative cancel limit: the bridge assigns each job a server-side UUID,
 * but that id is only visible on the settled `JobResult` (`result.id`), never
 * to us while the job is in flight — and it is not a loader-side id at all.
 * So there is currently no reliable id we could send a loader `job_cancel`
 * job to address the in-flight Luau thread. As a best effort we still fire
 * `submitJob("job_cancel", { jobId: <registry id> }, { clientKey, timeoutMs })`
 * (fire-and-forget, errors swallowed); a loader that understands it may use
 * the registry id as a hint, but callers must not rely on it stopping the
 * client-side work. (If a future bridge exposes the in-flight job id, pass it
 * here instead.)
 *
 * Caps:
 *  - `maxStored` (default 100): finished records beyond the cap are evicted
 *    oldest-first by `prune()` (also run automatically on settle/start).
 *    Running records are never evicted.
 *  - `maxResultBytes` (default 262144): a settled result whose JSON length
 *    exceeds the cap is replaced by a bounded marker
 *    `{ truncated:true, estimatedBytes, preview }` and the record's
 *    `truncated` flag is set. Unserializable results become a marker too.
 *
 * Compound sequences (additive, `start(..., { steps })`):
 * When `steps` is given the job runs them SEQUENTIALLY, awaiting each
 * `submitJob(step.kind, step.payload, { clientKey: step.clientKey ?? jobClientKey, timeoutMs })`
 * before launching the next. Per-step outcomes are collected on the record as
 * `steps: [{ index, kind, ok, result?, error? }]` (oversize step results are
 * capped exactly like single results). Continue-on-error is the default: a
 * failed step is recorded and the sequence keeps going. `stopOnError: true`
 * ends the job at the first failed step with `status: "failed"` and
 * `error: "step <i> (<kind>) failed: ..."`. The overall status is `done` once
 * every step has been executed (even if some individual steps failed). For a
 * sequence the record's `result` stays undefined — the per-step list IS the
 * result. `steps: []` is rejected with `invalid_job`.
 *
 * Scheduled delay (additive, `start(..., { delayMs })`):
 * `delayMs > 0` makes the record `status: "scheduled"` with
 * `scheduledFor` (epoch ms) and `delayMs` set; a single unref'd `setTimeout`
 * flips it to `running` and launches then. `cancel()` before the timer fires
 * clears it and yields `cancelled` with no submitter call at all. `createdAt`
 * is the enqueue time for every job; `startedAt` is the launch time and stays
 * `null` while a scheduled job is still waiting (MB-52); `scheduledFor` is the
 * planned fire time. Compound jobs carry `compound: true` and `stepCount`.
 *
 * Cancel + sequences: `cancel()` on a running sequence stops launching further
 * steps (the in-flight step's settlement is ignored, exactly like the single
 * job abandon semantics). Cancelling a `scheduled` job prevents it from ever
 * starting.
 *
 * Durability: export includes terminal records AND `scheduled` ones (a timer
 * cannot survive a restart). Restore converts `running`/`scheduled` records to
 * `failed` / `interrupted_by_restart` — a sequence interrupted mid-run is
 * therefore restored as `failed` with its partial `steps` preserved; a
 * sequence that had already finished restores as `done`.
 *
 * Ids are deterministic `job-<counter>` (starting at 1) unless an `idFn` is
 * injected. Erasable TS only (no enums/namespaces/parameter properties).
 */

export interface JobResultLike {
  ok?: boolean;
  id?: string;
  value?: unknown;
  error?: string;
  logs?: unknown;
  [extra: string]: unknown;
}

export type SubmitJobFn = (
  kind: string,
  payload: unknown,
  opts?: { clientKey?: string; timeoutMs?: number },
) => Promise<JobResultLike>;

export interface JobSubmitterBridge {
  submitJob: SubmitJobFn;
}

export type JobStatus = "running" | "done" | "failed" | "cancelled" | "scheduled";

/** One step of a compound job: submitted only after the previous step settles. */
export interface JobStep {
  kind: string;
  payload?: unknown;
  /** Per-step client override; defaults to the job's clientKey. */
  clientKey?: string;
}

/** Settled outcome of one executed step (also persisted/restored). */
export interface JobStepResult {
  index: number;
  kind: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface JobRecord {
  jobId: string;
  kind: string;
  clientKey?: string;
  status: JobStatus;
  /**
   * Epoch ms when the record was created (enqueued). Always set. Distinct
   * from `startedAt` for scheduled jobs (MB-52).
   */
  createdAt: number;
  /**
   * Epoch ms when the job actually launched (its first submit was issued), or
   * `null` while a scheduled job is still waiting for its delay (MB-52). For
   * immediate jobs this equals `createdAt`.
   */
  startedAt: number | null;
  finishedAt?: number;
  result?: unknown;
  error?: string;
  /** True when `result` was replaced by a truncation marker (size cap). */
  truncated: boolean;
  /** Bridge/server job id, once known from the settled result (if any). */
  bridgeJobId?: string;
  /** Per-step outcomes for compound jobs (empty until the first step settles). */
  steps?: JobStepResult[];
  /** True for compound (steps) jobs (MB-52); absent on single jobs. */
  compound?: boolean;
  /** Number of steps in a compound job (MB-52); absent on single jobs. */
  stepCount?: number;
  /** Epoch ms at which a scheduled job will (or would have) started. */
  scheduledFor?: number;
  /** Delay requested via `start(..., { delayMs })`, when > 0. */
  delayMs?: number;
}

/** Additive result of `cancelOutcome()` (MB-52 cancel-unknown symmetry). */
export interface CancelOutcome {
  cancelled: boolean;
  code: "cancelled" | "not_found" | "already_terminal";
  /** Registry status after the call, or null for an unknown job. */
  status: JobStatus | null;
  jobId: string;
}

export interface JobTruncationMarker {
  truncated: true;
  estimatedBytes: number;
  preview: string;
  reason: "oversize" | "unserializable";
}

export interface JobRegistryOptions {
  /** Injected submitter: a bare submitJob function, or a bridge-like object. */
  submitJob?: SubmitJobFn;
  bridge?: JobSubmitterBridge;
  maxStored?: number;
  maxResultBytes?: number;
  nowFn?: () => number;
  idFn?: () => string;
  /** Attempt best-effort cooperative `job_cancel` on cancel() (default true). */
  cooperativeCancel?: boolean;
  /** Optional change hook (durability): invoked on mutations; errors swallowed. */
  onChange?: () => void;
}

/** Persisted registry state: finished records only, capped at maxStored. */
export interface JobPersistedState {
  counter: number;
  records: JobRecord[];
}

export interface StartJobOptions {
  clientKey?: string;
  timeoutMs?: number;
  /** Run these steps sequentially as one compound job (additive). */
  steps?: JobStep[];
  /** Delay launch by this many ms; the record is `scheduled` until it fires. */
  delayMs?: number;
  /** Stop the sequence at the first failed step (default: continue). */
  stopOnError?: boolean;
}

function isTerminalStatus(status: JobStatus): boolean {
  return status === "done" || status === "failed" || status === "cancelled";
}
function normalizeSteps(raw: unknown): JobStep[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new JobRegistryError("invalid_job", "start(opts.steps): steps must be an array of { kind }");
  }
  if (raw.length === 0) {
    throw new JobRegistryError("invalid_job", "start(opts.steps): steps must not be empty (omit it for a single job)");
  }
  const out: JobStep[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new JobRegistryError("invalid_job", "start(opts.steps): each step must be an object with a kind");
    }
    const s = item as Record<string, unknown>;
    const kind = s["kind"];
    if (typeof kind !== "string" || kind.length === 0) {
      throw new JobRegistryError("invalid_job", "start(opts.steps): step.kind must be a non-empty string");
    }
    const step: JobStep = { kind };
    if ("payload" in s) step.payload = s["payload"];
    if (typeof s["clientKey"] === "string" && (s["clientKey"] as string).length > 0) {
      step.clientKey = s["clientKey"] as string;
    }
    out.push(step);
  }
  return out;
}

function sanitizeStepResults(raw: unknown): JobStepResult[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: JobStepResult[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const s = item as Record<string, unknown>;
    if (typeof s["kind"] !== "string" || (s["kind"] as string).length === 0) continue;
    const index = typeof s["index"] === "number" && Number.isFinite(s["index"]) ? Math.floor(s["index"] as number) : out.length;
    const entry: JobStepResult = { index, kind: s["kind"] as string, ok: s["ok"] === true };
    if ("result" in s) entry.result = s["result"];
    if (typeof s["error"] === "string") entry.error = s["error"] as string;
    out.push(entry);
  }
  return out;
}

export class JobRegistryError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "JobRegistryError";
    this.code = code;
  }
}

function readPositiveInt(name: string, value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new JobRegistryError("invalid_option", `${name} must be a positive integer (got ${String(value)})`);
  }
  return value;
}

function tryJson(value: unknown): string | null {
  try {
    const s = JSON.stringify(value);
    return typeof s === "string" ? s : null;
  } catch {
    return null;
  }
}

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

/** Shallow record copy with an independent `steps` array (copy contract). */
function copyRecord(r: JobRecord): JobRecord {
  const copy: JobRecord = { ...r };
  if (r.steps !== undefined) copy.steps = r.steps.map((s) => ({ ...s }));
  return copy;
}

export class JobRegistry {
  private readonly submit: SubmitJobFn;
  private readonly maxStored: number;
  private readonly maxResultBytes: number;
  private readonly nowFn: () => number;
  private readonly idFn: (() => string) | undefined;
  private readonly cooperativeCancel: boolean;
  private readonly onChange: (() => void) | undefined;
  private counter: number;
  /** Insertion-ordered records; insertion order == start order. */
  private readonly records: Map<string, JobRecord>;
  /** Pending delay timers for `scheduled` jobs (cleared by cancel()). */
  private readonly timers: Map<string, ReturnType<typeof setTimeout>>;
  /** Pending waitFor() settlement listeners, keyed by jobId. */
  private readonly waiters: Map<string, Set<() => void>>;

  constructor(opts: JobRegistryOptions) {
    if (!opts || typeof opts !== "object") {
      throw new JobRegistryError("invalid_option", "JobRegistry options must be an object with submitJob or bridge");
    }
    const bridgeSubmit = opts.bridge?.submitJob;
    const fnSubmit = opts.submitJob;
    if (typeof bridgeSubmit === "function") {
      const bridge = opts.bridge as JobSubmitterBridge;
      // Call through the object so `this` (bridge state) is preserved.
      this.submit = (kind, payload, o) => bridge.submitJob(kind, payload, o);
    } else if (typeof fnSubmit === "function") {
      this.submit = fnSubmit;
    } else {
      throw new JobRegistryError("invalid_option", "JobRegistry requires a submitJob function (or bridge with submitJob)");
    }
    this.maxStored = readPositiveInt("maxStored", opts.maxStored, 100);
    this.maxResultBytes = readPositiveInt("maxResultBytes", opts.maxResultBytes, 262144);
    this.nowFn = typeof opts.nowFn === "function" ? opts.nowFn : () => Date.now();
    this.idFn = typeof opts.idFn === "function" ? opts.idFn : undefined;
    this.cooperativeCancel = opts.cooperativeCancel !== false;
    this.onChange = typeof opts.onChange === "function" ? opts.onChange : undefined;
    this.counter = 0;
    this.records = new Map<string, JobRecord>();
    this.timers = new Map<string, ReturnType<typeof setTimeout>>();
    this.waiters = new Map<string, Set<() => void>>();
  }

  /**
   * Fire a job without awaiting it. Returns immediately with the registry id;
   * poll `status(jobId)` for the outcome.
   *
   * `opts.steps` turns this into a compound job (sequential steps);
   * `opts.delayMs > 0` schedules it (status `scheduled` until the delay
   * elapses). Both are additive: without them behavior is unchanged.
   */
  start(kind: string, payload: unknown = {}, opts: StartJobOptions = {}): { jobId: string } {
    if (typeof kind !== "string" || kind.length === 0) {
      throw new JobRegistryError("invalid_job", "start(kind): kind must be a non-empty string");
    }
    const clientKey = typeof opts?.clientKey === "string" && opts.clientKey.length > 0 ? opts.clientKey : undefined;
    const timeoutMs =
      typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : undefined;
    const steps = normalizeSteps(opts?.steps);
    const delayMs =
      typeof opts?.delayMs === "number" && Number.isFinite(opts.delayMs) && opts.delayMs > 0 ? Math.floor(opts.delayMs) : 0;
    const stopOnError = opts?.stopOnError === true;
    this.counter += 1;
    const jobId = this.idFn ? this.idFn() : `job-${this.counter}`;
    const createdAt = this.nowFn();
    const record: JobRecord = {
      jobId,
      kind,
      ...(clientKey !== undefined ? { clientKey } : {}),
      status: delayMs > 0 ? "scheduled" : "running",
      createdAt,
      // MB-52: startedAt is the LAUNCH time, null until a scheduled job fires.
      startedAt: delayMs > 0 ? null : createdAt,
      truncated: false,
    };
    if (steps !== undefined) {
      record.steps = [];
      record.compound = true;
      record.stepCount = steps.length;
    }
    if (delayMs > 0) {
      record.delayMs = delayMs;
      record.scheduledFor = createdAt + delayMs;
    }
    this.records.set(jobId, record);
    this.prune();

    const launch = (): void => {
      if (record.status !== "running") return; // cancelled before fire
      if (steps !== undefined) {
        void this.runSequence(record, steps, clientKey, timeoutMs, stopOnError);
        return;
      }
      this.launchSingle(record, kind, payload, clientKey, timeoutMs);
    };

    if (delayMs > 0) {
      const timer = setTimeout(() => {
        this.timers.delete(jobId);
        if (record.status !== "scheduled") return;
        record.status = "running";
        // MB-52: the job starts now, not at enqueue time.
        record.startedAt = this.nowFn();
        this.emitChange();
        launch();
      }, delayMs);
      // A pending schedule must never keep the process alive by itself.
      const maybeUnref = timer as unknown as { unref?: () => void };
      if (typeof maybeUnref.unref === "function") maybeUnref.unref();
      this.timers.set(jobId, timer);
    } else {
      launch();
    }
    this.emitChange();
    return { jobId };
  }

  /** Submit one job and route its settlement onto `record`. */
  private launchSingle(
    record: JobRecord,
    kind: string,
    payload: unknown,
    clientKey: string | undefined,
    timeoutMs: number | undefined,
  ): void {
    const submitOpts: { clientKey?: string; timeoutMs?: number } = {};
    if (clientKey !== undefined) submitOpts.clientKey = clientKey;
    if (timeoutMs !== undefined) submitOpts.timeoutMs = timeoutMs;

    let promise: Promise<JobResultLike>;
    try {
      // Promise.resolve guards against a submitter returning a bare value.
      promise = Promise.resolve(this.submit(kind, payload ?? {}, submitOpts));
    } catch (e) {
      promise = Promise.reject(e);
    }
    promise.then(
      (res) => this.onFulfilled(record, res),
      (err) => this.onRejected(record, err),
    );
  }

  /**
   * Execute a compound job's steps strictly in order, one at a time.
   * Continue-on-error is the default; `stopOnError` fails the whole job at the
   * first failed step. A cancelled record stops launching further steps and
   * ignores the in-flight settlement (abandon semantics).
   */
  private async runSequence(
    record: JobRecord,
    steps: JobStep[],
    jobClientKey: string | undefined,
    timeoutMs: number | undefined,
    stopOnError: boolean,
  ): Promise<void> {
    for (let i = 0; i < steps.length; i += 1) {
      if (record.status !== "running") return; // cancelled between steps
      const step = steps[i] as JobStep;
      const stepClientKey =
        typeof step.clientKey === "string" && step.clientKey.length > 0 ? step.clientKey : jobClientKey;
      const submitOpts: { clientKey?: string; timeoutMs?: number } = {};
      if (stepClientKey !== undefined) submitOpts.clientKey = stepClientKey;
      if (timeoutMs !== undefined) submitOpts.timeoutMs = timeoutMs;
      const entry: JobStepResult = { index: i, kind: step.kind, ok: true };
      try {
        const res = await Promise.resolve(this.submit(step.kind, step.payload ?? {}, submitOpts));
        const resultLike = (res ?? {}) as JobResultLike;
        const isJobResult = typeof resultLike.ok === "boolean";
        const ok = isJobResult ? resultLike.ok === true : true;
        const value = isJobResult ? resultLike.value : res;
        if (ok) {
          const capped = this.capResult(value);
          if (capped.value !== undefined) entry.result = capped.value;
        } else {
          entry.ok = false;
          entry.error =
            typeof resultLike.error === "string" && resultLike.error.length > 0 ? resultLike.error : "step failed";
          if (value !== undefined) entry.result = this.capResult(value).value;
        }
      } catch (e) {
        entry.ok = false;
        entry.error = errorMessage(e);
      }
      // Abandon semantics: a settlement that lands after cancel() is ignored.
      if (record.status !== "running") return;
      if (record.steps === undefined) record.steps = [];
      record.steps.push(entry);
      this.emitChange();
      if (!entry.ok && stopOnError) {
        record.status = "failed";
        record.finishedAt = this.nowFn();
        record.error = `step ${i} (${step.kind}) failed: ${entry.error ?? "step failed"}`;
        this.prune();
        this.emitChange();
        this.notifySettled(record);
        return;
      }
    }
    if (record.status !== "running") return;
    record.status = "done";
    record.finishedAt = this.nowFn();
    this.prune();
    this.emitChange();
    this.notifySettled(record);
  }

  /** Copy of the record for `jobId`, or null when unknown/evicted. */
  status(jobId: string): JobRecord | null {
    const r = this.records.get(jobId);
    return r ? copyRecord(r) : null;
  }

  /**
   * Long-poll wait for a job to settle.
   *
   * - Resolves immediately (with a copy of the record) when the job is
   *   already terminal (`done` / `failed` / `cancelled`), or when
   *   `timeoutMs === 0`.
   * - Otherwise subscribes to the job's settlement: completion, failure
   *   (ok:false or rejection), cancel() and sequence stop/finish all wake
   *   every concurrent waiter with the settled record copy.
   * - On timeout resolves with the CURRENT record copy (never rejects for a
   *   timeout); the waiter is unregistered and any pending timer cleared.
   * - Unknown/evicted jobId rejects with `JobRegistryError` code
   *   `not_found` (same "unknown job" condition status() reports as null).
   * - Omitted timeoutMs waits until settlement.
   */
  waitFor(jobId: string, timeoutMs?: number): Promise<JobRecord> {
    if (timeoutMs !== undefined) {
      if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
        return Promise.reject(
          new JobRegistryError(
            "invalid_option",
            `waitFor(jobId, timeoutMs): timeoutMs must be a non-negative finite number (got ${String(timeoutMs)})`,
          ),
        );
      }
    }
    const record = this.records.get(jobId);
    if (!record) {
      return Promise.reject(new JobRegistryError("not_found", `unknown job "${String(jobId)}"`));
    }
    if (isTerminalStatus(record.status)) return Promise.resolve(copyRecord(record));
    if (timeoutMs === 0) return Promise.resolve(copyRecord(record));
    return new Promise<JobRecord>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        const set = this.waiters.get(jobId);
        if (set !== undefined) {
          set.delete(onSettle);
          if (set.size === 0) this.waiters.delete(jobId);
        }
        resolve(copyRecord(record));
      };
      const onSettle = (): void => finish();
      if (timeoutMs !== undefined) {
        // Ref'd on purpose: an awaited waitFor() must keep the event loop
        // alive until it settles (unref'd timers let embedders/tests exit
        // with the promise still pending).
        timer = setTimeout(finish, timeoutMs);
      }
      let set = this.waiters.get(jobId);
      if (set === undefined) {
        set = new Set<() => void>();
        this.waiters.set(jobId, set);
      }
      set.add(onSettle);
    });
  }

  /** Wake every waitFor() listener for a settled (terminal) record. */
  private notifySettled(record: JobRecord): void {
    const set = this.waiters.get(record.jobId);
    if (set === undefined) return;
    this.waiters.delete(record.jobId);
    for (const w of Array.from(set)) {
      try {
        w();
      } catch {
        /* waiter callbacks never break settlement */
      }
    }
  }

  /** Records newest-first, capped at `limit` (default: all retained). */
  list(limit?: number): JobRecord[] {
    const cap = typeof limit === "number" && Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : undefined;
    const out: JobRecord[] = [];
    const all = Array.from(this.records.values());
    for (let i = all.length - 1; i >= 0; i--) {
      const r = all[i]!;
      out.push(copyRecord(r));
      if (cap !== undefined && out.length >= cap) break;
    }
    return out;
  }

  /**
   * Additive, typed cancel outcome (MB-52): distinguishes unknown job
   * (`not_found`), already terminal (`already_terminal`), and a job that was
   * actually cancelled (`cancelled`). `cancel()` itself keeps returning a bare
   * boolean for back-compat; tools can use this to answer unknown ids with the
   * same typed `not_found` that job_status/job_poll/waitFor report.
   */
  cancelOutcome(jobId: string): CancelOutcome {
    const r = this.records.get(jobId);
    if (!r) return { cancelled: false, code: "not_found", status: null, jobId };
    const cancelled = this.cancel(jobId);
    return {
      cancelled,
      code: cancelled ? "cancelled" : "already_terminal",
      status: r.status,
      jobId,
    };
  }

  /**
   * Abandon a job. For `scheduled` jobs the pending timer is cleared so the
   * job never starts. For running jobs (single or compound) it marks the
   * record `cancelled` and ignores the pending promise's settlement; a running
   * sequence stops launching further steps. Best-effort cooperative
   * `job_cancel` is fired for running jobs only (see module docstring for why
   * it cannot reliably stop the Luau thread).
   * Returns false for unknown or already-finished jobs.
   */
  cancel(jobId: string): boolean {
    const r = this.records.get(jobId);
    if (!r) return false;
    if (r.status === "scheduled") {
      const timer = this.timers.get(jobId);
      if (timer !== undefined) {
        clearTimeout(timer);
        this.timers.delete(jobId);
      }
      r.status = "cancelled";
      r.finishedAt = this.nowFn();
      this.prune();
      this.emitChange();
      this.notifySettled(r);
      return true;
    }
    if (r.status !== "running") return false;
    r.status = "cancelled";
    r.finishedAt = this.nowFn();
    if (this.cooperativeCancel) {
      try {
        const p = Promise.resolve(
          this.submit("job_cancel", { jobId }, { ...(r.clientKey !== undefined ? { clientKey: r.clientKey } : {}), timeoutMs: 1000 }),
        );
        p.catch(() => { /* best-effort only */ });
      } catch {
        /* best-effort only */
      }
    }
    this.prune();
    this.emitChange();
    this.notifySettled(r);
    return true;
  }

  private emitChange(): void {
    if (!this.onChange) return;
    try { this.onChange(); } catch { /* hook failures never break mutations */ }
  }

  /**
   * Terminal records plus `scheduled` ones (a pending timer cannot survive a
   * restart, so it must be exported to be reported as interrupted), newest
   * last-`maxStored`, for durability.
   */
  exportState(): JobPersistedState {
    const finished = Array.from(this.records.values()).filter((r) => r.status !== "running");
    return {
      counter: this.counter,
      records: finished.slice(-this.maxStored).map((r) => copyRecord(r)),
    };
  }

  /**
   * Restore records; existing records are kept. A persisted `running` OR
   * `scheduled` record can never settle/start after a restart — its submitter
   * promise (or delay timer) died with the old process — so it is converted to
   * `failed` with `error: "interrupted_by_restart"` instead of being dropped
   * or left as a forever-running zombie. That applies to compound jobs too: a
   * sequence interrupted mid-run restores as `failed` with its partial `steps`
   * preserved (a sequence that had finished restores as `done`). Other invalid
   * entries are skipped. Accepts `{records}` or a bare array. Returns the
   * number restored (including converted running/scheduled records).
   */
  restoreState(state: unknown): number {
    const list = Array.isArray(state)
      ? state
      : state && typeof state === "object" && Array.isArray((state as Record<string, unknown>)["records"])
        ? ((state as Record<string, unknown>)["records"] as unknown[])
        : [];
    let restored = 0;
    for (const raw of list) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const r = raw as Record<string, unknown>;
      const jobId = typeof r["jobId"] === "string" && (r["jobId"] as string).length > 0 ? (r["jobId"] as string) : undefined;
      const kind = typeof r["kind"] === "string" && (r["kind"] as string).length > 0 ? (r["kind"] as string) : undefined;
      const status = r["status"];
      if (!jobId || !kind || this.records.has(jobId)) continue;
      if (status !== "done" && status !== "failed" && status !== "cancelled" && status !== "running" && status !== "scheduled") continue;
      const interrupted = status === "running" || status === "scheduled";
      // MB-52: persisted records may predate createdAt/nullable startedAt.
      // Fall back to the old numeric startedAt as the creation time.
      const legacyStarted = typeof r["startedAt"] === "number" && Number.isFinite(r["startedAt"] as number)
        ? (r["startedAt"] as number)
        : 0;
      const createdAt =
        typeof r["createdAt"] === "number" && Number.isFinite(r["createdAt"] as number)
          ? (r["createdAt"] as number)
          : legacyStarted;
      const startedAt =
        r["startedAt"] === null
          ? null
          : typeof r["startedAt"] === "number" && Number.isFinite(r["startedAt"] as number)
            ? (r["startedAt"] as number)
            : status === "scheduled"
              ? null
              : createdAt;
      const rec: JobRecord = {
        jobId, kind,
        status: interrupted ? "failed" : status,
        createdAt,
        startedAt,
        truncated: r["truncated"] === true,
      };
      if (interrupted) {
        rec.error = typeof r["error"] === "string" && (r["error"] as string).length > 0 ? (r["error"] as string) : "interrupted_by_restart";
        rec.finishedAt = typeof r["finishedAt"] === "number" ? (r["finishedAt"] as number) : this.nowFn();
      }
      if (typeof r["clientKey"] === "string") rec.clientKey = r["clientKey"] as string;
      if (typeof r["finishedAt"] === "number") rec.finishedAt = r["finishedAt"] as number;
      if ("result" in r) rec.result = r["result"];
      if (typeof r["error"] === "string") rec.error = r["error"] as string;
      if (typeof r["bridgeJobId"] === "string") rec.bridgeJobId = r["bridgeJobId"] as string;
      const steps = sanitizeStepResults(r["steps"]);
      if (steps !== undefined) {
        rec.steps = steps;
        // MB-52: preserve the compound marker (or derive it for older data).
        rec.compound = typeof r["compound"] === "boolean" ? (r["compound"] as boolean) : true;
        rec.stepCount =
          typeof r["stepCount"] === "number" && Number.isFinite(r["stepCount"] as number)
            ? (r["stepCount"] as number)
            : steps.length;
      }
      if (typeof r["scheduledFor"] === "number" && Number.isFinite(r["scheduledFor"] as number)) {
        rec.scheduledFor = r["scheduledFor"] as number;
      }
      if (typeof r["delayMs"] === "number" && Number.isFinite(r["delayMs"] as number) && (r["delayMs"] as number) > 0) {
        rec.delayMs = r["delayMs"] as number;
      }
      this.records.set(jobId, rec);
      const m = /^job-(\d+)$/.exec(jobId);
      if (m) this.counter = Math.max(this.counter, Number(m[1]));
      restored += 1;
    }
    if (state && typeof state === "object" && !Array.isArray(state)) {
      const c = (state as Record<string, unknown>)["counter"];
      if (typeof c === "number" && Number.isFinite(c)) this.counter = Math.max(this.counter, Math.floor(c));
    }
    if (restored > 0) {
      this.prune();
      this.emitChange();
    }
    return restored;
  }

  /**
   * Evict oldest terminal records beyond `maxStored`. Running and `scheduled`
   * records are never evicted. Returns evicted count.
   */
  prune(): number {
    let evicted = 0;
    const finished = Array.from(this.records.values()).filter((r) => isTerminalStatus(r.status));
    let excess = finished.length - this.maxStored;
    for (const r of finished) {
      if (excess <= 0) break;
      this.records.delete(r.jobId);
      evicted += 1;
      excess -= 1;
    }
    if (evicted > 0) this.emitChange();
    return evicted;
  }

  private onFulfilled(record: JobRecord, res: unknown): void {
    if (record.status === "cancelled") return; // abandon semantics: ignore late settlement
    if (record.status !== "running") return;
    const resultLike = (res ?? {}) as JobResultLike;
    record.finishedAt = this.nowFn();
    if (typeof resultLike.id === "string") record.bridgeJobId = resultLike.id;
    const isJobResult = typeof (res as JobResultLike)?.ok === "boolean";
    const ok = isJobResult ? resultLike.ok === true : true;
    const value = isJobResult ? resultLike.value : res;
    if (ok) {
      record.status = "done";
      const capped = this.capResult(value);
      record.result = capped.value;
      record.truncated = capped.truncated;
    } else {
      record.status = "failed";
      record.error = typeof resultLike.error === "string" && resultLike.error.length > 0 ? resultLike.error : "job failed";
      if (value !== undefined) {
        const capped = this.capResult(value);
        record.result = capped.value;
        record.truncated = capped.truncated;
      }
    }
    this.prune();
    this.emitChange();
    this.notifySettled(record);
  }

  private onRejected(record: JobRecord, err: unknown): void {
    if (record.status === "cancelled") return; // abandon semantics
    if (record.status !== "running") return;
    record.status = "failed";
    record.finishedAt = this.nowFn();
    record.error = errorMessage(err);
    this.prune();
    this.emitChange();
    this.notifySettled(record);
  }

  private capResult(value: unknown): { value: unknown; truncated: boolean } {
    const json = tryJson(value);
    if (json === null) {
      const marker: JobTruncationMarker = { truncated: true, estimatedBytes: -1, preview: "", reason: "unserializable" };
      return { value: marker, truncated: true };
    }
    if (json.length <= this.maxResultBytes) return { value, truncated: false };
    const marker: JobTruncationMarker = {
      truncated: true,
      estimatedBytes: json.length,
      preview: json.slice(0, this.maxResultBytes),
      reason: "oversize",
    };
    return { value: marker, truncated: true };
  }
}

export default JobRegistry;
