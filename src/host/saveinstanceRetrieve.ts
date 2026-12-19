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
// Research (research/mcp-tools.json) documents the executor-side folder
// NAMES only, never OS install paths:
//   - Frost: Workspace / AutoExecute folders (mcp-tools.json L40, L42, L55, L75)
//   - Solara: workspace | scripts | autoexec folders (mcp-tools.json L89-L111)
// and research/deep-executors.json L3448 notes workspace paths cannot leave
// the workspace folder. This module therefore DERIVES conventional per-user
// locations for those documented folder names:
//   %LOCALAPPDATA%/<Executor>/<folder>, %APPDATA%/<Executor>/<folder>,
//   %USERPROFILE%/Documents/<Executor>/<folder>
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
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";

export const SAVEINSTANCE_DIRS_ENV = "ROBLOX_MCP_SAVEINSTANCE_DIRS";
export const SAVEINSTANCE_EXTENSIONS = [".rbxm", ".rbxmx", ".txt", ".lua", ".json"] as const;
export const DEFAULT_RETRIEVE_MAX_BYTES = 5 * 1024 * 1024;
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

export class SaveinstanceRetrieveError extends Error {
  readonly code: SaveinstanceErrorCode;
  constructor(code: SaveinstanceErrorCode, message: string) {
    super(message);
    this.name = "SaveinstanceRetrieveError";
    this.code = code;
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
  // Folder names documented in research/mcp-tools.json (Frost L40-L75).
  frost: ["Workspace", "workspace", "AutoExecute", "autoexec", "saveinstance"],
  // Folder names documented in research/mcp-tools.json (Solara L89-L111).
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

export interface WriteVfsLike {
  writefile(filePath: string, contents: string): Promise<void>;
}

export interface RetrieveFsDeps {
  stat(filePath: string): Promise<SaveinstanceFsStat>;
  readFile(filePath: string): Promise<Buffer | string>;
  realpath(filePath: string): Promise<string>;
}

export interface RetrieveSaveinstanceOptions {
  /** Byte cap on the source file. Default 5 MiB. */
  maxBytes?: number;
  /** Destination VirtualFS-like sandbox (only writefile is used). */
  vfsDest: WriteVfsLike;
  /** Optional place id namespace under exports/: exports/<placeId>/<basename>. */
  placeId?: string;
  /** Destination folder inside the VFS. Default "exports". */
  destDir?: string;
  /** Optional containment roots: the source realpath must be inside one. */
  allowedDirs?: string[];
  /** Injectable fs functions (tests). Defaults to node:fs/promises. */
  fsDeps?: Partial<RetrieveFsDeps>;
}

export interface RetrieveResult {
  storedPath: string;
  size: number;
  sha256: string;
}

const defaultRetrieveDeps: RetrieveFsDeps = {
  stat: stat as unknown as RetrieveFsDeps["stat"],
  readFile: readFile as unknown as RetrieveFsDeps["readFile"],
  realpath: realpath as unknown as LocateFsDeps["realpath"],
};

/**
 * Copy a located export into the VFS under exports/[<placeId>/]<basename>,
 * reading the source with a size cap. The source file is only read (never
 * modified, moved or deleted). Returns { storedPath, size, sha256 } where size
 * is the source byte length and sha256 is over the source bytes.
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
  if (typeof vfsDest !== "object" || vfsDest === null || typeof vfsDest.writefile !== "function") {
    throw new SaveinstanceRetrieveError("invalid_arg", "vfsDest must provide writefile(path, contents)");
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
  const deps: RetrieveFsDeps = {
    stat: opts.fsDeps?.stat ?? defaultRetrieveDeps.stat,
    readFile: opts.fsDeps?.readFile ?? defaultRetrieveDeps.readFile,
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
    throw new SaveinstanceRetrieveError("too_large", `source is ${st.size} bytes, exceeding maxBytes (${maxBytes})`);
  }

  let raw: Buffer | string;
  try {
    raw = await deps.readFile(realSource);
  } catch (err) {
    throw new SaveinstanceRetrieveError("io", `reading source failed: ${errMessage(err)}`);
  }
  const buf = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
  if (buf.byteLength > maxBytes) {
    throw new SaveinstanceRetrieveError("too_large", `source read ${buf.byteLength} bytes, exceeding maxBytes (${maxBytes})`);
  }
  const text = typeof raw === "string" ? raw : buf.toString("utf8");
  const sha256 = createHash("sha256").update(buf).digest("hex");

  const base = path.basename(realSource);
  if (base.length === 0 || base.includes(":") || /[\u0000-\u001f\u007f]/.test(base)) {
    throw new SaveinstanceRetrieveError("invalid_arg", `unsupported export filename: ${JSON.stringify(base)}`);
  }
  const storedPath = placeId === undefined ? `${destDir}/${base}` : `${destDir}/${placeId}/${base}`;
  try {
    await vfsDest.writefile(storedPath, text);
  } catch (err) {
    throw new SaveinstanceRetrieveError("io", `storing ${storedPath} failed: ${errMessage(err)}`);
  }
  return { storedPath, size: buf.byteLength, sha256 };
}
