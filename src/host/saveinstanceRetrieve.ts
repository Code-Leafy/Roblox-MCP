// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Read-only discovery + retrieval of executor saveinstance exports.
//
// Discovery (`locateSaveinstanceExport`) is strictly READ-ONLY: it stats and
// lists candidate directories only; nothing is ever created, moved, written
// or deleted in the executor's folders. Saving a copy into the MCP-side VFS
// is a separate explicit step (`retrieveSaveinstanceExport`).
//
// Candidate directories
// ---------------------
// Research documents the executor-side folder
// NAMES only, never OS install paths:
//   - Frost: Workspace / AutoExecute folders (mcp-tools.json L40, L42, L55, L75)
//   - Solara: workspace | scripts | autoexec folders (mcp-tools.json L89-L111)
// and L3448 notes workspace paths cannot leave
// the workspace folder. This module therefore DERIVES conventional per-user
// locations for those documented folder names:
//   %LOCALAPPDATA%/<Executor>/<folder>, %APPDATA%/<Executor>/<folder>,
//   %USERPROFILE%/Documents/<Executor>/<folder> (and for Frost the real
//   %LOCALAPPDATA%/Frost/data/<folder> layout)
// plus a "saveinstance" dump subfolder under each of those roots.
//
// Precedence (highest first):
//   1. opts.candidateDirs            (explicit list; used verbatim)
//   2. env ROBLOX_MCP_SAVEINSTANCE_DIRS  (path-delimiter separated list)
//   3. derived dirs for opts.executorName (default: Frost and Solara)
// Env overrides replace the derived defaults; explicit candidateDirs replace
// both. Nonexistent candidate dirs are listed in `searchedDirs` and skipped.
//
// Path safety: a matched file's realpath must stay inside the realpath of the
// candidate directory it was found under (same containment rule as VirtualFS).
// Symlinks are never followed during the walk. Matches are regular files
// whose extension is in SAVEINSTANCE_EXTENSIONS (or whose basename contains
// nameHint, case-insensitive), mtime >= sinceMs, newest first, capped at 10.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import { hasZstdMagic, lz4BlockDecode, lz4BlockEncode } from "./lz4Block.js";

export const SAVEINSTANCE_DIRS_ENV = "ROBLOX_MCP_SAVEINSTANCE_DIRS";
export const SAVEINSTANCE_EXTENSIONS = [".rbxl", ".rbxm", ".rbxlx", ".rbxmx", ".txt", ".lua", ".json"] as const;
/** Design §6 R2: aligned with the export cap (256 MiB), still caller-clampable. */
export const DEFAULT_RETRIEVE_MAX_BYTES = 268435456;
export const MAX_LOCATE_RESULTS = 10;

const PLACE_ID_RE = /^[A-Za-z0-9_-]+$/;
const WALK_MAX_DEPTH = 4;
const WALK_MAX_FILES = 2000;

export type SaveinstanceErrorCode =
  | "invalid_arg"
  | "too_large"
  | "path_escape"
  | "not_found"
  | "io";

export interface SaveinstanceRetrieveErrorExtra {
  /** Typed failure-matrix reason (design §5.7), e.g. `incomplete_artifact`, `stored_size_mismatch`. */
  reason?: string;
  /** Structured details surfaced on failure results (e.g. `limit`/`actualSize`). */
  details?: Record<string, unknown>;
}

export class SaveinstanceRetrieveError extends Error {
  readonly code: SaveinstanceErrorCode;
  readonly reason?: string;
  readonly details?: Record<string, unknown>;
  constructor(code: SaveinstanceErrorCode, message: string, extra?: SaveinstanceRetrieveErrorExtra) {
    super(message);
    this.name = "SaveinstanceRetrieveError";
    this.code = code;
    if (extra?.reason !== undefined) this.reason = extra.reason;
    if (extra?.details !== undefined) this.details = extra.details;
  }
}

export function isSaveinstanceRetrieveError(err: unknown): err is SaveinstanceRetrieveError {
  return err instanceof SaveinstanceRetrieveError;
}

export interface SaveinstanceFsStat {
  isFile(): boolean;
  isDirectory(): boolean;
  size: number;
  mtimeMs: number;
}

export interface SaveinstanceDirent {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface LocateFsDeps {
  stat(filePath: string): Promise<SaveinstanceFsStat>;
  readdir(dirPath: string, opts: { withFileTypes: true }): Promise<SaveinstanceDirent[]>;
  realpath(filePath: string): Promise<string>;
}

export interface LocateOptions {
  /** Restrict derived candidate dirs to one executor (e.g. "Frost", "Solara"). Omit for both. */
  executorName?: string;
  /** Only files with mtimeMs >= sinceMs are returned. */
  sinceMs?: number;
  /** Case-insensitive basename substring; matches even non-standard extensions. */
  nameHint?: string;
  /** Explicit candidate directories; replaces env and derived defaults. */
  candidateDirs?: string[];
  /** Env source (default process.env) for ROBLOX_MCP_SAVEINSTANCE_DIRS and base paths. */
  env?: Record<string, string | undefined>;
  /** Injectable fs functions (tests). Defaults to node:fs/promises. */
  fsDeps?: Partial<LocateFsDeps>;
  /** Injectable clock (epoch ms). Default Date.now. */
  now?: () => number;
  /** Max results returned, clamped 1..10. Default 10. */
  maxResults?: number;
}

export interface SaveinstanceCandidate {
  /** Absolute (realpath-contained) file path. */
  path: string;
  size: number;
  mtimeMs: number;
  /** now - mtimeMs, clamped at 0. */
  ageMs: number;
}

export interface LocateResult {
  found: SaveinstanceCandidate[];
  /** Every candidate directory that was considered (deduped, resolved). */
  searchedDirs: string[];
}

const defaultLocateDeps: LocateFsDeps = {
  stat: stat as unknown as LocateFsDeps["stat"],
  readdir: readdir as unknown as LocateFsDeps["readdir"],
  realpath: realpath as unknown as LocateFsDeps["realpath"],
};

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isInside(child: string, root: string): boolean {
  const rel = path.relative(root, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

const KNOWN_EXECUTOR_FOLDERS: Record<string, string[]> = {
 // Folder names documented in (Frost L40-L75).
  frost: ["Workspace", "workspace", "AutoExecute", "autoexec", "saveinstance"],
 // Folder names documented in (Solara L89-L111).
  solara: ["workspace", "scripts", "autoexec", "saveinstance"],
};

function foldersForExecutor(name: string): string[] {
  const known = KNOWN_EXECUTOR_FOLDERS[name.toLowerCase()];
  if (known) return known;
  return ["workspace", "scripts", "autoexec", "saveinstance"];
}

function parseEnvDirList(raw: string | undefined): string[] {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  const out: string[] = [];
  const sep = process.platform === "win32" ? ";" : path.delimiter;
  const parts = sep === ";" ? raw.split(";") : raw.split(path.delimiter);
  for (const part of parts) {
    const trimmed = part.trim().replace(/^"(.*)"$/, "$1").trim();
    if (trimmed.length > 0) out.push(trimmed);
  }
  return out;
}

/** Candidate directories derived from executor folder conventions + base env vars. */
export function deriveCandidateDirs(
  executorName: string | undefined,
  env: Record<string, string | undefined>,
): string[] {
  const names: string[] = [];
  if (typeof executorName === "string" && executorName.trim().length > 0) {
    names.push(executorName.trim());
  } else {
    names.push("Frost", "Solara");
  }
  const localAppData = env["LOCALAPPDATA"];
  const appData = env["APPDATA"];
  const home = env["USERPROFILE"] ?? env["HOME"] ?? homedir();
  const out: string[] = [];
  for (const rawName of names) {
    const name = rawName.charAt(0).toUpperCase() + rawName.slice(1);
    const bases: string[] = [];
    if (typeof localAppData === "string" && localAppData.length > 0) bases.push(path.join(localAppData, name));
    if (typeof appData === "string" && appData.length > 0) bases.push(path.join(appData, name));
    if (typeof home === "string" && home.length > 0) bases.push(path.join(home, "Documents", name));
    for (const base of bases) {
      for (const folder of foldersForExecutor(rawName)) out.push(path.join(base, folder));
    }
    // Frost keeps Workspace/AutoExecute under <LocalAppData>/Frost/data.
    if (rawName.toLowerCase() === "frost" && typeof localAppData === "string" && localAppData.length > 0) {
      const dataBase = path.join(localAppData, name, "data");
      for (const folder of foldersForExecutor(rawName)) out.push(path.join(dataBase, folder));
    }
  }
  return out;
}

function resolveCandidateDirs(opts: LocateOptions, env: Record<string, string | undefined>): string[] {
  let dirs: string[];
  if (opts.candidateDirs !== undefined) {
    if (!Array.isArray(opts.candidateDirs) || !opts.candidateDirs.every((d) => typeof d === "string" && d.length > 0)) {
      throw new SaveinstanceRetrieveError("invalid_arg", "candidateDirs must be an array of non-empty strings");
    }
    dirs = [...opts.candidateDirs];
  } else {
    const fromEnv = parseEnvDirList(env[SAVEINSTANCE_DIRS_ENV]);
    dirs = fromEnv.length > 0 ? fromEnv : deriveCandidateDirs(opts.executorName, env);
  }
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const d of dirs) {
    let abs: string;
    try {
      abs = path.resolve(d);
    } catch {
      continue;
    }
    const key = process.platform === "win32" ? abs.toLowerCase() : abs;
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push(abs);
  }
  return resolved;
}

/**
 * READ-ONLY scan of candidate directories for saveinstance export files.
 * Never creates, modifies, moves or deletes anything.
 */
export async function locateSaveinstanceExport(opts: LocateOptions = {}): Promise<LocateResult> {
  if (typeof opts !== "object" || opts === null || Array.isArray(opts)) {
    throw new SaveinstanceRetrieveError("invalid_arg", "locate options must be an object");
  }
  if (opts.executorName !== undefined && (typeof opts.executorName !== "string" || opts.executorName.trim().length === 0)) {
    throw new SaveinstanceRetrieveError("invalid_arg", "executorName must be a non-empty string when provided");
  }
  if (opts.sinceMs !== undefined && (typeof opts.sinceMs !== "number" || !Number.isFinite(opts.sinceMs))) {
    throw new SaveinstanceRetrieveError("invalid_arg", "sinceMs must be a finite number when provided");
  }
  if (opts.nameHint !== undefined && typeof opts.nameHint !== "string") {
    throw new SaveinstanceRetrieveError("invalid_arg", "nameHint must be a string when provided");
  }
  let maxResults = MAX_LOCATE_RESULTS;
  if (opts.maxResults !== undefined) {
    if (typeof opts.maxResults !== "number" || !Number.isFinite(opts.maxResults) || !Number.isInteger(opts.maxResults) || opts.maxResults < 1) {
      throw new SaveinstanceRetrieveError("invalid_arg", "maxResults must be a positive integer");
    }
    maxResults = Math.min(opts.maxResults, MAX_LOCATE_RESULTS);
  }
  const env = opts.env ?? process.env;
  const deps: LocateFsDeps = {
    stat: opts.fsDeps?.stat ?? defaultLocateDeps.stat,
    readdir: opts.fsDeps?.readdir ?? defaultLocateDeps.readdir,
    realpath: opts.fsDeps?.realpath ?? defaultLocateDeps.realpath,
  };
  const nowMs = (opts.now ?? Date.now)();
  const hint = typeof opts.nameHint === "string" && opts.nameHint.length > 0 ? opts.nameHint.toLowerCase() : undefined;
  const allowedExt = new Set<string>(SAVEINSTANCE_EXTENSIONS);

  const dirs = resolveCandidateDirs(opts, env);
  const searchedDirs: string[] = [];
  const byRealPath = new Map<string, SaveinstanceCandidate>();
  let filesSeen = 0;

  const walk = async (
    dirAbs: string,
    realDir: string,
    depth: number,
  ): Promise<void> => {
    if (depth > WALK_MAX_DEPTH || filesSeen >= WALK_MAX_FILES) return;
    let entries: SaveinstanceDirent[];
    try {
      entries = await deps.readdir(dirAbs, { withFileTypes: true });
    } catch {
      return; // unreadable dir: skip (read-only, tolerant)
    }
    entries.sort((a, b) => cmpStr(a.name, b.name));
    for (const entry of entries) {
      if (filesSeen >= WALK_MAX_FILES) return;
      if (typeof entry?.name !== "string" || entry.name.length === 0) continue;
      if (entry.name === "." || entry.name === "..") continue;
      if (entry.isSymbolicLink()) continue; // never follow links
      const childAbs = path.join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        if (depth + 1 > WALK_MAX_DEPTH) continue;
        let realChild: string;
        try {
          realChild = await deps.realpath(childAbs);
        } catch {
          continue;
        }
        if (!isInside(realChild, realDir)) continue;
        await walk(childAbs, realDir, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      filesSeen++;
      const lowerName = entry.name.toLowerCase();
      const ext = path.extname(lowerName);
      const matchesHint = hint !== undefined && lowerName.includes(hint);
      const matchesExt = allowedExt.has(ext);
      if (!matchesHint && !matchesExt) continue;
      let st: SaveinstanceFsStat;
      try {
        st = await deps.stat(childAbs);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      if (opts.sinceMs !== undefined && st.mtimeMs < opts.sinceMs) continue;
      let realFile: string;
      try {
        realFile = await deps.realpath(childAbs);
      } catch {
        continue;
      }
      if (!isInside(realFile, realDir)) continue; // containment (symlink or junction escape)
      if (byRealPath.has(realFile)) continue;
      byRealPath.set(realFile, {
        path: realFile,
        size: st.size,
        mtimeMs: st.mtimeMs,
        ageMs: Math.max(0, nowMs - st.mtimeMs),
      });
    }
  };

  for (const dirAbs of dirs) {
    searchedDirs.push(dirAbs);
    let st: SaveinstanceFsStat;
    try {
      st = await deps.stat(dirAbs);
    } catch {
      continue; // does not exist / unreadable: listed in searchedDirs only
    }
    if (!st.isDirectory()) continue;
    let realDir: string;
    try {
      realDir = await deps.realpath(dirAbs);
    } catch {
      continue;
    }
    await walk(dirAbs, realDir, 0);
  }

  const found = [...byRealPath.values()]
    .sort((a, b) => b.mtimeMs - a.mtimeMs || cmpStr(a.path, b.path))
    .slice(0, maxResults);
  return { found, searchedDirs };
}

// ---------------------------------------------------------------------------
// Retrieval: copy one located export into the MCP-side VFS (source untouched)
// ---------------------------------------------------------------------------
//
// Design §6 R1–R5:
//  - R1: binary-safe VFS surface (`writeBuffer` / `appendBuffer` with Buffers,
//        no encoding parameter) — the old UTF-8 round-trip corrupted binaries.
//  - R2: streaming copy in 1 MiB chunks with incremental hashing; the whole
//        file is never materialised in memory. Cap checks: pre-flight
//        `stat.size`, per-chunk cumulative, post-write stored size.
//  - R3: `sha256` and `size` describe exactly the bytes handed to the VFS, and
//        the stored size must equal the source size (`io`/`stored_size_mismatch`).
//  - R5: completeness validation (`END` chunk + `</roblox>` for binary;
//        trailing `</roblox>` for XML; `.partial` suffix is never complete).
//        Incomplete artifacts are refused unless `allowPartial:true`.

export const RETRIEVE_CHUNK_BYTES = 1024 * 1024;
const END_MAGIC = "</roblox>";
const END_CHUNK_BYTES = 25;
const XML_TAIL_BYTES = 8192;

export interface WriteVfsLike {
  /** Text write kept for legacy callers. */
  writefile?(filePath: string, contents: string): Promise<void>;
  /** Binary-safe create/overwrite (R1). */
  writeBuffer?(filePath: string, contents: Buffer): Promise<void>;
  /** Binary-safe append (R1). */
  appendBuffer?(filePath: string, contents: Buffer): Promise<void>;
  /** Optional post-write stat (R2/R3); VirtualFS implements statFile. */
  statFile?(filePath: string): Promise<{ size: number; isFile: boolean } | null>;
  /** Optional cleanup hook used to remove a rejected/rejected-incomplete copy. */
  delfile?(filePath: string): Promise<void>;
  /** Optional atomic-ish swap of a fully written temp file into place
   * (VirtualFS implements renameFile; compressed retrieve writes a temp
   * artifact and renames it only after every chunk verifies). */
  renameFile?(fromPath: string, toPath: string): Promise<void>;
}

export interface RetrieveFsDeps {
  stat(filePath: string): Promise<SaveinstanceFsStat>;
  createReadStream(filePath: string, opts?: { highWaterMark?: number }): AsyncIterable<Buffer | string>;
  realpath(filePath: string): Promise<string>;
}

export interface RetrieveSaveinstanceOptions {
  /** Byte cap on the source file. Default 256 MiB (design §6 R2). */
  maxBytes?: number;
  /** Destination VirtualFS-like sandbox (writeBuffer/appendBuffer used). */
  vfsDest: WriteVfsLike;
  /** Optional place id namespace under exports/: exports/<placeId>/<basename>. */
  placeId?: string;
  /** Destination folder inside the VFS. Default "exports". */
  destDir?: string;
  /** Optional containment roots: the source realpath must be inside one. */
  allowedDirs?: string[];
  /** Accept a `.partial`/incomplete artifact (result `complete:false`). Default false. */
  allowPartial?: boolean;
  /**
   * Host-side chunk compression (fidelity2-lz4-design §4): "lz4" recompresses
   * each binary chunk as a raw LZ4 block during retrieve (END never
   * compressed; a chunk is stored uncompressed when compression does not
   * shrink it or would collide with the ZSTD magic). Default "none"
   * (phase 1: uncompressed stored copy, byte-identical to v1).
   */
  compression?: RetrieveCompression;
  /** Correlation mode recorded on the result (set by the tools layer). */
  correlation?: "exportId" | "explicit-path" | "mtime-window";
  /** Export id when correlated by record. */
  exportId?: string;
  /**
   * Artifact extension hint (e.g. ".rbxl") from the export record, used only
   * when the stored name must be forced: binary place root -> ".rbxl", model
   * -> ".rbxm"; XML analogously ".rbxlx"/".rbxmx". Ignored when the source
   * name already carries a correct extension for its detected format.
   */
  extensionHint?: string;
  /** Injectable fs functions (tests). Defaults to node:fs/promises. */
  fsDeps?: Partial<RetrieveFsDeps>;
}

export type RetrieveCompression = "none" | "lz4";

/** Compression counters reported on every retrieve result (additive).
 * `chunks` counts non-END chunks; chunksCompressed + chunksStoredRaw ==
 * chunks for an "lz4" result. bytesIn/bytesOut alias
 * bytesBefore/bytesAfter (source vs stored sizes). */
export interface RetrieveCompressionInfo {
  mode: "none" | "lz4" | "passthrough_precompressed" | "skipped_partial";
  algo: "lz4-block";
  chunks: number;
  chunksCompressed: number;
  chunksStoredRaw: number;
  chunksUncompressedFallback: number;
  verifyFailures: number;
  bytesBefore: number;
  bytesAfter: number;
  bytesIn: number;
  bytesOut: number;
}

function compressionInfo(
  mode: RetrieveCompressionInfo["mode"],
  bytesBefore: number,
  bytesAfter: number,
  partial?: Partial<RetrieveCompressionInfo>,
): RetrieveCompressionInfo {
  const chunksStoredRaw = partial?.chunksStoredRaw ?? 0;
  return {
    mode,
    algo: "lz4-block",
    chunks: partial?.chunks ?? 0,
    chunksCompressed: partial?.chunksCompressed ?? 0,
    chunksStoredRaw,
    chunksUncompressedFallback: partial?.chunksUncompressedFallback ?? chunksStoredRaw,
    verifyFailures: partial?.verifyFailures ?? 0,
    bytesBefore,
    bytesAfter,
    bytesIn: bytesBefore,
    bytesOut: bytesAfter,
  };
}

export type RetrieveFormat = "binary" | "xml" | "unknown";

export interface RetrieveResult {
  storedPath: string;
  /** Final stored artifact path (always `.rbxl`/`.rbxm`/`.rbxlx`/`.rbxmx`, never `.partial`). Same value as storedPath. */
  artifactPath: string;
  sourcePath: string;
  size: number;
  sha256: string;
  format: RetrieveFormat;
  complete: boolean;
  correlation: "exportId" | "explicit-path" | "mtime-window";
  exportId?: string;
  /** Compression counters (mode "none" unless compression:"lz4" was
   * requested and applied; see RetrieveCompressionInfo). */
  compression: RetrieveCompressionInfo;
}

const defaultRetrieveDeps: RetrieveFsDeps = {
  stat: stat as unknown as RetrieveFsDeps["stat"],
  createReadStream: createReadStream as unknown as RetrieveFsDeps["createReadStream"],
  realpath: realpath as unknown as LocateFsDeps["realpath"],
};

/** Classify a filename into binary / xml / unknown based on its extension. */
export function formatForName(fileName: string): RetrieveFormat {
  const lower = fileName.toLowerCase().replace(/\.partial$/, "");
  const ext = path.extname(lower);
  if (ext === ".rbxl" || ext === ".rbxm") return "binary";
  if (ext === ".rbxlx" || ext === ".rbxmx") return "xml";
  return "unknown";
}

/** True when the file name carries the `.partial` suffix (in-progress artifact). */
export function isPartialName(fileName: string): boolean {
  return fileName.toLowerCase().endsWith(".partial");
}

const BINARY_ARTIFACT_EXTS = [".rbxl", ".rbxm"];
const XML_ARTIFACT_EXTS = [".rbxlx", ".rbxmx"];

/**
 * User fix: the stored artifact name is ALWAYS a final artifact name.
 * Strip a trailing `.partial` staging suffix, keep an already-correct
 * extension for the detected format (`.rbxl` place root stays `.rbxl`,
 * `.rbxm` model stays `.rbxm`, XML analogues likewise), otherwise force
 * the extension from the detected format: binary -> hint (record: place
 * `.rbxl` else model `.rbxm`; default `.rbxm`), XML -> hint (default
 * `.rbxmx`), unknown -> hint else `.rbxm`.
 */
export function storedBasenameFor(fileName: string, format: RetrieveFormat, extensionHint?: string): string {
  const stripped = fileName.replace(/\.partial$/i, "");
  const ext = path.extname(stripped).toLowerCase();
  const hint = typeof extensionHint === "string" && extensionHint.length > 0 ? extensionHint.toLowerCase() : undefined;
  const withExt = (target: string): string =>
    ext === "" ? stripped + target : stripped.slice(0, stripped.length - ext.length) + target;
  if (format === "binary") {
    if (BINARY_ARTIFACT_EXTS.includes(ext)) return stripped;
    return withExt(hint !== undefined && BINARY_ARTIFACT_EXTS.includes(hint) ? hint : ".rbxm");
  }
  if (format === "xml") {
    if (XML_ARTIFACT_EXTS.includes(ext)) return stripped;
    return withExt(hint !== undefined && XML_ARTIFACT_EXTS.includes(hint) ? hint : ".rbxmx");
  }
  if (BINARY_ARTIFACT_EXTS.includes(ext) || XML_ARTIFACT_EXTS.includes(ext)) return stripped;
  return withExt(hint !== undefined && (BINARY_ARTIFACT_EXTS.includes(hint) || XML_ARTIFACT_EXTS.includes(hint)) ? hint : ".rbxm");
}

/** Content sniff for names whose extension does not classify the format. Reads at most one small chunk. */
async function sniffFormat(deps: RetrieveFsDeps, filePath: string): Promise<RetrieveFormat> {
  try {
    const stream = deps.createReadStream(filePath, { highWaterMark: 64 });
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) continue;
      if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from("<roblox!", "latin1"))) return "binary";
      const text = buf.toString("latin1").replace(/^\uFEFF/, "").trimStart();
      if (text.startsWith("<roblox")) return "xml";
      return "unknown";
    }
  } catch {
    return "unknown";
  }
  return "unknown";
}

/**
 * R5: verify artifact completeness from the final bytes of the stream.
 * `tail` is the end of the file (at least the last 25 bytes for binary).
 */
export function checkArtifactComplete(
  format: RetrieveFormat,
  tail: Buffer,
  partialName: boolean,
): { complete: boolean; reason?: string } {
  if (partialName) return { complete: false, reason: "partial_suffix" };
  if (format === "binary") {
    if (tail.byteLength < END_CHUNK_BYTES) return { complete: false, reason: "missing_end_chunk" };
    const end = tail.subarray(tail.byteLength - END_CHUNK_BYTES);
    // 16-byte chunk header: 4-byte name "END\0", u32 compressed=0,
    // u32 uncompressed=9, 4 reserved zero bytes; then 9-byte "</roblox>" magic.
    const header = end.subarray(0, 16);
    const magic = end.subarray(16);
    const okHeader =
      header[0] === 0x45 && header[1] === 0x4e && header[2] === 0x44 && header[3] === 0x00 &&
      header.readUInt32LE(4) === 0 &&
      header.readUInt32LE(8) === 9 &&
      header[12] === 0 && header[13] === 0 && header[14] === 0 && header[15] === 0;
    const okMagic = magic.equals(Buffer.from(END_MAGIC, "ascii"));
    if (!okHeader || !okMagic) return { complete: false, reason: "malformed_end_chunk" };
    return { complete: true };
  }
  if (format === "xml") {
    const text = tail.toString("latin1").replace(/^\uFEFF/, "").trimEnd();
    if (!text.endsWith(END_MAGIC)) return { complete: false, reason: "missing_xml_close" };
    return { complete: true };
  }
  return { complete: true };
}

function pushTail(tail: Buffer, chunk: Buffer, max: number): Buffer {
  if (chunk.byteLength >= max) return Buffer.from(chunk.subarray(chunk.byteLength - max));
  const combined = Buffer.concat([tail, chunk]);
  return combined.byteLength <= max ? combined : Buffer.from(combined.subarray(combined.byteLength - max));
}

// ---------------------------------------------------------------------------
// LZ4 chunk recompression (fidelity2-lz4-design §4): pre-walk validation,
// then a chunk-aligned copy from the source — the stored copy is only
// replaced (temp + rename, or in-memory pieces) after every chunk has been
// encoded and decode-verified, so a mid-way failure leaves any previously
// stored artifact at the destination intact.
// ---------------------------------------------------------------------------

/** Sequential exact-size reader over a createReadStream async iterable.
 * Exported (visibility-only, A3 §3.1) for the bytecode extractor walker. */
export class SequentialChunkReader {
  private readonly iterator: AsyncIterator<Buffer | string>;
  private buffered: Buffer = Buffer.alloc(0);
  private eof = false;

  constructor(stream: AsyncIterable<Buffer | string>) {
    this.iterator = stream[Symbol.asyncIterator]();
  }

  private async pull(): Promise<boolean> {
    while (!this.eof && this.buffered.length === 0) {
      const { done, value } = await this.iterator.next();
      if (done) {
        this.eof = true;
        return false;
      }
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      if (buf.length > 0) {
        this.buffered = this.buffered.length === 0 ? buf : Buffer.concat([this.buffered, buf]);
        return true;
      }
    }
    return this.buffered.length > 0;
  }

  async readExact(n: number): Promise<Buffer | null> {
    if (n === 0) return Buffer.alloc(0);
    const pieces: Buffer[] = [];
    let need = n;
    while (need > 0) {
      if (this.buffered.length === 0 && !(await this.pull())) return null;
      const take = Math.min(need, this.buffered.length);
      pieces.push(Buffer.from(this.buffered.subarray(0, take)));
      this.buffered = this.buffered.subarray(take);
      need -= take;
    }
    return pieces.length === 1 ? pieces[0]! : Buffer.concat(pieces);
  }

  async skipExact(n: number): Promise<boolean> {
    let need = n;
    while (need > 0) {
      if (this.buffered.length === 0 && !(await this.pull())) return false;
      const take = Math.min(need, this.buffered.length);
      this.buffered = this.buffered.subarray(take);
      need -= take;
    }
    return true;
  }

  async atEof(): Promise<boolean> {
    if (this.buffered.length > 0) return false;
    return !(await this.pull());
  }
}

export interface BinaryChunkHeader {
  name: string;
  nameBytes: Buffer;
  compLen: number;
  uncompLen: number;
  bodyLen: number;
}

export function parseChunkHeader(header: Buffer): BinaryChunkHeader {
  const compLen = header.readUInt32LE(4);
  const uncompLen = header.readUInt32LE(8);
  return {
    name: header.subarray(0, 4).toString("latin1").replace(/\0+$/, ""),
    nameBytes: Buffer.from(header.subarray(0, 4)),
    compLen,
    uncompLen,
    bodyLen: compLen !== 0 ? compLen : uncompLen,
  };
}

function chunkHeaderBytes(nameBytes: Buffer, compLen: number, uncompLen: number): Buffer {
  const header = Buffer.alloc(16);
  nameBytes.copy(header, 0, 0, 4);
  header.writeUInt32LE(compLen >>> 0, 4);
  header.writeUInt32LE(uncompLen >>> 0, 8);
  return header;
}

interface PrewalkResult {
  ok: boolean;
  hasCompressed: boolean;
  sawEnd: boolean;
  /** Non-END chunk count seen before any failure. */
  chunks: number;
}

/**
 * Header-only validation walk (design §4.2 step 1): 32-byte `<roblox!`
 * header, reserved fields zero, every body in-bounds, and a final END
 * chunk ending exactly at EOF. Bodies are skipped, never buffered whole.
 */
async function prewalkBinary(deps: RetrieveFsDeps, filePath: string, fileSize: number): Promise<PrewalkResult> {
  const fail = (hasCompressed: boolean, sawEnd: boolean, chunks: number): PrewalkResult => ({
    ok: false, hasCompressed, sawEnd, chunks,
  });
  try {
    if (fileSize < 32) return fail(false, false, 0);
    const reader = new SequentialChunkReader(deps.createReadStream(filePath, { highWaterMark: RETRIEVE_CHUNK_BYTES }));
    const fileHeader = await reader.readExact(32);
    if (fileHeader === null || fileHeader.subarray(0, 8).toString("latin1") !== "<roblox!") {
      return fail(false, false, 0);
    }
    let pos = 32;
    let sawEnd = false;
    let hasCompressed = false;
    let chunks = 0;
    while (pos < fileSize) {
      const headerBytes = await reader.readExact(16);
      if (headerBytes === null) return fail(hasCompressed, sawEnd, chunks);
      const chunk = parseChunkHeader(headerBytes);
      if (headerBytes.readUInt32LE(12) !== 0) return fail(hasCompressed, sawEnd, chunks);
      if (chunk.compLen !== 0) hasCompressed = true;
      if (pos + 16 + chunk.bodyLen > fileSize) return fail(hasCompressed, sawEnd, chunks);
      if (!(await reader.skipExact(chunk.bodyLen))) return fail(hasCompressed, sawEnd, chunks);
      pos += 16 + chunk.bodyLen;
      if (chunk.name === "END") {
        if (chunk.compLen !== 0) return fail(true, false, chunks); // END is never compressed
        sawEnd = true;
        break;
      }
      chunks++;
    }
    if (!sawEnd || pos !== fileSize) return fail(hasCompressed, sawEnd, chunks);
    if (!(await reader.atEof())) return fail(hasCompressed, sawEnd, chunks);
    return { ok: true, hasCompressed, sawEnd, chunks };
  } catch {
    return fail(false, false, 0);
  }
}

interface CompressedCopyResult {
  size: number;
  sha256: string;
  compression: RetrieveCompressionInfo;
}

/**
 * Chunk-aligned LZ4 copy (design §4.1/§4.2 step 2). Writes to a temp VFS
 * path and renames it into place when the destination supports renameFile;
 * otherwise the compressed output is held in memory (bounded by the
 * maxBytes source cap) and written only after every chunk verifies.
 * Either way a failure during recompression never touches the destination.
 */
async function compressedCopyToVfs(
  deps: RetrieveFsDeps,
  realSource: string,
  sourceSize: number,
  vfsDest: WriteVfsLike,
  storedPath: string,
  maxBytes: number,
): Promise<CompressedCopyResult> {
  const useRename = typeof vfsDest.renameFile === "function";
  const tempPath = `${storedPath}.lz4tmp`;
  const writeTarget = useRename ? tempPath : storedPath;
  const memoryPieces: Buffer[] = [];
  const hash = createHash("sha256");
  let written = 0;
  let firstWrite = true;
  let tail: Buffer = Buffer.alloc(0);
  let cleanupAttempted = false;
  const cleanupTemp = async (): Promise<void> => {
    if (!useRename || cleanupAttempted || typeof vfsDest.delfile !== "function") return;
    cleanupAttempted = true;
    try { await vfsDest.delfile(tempPath); } catch { /* best-effort */ }
  };

  // Batch temp-file writes in ~1 MiB flushes: the VFS validates containment
  // and stats on every append, so one append per chunk piece (thousands of
  // chunks) would dominate the recompression time.
  const pending: Buffer[] = [];
  let pendingBytes = 0;
  const flushPending = async (force: boolean): Promise<void> => {
    if (!useRename || pendingBytes === 0 || (!force && pendingBytes < 1024 * 1024)) return;
    const buf = pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingBytes);
    pending.length = 0;
    pendingBytes = 0;
    try {
      if (firstWrite) {
        firstWrite = false;
        await vfsDest.writeBuffer!(writeTarget, buf);
      } else {
        await vfsDest.appendBuffer!(writeTarget, buf);
      }
    } catch (err) {
      throw new SaveinstanceRetrieveError("io", `storing ${writeTarget} failed: ${errMessage(err)}`, {
        reason: "fs_write_failed",
      });
    }
  };

  const emit = async (piece: Buffer): Promise<void> => {
    if (piece.length === 0) return;
    const next = written + piece.length;
    if (next > maxBytes) {
      throw new SaveinstanceRetrieveError("too_large", `compressed output exceeded maxBytes (${maxBytes})`, {
        details: { limit: maxBytes, actualSize: next },
      });
    }
    hash.update(piece);
    written = next;
    tail = pushTail(tail, piece, END_CHUNK_BYTES);
    if (useRename) {
      pending.push(piece);
      pendingBytes += piece.length;
      await flushPending(false);
    } else {
      memoryPieces.push(Buffer.from(piece));
    }
  };

  let chunks = 0;
  let chunksCompressed = 0;
  let chunksStoredRaw = 0;
  let verifyFailures = 0;
  try {
    const reader = new SequentialChunkReader(
      deps.createReadStream(realSource, { highWaterMark: RETRIEVE_CHUNK_BYTES }),
    );
    const fileHeader = await reader.readExact(32);
    if (fileHeader === null) {
      throw new SaveinstanceRetrieveError("io", "artifact is incomplete (missing file header)", {
        reason: "incomplete_artifact",
      });
    }
    await emit(fileHeader);
    let pos = 32;
    let sawEnd = false;
    while (pos < sourceSize) {
      const headerBytes = await reader.readExact(16);
      if (headerBytes === null) {
        throw new SaveinstanceRetrieveError("io", "artifact is incomplete (truncated chunk header)", {
          reason: "incomplete_artifact",
        });
      }
      const chunk = parseChunkHeader(headerBytes);
      if (pos + 16 + chunk.bodyLen > sourceSize) {
        throw new SaveinstanceRetrieveError("io", "artifact is incomplete (chunk body overruns file)", {
          reason: "incomplete_artifact",
        });
      }
      if (chunk.name === "END") {
        const body = await reader.readExact(chunk.bodyLen);
        if (body === null) {
          throw new SaveinstanceRetrieveError("io", "artifact is incomplete (truncated END chunk)", {
            reason: "incomplete_artifact",
          });
        }
        await emit(headerBytes); // END verbatim: never compressed
        await emit(body);
        pos += 16 + chunk.bodyLen;
        sawEnd = true;
        break;
      }
      chunks++;
      if (chunk.uncompLen === 0) {
        await emit(chunkHeaderBytes(chunk.nameBytes, 0, 0));
        chunksStoredRaw++;
        pos += 16;
        continue;
      }
      const data = await reader.readExact(chunk.uncompLen);
      if (data === null) {
        throw new SaveinstanceRetrieveError("io", "artifact is incomplete (truncated chunk body)", {
          reason: "incomplete_artifact",
        });
      }
      pos += 16 + chunk.uncompLen;
      const comp = lz4BlockEncode(data);
      let storedCompressed = false;
      if (comp.length < data.length && !hasZstdMagic(comp)) {
        try {
          const decoded = lz4BlockDecode(comp, data.length);
          if (decoded.equals(data)) {
            await emit(chunkHeaderBytes(chunk.nameBytes, comp.length, data.length));
            await emit(comp);
            chunksCompressed++;
            storedCompressed = true;
          } else {
            verifyFailures++;
          }
        } catch {
          verifyFailures++;
        }
      }
      if (!storedCompressed) {
        // Incompressible, ZSTD-magic collision, or verify failure: the
        // lossless raw form is always available (design §4.1).
        await emit(chunkHeaderBytes(chunk.nameBytes, 0, data.length));
        await emit(data);
        chunksStoredRaw++;
      }
    }
    if (!sawEnd || pos !== sourceSize || !(await reader.atEof())) {
      throw new SaveinstanceRetrieveError("io", "artifact is incomplete (no final END chunk at EOF)", {
        reason: "incomplete_artifact",
      });
    }
    await flushPending(true);
    // R5 tail check on the compressed stream (END is verbatim, so this is
    // the same final 25 bytes as the uncompressed source).
    const completion = checkArtifactComplete("binary", tail, false);
    if (!completion.complete) {
      throw new SaveinstanceRetrieveError("io", `artifact is incomplete (${completion.reason ?? "unknown"})`, {
        reason: "incomplete_artifact",
      });
    }
  } catch (err) {
    await cleanupTemp();
    if (err instanceof SaveinstanceRetrieveError) throw err;
    throw new SaveinstanceRetrieveError("io", `reading source failed: ${errMessage(err)}`, {
      reason: "fs_read_failed",
    });
  }

  if (useRename) {
    if (typeof vfsDest.statFile === "function") {
      let storedSt: { size: number; isFile: boolean } | null = null;
      try {
        storedSt = await vfsDest.statFile(tempPath);
      } catch {
        storedSt = null;
      }
      if (storedSt === null || !storedSt.isFile || storedSt.size !== written) {
        await cleanupTemp();
        throw new SaveinstanceRetrieveError(
          "io",
          `stored file size mismatch: expected ${written}, got ${storedSt === null ? "missing" : storedSt.size}`,
          { reason: "stored_size_mismatch", details: { sourceSize, storedSize: storedSt?.size ?? null } },
        );
      }
    }
    try {
      await vfsDest.renameFile!(tempPath, storedPath);
    } catch (err) {
      await cleanupTemp();
      throw new SaveinstanceRetrieveError("io", `storing ${storedPath} failed: ${errMessage(err)}`, {
        reason: "fs_write_failed",
      });
    }
  } else {
    // In-memory path: every chunk verified above, so only the final write
    // touches the destination.
    try {
      let firstPiece = true;
      for (const piece of memoryPieces) {
        if (firstPiece) {
          firstPiece = false;
          await vfsDest.writeBuffer!(storedPath, piece);
        } else {
          await vfsDest.appendBuffer!(storedPath, piece);
        }
      }
      if (firstPiece) await vfsDest.writeBuffer!(storedPath, Buffer.alloc(0));
    } catch (err) {
      throw new SaveinstanceRetrieveError("io", `storing ${storedPath} failed: ${errMessage(err)}`, {
        reason: "fs_write_failed",
      });
    }
    if (typeof vfsDest.statFile === "function") {
      let storedSt: { size: number; isFile: boolean } | null = null;
      try {
        storedSt = await vfsDest.statFile(storedPath);
      } catch {
        storedSt = null;
      }
      if (storedSt === null || !storedSt.isFile || storedSt.size !== written) {
        throw new SaveinstanceRetrieveError(
          "io",
          `stored file size mismatch: expected ${written}, got ${storedSt === null ? "missing" : storedSt.size}`,
          { reason: "stored_size_mismatch", details: { sourceSize, storedSize: storedSt?.size ?? null } },
        );
      }
    }
  }

  return {
    size: written,
    sha256: hash.digest("hex"),
    compression: compressionInfo("lz4", sourceSize, written, {
      chunks,
      chunksCompressed,
      chunksStoredRaw,
      chunksUncompressedFallback: chunksStoredRaw,
      verifyFailures,
    }),
  };
}

/**
 * Stream a located export into the VFS under exports/[<placeId>/]<basename>.
 * The source file is only read (never modified, moved or deleted). `size` and
 * `sha256` describe the stored bytes exactly.
 */
export async function retrieveSaveinstanceExport(
  loc: { path: string; size?: number },
  opts: RetrieveSaveinstanceOptions,
): Promise<RetrieveResult> {
  if (typeof loc !== "object" || loc === null || typeof loc.path !== "string" || loc.path.length === 0) {
    throw new SaveinstanceRetrieveError("invalid_arg", "loc must be an object with a non-empty path");
  }
  if (typeof opts !== "object" || opts === null) {
    throw new SaveinstanceRetrieveError("invalid_arg", "retrieve options must be an object");
  }
  const vfsDest = opts.vfsDest;
  if (
    typeof vfsDest !== "object" || vfsDest === null ||
    typeof vfsDest.writeBuffer !== "function" || typeof vfsDest.appendBuffer !== "function"
  ) {
    throw new SaveinstanceRetrieveError("invalid_arg", "vfsDest must provide writeBuffer(path, buffer) and appendBuffer(path, buffer)");
  }
  let maxBytes = DEFAULT_RETRIEVE_MAX_BYTES;
  if (opts.maxBytes !== undefined) {
    if (typeof opts.maxBytes !== "number" || !Number.isFinite(opts.maxBytes) || !Number.isInteger(opts.maxBytes) || opts.maxBytes <= 0) {
      throw new SaveinstanceRetrieveError("invalid_arg", "maxBytes must be a positive integer");
    }
    maxBytes = opts.maxBytes;
  }
  let placeId: string | undefined;
  if (opts.placeId !== undefined) {
    if (typeof opts.placeId !== "string" || !PLACE_ID_RE.test(opts.placeId)) {
      throw new SaveinstanceRetrieveError("invalid_arg", `placeId must match ${PLACE_ID_RE.source}`);
    }
    placeId = opts.placeId;
  }
  const destDir = opts.destDir === undefined ? "exports" : opts.destDir;
  if (typeof destDir !== "string" || destDir.length === 0) {
    throw new SaveinstanceRetrieveError("invalid_arg", "destDir must be a non-empty string when provided");
  }
  if (opts.allowPartial !== undefined && typeof opts.allowPartial !== "boolean") {
    throw new SaveinstanceRetrieveError("invalid_arg", "allowPartial must be a boolean when provided");
  }
  const allowPartial = opts.allowPartial === true;
  if (opts.compression !== undefined && opts.compression !== "none" && opts.compression !== "lz4") {
    throw new SaveinstanceRetrieveError("invalid_arg", 'compression must be "none" or "lz4" when provided');
  }
  const compression = opts.compression ?? "none";
  const deps: RetrieveFsDeps = {
    stat: opts.fsDeps?.stat ?? defaultRetrieveDeps.stat,
    createReadStream: opts.fsDeps?.createReadStream ?? defaultRetrieveDeps.createReadStream,
    realpath: opts.fsDeps?.realpath ?? defaultRetrieveDeps.realpath,
  };

  let realSource: string;
  try {
    realSource = await deps.realpath(loc.path);
  } catch (err) {
    throw new SaveinstanceRetrieveError("not_found", `source file not accessible: ${errMessage(err)}`);
  }
  if (opts.allowedDirs !== undefined) {
    if (!Array.isArray(opts.allowedDirs)) {
      throw new SaveinstanceRetrieveError("invalid_arg", "allowedDirs must be an array when provided");
    }
    let contained = false;
    for (const d of opts.allowedDirs) {
      if (typeof d !== "string" || d.length === 0) continue;
      try {
        const realAllowed = await deps.realpath(d);
        if (isInside(realSource, realAllowed)) {
          contained = true;
          break;
        }
      } catch {
        continue;
      }
    }
    if (!contained) {
      throw new SaveinstanceRetrieveError("path_escape", "source realpath is outside the allowedDirs roots");
    }
  }

  let st: SaveinstanceFsStat;
  try {
    st = await deps.stat(realSource);
  } catch (err) {
    throw new SaveinstanceRetrieveError("not_found", `source file not accessible: ${errMessage(err)}`);
  }
  if (!st.isFile()) {
    throw new SaveinstanceRetrieveError("not_found", "source path is not a regular file");
  }
  if (st.size > maxBytes) {
    throw new SaveinstanceRetrieveError("too_large", `source is ${st.size} bytes, exceeding maxBytes (${maxBytes})`, {
      details: { limit: maxBytes, actualSize: st.size },
    });
  }

  const base = path.basename(realSource);
  if (base.length === 0 || base.includes(":") || /[\u0000-\u001f\u007f]/.test(base)) {
    throw new SaveinstanceRetrieveError("invalid_arg", `unsupported export filename: ${JSON.stringify(base)}`);
  }
  // User fix: stored name is always a final artifact name (never `.partial`).
  // Format from extension first; sniff content when the name does not classify.
  let format = formatForName(base);
  if (format === "unknown") format = await sniffFormat(deps, realSource);
  const storedBase = storedBasenameFor(base, format, opts.extensionHint);
  const storedPath = placeId === undefined ? `${destDir}/${storedBase}` : `${destDir}/${placeId}/${storedBase}`;
  const tailLimit = format === "xml" ? XML_TAIL_BYTES : END_CHUNK_BYTES;

  // fidelity2-lz4-design §4.2/§4.3: with compression:"lz4", a complete
  // binary artifact whose chunks are all uncompressed takes the
  // chunk-aligned recompression path; a pre-compressed artifact passes
  // through untouched; partial/incomplete and non-binary artifacts fall
  // through to the existing copy with a skipped/none mode recorded.
  let compressionMode: RetrieveCompressionInfo["mode"] | undefined;
  let compressionChunks = 0;
  if (compression === "lz4") {
    if (format === "binary" && !isPartialName(base)) {
      const prewalk = await prewalkBinary(deps, realSource, st.size);
      if (prewalk.ok && !prewalk.hasCompressed) {
        const compressed = await compressedCopyToVfs(deps, realSource, st.size, vfsDest, storedPath, maxBytes);
        const result: RetrieveResult = {
          storedPath,
          artifactPath: storedPath,
          sourcePath: realSource,
          size: compressed.size,
          sha256: compressed.sha256,
          format,
          complete: true,
          correlation: opts.correlation ?? "explicit-path",
          compression: compressed.compression,
        };
        if (opts.exportId !== undefined) result.exportId = opts.exportId;
        return result;
      }
      compressionChunks = prewalk.chunks;
      compressionMode = prewalk.hasCompressed ? "passthrough_precompressed" : "skipped_partial";
    } else {
      compressionMode = format === "binary" ? "skipped_partial" : "none";
    }
  }

  const hash = createHash("sha256");
  let written = 0;
  let tail: Buffer = Buffer.alloc(0);
  let first = true;
  let streamErrored = false;
  let cleanupAttempted = false;
  const cleanup = async (): Promise<void> => {
    if (cleanupAttempted || typeof vfsDest.delfile !== "function") return;
    cleanupAttempted = true;
    try { await vfsDest.delfile(storedPath); } catch { /* best-effort */ }
  };

  try {
    const stream = deps.createReadStream(realSource, { highWaterMark: RETRIEVE_CHUNK_BYTES });
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.byteLength === 0) continue;
      const next = written + buf.byteLength;
      if (next > maxBytes) {
        await cleanup();
        throw new SaveinstanceRetrieveError("too_large", `source exceeded maxBytes (${maxBytes}) while streaming`, {
          details: { limit: maxBytes, actualSize: next },
        });
      }
      try {
        if (first) {
          first = false;
          await vfsDest.writeBuffer!(storedPath, buf);
        } else {
          await vfsDest.appendBuffer!(storedPath, buf);
        }
      } catch (err) {
        await cleanup();
        throw new SaveinstanceRetrieveError("io", `storing ${storedPath} failed: ${errMessage(err)}`, {
          reason: "fs_write_failed",
        });
      }
      hash.update(buf);
      written = next;
      tail = pushTail(tail, buf, tailLimit);
    }
  } catch (err) {
    if (err instanceof SaveinstanceRetrieveError) throw err;
    streamErrored = true;
    await cleanup();
    throw new SaveinstanceRetrieveError("io", `reading source failed: ${errMessage(err)}`, { reason: "fs_read_failed" });
  }
  if (streamErrored) throw new SaveinstanceRetrieveError("io", "reading source failed");
  if (first) {
    // Empty source file: still create the destination file.
    try {
      await vfsDest.writeBuffer!(storedPath, Buffer.alloc(0));
    } catch (err) {
      throw new SaveinstanceRetrieveError("io", `storing ${storedPath} failed: ${errMessage(err)}`, {
        reason: "fs_write_failed",
      });
    }
  }

  // R3: stored size must equal source size (and streamed byte count).
  if (written !== st.size) {
    await cleanup();
    throw new SaveinstanceRetrieveError("io", `source size changed during retrieve (stat ${st.size} -> read ${written})`, {
      reason: "stored_size_mismatch",
      details: { sourceSize: st.size, storedSize: written },
    });
  }
  if (typeof vfsDest.statFile === "function") {
    let storedSt: { size: number; isFile: boolean } | null = null;
    try {
      storedSt = await vfsDest.statFile(storedPath);
    } catch {
      storedSt = null;
    }
    if (storedSt === null || !storedSt.isFile || storedSt.size !== st.size) {
      await cleanup();
      throw new SaveinstanceRetrieveError(
        "io",
        `stored file size mismatch: expected ${st.size}, got ${storedSt === null ? "missing" : storedSt.size}`,
        { reason: "stored_size_mismatch", details: { sourceSize: st.size, storedSize: storedSt?.size ?? null } },
      );
    }
  }

  // R5: completeness validation (partial suffix / END chunk / closing tag).
  const completion = checkArtifactComplete(format, tail, isPartialName(base));
  if (!completion.complete && !allowPartial) {
    await cleanup();
    throw new SaveinstanceRetrieveError(
      "io",
      `artifact is incomplete (${completion.reason ?? "unknown"}); pass allowPartial:true to store it anyway`,
      { reason: "incomplete_artifact", details: { format, check: completion.reason ?? "unknown" } },
    );
  }

  const sha256 = hash.digest("hex");
  const result: RetrieveResult = {
    storedPath,
    artifactPath: storedPath,
    sourcePath: realSource,
    size: written,
    sha256,
    format,
    complete: completion.complete,
    correlation: opts.correlation ?? "explicit-path",
    compression: compressionInfo(compressionMode ?? "none", st.size, written, {
      chunks: compressionChunks,
      chunksStoredRaw: compressionChunks,
    }),
  };
  if (opts.exportId !== undefined) result.exportId = opts.exportId;
  return result;
}
