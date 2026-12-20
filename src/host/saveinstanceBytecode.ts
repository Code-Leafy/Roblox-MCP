// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Host-side extraction of embedded bytecode from saveinstance artifacts
// (docs/research/saveinstance/bytecode-recovery-design.md §3, A3; the
// `roblox-mcp-bc-b64/v1` block contract is frozen in
// bytecode-storage-design.md §8/§2).
//
// Pure host TS, no client/executor needed: walks an .rbxl/.rbxm binary
// artifact (dual-mode: uncompressed chunks and LZ4-retrieved chunks via
// src/host/lz4Block.ts), reads String `Source` columns on script classes,
// strict-decodes embedded base64 payloads, verifies length + md5 before
// trusting any bytes, and (optionally) writes one `.luac` sidecar per
// unique verified bytecode hash through an injected VFS writer. The
// artifact itself is never modified. Corrupt entries are counted and
// recorded, never emitted and never fatal to the walk.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import { hasZstdMagic, lz4BlockDecode } from "./lz4Block.js";
import {
  SequentialChunkReader,
  SaveinstanceRetrieveError,
  parseChunkHeader,
  type SaveinstanceFsStat,
  type WriteVfsLike,
} from "./saveinstanceRetrieve.js";

export const BYTECODE_FORMAT_MARKER = "roblox-mcp-bc-b64/v1";
/** Default/inline caps mirror retrieve parity (§3.3). */
export const DEFAULT_EXTRACT_MAX_BYTES = 268435456;
export const HARD_EXTRACT_MAX_BYTES = 1073741824;
export const DEFAULT_MAX_EXTRACTIONS = 100000;
export const INLINE_MAX_BYTES = 8 * 1024 * 1024;
export const MAX_DISPLAY_ENTRIES = 1000;

const SCRIPT_CLASSES = new Set(["ModuleScript", "LocalScript"]);
const MAX_PATH_DEPTH = 64;

// ---------------------------------------------------------------------------
// Placeholder parser (pure, unit-testable without files)
// ---------------------------------------------------------------------------

export interface EmbeddedHeader {
  reason?: string;
  className?: string;
  headerPath?: string;
  hashAlg?: string;
  /** Full `b:<hex>` form when present. */
  bytecodeHash?: string;
  /** Bare lowercase hex (33rd md5: without the `b:` prefix). */
  md5?: string;
  byteLen?: number;
}

export type ParsedEmbedded =
  | { kind: "plain"; header: EmbeddedHeader }
  | { kind: "unsupportedVersion"; header: EmbeddedHeader }
  | {
      kind: "embedded";
      header: EmbeddedHeader;
      bytes: Buffer;
      bytecodeBase64: string;
    }
  | { kind: "corrupt"; header: EmbeddedHeader; detail: string };

function parsePlaceholderHeader(lines: string[]): EmbeddedHeader {
  const header: EmbeddedHeader = {};
  for (const raw of lines) {
    const line = raw.trim();
    const reason = line.match(/^saveinstance:\s*source unavailable\s*\(reason=([^)]*)\)/);
    if (reason) header.reason = reason[1]!.trim();
    const cm = line.match(/^class=(\S+)(?:\s+path=(.*))?$/);
    if (cm && header.className === undefined) {
      header.className = cm[1]!.trim();
      const p = (cm[2] ?? "").trim();
      if (p.length > 0) header.headerPath = p;
    }
    const alg = line.match(/^bytecode-hash-alg:\s*(\S+)\s*$/);
    if (alg) header.hashAlg = alg[1]!.trim();
    const hash = line.match(/^bytecode-hash:\s*(\S+)\s*$/);
    if (hash) {
      header.bytecodeHash = hash[1]!.trim();
      header.md5 = header.bytecodeHash.startsWith("b:") ? header.bytecodeHash.slice(2).toLowerCase() : header.bytecodeHash.toLowerCase();
    }
    const len = line.match(/^bytecode-len:\s*(\d+)\s*$/);
    if (len) header.byteLen = Number.parseInt(len[1]!, 10);
  }
  return header;
}

const STRICT_B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Parse one decoded `Source` string per the v1 contract (§8): detect the
 * `bytecode-format:` line, read the header lines, then strict-decode the
 * body (lines after `bytecode-data:` up to the exact `]]` line) and verify
 * decoded length + md5. Any failure is `corrupt` — bytes are never emitted
 * for a failed verification.
 */
export function parseEmbeddedBytecode(source: string): ParsedEmbedded {
  const lines = source.split(/\r\n|\r|\n/);
  let formatIdx = -1;
  let unsupported = false;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.trim().match(/^bytecode-format:\s*(\S+)\s*$/);
    if (!m) continue;
    if (m[1] === BYTECODE_FORMAT_MARKER) formatIdx = i;
    else unsupported = true;
    break;
  }
  const header = parsePlaceholderHeader(lines);
  if (formatIdx < 0) {
    // A marker-looking line for another /vN (or another format) is counted
    // by the caller as unsupportedVersion and treated as plain (§3.2).
    return unsupported ? { kind: "unsupportedVersion", header } : { kind: "plain", header };
  }
  // Header fields must live before the body.
  let dataIdx = -1;
  for (let i = formatIdx + 1; i < lines.length; i++) {
    if (/^\s*bytecode-data:\s*$/.test(lines[i]!)) { dataIdx = i; break; }
  }
  const corrupt = (detail: string): ParsedEmbedded => ({ kind: "corrupt", header, detail });
  if (dataIdx < 0) return corrupt("missing bytecode-data line");
  if (header.hashAlg === undefined || header.hashAlg !== "md5") return corrupt(`unsupported bytecode-hash-alg: ${header.hashAlg ?? "(missing)"}`);
  if (!header.md5 || !/^[0-9a-f]{32}$/.test(header.md5)) return corrupt("missing or malformed bytecode-hash");
  if (header.byteLen === undefined || !Number.isSafeInteger(header.byteLen) || header.byteLen < 0) return corrupt("missing or malformed bytecode-len");
  const bodyLines: string[] = [];
  let sawTerminator = false;
  for (let i = dataIdx + 1; i < lines.length; i++) {
    if (lines[i]!.trim() === "]]") { sawTerminator = true; break; }
    bodyLines.push(lines[i]!.replace(/\s+/g, ""));
  }
  if (!sawTerminator) return corrupt("missing ]] terminator");
  const joined = bodyLines.join("");
  if (joined.length === 0) {
    return header.byteLen === 0 && header.md5 === createHash("md5").update(Buffer.alloc(0)).digest("hex")
      ? { kind: "embedded", header, bytes: Buffer.alloc(0), bytecodeBase64: "" }
      : corrupt("empty bytecode body");
  }
  if (!STRICT_B64.test(joined)) return corrupt("body is not strict standard-alphabet base64");
  let bytes: Buffer;
  try {
    bytes = Buffer.from(joined, "base64");
  } catch {
    return corrupt("base64 decode failed");
  }
  // Canonical re-encode check: padding/bits must be the standard encoding.
  if (bytes.toString("base64") !== joined) return corrupt("base64 body is not canonical standard encoding");
  if (bytes.length !== header.byteLen) return corrupt(`length mismatch: decoded ${bytes.length}, header ${header.byteLen}`);
  const actual = createHash("md5").update(bytes).digest("hex");
  if (actual !== header.md5) return corrupt(`md5 mismatch: decoded ${actual}, header ${header.md5}`);
  return { kind: "embedded", header, bytes, bytecodeBase64: joined };
}

// ---------------------------------------------------------------------------
// RBXL walk
// ---------------------------------------------------------------------------

export interface ExtractFsDeps {
  stat(filePath: string): Promise<SaveinstanceFsStat>;
  createReadStream(filePath: string, opts?: { highWaterMark?: number }): AsyncIterable<Buffer | string>;
  realpath(filePath: string): Promise<string>;
}

export interface ExtractSaveinstanceBytecodeInput {
  /** Absolute host path of the artifact to read (never modified). */
  filePath: string;
  /** Byte cap on the source file. Default 256 MiB, hard 1 GiB. */
  maxBytes?: number;
  /** Hard stop on verified uniques. Default 100000. */
  maxExtractions?: number;
  /** Accept a truncated artifact (result `complete:false`). Default false. */
  allowPartial?: boolean;
  /** Substring filter on reconstructed/header instance path. */
  pathFilter?: string;
  /** Exact bytecode hash filter: `"b:<hex>"` (bare hex also accepted). */
  bytecodeHash?: string;
  /** Write `.luac` sidecars through `writeSidecar`. Default true when a writer is given. */
  writeSidecars?: boolean;
  /** Injected sidecar writer (tools layer: exports VFS `writeBuffer`). */
  writeSidecar?: (sidecarPath: string, bytes: Buffer) => Promise<void>;
  /** Injectable fs functions (tests). */
  fsDeps?: Partial<ExtractFsDeps>;
  /** `"inline"` returns verified bytes (only when total <= 8 MiB, else too_large). */
  returnBytes?: "none" | "inline";
}

export interface BytecodeEntry {
  path: string;
  className: string;
  instanceRef: number;
  reason?: string;
  bytecodeHash: string;
  /** Bare md5 hex (alias of the `b:` hash payload). */
  md5: string;
  bytecodeLen: number;
  /** Alias of bytecodeLen. */
  byteLen: number;
  bytecodeSha256: string;
  sidecarPath?: string;
  /** Present when bytes are returned inline (or the total fits the 8 MiB cap). */
  bytecodeBase64?: string;
}

export interface BytecodeExtractSummary {
  sourcesScanned: number;
  /** Alias: instances scanned for Source values. */
  instancesScanned: number;
  placeholdersSeen: number;
  /** Alias of placeholdersSeen. */
  placeholders: number;
  plainPlaceholders: number;
  embeddedFound: number;
  /** Alias of embeddedFound. */
  embedded: number;
  extracted: number;
  uniqueBytecode: number;
  /** Alias of uniqueBytecode (deduped uniques). */
  dedupedUniques: number;
  duplicateInstances: number;
  unsupportedVersion: number;
  /** Paths whose embedded payload failed verification (bytes never emitted). */
  verifyFailed: string[];
  /** Alias count of verifyFailed. */
  corrupt: number;
  unsupportedZstdChunks: number;
  pathMismatch: number;
}

export interface BytecodeExtractResult {
  ok: true;
  sourcePath: string;
  size: number;
  /** sha256 over the SOURCE (physical file) bytes. */
  sha256: string;
  complete: boolean;
  summary: BytecodeExtractSummary;
  entries: BytecodeEntry[];
  entriesTruncated?: boolean;
  bytes?: Array<{ path: string; bytecodeBase64: string }>;
}

const defaultFsDeps: ExtractFsDeps = {
  stat: stat as unknown as ExtractFsDeps["stat"],
  createReadStream: createReadStream as unknown as ExtractFsDeps["createReadStream"],
  realpath: realpath as unknown as ExtractFsDeps["realpath"],
};

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function decodeReferents(data: Buffer, pos: number, count: number): { refs: number[]; next: number } {
  if (count < 0 || pos + count * 4 > data.length) {
    throw new SaveinstanceRetrieveError("io", "referent array overruns chunk", { reason: "parse_error" });
  }
  const refs: number[] = [];
  let prev = 0;
  for (let i = 0; i < count; i++) {
    const be = (data[pos + i]! << 24) | (data[pos + count + i]! << 16) | (data[pos + 2 * count + i]! << 8) | data[pos + 3 * count + i]!;
    const t = be >>> 0;
    const delta = t % 2 === 0 ? t / 2 : -(t + 1) / 2;
    prev += delta;
    refs.push(prev);
  }
  return { refs, next: pos + count * 4 };
}

function readStr(data: Buffer, pos: number): { value: Buffer; next: number } {
  if (pos + 4 > data.length) throw new SaveinstanceRetrieveError("io", "string length overruns chunk", { reason: "parse_error" });
  const len = data.readUInt32LE(pos);
  if (pos + 4 + len > data.length) throw new SaveinstanceRetrieveError("io", "string body overruns chunk", { reason: "parse_error" });
  return { value: Buffer.from(data.subarray(pos + 4, pos + 4 + len)), next: pos + 4 + len };
}

function sanitizeSidecarStem(p: string): string {
  const cleaned = p.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  const capped = cleaned.length > 180 ? cleaned.slice(0, 180) : cleaned;
  return capped.length > 0 ? capped : "script";
}

interface PendingEntry {
  ref: number;
  className: string;
  parsed: ParsedEmbedded;
}

export async function extractSaveinstanceBytecode(
  input: ExtractSaveinstanceBytecodeInput,
): Promise<BytecodeExtractResult> {
  if (typeof input !== "object" || input === null || typeof input.filePath !== "string" || input.filePath.length === 0) {
    throw new SaveinstanceRetrieveError("invalid_arg", "extract input must carry a non-empty filePath");
  }
  let maxBytes = DEFAULT_EXTRACT_MAX_BYTES;
  if (input.maxBytes !== undefined) {
    if (typeof input.maxBytes !== "number" || !Number.isFinite(input.maxBytes) || !Number.isInteger(input.maxBytes) || input.maxBytes <= 0) {
      throw new SaveinstanceRetrieveError("invalid_arg", "maxBytes must be a positive integer");
    }
    maxBytes = Math.min(HARD_EXTRACT_MAX_BYTES, input.maxBytes);
  }
  let maxExtractions = DEFAULT_MAX_EXTRACTIONS;
  if (input.maxExtractions !== undefined) {
    if (typeof input.maxExtractions !== "number" || !Number.isFinite(input.maxExtractions) || !Number.isInteger(input.maxExtractions) || input.maxExtractions < 0) {
      throw new SaveinstanceRetrieveError("invalid_arg", "maxExtractions must be a non-negative integer");
    }
    maxExtractions = input.maxExtractions;
  }
  const allowPartial = input.allowPartial === true;
  const deps: ExtractFsDeps = {
    stat: input.fsDeps?.stat ?? defaultFsDeps.stat,
    createReadStream: input.fsDeps?.createReadStream ?? defaultFsDeps.createReadStream,
    realpath: input.fsDeps?.realpath ?? defaultFsDeps.realpath,
  };

  let realSource: string;
  try {
    realSource = await deps.realpath(input.filePath);
  } catch (err) {
    throw new SaveinstanceRetrieveError("not_found", `source file not accessible: ${errMessage(err)}`);
  }
  let st: SaveinstanceFsStat;
  try {
    st = await deps.stat(realSource);
  } catch (err) {
    throw new SaveinstanceRetrieveError("not_found", `source file not accessible: ${errMessage(err)}`);
  }
  if (!st.isFile()) throw new SaveinstanceRetrieveError("not_found", "source path is not a regular file");
  if (st.size > maxBytes) {
    throw new SaveinstanceRetrieveError("too_large", `source is ${st.size} bytes, exceeding maxBytes (${maxBytes})`, {
      details: { limit: maxBytes, actualSize: st.size },
    });
  }

  const hashFilter = input.bytecodeHash !== undefined
    ? (input.bytecodeHash.startsWith("b:") ? input.bytecodeHash.slice(2) : input.bytecodeHash).toLowerCase()
    : undefined;

  const classes = new Map<number, { name: string; service: boolean; refs: number[] }>();
  const refClass = new Map<number, string>();
  const names = new Map<number, string>();
  const parents = new Map<number, number>();
  const pending: PendingEntry[] = [];
  const uniqueBytes = new Map<string, { bytes: Buffer; firstPathHint?: string; sha256: string }>();
  let sourcesScanned = 0;
  let placeholdersSeen = 0;
  let plainPlaceholders = 0;
  let embeddedFound = 0;
  let unsupportedVersion = 0;
  let unsupportedZstdChunks = 0;
  const verifyFailedRefs: Array<{ ref: number; headerPath?: string }> = [];

  const fileHash = createHash("sha256");
  let sawEnd = false;
  let complete = false;

  const reader = new SequentialChunkReader(deps.createReadStream(realSource, { highWaterMark: 1024 * 1024 }));
  const fileHeader = await reader.readExact(32);
  if (fileHeader === null) {
    throw new SaveinstanceRetrieveError("io", "artifact is incomplete (missing file header)", { reason: "incomplete_artifact" });
  }
  fileHash.update(fileHeader);
  if (!fileHeader.subarray(0, 8).equals(Buffer.from("<roblox!", "latin1"))) {
    const text = fileHeader.toString("latin1").replace(/^\uFEFF/, "").trimStart();
    if (text.startsWith("<roblox")) {
      throw new SaveinstanceRetrieveError("io", "XML saveinstance artifacts are unsupported by bytecode extraction (binary only)", { reason: "unsupported_format" });
    }
    throw new SaveinstanceRetrieveError("io", "artifact does not carry the <roblox! binary header", { reason: "unsupported_format" });
  }

  let pos = 32;
  try {
    while (pos < st.size) {
      const headerBytes = await reader.readExact(16);
      if (headerBytes === null) throw new SaveinstanceRetrieveError("io", "artifact is incomplete (truncated chunk header)", { reason: "incomplete_artifact" });
      fileHash.update(headerBytes);
      const chunk = parseChunkHeader(headerBytes);
      if (pos + 16 + chunk.bodyLen > st.size) {
        throw new SaveinstanceRetrieveError("io", "artifact is incomplete (chunk body overruns file)", { reason: "incomplete_artifact" });
      }
      const body = await reader.readExact(chunk.bodyLen);
      if (body === null) throw new SaveinstanceRetrieveError("io", "artifact is incomplete (truncated chunk body)", { reason: "incomplete_artifact" });
      fileHash.update(body);
      pos += 16 + chunk.bodyLen;

      if (chunk.name === "END") {
        if (chunk.compLen !== 0) throw new SaveinstanceRetrieveError("io", "END chunk must never be compressed", { reason: "parse_error" });
        sawEnd = true;
        break;
      }

      let data: Buffer | null = body;
      if (chunk.compLen !== 0) {
        if (hasZstdMagic(body)) {
          unsupportedZstdChunks++;
          data = null; // Sources in this chunk are unrecoverable host-side; walk continues.
        } else {
          try {
            data = lz4BlockDecode(body, chunk.uncompLen);
          } catch (err) {
            if (!allowPartial) throw new SaveinstanceRetrieveError("io", `LZ4 decode failed for ${chunk.name} chunk: ${errMessage(err)}`, { reason: "parse_error" });
            data = null;
          }
        }
      }
      if (data === null) continue;

      if (chunk.name === "INST") {
        const classId = data.readUInt32LE(0);
        const nm = readStr(data, 4);
        let p = nm.next;
        if (p >= data.length) throw new SaveinstanceRetrieveError("io", "INST missing service flag", { reason: "parse_error" });
        const service = data[p] === 1;
        p += 1;
        if (p + 4 > data.length) throw new SaveinstanceRetrieveError("io", "INST missing instance count", { reason: "parse_error" });
        const count = data.readUInt32LE(p);
        p += 4;
        const dec = decodeReferents(data, p, count);
        p = dec.next;
        if (service) p += count; // one 0x01 marker per instance
        if (p !== data.length) throw new SaveinstanceRetrieveError("io", "INST has trailing bytes", { reason: "parse_error" });
        const className = nm.value.toString("utf8");
        classes.set(classId, { name: className, service, refs: dec.refs });
        for (const r of dec.refs) refClass.set(r, className);
      } else if (chunk.name === "PROP") {
        const classId = data.readUInt32LE(0);
        const nm = readStr(data, 4);
        let p = nm.next;
        if (p >= data.length) throw new SaveinstanceRetrieveError("io", "PROP missing type id", { reason: "parse_error" });
        const typeId = data[p]!;
        p += 1;
        const propName = nm.value.toString("utf8");
        const cls = classes.get(classId);
        if (typeId === 0x01) {
          const values: Buffer[] = [];
          while (p < data.length) {
            const s = readStr(data, p);
            values.push(s.value);
            p = s.next;
          }
          if (propName === "Name") {
            const refs = cls?.refs ?? [];
            values.forEach((v, i) => { if (refs[i] !== undefined) names.set(refs[i]!, v.toString("utf8")); });
          } else if (propName === "Source" && cls !== undefined && SCRIPT_CLASSES.has(cls.name)) {
            const refs = cls.refs;
            values.forEach((v, i) => {
              const ref = refs[i];
              if (ref === undefined) return;
              sourcesScanned++;
              const parsed = parseEmbeddedBytecode(v.toString("utf8"));
              if (parsed.kind === "plain") {
                // Plain placeholders still count as seen placeholders when
                // they carry the saveinstance marker (reason header).
                if (parsed.header.reason !== undefined) { placeholdersSeen++; plainPlaceholders++; }
                pending.push({ ref, className: cls.name, parsed });
              } else if (parsed.kind === "unsupportedVersion") {
                placeholdersSeen++;
                unsupportedVersion++;
                pending.push({ ref, className: cls.name, parsed });
              } else if (parsed.kind === "embedded") {
                placeholdersSeen++;
                embeddedFound++;
                pending.push({ ref, className: cls.name, parsed });
              } else {
                placeholdersSeen++;
                embeddedFound++; // v1 marker found; verification failed below
                pending.push({ ref, className: cls.name, parsed });
              }
            });
          }
        }
        // Other PROP types are bounds-skipped: the chunk body is already in
        // hand and no value decoding is needed for extraction.
      } else if (chunk.name === "PRNT") {
        if (data[0] !== 0) throw new SaveinstanceRetrieveError("io", "PRNT version must be 0", { reason: "parse_error" });
        const count = data.readUInt32LE(1);
        const children = decodeReferents(data, 5, count);
        const par = decodeReferents(data, children.next, count);
        children.refs.forEach((c, i) => parents.set(c, par.refs[i]!));
      }
      // SSTR and unknown chunk types: skipped (boundaries known from headers).
    }
  } catch (err) {
    if (err instanceof SaveinstanceRetrieveError && err.reason === "incomplete_artifact" && allowPartial) {
      // Fall through with whatever was scanned; complete stays false.
    } else {
      throw err;
    }
  }
  complete = sawEnd && pos === st.size;
  if (!complete && !allowPartial) {
    throw new SaveinstanceRetrieveError("io", "artifact is incomplete (no final END chunk at EOF); pass allowPartial:true to extract anyway", { reason: "incomplete_artifact" });
  }

  // Resolve instance paths (depth cap 64; cycle/depth overflow degrades to
  // the header path instead of stalling the walk).
  let pathMismatch = 0;
  const resolvePath = (ref: number): string | null => {
    const parts: string[] = [];
    const seen = new Set<number>();
    let cur: number | undefined = ref;
    let depth = 0;
    while (cur !== undefined && cur !== -1) {
      if (seen.has(cur) || depth >= MAX_PATH_DEPTH) return null;
      seen.add(cur);
      depth++;
      const nm = names.get(cur) ?? refClass.get(cur) ?? `ref${cur}`;
      parts.unshift(nm);
      cur = parents.get(cur);
      if (cur === undefined) break;
    }
    if (parts.length === 0) return null;
    if (parts[0] !== "game") parts.unshift("game");
    return parts.join(".");
  };

  let extracted = 0;
  let duplicateInstances = 0;
  let totalVerifiedBytes = 0;
  const entries: BytecodeEntry[] = [];
  const inlineBytes: Array<{ path: string; bytecodeBase64: string }> = [];

  for (const item of pending) {
    const reconstructed = resolvePath(item.ref);
    const headerPath = item.parsed.header.headerPath;
    if (reconstructed !== null && headerPath !== undefined && reconstructed !== headerPath) pathMismatch++;
    const entryPath = reconstructed ?? headerPath ?? `ref:${item.ref}`;
    if (item.parsed.kind === "corrupt") {
      verifyFailedRefs.push({ ref: item.ref, headerPath: entryPath });
      continue;
    }
    if (item.parsed.kind !== "embedded") continue;
    const md5 = item.parsed.header.md5!;
    // Filters (§3.3): path substring on reconstructed/header path, exact hash.
    if (input.pathFilter !== undefined && !entryPath.includes(input.pathFilter) && !(headerPath ?? "").includes(input.pathFilter)) continue;
    if (hashFilter !== undefined && md5 !== hashFilter) continue;
    const isNewUnique = !uniqueBytes.has(md5);
    if (isNewUnique && uniqueBytes.size >= maxExtractions) continue;
    if (isNewUnique) {
      uniqueBytes.set(md5, {
        bytes: item.parsed.bytes,
        firstPathHint: entryPath,
        sha256: createHash("sha256").update(item.parsed.bytes).digest("hex"),
      });
      totalVerifiedBytes += item.parsed.bytes.length;
    } else {
      duplicateInstances++;
    }
    extracted++;
    const u = uniqueBytes.get(md5)!;
    const entry: BytecodeEntry = {
      path: entryPath,
      className: item.parsed.header.className ?? item.className,
      instanceRef: item.ref,
      ...(item.parsed.header.reason !== undefined ? { reason: item.parsed.header.reason } : {}),
      bytecodeHash: `b:${md5}`,
      md5,
      bytecodeLen: item.parsed.bytes.length,
      byteLen: item.parsed.bytes.length,
      bytecodeSha256: u.sha256,
    };
    if (entries.length < MAX_DISPLAY_ENTRIES) entries.push(entry);
    if (input.returnBytes === "inline") inlineBytes.push({ path: entryPath, bytecodeBase64: item.parsed.bytes.toString("base64") });
  }

  if (input.returnBytes === "inline" && totalVerifiedBytes > INLINE_MAX_BYTES) {
    throw new SaveinstanceRetrieveError("too_large", `inline bytecode total ${totalVerifiedBytes} bytes exceeds the ${INLINE_MAX_BYTES} byte inline cap`, {
      reason: "too_large",
      details: { limit: INLINE_MAX_BYTES, actualSize: totalVerifiedBytes },
    });
  }

  const verifyFailed = verifyFailedRefs.map((v) => v.headerPath ?? `ref:${v.ref}`);
  const summary: BytecodeExtractSummary = {
    sourcesScanned,
    instancesScanned: sourcesScanned,
    placeholdersSeen,
    placeholders: placeholdersSeen,
    plainPlaceholders,
    embeddedFound,
    embedded: embeddedFound,
    extracted,
    uniqueBytecode: uniqueBytes.size,
    dedupedUniques: uniqueBytes.size,
    duplicateInstances,
    unsupportedVersion,
    verifyFailed,
    corrupt: verifyFailed.length,
    unsupportedZstdChunks,
    pathMismatch,
  };

  // Sidecars: one per unique verified hash, written only after the walk
  // succeeded (an incomplete artifact refused above writes nothing).
  const writeSidecars = input.writeSidecars !== false && typeof input.writeSidecar === "function";
  if (writeSidecars) {
    const stem = sanitizeSidecarStem(path.basename(realSource).replace(/\.partial$/i, "").replace(/\.[^.]*$/, ""));
    const sidecarFor = new Map<string, string>();
    for (const [md5, u] of uniqueBytes) {
      const sidecarPath = `exports/bytecode/${stem}/${sanitizeSidecarStem(u.firstPathHint ?? "script")}-${md5.slice(0, 12)}.luac`;
      sidecarFor.set(md5, sidecarPath);
      await input.writeSidecar!(sidecarPath, u.bytes);
    }
    for (const e of entries) {
      const sp = sidecarFor.get(e.md5);
      if (sp !== undefined) e.sidecarPath = sp;
    }
  }

  // Inline-capable totals also carry base64 on the (capped) display entries
  // so small extractions round-trip without a second mode; large totals
  // keep entries hash-only (A3 §3.3 size guard).
  if (input.returnBytes === "inline") {
    const byPath = new Map(inlineBytes.map((b) => [b.path, b.bytecodeBase64] as const));
    for (const e of entries) {
      const b64 = byPath.get(e.path);
      if (b64 !== undefined) e.bytecodeBase64 = b64;
    }
  } else if (totalVerifiedBytes <= INLINE_MAX_BYTES) {
    for (const e of entries) {
      const u = uniqueBytes.get(e.md5);
      if (u) e.bytecodeBase64 = u.bytes.toString("base64");
    }
  }

  const result: BytecodeExtractResult = {
    ok: true,
    sourcePath: realSource,
    size: st.size,
    sha256: fileHash.digest("hex"),
    complete,
    summary,
    entries,
  };
  if (extracted > entries.length) result.entriesTruncated = true;
  if (input.returnBytes === "inline") result.bytes = inlineBytes;
  return result;
}

// Re-exported for the tools layer's correlation factoring symmetry.
export type { WriteVfsLike };
