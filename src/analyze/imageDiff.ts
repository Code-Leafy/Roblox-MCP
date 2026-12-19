// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Minimal PNG decode + pixel diff for screenshot comparison.
 *
 * Scope (deliberately narrow, and enforced with typed errors rather than
 * silent guesses):
 *  - 8-bit PNGs only. bitDepth != 8 -> ImageDiffError("unsupported_bit_depth").
 *  - colorType 0 (gray), 2 (RGB), 3 (palette, requires PLTE), 4 (gray+alpha,
 *    MB-48), 6 (RGBA). Anything else -> "unsupported_color_type".
 *  - Interlaced (Adam7) PNGs -> "unsupported_interlace" (not implemented).
 *  - Every IDAT payload is concatenated and inflated once with node:zlib
 *    inflateSync; a zlib failure is "inflate_failed". A scanline stream that
 *    is short of height*(stride+1) is zero-padded (MB-48: the ubiquitous
 *    "1x1 transparent PNG" snippets in the wild declare RGBA but carry a
 *    3-byte stream, and permissive readers accept them); the number of bytes
 *    padded is reported as `paddedScanlineBytes` so the tolerance is visible.
 *  - All five PNG row filters (None/Sub/Up/Average/Paeth) are undone. A filter
 *    byte outside 0..4 is "unsupported_filter".
 *  - Chunk CRCs are NOT verified (they would reject images a permissive reader
 *    accepts, and screenshots come from our own PrintWindow capture). Chunk
 *    framing, lengths and the IEND terminator ARE checked.
 *  - tRNS (transparency chunk) is ignored: palette/gray/RGB pixels get alpha
 *    255. Screenshots have no meaningful transparency.
 *  - Decoded output is normalized to RGBA8 so the diff never has to think
 *    about channel counts.
 *
 * Diff semantics (`diffPngs` / `diffPngBytes` / `diffPngBase64`)
 * -------------------------------------------------------------
 *  - `threshold` (default 0) is compared against the largest per-channel
 *    absolute delta of a pixel: a pixel "changed" when max|a-b| > threshold.
 *    threshold 0 therefore means "any channel differs at all".
 *  - `meanAbsDelta` is the exact mean of |a-b| over every channel of every
 *    compared pixel (4 channels, alpha included), rounded to 6 decimals.
 *  - `pctChanged` is changedPixels / totalPixels * 100, rounded to 4 decimals.
 *  - `bbox` is the inclusive pixel box of changed pixels, or null when nothing
 *    changed.
 *  - DIMENSION MISMATCH DOES NOT THROW. It returns `{sameSize:false}` with
 *    `changedPixels:0`, `pctChanged:0`, `meanAbsDelta:0`, `bbox:null`, and
 *    both images' dimensions (`width`/`height` are image A's, `widthB`/
 *    `heightB` are image B's). No pixel comparison is attempted, so the zeros
 *    mean "not compared", not "identical" - callers must check `sameSize`.
 *  - Unsupported/corrupt input throws ImageDiffError (a typed error with a
 *    stable `code`); it never returns a fake result.
 */

import { inflateSync } from "node:zlib";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** Largest accepted single dimension. */
export const MAX_DIMENSION = 16384;
/** Largest accepted pixel count (bounds the RGBA buffer at 64 MiB). */
export const MAX_PIXELS = 16 * 1024 * 1024;
/** Supported PNG color types (4 = gray+alpha added for MB-48). */
export const SUPPORTED_COLOR_TYPES = [0, 2, 3, 4, 6] as const;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type ImageDiffErrorCode =
  | "invalid_argument"
  | "invalid_signature"
  | "truncated"
  | "bad_chunk"
  | "unsupported_bit_depth"
  | "unsupported_color_type"
  | "unsupported_interlace"
  | "missing_palette"
  | "bad_palette_index"
  | "unsupported_filter"
  | "inflate_failed"
  | "too_large";

export class ImageDiffError extends Error {
  readonly code: ImageDiffErrorCode;
  readonly details?: unknown;
  constructor(code: ImageDiffErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "ImageDiffError";
    this.code = code;
    this.details = details;
  }
}

export function isImageDiffError(err: unknown): err is ImageDiffError {
  return err instanceof ImageDiffError;
}

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export interface DecodedPng {
  width: number;
  height: number;
  bitDepth: number;
  colorType: 0 | 2 | 3 | 4 | 6;
  /** Channels per pixel in the source stream (gray 1, gray+alpha 2, RGB 3, palette 1, RGBA 4). */
  channels: number;
  /** Normalized RGBA8 pixels, row-major, length width*height*4. */
  data: Uint8Array;
  /**
   * Bytes of missing scanline data zero-padded to accept a short stream
   * (MB-48). 0/absent for a well-formed stream.
   */
  paddedScanlineBytes?: number;
}

export interface PixelBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface PngDiffResult {
  /** False when the two images have different dimensions (nothing compared). */
  sameSize: boolean;
  /** Image A width (also the compared width when sameSize). */
  width: number;
  /** Image A height (also the compared height when sameSize). */
  height: number;
  /** Image B width. */
  widthB: number;
  /** Image B height. */
  heightB: number;
  /** Pixels whose largest channel delta exceeded the threshold. */
  changedPixels: number;
  totalPixels: number;
  /** changedPixels / totalPixels * 100 (4 decimals). */
  pctChanged: number;
  /** Mean |delta| over all 4 channels of all compared pixels (6 decimals). */
  meanAbsDelta: number;
  /** Inclusive box of changed pixels, or null when none changed. */
  bbox: PixelBox | null;
  /** Threshold actually used. */
  threshold: number;
}

export interface DiffPngOptions {
  /** Per-channel tolerance; a pixel changes when max|a-b| > threshold (default 0). */
  threshold?: number;
}

// ---------------------------------------------------------------------------
// Byte helpers
// ---------------------------------------------------------------------------

function toBytes(input: unknown, name: string): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new ImageDiffError("invalid_argument", `invalid_argument: ${name} must be a Uint8Array/Buffer`);
}

function readU32(buf: Uint8Array, off: number): number {
  return ((buf[off]! << 24) | (buf[off + 1]! << 16) | (buf[off + 2]! << 8) | buf[off + 3]!) >>> 0;
}

function readAscii(buf: Uint8Array, off: number, len: number): string {
  let s = "";
  for (let i = 0; i < len; i += 1) s += String.fromCharCode(buf[off + i]!);
  return s;
}

/** Decode a base64 string (bare or `data:image/png;base64,...`) into bytes. */
export function pngBase64ToBytes(base64: string): Uint8Array {
  if (typeof base64 !== "string" || base64.trim().length === 0) {
    throw new ImageDiffError("invalid_argument", "invalid_argument: base64 PNG must be a non-empty string");
  }
  const comma = base64.indexOf(",");
  const payload = base64.startsWith("data:") && comma >= 0 ? base64.slice(comma + 1) : base64;
  return new Uint8Array(Buffer.from(payload.trim(), "base64"));
}

// ---------------------------------------------------------------------------
// Decode
// ---------------------------------------------------------------------------

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Undo PNG row filters in place into `out` (stride = width*channels). */
function unfilter(raw: Uint8Array, width: number, height: number, channels: number): Uint8Array {
  const bpp = channels;
  const stride = width * channels;
  const need = height * (stride + 1);
  // MB-48: a short scanline stream is zero-padded instead of rejected. Missing
  // bytes read as 0 (filter None / black / transparent), which is what
  // permissive PNG readers do with the malformed "1x1 transparent PNG" snippets
  // common on the web (colorType 6 declared, only 3 stream bytes present).
  if (raw.length < need) {
    const padded = new Uint8Array(need);
    padded.set(raw);
    raw = padded;
  }
  const out = new Uint8Array(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos]!;
    pos += 1;
    const rowStart = y * stride;
    const prevStart = rowStart - stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[pos + x]!;
      const a = x >= bpp ? out[rowStart + x - bpp]! : 0;
      const b = y > 0 ? out[prevStart + x]! : 0;
      const c = x >= bpp && y > 0 ? out[prevStart + x - bpp]! : 0;
      let recon: number;
      switch (filter) {
        case 0:
          recon = value;
          break;
        case 1:
          recon = value + a;
          break;
        case 2:
          recon = value + b;
          break;
        case 3:
          recon = value + ((a + b) >> 1);
          break;
        case 4:
          recon = value + paeth(a, b, c);
          break;
        default:
          throw new ImageDiffError("unsupported_filter", `unsupported_filter: row ${y} uses filter ${filter}`, {
            row: y,
            filter,
          });
      }
      out[rowStart + x] = recon & 0xff;
    }
    pos += stride;
  }
  return out;
}

function expandToRgba(
  pixels: Uint8Array,
  width: number,
  height: number,
  colorType: 0 | 2 | 3 | 4 | 6,
  palette: Uint8Array | null,
): Uint8Array {
  const count = width * height;
  const out = new Uint8Array(count * 4);
  if (colorType === 6) {
    out.set(pixels.subarray(0, count * 4));
    return out;
  }
  for (let i = 0; i < count; i += 1) {
    const o = i * 4;
    if (colorType === 0) {
      const v = pixels[i]!;
      out[o] = v;
      out[o + 1] = v;
      out[o + 2] = v;
      out[o + 3] = 255;
    } else if (colorType === 4) {
      // MB-48: 8-bit gray+alpha -> RGBA.
      const v = pixels[i * 2]!;
      out[o] = v;
      out[o + 1] = v;
      out[o + 2] = v;
      out[o + 3] = pixels[i * 2 + 1]!;
    } else if (colorType === 2) {
      out[o] = pixels[i * 3]!;
      out[o + 1] = pixels[i * 3 + 1]!;
      out[o + 2] = pixels[i * 3 + 2]!;
      out[o + 3] = 255;
    } else {
      const index = pixels[i]!;
      if (palette === null || index * 3 + 2 >= palette.length) {
        throw new ImageDiffError("bad_palette_index", `bad_palette_index: index ${index} is outside the PLTE table`, {
          index,
          paletteEntries: palette === null ? 0 : Math.floor(palette.length / 3),
        });
      }
      out[o] = palette[index * 3]!;
      out[o + 1] = palette[index * 3 + 1]!;
      out[o + 2] = palette[index * 3 + 2]!;
      out[o + 3] = 255;
    }
  }
  return out;
}

/**
 * Decode a PNG into normalized RGBA8. Throws ImageDiffError on anything this
 * narrow decoder does not support (see module header).
 */
export function decodePng(input: Uint8Array): DecodedPng {
  const bytes = toBytes(input, "png");
  if (bytes.length < 8 + 12 + 12) {
    throw new ImageDiffError("truncated", `truncated: ${bytes.length} bytes is too short for a PNG`, {
      bytes: bytes.length,
    });
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      throw new ImageDiffError("invalid_signature", "invalid_signature: not a PNG (bad 8-byte signature)");
    }
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let sawIhdr = false;
  let sawIend = false;
  let palette: Uint8Array | null = null;
  const idat: Uint8Array[] = [];

  let off = 8;
  while (off + 8 <= bytes.length) {
    const length = readU32(bytes, off);
    const type = readAscii(bytes, off + 4, 4);
    const dataStart = off + 8;
    const dataEnd = dataStart + length;
    if (length > 0x7fffffff || dataEnd + 4 > bytes.length) {
      throw new ImageDiffError("truncated", `truncated: chunk "${type}" declares ${length} bytes past end of file`, {
        chunk: type,
        length,
        bytes: bytes.length,
      });
    }
    if (type === "IHDR") {
      if (sawIhdr) throw new ImageDiffError("bad_chunk", "bad_chunk: duplicate IHDR");
      if (length !== 13) throw new ImageDiffError("bad_chunk", `bad_chunk: IHDR length ${length} != 13`);
      width = readU32(bytes, dataStart);
      height = readU32(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      const compression = bytes[dataStart + 10]!;
      const filterMethod = bytes[dataStart + 11]!;
      const interlace = bytes[dataStart + 12]!;
      if (compression !== 0) throw new ImageDiffError("bad_chunk", `bad_chunk: unknown compression method ${compression}`);
      if (filterMethod !== 0) throw new ImageDiffError("bad_chunk", `bad_chunk: unknown filter method ${filterMethod}`);
      if (interlace !== 0) {
        throw new ImageDiffError("unsupported_interlace", "unsupported_interlace: Adam7 interlacing is not supported", {
          interlace,
        });
      }
      sawIhdr = true;
    } else if (type === "PLTE") {
      if (length === 0 || length % 3 !== 0) {
        throw new ImageDiffError("bad_chunk", `bad_chunk: PLTE length ${length} is not a positive multiple of 3`);
      }
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      idat.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
    off = dataEnd + 4;
  }

  if (!sawIhdr) throw new ImageDiffError("bad_chunk", "bad_chunk: missing IHDR");
  if (!sawIend) throw new ImageDiffError("truncated", "truncated: missing IEND chunk");
  if (width < 1 || height < 1) {
    throw new ImageDiffError("bad_chunk", `bad_chunk: invalid dimensions ${width}x${height}`, { width, height });
  }
  if (width > MAX_DIMENSION || height > MAX_DIMENSION || width * height > MAX_PIXELS) {
    throw new ImageDiffError("too_large", `too_large: ${width}x${height} exceeds the decode limits`, {
      width,
      height,
      maxDimension: MAX_DIMENSION,
      maxPixels: MAX_PIXELS,
    });
  }
  if (bitDepth !== 8) {
    throw new ImageDiffError("unsupported_bit_depth", `unsupported_bit_depth: bit depth ${bitDepth} (only 8 is supported)`, {
      bitDepth,
    });
  }
  if (colorType !== 0 && colorType !== 2 && colorType !== 3 && colorType !== 4 && colorType !== 6) {
    throw new ImageDiffError("unsupported_color_type", `unsupported_color_type: color type ${colorType}`, { colorType });
  }
  if (colorType === 3 && palette === null) {
    throw new ImageDiffError("missing_palette", "missing_palette: indexed PNG has no PLTE chunk");
  }
  if (idat.length === 0) throw new ImageDiffError("bad_chunk", "bad_chunk: no IDAT chunk");

  let rawLength = 0;
  for (const part of idat) rawLength += part.length;
  const compressed = new Uint8Array(rawLength);
  let cursor = 0;
  for (const part of idat) {
    compressed.set(part, cursor);
    cursor += part.length;
  }

  let raw: Uint8Array;
  try {
    raw = new Uint8Array(inflateSync(compressed));
  } catch (e) {
    throw new ImageDiffError("inflate_failed", `inflate_failed: ${e instanceof Error ? e.message : String(e)}`);
  }

  const channels = colorType === 0 || colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 2 ? 3 : 4;
  const expectedScanlineBytes = height * (width * channels + 1);
  const paddedScanlineBytes = raw.length < expectedScanlineBytes ? expectedScanlineBytes - raw.length : 0;
  const pixels = unfilter(raw, width, height, channels);
  const data = expandToRgba(pixels, width, height, colorType as 0 | 2 | 3 | 4 | 6, palette);
  const decoded: DecodedPng = {
    width,
    height,
    bitDepth,
    colorType: colorType as 0 | 2 | 3 | 4 | 6,
    channels,
    data,
  };
  if (paddedScanlineBytes > 0) decoded.paddedScanlineBytes = paddedScanlineBytes;
  return decoded;
}

/**
 * Alias kept for the documented name: decoding is done in one pass (there is
 * no partial/lazy decode path in this module).
 */
export function decodePngLazily(input: Uint8Array): DecodedPng {
  return decodePng(input);
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

function readThreshold(opts: DiffPngOptions | undefined): number {
  const raw = opts?.threshold;
  if (raw === undefined) return 0;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new ImageDiffError("invalid_argument", `invalid_argument: threshold must be a finite number >= 0 (got ${String(raw)})`);
  }
  return raw;
}

function round(value: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

/** Pixel-level diff of two PNG byte buffers. See module header for semantics. */
export function diffPngs(aBuf: Uint8Array, bBuf: Uint8Array, opts: DiffPngOptions = {}): PngDiffResult {
  const threshold = readThreshold(opts);
  const a = decodePng(toBytes(aBuf, "aBuf"));
  const b = decodePng(toBytes(bBuf, "bBuf"));

  if (a.width !== b.width || a.height !== b.height) {
    return {
      sameSize: false,
      width: a.width,
      height: a.height,
      widthB: b.width,
      heightB: b.height,
      changedPixels: 0,
      totalPixels: a.width * a.height,
      pctChanged: 0,
      meanAbsDelta: 0,
      bbox: null,
      threshold,
    };
  }

  const totalPixels = a.width * a.height;
  let changedPixels = 0;
  let deltaSum = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < a.height; y += 1) {
    for (let x = 0; x < a.width; x += 1) {
      const o = (y * a.width + x) * 4;
      const dr = Math.abs(a.data[o]! - b.data[o]!);
      const dg = Math.abs(a.data[o + 1]! - b.data[o + 1]!);
      const db = Math.abs(a.data[o + 2]! - b.data[o + 2]!);
      const da = Math.abs(a.data[o + 3]! - b.data[o + 3]!);
      deltaSum += dr + dg + db + da;
      const maxDelta = Math.max(dr, dg, db, da);
      if (maxDelta > threshold) {
        changedPixels += 1;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }

  return {
    sameSize: true,
    width: a.width,
    height: a.height,
    widthB: b.width,
    heightB: b.height,
    changedPixels,
    totalPixels,
    pctChanged: totalPixels === 0 ? 0 : round((changedPixels / totalPixels) * 100, 4),
    meanAbsDelta: totalPixels === 0 ? 0 : round(deltaSum / (totalPixels * 4), 6),
    bbox: changedPixels === 0 ? null : { minX, minY, maxX, maxY },
    threshold,
  };
}

/** Alias of diffPngs() for callers that read bytes rather than "pngs". */
export function diffPngBytes(aBuf: Uint8Array, bBuf: Uint8Array, opts: DiffPngOptions = {}): PngDiffResult {
  return diffPngs(aBuf, bBuf, opts);
}

/** Diff two base64 PNGs (bare base64 or `data:image/png;base64,...`). */
export function diffPngBase64(aBase64: string, bBase64: string, opts: DiffPngOptions = {}): PngDiffResult {
  return diffPngs(pngBase64ToBytes(aBase64), pngBase64ToBytes(bBase64), opts);
}

export default diffPngs;
