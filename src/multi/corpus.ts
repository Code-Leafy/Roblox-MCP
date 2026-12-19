// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Persistent, searchable corpus of harvested script sources.
//
// Layout inside a VirtualFS sandbox root (the "corpus root"):
//   index.json                         -> { version: 1, entries: [CorpusEntry] }
//   <placeId>/<sanitized path>.lua     -> one source file per (placeId, path)
//
// Why VirtualFS: containment (absolute paths, ".." traversal, drive/ADS
// colons, control bytes, symlink escapes) is enforced by the VFS itself; the
// corpus additionally validates script paths lexically before building a
// storage path so a ".." can never even pop out of its placeId subtree.
//
// Index entry shape (persisted + returned by put/list):
//   { placeId, path, bytes, updatedAt, sha256, kind }
// `kind` is additive: "bytecode-disasm" when the stored text starts with
// BYTECODE_DISASM_HEADER (a harvest fallback rendering), else "source".
// Pre-kind indexes load as "source"; search annotates hits from the text.
// `path` is the caller's original script path; the on-disk name is a
// deterministic sanitization of it (segments outside [A-Za-z0-9._-] are
// replaced and suffixed with "~<sha256(segment)[0..8]>" so distinct paths
// never collide). A trailing ".lua" is appended when not already present.
//
// Tolerance: a missing index.json is a fresh empty corpus. A corrupt/invalid
// index (bad JSON, wrong version/shape) is discarded and rebuilt from the
// file listing (every <placeId>/**.lua file is re-read, re-hashed and
// indexed) with a warning recorded in `warnings`. Individual malformed index
// entries are skipped with a warning. Writes go through VFS writefile (no
// rename primitive in VirtualFS); a crash mid-index-write leaves a corrupt
// index that the next load rebuilds from the files on disk.
//
// Caps: maxScriptBytes (2 MiB default) per put; maxTotalBytes (50 MiB
// default) across all stored sources; search scans at most maxSearchScanBytes
// (16 MiB default) of source text and returns at most `limit` (default 20,
// max 200) matching lines.

import { createHash } from "node:crypto";
import { VirtualFS, isVfsError } from "../host/vfs.js";
import { parseBytecode } from "../analyze/bytecode.js";

export interface CorpusVfsLike {
  readfile(filePath: string): Promise<string>;
  writefile(filePath: string, contents: string): Promise<void>;
  listfiles(folderPath?: string): Promise<string[]>;
}

export type CorpusKind = "source" | "bytecode-disasm";

/** Header marking a stored bytecode-disassembly fallback (decompile failed). */
export const BYTECODE_DISASM_HEADER = "-- ROM bytecode disasm fallback (decompile failed)";

/** Kind detected from stored text: disasm fallback iff it starts with the header marker. */
export function corpusKindForSource(source: string): CorpusKind {
  return typeof source === "string" && source.startsWith(BYTECODE_DISASM_HEADER)
    ? "bytecode-disasm"
    : "source";
}

export interface CorpusEntry {
  placeId: string;
  path: string;
  bytes: number;
  updatedAt: string;
  sha256: string;
  /** Additive: "bytecode-disasm" when the stored text starts with BYTECODE_DISASM_HEADER, else "source". */
  kind: CorpusKind;
}

export interface CorpusListEntry {
  placeId: string;
  path: string;
  bytes: number;
  updatedAt: string;
  kind: CorpusKind;
}

export interface CorpusSearchOptions {
  query: string;
  placeId?: string;
  limit?: number;
  caseSensitive?: boolean;
}

export interface CorpusSearchHit {
  placeId: string;
  path: string;
  /** 1-based line number of the match. */
  line: number;
  /** Trimmed matching line, at most 200 characters. */
  snippet: string;
  /** Occurrences of the query on this line. */
  matches: number;
  /** Additive: kind of the stored text the hit came from. */
  kind: CorpusKind;
}

/** MB-31: detailed result from ScriptCorpus.searchDetailed(). */
export interface CorpusSearchResult {
  hits: CorpusSearchHit[];
  /** All matching lines found within the scan budget (lower bound when scanTruncated). */
  totalHits: number;
  /** True when the effective limit or the scan budget cut results. */
  truncated: boolean;
  /** Limit requested by the caller (null when omitted/defaulted). */
  limitRequested: number | null;
  /** Limit actually applied (<= MAX_SEARCH_LIMIT). */
  effectiveLimit: number;
  /** True when limitRequested exceeded MAX_SEARCH_LIMIT and was clamped. */
  limitClamped: boolean;
  /** Source bytes read during the scan. */
  scannedBytes: number;
  /** True when maxSearchScanBytes stopped the scan early. */
  scanTruncated: boolean;
}

export interface CorpusSemanticSearchOptions {
  /** Max hits (default 20, clamped 1..100). */
  limit?: number;
  /** Restrict scoring/df to one placeId. */
  placeId?: string;
}

/** Same shape as CorpusSearchHit plus TF-IDF score and the query terms that matched. */
export interface CorpusSemanticSearchHit extends CorpusSearchHit {
  /** TF-IDF score (sum over matched query terms). Higher is better. */
  score: number;
  /** Distinct query terms present in the document, in query order. */
  matchedTerms: string[];
}

export interface CorpusConstantsSearchOptions {
  /** Max hits (default 20, clamped 1..100). */
  limit?: number;
  /** Restrict index/hits to one placeId. */
  placeId?: string;
}

/** Same shape as CorpusSearchHit plus the number of matched constants and their stored forms. */
export interface CorpusConstantsHit extends CorpusSearchHit {
  /** Number of distinct stored constants matched by the query. Higher is better. */
  score: number;
  /** Distinct matched constants in stored form (case preserved). */
  matchedConstants: string[];
}

export interface ScriptCorpusOptions {
  /** Pre-built VFS sandbox rooted at the corpus root. Takes precedence over rootDir. */
  vfs?: CorpusVfsLike;
  /** Directory used to build a VirtualFS internally. Default ".roblox-mcp/corpus". */
  rootDir?: string;
  /** Per-source byte cap. Default 2 MiB. */
  maxScriptBytes?: number;
  /** Total stored source byte cap. Default 50 MiB. */
  maxTotalBytes?: number;
  /** Max source bytes scanned by one search call. Default 16 MiB. */
  maxSearchScanBytes?: number;
  /** Injectable clock (epoch ms). Default Date.now. */
  now?: () => number;
}

export type CorpusErrorCode = "invalid_arg" | "invalid_path" | "too_large" | "io" | "no_corpus";

export class CorpusError extends Error {
  readonly code: CorpusErrorCode;
  constructor(code: CorpusErrorCode, message: string) {
    super(message);
    this.name = "CorpusError";
    this.code = code;
  }
}

export function isCorpusError(err: unknown): err is CorpusError {
  return err instanceof CorpusError;
}

export const DEFAULT_MAX_SCRIPT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_SEARCH_SCAN_BYTES = 16 * 1024 * 1024;
export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 200;
export const SNIPPET_MAX_CHARS = 200;
export const DEFAULT_SEMANTIC_LIMIT = DEFAULT_SEARCH_LIMIT;
export const MAX_SEMANTIC_LIMIT = 100;
/** Additive constants search reuses the semantic limit contract (20 / 1..100). */
export const DEFAULT_CONSTANTS_LIMIT = DEFAULT_SEMANTIC_LIMIT;
export const MAX_CONSTANTS_LIMIT = MAX_SEMANTIC_LIMIT;
/** Minimum length of an extracted string literal, and the per-entry cap. */
export const MIN_CONSTANT_LENGTH = 2;
export const MAX_CONSTANTS_PER_ENTRY = 500;

/** Terms too common in Luau source to carry signal. Applied to docs and queries alike. */
const SEMANTIC_STOPWORDS: ReadonlySet<string> = new Set([
  "the", "and", "but", "for", "nor", "not", "yet", "with", "from", "into",
  "local", "function", "end", "if", "then", "else", "elseif", "return",
  "while", "repeat", "until", "break", "continue", "do", "in", "of",
  "self", "this", "that", "these", "those", "true", "false", "nil",
  "is", "it", "as", "at", "an", "or", "to", "be", "by", "on", "no",
  "print", "warn", "wait", "task", "game", "script", "workspace",
]);

const CAMEL_BOUNDARY_ACRONYM_RE = /([A-Z]+)([A-Z][a-z])/g;
const CAMEL_BOUNDARY_RE = /([a-z0-9])([A-Z])/g;
const NON_ALNUM_RE = /[^A-Za-z0-9]+/g;
const SEMANTIC_ALL_KEY = "\u0000all";

const INDEX_FILE = "index.json";
const INDEX_VERSION = 1;
const PLACE_ID_RE = /^[A-Za-z0-9_-]+$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

interface IndexFile {
  version: number;
  entries: CorpusEntry[];
}

/** One document's token counts for the semantic index. */
interface SemanticDoc {
  placeId: string;
  path: string;
  counts: Map<string, number>;
}

/** Cached per-place (or corpus-wide) document-frequency index. */
interface SemanticIndex {
  /** Corpus indexVersion this was built from; stale when it differs. */
  version: number;
  docs: SemanticDoc[];
  df: Map<string, number>;
  n: number;
}

/** One document's distinct stored constants for the constants index. */
interface ConstantsDoc {
  placeId: string;
  path: string;
  constants: string[];
}

/** Cached per-place (or corpus-wide) constants index, invalidated by indexVersion. */
interface ConstantsIndex {
  version: number;
  docs: ConstantsDoc[];
}

function sha256Hex(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function entryKey(placeId: string, scriptPath: string): string {
  return `${placeId}\u0000${scriptPath}`;
}

/**
 * Tokenize source or query text for semantic search: split camelCase and
 * snake_case boundaries and all non-alphanumeric runs, lowercase, then drop
 * single-character tokens and stopwords. String-literal contents are tokenized
 * too (quotes are just separators), so obfuscated scripts still match on
 * identifiers/strings like FireServer, BuyItem or Price.
 */
export function corpusTokenize(text: string): string[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const split = text
    .replace(CAMEL_BOUNDARY_ACRONYM_RE, "$1 $2")
    .replace(CAMEL_BOUNDARY_RE, "$1 $2")
    .replace(NON_ALNUM_RE, " ")
    .toLowerCase();
  const out: string[] = [];
  for (const tok of split.split(" ")) {
    if (tok.length < 2) continue;
    if (SEMANTIC_STOPWORDS.has(tok)) continue;
    out.push(tok);
  }
  return out;
}

/** Decode the backslash escapes used by Lua/JSON string literals. */
function decodeLiteral(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) {
      out += "\\";
      break;
    }
    i++;
    switch (next) {
      case "n": out += "\n"; break;
      case "r": out += "\r"; break;
      case "t": out += "\t"; break;
      case "0": out += "\0"; break;
      case "u": {
        const hex = raw.slice(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        } else {
          out += "u";
        }
        break;
      }
      default: out += next;
    }
  }
  return out;
}

/**
 * Extract distinct string-literal contents from stored corpus text: single,
 * double and backtick quoted strings of at least MIN_CONSTANT_LENGTH chars,
 * with escape sequences decoded, deduplicated and capped per entry.
 * JSON-quoted constants rendered into bytecode-disasm fallback text are
 * covered by the double-quote branch.
 */
export function extractCorpusConstants(source: string): string[] {
  const out: string[] = [];
  if (typeof source !== "string" || source.length === 0) return out;
  const seen = new Set<string>();
  for (let i = 0; i < source.length && out.length < MAX_CONSTANTS_PER_ENTRY; i++) {
    const quote = source.charCodeAt(i);
    if (quote !== 0x27 && quote !== 0x22 && quote !== 0x60) continue; // ' " `
    let j = i + 1;
    let raw = "";
    while (j < source.length) {
      const ch = source[j] as string;
      if (ch === "\\") {
        if (j + 1 < source.length) {
          raw += ch + (source[j + 1] as string);
          j += 2;
        } else {
          j++;
        }
        continue;
      }
      if (source.charCodeAt(j) === quote) break;
      raw += ch;
      j++;
    }
    i = j; // skip the whole literal (including its closing quote, if any)
    const value = decodeLiteral(raw);
    if (value.length < MIN_CONSTANT_LENGTH || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/**
 * Conservative raw-bytecode sniff: the corpus stores text, not a bytecode
 * blob, but a latin1-encoded blob written via put() would start with a version
 * byte (3..14) and quickly contain control bytes. Only such text is handed to
 * the bytecode parser; ordinary sources and disasm fallbacks are unaffected.
 */
function looksLikeRawBytecode(source: string): boolean {
  if (source.length === 0 || source.length > 4 * 1024 * 1024) return false;
  const version = source.charCodeAt(0);
  if (version < 3 || version > 14) return false;
  const probe = Math.min(source.length, 64);
  for (let i = 1; i < probe; i++) {
    if (source.charCodeAt(i) < 0x20) return true;
  }
  return false;
}

/** Merge string-table/constant strings from a stored raw bytecode blob. */
function extractBytecodeConstants(source: string): string[] {
  if (!looksLikeRawBytecode(source)) return [];
  try {
    const parsed = parseBytecode(source);
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (value: unknown): void => {
      if (typeof value !== "string" || value.length < MIN_CONSTANT_LENGTH || seen.has(value)) return;
      if (out.length >= MAX_CONSTANTS_PER_ENTRY) return;
      seen.add(value);
      out.push(value);
    };
    for (const s of parsed.strings) add(s);
    for (const proto of parsed.protos) {
      for (const s of proto.constants.strings) add(s);
    }
    return out;
  } catch {
    return []; // defensive: parseBytecode is non-throwing, but never fail a search
  }
}

/** All distinct stored constants for one entry (literals first, then bytecode). */
function corpusConstantsForSource(source: string): string[] {
  const out = extractCorpusConstants(source);
  if (out.length >= MAX_CONSTANTS_PER_ENTRY) return out;
  const seen = new Set(out);
  for (const value of extractBytecodeConstants(source)) {
    if (out.length >= MAX_CONSTANTS_PER_ENTRY) break;
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function validatePlaceId(placeId: unknown): string {
  if (typeof placeId !== "string" || placeId.length === 0) {
    throw new CorpusError("invalid_arg", "placeId must be a non-empty string");
  }
  if (!PLACE_ID_RE.test(placeId)) {
    throw new CorpusError("invalid_arg", `placeId ${JSON.stringify(placeId)} must match ${PLACE_ID_RE.source}`);
  }
  return placeId;
}

function positiveCap(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new CorpusError("invalid_arg", `${name} must be a non-negative integer`);
  }
  return value;
}

/**
 * Validate a caller script path against VFS-style lexical rules, then return
 * its sanitized storage-relative form (no ".lua" suffix yet).
 * Rejects absolute paths, drive/UNC prefixes, ".." traversal, "." / empty
 * handling is normalized, ":" anywhere, null/control bytes and overlong paths.
 */
export function sanitizeScriptPath(scriptPath: unknown): string {
  if (typeof scriptPath !== "string" || scriptPath.length === 0) {
    throw new CorpusError("invalid_path", "scriptPath must be a non-empty string");
  }
  if (scriptPath.length > 512) {
    throw new CorpusError("invalid_path", "scriptPath exceeds 512 characters");
  }
  if (scriptPath.includes("\0") || /[\u0001-\u001f\u007f]/.test(scriptPath)) {
    throw new CorpusError("invalid_path", "scriptPath contains control characters");
  }
  if (
    scriptPath.startsWith("/") ||
    scriptPath.startsWith("\\") ||
    /^[a-zA-Z]:/.test(scriptPath) ||
    scriptPath.startsWith("\\\\")
  ) {
    throw new CorpusError("invalid_path", `scriptPath must be relative: ${JSON.stringify(scriptPath)}`);
  }
  if (scriptPath.includes(":")) {
    throw new CorpusError("invalid_path", `scriptPath must not contain ':': ${JSON.stringify(scriptPath)}`);
  }
  const rawSegments = scriptPath.replace(/\\/g, "/").split("/");
  const segments: string[] = [];
  for (const seg of rawSegments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      throw new CorpusError("invalid_path", `scriptPath escapes the corpus root: ${JSON.stringify(scriptPath)}`);
    }
    segments.push(seg);
  }
  if (segments.length === 0) {
    throw new CorpusError("invalid_path", "scriptPath resolves to an empty path");
  }
  const sanitized = segments.map((seg) => {
    if (SAFE_SEGMENT_RE.test(seg) && seg !== "." && seg !== ".." && !seg.endsWith(".")) return seg;
    const replaced = seg.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+$/, (m) => m.replace(/\./g, "_"));
    const base = replaced.length === 0 ? "_" : replaced;
    return `${base}~${sha256Hex(seg).slice(0, 8)}`;
  });
  return sanitized.join("/");
}

/** Relative VFS path for a stored source (deterministic from placeId + path). */
export function corpusFilePath(placeId: string, scriptPath: string): string {
  const sanitized = sanitizeScriptPath(scriptPath);
  const withExt = sanitized.endsWith(".lua") ? sanitized : `${sanitized}.lua`;
  return `${placeId}/${withExt}`;
}

export class ScriptCorpus {
  private readonly vfs: CorpusVfsLike;
  private readonly maxScriptBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxSearchScanBytes: number;
  private readonly now: () => number;
  private readonly entries: Map<string, CorpusEntry>;
  private loaded: boolean;
  private loadPromise: Promise<void> | null;
  private lockTail: Promise<void>;
  /** Bumped on every entries mutation; invalidates cached semantic indexes. */
  private indexVersion: number;
  /** Lazily built TF-IDF document-frequency indexes, keyed by placeId (or all). */
  private readonly semanticIndexes: Map<string, SemanticIndex>;
  /** Lazily built constants indexes, keyed by placeId (or all). */
  private readonly constantsIndexes: Map<string, ConstantsIndex>;
  /** Non-fatal load/rebuild warnings from the most recent load. */
  readonly warnings: string[];
  /** True when the last load had to rebuild from the file listing. */
  rebuiltFromFiles: boolean;

  constructor(opts: ScriptCorpusOptions = {}) {
    if (typeof opts !== "object" || opts === null || Array.isArray(opts)) {
      throw new CorpusError("invalid_arg", "ScriptCorpus options must be an object");
    }
    this.maxScriptBytes = positiveCap(opts.maxScriptBytes, DEFAULT_MAX_SCRIPT_BYTES, "maxScriptBytes");
    this.maxTotalBytes = positiveCap(opts.maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES, "maxTotalBytes");
    this.maxSearchScanBytes = positiveCap(opts.maxSearchScanBytes, DEFAULT_MAX_SEARCH_SCAN_BYTES, "maxSearchScanBytes");
    this.now = typeof opts.now === "function" ? opts.now : Date.now;
    if (opts.vfs !== undefined) {
      const v = opts.vfs;
      if (
        typeof v !== "object" ||
        v === null ||
        typeof v.readfile !== "function" ||
        typeof v.writefile !== "function" ||
        typeof v.listfiles !== "function"
      ) {
        throw new CorpusError("invalid_arg", "vfs must provide readfile, writefile and listfiles");
      }
      this.vfs = v;
    } else {
      const dir = opts.rootDir === undefined ? ".roblox-mcp/corpus" : opts.rootDir;
      try {
        // Index + VFS overhead may exceed the per-script cap; give VFS a generous ceiling.
        this.vfs = new VirtualFS(dir, {
          maxFileBytes: Math.max(this.maxScriptBytes + 64 * 1024, 16 * 1024 * 1024),
        });
      } catch (err) {
        throw new CorpusError("invalid_arg", `invalid rootDir: ${errMessage(err)}`);
      }
    }
    this.entries = new Map<string, CorpusEntry>();
    this.loaded = false;
    this.loadPromise = null;
    this.lockTail = Promise.resolve();
    this.indexVersion = 0;
    this.semanticIndexes = new Map<string, SemanticIndex>();
    this.constantsIndexes = new Map<string, ConstantsIndex>();
    this.warnings = [];
    this.rebuiltFromFiles = false;
  }

  /** Resolved root directory when backed by a real VirtualFS (diagnostic). */
  get rootDir(): string | undefined {
    const r = (this.vfs as { rootDir?: unknown }).rootDir;
    return typeof r === "string" ? r : undefined;
  }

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

  private async load(): Promise<void> {
    this.entries.clear();
    this.indexVersion++;
    this.warnings.length = 0;
    this.rebuiltFromFiles = false;
    let raw: string | null = null;
    try {
      raw = await this.vfs.readfile(INDEX_FILE);
    } catch (err) {
      if (isVfsError(err) && err.code === "not_found") {
        this.loaded = true; // fresh corpus
        return;
      }
      this.warnings.push(`index.json could not be read (${errMessage(err)}); rebuilding from file listing`);
      await this.rebuildFromFiles();
      this.loaded = true;
      return;
    }
    let parsed: unknown;
    let parseOk = false;
    try {
      parsed = JSON.parse(raw);
      parseOk = true;
    } catch (err) {
      this.warnings.push(`index.json is not valid JSON (${errMessage(err)}); rebuilding from file listing`);
    }
    if (parseOk) {
      const idx = parsed as Partial<IndexFile> | null;
      if (!idx || typeof idx !== "object" || Array.isArray(idx) || idx.version !== INDEX_VERSION || !Array.isArray(idx.entries)) {
        this.warnings.push("index.json has an unexpected shape/version; rebuilding from file listing");
      } else {
        for (const rawEntry of idx.entries as unknown[]) {
          const e = rawEntry as Partial<CorpusEntry> | null;
          if (!e || typeof e !== "object" || Array.isArray(e)) {
            this.warnings.push("index.json contains a non-object entry; skipped");
            continue;
          }
          if (
            typeof e.placeId !== "string" || !PLACE_ID_RE.test(e.placeId) ||
            typeof e.path !== "string" || e.path.length === 0 ||
            typeof e.bytes !== "number" || !Number.isInteger(e.bytes) || e.bytes < 0 ||
            typeof e.updatedAt !== "string" ||
            typeof e.sha256 !== "string" || !SHA256_RE.test(e.sha256) ||
            (e.kind !== undefined && e.kind !== "source" && e.kind !== "bytecode-disasm")
          ) {
            this.warnings.push(`index.json contains a malformed entry${typeof e.path === "string" ? ` (${e.path})` : ""}; skipped`);
            continue;
          }
          let key: string;
          try {
            key = entryKey(e.placeId, e.path);
            corpusFilePath(e.placeId, e.path); // lexical validation only
          } catch {
            this.warnings.push(`index.json entry has an invalid path (${e.path}); skipped`);
            continue;
          }
          if (this.entries.has(key)) continue;
          this.entries.set(key, {
            placeId: e.placeId,
            path: e.path,
            bytes: e.bytes,
            updatedAt: e.updatedAt,
            sha256: e.sha256,
            // Additive field: pre-kind indexes default to "source".
            kind: e.kind === "bytecode-disasm" ? "bytecode-disasm" : "source",
          });
        }
        this.loaded = true;
        return;
      }
    }
    await this.rebuildFromFiles();
    this.loaded = true;
  }

  private async rebuildFromFiles(): Promise<void> {
    this.rebuiltFromFiles = true;
    this.entries.clear();
    this.indexVersion++;
    let listed: string[];
    try {
      listed = await this.vfs.listfiles("");
    } catch (err) {
      if (isVfsError(err) && err.code === "not_found") return;
      this.warnings.push(`file listing failed during rebuild (${errMessage(err)})`);
      return;
    }
    const stamp = new Date(this.now()).toISOString();
    for (const rel of listed) {
      if (typeof rel !== "string" || !rel.endsWith(".lua")) continue;
      if (rel === INDEX_FILE) continue;
      const parts = rel.split("/");
      if (parts.length < 2) continue;
      const placeId = parts[0] as string;
      if (!PLACE_ID_RE.test(placeId)) continue;
      const path = parts.slice(1).join("/").slice(0, -".lua".length);
      if (path.length === 0) continue;
      let source: string;
      try {
        source = await this.vfs.readfile(rel);
      } catch (err) {
        this.warnings.push(`file ${rel} could not be read during rebuild (${errMessage(err)}); skipped`);
        continue;
      }
      const bytes = Buffer.byteLength(source, "utf8");
      if (bytes > this.maxScriptBytes) {
        this.warnings.push(`file ${rel} is ${bytes} bytes, above maxScriptBytes; skipped`);
        continue;
      }
      this.entries.set(entryKey(placeId, path), {
        placeId,
        path,
        bytes,
        updatedAt: stamp,
        sha256: sha256Hex(source),
        kind: corpusKindForSource(source),
      });
    }
    // Best-effort rewrite so the next load is clean.
    try {
      await this.vfs.writefile(INDEX_FILE, this.indexBody());
    } catch (err) {
      this.warnings.push(`rebuilt index could not be persisted (${errMessage(err)})`);
    }
  }

  private sortedEntries(): CorpusEntry[] {
    return [...this.entries.values()].sort(
      (a, b) => cmpStr(a.placeId, b.placeId) || cmpStr(a.path, b.path),
    );
  }

  private indexBody(): string {
    const body: IndexFile = { version: INDEX_VERSION, entries: this.sortedEntries() };
    return JSON.stringify(body, null, 2) + "\n";
  }

  private totalBytes(override?: { key: string; bytes: number }): number {
    let total = 0;
    for (const [k, e] of this.entries) {
      if (override && k === override.key) continue;
      total += e.bytes;
    }
    if (override) total += override.bytes;
    return total;
  }

  /**
   * Store a source under placeId + scriptPath. Rejects oversize sources and
   * writes that would push total stored bytes above maxTotalBytes.
   */
  async put(placeId: string, scriptPath: string, source: string): Promise<CorpusEntry> {
    const pid = validatePlaceId(placeId);
    if (typeof source !== "string") {
      throw new CorpusError("invalid_arg", "source must be a string");
    }
    const fileRel = corpusFilePath(pid, scriptPath);
    const bytes = Buffer.byteLength(source, "utf8");
    if (bytes > this.maxScriptBytes) {
      throw new CorpusError("too_large", `source is ${bytes} bytes, exceeding maxScriptBytes (${this.maxScriptBytes})`);
    }
    return this.withLock(async () => {
      await this.ensureLoaded();
      const key = entryKey(pid, scriptPath);
      const existing = this.entries.get(key);
      if (this.totalBytes({ key, bytes }) > this.maxTotalBytes) {
        throw new CorpusError("too_large", `storing ${bytes} bytes would exceed maxTotalBytes (${this.maxTotalBytes})`);
      }
      const entry: CorpusEntry = {
        placeId: pid,
        path: scriptPath,
        bytes,
        updatedAt: new Date(this.now()).toISOString(),
        sha256: sha256Hex(source),
        kind: corpusKindForSource(source),
      };
      try {
        await this.vfs.writefile(fileRel, source);
      } catch (err) {
        throw new CorpusError("io", `put(${JSON.stringify(fileRel)}) failed: ${errMessage(err)}`);
      }
      this.entries.set(key, entry);
      this.indexVersion++;
      try {
        await this.vfs.writefile(INDEX_FILE, this.indexBody());
      } catch (err) {
        // Roll the in-memory entry back to match the un-updated index.
        if (existing === undefined) this.entries.delete(key);
        else this.entries.set(key, existing);
        throw new CorpusError("io", `index update failed: ${errMessage(err)}`);
      }
      return { ...entry };
    });
  }

  /** Full source text for (placeId, scriptPath) or null when not indexed/stored. */
  async get(placeId: string, scriptPath: string): Promise<string | null> {
    const pid = validatePlaceId(placeId);
    const fileRel = corpusFilePath(pid, scriptPath);
    return this.withLock(async () => {
      await this.ensureLoaded();
      const entry = this.entries.get(entryKey(pid, scriptPath));
      if (!entry) return null;
      try {
        return await this.vfs.readfile(fileRel);
      } catch (err) {
        if (isVfsError(err) && err.code === "not_found") return null;
        throw new CorpusError("io", `get(${JSON.stringify(fileRel)}) failed: ${errMessage(err)}`);
      }
    });
  }

  /** Total stored entries (all places). */
  async size(): Promise<number> {
    return this.withLock(async () => {
      await this.ensureLoaded();
      return this.entries.size;
    });
  }

  /** True when at least one indexed source exists (optionally for one placeId). */
  async hasCorpus(placeId?: string): Promise<boolean> {
    if (placeId !== undefined) validatePlaceId(placeId);
    return this.withLock(async () => {
      await this.ensureLoaded();
      if (placeId === undefined) return this.entries.size > 0;
      for (const e of this.entries.values()) if (e.placeId === placeId) return true;
      return false;
    });
  }

  /**
   * MB-29/MB-31: detailed substring search with honest totals.
   *
   * Differences from `search()` (kept unchanged for back-compat):
   *  - empty query is a typed `invalid_arg` error instead of `[]`;
   *  - no indexed source for the scope is a typed `no_corpus` error instead
   *    of an indistinguishable empty success;
   *  - returns `totalHits` (all matching lines found within the scan budget),
   *    `truncated` (limit or scan budget cut the hit list), the requested and
   *    effective limits (so a 500 -> 200 clamp is visible), and byte stats.
   *
   * `totalHits` is a lower bound when `scanTruncated` is true.
   */
  async searchDetailed(opts: CorpusSearchOptions): Promise<CorpusSearchResult> {
    if (typeof opts !== "object" || opts === null) {
      throw new CorpusError("invalid_arg", "search options must be an object");
    }
    if (typeof opts.query !== "string") {
      throw new CorpusError("invalid_arg", "query must be a string");
    }
    const query = opts.query;
    if (query.length === 0) {
      throw new CorpusError("invalid_arg", "query must be a non-empty string");
    }
    if (opts.placeId !== undefined) validatePlaceId(opts.placeId);
    if (opts.caseSensitive !== undefined && typeof opts.caseSensitive !== "boolean") {
      throw new CorpusError("invalid_arg", "caseSensitive must be a boolean");
    }
    let limitRequested: number | null = null;
    let effectiveLimit = DEFAULT_SEARCH_LIMIT;
    if (opts.limit !== undefined) {
      if (typeof opts.limit !== "number" || !Number.isFinite(opts.limit) || !Number.isInteger(opts.limit) || opts.limit < 0) {
        throw new CorpusError("invalid_arg", "limit must be a non-negative integer");
      }
      limitRequested = opts.limit;
      effectiveLimit = Math.min(opts.limit, MAX_SEARCH_LIMIT);
    }
    const caseSensitive = opts.caseSensitive === true;
    const needle = caseSensitive ? query : query.toLowerCase();

    return this.withLock(async () => {
      await this.ensureLoaded();
      const candidates = this.sortedEntries().filter(
        (e) => opts.placeId === undefined || e.placeId === opts.placeId,
      );
      if (candidates.length === 0) {
        throw new CorpusError(
          "no_corpus",
          opts.placeId !== undefined
            ? `no corpus entries for place ${opts.placeId} (harvest or store scripts first)`
            : "no corpus entries stored (harvest or store scripts first)",
        );
      }
      const hits: CorpusSearchHit[] = [];
      let totalHits = 0;
      let scannedBytes = 0;
      let scanTruncated = false;
      for (const e of candidates) {
        if (scannedBytes >= this.maxSearchScanBytes) {
          scanTruncated = true;
          break;
        }
        let source: string;
        try {
          source = await this.vfs.readfile(corpusFilePath(e.placeId, e.path));
        } catch {
          continue; // orphaned/missing file: skip rather than fail the search
        }
        scannedBytes += Buffer.byteLength(source, "utf8");
        const lines = source.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const rawLine = lines[i] as string;
          if (rawLine.length === 0) continue;
          const hay = caseSensitive ? rawLine : rawLine.toLowerCase();
          let count = 0;
          let firstIdx = -1;
          let from = 0;
          for (;;) {
            const idx = hay.indexOf(needle, from);
            if (idx < 0) break;
            if (firstIdx < 0) firstIdx = idx;
            count++;
            from = idx + Math.max(needle.length, 1);
          }
          if (count === 0) continue;
          totalHits++;
          if (hits.length < effectiveLimit) {
            hits.push({
              placeId: e.placeId,
              path: e.path,
              line: i + 1,
              snippet: makeSnippet(rawLine, firstIdx, needle.length),
              matches: count,
              kind: corpusKindForSource(source),
            });
          }
        }
      }
      const limitClamped = limitRequested !== null && limitRequested > effectiveLimit;
      return {
        hits,
        totalHits,
        truncated: totalHits > hits.length || scanTruncated,
        limitRequested,
        effectiveLimit,
        limitClamped,
        scannedBytes,
        scanTruncated,
      };
    });
  }

  /** Metadata list (no sources), optionally filtered to one placeId, sorted, capped. */
  async list(placeId?: string): Promise<CorpusListEntry[]> {
    if (placeId !== undefined) validatePlaceId(placeId);
    return this.withLock(async () => {
      await this.ensureLoaded();
      const out: CorpusListEntry[] = [];
      for (const e of this.sortedEntries()) {
        if (placeId !== undefined && e.placeId !== placeId) continue;
        out.push({ placeId: e.placeId, path: e.path, bytes: e.bytes, updatedAt: e.updatedAt, kind: e.kind ?? "source" });
        if (out.length >= 1000) break;
      }
      return out;
    });
  }

  /**
   * Substring search across stored sources. Emits one hit per matching line
   * (1-based line, trimmed <=200-char snippet, occurrence count), sorted by
   * placeId/path/line, capped at `limit` (default 20, max 200). Stops after
   * scanning maxSearchScanBytes of text.
   */
  async search(opts: CorpusSearchOptions): Promise<CorpusSearchHit[]> {
    if (typeof opts !== "object" || opts === null) {
      throw new CorpusError("invalid_arg", "search options must be an object");
    }
    if (typeof opts.query !== "string") {
      throw new CorpusError("invalid_arg", "query must be a string");
    }
    if (opts.query.length === 0) return [];
    if (opts.placeId !== undefined) validatePlaceId(opts.placeId);
    if (opts.caseSensitive !== undefined && typeof opts.caseSensitive !== "boolean") {
      throw new CorpusError("invalid_arg", "caseSensitive must be a boolean");
    }
    let limit = DEFAULT_SEARCH_LIMIT;
    if (opts.limit !== undefined) {
      if (typeof opts.limit !== "number" || !Number.isFinite(opts.limit) || !Number.isInteger(opts.limit) || opts.limit < 0) {
        throw new CorpusError("invalid_arg", "limit must be a non-negative integer");
      }
      limit = Math.min(opts.limit, MAX_SEARCH_LIMIT);
    }
    if (limit === 0) return [];
    const caseSensitive = opts.caseSensitive === true;
    const needle = caseSensitive ? opts.query : opts.query.toLowerCase();

    return this.withLock(async () => {
      await this.ensureLoaded();
      const hits: CorpusSearchHit[] = [];
      let scannedBytes = 0;
      const candidates = this.sortedEntries().filter(
        (e) => opts.placeId === undefined || e.placeId === opts.placeId,
      );
      for (const e of candidates) {
        if (hits.length >= limit) break;
        if (scannedBytes >= this.maxSearchScanBytes) break;
        let source: string;
        try {
          source = await this.vfs.readfile(corpusFilePath(e.placeId, e.path));
        } catch {
          continue; // orphaned/missing file: skip rather than fail the search
        }
        scannedBytes += Buffer.byteLength(source, "utf8");
        const lines = source.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (hits.length >= limit) break;
          const rawLine = lines[i] as string;
          if (rawLine.length === 0) continue;
          const hay = caseSensitive ? rawLine : rawLine.toLowerCase();
          let count = 0;
          let firstIdx = -1;
          let from = 0;
          for (;;) {
            const idx = hay.indexOf(needle, from);
            if (idx < 0) break;
            if (firstIdx < 0) firstIdx = idx;
            count++;
            from = idx + Math.max(needle.length, 1);
          }
          if (count === 0) continue;
          hits.push({
            placeId: e.placeId,
            path: e.path,
            line: i + 1,
            snippet: makeSnippet(rawLine, firstIdx, needle.length),
            matches: count,
            // Annotate from the actual stored text (robust to stale indexes).
            kind: corpusKindForSource(source),
          });
        }
      }
      return hits;
    });
  }

  /** Lazily build (and cache) the TF-IDF document-frequency index for a place (or all). */
  private async semanticIndexFor(placeId: string | undefined): Promise<SemanticIndex> {
    const cacheKey = placeId === undefined ? SEMANTIC_ALL_KEY : placeId;
    const cached = this.semanticIndexes.get(cacheKey);
    if (cached !== undefined && cached.version === this.indexVersion) return cached;
    const docs: SemanticDoc[] = [];
    const candidates = this.sortedEntries().filter(
      (e) => placeId === undefined || e.placeId === placeId,
    );
    for (const e of candidates) {
      let source: string;
      try {
        source = await this.vfs.readfile(corpusFilePath(e.placeId, e.path));
      } catch {
        continue; // orphaned/missing file: skip rather than fail the search
      }
      const counts = new Map<string, number>();
      for (const term of corpusTokenize(source)) counts.set(term, (counts.get(term) ?? 0) + 1);
      docs.push({ placeId: e.placeId, path: e.path, counts });
    }
    const df = new Map<string, number>();
    for (const doc of docs) {
      for (const term of doc.counts.keys()) df.set(term, (df.get(term) ?? 0) + 1);
    }
    const index: SemanticIndex = { version: this.indexVersion, docs, df, n: docs.length };
    this.semanticIndexes.set(cacheKey, index);
    return index;
  }

  /**
   * TF-IDF semantic search over stored sources. Scores whole documents against
   * tokenized query terms (camelCase/snake_case aware, stopwords removed),
   * sorted by score desc then path asc, capped at `limit` (default 20, clamped
   * 1..100). Each hit has the same shape as search() plus `score` and
   * `matchedTerms`. The per-place index is cached and invalidated on put/load.
   * A whitespace-only query throws CorpusError("invalid_arg"); no entries -> [].
   */
  async searchSemantic(
    query: string,
    opts: CorpusSemanticSearchOptions = {},
  ): Promise<CorpusSemanticSearchHit[]> {
    if (typeof query !== "string") {
      throw new CorpusError("invalid_arg", "query must be a string");
    }
    if (query.trim().length === 0) {
      throw new CorpusError("invalid_arg", "query must be a non-empty string");
    }
    if (typeof opts !== "object" || opts === null || Array.isArray(opts)) {
      throw new CorpusError("invalid_arg", "searchSemantic options must be an object");
    }
    if (opts.placeId !== undefined) validatePlaceId(opts.placeId);
    let limit = DEFAULT_SEMANTIC_LIMIT;
    if (opts.limit !== undefined) {
      if (typeof opts.limit !== "number" || !Number.isFinite(opts.limit) || !Number.isInteger(opts.limit) || opts.limit < 0) {
        throw new CorpusError("invalid_arg", "limit must be a non-negative integer");
      }
      limit = Math.min(Math.max(opts.limit, 1), MAX_SEMANTIC_LIMIT);
    }
    const queryTerms: string[] = [];
    const seenTerms = new Set<string>();
    for (const term of corpusTokenize(query)) {
      if (seenTerms.has(term)) continue;
      seenTerms.add(term);
      queryTerms.push(term);
    }
    if (queryTerms.length === 0) return []; // every term was a stopword

    return this.withLock(async () => {
      await this.ensureLoaded();
      const index = await this.semanticIndexFor(opts.placeId);
      if (index.n === 0) return [];
      const scored: { doc: SemanticDoc; score: number; matchedTerms: string[] }[] = [];
      for (const doc of index.docs) {
        let score = 0;
        const matchedTerms: string[] = [];
        for (const term of queryTerms) {
          const tf = doc.counts.get(term);
          if (tf === undefined) continue;
          const df = index.df.get(term) ?? 0;
          if (df === 0) continue;
          // log-scaled tf * idf; idf = log(1 + N/df) over the searched entries.
          score += Math.log(1 + tf) * Math.log(1 + index.n / df);
          matchedTerms.push(term);
        }
        if (score <= 0 || matchedTerms.length === 0) continue;
        scored.push({ doc, score, matchedTerms });
      }
      scored.sort(
        (a, b) =>
          b.score - a.score ||
          cmpStr(a.doc.path, b.doc.path) ||
          cmpStr(a.doc.placeId, b.doc.placeId),
      );
      const hits: CorpusSemanticSearchHit[] = [];
      for (const entry of scored.slice(0, limit)) {
        let source: string;
        try {
          source = await this.vfs.readfile(corpusFilePath(entry.doc.placeId, entry.doc.path));
        } catch {
          continue;
        }
        const located = locateSemanticTerms(source, entry.matchedTerms);
        hits.push({
          placeId: entry.doc.placeId,
          path: entry.doc.path,
          line: located.line,
          snippet: located.snippet,
          matches: located.matches,
          kind: corpusKindForSource(source),
          score: entry.score,
          matchedTerms: entry.matchedTerms,
        });
      }
      return hits;
    });
  }

  /** Lazily build (and cache) the per-place constants index, keyed by indexVersion. */
  private async constantsIndexFor(placeId: string | undefined): Promise<ConstantsIndex> {
    const cacheKey = placeId === undefined ? SEMANTIC_ALL_KEY : placeId;
    const cached = this.constantsIndexes.get(cacheKey);
    if (cached !== undefined && cached.version === this.indexVersion) return cached;
    const docs: ConstantsDoc[] = [];
    const candidates = this.sortedEntries().filter(
      (e) => placeId === undefined || e.placeId === placeId,
    );
    for (const e of candidates) {
      let source: string;
      try {
        source = await this.vfs.readfile(corpusFilePath(e.placeId, e.path));
      } catch {
        continue; // orphaned/missing file: skip rather than fail the search
      }
      docs.push({
        placeId: e.placeId,
        path: e.path,
        constants: corpusConstantsForSource(source),
      });
    }
    const index: ConstantsIndex = { version: this.indexVersion, docs };
    this.constantsIndexes.set(cacheKey, index);
    return index;
  }

  /**
   * Additive constant search over the distinct string constants stored per
   * entry (string literals in source, plus bytecode string constants when a
   * raw bytecode blob was actually stored). Case-sensitive substring matches
   * win per document; case-insensitive matches are also reported. Hits have
   * the search() shape plus `score` (# distinct matched constants) and
   * `matchedConstants` (stored forms), sorted by score desc then path asc,
   * capped at `limit` (default 20, clamped 1..100). A blank query throws
   * CorpusError("invalid_arg"); no entries -> []. Cached per-place and
   * invalidated by put()/load(), exactly like searchSemantic().
   */
  async searchConstants(
    query: string,
    opts: CorpusConstantsSearchOptions = {},
  ): Promise<CorpusConstantsHit[]> {
    if (typeof query !== "string") {
      throw new CorpusError("invalid_arg", "query must be a string");
    }
    if (query.trim().length === 0) {
      throw new CorpusError("invalid_arg", "query must be a non-empty string");
    }
    if (typeof opts !== "object" || opts === null || Array.isArray(opts)) {
      throw new CorpusError("invalid_arg", "searchConstants options must be an object");
    }
    if (opts.placeId !== undefined) validatePlaceId(opts.placeId);
    let limit = DEFAULT_CONSTANTS_LIMIT;
    if (opts.limit !== undefined) {
      if (typeof opts.limit !== "number" || !Number.isFinite(opts.limit) || !Number.isInteger(opts.limit) || opts.limit < 0) {
        throw new CorpusError("invalid_arg", "limit must be a non-negative integer");
      }
      limit = Math.min(Math.max(opts.limit, 1), MAX_CONSTANTS_LIMIT);
    }

    return this.withLock(async () => {
      await this.ensureLoaded();
      const index = await this.constantsIndexFor(opts.placeId);
      if (index.docs.length === 0) return [];
      const lowered = query.toLowerCase();
      const matched: { doc: ConstantsDoc; matchedConstants: string[] }[] = [];
      for (const doc of index.docs) {
        const exact: string[] = [];
        const insensitive: string[] = [];
        for (const constant of doc.constants) {
          if (constant.includes(query)) exact.push(constant);
          else if (lowered.length > 0 && constant.toLowerCase().includes(lowered)) insensitive.push(constant);
        }
        if (exact.length === 0 && insensitive.length === 0) continue;
        const matchedConstants = exact.concat(
          insensitive.filter((c) => !exact.includes(c)),
        );
        matched.push({ doc, matchedConstants });
      }
      matched.sort(
        (a, b) =>
          b.matchedConstants.length - a.matchedConstants.length ||
          cmpStr(a.doc.path, b.doc.path) ||
          cmpStr(a.doc.placeId, b.doc.placeId),
      );
      const hits: CorpusConstantsHit[] = [];
      for (const entry of matched.slice(0, limit)) {
        let source: string;
        try {
          source = await this.vfs.readfile(corpusFilePath(entry.doc.placeId, entry.doc.path));
        } catch {
          continue;
        }
        const located = locateMatchedConstants(source, entry.matchedConstants);
        hits.push({
          placeId: entry.doc.placeId,
          path: entry.doc.path,
          line: located.line,
          snippet: located.snippet,
          matches: located.matches,
          kind: corpusKindForSource(source),
          score: entry.matchedConstants.length,
          matchedConstants: entry.matchedConstants,
        });
      }
      return hits;
    });
  }
}

/** First line containing a matched constant, preferring case-sensitive occurrences. */
function locateMatchedConstants(
  source: string,
  constants: string[],
): { line: number; snippet: string; matches: number } {
  const lines = source.split(/\r?\n/);
  for (const caseSensitive of [true, false]) {
    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i] as string;
      if (rawLine.length === 0) continue;
      const hay = caseSensitive ? rawLine : rawLine.toLowerCase();
      let count = 0;
      let firstIdx = -1;
      let firstLen = 1;
      for (const constant of constants) {
        const needle = caseSensitive ? constant : constant.toLowerCase();
        if (needle.length === 0) continue;
        let from = 0;
        for (;;) {
          const idx = hay.indexOf(needle, from);
          if (idx < 0) break;
          if (firstIdx < 0 || idx < firstIdx) {
            firstIdx = idx;
            firstLen = needle.length;
          }
          count++;
          from = idx + Math.max(needle.length, 1);
        }
      }
      if (count === 0) continue;
      return { line: i + 1, snippet: makeSnippet(rawLine, firstIdx, firstLen), matches: count };
    }
  }
  return { line: 1, snippet: makeSnippet(lines[0] ?? "", 0, 1), matches: 0 };
}

/** First line containing any query term, with its occurrence count and snippet. */
function locateSemanticTerms(
  source: string,
  terms: string[],
): { line: number; snippet: string; matches: number } {
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] as string;
    if (rawLine.length === 0) continue;
    const hay = rawLine.toLowerCase();
    let count = 0;
    let firstIdx = -1;
    let firstLen = 1;
    for (const term of terms) {
      let from = 0;
      for (;;) {
        const idx = hay.indexOf(term, from);
        if (idx < 0) break;
        if (firstIdx < 0 || idx < firstIdx) {
          firstIdx = idx;
          firstLen = term.length;
        }
        count++;
        from = idx + Math.max(term.length, 1);
      }
    }
    if (count === 0) continue;
    return { line: i + 1, snippet: makeSnippet(rawLine, firstIdx, firstLen), matches: count };
  }
  return { line: 1, snippet: makeSnippet(lines[0] ?? "", 0, 1), matches: 0 };
}

function makeSnippet(line: string, matchIdx: number, matchLen: number): string {
  const trimmed = line.trim();
  if (trimmed.length <= SNIPPET_MAX_CHARS) return trimmed;
  // Center a window on the first match when the line is longer than the cap.
  const trimmedStart = line.length - line.trimStart().length;
  const relIdx = Math.max(0, matchIdx - trimmedStart);
  let start = Math.max(0, relIdx - Math.floor((SNIPPET_MAX_CHARS - matchLen) / 2));
  const end = Math.min(trimmed.length, start + SNIPPET_MAX_CHARS);
  if (end - start < SNIPPET_MAX_CHARS) start = Math.max(0, end - SNIPPET_MAX_CHARS);
  return trimmed.slice(start, end);
}
