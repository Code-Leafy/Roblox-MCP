// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Server-side mutation undo ledger.
 *
 * Records the mutations the tools layer performs on the Roblox instance tree
 * (set_properties / create / destroy) so a later call can compute the inverse
 * spec and let the tools layer execute it through the loader. The ledger itself
 * NEVER executes anything: undoLast() only pops the most recent matching entry
 * and returns the inverse compensation spec.
 *
 * Inverse semantics (per action)
 * -------------------------------
 *   set_properties -> { action: "set_properties", targetPath, properties: before }
 *                     (before must be a property map; non-object before -> {})
 *   create         -> { action: "destroy", targetPath }
 *   destroy        -> { action: "create", targetPath, className? }
 *                     (className from createdClass, or before.className /
 *                      before.ClassName when present)
 *
 * Ordering / eviction
 * -------------------
 * Entries are kept chronologically (oldest -> newest). capacity (default 500)
 * bounds the retained history: recording past capacity evicts the oldest
 * entries. list(limit?) returns newest-first copies. undoLast(clientKey?)
 * removes the newest entry (optionally only entries tagged with that
 * clientKey) and returns its inverse spec, or null when nothing matches.
 *
 * Persistence (best-effort)
 * -------------------------
 * When storePath is given, the ledger is loaded on construction and persisted
 * after every mutation as JSON {version, entries}. Writes are atomic:
 * write to a sibling temp file, then rename over storePath. Any load or write
 * failure is tolerated: the ledger keeps working in memory and records a
 * human-readable warning (see `warnings`). Corrupt or wrongly-shaped JSON
 * loads as an empty ledger with a warning; individually invalid entries are
 * skipped with a warning.
 *
 * Pure + fs only. Erasable TS only (no enums / namespaces / parameter properties).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export type UndoAction = "set_properties" | "create" | "destroy";

export interface UndoEntryInput {
  tool: string;
  clientKey?: string;
  placeId?: number;
  targetPath: string;
  action: UndoAction;
  before?: unknown;
  after?: unknown;
  createdClass?: string;
}

export interface UndoEntry {
  id: string;
  /** Epoch milliseconds when the entry was recorded. */
  ts: number;
  tool: string;
  clientKey?: string;
  placeId?: number;
  targetPath: string;
  action: UndoAction;
  before?: unknown;
  after?: unknown;
  createdClass?: string;
}

/**
 * Inverse spec for the tools layer to execute via the loader.
 *  - set_properties: `properties` holds the previous values to restore.
 *  - create inverse (destroy): neither properties nor className.
 *  - destroy inverse (create): `className` when known.
 */
export interface UndoSpec {
  action: UndoAction;
  targetPath: string;
  properties?: Record<string, unknown>;
  className?: string;
}

export interface UndoLedgerOptions {
  /** Maximum retained entries (default 500). Oldest entries are evicted first. */
  capacity?: number;
  /** Optional JSON persistence path (atomic tmp+rename writes, best-effort). */
  storePath?: string;
}

export type UndoLedgerErrorCode = "invalid_entry";

/** Typed error thrown only for invalid record() input (persistence never throws). */
export class UndoLedgerError extends Error {
  readonly code: UndoLedgerErrorCode;
  constructor(code: UndoLedgerErrorCode, message: string) {
    super(message);
    this.name = "UndoLedgerError";
    this.code = code;
  }
}

export function isUndoLedgerError(err: unknown): err is UndoLedgerError {
  return err instanceof UndoLedgerError;
}

export const DEFAULT_UNDO_CAPACITY = 500;
const STORE_VERSION = 1;
const ACTIONS: readonly UndoAction[] = ["set_properties", "create", "destroy"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isAction(v: unknown): v is UndoAction {
  return typeof v === "string" && (ACTIONS as readonly string[]).includes(v);
}

function cloneJson<T>(value: T): T {
  if (value === undefined) return value;
  try {
    return JSON.parse(JSON.stringify(value)) as T;
  } catch {
    return value;
  }
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function sanitizeEntry(raw: unknown): UndoEntry | null {
  if (!isRecord(raw)) return null;
  const id = raw.id;
  const ts = raw.ts;
  const tool = raw.tool;
  const targetPath = raw.targetPath;
  const action = raw.action;
  if (typeof id !== "string" || id.length === 0) return null;
  if (typeof ts !== "number" || !Number.isFinite(ts)) return null;
  if (typeof tool !== "string" || tool.length === 0) return null;
  if (typeof targetPath !== "string" || targetPath.length === 0) return null;
  if (!isAction(action)) return null;
  if (raw.clientKey !== undefined && typeof raw.clientKey !== "string") return null;
  if (raw.placeId !== undefined && (typeof raw.placeId !== "number" || !Number.isFinite(raw.placeId))) return null;
  if (raw.createdClass !== undefined && typeof raw.createdClass !== "string") return null;
  const entry: UndoEntry = {
    id,
    ts,
    tool,
    targetPath,
    action,
  };
  if (typeof raw.clientKey === "string") entry.clientKey = raw.clientKey;
  if (typeof raw.placeId === "number") entry.placeId = raw.placeId;
  if (raw.before !== undefined) entry.before = cloneJson(raw.before);
  if (raw.after !== undefined) entry.after = cloneJson(raw.after);
  if (typeof raw.createdClass === "string") entry.createdClass = raw.createdClass;
  return entry;
}

function cloneEntry(entry: UndoEntry): UndoEntry {
  const out: UndoEntry = {
    id: entry.id,
    ts: entry.ts,
    tool: entry.tool,
    targetPath: entry.targetPath,
    action: entry.action,
  };
  if (entry.clientKey !== undefined) out.clientKey = entry.clientKey;
  if (entry.placeId !== undefined) out.placeId = entry.placeId;
  if (entry.before !== undefined) out.before = cloneJson(entry.before);
  if (entry.after !== undefined) out.after = cloneJson(entry.after);
  if (entry.createdClass !== undefined) out.createdClass = entry.createdClass;
  return out;
}

function classNameForDestroy(entry: UndoEntry): string | undefined {
  if (typeof entry.createdClass === "string" && entry.createdClass.length > 0) return entry.createdClass;
  if (isRecord(entry.before)) {
    const cn = entry.before.className;
    if (typeof cn === "string" && cn.length > 0) return cn;
    const CN = entry.before.ClassName;
    if (typeof CN === "string" && CN.length > 0) return CN;
  }
  return undefined;
}

function invertEntry(entry: UndoEntry): UndoSpec {
  if (entry.action === "set_properties") {
    const before = isRecord(entry.before) ? cloneJson(entry.before) : {};
    return { action: "set_properties", targetPath: entry.targetPath, properties: before };
  }
  if (entry.action === "create") {
    return { action: "destroy", targetPath: entry.targetPath };
  }
  // destroy -> recreate
  const spec: UndoSpec = { action: "create", targetPath: entry.targetPath };
  const cn = classNameForDestroy(entry);
  if (cn !== undefined) spec.className = cn;
  return spec;
}

export class UndoLedger {
  readonly capacity: number;
  readonly storePath: string | undefined;
  private entries: UndoEntry[];
  private _warnings: string[];
  private tmpCounter: number;

  constructor(opts?: UndoLedgerOptions) {
    const o: UndoLedgerOptions = opts ?? {};
    if (typeof o.capacity === "number" && Number.isFinite(o.capacity)) {
      this.capacity = Math.max(0, Math.floor(o.capacity));
    } else {
      this.capacity = DEFAULT_UNDO_CAPACITY;
    }
    this.storePath = typeof o.storePath === "string" && o.storePath.length > 0 ? o.storePath : undefined;
    this.entries = [];
    this._warnings = [];
    this.tmpCounter = 0;
    this.load();
  }

  /** Load warnings (corrupt store, skipped entries, failed persists). Copy. */
  get warnings(): string[] {
    return this._warnings.slice();
  }

  /**
   * Record a mutation. Returns the stored entry (with generated id + ts).
   * Throws UndoLedgerError("invalid_entry") on malformed input.
   */
  record(entryInput: UndoEntryInput): UndoEntry {
    if (!isRecord(entryInput)) {
      throw new UndoLedgerError("invalid_entry", "record: entry must be an object");
    }
    const tool = entryInput.tool;
    const targetPath = entryInput.targetPath;
    const action = entryInput.action;
    if (typeof tool !== "string" || tool.length === 0) {
      throw new UndoLedgerError("invalid_entry", "record: tool must be a non-empty string");
    }
    if (typeof targetPath !== "string" || targetPath.length === 0) {
      throw new UndoLedgerError("invalid_entry", "record: targetPath must be a non-empty string");
    }
    if (!isAction(action)) {
      throw new UndoLedgerError("invalid_entry", `record: action must be one of ${ACTIONS.join(", ")}; got ${String(action)}`);
    }
    if (entryInput.clientKey !== undefined && typeof entryInput.clientKey !== "string") {
      throw new UndoLedgerError("invalid_entry", "record: clientKey must be a string when provided");
    }
    if (entryInput.placeId !== undefined && (typeof entryInput.placeId !== "number" || !Number.isFinite(entryInput.placeId))) {
      throw new UndoLedgerError("invalid_entry", "record: placeId must be a finite number when provided");
    }
    if (entryInput.createdClass !== undefined && typeof entryInput.createdClass !== "string") {
      throw new UndoLedgerError("invalid_entry", "record: createdClass must be a string when provided");
    }
    const entry: UndoEntry = {
      id: `undo_${randomUUID()}`,
      ts: Date.now(),
      tool,
      targetPath,
      action,
    };
    if (entryInput.clientKey !== undefined) entry.clientKey = entryInput.clientKey;
    if (entryInput.placeId !== undefined) entry.placeId = entryInput.placeId;
    if (entryInput.before !== undefined) entry.before = cloneJson(entryInput.before);
    if (entryInput.after !== undefined) entry.after = cloneJson(entryInput.after);
    if (entryInput.createdClass !== undefined) entry.createdClass = entryInput.createdClass;

    this.entries.push(entry);
    this.evict();
    this.persist();
    return cloneEntry(entry);
  }

  /**
   * Pop the newest pending entry (optionally restricted to clientKey) and
   * return the inverse spec for the tools layer to execute. Returns null when
   * no entry matches. The ledger never executes anything itself.
   */
  undoLast(clientKey?: string): UndoSpec | null {
    let idx = -1;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i] as UndoEntry;
      if (clientKey === undefined || e.clientKey === clientKey) {
        idx = i;
        break;
      }
    }
    if (idx < 0) return null;
    const entry = this.entries.splice(idx, 1)[0] as UndoEntry;
    const inverse = invertEntry(entry);
    this.persist();
    return inverse;
  }

  /** List pending entries, newest first, optionally limited to `limit` entries. Copies. */
  list(limit?: number): UndoEntry[] {
    const all = this.entries.slice().reverse().map(cloneEntry);
    if (limit === undefined) return all;
    if (typeof limit !== "number" || !Number.isFinite(limit)) return all;
    const n = Math.max(0, Math.floor(limit));
    return all.slice(0, n);
  }

  /** Drop all pending entries (persists the empty ledger when storePath is set). */
  clear(): void {
    this.entries = [];
    this.persist();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private evict(): void {
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
  }

  private load(): void {
    if (this.storePath === undefined) return;
    let text: string;
    try {
      if (!existsSync(this.storePath)) return;
      text = readFileSync(this.storePath, "utf8");
    } catch (e) {
      this._warnings.push(`undo ledger load failed (${this.storePath}): ${errorMessage(e)}; starting empty`);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      this._warnings.push(`undo ledger store corrupt (${this.storePath}): ${errorMessage(e)}; starting empty`);
      return;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.entries)) {
      this._warnings.push(`undo ledger store corrupt (${this.storePath}): expected {version, entries: []}; starting empty`);
      return;
    }
    const loaded: UndoEntry[] = [];
    let skipped = 0;
    for (const raw of parsed.entries as unknown[]) {
      const entry = sanitizeEntry(raw);
      if (entry === null) {
        skipped++;
        continue;
      }
      loaded.push(entry);
    }
    if (loaded.length > this.capacity) {
      loaded.splice(0, loaded.length - this.capacity);
    }
    this.entries = loaded;
    if (skipped > 0) {
      this._warnings.push(`undo ledger: skipped ${skipped} invalid stored entr${skipped === 1 ? "y" : "ies"}`);
    }
  }

  private persist(): void {
    if (this.storePath === undefined) return;
    const target = this.storePath;
    const tmp = `${target}.${process.pid}.${this.tmpCounter++}.tmp`;
    try {
      const dir = dirname(target);
      if (dir.length > 0) mkdirSync(dir, { recursive: true });
      const payload = JSON.stringify({ version: STORE_VERSION, entries: this.entries }, null, 2);
      try {
        writeFileSync(tmp, payload, "utf8");
        renameSync(tmp, target);
      } catch (e) {
        try { unlinkSync(tmp); } catch { /* temp file may not exist */ }
        throw e;
      }
    } catch (e) {
      this._warnings.push(`undo ledger persist failed (${target}): ${errorMessage(e)}`);
    }
  }
}
