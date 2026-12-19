// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Autoexec-folder installer for the loader script.
 *
 * Scope and honesty rules
 * -----------------------
 * The research corpus documents executor autoexec folders only as LOGICAL
 * folders, never as filesystem paths:
 *  - `research/mcp-tools.json` (solara-local): `write_file({folder:"autoexec"})`,
 *    `list_files({folder:"workspace|scripts|autoexec"})` - folder names only.
 *  - `research/mcp-tools.json` (frost-local): `Workspace` / `AutoExecute` -
 *    folder names only.
 *  - `research/max-gaps.json` / `max-gaps.md` explicitly record that the MCP
 *    server "never writes into Frost AutoExecute or Solara autoexec folders
 *    (per-executor user approval, out of scope)".
 * No file under `research/` states an on-disk directory for either executor.
 * Therefore this module ships NO guessed paths: `RESEARCHED_AUTOEXEC_TARGETS`
 * is empty, and `detectAutoexecTargets()` returns only what the operator
 * configures through `ROBLOX_MCP_AUTOEXEC_DIRS` (source "env"). When that
 * variable is unset the honest answer is an empty list, not an invented path.
 *
 * Env format (`ROBLOX_MCP_AUTOEXEC_DIRS`, `;` or newline separated; the
 * singular `ROBLOX_MCP_AUTOEXEC_DIR` is accepted too):
 *   solara:C:\path\to\autoexec;frost:C:\path\to\AutoExecute
 *   C:\Users\me\AppData\Local\Solara\autoexec      (executor inferred)
 * `~`, `%VAR%` and `$VAR`/`${VAR}` expand from the injected env + homeDir.
 * An entry whose executor cannot be inferred (no `solara`/`frost` in the text
 * and no prefix) or that is not absolute is IGNORED and reported by
 * `parseAutoexecDirEnv()` - never silently turned into a target.
 *
 * Platform
 * --------
 * win32 only. `detectAutoexecTargets()` throws `AutoexecError` with
 * code "unsupported_platform" on any other platform (there is no verified
 * autoexec layout for darwin/linux, so no best-effort branch is offered).
 *
 * installAutoexec()
 * -----------------
 *  - Refuses unless `confirmed === true` ("confirmation_required"): writing an
 *    autoexec file makes the loader run on every inject, so it is always an
 *    explicit, user-approved action.
 *  - Writes exactly one fixed file name, `roblox-mcp-loader.lua`, inside
 *    `targetDir`; the name is not caller-controlled (no traversal surface).
 *  - `targetDir` must be an absolute path (relative input is rejected).
 *  - An existing different file is moved aside to `<file>.bak-<epochMs>`
 *    (suffix -1, -2, ... on collision) before the new content is written.
 *    Identical content is a no-op (`created: false`).
 *  - Writes go tmp-file + rename (atomic on one volume).
 *  - This module never deletes a user file: it only ever unlinks its own
 *    temp file when a write fails part-way.
 */

import { existsSync as fsExistsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Fixed autoexec file name written by installAutoexec(). */
export const LOADER_FILE_NAME = "roblox-mcp-loader.lua";
/** Primary env var listing autoexec dirs. */
export const AUTOEXEC_DIRS_ENV = "ROBLOX_MCP_AUTOEXEC_DIRS";
/** Singular alias accepted for convenience. */
export const AUTOEXEC_DIR_ENV = "ROBLOX_MCP_AUTOEXEC_DIR";

/**
 * Autoexec targets sourced from `research/`. Empty by design: no research file
 * documents an on-disk autoexec path for Solara or Frost (see module header).
 * Entries here would need a citation before being added.
 */
export const RESEARCHED_AUTOEXEC_TARGETS: ReadonlyArray<{ executor: AutoexecExecutor; dir: string }> = [];

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type AutoexecErrorCode =
  | "unsupported_platform"
  | "confirmation_required"
  | "invalid_target_dir"
  | "invalid_loader_source"
  | "io";

export class AutoexecError extends Error {
  readonly code: AutoexecErrorCode;
  readonly details?: unknown;
  constructor(code: AutoexecErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "AutoexecError";
    this.code = code;
    this.details = details;
  }
}

export function isAutoexecError(err: unknown): err is AutoexecError {
  return err instanceof AutoexecError;
}

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export type AutoexecExecutor = "solara" | "frost";
export type AutoexecTargetSource = "researched" | "env";

export interface AutoexecTarget {
  executor: AutoexecExecutor;
  /** Absolute directory that receives the loader (or would, when missing). */
  dir: string;
  /** Directory currently exists on disk. */
  exists: boolean;
  /** "researched" = sourced from research/, "env" = operator-provided. */
  source: AutoexecTargetSource;
}

export interface DetectAutoexecOptions {
  /** Platform override seam (tests inject "darwin"/"linux"). Default process.platform. */
  platform?: string;
  /** Home directory used to expand "~"; default os.homedir(). */
  homeDir?: string;
  /** Env source; default process.env. Tests inject a fake env. */
  env?: Record<string, string | undefined>;
  /** Existence probe seam; default node:fs existsSync. */
  existsSync?: (p: string) => boolean;
}

export interface ParsedAutoexecDir {
  executor: AutoexecExecutor;
  dir: string;
}

export interface IgnoredAutoexecDir {
  raw: string;
  reason: "empty" | "unrecognized_executor" | "not_absolute";
}

export interface ParsedAutoexecEnv {
  targets: ParsedAutoexecDir[];
  ignored: IgnoredAutoexecDir[];
}

export interface InstallAutoexecOptions {
  /** Absolute target directory (the executor's autoexec folder). */
  targetDir: string;
  /** Must be exactly `true`; anything else refuses the write. */
  confirmed?: boolean;
  /** Loader Lua source to install. */
  loaderSource?: string;
  /** Move a differing existing file to .bak-<ts> first (default true). */
  backupExisting?: boolean;
  /** Clock seam for the backup suffix; default Date.now. */
  now?: () => number;
}

export interface InstallAutoexecResult {
  /** Absolute path of the written loader file. */
  path: string;
  /** Absolute path of the backup, when an existing file was moved aside. */
  backupPath?: string;
  /** UTF-8 byte length of the written content. */
  bytes: number;
  /** True when the file was written (false when content was already identical). */
  created: boolean;
  /** True when a backup was created. */
  backupCreated: boolean;
}

// ---------------------------------------------------------------------------
// Env parsing
// ---------------------------------------------------------------------------

function expandPathVars(raw: string, env: Record<string, string | undefined>, homeDir: string): string {
  let out = raw.trim();
  if (out === "~") return homeDir;
  if (out.startsWith("~/") || out.startsWith("~\\")) out = homeDir + out.slice(1);
  // %VAR% (Windows style; case-insensitive lookup).
  out = out.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (whole, name: string) => {
    const hit = lookupEnv(env, name);
    return hit ?? whole;
  });
  // $VAR / ${VAR} (POSIX style).
  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, braced?: string, bare?: string) => {
    const name = braced ?? bare ?? "";
    const hit = lookupEnv(env, name);
    return hit ?? whole;
  });
  return out;
}

function lookupEnv(env: Record<string, string | undefined>, name: string): string | undefined {
  if (typeof env[name] === "string") return env[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower && typeof env[key] === "string") return env[key];
  }
  return undefined;
}

function inferExecutor(text: string): AutoexecExecutor | null {
  const lower = text.toLowerCase();
  if (lower.includes("solara")) return "solara";
  if (lower.includes("frost") || lower.includes("autoexecute")) return "frost";
  return null;
}

/**
 * Parse the raw `ROBLOX_MCP_AUTOEXEC_DIRS` value into targets + ignored
 * entries. Pure: no fs access, no env read (both injected).
 */
export function parseAutoexecDirEnv(
  raw: string | undefined,
  opts: { homeDir?: string; env?: Record<string, string | undefined> } = {},
): ParsedAutoexecEnv {
  const env = opts.env ?? {};
  const homeDir = opts.homeDir !== undefined && opts.homeDir.length > 0 ? opts.homeDir : os.homedir();
  const targets: ParsedAutoexecDir[] = [];
  const ignored: IgnoredAutoexecDir[] = [];
  if (typeof raw !== "string" || raw.trim().length === 0) return { targets, ignored };

  const seen = new Set<string>();
  for (const piece of raw.split(/[;\r\n]+/)) {
    const entry = piece.trim().replace(/^["']|["']$/g, "");
    if (entry.length === 0) continue;
    let executor: AutoexecExecutor | null = null;
    let rest = entry;
    const prefixed = /^(solara|frost)\s*[:=]\s*(.+)$/i.exec(entry);
    if (prefixed) {
      executor = prefixed[1]!.toLowerCase() as AutoexecExecutor;
      rest = prefixed[2]!.trim();
    }
    const dir = expandPathVars(rest, env, homeDir);
    if (dir.length === 0) {
      ignored.push({ raw: entry, reason: "empty" });
      continue;
    }
    if (executor === null) executor = inferExecutor(dir);
    if (executor === null) {
      ignored.push({ raw: entry, reason: "unrecognized_executor" });
      continue;
    }
    if (!path.isAbsolute(dir)) {
      ignored.push({ raw: entry, reason: "not_absolute" });
      continue;
    }
    const normalized = path.normalize(dir);
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ executor, dir: normalized });
  }
  targets.sort((a, b) => (a.executor < b.executor ? -1 : a.executor > b.executor ? 1 : a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
  return { targets, ignored };
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/**
 * Candidate autoexec directories for this host. win32 only; returns
 * researched targets (currently none - see module header) followed by
 * operator-configured env targets, deduped and sorted.
 */
export function detectAutoexecTargets(opts: DetectAutoexecOptions = {}): AutoexecTarget[] {
  const platform = typeof opts.platform === "string" && opts.platform.length > 0 ? opts.platform : process.platform;
  if (platform !== "win32") {
    throw new AutoexecError(
      "unsupported_platform",
      `unsupported_platform: autoexec detection is win32 only (got "${platform}"); no verified autoexec layout exists for this platform`,
      { platform },
    );
  }
  const env = opts.env ?? (process.env as Record<string, string | undefined>);
  const homeDir = opts.homeDir !== undefined && opts.homeDir.length > 0 ? opts.homeDir : os.homedir();
  const exists = opts.existsSync ?? fsExistsSync;

  const out: AutoexecTarget[] = [];
  const seen = new Set<string>();
  const push = (executor: AutoexecExecutor, dir: string, source: AutoexecTargetSource): void => {
    const key = dir.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ executor, dir, exists: exists(dir), source });
  };

  for (const t of RESEARCHED_AUTOEXEC_TARGETS) push(t.executor, t.dir, "researched");

  const raw = env[AUTOEXEC_DIRS_ENV] ?? env[AUTOEXEC_DIR_ENV];
  const parsed = parseAutoexecDirEnv(raw, { homeDir, env });
  for (const t of parsed.targets) push(t.executor, t.dir, "env");

  out.sort((a, b) => (a.executor < b.executor ? -1 : a.executor > b.executor ? 1 : a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
  return out;
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

/** Build a backup path that does not exist yet: `<file>.bak-<ts>[-n]`. */
async function nextBackupPath(file: string, ts: number): Promise<string> {
  for (let i = 0; i < 1000; i += 1) {
    const candidate = i === 0 ? `${file}.bak-${ts}` : `${file}.bak-${ts}-${i}`;
    try {
      await readFile(candidate);
      continue; // taken
    } catch {
      return candidate;
    }
  }
  throw new AutoexecError("io", `could not find a free backup name for ${file}`, { file, ts });
}

/**
 * Install the loader into `targetDir` as `roblox-mcp-loader.lua`.
 * Requires `confirmed === true`; never deletes user files.
 */
export async function installAutoexec(opts: InstallAutoexecOptions): Promise<InstallAutoexecResult> {
  const o = (opts ?? {}) as InstallAutoexecOptions;
  if (o.confirmed !== true) {
    throw new AutoexecError(
      "confirmation_required",
      "confirmation_required: installAutoexec refuses to write autoexec without confirmed:true (the loader would run on every inject)",
    );
  }
  const rawDir = o.targetDir;
  if (typeof rawDir !== "string" || rawDir.trim().length === 0 || rawDir.includes("\0")) {
    throw new AutoexecError("invalid_target_dir", "invalid_target_dir: targetDir must be a non-empty path string");
  }
  if (!path.isAbsolute(rawDir)) {
    throw new AutoexecError("invalid_target_dir", `invalid_target_dir: targetDir must be absolute (got ${JSON.stringify(rawDir)})`, {
      targetDir: rawDir,
    });
  }
  const source = o.loaderSource;
  if (typeof source !== "string" || source.length === 0) {
    throw new AutoexecError("invalid_loader_source", "invalid_loader_source: loaderSource must be a non-empty string");
  }

  const dir = path.normalize(rawDir);
  const file = path.join(dir, LOADER_FILE_NAME);
  // Containment check: the fixed file name must stay directly inside dir.
  if (path.dirname(file) !== dir) {
    throw new AutoexecError("invalid_target_dir", `invalid_target_dir: refusing to write outside ${dir}`, { targetDir: rawDir });
  }
  const bytes = Buffer.byteLength(source, "utf8");

  try {
    await mkdir(dir, { recursive: true });
  } catch (e) {
    throw new AutoexecError("io", `io: cannot create ${dir}: ${e instanceof Error ? e.message : String(e)}`, { dir });
  }

  let existing: string | null = null;
  try {
    existing = await readFile(file, "utf8");
  } catch {
    existing = null; // missing file is the normal first-install path
  }
  if (existing === source) {
    return { path: file, bytes, created: false, backupCreated: false };
  }

  let backupPath: string | undefined;
  if (existing !== null && o.backupExisting !== false) {
    const ts = Math.max(0, Math.floor((o.now ?? Date.now)()));
    const target = await nextBackupPath(file, ts);
    try {
      await rename(file, target);
    } catch (e) {
      throw new AutoexecError("io", `io: cannot back up ${file}: ${e instanceof Error ? e.message : String(e)}`, { file });
    }
    backupPath = target;
  }

  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(tmp, source, "utf8");
    await rename(tmp, file);
  } catch (e) {
    // Only ever removes our own temp file, never a user file.
    try {
      await unlink(tmp);
    } catch {
      /* best effort */
    }
    throw new AutoexecError("io", `io: cannot write ${file}: ${e instanceof Error ? e.message : String(e)}`, { file });
  }

  const result: InstallAutoexecResult = { path: file, bytes, created: true, backupCreated: backupPath !== undefined };
  if (backupPath !== undefined) result.backupPath = backupPath;
  return result;
}

export default installAutoexec;
