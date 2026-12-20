// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Sandboxed virtual filesystem backing the tier-B executor filesystem
 * polyfills (readfile/writefile/appendfile/listfiles/isfile/isfolder/
 * makefolder/delfolder/delfile). Every path is a POSIX-style
 * path relative to a single sandbox root — nothing outside the root is ever
 * read, written or deleted through this handler.
 *
 * Error model (mirrors the typed-error style of src/host/windows.ts):
 * every failure is a VfsError with a stable machine-readable `code`:
 *  - "invalid_path": non-string/empty path (except listfiles root ""),
 *    absolute path (leading / or \, drive letter C:, UNC \\host),
 *    null/control bytes, ':' in a segment (drive/ADS tricks), overlong path.
 *  - "traversal": ".." escaping the root, or a symlink (on the target or any
 *    existing ancestor) whose realpath leaves the root.
 *  - "not_found": target (or listfiles dir) does not exist.
 *  - "too_large": contents (or readfile result) exceed maxFileBytes.
 *  - "is_dir" / "not_dir": file-vs-folder type mismatch for the operation.
 *  - "io": any other underlying fs failure.
 * isfile/isfolder never throw for a *missing* path (they return false);
 * they throw only on an invalid/escaping path or a genuine io error.
 *
 * Semantics choices where executor behaviour is loose:
 *  - writefile/appendfile create missing parent folders inside the sandbox.
 *  - makefolder creates nested folders and is idempotent for an existing
 *    folder (mkdir -p semantics).
 *  - listfiles("") lists the sandbox root; listing is recursive, returns
 *    sorted POSIX relative paths (files and folders), truncates at
 *    maxListEntries, and throws not_found for a missing dir / not_dir for a
 *    file. Symlinks escaping the root are skipped (never followed/listed);
 *    symlinked folders inside the root are listed but not descended into
 *    (cycle safety).
 *  - delfolder is recursive by default (executor-api.json: "Recursive
 *    folder delete per rbx.lol wording"); pass { recursive: false } to only
 *    remove an empty folder. delfolder/delfile on a symlink removes the
 *    link itself, never its target. The sandbox root itself cannot be
 *    deleted (empty/"."/"/" paths are invalid for delfolder).
 *  - Size caps are checked before writing (byte length of the string; for
 *    append, existing size + new bytes) and again after (stat); a post-check
 *    breach rolls back best-effort (unlink for writefile, truncate to the
 *    prior size for appendfile).
 *
 * Concurrency note: containment is verified against the nearest existing
 * ancestor at call time; a hostile actor swapping a symlink between the
 * check and the fs call (TOCTOU) is out of scope for this local handler.
 *
 * Only node:fs/promises + node:path are used; no dependencies.
 */
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, truncate, unlink, writeFile, appendFile } from "node:fs/promises";
import * as path from "node:path";

export type VfsErrorCode =
  | "invalid_path"
  | "traversal"
  | "not_found"
  | "too_large"
  | "is_dir"
  | "not_dir"
  | "io";

/** Typed error with a stable machine-readable `code` (cf. HostError). */
export class VfsError extends Error {
  readonly code: VfsErrorCode;
  readonly details?: unknown;
  constructor(code: VfsErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "VfsError";
    this.code = code;
    this.details = details;
  }
}

export function isVfsError(err: unknown): err is VfsError {
  return err instanceof VfsError;
}

export interface VirtualFSOptions {
  /** Per-file byte cap for write/append/read. Default 10 MiB. */
  maxFileBytes?: number;
  /** Cap on listfiles entries returned. Default 1000. */
  maxListEntries?: number;
  /** Cap on path length (characters, as supplied). Default 1024. */
  maxPathLen?: number;
}

export interface DeleteFolderOptions {
  /** Recursive delete (default true, executor semantics). False = empty only. */
  recursive?: boolean;
}

export const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_LIST_ENTRIES = 1000;
export const DEFAULT_MAX_PATH_LEN = 1024;

function requirePositiveInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new VfsError("invalid_path", `${name} must be a positive integer`);
  }
  return value;
}

function errno(err: unknown): string {
  return err instanceof Error && "code" in err ? String((err as NodeJS.ErrnoException).code ?? "") : "";
}

function mapFsError(err: unknown, what: string): VfsError {
  if (err instanceof VfsError) return err;
  const code = errno(err);
  const detail = err instanceof Error ? err.message : String(err);
  if (code === "ENOENT") return new VfsError("not_found", `${what}: not found (${detail})`, err);
  if (code === "ENOTDIR") return new VfsError("not_dir", `${what}: not a directory (${detail})`, err);
  if (code === "EISDIR") return new VfsError("is_dir", `${what}: is a directory (${detail})`, err);
  if (code === "ENAMETOOLONG") return new VfsError("invalid_path", `${what}: path too long (${detail})`, err);
  return new VfsError("io", `${what}: ${detail}`, err);
}

/** True when `child` equals `root` or sits beneath it (sep-aware). */
function isInside(child: string, root: string): boolean {
  const rel = path.relative(root, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

export class VirtualFS {
  /** Sandbox root as supplied, resolved to an absolute lexical path. */
  readonly rootDir: string;
  readonly maxFileBytes: number;
  readonly maxListEntries: number;
  readonly maxPathLen: number;
  private realRootPromise: Promise<string> | null = null;

  constructor(rootDir: string, opts: VirtualFSOptions = {}) {
    if (typeof rootDir !== "string" || rootDir.length === 0 || rootDir.includes("\0")) {
      throw new VfsError("invalid_path", "rootDir must be a non-empty string without null bytes");
    }
    this.rootDir = path.resolve(rootDir);
    this.maxFileBytes = requirePositiveInt(opts.maxFileBytes, DEFAULT_MAX_FILE_BYTES, "maxFileBytes");
    this.maxListEntries = requirePositiveInt(opts.maxListEntries, DEFAULT_MAX_LIST_ENTRIES, "maxListEntries");
    this.maxPathLen = requirePositiveInt(opts.maxPathLen, DEFAULT_MAX_PATH_LEN, "maxPathLen");
  }

  /** Create the root if needed and resolve its realpath (cached, lazy). */
  private async ensureRoot(): Promise<string> {
    if (!this.realRootPromise) {
      this.realRootPromise = (async (): Promise<string> => {
        try {
          await mkdir(this.rootDir, { recursive: true });
          return await realpath(this.rootDir);
        } catch (err) {
          this.realRootPromise = null;
          throw mapFsError(err, "sandbox root");
        }
      })();
    }
    return this.realRootPromise;
  }

  /**
   * Normalize a caller path to a POSIX-style relative path ("" = root).
   * Throws invalid_path / traversal. Purely lexical — symlink containment
   * is checked separately in resolveTarget().
   */
  private normalize(input: unknown, allowEmpty: boolean, op: string): string {
    if (typeof input !== "string") {
      throw new VfsError("invalid_path", `${op}: path must be a string`);
    }
    if (input.includes("\0")) {
      throw new VfsError("invalid_path", `${op}: path contains a null byte`);
    }
    if (/[\u0001-\u001f\u007f]/.test(input)) {
      throw new VfsError("invalid_path", `${op}: path contains control characters`);
    }
    if (input.length > this.maxPathLen) {
      throw new VfsError("invalid_path", `${op}: path exceeds maxPathLen (${this.maxPathLen})`);
    }
    if (input.length === 0) {
      if (allowEmpty) return "";
      throw new VfsError("invalid_path", `${op}: path must not be empty`);
    }
    // Absolute forms: POSIX root, Windows root-relative, drive letter, UNC.
    if (
      input.startsWith("/") ||
      input.startsWith("\\") ||
      /^[a-zA-Z]:/.test(input) ||
      input.startsWith("\\\\")
    ) {
      throw new VfsError("invalid_path", `${op}: absolute paths are not allowed: ${JSON.stringify(input)}`);
    }
    const segments = input.replace(/\\/g, "/").split("/");
    const stack: string[] = [];
    for (const seg of segments) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") {
        if (stack.length === 0) {
          throw new VfsError("traversal", `${op}: path escapes the sandbox: ${JSON.stringify(input)}`);
        }
        stack.pop();
        continue;
      }
      if (seg.includes(":")) {
        throw new VfsError("invalid_path", `${op}: ':' is not allowed in a path segment: ${JSON.stringify(seg)}`);
      }
      stack.push(seg);
    }
    const rel = stack.join("/");
    if (rel === "" && !allowEmpty) {
      throw new VfsError("invalid_path", `${op}: path must not be empty`);
    }
    return rel;
  }

  /**
   * Lexical target + symlink containment: walk up from the target to the
   * nearest existing ancestor (root always exists after ensureRoot),
   * realpath it, and require it to stay inside the real root. A symlink
   * inside the root pointing outside therefore rejects every path through
   * it, whether or not the final component exists yet.
   */
  private async resolveTarget(rel: string, op: string): Promise<string> {
    const realRoot = await this.ensureRoot();
    const target = rel === "" ? this.rootDir : path.join(this.rootDir, ...rel.split("/"));
    if (!isInside(target, this.rootDir)) {
      throw new VfsError("traversal", `${op}: path escapes the sandbox: ${JSON.stringify(rel)}`);
    }
    let ancestor = target;
    for (;;) {
      let real: string;
      try {
        real = await realpath(ancestor);
      } catch (err) {
        if (errno(err) === "ENOENT" || errno(err) === "ENOTDIR") {
          if (ancestor === this.rootDir) {
            // Root vanished between mkdir and realpath; treat as io.
            throw mapFsError(err, op);
          }
          ancestor = path.dirname(ancestor);
          continue;
        }
        throw mapFsError(err, op);
      }
      if (!isInside(real, realRoot)) {
        throw new VfsError(
          "traversal",
          `${op}: symlink on the path escapes the sandbox: ${JSON.stringify(rel)}`,
        );
      }
      return target;
    }
  }

  private async statOrNull(abs: string, op: string): Promise<{ isFile: boolean; isDirectory: boolean; size: number } | null> {
    try {
      const s = await stat(abs);
      return { isFile: s.isFile(), isDirectory: s.isDirectory(), size: s.size };
    } catch (err) {
      if (errno(err) === "ENOENT" || errno(err) === "ENOTDIR") return null;
      throw mapFsError(err, op);
    }
  }

  private requireContents(contents: unknown, op: string): string {
    if (typeof contents !== "string") {
      throw new VfsError("invalid_path", `${op}: contents must be a string`);
    }
    const bytes = Buffer.byteLength(contents, "utf8");
    if (bytes > this.maxFileBytes) {
      throw new VfsError("too_large", `${op}: contents are ${bytes} bytes, exceeding maxFileBytes (${this.maxFileBytes})`);
    }
    return contents;
  }

  private requireBuffer(contents: unknown, op: string): Buffer {
    if (!Buffer.isBuffer(contents)) {
      throw new VfsError("invalid_path", `${op}: contents must be a Buffer`);
    }
    if (contents.byteLength > this.maxFileBytes) {
      throw new VfsError("too_large", `${op}: contents are ${contents.byteLength} bytes, exceeding maxFileBytes (${this.maxFileBytes})`);
    }
    return contents;
  }

  /** Create parent folders of `abs` inside the sandbox, then re-verify containment. */
  private async ensureParents(abs: string, rel: string, op: string): Promise<void> {
    const parent = path.dirname(abs);
    const parentRel = parent === this.rootDir ? "" : path.relative(this.rootDir, parent).split(path.sep).join("/");
    try {
      await mkdir(parent, { recursive: true });
    } catch (err) {
      throw mapFsError(err, op);
    }
    // Re-check: mkdir created only plain folders, but a symlinked ancestor
    // that pre-existed passes through here only if it stays inside.
    await this.resolveTarget(parentRel === "" ? rel : parentRel, op);
  }

  async readfile(filePath: string): Promise<string> {
    const rel = this.normalize(filePath, false, "readfile");
    const abs = await this.resolveTarget(rel, "readfile");
    const st = await this.statOrNull(abs, "readfile");
    if (!st) throw new VfsError("not_found", `readfile: no such file: ${JSON.stringify(rel)}`);
    if (st.isDirectory) throw new VfsError("is_dir", `readfile: is a directory: ${JSON.stringify(rel)}`);
    if (!st.isFile) throw new VfsError("io", `readfile: not a regular file: ${JSON.stringify(rel)}`);
    if (st.size > this.maxFileBytes) {
      throw new VfsError("too_large", `readfile: file is ${st.size} bytes, exceeding maxFileBytes (${this.maxFileBytes})`);
    }
    try {
      return await readFile(abs, "utf8");
    } catch (err) {
      throw mapFsError(err, "readfile");
    }
  }

  async writefile(filePath: string, contents: string): Promise<void> {
    const rel = this.normalize(filePath, false, "writefile");
    const data = this.requireContents(contents, "writefile");
    const abs = await this.resolveTarget(rel, "writefile");
    const existing = await this.statOrNull(abs, "writefile");
    if (existing?.isDirectory) {
      throw new VfsError("is_dir", `writefile: is a directory: ${JSON.stringify(rel)}`);
    }
    await this.ensureParents(abs, rel, "writefile");
    try {
      await writeFile(abs, data, "utf8");
    } catch (err) {
      throw mapFsError(err, "writefile");
    }
    const after = await this.statOrNull(abs, "writefile");
    if (after && after.size > this.maxFileBytes) {
      try { await unlink(abs); } catch { /* best-effort rollback */ }
      throw new VfsError("too_large", `writefile: written file exceeds maxFileBytes (${this.maxFileBytes})`);
    }
  }

  async appendfile(filePath: string, contents: string): Promise<void> {
    const rel = this.normalize(filePath, false, "appendfile");
    const data = this.requireContents(contents, "appendfile");
    const abs = await this.resolveTarget(rel, "appendfile");
    const existing = await this.statOrNull(abs, "appendfile");
    if (existing?.isDirectory) {
      throw new VfsError("is_dir", `appendfile: is a directory: ${JSON.stringify(rel)}`);
    }
    const priorSize = existing?.isFile ? existing.size : 0;
    if (priorSize + Buffer.byteLength(data, "utf8") > this.maxFileBytes) {
      throw new VfsError(
        "too_large",
        `appendfile: result would exceed maxFileBytes (${this.maxFileBytes})`,
      );
    }
    await this.ensureParents(abs, rel, "appendfile");
    try {
      await appendFile(abs, data, "utf8");
    } catch (err) {
      throw mapFsError(err, "appendfile");
    }
    const after = await this.statOrNull(abs, "appendfile");
    if (after && after.size > this.maxFileBytes) {
      try { await truncate(abs, priorSize); } catch { /* best-effort rollback */ }
      throw new VfsError("too_large", `appendfile: resulting file exceeds maxFileBytes (${this.maxFileBytes})`);
    }
  }

  /**
   * Binary-safe write (design §6 R1): stores the exact Buffer bytes with no
   * encoding parameter (writefile stays for text callers). Same containment,
   * parent-creation and maxFileBytes rollback rules as writefile.
   */
  async writeBuffer(filePath: string, contents: Buffer): Promise<void> {
    const rel = this.normalize(filePath, false, "writeBuffer");
    const data = this.requireBuffer(contents, "writeBuffer");
    const abs = await this.resolveTarget(rel, "writeBuffer");
    const existing = await this.statOrNull(abs, "writeBuffer");
    if (existing?.isDirectory) {
      throw new VfsError("is_dir", `writeBuffer: is a directory: ${JSON.stringify(rel)}`);
    }
    await this.ensureParents(abs, rel, "writeBuffer");
    try {
      await writeFile(abs, data);
    } catch (err) {
      throw mapFsError(err, "writeBuffer");
    }
    const after = await this.statOrNull(abs, "writeBuffer");
    if (after && after.size > this.maxFileBytes) {
      try { await unlink(abs); } catch { /* best-effort rollback */ }
      throw new VfsError("too_large", `writeBuffer: written file exceeds maxFileBytes (${this.maxFileBytes})`);
    }
  }

  /** Binary-safe append (design §6 R1): appends the exact Buffer bytes, no encoding parameter. */
  async appendBuffer(filePath: string, contents: Buffer): Promise<void> {
    const rel = this.normalize(filePath, false, "appendBuffer");
    const data = this.requireBuffer(contents, "appendBuffer");
    const abs = await this.resolveTarget(rel, "appendBuffer");
    const existing = await this.statOrNull(abs, "appendBuffer");
    if (existing?.isDirectory) {
      throw new VfsError("is_dir", `appendBuffer: is a directory: ${JSON.stringify(rel)}`);
    }
    const priorSize = existing?.isFile ? existing.size : 0;
    if (priorSize + data.byteLength > this.maxFileBytes) {
      throw new VfsError(
        "too_large",
        `appendBuffer: result would exceed maxFileBytes (${this.maxFileBytes})`,
      );
    }
    await this.ensureParents(abs, rel, "appendBuffer");
    try {
      await appendFile(abs, data);
    } catch (err) {
      throw mapFsError(err, "appendBuffer");
    }
    const after = await this.statOrNull(abs, "appendBuffer");
    if (after && after.size > this.maxFileBytes) {
      try { await truncate(abs, priorSize); } catch { /* best-effort rollback */ }
      throw new VfsError("too_large", `appendBuffer: resulting file exceeds maxFileBytes (${this.maxFileBytes})`);
    }
  }

  /**
   * Stat a path inside the sandbox (design §6 R2/R3 post-write size check).
   * Returns null when the path does not exist; throws on invalid/escaping paths.
   */
  async statFile(filePath: string): Promise<{ size: number; isFile: boolean } | null> {
    const rel = this.normalize(filePath, false, "statFile");
    const abs = await this.resolveTarget(rel, "statFile");
    const st = await this.statOrNull(abs, "statFile");
    if (st === null) return null;
    return { size: st.size, isFile: st.isFile };
  }

  async isfile(filePath: string): Promise<boolean> {
    const rel = this.normalize(filePath, false, "isfile");
    const abs = await this.resolveTarget(rel, "isfile");
    const st = await this.statOrNull(abs, "isfile");
    return st !== null && st.isFile;
  }

  async isfolder(folderPath: string): Promise<boolean> {
    const rel = this.normalize(folderPath, false, "isfolder");
    const abs = await this.resolveTarget(rel, "isfolder");
    const st = await this.statOrNull(abs, "isfolder");
    return st !== null && st.isDirectory;
  }

  async listfiles(folderPath = ""): Promise<string[]> {
    const rel = this.normalize(folderPath, true, "listfiles");
    const abs = await this.resolveTarget(rel, "listfiles");
    const realRoot = await this.ensureRoot();
    const st = await this.statOrNull(abs, "listfiles");
    if (!st) throw new VfsError("not_found", `listfiles: no such folder: ${JSON.stringify(rel)}`);
    if (!st.isDirectory) throw new VfsError("not_dir", `listfiles: not a directory: ${JSON.stringify(rel)}`);

    const out: string[] = [];
    const walk = async (dirAbs: string, dirRel: string): Promise<void> => {
      if (out.length > this.maxListEntries) return;
      let entries;
      try {
        entries = await readdir(dirAbs, { withFileTypes: true });
      } catch (err) {
        throw mapFsError(err, "listfiles");
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of entries) {
        if (out.length > this.maxListEntries) return;
        const childRel = dirRel === "" ? entry.name : `${dirRel}/${entry.name}`;
        const childAbs = path.join(dirAbs, entry.name);
        if (entry.isSymbolicLink()) {
          // List only symlinks whose target stays inside, and never descend.
          let real: string;
          try {
            real = await realpath(childAbs);
          } catch {
            continue; // broken symlink: skip rather than leak/follow
          }
          if (!isInside(real, realRoot)) continue;
          out.push(childRel);
          continue;
        }
        out.push(childRel);
        if (entry.isDirectory()) await walk(childAbs, childRel);
      }
    };
    await walk(abs, rel);
    out.sort();
    return out.slice(0, this.maxListEntries);
  }

  async makefolder(folderPath: string): Promise<void> {
    const rel = this.normalize(folderPath, false, "makefolder");
    const abs = await this.resolveTarget(rel, "makefolder");
    const existing = await this.statOrNull(abs, "makefolder");
    if (existing && !existing.isDirectory) {
      throw new VfsError("not_dir", `makefolder: a file exists at: ${JSON.stringify(rel)}`);
    }
    try {
      await mkdir(abs, { recursive: true });
    } catch (err) {
      throw mapFsError(err, "makefolder");
    }
    await this.resolveTarget(rel, "makefolder");
  }

  async delfile(filePath: string): Promise<void> {
    const rel = this.normalize(filePath, false, "delfile");
    const abs = await this.resolveTarget(rel, "delfile");
    let lst;
    try {
      lst = await lstat(abs);
    } catch (err) {
      if (errno(err) === "ENOENT" || errno(err) === "ENOTDIR") {
        throw new VfsError("not_found", `delfile: no such file: ${JSON.stringify(rel)}`);
      }
      throw mapFsError(err, "delfile");
    }
    if (lst.isDirectory()) {
      throw new VfsError("is_dir", `delfile: is a directory: ${JSON.stringify(rel)}`);
    }
    try {
      // unlink removes a symlink itself, never its (inside-sandbox) target.
      await unlink(abs);
    } catch (err) {
      throw mapFsError(err, "delfile");
    }
  }

  /**
   * Move a file inside the sandbox (used by saveinstance retrieve to swap a
   * fully-written compressed temp artifact into its final stored name).
   * Same containment rules as the other operations; overwrites an existing
   * destination file. The source must be an existing regular file.
   */
  async renameFile(fromPath: string, toPath: string): Promise<void> {
    const fromRel = this.normalize(fromPath, false, "renameFile");
    const toRel = this.normalize(toPath, false, "renameFile");
    const absFrom = await this.resolveTarget(fromRel, "renameFile");
    const absTo = await this.resolveTarget(toRel, "renameFile");
    const src = await this.statOrNull(absFrom, "renameFile");
    if (!src) throw new VfsError("not_found", `renameFile: no such file: ${JSON.stringify(fromRel)}`);
    if (src.isDirectory) throw new VfsError("is_dir", `renameFile: source is a directory: ${JSON.stringify(fromRel)}`);
    const dst = await this.statOrNull(absTo, "renameFile");
    if (dst?.isDirectory) throw new VfsError("is_dir", `renameFile: destination is a directory: ${JSON.stringify(toRel)}`);
    await this.ensureParents(absTo, toRel, "renameFile");
    try {
      await rename(absFrom, absTo);
    } catch (err) {
      throw mapFsError(err, "renameFile");
    }
  }

  async delfolder(folderPath: string, opts: DeleteFolderOptions = {}): Promise<void> {
    const rel = this.normalize(folderPath, false, "delfolder");
    const recursive = opts.recursive !== false;
    const abs = await this.resolveTarget(rel, "delfolder");
    let lst;
    try {
      lst = await lstat(abs);
    } catch (err) {
      if (errno(err) === "ENOENT" || errno(err) === "ENOTDIR") {
        throw new VfsError("not_found", `delfolder: no such folder: ${JSON.stringify(rel)}`);
      }
      throw mapFsError(err, "delfolder");
    }
    try {
      if (lst.isSymbolicLink()) {
        await unlink(abs); // remove the link only, never the target tree
      } else if (!lst.isDirectory()) {
        throw new VfsError("not_dir", `delfolder: not a directory: ${JSON.stringify(rel)}`);
      } else if (recursive) {
        await rm(abs, { recursive: true, force: false });
      } else {
        // Empty-only: rm without recursive fails on a non-empty dir.
        await rm(abs, { recursive: false, force: false });
      }
    } catch (err) {
      if (err instanceof VfsError) throw err;
      throw mapFsError(err, "delfolder");
    }
  }
}
