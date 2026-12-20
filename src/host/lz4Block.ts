// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Pure-TypeScript LZ4 block codec (raw block format, no frame, no size
// prefix) for host-side .rbxl/.rbxm chunk compression
// (docs/research/saveinstance/fidelity2-lz4-design.md §4.4).
//
// Block format (LZ4 block spec): a block is a sequence of sequences.
// Each sequence: token byte (high nibble = literal length, low nibble =
// match length - 4), optional literal-length extension bytes (255-chains
// when the nibble is 15), the literals, and — unless the input is
// exhausted (final sequence is literals-only) — a 2-byte little-endian
// match offset, then optional match-length extension bytes (nibble 15).
// Matches copy from already-produced output; overlapping copies
// (offset < match length) repeat the trailing pattern.
//
// Encoder constraints honoured for spec-reader interop (Studio /
// rbx-dom): the last sequence is literals-only, the last 5 bytes are
// literals, and no match starts within the last 12 bytes of the input.

/** ZSTD frame magic: a compressed chunk body starting with these 4 bytes
 * is read as ZSTD by spec readers, so an LZ4 encoder must never emit it. */
export const LZ4_ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export function hasZstdMagic(data: Buffer | Uint8Array): boolean {
  return (
    data.length >= 4 &&
    data[0] === 0x28 && data[1] === 0xb5 && data[2] === 0x2f && data[3] === 0xfd
  );
}

export class Lz4BlockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Lz4BlockError";
  }
}

/**
 * Strictly decode a raw LZ4 block.
 * - `expectedSize` (when given) is the exact output length: output must
 *   never exceed it, must end exactly at it, and the input must be
 *   consumed exactly (trailing bytes are rejected).
 * - Match offsets must be in [1, bytes produced so far].
 * Throws Lz4BlockError on any malformed input.
 */
export function lz4BlockDecode(src: Buffer | Uint8Array, expectedSize?: number): Buffer {
  if (expectedSize !== undefined && (!Number.isInteger(expectedSize) || expectedSize < 0)) {
    throw new Lz4BlockError("expectedSize must be a non-negative integer");
  }
  const input: Buffer = Buffer.isBuffer(src) ? src : Buffer.from(src.buffer, src.byteOffset, src.byteLength);
  // Without an expected size the output is grown dynamically; with one we
  // allocate exactly and treat any overrun as malformed.
  let out: Buffer;
  if (expectedSize !== undefined) {
    out = Buffer.alloc(expectedSize);
  } else {
    out = Buffer.alloc(Math.max(16, input.length * 3));
  }
  let op = 0;
  let ip = 0;
  const ensureCapacity = (need: number): void => {
    if (expectedSize !== undefined) {
      if (need > expectedSize) throw new Lz4BlockError("decoded output overruns expected size");
      return;
    }
    if (need <= out.length) return;
    let cap = out.length;
    while (cap < need) cap *= 2;
    const next = Buffer.alloc(cap);
    out.copy(next);
    out = next;
  };

  if (input.length === 0) {
    if (expectedSize !== undefined && expectedSize !== 0) {
      throw new Lz4BlockError("empty block does not produce the expected size");
    }
    return Buffer.alloc(0);
  }

  for (;;) {
    if (ip >= input.length) throw new Lz4BlockError("truncated block: missing token");
    const token = input[ip++]!;
    let literalLen = token >>> 4;
    if (literalLen === 15) {
      for (;;) {
        if (ip >= input.length) throw new Lz4BlockError("truncated literal-length extension");
        const b = input[ip++]!;
        literalLen += b;
        if (b !== 255) break;
      }
    }
    if (ip + literalLen > input.length) throw new Lz4BlockError("literals overrun input");
    ensureCapacity(op + literalLen);
    input.copy(out, op, ip, ip + literalLen);
    ip += literalLen;
    op += literalLen;

    if (ip === input.length) break; // final literals-only sequence
    if (ip + 2 > input.length) throw new Lz4BlockError("truncated match offset");
    const offset = input[ip]! | (input[ip + 1]! << 8);
    ip += 2;
    if (offset === 0) throw new Lz4BlockError("match offset 0 is invalid");
    if (offset > op) throw new Lz4BlockError("match offset exceeds bytes produced so far");
    let matchLen = token & 0x0f;
    if (matchLen === 15) {
      for (;;) {
        if (ip >= input.length) throw new Lz4BlockError("truncated match-length extension");
        const b = input[ip++]!;
        matchLen += b;
        if (b !== 255) break;
      }
    }
    matchLen += 4;
    ensureCapacity(op + matchLen);
    const matchPos = op - offset;
    if (offset >= matchLen) {
      out.copy(out, op, matchPos, matchPos + matchLen);
      op += matchLen;
    } else {
      // Overlapping match: the output is periodic with period=offset from
      // matchPos. Copy in doubling blocks (each block's source is the
      // already-produced prefix, so source never passes the destination).
      let avail = offset; // invariant: avail === op - matchPos
      let remaining = matchLen;
      while (remaining > 0) {
        const n = Math.min(remaining, avail);
        out.copy(out, op, matchPos, matchPos + n);
        op += n;
        remaining -= n;
        avail += n;
      }
    }
    if (expectedSize !== undefined && op > expectedSize) {
      throw new Lz4BlockError("decoded output overruns expected size");
    }
  }
  if (ip !== input.length) throw new Lz4BlockError("trailing bytes after final sequence");
  if (expectedSize !== undefined && op !== expectedSize) {
    throw new Lz4BlockError(`decoded size ${op} does not equal expected size ${expectedSize}`);
  }
  return expectedSize !== undefined ? out : out.subarray(0, op);
}

// ---------------------------------------------------------------------------
// Encoder: deterministic single-candidate hash-table matcher ("fast" class).
// ---------------------------------------------------------------------------

const HASH_LOG = 14; // 16384 slots
const HASH_MASK = (1 << HASH_LOG) - 1;
const MIN_MATCH = 4;
const LAST_LITERALS = 5; // last 5 bytes are always literals
const MATCH_START_MARGIN = 12; // no match starts within the last 12 bytes
const MAX_OFFSET = 65535;

function hash4(data: Buffer, pos: number): number {
  const v = (data[pos]! | (data[pos + 1]! << 8) | (data[pos + 2]! << 16) | (data[pos + 3]! << 24)) >>> 0;
  return ((v * 2654435761) >>> (32 - HASH_LOG)) & HASH_MASK;
}

// Reused across encode calls with a generation stamp, so per-chunk
// encoding never pays an O(table) clear (thousands of small chunks).
const encTable = new Int32Array(1 << HASH_LOG);
const encStamp = new Int32Array(1 << HASH_LOG);
let encGeneration = 0;

/**
 * Encode `input` as a raw LZ4 block. Deterministic: the same input always
 * produces the same output. Empty input encodes to a single zero token.
 * Note: the output may legitimately be >= the input for incompressible
 * data; callers apply the strictly-smaller + ZSTD-magic fallback rule
 * (fidelity2-lz4-design §4.1).
 */
export function lz4BlockEncode(input: Buffer | Uint8Array): Buffer {
  const data: Buffer = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const len = data.length;
  if (len === 0) return Buffer.from([0]);

  // Upper bound: worst case is one literals-only sequence: token +
  // length-extension bytes + data, plus slack for sequences/matches in
  // the balanced case (every match saves >= 1 byte vs literals).
  const outMax = len + Math.ceil(len / 255) + 16 + Math.floor(len / 64) + 8;
  const out = Buffer.allocUnsafe(outMax);
  let op = 0;

  const writeLengthExtension = (n: number): void => {
    let rest = n;
    while (rest >= 255) {
      out[op++] = 255;
      rest -= 255;
    }
    out[op++] = rest;
  };

  const emitSequence = (
    literalsStart: number,
    literalsEnd: number,
    offset: number,
    matchLen: number,
  ): void => {
    const litLen = literalsEnd - literalsStart;
    const tokenPos = op++;
    let token = 0;
    if (litLen >= 15) {
      token |= 0xf0;
      writeLengthExtension(litLen - 15);
    } else {
      token |= litLen << 4;
    }
    data.copy(out, op, literalsStart, literalsEnd);
    op += litLen;
    if (offset > 0) {
      out[op++] = offset & 0xff;
      out[op++] = (offset >>> 8) & 0xff;
      const mlCode = matchLen - MIN_MATCH;
      if (mlCode >= 15) {
        token |= 0x0f;
        writeLengthExtension(mlCode - 15);
      } else {
        token |= mlCode;
      }
    }
    out[tokenPos] = token;
  };

  // Inputs too short for any legal match are a single literals-only run.
  const matchEndLimit = len - LAST_LITERALS; // matches must end by here
  const lastMatchStart = len - MATCH_START_MARGIN;
  if (len < MIN_MATCH + LAST_LITERALS + 1 || lastMatchStart < MIN_MATCH) {
    emitSequence(0, len, 0, 0);
    return out.subarray(0, op);
  }

  encGeneration++;
  if (encGeneration > 0x3fffffff) {
    encStamp.fill(0);
    encGeneration = 1;
  }
  const gen = encGeneration;
  const tableSet = (p: number): void => {
    const h = hash4(data, p);
    encTable[h] = p;
    encStamp[h] = gen;
  };
  let anchor = 0;
  let pos = 0;
  // `search` accelerates over long literal runs (LZ4-fast style): the
  // step grows the longer we go without finding a match.
  let search = 0;
  while (pos <= lastMatchStart) {
    const h = hash4(data, pos);
    const cand = encStamp[h] === gen ? encTable[h]! : -1;
    encTable[h] = pos;
    encStamp[h] = gen;
    if (
      cand >= 0 &&
      pos - cand <= MAX_OFFSET &&
      cand < pos &&
      data[cand] === data[pos] &&
      data[cand + 1] === data[pos + 1] &&
      data[cand + 2] === data[pos + 2] &&
      data[cand + 3] === data[pos + 3]
    ) {
      // Extend the match backwards is intentionally not done (the
      // literals before pos stay literals); extend forwards, word-at-a-time.
      let matchLen = MIN_MATCH;
      const maxMatchLen = matchEndLimit - pos;
      while (matchLen + 4 <= maxMatchLen) {
        const a = data[cand + matchLen]! | (data[cand + matchLen + 1]! << 8) | (data[cand + matchLen + 2]! << 16) | (data[cand + matchLen + 3]! << 24);
        const b = data[pos + matchLen]! | (data[pos + matchLen + 1]! << 8) | (data[pos + matchLen + 2]! << 16) | (data[pos + matchLen + 3]! << 24);
        if (a !== b) break;
        matchLen += 4;
      }
      while (matchLen < maxMatchLen && data[cand + matchLen] === data[pos + matchLen]) {
        matchLen++;
      }
      emitSequence(anchor, pos, pos - cand, matchLen);
      pos += matchLen;
      anchor = pos;
      search = 0;
      // Seed the table with the position just before the next anchor so
      // immediate re-matches of the same run are found.
      if (pos - 2 >= 0 && pos + 2 <= len - MIN_MATCH) tableSet(pos - 2);
      continue;
    }
    search++;
    pos += 1 + (search >>> 6);
  }
  if (anchor < len) {
    emitSequence(anchor, len, 0, 0);
  }
  return out.subarray(0, op);
}
