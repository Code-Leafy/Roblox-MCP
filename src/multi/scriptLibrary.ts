// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Server-side script library: host-stored Lua/Luau snippets the MCP server can
 * save, list, read, remove, and execute on one Roblox client or broadcast to
 * every connected client. Also owns the opt-in autoexec queue (env-gated).
 *
 * Persistence choice
 * ------------------
 * One small JSON index (`index.json`) plus one file per script
 * (`scripts/<name>.lua`), all rooted in a VirtualFS sandbox (src/host/vfs.ts)
 * at `storeDir` (default `.roblox-mcp/library`). Rationale:
 *  - sources are kept out of the index so the index stays a few hundred bytes
 *    per script and can never trip VirtualFS maxFileBytes as the library grows;
 *  - every script file is content-addressed by sha256 in the index, so a
 *    tampered/truncated file is detected on load (warning "hash_mismatch",
 *    entry skipped) instead of being executed blindly;
 *  - VirtualFS gives path containment for free (traversal / symlink escape /
 *    colon / control chars are rejected by the VFS itself); names are also
 *    validated lexically before any path is built.
 * Atomicity: VirtualFS has no rename, so the index is written directly with
 * `writefile` (truncate + write). A crash mid-write can leave a partial index;
 * the next load detects invalid JSON / bad shape, records a typed
 * `{code:"corrupt_index"}` warning in `warnings`, and starts with an empty
 * library (existing `.lua` files are left in place as orphans). Corrupt or
 * missing individual entries are skipped with their own typed warnings.
 *
 * Never touches executor folders (Frost AutoExecute / Solara autoexec); the
 * MCP server only ever writes inside the host-side storeDir.
 *
 * Run / broadcast contract
 * ------------------------
 * run(name, { clientKey?, broadcast?, timeoutMs? }) executes the saved source
 * through the bridge job kind "execute" with payload { code: source }.
 *  - broadcast: `broadcast: true` or `clientKey: "*"` fans out via
 *    bridge.submitJobMulti. Broadcast is ONLY available through run(); the
 *    library never broadcasts anything else. Passing a specific clientKey
 *    together with broadcast is rejected ("invalid_arg").
 *  - targeted: bridge.submitJob("execute", { code }, { clientKey?, timeoutMs? }).
 *    Omitting clientKey lets the bridge pick its active client.
 *  - results/errors are returned verbatim per target, including the
 *    ClientRouteError code ("unknown_client" | "client_ambiguous" |
 *    "client_offline") when the bridge rejects routing. run() itself only
 *    throws for local problems (bad name/args, unknown script, store I/O).
 *
 * Autoexec (opt-in, default OFF)
 * ------------------------------
 * Gate: BOTH `autoRun: true` on the script AND env ROBLOX_MCP_LIBRARY_AUTORUN
 * === "1" on the MCP server process. With the gate off, autoRun is recorded
 * and listed but no job is ever queued: onClientScan/runAutoexecFor return
 * `{ skipped: "autorun_disabled", ... }` and empty queues.
 *  - onClientScan(clientKey) drains (does not execute) the autoRun scripts
 *    that have not yet been delivered to that client and returns
 *    `{ clientKey, jobs: [{name, code}], delivered }` for the wiring layer to
 *    execute. Delivery is recorded immediately, so calling it again for the
 *    same client returns an empty queue.
 *  - At most once per (name, source hash, clientKey) per library instance
 *    process lifetime. Re-armed only when the hash changes (script re-saved
 *    with different content) or when the client reconnects after >= 60s of
 *    absence (measured between scans for that clientKey, RECONNECT_REARM_MS).
 *  - runAutoexecFor(clientKey) drains and executes the queued jobs itself via
 *    bridge.submitJob targeted at that clientKey, returning settled per-script
 *    results (never rejects on per-job failure).
 *
 * Erasable TS only (no enums / namespaces / parameter properties).
 */
import { createHash } from "node:crypto";
import { VirtualFS, isVfsError } from "../host/vfs.js";

// ---------------------------------------------------------------------------
// Bridge surface (structural, so a fake bridge works in tests and the real
// src/bridge.ts Bridge class satisfies it; see the compile-time check below)
// ---------------------------------------------------------------------------

/** JobResult subset ScriptLibrary reads (matches bridge.ts JobResult). */
export interface LibraryJobResult {
  ok: boolean;
  value?: unknown;
  error?: string;
  logs?: unknown;
}

/** Per-client settled entry (matches bridge.ts MultiJobResult). */
export interface LibraryMultiJobResult {
  key: string;
  ok: boolean;
  result?: LibraryJobResult;
  error?: string;
  code?: string;
}

export interface LibrarySubmitOptions {
  clientKey?: string;
  timeoutMs?: number;
}

/** The slice of Bridge that ScriptLibrary needs. Overloads mirror src/bridge.ts. */
export interface LibraryBridge {
  submitJob(kind: string, payload?: unknown, timeoutMs?: number): Promise<LibraryJobResult>;
  submitJob(kind: string, payload: unknown, opts: LibrarySubmitOptions): Promise<LibraryJobResult>;
  submitJobMulti?(kind: string, payload?: unknown, opts?: { timeoutMs?: number }): Promise<LibraryMultiJobResult[]>;
}

// Compile-time assertion only (erased at runtime): the real Bridge is assignable.
type _RealBridgeAssignable = import("../bridge.js").Bridge extends LibraryBridge ? true : never;
const _realBridgeCheck: _RealBridgeAssignable = true;
void _realBridgeCheck;

// ---------------------------------------------------------------------------
// Constants + errors
// ---------------------------------------------------------------------------

export const DEFAULT_STORE_DIR = ".roblox-mcp/library";
/** Hard cap on one script's source size in UTF-8 bytes (256 KiB). */
export const MAX_SOURCE_BYTES = 256 * 1024;
export const MAX_SCRIPT_NAME_LENGTH = 64;
/** Env var that must equal "1" (in addition to autoRun:true) for autoexec to fire. */
export const AUTORUN_ENV = "ROBLOX_MCP_LIBRARY_AUTORUN";
/** A scan for the same clientKey at least this long after the previous scan re-arms autoexec. */
export const RECONNECT_REARM_MS = 60_000;

const INDEX_FILE = "index.json";
const SCRIPTS_DIR = "scripts";
const INDEX_VERSION = 1;
const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const JOB_KIND_EXECUTE = "execute";

export type ScriptLibraryErrorCode =
  | "invalid_name"
  | "invalid_arg"
  | "invalid_source"
  | "too_large"
  | "not_found"
  | "broadcast_unsupported"
  | "store_io";

/** Typed error with a stable machine-readable `code`. */
export class ScriptLibraryError extends Error {
  readonly code: ScriptLibraryErrorCode;
  constructor(code: ScriptLibraryErrorCode, message: string) {
    super(message);
    this.name = "ScriptLibraryError";
    this.code = code;
  }
}

export function isScriptLibraryError(err: unknown): err is ScriptLibraryError {
  return err instanceof ScriptLibraryError;
}

/** Typed store warning recorded while loading index.json / script files. */
export type StoreWarningCode = "corrupt_index" | "invalid_entry" | "missing_script" | "hash_mismatch" | "io";

export interface StoreWarning {
  code: StoreWarningCode;
  message: string;
  entry?: string;
}

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export interface ScriptLibraryOptions {
  bridge: LibraryBridge;
  /** Host store directory (default ".roblox-mcp/library"). Ignored when `vfs` is given. */
  storeDir?: string;
  /** Pre-built VirtualFS sandbox; when supplied it is used as-is and storeDir is ignored. */
  vfs?: VirtualFS;
  /** Env source for the ROBLOX_MCP_LIBRARY_AUTORUN gate. Default process.env (read live). */
  env?: Record<string, string | undefined>;
  /** Injectable clock (epoch ms) for updatedAt and reconnect re-arm timing. Default Date.now. */
  now?: () => number;
}

export interface SaveScriptOptions {
  /** Recorded autoexec opt-in; default false. Overwrite replaces the whole record. */
  autoRun?: boolean;
}

/** Full stored record returned by get(). */
export interface ScriptRecord {
  name: string;
  source: string;
  autoRun: boolean;
  updatedAt: string;
  /** sha256 hex of source (UTF-8). */
  hash: string;
  /** UTF-8 byte length of source. */
  size: number;
}

/** List entry (metadata only, never the source). */
export interface ScriptSummary {
  name: string;
  size: number;
  autoRun: boolean;
  updatedAt: string;
}

export interface SaveResult {
  name: string;
  size: number;
  autoRun: boolean;
  updatedAt: string;
  hash: string;
  created: boolean;
  updated: boolean;
}

export interface ScriptRunOptions {
  /** Target clientKey; "*" is accepted as broadcast shorthand. Omit for bridge active client. */
  clientKey?: string;
  /** Fan out to every connected client via submitJobMulti. Allowed only on run(). */
  broadcast?: boolean;
  /** Job timeout in ms forwarded to the bridge. */
  timeoutMs?: number;
}

/** One target's settled outcome (broadcast: one per connected client; targeted: the single client). */
export interface RunTargetResult {
  clientKey: string | null;
  ok: boolean;
  value?: unknown;
  error?: string;
  /** ClientRouteError code (unknown_client | client_ambiguous | client_offline) when routing failed. */
  code?: string;
  logs?: unknown;
  /** Wall time of the call that produced this entry (fan-out time for broadcast entries). */
  durationMs: number;
  /** Verbatim bridge JobResult (present for broadcast entries). */
  result?: LibraryJobResult;
}

export interface ScriptRunResult {
  name: string;
  hash: string;
  /** Targeted: the job's ok. Broadcast: every target ok (vacuously true with zero clients). */
  ok: boolean;
  broadcast: boolean;
  clientKey: string | null;
  durationMs: number;
  value?: unknown;
  error?: string;
  code?: string;
  logs?: unknown;
  /** Always an array: one entry per target (length 1 for a targeted run, 0..N for broadcast). */
  results: RunTargetResult[];
}

export interface AutoexecJob {
  name: string;
  code: string;
}

export interface ClientScanResult {
  clientKey: string;
  /** Autoexec scripts drained for this client, sorted by name. Caller/wiring executes these. */
  jobs: AutoexecJob[];
  delivered: number;
  /** Present only when the env gate is off; jobs is then empty. */
  skipped?: "autorun_disabled";
}

export interface AutoexecResult {
  name: string;
  clientKey: string;
  ok: boolean;
  value?: unknown;
  error?: string;
  code?: string;
  logs?: unknown;
  durationMs: number;
}

export interface AutoexecRunResult {
  clientKey: string;
  results: AutoexecResult[];
  skipped?: "autorun_disabled";
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface IndexEntry {
  name: string;
  autoRun: boolean;
  updatedAt: string;
  hash: string;
  size: number;
}

interface IndexFile {
  version: number;
  scripts: IndexEntry[];
}

interface WireFiredState {
  /** script name -> source hash last delivered to this clientKey. */
  hashes: Map<string, string>;
  lastScanAt: number;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function describeError(err: unknown): { message: string; code?: string } {
  const message = err instanceof Error ? err.message : String(err);
  const rawCode = err && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
  return typeof rawCode === "string" && rawCode.length > 0 ? { message, code: rawCode } : { message };
}

function byName(a: { name: string }, b: { name: string }): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function scriptPath(name: string): string {
  return `${SCRIPTS_DIR}/${name}.lua`;
}

/**
 * Validate a script name. Rules (documented choice):
 *  - string matching ^[A-Za-z0-9._-]{1,64}$ (pinned gap slug pattern widened
 *    to the task's full charset, preserving case);
 *  - no ".." anywhere (covers "." and ".." themselves and blocks traversal
 *    segments before a path is ever built);
 *  - no trailing "." (Windows strips trailing dots from filenames);
 *  - not a Windows reserved device name (CON, PRN, AUX, NUL, COM1-9, LPT1-9).
 * Throws ScriptLibraryError("invalid_name").
 */
export function validateScriptName(name: unknown): string {
  if (typeof name !== "string") {
    throw new ScriptLibraryError("invalid_name", "script name must be a string");
  }
  if (name.length === 0 || name.length > MAX_SCRIPT_NAME_LENGTH) {
    throw new ScriptLibraryError("invalid_name", `script name must be 1..${MAX_SCRIPT_NAME_LENGTH} characters`);
  }
  if (!NAME_RE.test(name)) {
    throw new ScriptLibraryError("invalid_name", `script name ${JSON.stringify(name)} must match ${NAME_RE.source}`);
  }
  if (name.includes("..")) {
    throw new ScriptLibraryError("invalid_name", `script name ${JSON.stringify(name)} must not contain ".."`);
  }
  if (name.endsWith(".")) {
    throw new ScriptLibraryError("invalid_name", `script name ${JSON.stringify(name)} must not end with "."`);
  }
  const stem = name.split(".")[0] ?? name;
  if (WINDOWS_RESERVED_RE.test(stem)) {
    throw new ScriptLibraryError("invalid_name", `script name ${JSON.stringify(name)} is a reserved device name`);
  }
  return name;
}

function validateClientKey(clientKey: unknown): string {
  if (typeof clientKey !== "string" || clientKey.length === 0) {
    throw new ScriptLibraryError("invalid_arg", "clientKey must be a non-empty string");
  }
  if (clientKey === "*") {
    throw new ScriptLibraryError("invalid_arg", 'clientKey "*" is a broadcast wildcard, not a client target');
  }
  return clientKey;
}

function validateRunOptions(opts: ScriptRunOptions | undefined): { clientKey: string | undefined; broadcast: boolean; timeoutMs: number | undefined } {
  const o: ScriptRunOptions = opts ?? {};
  if (typeof o !== "object" || o === null || Array.isArray(o)) {
    throw new ScriptLibraryError("invalid_arg", "run options must be an object");
  }
  if (o.broadcast !== undefined && typeof o.broadcast !== "boolean") {
    throw new ScriptLibraryError("invalid_arg", "broadcast must be a boolean");
  }
  if (o.clientKey !== undefined && (typeof o.clientKey !== "string" || o.clientKey.length === 0)) {
    throw new ScriptLibraryError("invalid_arg", "clientKey must be a non-empty string when provided");
  }
  if (o.timeoutMs !== undefined && (typeof o.timeoutMs !== "number" || !Number.isFinite(o.timeoutMs) || o.timeoutMs <= 0)) {
    throw new ScriptLibraryError("invalid_arg", "timeoutMs must be a positive finite number when provided");
  }
  const wildcard = o.clientKey === "*";
  const broadcast = o.broadcast === true || wildcard;
  if (broadcast && o.clientKey !== undefined && o.clientKey !== "*") {
    throw new ScriptLibraryError("invalid_arg", 'clientKey cannot be combined with broadcast:true (use clientKey "*" or broadcast:true alone)');
  }
  return {
    clientKey: broadcast ? undefined : o.clientKey,
    broadcast,
    timeoutMs: o.timeoutMs,
  };
}

// ---------------------------------------------------------------------------
// ScriptLibrary
// ---------------------------------------------------------------------------

export class ScriptLibrary {
  private readonly bridge: LibraryBridge;
  private readonly vfs: VirtualFS;
  private readonly env: Record<string, string | undefined>;
  private readonly now: () => number;
  private readonly records: Map<string, ScriptRecord>;
  private readonly fired: Map<string, WireFiredState>;
  private loaded: boolean;
  private loadPromise: Promise<void> | null;
  private lockTail: Promise<void>;

  /** Typed warnings from the most recent store load (empty for a healthy store). */
  readonly warnings: StoreWarning[];

  constructor(opts: ScriptLibraryOptions) {
    if (!opts || typeof opts !== "object") {
      throw new ScriptLibraryError("invalid_arg", "ScriptLibrary requires an options object with a bridge");
    }
    const bridge = opts.bridge;
    if (!bridge || typeof bridge !== "object" || typeof bridge.submitJob !== "function") {
      throw new ScriptLibraryError("invalid_arg", "bridge must provide submitJob(kind, payload, opts)");
    }
    this.bridge = bridge;
    if (opts.vfs) {
      this.vfs = opts.vfs;
    } else {
      const dir = opts.storeDir === undefined ? DEFAULT_STORE_DIR : opts.storeDir;
      try {
        this.vfs = new VirtualFS(dir);
      } catch (err) {
        throw new ScriptLibraryError("invalid_arg", `invalid storeDir: ${errMessage(err)}`);
      }
    }
    this.env = opts.env ?? process.env;
    this.now = typeof opts.now === "function" ? opts.now : Date.now;
    this.records = new Map<string, ScriptRecord>();
    this.fired = new Map<string, WireFiredState>();
    this.loaded = false;
    this.loadPromise = null;
    this.lockTail = Promise.resolve();
    this.warnings = [];
  }

  /** True when env ROBLOX_MCP_LIBRARY_AUTORUN === "1" (second half of the autoexec gate). */
  get autoexecEnabled(): boolean {
    return this.env[AUTORUN_ENV] === "1";
  }

  /** Resolved VirtualFS root directory of the store. */
  get storeRoot(): string {
    return this.vfs.rootDir;
  }

  // -- locking + loading ----------------------------------------------------

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lockTail.then(fn, fn);
    this.lockTail = run.then(() => undefined, () => undefined);
    return run;
  }

  private ensureLoaded(): Promise<void> {
    if (this.loaded) return Promise.resolve();
    if (!this.loadPromise) {
      this.loadPromise = this.load().finally(() => {
        this.loadPromise = null;
      });
    }
    return this.loadPromise;
  }

  private warn(code: StoreWarningCode, message: string, entry?: string): void {
    const w: StoreWarning = { code, message };
    if (entry !== undefined) w.entry = entry;
    this.warnings.push(w);
  }

  private async load(): Promise<void> {
    this.records.clear();
    this.warnings.length = 0;
    let raw: string;
    try {
      raw = await this.vfs.readfile(INDEX_FILE);
    } catch (err) {
      if (isVfsError(err) && err.code === "not_found") {
        this.loaded = true; // fresh store: no index yet, no warning
        return;
      }
      this.warn("io", `index.json could not be read (${errMessage(err)}); starting with an empty library`);
      this.loaded = true;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      this.warn("corrupt_index", `index.json is not valid JSON (${errMessage(err)}); starting with an empty library`);
      this.loaded = true;
      return;
    }
    const idx = parsed as Partial<IndexFile> | null;
    if (!idx || typeof idx !== "object" || Array.isArray(idx) || !Array.isArray(idx.scripts)) {
      this.warn("corrupt_index", "index.json has an unexpected shape (expected {version, scripts: []}); starting with an empty library");
      this.loaded = true;
      return;
    }
    if (idx.version !== INDEX_VERSION) {
      this.warn("corrupt_index", `index.json has unsupported version ${JSON.stringify(idx.version)} (expected ${INDEX_VERSION}); starting with an empty library`);
      this.loaded = true;
      return;
    }
    for (const rawEntry of idx.scripts as unknown[]) {
      const e = rawEntry as Partial<IndexEntry> | null;
      if (!e || typeof e !== "object" || Array.isArray(e)) {
        this.warn("invalid_entry", "index.json contains a non-object script entry; skipped");
        continue;
      }
      let name: string;
      try {
        name = validateScriptName(e.name);
      } catch (err) {
        this.warn("invalid_entry", `index.json entry has an invalid name (${errMessage(err)}); skipped`, typeof e.name === "string" ? e.name : undefined);
        continue;
      }
      if (typeof e.autoRun !== "boolean" || typeof e.updatedAt !== "string" || typeof e.hash !== "string" || !SHA256_RE.test(e.hash) || typeof e.size !== "number" || !Number.isInteger(e.size) || e.size < 0) {
        this.warn("invalid_entry", `index.json entry "${name}" has malformed metadata; skipped`, name);
        continue;
      }
      if (e.size > MAX_SOURCE_BYTES) {
        this.warn("invalid_entry", `index.json entry "${name}" declares ${e.size} bytes, above the ${MAX_SOURCE_BYTES}-byte cap; skipped`, name);
        continue;
      }
      if (this.records.has(name)) {
        this.warn("invalid_entry", `index.json contains a duplicate entry for "${name}"; later duplicate skipped`, name);
        continue;
      }
      let source: string;
      try {
        source = await this.vfs.readfile(scriptPath(name));
      } catch (err) {
        if (isVfsError(err) && err.code === "not_found") {
          this.warn("missing_script", `script file for "${name}" is missing; entry skipped`, name);
        } else {
          this.warn("io", `script file for "${name}" could not be read (${errMessage(err)}); entry skipped`, name);
        }
        continue;
      }
      const size = Buffer.byteLength(source, "utf8");
      const hash = sha256Hex(source);
      if (hash !== e.hash) {
        this.warn("hash_mismatch", `script file for "${name}" does not match its recorded sha256; entry skipped`, name);
        continue;
      }
      if (size > MAX_SOURCE_BYTES) {
        this.warn("invalid_entry", `script file for "${name}" is ${size} bytes, above the ${MAX_SOURCE_BYTES}-byte cap; entry skipped`, name);
        continue;
      }
      this.records.set(name, { name, source, autoRun: e.autoRun, updatedAt: e.updatedAt, hash, size });
    }
    this.loaded = true;
  }

  private indexBodyFor(map: Map<string, ScriptRecord>): string {
    const scripts: IndexEntry[] = [...map.values()].sort(byName).map((r) => ({
      name: r.name,
      autoRun: r.autoRun,
      updatedAt: r.updatedAt,
      hash: r.hash,
      size: r.size,
    }));
    const body: IndexFile = { version: INDEX_VERSION, scripts };
    return JSON.stringify(body, null, 2) + "\n";
  }

  private async writeIndexFrom(map: Map<string, ScriptRecord>): Promise<void> {
    await this.vfs.writefile(INDEX_FILE, this.indexBodyFor(map));
  }

  // -- CRUD -----------------------------------------------------------------

  /**
   * Save (create or overwrite) a script. Validates the name, rejects sources
   * over 256 KiB (UTF-8 bytes), writes scripts/<name>.lua then index.json, and
   * updates memory only after both writes succeed.
   */
  async save(name: string, source: string, opts: SaveScriptOptions = {}): Promise<SaveResult> {
    const validName = validateScriptName(name);
    if (typeof source !== "string") {
      throw new ScriptLibraryError("invalid_source", "source must be a string");
    }
    const size = Buffer.byteLength(source, "utf8");
    if (size > MAX_SOURCE_BYTES) {
      throw new ScriptLibraryError("too_large", `source is ${size} bytes, exceeding the ${MAX_SOURCE_BYTES}-byte limit`);
    }
    if (opts !== undefined && (typeof opts !== "object" || opts === null || Array.isArray(opts))) {
      throw new ScriptLibraryError("invalid_arg", "save options must be an object");
    }
    if (opts.autoRun !== undefined && typeof opts.autoRun !== "boolean") {
      throw new ScriptLibraryError("invalid_arg", "autoRun must be a boolean");
    }
    const autoRun = opts.autoRun === true;
    return this.withLock(async () => {
      await this.ensureLoaded();
      const previous = this.records.get(validName);
      const updatedAt = new Date(this.now()).toISOString();
      const hash = sha256Hex(source);
      const record: ScriptRecord = { name: validName, source, autoRun, updatedAt, hash, size };
      const next = new Map<string, ScriptRecord>(this.records);
      next.set(validName, record);
      try {
        await this.vfs.writefile(scriptPath(validName), source);
        await this.writeIndexFrom(next);
      } catch (err) {
        throw new ScriptLibraryError("store_io", `save("${validName}") failed: ${errMessage(err)}`);
      }
      this.records.set(validName, record);
      return {
        name: validName,
        size,
        autoRun,
        updatedAt,
        hash,
        created: previous === undefined,
        updated: previous !== undefined,
      };
    });
  }

  /** Metadata for every stored script, sorted by name. Never includes source. */
  async list(): Promise<ScriptSummary[]> {
    return this.withLock(async () => {
      await this.ensureLoaded();
      return [...this.records.values()].sort(byName).map((r) => ({
        name: r.name,
        size: r.size,
        autoRun: r.autoRun,
        updatedAt: r.updatedAt,
      }));
    });
  }

  /** Full record (including source) or null when no script with that name exists. Invalid names throw invalid_name. */
  async get(name: string): Promise<ScriptRecord | null> {
    const validName = validateScriptName(name);
    return this.withLock(async () => {
      await this.ensureLoaded();
      const r = this.records.get(validName);
      return r ? { ...r } : null;
    });
  }

  /** Remove a script (file + index entry). Returns true when it existed. */
  async remove(name: string): Promise<boolean> {
    const validName = validateScriptName(name);
    return this.withLock(async () => {
      await this.ensureLoaded();
      if (!this.records.has(validName)) return false;
      const next = new Map<string, ScriptRecord>(this.records);
      next.delete(validName);
      try {
        await this.writeIndexFrom(next);
      } catch (err) {
        throw new ScriptLibraryError("store_io", `remove("${validName}") failed: ${errMessage(err)}`);
      }
      try {
        await this.vfs.delfile(scriptPath(validName));
      } catch (err) {
        if (!(isVfsError(err) && err.code === "not_found")) {
          // Index no longer references the file; report the orphan cleanup failure as a warning.
          this.warn("io", `script file for "${validName}" could not be deleted after index update (${errMessage(err)})`, validName);
        }
      }
      this.records.delete(validName);
      return true;
    });
  }

  // -- execution ------------------------------------------------------------

  /**
   * Execute a saved script. Targeted by default (bridge active client, or
   * opts.clientKey when given); broadcast with opts.broadcast === true or
   * opts.clientKey === "*" via bridge.submitJobMulti. Per-target results and
   * errors (including ClientRouteError codes) are returned verbatim; only
   * local errors (invalid name/options, unknown script, missing submitJobMulti)
   * throw ScriptLibraryError.
   */
  async run(name: string, opts: ScriptRunOptions = {}): Promise<ScriptRunResult> {
    const validName = validateScriptName(name);
    const { clientKey, broadcast, timeoutMs } = validateRunOptions(opts);
    const record = await this.get(validName);
    if (!record) {
      throw new ScriptLibraryError("not_found", `script "${validName}" not found in the library`);
    }
    const payload = { code: record.source };

    if (broadcast) {
      const multi = this.bridge.submitJobMulti;
      if (typeof multi !== "function") {
        throw new ScriptLibraryError("broadcast_unsupported", "bridge does not implement submitJobMulti; broadcast is unavailable");
      }
      const started = this.now();
      let settled: LibraryMultiJobResult[];
      try {
        settled = await multi.call(this.bridge, JOB_KIND_EXECUTE, payload, timeoutMs !== undefined ? { timeoutMs } : {});
      } catch (err) {
        // submitJobMulti is documented never to reject; stay defensive and surface the failure.
        const info = describeError(err);
        const durationMs = Math.max(0, this.now() - started);
        const target: RunTargetResult = { clientKey: null, ok: false, error: info.message, durationMs };
        if (info.code !== undefined) target.code = info.code;
        const out: ScriptRunResult = {
          name: record.name,
          hash: record.hash,
          ok: false,
          broadcast: true,
          clientKey: null,
          durationMs,
          error: info.message,
          results: [target],
        };
        if (info.code !== undefined) out.code = info.code;
        return out;
      }
      const durationMs = Math.max(0, this.now() - started);
      const entries = Array.isArray(settled) ? settled : [];
      const results: RunTargetResult[] = entries.map((m): RunTargetResult => {
        const jobResult = m && typeof m === "object" ? m.result : undefined;
        const error = m && typeof m.error === "string" ? m.error : jobResult && typeof jobResult.error === "string" ? jobResult.error : undefined;
        const target: RunTargetResult = {
          clientKey: m && typeof m.key === "string" ? m.key : null,
          ok: !!(m && m.ok === true),
          durationMs,
        };
        if (jobResult && jobResult.value !== undefined) target.value = jobResult.value;
        if (error !== undefined) target.error = error;
        if (m && typeof m.code === "string") target.code = m.code;
        if (jobResult && jobResult.logs !== undefined) target.logs = jobResult.logs;
        if (jobResult !== undefined) target.result = jobResult;
        return target;
      });
      return {
        name: record.name,
        hash: record.hash,
        ok: results.every((r) => r.ok),
        broadcast: true,
        clientKey: null,
        durationMs,
        results,
      };
    }

    const submitOpts: LibrarySubmitOptions = {};
    if (clientKey !== undefined) submitOpts.clientKey = clientKey;
    if (timeoutMs !== undefined) submitOpts.timeoutMs = timeoutMs;
    const started = this.now();
    try {
      const job = await this.bridge.submitJob(JOB_KIND_EXECUTE, payload, submitOpts);
      const durationMs = Math.max(0, this.now() - started);
      const target: RunTargetResult = {
        clientKey: clientKey ?? null,
        ok: !!(job && job.ok === true),
        durationMs,
      };
      if (job && job.value !== undefined) target.value = job.value;
      if (job && typeof job.error === "string") target.error = job.error;
      if (job && job.logs !== undefined) target.logs = job.logs;
      if (job !== undefined) target.result = job;
      const out: ScriptRunResult = {
        name: record.name,
        hash: record.hash,
        ok: target.ok,
        broadcast: false,
        clientKey: clientKey ?? null,
        durationMs,
        results: [target],
      };
      if (target.value !== undefined) out.value = target.value;
      if (target.error !== undefined) out.error = target.error;
      if (target.logs !== undefined) out.logs = target.logs;
      return out;
    } catch (err) {
      const info = describeError(err);
      const durationMs = Math.max(0, this.now() - started);
      const target: RunTargetResult = {
        clientKey: clientKey ?? null,
        ok: false,
        error: info.message,
        durationMs,
      };
      if (info.code !== undefined) target.code = info.code;
      const out: ScriptRunResult = {
        name: record.name,
        hash: record.hash,
        ok: false,
        broadcast: false,
        clientKey: clientKey ?? null,
        durationMs,
        error: info.message,
        results: [target],
      };
      if (info.code !== undefined) out.code = info.code;
      return out;
    }
  }

  // -- autoexec -------------------------------------------------------------

  /**
   * Drain (queue only, no execution) the autoRun scripts that should fire for
   * a newly registered/seen clientKey. Caller/wiring executes the returned
   * jobs. Gate OFF -> `{ clientKey, jobs: [], delivered: 0, skipped: "autorun_disabled" }`.
   * Delivered (name, hash) pairs are recorded for that clientKey, so repeat
   * scans return an empty queue; changing the script's hash or a reconnect
   * after >= RECONNECT_REARM_MS (60s between scans) re-arms it.
   */
  async onClientScan(clientKey: string): Promise<ClientScanResult> {
    const key = validateClientKey(clientKey);
    if (!this.autoexecEnabled) {
      return { clientKey: key, jobs: [], delivered: 0, skipped: "autorun_disabled" };
    }
    return this.withLock(async () => {
      await this.ensureLoaded();
      const nowMs = this.now();
      let state = this.fired.get(key);
      if (state && nowMs - state.lastScanAt >= RECONNECT_REARM_MS) {
        state.hashes.clear(); // reconnect after >= 60s absence: re-arm every script
      }
      if (!state) {
        state = { hashes: new Map<string, string>(), lastScanAt: nowMs };
        this.fired.set(key, state);
      }
      state.lastScanAt = nowMs;
      const jobs: AutoexecJob[] = [];
      for (const record of [...this.records.values()].sort(byName)) {
        if (!record.autoRun) continue;
        if (state.hashes.get(record.name) === record.hash) continue;
        jobs.push({ name: record.name, code: record.source });
        state.hashes.set(record.name, record.hash);
      }
      return { clientKey: key, jobs, delivered: jobs.length };
    });
  }

  /**
   * Drain autoRun scripts for a client and execute them via the bridge's
   * targeted submitJob. Per-job failures are settled into the returned array
   * (never rejects). Gate OFF -> `{ clientKey, results: [], skipped: "autorun_disabled" }`.
   */
  async runAutoexecFor(clientKey: string, opts: { timeoutMs?: number } = {}): Promise<AutoexecRunResult> {
    const key = validateClientKey(clientKey);
    if (opts && opts.timeoutMs !== undefined && (typeof opts.timeoutMs !== "number" || !Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0)) {
      throw new ScriptLibraryError("invalid_arg", "timeoutMs must be a positive finite number when provided");
    }
    if (!this.autoexecEnabled) {
      return { clientKey: key, results: [], skipped: "autorun_disabled" };
    }
    const scan = await this.onClientScan(key);
    const results: AutoexecResult[] = [];
    for (const job of scan.jobs) {
      const submitOpts: LibrarySubmitOptions = { clientKey: key };
      if (opts && opts.timeoutMs !== undefined) submitOpts.timeoutMs = opts.timeoutMs;
      const started = this.now();
      try {
        const r = await this.bridge.submitJob(JOB_KIND_EXECUTE, { code: job.code }, submitOpts);
        const durationMs = Math.max(0, this.now() - started);
        const entry: AutoexecResult = { name: job.name, clientKey: key, ok: !!(r && r.ok === true), durationMs };
        if (r && r.value !== undefined) entry.value = r.value;
        if (r && typeof r.error === "string") entry.error = r.error;
        if (r && r.logs !== undefined) entry.logs = r.logs;
        results.push(entry);
      } catch (err) {
        const info = describeError(err);
        const entry: AutoexecResult = {
          name: job.name,
          clientKey: key,
          ok: false,
          error: info.message,
          durationMs: Math.max(0, this.now() - started),
        };
        if (info.code !== undefined) entry.code = info.code;
        results.push(entry);
      }
    }
    return { clientKey: key, results };
  }
}

export default ScriptLibrary;
