// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Bulk script harvest pipeline over INJECTED bridge functions.
//
// No direct imports of bridge / analyzer / profile implementations: every
// effect (list, decompile, optionally bytecode, analyze, profile ingest)
// is supplied by the caller via HarvestDeps, so this module orchestrates
// concurrency, caps, resume and ordering only. Structural (unknown-typed)
// analysis / profile payloads keep it decoupled from the concrete
// sourceAnalyzer / bytecode / GameProfileStore shapes.
//
// Semantics:
// - Deterministic: scripts are de-duplicated and sorted by path before any
//   launch; results are emitted in that sorted order regardless of the
//   order concurrent workers finish in.
// - Resumable: paths in resume.completedIds are reported "skipped-done"
//   (never re-decompiled); paths in resume.failedIds are retried with one
//   attempt in this run. The returned manifest accumulates completions
//   (sorted, de-duplicated) and the latest failure per path.
// - Bounded: at most `concurrency` scripts are in flight (worker pool);
//   `maxScripts` caps how many listed scripts are selected; a source whose
//   UTF-8 byte length exceeds `maxSourceBytes` fails with status "error"
//   and is neither analyzed nor ingested.
// - Global budget / abort: `timeBudgetMs` and `signal` are checked before
//   launching each script; once exceeded, no new scripts launch (unlaunched
//   scripts are simply absent from results and stay retryable via the
//   manifest), while in-flight scripts run to completion.
// - Failure isolation: per-script failures (decompile error/throw, oversize
//   source, bytecode / analyze / profile throw) are collected, never
//   thrown. HarvestError is thrown only for invalid opts/deps (including a
//   resume manifest for a different placeId) or a listing failure, which
//   makes the whole harvest impossible.
// - Bytecode fallback: when decompile fails AND deps.getBytecode exists, the
//   bytecode is fetched, parsed (parseBytecode) and disassembled
//   (disassembleBytecode, capped by opts.fallbackMaxProtos /
//   opts.fallbackMaxInstructions). On success a capped summary
//   {version, stringCount, constants:{strings,numbers}, importsResolved,
//   opcodeHistogram (top), evidence} is ingested via profileIngest as
//   {bytecode: summary, discovery: {scripts: [path]}} and, when opts.storeSources is present, a disasm
//   text rendering (BYTECODE_DISASM_HEADER + rows, <=200k chars) is stored
//   instead of source under the same path. The result status stays
//   "decompile-failed" with result.fallback = {ok:true, summary}; if the
//   bytecode path also fails, fallback = {ok:false, error} and the run
//   still never throws. The fallback fetch happens ONLY on decompile
//   failure (the pre-existing success-path getBytecode fetch for
//   analyze/ingest is unchanged).
//
// Incremental mode (opts.incremental, default false):
// - Every listed script is still decompiled (and bytecode-fetched when
//   deps.getBytecode exists) to compute a sha256 fingerprint: the bytecode
//   string when a bytecode job result was obtained, else the decompiled
//   source. No new job kinds.
// - If resume.entries[path].hash equals that fingerprint, the script skips
//   storeSources / analyze / profileIngest and returns status "ok" with
//   analyzed:false and unchanged:true. It is still added to completedIds and
//   counted in summary.skippedUnchanged. In incremental mode completedIds
//   does not short-circuit scripts (the hash decides), so passing a previous
//   run's manifest re-checks content instead of skipping blindly.
// - Changed or new fingerprints run the full flow and update entries[path].
// - Master switch off: behavior is unchanged, but manifest.entries is still
//   recorded so a later incremental run can use it. Manifests without
//   entries are treated as all-changed; entries are carried through resume.

import { createHash } from "node:crypto";
import { parseBytecode, disassembleBytecode } from "../analyze/bytecode.js";
import type {
  BytecodeDisasmEvidence,
  BytecodeDisasmResult,
  BytecodeParseResult,
} from "../analyze/bytecode.js";
import { BYTECODE_DISASM_HEADER } from "./corpus.js";

export interface HarvestScriptRef {
  path: string;
  name?: string;
  className?: string;
}

export interface HarvestDeps {
  listScripts: (opts: { limit: number; cursor?: string }) => Promise<{
    scripts: HarvestScriptRef[];
    nextCursor?: string;
    truncated?: boolean;
  }>;
  decompile: (script: { path: string }) => Promise<{ source?: string; error?: string }>;
  getBytecode?: (script: { path: string }) => Promise<{ bytecode?: string; error?: string }>;
  analyze?: (input: { source?: string; bytecode?: string }) => unknown;
  profileIngest?: (placeId: string, data: unknown) => Promise<unknown>;
}

export interface HarvestManifest {
  placeId: string;
  completedIds: string[];
  failedIds: { path: string; error: string }[];
  /** Optional per-path content fingerprints (incremental mode input/output). */
  entries?: Record<string, { hash: string }>;
  /** Normalized pathPrefix used for this run, when opts.pathPrefix was provided. */
  pathPrefix?: string;
  cursor?: string;
  /** MB-30: total scripts the listing reported (when the page supplied totalCount) or listed+filtered. */
  totalCount?: number;
  /** MB-30: true when listing was cut short (page cap / maxScripts / abort / budget). */
  listTruncated?: boolean;
  startedAt?: string;
  updatedAt?: string;
}

export interface HarvestOptions {
  placeId: string;
  concurrency?: number;
  maxScripts?: number;
  maxSourceBytes?: number;
  timeBudgetMs?: number;
  resume?: HarvestManifest;
  onProgress?: (p: { done: number; total?: number; current?: string }) => void;
  signal?: AbortSignal;
  /**
   * Optional per-script source sink (e.g. a ScriptCorpus put wrapper). Called
   * with (placeId, path, source) for every script that decompiled
   * successfully and passed maxSourceBytes, BEFORE bytecode/analyze/profile
   * ingest. Sink failures are non-fatal: they are counted in
   * summary.storeErrors and the script still analyzes/ingests/returns "ok".
   */
  storeSources?: (placeId: string, path: string, source: string) => Promise<void> | void;
  /** Fallback-only caps: max protos parsed/disassembled on decompile failure. */
  fallbackMaxProtos?: number;
  /** Fallback-only caps: max instructions per proto in the disasm fallback. */
  fallbackMaxInstructions?: number;
  /**
   * Incremental (hash-skip) mode. Default false keeps today's behavior
   * byte-identical. When true, a script whose sha256 fingerprint matches
   * resume.entries[path].hash (bytecode when obtained, else source) skips
   * storeSources/analyze/profileIngest and returns status "ok" with
   * analyzed:false, unchanged:true and summary.skippedUnchanged. Entries are
   * always recorded in the returned manifest, even when this is off.
   */
  incremental?: boolean;
  /**
   * Optional path targeting: after listing, keep only scripts whose path is
   * the prefix itself or a descendant of it (boundary-aware: prefix
   * "game.Workspace.GameService" matches "game.Workspace.GameService" and
   * "game.Workspace.GameService.X" but NOT "game.Workspace.GameServiceX").
   * Trailing "." / "/" separators are normalized away. The manifest records
   * the normalized prefix; summary.filteredOut counts excluded scripts
   * (present only when pathPrefix is provided).
   */
  pathPrefix?: string;
}

/** Capped bytecode-fallback summary ingested as {bytecode: summary}. */
export interface BytecodeFallbackSummary {
  version?: number;
  stringCount: number;
  constants: { strings: string[]; numbers: number[] };
  /** Dotted import names resolved from disassembly (deduped, capped). */
  importsResolved: string[];
  /** Top opcode histogram entries (by count desc, then name), as a record. */
  opcodeHistogram: Record<string, number>;
  evidence?: BytecodeDisasmEvidence;
}

export type HarvestFallback =
  | { ok: true; summary: BytecodeFallbackSummary }
  | { ok: false; error: string };

export type HarvestStatus = "ok" | "decompile-failed" | "skipped-done" | "error";

export interface HarvestResult {
  path: string;
  status: HarvestStatus;
  error?: string;
  analyzed?: boolean;
  /** Present only on decompile failure when deps.getBytecode was provided. */
  fallback?: HarvestFallback;
  /** True when incremental mode skipped an unchanged script. */
  unchanged?: boolean;
}

export interface HarvestSummary {
  total: number;
  ok: number;
  failed: number;
  skipped: number;
  /** Present only when opts.storeSources was provided: successful sink calls. */
  storedSources?: number;
  /** Present only when opts.storeSources was provided: sink calls that threw. */
  storeErrors?: number;
  /** Present only when opts.incremental is true: unchanged scripts skipped. */
  skippedUnchanged?: number;
  /** Present only when opts.pathPrefix was provided: listed scripts excluded by the prefix filter. */
  filteredOut?: number;
  /** Per-top-level-segment counts of analyzed scripts (e.g. StarterGui, ReplicatedStorage, Players) — coverage blind-spot visibility. */
  coverage?: Record<string, number>;
  /**
 * scripts selected for harvest (after pathPrefix filter, dedupe and
   * maxScripts). Present only when the listing was truncated or the listing
   * reported a totalCount larger than the selection.
   */
  listed?: number;
  /** MB-30: total scripts the lister reported, when a page carried totalCount. */
  totalCount?: number;
  /** MB-30: true when the listing loop was cut short (cap/abort/budget/page.truncated) with more pages pending. */
  listTruncated?: boolean;
  /** MB-30: cursor to resume listing when listTruncated is true. */
  cursor?: string;
}

export interface HarvestOutcome {
  manifest: HarvestManifest;
  results: HarvestResult[];
  summary: HarvestSummary;
}

export class HarvestError extends Error {
  code: string;
  constructor(message: string, code: string = "invalid-options") {
    super(message);
    this.name = "HarvestError";
    this.code = code;
  }
}

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_MAX_SOURCE_BYTES = 2_000_000;
const LIST_PAGE_LIMIT = 100;
const DEFAULT_FALLBACK_MAX_PROTOS = 500;
const DEFAULT_FALLBACK_MAX_INSTRUCTIONS = 10_000;
const FALLBACK_STRING_SAMPLE = 100;
const FALLBACK_NUMBER_SAMPLE = 100;
const FALLBACK_IMPORT_SAMPLE = 100;
const FALLBACK_HISTOGRAM_TOP = 20;
/** Char cap for a stored disasm fallback rendering (corpus per-script caps still apply to the sink). */
export const FALLBACK_DISASM_MAX_CHARS = 200_000;

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** sha256 hex fingerprint of a source or bytecode string. */
function fingerprint(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

/**
 * Normalize a harvest pathPrefix: trim and strip trailing "." / "/"
 * separators. Empty after stripping is rejected (no accidental match-all).
 */
function normalizePathPrefix(raw: string): string {
  const normalized = raw.trim().replace(/[./]+$/g, "");
  if (normalized.length === 0) {
    throw new HarvestError("opts.pathPrefix must be a non-empty path when provided");
  }
  return normalized;
}

/** Boundary-aware prefix match: the path itself or a "." / "/" descendant. */
function pathMatchesPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(prefix + ".") || path.startsWith(prefix + "/");
}

/** UTF-8 byte length without allocating an encoded copy. */
function utf8ByteLength(s: string): number {
  let bytes = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
  }
  return bytes;
}

function requireNonNegativeInt(value: number | undefined, name: string): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new HarvestError(`${name} must be a non-negative integer`);
  }
}

function validateDepsAndOpts(deps: HarvestDeps, opts: HarvestOptions): void {
  if (typeof deps !== "object" || deps === null) {
    throw new HarvestError("deps must be an object");
  }
  if (typeof deps.listScripts !== "function") {
    throw new HarvestError("deps.listScripts must be a function");
  }
  if (typeof deps.decompile !== "function") {
    throw new HarvestError("deps.decompile must be a function");
  }
  if (deps.getBytecode !== undefined && typeof deps.getBytecode !== "function") {
    throw new HarvestError("deps.getBytecode must be a function when provided");
  }
  if (deps.analyze !== undefined && typeof deps.analyze !== "function") {
    throw new HarvestError("deps.analyze must be a function when provided");
  }
  if (deps.profileIngest !== undefined && typeof deps.profileIngest !== "function") {
    throw new HarvestError("deps.profileIngest must be a function when provided");
  }
  if (typeof opts !== "object" || opts === null) {
    throw new HarvestError("opts must be an object");
  }
  if (typeof opts.placeId !== "string" || opts.placeId.length === 0) {
    throw new HarvestError("opts.placeId must be a non-empty string");
  }
  if (opts.concurrency !== undefined) {
    if (
      typeof opts.concurrency !== "number" ||
      !Number.isFinite(opts.concurrency) ||
      !Number.isInteger(opts.concurrency) ||
      opts.concurrency < 1
    ) {
      throw new HarvestError("opts.concurrency must be a positive integer");
    }
  }
  requireNonNegativeInt(opts.maxScripts, "opts.maxScripts");
  requireNonNegativeInt(opts.maxSourceBytes, "opts.maxSourceBytes");
  requireNonNegativeInt(opts.timeBudgetMs, "opts.timeBudgetMs");
  requireNonNegativeInt(opts.fallbackMaxProtos, "opts.fallbackMaxProtos");
  requireNonNegativeInt(opts.fallbackMaxInstructions, "opts.fallbackMaxInstructions");
  if (opts.onProgress !== undefined && typeof opts.onProgress !== "function") {
    throw new HarvestError("opts.onProgress must be a function when provided");
  }
  if (opts.storeSources !== undefined && typeof opts.storeSources !== "function") {
    throw new HarvestError("opts.storeSources must be a function when provided");
  }
  if (opts.incremental !== undefined && typeof opts.incremental !== "boolean") {
    throw new HarvestError("opts.incremental must be a boolean when provided");
  }
  if (opts.pathPrefix !== undefined && typeof opts.pathPrefix !== "string") {
    throw new HarvestError("opts.pathPrefix must be a string when provided");
  }
  if (opts.signal !== undefined) {
    const sig: unknown = opts.signal;
    if (typeof sig !== "object" || sig === null || typeof (sig as { aborted?: unknown }).aborted !== "boolean") {
      throw new HarvestError("opts.signal must be an AbortSignal when provided");
    }
  }
  if (opts.resume !== undefined) {
    const r: unknown = opts.resume;
    if (typeof r !== "object" || r === null) {
      throw new HarvestError("opts.resume must be a HarvestManifest object");
    }
    const resume = r as HarvestManifest;
    if (typeof resume.placeId !== "string" || resume.placeId.length === 0) {
      throw new HarvestError("opts.resume.placeId must be a non-empty string");
    }
    if (resume.placeId !== opts.placeId) {
      throw new HarvestError(
        `opts.resume.placeId ${JSON.stringify(resume.placeId)} does not match opts.placeId ${JSON.stringify(opts.placeId)}`,
      );
    }
    if (!Array.isArray(resume.completedIds) || !resume.completedIds.every((p) => typeof p === "string")) {
      throw new HarvestError("opts.resume.completedIds must be an array of strings");
    }
    if (
      !Array.isArray(resume.failedIds) ||
      !resume.failedIds.every(
        (f) => typeof f === "object" && f !== null && typeof (f as { path?: unknown }).path === "string" &&
          typeof (f as { error?: unknown }).error === "string",
      )
    ) {
      throw new HarvestError("opts.resume.failedIds must be an array of {path, error} objects");
    }
    if (resume.entries !== undefined) {
      const ent: unknown = resume.entries;
      if (typeof ent !== "object" || ent === null || Array.isArray(ent)) {
        throw new HarvestError("opts.resume.entries must be an object map of path -> {hash}");
      }
    }
  }
}

function buildFallbackSummary(
  parsed: BytecodeParseResult,
  disasm: BytecodeDisasmResult,
): BytecodeFallbackSummary {
  const strings: string[] = [];
  const seenStrings = new Set<string>();
  const numbers: number[] = [];
  for (const p of parsed.protos) {
    for (const s of p.constants.strings) {
      if (typeof s !== "string" || seenStrings.has(s)) continue;
      seenStrings.add(s);
      strings.push(s);
      if (strings.length >= FALLBACK_STRING_SAMPLE) break;
    }
    if (strings.length >= FALLBACK_STRING_SAMPLE) break;
  }
  for (const p of parsed.protos) {
    for (const n of p.constants.numbers) {
      numbers.push(n);
      if (numbers.length >= FALLBACK_NUMBER_SAMPLE) break;
    }
    if (numbers.length >= FALLBACK_NUMBER_SAMPLE) break;
  }
  const importsResolved: string[] = [];
  const seenImports = new Set<string>();
  const pushImport = (name: string): void => {
    if (seenImports.has(name)) return;
    seenImports.add(name);
    importsResolved.push(name);
  };
  for (const p of disasm.protos) {
    for (const imp of p.importsResolved ?? []) pushImport(imp.dotted);
    if (importsResolved.length >= FALLBACK_IMPORT_SAMPLE) break;
  }
  if (importsResolved.length < FALLBACK_IMPORT_SAMPLE) {
    outer: for (const p of disasm.protos) {
      for (const row of p.instructions) {
        if (row.importName !== undefined) pushImport(row.importName);
        if (importsResolved.length >= FALLBACK_IMPORT_SAMPLE) break outer;
      }
    }
  }
  const opcodeHistogram: Record<string, number> = {};
  const top = Object.entries(parsed.totals.opcodeHistogram)
    .sort((a, b) => b[1] - a[1] || cmpStr(a[0], b[0]))
    .slice(0, FALLBACK_HISTOGRAM_TOP);
  for (const [name, count] of top) opcodeHistogram[name] = count;
  const summary: BytecodeFallbackSummary = {
    stringCount: parsed.totals.stringCount,
    constants: { strings, numbers },
    importsResolved,
    opcodeHistogram,
  };
  const version = parsed.version ?? disasm.version;
  if (version !== undefined) summary.version = version;
  if (disasm.evidence !== undefined) summary.evidence = disasm.evidence;
  return summary;
}

/**
 * Render a disassembly as corpus text: BYTECODE_DISASM_HEADER first line
 * (corpus kind detection keys on it), then one row per instruction carrying
 * resolved constants verbatim (JSON-quoted) so corpus search finds constant
 * strings/imports in fallback scripts. Capped at FALLBACK_DISASM_MAX_CHARS
 * with a truncation note.
 */
export function renderDisasmFallback(disasm: BytecodeDisasmResult): string {
  const lines: string[] = [BYTECODE_DISASM_HEADER];
  const ev = disasm.evidence;
  if (ev !== undefined) {
    lines.push(
      `-- version=${ev.version ?? "?"} protos=${ev.protoCount} strings=${ev.stringCount} constants=${ev.constantCount} truncated=${ev.truncated}`,
    );
  }
  for (const p of disasm.protos) {
    lines.push(`-- proto ${p.index}${p.truncated ? " (truncated)" : ""}`);
    for (const row of p.instructions) {
      let line = `${row.offset}: ${row.name}`;
      if (row.operands.length > 0) line += ` ${row.operands.join(" ")}`;
      if (row.importName !== undefined) line += ` ; ${row.importName}`;
      if (row.constantsResolved !== undefined && row.constantsResolved.length > 0) {
        line += ` ; ${row.constantsResolved.map((c) => JSON.stringify(c)).join(" ")}`;
      }
      if (row.jumpTarget !== undefined) line += ` -> ${row.jumpTarget}`;
      if (row.foldPreview !== undefined) line += ` ; fold: ${row.foldPreview}`;
      lines.push(line);
    }
  }
  let text = lines.join("\n") + "\n";
  if (text.length > FALLBACK_DISASM_MAX_CHARS) {
    const note = "-- truncated (200000 char cap)\n";
    text = text.slice(0, Math.max(0, FALLBACK_DISASM_MAX_CHARS - note.length)) + note;
  }
  return text;
}

export async function harvestScripts(
  deps: HarvestDeps,
  opts: HarvestOptions,
): Promise<HarvestOutcome> {
  validateDepsAndOpts(deps, opts);

  const placeId = opts.placeId;
  const concurrency = opts.concurrency ?? DEFAULT_CONCURRENCY;
  const maxScripts = opts.maxScripts;
  const maxSourceBytes = opts.maxSourceBytes ?? DEFAULT_MAX_SOURCE_BYTES;
  const fallbackMaxProtos = opts.fallbackMaxProtos ?? DEFAULT_FALLBACK_MAX_PROTOS;
  const fallbackMaxInstructions = opts.fallbackMaxInstructions ?? DEFAULT_FALLBACK_MAX_INSTRUCTIONS;
  const startedAtMs = Date.now();
  const deadline = opts.timeBudgetMs === undefined ? undefined : startedAtMs + opts.timeBudgetMs;
  const incremental = opts.incremental === true;
  const pathPrefix = opts.pathPrefix === undefined ? undefined : normalizePathPrefix(opts.pathPrefix);

  const completed = new Set<string>(opts.resume?.completedIds ?? []);
  const failed = new Map<string, string>();
  for (const f of opts.resume?.failedIds ?? []) failed.set(f.path, f.error);
  // A path recorded completed wins over any stale failure entry.
  for (const p of completed) failed.delete(p);

  // Fingerprint entries carried through resume (old manifests without
  // entries simply start empty = treated as all-changed).
  const entries = new Map<string, string>();
  if (opts.resume?.entries !== undefined) {
    for (const [p, v] of Object.entries(opts.resume.entries)) {
      const raw: unknown = v;
      if (typeof raw === "string") entries.set(p, raw);
      else if (typeof raw === "object" && raw !== null) {
        const h = (raw as { hash?: unknown }).hash;
        if (typeof h === "string") entries.set(p, h);
      }
    }
  }

  const outManifest = (): HarvestManifest => {
    const entryOut: Record<string, { hash: string }> = {};
    for (const p of Array.from(entries.keys()).sort(cmpStr)) {
      entryOut[p] = { hash: entries.get(p) as string };
    }
    const manifest: HarvestManifest = {
      placeId,
      completedIds: Array.from(completed).sort(cmpStr),
      failedIds: Array.from(failed.entries())
        .map(([path, error]) => ({ path, error }))
        .sort((a, b) => cmpStr(a.path, b.path)),
      entries: entryOut,
      startedAt: opts.resume?.startedAt ?? new Date(startedAtMs).toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (pathPrefix !== undefined) manifest.pathPrefix = pathPrefix;
    if (listingCursor !== undefined) manifest.cursor = listingCursor;
    if (listingTruncated) {
      manifest.listTruncated = true;
      if (listingTotalCount !== undefined) manifest.totalCount = listingTotalCount;
    }
    return manifest;
  };

  let listingCursor: string | undefined;
  let listingTotalCount: number | undefined;
  let listingTruncated = false;
  // True once the lister signalled there are no more pages (empty page / no
  // nextCursor). A cap/abort/budget break while false means the list was cut.
  let listingExhausted = true;

  const stopped = (): boolean =>
    opts.signal?.aborted === true || (deadline !== undefined && Date.now() >= deadline);

  // ---- Listing (paginated, capped, abort/budget checked between pages) ----
  const listed: HarvestScriptRef[] = [];
  let filteredOutCount = 0;
  if (!stopped()) {
    let cursor: string | undefined = undefined;
    let fetchedAnyPage = false;
    for (;;) {
      if (maxScripts !== undefined && listed.length >= maxScripts) break;
      const limit = maxScripts === undefined
        ? LIST_PAGE_LIMIT
        : Math.min(LIST_PAGE_LIMIT, maxScripts - listed.length);
      let page: { scripts: HarvestScriptRef[]; nextCursor?: string; truncated?: boolean; totalCount?: number };
      try {
        page = await deps.listScripts(cursor === undefined ? { limit } : { limit, cursor });
      } catch (e) {
        throw new HarvestError(`listScripts failed: ${errMessage(e)}`, "list-failed");
      }
      if (typeof page !== "object" || page === null || !Array.isArray(page.scripts)) {
        throw new HarvestError("listScripts returned a malformed page (scripts must be an array)", "list-failed");
      }
      fetchedAnyPage = true;
      listingExhausted = false;
      if (typeof page.totalCount === "number" && Number.isFinite(page.totalCount) && page.totalCount >= 0) {
        listingTotalCount = Math.floor(page.totalCount);
      }
      if (page.truncated === true) listingTruncated = true;
      for (const s of page.scripts) {
        if (typeof s === "object" && s !== null && typeof s.path === "string" && s.path.length > 0) {
          if (pathPrefix !== undefined && !pathMatchesPrefix(s.path, pathPrefix)) {
            filteredOutCount++;
            continue;
          }
          listed.push(s);
        }
      }
      listingCursor = page.nextCursor;
      if (page.scripts.length === 0) {
        listingExhausted = true;
        break;
      }
      if (page.nextCursor === undefined) {
        listingExhausted = true;
        break;
      }
      if (page.nextCursor === cursor) {
        listingTruncated = true; // non-advancing cursor: avoid looping forever
        break;
      }
      if (stopped()) break;
      cursor = page.nextCursor;
    }
    // A cap break (maxScripts reached) with a pending nextCursor, or an
    // abort/budget break with cursor still set, means more scripts exist.
    if (!listingExhausted && fetchedAnyPage) listingTruncated = true;
    // listingCursor stays as informational only when listing was cut short
    // (cap / abort / budget); reruns re-list from the start and skip
    // completedIds. When listing exhausted it is undefined.
  }

  // Deterministic selection: sort by path, de-duplicate, then cap.
  listed.sort((a, b) => cmpStr(a.path, b.path));
  const scripts: HarvestScriptRef[] = [];
  for (const s of listed) {
    if (scripts.length > 0 && (scripts[scripts.length - 1] as HarvestScriptRef).path === s.path) continue;
    scripts.push(s);
    if (maxScripts !== undefined && scripts.length >= maxScripts) break;
  }

  const total = scripts.length;
  const results: HarvestResult[] = new Array<HarvestResult>(total);
  let done = 0;
  let okCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let skippedUnchangedCount = 0;
  let storedCount = 0;
  let storeErrorCount = 0;

  const emitProgress = (current: string): void => {
    if (opts.onProgress === undefined) return;
    try {
      opts.onProgress({ done, total, current });
    } catch { /* a throwing progress callback must not fail the harvest */ }
  };

  const processScript = async (script: HarvestScriptRef): Promise<HarvestResult> => {
    const path = script.path;

    // In incremental mode completedIds does not short-circuit: every listed
    // script is re-fingerprinted and unchanged scripts return "ok" instead.
    if (!incremental && completed.has(path)) {
      skippedCount++;
      done++;
      emitProgress(path);
      return { path, status: "skipped-done" };
    }

    const fail = (status: HarvestStatus, error: string): HarvestResult => {
      completed.delete(path);
      failed.set(path, error);
      failedCount++;
      done++;
      emitProgress(path);
      return { path, status, error };
    };

    // Bytecode fallback (decompile failure only): never throws, status stays
    // "decompile-failed", outcome recorded in result.fallback.
    const decompileFail = async (error: string): Promise<HarvestResult> => {
      if (deps.getBytecode === undefined) return fail("decompile-failed", error);
      let fb: HarvestFallback;
      let disasmForRender: BytecodeDisasmResult | undefined;
      try {
        const bcRes = await deps.getBytecode({ path });
        if (typeof bcRes !== "object" || bcRes === null || typeof bcRes.bytecode !== "string") {
          const errText = typeof bcRes?.error === "string" && bcRes.error.length > 0
            ? bcRes.error
            : "getBytecode returned no bytecode";
          fb = { ok: false, error: errText };
        } else {
          const parsed = parseBytecode(bcRes.bytecode, { maxProtos: fallbackMaxProtos });
          const disasm = disassembleBytecode(bcRes.bytecode, {
            maxProtos: fallbackMaxProtos,
            maxInstructionsPerProto: fallbackMaxInstructions,
          });
          if (!parsed.ok || !disasm.ok) {
            const errs = [...parsed.errors, ...disasm.errors];
            fb = { ok: false, error: errs.length > 0 ? errs.join("; ") : "bytecode parse/disassembly failed" };
          } else {
            const summary = buildFallbackSummary(parsed, disasm);
            if (deps.profileIngest !== undefined) {
              await deps.profileIngest(placeId, { bytecode: summary, discovery: { scripts: [path] } });
            }
            disasmForRender = disasm;
            fb = { ok: true, summary };
          }
        }
      } catch (e) {
        fb = { ok: false, error: errMessage(e) };
      }
      // Corpus: store the disasm rendering (header-marked, kind-detected)
      // instead of source under the same path, only when fallback succeeded.
      if (fb.ok && opts.storeSources !== undefined && disasmForRender !== undefined) {
        try {
          await opts.storeSources(placeId, path, renderDisasmFallback(disasmForRender));
          storedCount++;
        } catch {
          storeErrorCount++;
        }
      }
      completed.delete(path);
      failed.set(path, error);
      failedCount++;
      done++;
      emitProgress(path);
      return { path, status: "decompile-failed", error, fallback: fb };
    };

    let source: string | undefined;
    try {
      const dec = await deps.decompile({ path });
      if (typeof dec !== "object" || dec === null || typeof dec.source !== "string") {
        const errText = typeof dec?.error === "string" && dec.error.length > 0
          ? dec.error
          : "decompile returned no source";
        return await decompileFail(errText);
      }
      source = dec.source;
    } catch (e) {
      return await decompileFail(errMessage(e));
    }

    const sourceText = source;
    const sourceBytes = utf8ByteLength(sourceText);
    if (sourceBytes > maxSourceBytes) {
      return fail("error", `source byte length ${sourceBytes} exceeds maxSourceBytes ${maxSourceBytes}`);
    }

    let bytecode: string | undefined;
    const fetchBytecode = async (): Promise<HarvestResult | undefined> => {
      if (deps.getBytecode === undefined) return undefined;
      try {
        const bc = await deps.getBytecode({ path });
        if (typeof bc !== "object" || bc === null || typeof bc.bytecode !== "string") {
          const errText = typeof bc?.error === "string" && bc.error.length > 0
            ? bc.error
            : "getBytecode returned no bytecode";
          return fail("error", errText);
        }
        bytecode = bc.bytecode;
        return undefined;
      } catch (e) {
        return fail("error", errMessage(e));
      }
    };

    let fingerprintHex: string | undefined;
    if (incremental) {
      // Fingerprint needs the bytecode when one is available, so in
      // incremental mode bytecode is fetched before any sink and gates them.
      const bcFail = await fetchBytecode();
      if (bcFail !== undefined) return bcFail;
      fingerprintHex = fingerprint(bytecode === undefined ? sourceText : bytecode);
      if (entries.get(path) === fingerprintHex) {
        entries.set(path, fingerprintHex);
        completed.add(path);
        failed.delete(path);
        skippedUnchangedCount++;
        okCount++;
        done++;
        emitProgress(path);
        return { path, status: "ok", analyzed: false, unchanged: true };
      }
    }

    // Optional source sink (e.g. corpus.put). Never fails the script: a
    // throwing sink is counted and analysis proceeds.
    if (opts.storeSources !== undefined) {
      try {
        await opts.storeSources(placeId, path, sourceText);
        storedCount++;
      } catch {
        storeErrorCount++;
      }
    }

    if (!incremental) {
      const bcFail = await fetchBytecode();
      if (bcFail !== undefined) return bcFail;
    }

    let analyzed: unknown;
    let didAnalyze = false;
    if (deps.analyze !== undefined) {
      try {
        analyzed = await deps.analyze(
          bytecode === undefined ? { source: sourceText } : { source: sourceText, bytecode },
        );
        didAnalyze = true;
      } catch (e) {
        return fail("error", errMessage(e));
      }
    }

    if (deps.profileIngest !== undefined) {
      try {
        const discovery = { scripts: [path] };
        const data: unknown = didAnalyze
          ? (analyzed !== null && typeof analyzed === "object" && !Array.isArray(analyzed)
              ? { ...(analyzed as Record<string, unknown>), discovery }
              : { sourceAnalysis: analyzed, discovery })
          : (bytecode === undefined
              ? { source: sourceText, discovery }
              : { source: sourceText, bytecode, discovery });
        await deps.profileIngest(placeId, data);
      } catch (e) {
        return fail("error", errMessage(e));
      }
    }

    if (fingerprintHex === undefined) {
      fingerprintHex = fingerprint(bytecode === undefined ? sourceText : bytecode);
    }
    entries.set(path, fingerprintHex);
    completed.add(path);
    failed.delete(path);
    okCount++;
    done++;
    emitProgress(path);
    const result: HarvestResult = { path, status: "ok" };
    if (didAnalyze) result.analyzed = true;
    return result;
  };

  // ---- Bounded worker pool over the sorted selection ----
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (stopped()) return;
      const idx = nextIndex;
      nextIndex++;
      if (idx >= total) return;
      const script = scripts[idx] as HarvestScriptRef;
      results[idx] = await processScript(script);
    }
  };
  const workerCount = Math.min(concurrency, total);
  const workers: Promise<void>[] = [];
  for (let i = 0; i < workerCount; i++) workers.push(worker());
  await Promise.all(workers);

  const finalResults: HarvestResult[] = [];
  for (const r of results) if (r !== undefined) finalResults.push(r);

  const summary: HarvestSummary = {
    total: finalResults.length,
    ok: okCount,
    failed: failedCount,
    skipped: skippedCount,
  };
  if (incremental) summary.skippedUnchanged = skippedUnchangedCount;
  if (pathPrefix !== undefined) summary.filteredOut = filteredOutCount;
  {
 // disclose listing truncation; omitted entirely on complete listings
    // (keeps the historical summary shape stable for existing callers).
    const reportedMore = listingTotalCount !== undefined && listingTotalCount > scripts.length + filteredOutCount;
    if (listingTruncated || reportedMore) {
      summary.listed = scripts.length;
      summary.listTruncated = listingTruncated || reportedMore;
      if (listingTotalCount !== undefined) summary.totalCount = listingTotalCount;
      if (listingCursor !== undefined) summary.cursor = listingCursor;
    }
  }
  {
    const coverage: Record<string, number> = {};
    for (const r of finalResults) {
      const seg = r.path.split(".")[1] ?? r.path.split(".")[0] ?? "?";
      coverage[seg] = (coverage[seg] ?? 0) + 1;
    }
    summary.coverage = coverage;
  }
  if (opts.storeSources !== undefined) {
    summary.storedSources = storedCount;
    summary.storeErrors = storeErrorCount;
  }

  return {
    manifest: outManifest(),
    results: finalResults,
    summary,
  };
}
