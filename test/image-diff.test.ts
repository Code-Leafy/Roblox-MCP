// Tests for src/analyze/imageDiff.ts: minimal PNG decode (8-bit gray/RGB/
// palette/RGBA, all five row filters, PLTE, typed errors for unsupported or
// corrupt input) and the pixel diff (identical=0, known pixel diff + bbox,
// threshold, dimension mismatch, base64 helpers).
// Every PNG fixture is built in-test by a small encoder (zlib deflate of raw
// scanlines) - no binary files, no fixture downloads.
// Run: npm run build && node --experimental-strip-types --test test/image-diff.test.ts
// Erasable TS only for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import {
  decodePng,
  decodePngLazily,
  diffPngs,
  diffPngBytes,
  diffPngBase64,
  pngBase64ToBytes,
  ImageDiffError,
  isImageDiffError,
  MAX_DIMENSION,
} from "../dist/analyze/imageDiff.js";
import type { ImageDiffErrorCode } from "../dist/analyze/imageDiff.js";

// ---------------------------------------------------------------------------
// In-test PNG encoder
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const body = concat([new Uint8Array(head), data]);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body), 0);
  return concat([body, new Uint8Array(tail)]);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function channelsFor(colorType: number): number {
  if (colorType === 0 || colorType === 3) return 1;
  if (colorType === 2) return 3;
  if (colorType === 4) return 2;
  return 4;
}

interface PngSpec {
  width: number;
  height: number;
  colorType: number;
  /** Raw samples, row-major, channels per pixel. */
  pixels: Uint8Array;
  palette?: Uint8Array;
  bitDepth?: number;
  interlace?: number;
  /** Row filter cycle (values 0..4); default all rows filter 0. */
  filters?: number[];
  /** Force the filter byte on every row (for unsupported-filter tests). */
  rawFilterByte?: number;
  /** Replace the IDAT payload (for corrupt-stream tests). */
  idatOverride?: Uint8Array;
  omitIend?: boolean;
  omitPlte?: boolean;
}

function encodePng(spec: PngSpec): Uint8Array {
  const { width, height, colorType, pixels } = spec;
  const channels = channelsFor(colorType);
  const stride = width * channels;
  const bpp = channels;
  const raw: number[] = [];
  for (let y = 0; y < height; y += 1) {
    const filter = spec.rawFilterByte !== undefined ? spec.rawFilterByte : spec.filters ? spec.filters[y % spec.filters.length]! : 0;
    raw.push(filter & 0xff);
    for (let x = 0; x < stride; x += 1) {
      const value = pixels[y * stride + x]!;
      if (spec.rawFilterByte !== undefined) {
        raw.push(value);
        continue;
      }
      const a = x >= bpp ? pixels[y * stride + x - bpp]! : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + x]! : 0;
      const c = x >= bpp && y > 0 ? pixels[(y - 1) * stride + x - bpp]! : 0;
      let pred: number;
      if (filter === 0) pred = 0;
      else if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else pred = paeth(a, b, c);
      raw.push((value - pred) & 0xff);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = spec.bitDepth ?? 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = spec.interlace ?? 0;

  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parts: Uint8Array[] = [sig, chunk("IHDR", new Uint8Array(ihdr))];
  if (spec.palette && !spec.omitPlte) parts.push(chunk("PLTE", spec.palette));
  const idat = spec.idatOverride ?? new Uint8Array(deflateSync(new Uint8Array(raw)));
  // Split IDAT in two to exercise concatenation.
  const mid = Math.max(1, Math.floor(idat.length / 2));
  parts.push(chunk("IDAT", idat.subarray(0, mid)));
  if (idat.length > mid) parts.push(chunk("IDAT", idat.subarray(mid)));
  if (!spec.omitIend) parts.push(chunk("IEND", new Uint8Array(0)));
  return concat(parts);
}

function expectCode(fn: () => unknown, code: ImageDiffErrorCode): void {
  let caught: unknown = null;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof ImageDiffError, `expected ImageDiffError(${code}), got ${String(caught)}`);
  assert.ok(isImageDiffError(caught));
  assert.equal((caught as ImageDiffError).code, code);
}

// ===========================================================================
// Decode
// ===========================================================================

test("decode: gray, RGB, RGBA, palette expand to RGBA8", () => {
  const gray = decodePng(encodePng({ width: 2, height: 1, colorType: 0, pixels: new Uint8Array([0, 200]) }));
  assert.equal(gray.width, 2);
  assert.equal(gray.height, 1);
  assert.equal(gray.bitDepth, 8);
  assert.equal(gray.colorType, 0);
  assert.equal(gray.channels, 1);
  assert.deepEqual(Array.from(gray.data), [0, 0, 0, 255, 200, 200, 200, 255]);

  const rgb = decodePng(encodePng({ width: 1, height: 1, colorType: 2, pixels: new Uint8Array([1, 2, 3]) }));
  assert.deepEqual(Array.from(rgb.data), [1, 2, 3, 255]);
  assert.equal(rgb.channels, 3);

  const rgba = decodePng(encodePng({ width: 1, height: 1, colorType: 6, pixels: new Uint8Array([9, 8, 7, 6]) }));
  assert.deepEqual(Array.from(rgba.data), [9, 8, 7, 6]);
  assert.equal(rgba.channels, 4);

  const pal = decodePng(
    encodePng({
      width: 2,
      height: 1,
      colorType: 3,
      pixels: new Uint8Array([1, 0]),
      palette: new Uint8Array([255, 0, 0, 0, 255, 0]),
    }),
  );
  assert.equal(pal.channels, 1);
  assert.deepEqual(Array.from(pal.data), [0, 255, 0, 255, 255, 0, 0, 255]);

  // decodePngLazily is the same decoder.
  assert.deepEqual(decodePngLazily(encodePng({ width: 1, height: 1, colorType: 2, pixels: new Uint8Array([1, 2, 3]) })).data, rgb.data);
});

test("decode: all five row filters reconstruct identical pixels", () => {
  const width = 5;
  const height = 4;
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < pixels.length; i += 1) pixels[i] = (i * 37 + 11) & 0xff;
  const baseline = decodePng(encodePng({ width, height, colorType: 6, pixels }));
  assert.deepEqual(Array.from(baseline.data), Array.from(pixels));
  for (const filter of [0, 1, 2, 3, 4]) {
    const decoded = decodePng(encodePng({ width, height, colorType: 6, pixels, filters: [filter] }));
    assert.deepEqual(Array.from(decoded.data), Array.from(pixels), `filter ${filter}`);
  }
  const mixed = decodePng(encodePng({ width, height, colorType: 6, pixels, filters: [0, 1, 2, 3, 4] }));
  assert.deepEqual(Array.from(mixed.data), Array.from(pixels), "mixed filters");
  // 3-channel data through Sub/Paeth too
  const rgbPixels = new Uint8Array(width * height * 3);
  for (let i = 0; i < rgbPixels.length; i += 1) rgbPixels[i] = (i * 53 + 7) & 0xff;
  const rgb0 = decodePng(encodePng({ width, height, colorType: 2, pixels: rgbPixels }));
  const rgb4 = decodePng(encodePng({ width, height, colorType: 2, pixels: rgbPixels, filters: [4, 3, 2, 1] }));
  assert.deepEqual(Array.from(rgb4.data), Array.from(rgb0.data));
});

test("decode errors are typed: signature, truncation, interlace, bit depth, color type, palette, filter, inflate", () => {
  const rgb = encodePng({ width: 2, height: 2, colorType: 2, pixels: new Uint8Array(12) });
  expectCode(() => decodePng(new Uint8Array([1, 2, 3])), "truncated");
  const badSig = rgb.slice();
  badSig[0] = 0;
  expectCode(() => decodePng(badSig), "invalid_signature");
  expectCode(() => decodePng(rgb.subarray(0, rgb.length - 20)), "truncated");
  expectCode(() => decodePng(encodePng({ width: 2, height: 2, colorType: 2, pixels: new Uint8Array(12), omitIend: true })), "truncated");
  expectCode(
    () => decodePng(encodePng({ width: 2, height: 2, colorType: 2, pixels: new Uint8Array(12), interlace: 1 })),
    "unsupported_interlace",
  );
  expectCode(
    () => decodePng(encodePng({ width: 1, height: 1, colorType: 0, pixels: new Uint8Array(2), bitDepth: 16 })),
    "unsupported_bit_depth",
  );
  expectCode(
    () => decodePng(encodePng({ width: 1, height: 1, colorType: 5, pixels: new Uint8Array(2) })),
    "unsupported_color_type",
  );
  expectCode(
    () => decodePng(encodePng({ width: 1, height: 1, colorType: 3, pixels: new Uint8Array([0]), palette: new Uint8Array([1, 2, 3]), omitPlte: true })),
    "missing_palette",
  );
  expectCode(
    () =>
      decodePng(
        encodePng({
          width: 1,
          height: 1,
          colorType: 3,
          pixels: new Uint8Array([5]),
          palette: new Uint8Array([1, 2, 3]),
        }),
      ),
    "bad_palette_index",
  );
  expectCode(
    () => decodePng(encodePng({ width: 2, height: 2, colorType: 2, pixels: new Uint8Array(12), rawFilterByte: 5 })),
    "unsupported_filter",
  );
  expectCode(
    () =>
      decodePng(
        encodePng({
          width: 2,
          height: 2,
          colorType: 2,
          pixels: new Uint8Array(12),
          idatOverride: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
        }),
      ),
    "inflate_failed",
  );
  // invalid argument types
  expectCode(() => decodePng("not bytes" as unknown as Uint8Array), "invalid_argument");
  expectCode(() => decodePng(null as unknown as Uint8Array), "invalid_argument");
  assert.equal(MAX_DIMENSION, 16384);
});

// ===========================================================================
// Diff results
// ===========================================================================

test("identical images: zero changed, zero mean delta, null bbox", () => {
  const png = encodePng({ width: 4, height: 3, colorType: 6, pixels: new Uint8Array(4 * 3 * 4).fill(120) });
  const d = diffPngs(png, png);
  assert.equal(d.sameSize, true);
  assert.equal(d.width, 4);
  assert.equal(d.height, 3);
  assert.equal(d.totalPixels, 12);
  assert.equal(d.changedPixels, 0);
  assert.equal(d.pctChanged, 0);
  assert.equal(d.meanAbsDelta, 0);
  assert.equal(d.bbox, null);
  assert.equal(d.threshold, 0);
  // diffPngBytes / diffPngBase64 agree
  assert.deepEqual(diffPngBytes(png, png), d);
  assert.deepEqual(diffPngBase64(Buffer.from(png).toString("base64"), Buffer.from(png).toString("base64")), d);
  assert.deepEqual(
    diffPngBase64(`data:image/png;base64,${Buffer.from(png).toString("base64")}`, Buffer.from(png).toString("base64")),
    d,
  );
});

test("RGB: one changed pixel gives exact counts, pct, mean delta and bbox", () => {
  const a = encodePng({ width: 3, height: 2, colorType: 2, pixels: new Uint8Array(3 * 2 * 3) });
  const bPixels = new Uint8Array(3 * 2 * 3);
  bPixels[(1 * 3 + 1) * 3] = 255; // pixel (1,1) red channel
  const b = encodePng({ width: 3, height: 2, colorType: 2, pixels: bPixels });
  const d = diffPngs(a, b);
  assert.equal(d.sameSize, true);
  assert.equal(d.totalPixels, 6);
  assert.equal(d.changedPixels, 1);
  assert.equal(d.pctChanged, 16.6667);
  assert.equal(d.meanAbsDelta, 10.625); // 255 / (6 pixels * 4 channels)
  assert.deepEqual(d.bbox, { minX: 1, minY: 1, maxX: 1, maxY: 1 });
  // symmetric
  assert.deepEqual(diffPngs(b, a), d);
});

test("RGBA: alpha-only changes count; bbox spans the changed region", () => {
  const a = encodePng({ width: 3, height: 3, colorType: 6, pixels: new Uint8Array(3 * 3 * 4).fill(255) });
  const bPixels = new Uint8Array(3 * 3 * 4).fill(255);
  bPixels[(0 * 3 + 0) * 4 + 3] = 127; // (0,0) alpha
  bPixels[(1 * 3 + 1) * 4 + 3] = 127; // (1,1) alpha
  const b = encodePng({ width: 3, height: 3, colorType: 6, pixels: bPixels });
  const d = diffPngs(a, b);
  assert.equal(d.changedPixels, 2);
  assert.deepEqual(d.bbox, { minX: 0, minY: 0, maxX: 1, maxY: 1 });
  assert.equal(d.pctChanged, 22.2222); // 2/9
  assert.equal(d.meanAbsDelta, 7.111111); // (128+128)/(9*4)
});

test("gray: single pixel change detected", () => {
  const a = encodePng({ width: 2, height: 2, colorType: 0, pixels: new Uint8Array([0, 10, 20, 30]) });
  const b = encodePng({ width: 2, height: 2, colorType: 0, pixels: new Uint8Array([0, 10, 20, 40]) });
  const d = diffPngs(a, b);
  assert.equal(d.changedPixels, 1);
  assert.deepEqual(d.bbox, { minX: 1, minY: 1, maxX: 1, maxY: 1 });
  // Gray expands to R=G=B, so a delta of 10 counts on 3 channels: 30/(4 pixels*4 channels).
  assert.equal(d.meanAbsDelta, 1.875);
});

test("palette: index change maps through PLTE", () => {
  const palette = new Uint8Array([255, 0, 0, 0, 255, 0]);
  const a = encodePng({ width: 2, height: 1, colorType: 3, pixels: new Uint8Array([0, 1]), palette });
  const b = encodePng({ width: 2, height: 1, colorType: 3, pixels: new Uint8Array([1, 1]), palette });
  const d = diffPngs(a, b);
  assert.equal(d.changedPixels, 1);
  assert.deepEqual(d.bbox, { minX: 0, minY: 0, maxX: 0, maxY: 0 });
  assert.equal(d.meanAbsDelta, 63.75); // 510/(2*4)
});

test("threshold: deltas <= threshold are not changes; threshold does not change meanAbsDelta", () => {
  const a = encodePng({ width: 2, height: 1, colorType: 2, pixels: new Uint8Array(6) });
  const bPixels = new Uint8Array(6);
  bPixels[0] = 5;
  const b = encodePng({ width: 2, height: 1, colorType: 2, pixels: bPixels });
  const strict = diffPngs(a, b, { threshold: 0 });
  assert.equal(strict.changedPixels, 1);
  assert.equal(strict.meanAbsDelta, 0.625); // 5/(2*4)
  const equal = diffPngs(a, b, { threshold: 5 });
  assert.equal(equal.changedPixels, 0);
  assert.equal(equal.bbox, null);
  assert.equal(equal.pctChanged, 0);
  assert.equal(equal.meanAbsDelta, 0.625);
  assert.equal(equal.threshold, 5);
  const below = diffPngs(a, b, { threshold: 4 });
  assert.equal(below.changedPixels, 1);
  // threshold validated
  expectCode(() => diffPngs(a, b, { threshold: -1 }), "invalid_argument");
  expectCode(() => diffPngs(a, b, { threshold: Number.NaN }), "invalid_argument");
  expectCode(() => diffPngs("x" as unknown as Uint8Array, b), "invalid_argument");
});

test("dimension mismatch returns sameSize:false (does not throw)", () => {
  const a = encodePng({ width: 2, height: 3, colorType: 2, pixels: new Uint8Array(2 * 3 * 3) });
  const b = encodePng({ width: 3, height: 2, colorType: 2, pixels: new Uint8Array(3 * 2 * 3) });
  const d = diffPngs(a, b);
  assert.equal(d.sameSize, false);
  assert.equal(d.width, 2);
  assert.equal(d.height, 3);
  assert.equal(d.widthB, 3);
  assert.equal(d.heightB, 2);
  assert.equal(d.changedPixels, 0);
  assert.equal(d.pctChanged, 0);
  assert.equal(d.meanAbsDelta, 0);
  assert.equal(d.bbox, null);
  assert.equal(d.totalPixels, 6); // image A's pixel count; nothing was compared
});

test("Cand1/Tier-A regression: screenshot_diff path (base64) single-pixel change + height-only mismatch", () => {
  // Tier-A live pass only diffed an image against itself (0 changed). Pin the
  // two paths it left untested through diffPngBase64, the exact helper the
  // screenshot_diff tool handler calls: one changed RGBA pixel, and a
  // same-width/different-height pair (must be sameSize:false, not a throw,
  // and not mistaken for "identical").
  const a = encodePng({ width: 2, height: 2, colorType: 6, pixels: new Uint8Array(16).fill(200) });
  const bPix = new Uint8Array(16).fill(200);
  bPix[3] = 199; // pixel (0,0) alpha differs by 1
  const b = encodePng({ width: 2, height: 2, colorType: 6, pixels: bPix });
  const d = diffPngBase64(Buffer.from(a).toString("base64"), Buffer.from(b).toString("base64"));
  assert.equal(d.sameSize, true);
  assert.equal(d.changedPixels, 1);
  assert.deepEqual(d.bbox, { minX: 0, minY: 0, maxX: 0, maxY: 0 });
  assert.equal(d.meanAbsDelta, 0.0625); // 1 / (4 pixels * 4 channels)
  const taller = encodePng({ width: 2, height: 3, colorType: 6, pixels: new Uint8Array(24).fill(200) });
  const m = diffPngBase64(Buffer.from(a).toString("base64"), Buffer.from(taller).toString("base64"), { threshold: 7 });
  assert.equal(m.sameSize, false);
  assert.equal(m.width, 2);
  assert.equal(m.height, 2);
  assert.equal(m.widthB, 2);
  assert.equal(m.heightB, 3);
  assert.equal(m.changedPixels, 0);
  assert.equal(m.pctChanged, 0);
  assert.equal(m.meanAbsDelta, 0);
  assert.equal(m.bbox, null);
  assert.equal(m.threshold, 7);
});

test("base64 helpers: data URL, bare base64, invalid input", () => {
  const a = encodePng({ width: 1, height: 1, colorType: 2, pixels: new Uint8Array([0, 0, 0]) });
  const b = encodePng({ width: 1, height: 1, colorType: 2, pixels: new Uint8Array([255, 255, 255]) });
  const a64 = Buffer.from(a).toString("base64");
  const b64 = Buffer.from(b).toString("base64");
  assert.deepEqual(Array.from(pngBase64ToBytes(a64)), Array.from(a));
  assert.deepEqual(Array.from(pngBase64ToBytes(`data:image/png;base64,${a64}`)), Array.from(a));
  const d = diffPngBase64(a64, `data:image/png;base64,${b64}`);
  assert.equal(d.changedPixels, 1);
  assert.equal(d.meanAbsDelta, 191.25); // (255*3)/4
  assert.deepEqual(d.bbox, { minX: 0, minY: 0, maxX: 0, maxY: 0 });
  expectCode(() => pngBase64ToBytes(""), "invalid_argument");
  expectCode(() => diffPngBase64(123 as unknown as string, b64), "invalid_argument");
});
