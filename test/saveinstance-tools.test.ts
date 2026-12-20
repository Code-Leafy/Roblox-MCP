// saveinstance_export / saveinstance_retrieve host-side wiring tests
// (frozen design docs/research/saveinstance/serializer-design.md §5/§6/§9,
// D4/D11). Mocked bridge jobs drive the real tool handlers from dist/; the
// ACCURACY GATE is the independent spec parser below: it is written from the
// MIT rbx-dom binary-format facts (32-byte header, chunk framing, INST/PROP/
// PRNT/END, referent delta+transform+byte-interleave) and shares no code with
// roblox/loader.lua. A fixture the parser rejects fails the suite.
// Run: npm run build && node --experimental-strip-types --test test/saveinstance-tools.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { registerTools } from "../dist/tools.js";
import { VirtualFS } from "../dist/host/vfs.js";
import { createBridge, BRIDGE_PROTOCOL_VERSION } from "../dist/bridge.js";
import { ScriptLibrary } from "../dist/multi/scriptLibrary.js";
import { ResultCache } from "../dist/perf/cache.js";
import { GameProfileStore } from "../dist/analyze/profile.js";
import { RemoteShadowStore } from "../dist/multi/remoteShadow.js";
import { ScriptCorpus } from "../dist/multi/corpus.js";
import { TOOL_REQUIREMENTS, evaluateTool } from "../dist/probe/requirements.js";
import { extractSaveinstanceBytecode, parseEmbeddedBytecode } from "../dist/host/saveinstanceBytecode.js";

interface ToolResultLike {
  content: { type: string; text?: string; data?: string; mimeType?: string }[];
  isError?: boolean;
}
type Handler = (args: Record<string, unknown>) => Promise<ToolResultLike>;
interface Call { kind: string; payload: Record<string, unknown>; third?: unknown }

function textOf(result: ToolResultLike): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}
function sha256Buf(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

// ---------------------------------------------------------------------------
// Independent spec fixture ENCODER (rbx-dom binary.md facts, written for this
// test — NOT derived from the loader's Luau). Layout asserted by the parser:
//   header: "<roblox!" + 89 FF 0D 0A 1A 0A, u16 version 0,
//           i32 class count, i32 instance count, 8 reserved zero bytes
//   chunk:  4-byte name (NUL-padded), u32 LE compressed len = 0 (v1
//           uncompressed), u32 LE uncompressed len, u32 LE reserved 0, data
//   SSTR:   u32 version 0, u32 count, per entry 16-byte hash + u32 len + bytes
//   INST:   u32 class id, str class name, u8 service flag, u32 instance
//           count, referent array; service form appends one 0x01 per instance
//   PROP:   u32 class id, str name, u8 type id, value column (count MUST
//           equal the INST instance count for that class)
//   PRNT:   u8 version 0, u32 pair count, child referents, parent referents
//   END:    "</roblox>" (9 bytes) — final 25 bytes of the file
// Referents: delta accumulation from 0, transform x>=0 ? 2x : 2|x|-1,
// written big-endian u32 then byte-interleaved across the array.
// ---------------------------------------------------------------------------
function u32le(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
}
function strBytes(s: string): Buffer {
  const body = Buffer.from(s, "latin1");
  return Buffer.concat([u32le(body.length), body]);
}
function encodeReferents(refs: number[]): Buffer {
  const count = refs.length;
  const be: Buffer[] = [];
  let prev = 0;
  for (const r of refs) {
    const delta = r - prev;
    prev = r;
    const t = delta >= 0 ? 2 * delta : -2 * delta - 1;
    const b = Buffer.alloc(4);
    b.writeUInt32BE(t >>> 0, 0);
    be.push(b);
  }
  const out = Buffer.alloc(count * 4);
  for (let byteIdx = 0; byteIdx < 4; byteIdx++) {
    for (let i = 0; i < count; i++) out[byteIdx * count + i] = be[i]![byteIdx]!;
  }
  return out;
}
function chunk(name: string, data: Buffer): Buffer {
  const nameBuf = Buffer.alloc(4);
  nameBuf.write(name, 0, "latin1");
  return Buffer.concat([nameBuf, u32le(0), u32le(data.length), u32le(0), data]);
}

const ALL_BYTES = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

interface SpecClass { id: number; name: string; service: boolean; refs: number[] }
const SPEC_CLASSES: SpecClass[] = [
  { id: 0, name: "Folder", service: false, refs: [0] },
  { id: 1, name: "Part", service: false, refs: [1, 2] },
  { id: 2, name: "Attachment", service: false, refs: [3] },
];
const SPEC_PARENTS: Record<number, number> = { 0: -1, 1: 0, 2: 0, 3: 1 };
const SPEC_PRNT_ORDER = [3, 1, 2, 0]; // depth-first post-order

function buildSpecFixture(): Buffer {
  const parts: Buffer[] = [];
  const header = Buffer.concat([
    Buffer.from("<roblox!", "latin1"),
    Buffer.from([0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0, 0]), // u16 version 0
    u32le(SPEC_CLASSES.length),
    u32le(4),
    Buffer.alloc(8),
  ]);
  parts.push(header);
  // SSTR: "" at index 0 plus one shared string; zero hash fields (v1 deviation).
  const sstrParts: Buffer[] = [u32le(0), u32le(2)];
  for (const s of ["", "RootFolder"]) {
    sstrParts.push(Buffer.alloc(16), strBytes(s));
  }
  parts.push(chunk("SSTR", Buffer.concat(sstrParts)));
  // Per class: INST then its PROP chunks.
  const propsByClass: Record<number, Array<{ name: string; typeId: number; data: Buffer }>> = {
    0: [
      { name: "Name", typeId: 0x01, data: strBytes("RootFolder") },
      { name: "Archivable", typeId: 0x02, data: Buffer.from([1]) },
    ],
    1: [
      // Name column: plain ASCII + a string holding every byte 0x00-0xFF.
      { name: "Name", typeId: 0x01, data: Buffer.concat([strBytes("BlockA"), strBytes(ALL_BYTES.toString("latin1"))]) },
      { name: "Anchored", typeId: 0x02, data: Buffer.from([1, 0]) },
    ],
    2: [
      { name: "Name", typeId: 0x01, data: strBytes("Joint") },
    ],
  };
  for (const cls of SPEC_CLASSES) {
    const instParts: Buffer[] = [
      u32le(cls.id), strBytes(cls.name), Buffer.from([cls.service ? 1 : 0]),
      u32le(cls.refs.length), encodeReferents(cls.refs),
    ];
    if (cls.service) instParts.push(Buffer.alloc(cls.refs.length, 1));
    parts.push(chunk("INST", Buffer.concat(instParts)));
    for (const prop of propsByClass[cls.id] ?? []) {
      parts.push(chunk("PROP", Buffer.concat([u32le(cls.id), strBytes(prop.name), Buffer.from([prop.typeId]), prop.data])));
    }
  }
  const prntData = Buffer.concat([
    Buffer.from([0]),
    u32le(SPEC_PRNT_ORDER.length),
    encodeReferents(SPEC_PRNT_ORDER),
    encodeReferents(SPEC_PRNT_ORDER.map((r) => SPEC_PARENTS[r]!)),
  ]);
  parts.push(chunk("PRNT", prntData));
  parts.push(chunk("END", Buffer.from("</roblox>", "latin1")));
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------
// Independent spec PARSER (shares no code with the fixture encoder above
// beyond the spec facts: it re-derives counts, referents, PROP column sizes
// and PRNT pairing purely by walking the bytes).
// ---------------------------------------------------------------------------
interface ParsedProp { classId: number; name: string; typeId: number; count: number; stringValues?: Buffer[] }
interface ParsedFile {
  classCount: number; instanceCount: number;
  classes: Map<number, { name: string; service: boolean; refs: number[] }>;
  props: ParsedProp[]; prnt: Array<readonly [number, number]>;
  sstr: Buffer[]; chunkNames: string[];
}
class SpecParseError extends Error {}
function fail(msg: string): never { throw new SpecParseError(msg); }

function decodeReferents(data: Buffer, pos: number, count: number): { refs: number[]; next: number } {
  if (pos + count * 4 > data.length) fail(`referent array overruns chunk (${count} refs at ${pos})`);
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
  if (pos + 4 > data.length) fail("string length overruns chunk");
  const len = data.readUInt32LE(pos);
  if (pos + 4 + len > data.length) fail("string body overruns chunk");
  return { value: Buffer.from(data.subarray(pos + 4, pos + 4 + len)), next: pos + 4 + len };
}

// Test-local raw LZ4 block decoder (written from the LZ4 block format
// facts for this parser — deliberately NOT the production codec in
// src/host/lz4Block.ts, so a production encoder bug cannot hide behind a
// matching decoder bug). Strict: exact expected size, input consumed
// exactly, offsets in [1, produced]. Malformed input -> SpecParseError.
function lz4DecodeLocal(body: Buffer, expectedLen: number): Buffer {
  const out = Buffer.alloc(expectedLen);
  let ip = 0;
  let op = 0;
  if (body.length === 0) fail("lz4: empty compressed body");
  for (;;) {
    if (ip >= body.length) fail("lz4: truncated token");
    const token = body[ip++]!;
    let litLen = token >>> 4;
    if (litLen === 15) {
      let b = 0;
      do {
        if (ip >= body.length) fail("lz4: truncated literal-length extension");
        b = body[ip++]!;
        litLen += b;
      } while (b === 255);
    }
    if (ip + litLen > body.length) fail("lz4: literals overrun input");
    if (op + litLen > expectedLen) fail("lz4: decoded output overruns expected length (literals)");
    body.copy(out, op, ip, ip + litLen);
    ip += litLen;
    op += litLen;
    if (ip === body.length) break; // final literals-only sequence
    if (ip + 2 > body.length) fail("lz4: truncated match offset");
    const offset = body[ip]! | (body[ip + 1]! << 8);
    ip += 2;
    if (offset === 0 || offset > op) fail("lz4: match offset out of range");
    let matchLen = token & 0x0f;
    if (matchLen === 15) {
      let b = 0;
      do {
        if (ip >= body.length) fail("lz4: truncated match-length extension");
        b = body[ip++]!;
        matchLen += b;
      } while (b === 255);
    }
    matchLen += 4;
    if (op + matchLen > expectedLen) fail("lz4: decoded output overruns expected length (match)");
    let srcPos = op - offset;
    for (let i = 0; i < matchLen; i++) out[op++] = out[srcPos++]!;
  }
  if (ip !== body.length) fail("lz4: trailing bytes after final sequence");
  if (op !== expectedLen) fail(`lz4: decoded ${op} bytes, expected ${expectedLen}`);
  return out;
}

function parseSpecBinary(buf: Buffer): ParsedFile {
  if (buf.length < 32) fail("file shorter than 32-byte header");
  const magic = Buffer.from("<roblox!", "latin1");
  if (!buf.subarray(0, 8).equals(magic)) fail("bad <roblox! magic");
  const sig = [0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 6; i++) if (buf[8 + i] !== sig[i]) fail(`bad signature byte ${i}`);
  if (buf.readUInt16LE(14) !== 0) fail("header version must be 0");
  const classCount = buf.readInt32LE(16);
  const instanceCount = buf.readInt32LE(20);
  for (let i = 24; i < 32; i++) if (buf[i] !== 0) fail(`reserved header byte ${i} must be zero`);
  if (classCount < 0 || instanceCount < 0) fail("negative header counts");

  const classes = new Map<number, { name: string; service: boolean; refs: number[] }>();
  const props: ParsedProp[] = [];
  const sstr: Buffer[] = [];
  const chunkNames: string[] = [];
  let prnt: Array<readonly [number, number]> = [];
  let sawPrnt = false;
  let pos = 32;
  let ended = false;
  while (pos < buf.length) {
    if (ended) fail("trailing bytes after END chunk");
    if (pos + 16 > buf.length) fail(`chunk header overruns file at ${pos}`);
    const name = buf.subarray(pos, pos + 4).toString("latin1").replace(/\0+$/, "");
    const compLen = buf.readUInt32LE(pos + 4);
    const uncompLen = buf.readUInt32LE(pos + 8);
    const reserved = buf.readUInt32LE(pos + 12);
    if (reserved !== 0) fail(`${name}: chunk reserved field must be 0`);
    // Dual-mode walk (fidelity2-lz4-design §7): compLen==0 -> body is the
    // chunk data; otherwise bodyLen=compLen and the body is a raw LZ4
    // block decoding to exactly uncompLen bytes (ZSTD-magic bodies are
    // labelled unsupported_zstd, never fed to the LZ4 decoder).
    const bodyLen = compLen === 0 ? uncompLen : compLen;
    if (pos + 16 + bodyLen > buf.length) fail(`${name}: chunk body overruns file`);
    const body = buf.subarray(pos + 16, pos + 16 + bodyLen);
    let data: Buffer;
    if (compLen === 0) {
      data = Buffer.from(body);
    } else {
      if (name === "END") fail("END: compressed END chunk is never legal");
      if (bodyLen >= 4 && body[0] === 0x28 && body[1] === 0xb5 && body[2] === 0x2f && body[3] === 0xfd) {
        fail(`unsupported_zstd: ${name} chunk body carries the ZSTD magic`);
      }
      data = lz4DecodeLocal(Buffer.from(body), uncompLen);
    }
    chunkNames.push(name);
    if (name === "SSTR") {
      if (data.readUInt32LE(0) !== 0) fail("SSTR version must be 0");
      const count = data.readUInt32LE(4);
      let p = 8;
      for (let i = 0; i < count; i++) {
        p += 16; // hash field (unused by readers)
        const s = readStr(data, p);
        sstr.push(s.value);
        p = s.next;
      }
      if (p !== data.length) fail("SSTR has trailing bytes");
    } else if (name === "INST") {
      const classId = data.readUInt32LE(0);
      const nm = readStr(data, 4);
      let p = nm.next;
      if (p >= data.length) fail("INST missing service flag");
      const service = data[p] === 1;
      if (data[p] !== 0 && data[p] !== 1) fail("INST service flag must be 0 or 1");
      p += 1;
      if (p + 4 > data.length) fail("INST missing instance count");
      const count = data.readUInt32LE(p);
      p += 4;
      const dec = decodeReferents(data, p, count);
      p = dec.next;
      if (service) {
        if (p + count > data.length) fail("INST service markers overrun chunk");
        for (let i = 0; i < count; i++) if (data[p + i] !== 1) fail("INST service marker must be 0x01");
        p += count;
      }
      if (p !== data.length) fail("INST has trailing bytes");
      if (classes.has(classId)) fail(`duplicate INST for class ${classId}`);
      classes.set(classId, { name: nm.value.toString("latin1"), service, refs: dec.refs });
    } else if (name === "PROP") {
      const classId = data.readUInt32LE(0);
      const nm = readStr(data, 4);
      let p = nm.next;
      if (p >= data.length) fail("PROP missing type id");
      const typeId = data[p]!;
      p += 1;
      let count = 0;
      let stringValues: Buffer[] | undefined;
      if (typeId === 0x01) {
        stringValues = [];
        while (p < data.length) {
          const s = readStr(data, p);
          stringValues.push(s.value);
          p = s.next;
          count++;
        }
      } else if (typeId === 0x02) {
        count = data.length - p;
        p = data.length;
      } else if (typeId === 0x03) {
        const rest = data.length - p;
        if (rest % 4 !== 0) fail("PROP Int32 column byte count not divisible by 4");
        count = rest / 4;
        p = data.length;
      } else {
        fail(`PROP type id 0x${typeId.toString(16)} unsupported by this spec parser (fixture types only)`);
      }
      props.push({ classId, name: nm.value.toString("latin1"), typeId, count, stringValues });
    } else if (name === "PRNT") {
      if (sawPrnt) fail("duplicate PRNT chunk");
      sawPrnt = true;
      if (data[0] !== 0) fail("PRNT version must be 0");
      const count = data.readUInt32LE(1);
      const children = decodeReferents(data, 5, count);
      const parents = decodeReferents(data, children.next, count);
      if (parents.next !== data.length) fail("PRNT has trailing bytes");
      prnt = children.refs.map((c, i) => [c, parents.refs[i]!] as const);
    } else if (name === "END") {
      if (!data.equals(Buffer.from("</roblox>", "latin1"))) fail("END payload must be </roblox>");
      ended = true;
    } else {
      fail(`unknown chunk "${name}"`);
    }
    pos += 16 + bodyLen;
  }
  if (!ended) fail("missing END terminator");
  if (!sawPrnt) fail("missing PRNT chunk");
  if (pos !== buf.length) fail("file length mismatch after walk");
  return { classCount, instanceCount, classes, props, prnt, sstr, chunkNames };
}

function assertSpecInvariants(parsed: ParsedFile): void {
  assert.equal(parsed.classes.size, parsed.classCount, "INST class count == header class count");
  let total = 0;
  const allRefs = new Set<number>();
  for (const cls of parsed.classes.values()) {
    total += cls.refs.length;
    for (const r of cls.refs) {
      assert.ok(!allRefs.has(r), `referent ${r} declared twice`);
      allRefs.add(r);
    }
  }
  assert.equal(total, parsed.instanceCount, "sum of INST counts == header instance count");
  for (const prop of parsed.props) {
    const cls = parsed.classes.get(prop.classId);
    assert.ok(cls, `PROP ${prop.name} references unknown class ${prop.classId}`);
    assert.equal(prop.count, cls.refs.length, `PROP ${prop.name} count must equal INST count for class ${cls.name}`);
  }
  assert.equal(parsed.prnt.length, parsed.instanceCount, "PRNT pairs == instance count");
  const childSeen = new Set<number>();
  for (const [child, parent] of parsed.prnt) {
    assert.ok(allRefs.has(child), `PRNT child ${child} is a declared referent`);
    assert.ok(parent === -1 || allRefs.has(parent), `PRNT parent ${parent} is -1 or a declared referent`);
    assert.ok(!childSeen.has(child), `PRNT child ${child} appears twice`);
    childSeen.add(child);
  }
  assert.deepEqual([...childSeen].sort((a, b) => a - b), [...allRefs].sort((a, b) => a - b), "PRNT covers every referent exactly once");
}

// ---------------------------------------------------------------------------
// Tool harness (fake bridge/server in the pattern of tools-wiring.test.ts)
// ---------------------------------------------------------------------------
interface SetupOpts { present?: Record<string, string> }
async function setup(t: { after: (fn: () => Promise<void>) => void }, opts: SetupOpts = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "rblx-si-tools-"));
  const candDir = path.join(dir, "cand");
  await mkdir(candDir, { recursive: true });
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const calls: Call[] = [];
  const progressById = new Map<string, Record<string, unknown>>();
  let caps: Record<string, unknown> | null = {
    executor: "fake-executor", scannedAt: "2026-12-20T00:00:00.000Z",
    present: opts.present ?? { saveinstance: "function", decompile: "function" },
    missing: [],
  };
  const fixture = buildSpecFixture();
  const bridge = {
    async submitJob(kind: string, payload: Record<string, unknown> = {}, third?: unknown) {
      calls.push({ kind, payload, third });
      if (kind !== "saveinstance_export") return { ok: true, value: { kind, payloadEcho: payload } };
      const root = String(payload.root ?? "");
      const exportId = String(payload.exportId ?? "");
      if (root === "sim:timeout") {
        progressById.set(exportId, { exportId, phase: "serialize", instancesDone: 3, instancesTotal: 4, bytesWritten: 321, elapsedMs: 40 });
        return { ok: false, error: 'job "saveinstance_export" (job_9) timed out after 5000ms waiting for Roblox client result' };
      }
      if (root === "sim:loader-fail") {
        return {
          ok: true,
          value: {
            ok: false, code: "too_large", reason: "max_instances", exportId, engine: "builtin",
            attempts: [{ engine: "builtin", outcome: "failed", detail: "max_instances" }],
            partial: { artifactPath: ".roblox-mcp/exports/x.rbxm.partial", bytesWritten: 42 },
            histogram: { total: 10, counted: 10, capped: false, byClass: { Folder: 1 } },
            progress: { phase: "enumerate", instancesDone: 10, instancesTotal: null, bytesWritten: 42, elapsedMs: 5 },
          },
        };
      }
      if (payload.engine === "executor") {
        return {
          ok: true,
          value: {
            ok: true, exportId, engine: "executor", transport: "executor-fs", format: payload.format,
            correlation: "mtime-window", complete: true,
            attempts: [{ engine: "executor", outcome: "ok" }],
          },
        };
      }
      if (root === "sim:counters") {
        // B1 loader shape: always-on Content 0x22 + AttributesSerialize +
        // honest Terrain counters, complete:false because Tier-2 loss occurred.
        const artifactPath = path.join(candDir, `${exportId}.rbxl`);
        writeFileSync(artifactPath, fixture);
        return {
          ok: true,
          value: {
            ok: true, exportId, engine: "builtin", transport: "fs", format: "binary",
            compression: "none", sstrHash: "zero", complete: false,
            artifactPath, artifactName: `${exportId}.rbxl`, sizeBytes: fixture.length, sha256: null,
            instancesEnumerated: 4, instancesWritten: 4, classes: 3,
            props: { written: 17, discoveredExtra: 0 },
            attrsEncoded: 5,
            scripts: {
              total: 3, decompiled: 2, placeholders: { decompile_failed: 1 },
              bytecodeStored: 0, serverAbsent: 1, dedupHits: 2,
            },
            skipped: {
              tier2Deferred: { content: 3, terrainVoxel: 1, terrainExpanded: 2, materialColors: 4, unionMesh: 0 },
              attributes: 0,
              attributesDetail: { readFailed: 0, unsupported: {}, invalidName: 0, capped: { count: 0, stringBytes: 0, keypoints: 0 } },
              propReadFailed: 0, typeMismatch: 0, hiddenReadFailed: 0, unknownClass: 1, vanished: 0,
            },
            elapsedMs: 42,
            attempts: [{ engine: "builtin", outcome: "ok" }],
          },
        };
      }
      const artifactPath = path.join(candDir, `${exportId}.rbxl`);
      writeFileSync(artifactPath, fixture);
      return {
        ok: true,
        value: {
          ok: true, exportId, engine: "builtin", transport: "fs", format: "binary",
          compression: "none", sstrHash: "zero", complete: true,
          artifactPath, artifactName: `${exportId}.rbxl`, sizeBytes: fixture.length, sha256: null,
          instancesEnumerated: 4, instancesWritten: 4, classes: 3,
          attempts: [{ engine: "builtin", outcome: "ok" }],
        },
      };
    },
    async submitJobMulti(kind: string, payload: unknown = {}) {
      calls.push({ kind, payload: payload as Record<string, unknown> });
      return [{ key: "Solara#1", ok: true, result: { ok: true, value: "multi" } }];
    },
    getCapabilities() { return caps; },
    setCapabilities(r: unknown) { caps = r as Record<string, unknown>; return caps; },
    clientStatus() {
      return {
        clientKey: "Solara#1", executor: "fake-executor", connected: true,
        clients: [{ clientKey: "Solara#1", executor: "fake-executor", selected: true }],
      };
    },
    listClients() { return [{ clientKey: "Solara#1", executor: "fake-executor", selected: true }]; },
    getLogs() { return []; },
    metrics() { return { startedAt: 1, uptimeMs: 1, jobs: { submitted: 1, completed: 1, failed: 0, timedOut: 0 }, polls: 1, delivery: {}, bytes: { inApprox: 0, outApprox: 0 }, sessions: 1 }; },
    getSaveinstanceProgress(id: string) { return progressById.get(id); },
  };

  const exportsVfs = new VirtualFS(path.join(dir, "exports-vfs"));
  const handlers = new Map<string, Handler>();
  const fakeServer = {
    registerTool(name: string, cfg: { inputSchema: Record<string, unknown> }, handler: Handler) {
      handlers.set(name, handler);
      void cfg;
      return { enabled: true, enable() { this.enabled = true; }, disable() { this.enabled = false; } };
    },
    registerResource() {
      return { enabled: true, enable() { this.enabled = true; }, disable() { this.enabled = false; } };
    },
  };
  registerTools(fakeServer as unknown as never, bridge as unknown as never, {
    platform: "win32",
    library: new ScriptLibrary({ bridge: bridge as never, storeDir: dir, env: {} }) as never,
    cache: new ResultCache<unknown>() as never,
    gameProfileStore: new GameProfileStore({ dir: path.join(dir, "profiles") }) as never,
    remoteShadowStore: new RemoteShadowStore() as never,
    corpus: new ScriptCorpus({ vfs: new VirtualFS(path.join(dir, "corpus")) }) as never,
    exportsVfs: exportsVfs as never,
  });
  return { handlers, calls, dir, candDir, exportsVfs, bridge, fixture };
}

function lastSiCall(calls: Call[]): Call {
  const c = [...calls].reverse().find((x) => x.kind === "saveinstance_export");
  assert.ok(c, "expected a saveinstance_export dispatch");
  return c;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
test("D11: saveinstance_export always listed pre-connect, no caps/probes gate", () => {
  const req = TOOL_REQUIREMENTS.saveinstance_export;
  assert.equal(req.kind, "client-job");
  assert.equal(req.alwaysListed, true);
  assert.equal(req.capabilities, undefined);
  assert.equal(req.probes, undefined);
  const ev = evaluateTool(req, { platform: "win32", clientPresent: false, present: null });
  assert.equal(ev.enabled, true, ev.reasons.join("; "));
});

test("independent spec parser: fixture header/framing/INST/PROP/PRNT/END invariants", () => {
  const buf = buildSpecFixture();
  // Hand-computed referent encoding anchor (independent of both implementations):
  // refs [0,1,2,3] -> deltas 0,1,1,1 -> transforms 0,2,2,2 -> u32BE -> interleave.
  assert.deepEqual(
    [...encodeReferents([0, 1, 2, 3])],
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 2, 2],
    "referent interleave matches hand-computed spec bytes",
  );
  const parsed = parseSpecBinary(buf);
  assertSpecInvariants(parsed);
  assert.equal(parsed.classCount, 3);
  assert.equal(parsed.instanceCount, 4);
  assert.deepEqual(parsed.chunkNames, ["SSTR", "INST", "PROP", "PROP", "INST", "PROP", "PROP", "INST", "PROP", "PRNT", "END"]);
  assert.deepEqual(parsed.classes.get(1)?.refs, [1, 2], "Part referents decoded by accumulation");
  const partName = parsed.props.find((p) => p.classId === 1 && p.name === "Name");
  assert.ok(partName?.stringValues, "string column values decoded");
  assert.ok(partName.stringValues[1]!.equals(ALL_BYTES), "0x00-0xFF string value survives byte-identical");
  const parenting = new Map(parsed.prnt);
  assert.deepEqual(
    Object.fromEntries([...parenting.entries()].sort((a, b) => a[0] - b[0])),
    SPEC_PARENTS,
    "PRNT child->parent pairing matches the spec tree",
  );
  // Final 25 bytes are the well-formed END chunk (what retrieve R5 checks).
  const tail = buf.subarray(buf.length - 25);
  assert.equal(tail.subarray(0, 4).toString("latin1"), "END\0");
  assert.equal(tail.readUInt32LE(4), 0);
  assert.equal(tail.readUInt32LE(8), 9);
  assert.equal(tail.subarray(16).toString("latin1"), "</roblox>");
  // The parser must REJECT corrupt variants (not just accept our own bytes).
  assert.throws(() => parseSpecBinary(buf.subarray(0, buf.length - 1)), SpecParseError, "truncated END rejected");
  const badPropCount = buildSpecFixture();
  assert.throws(() => {
    const p = parseSpecBinary(badPropCount);
    // Corrupt one Bool PROP by rebuilding it with a short column would change
    // offsets; instead assert the invariant checker catches a count mismatch
    // directly on a mutated parse result.
    p.props[0]!.count = 99;
    assertSpecInvariants(p);
  }, /count must equal INST count/, "PROP/INST count mismatch rejected");
});

test("export: clamps caps, derives bridge timeout, success persists R4 record", async (t) => {
  const s = await setup(t);
  const res = await s.handlers.get("saveinstance_export")!({
    confirm: true, maxInstances: 99999999, timeBudgetMs: 100,
    scripts: { perScriptTimeoutMs: 999999 },
  });
  assert.notEqual(res.isError, true, JSON.stringify(res));
  const body = textOf(res);
  assert.equal(body.ok, true);
  assert.equal(typeof body.exportId, "string");
  assert.equal(body.engine, "builtin");
  assert.equal(body.complete, true);
  assert.equal(body.timeoutMs, 60000, "derived timeout clamps to the 60s floor: clamp(100+30000, 60000, 3660000)");
  assert.equal(body.timeoutDerived, true);
  const capsEff = body.capsEffective as Record<string, unknown>;
  assert.equal(capsEff.maxInstances, 1000000, "maxInstances hard-clamped");
  assert.ok((capsEff.clamped as string[]).includes("maxInstances"), "clamp reported in capsEffective");
  assert.equal(capsEff.scriptsClamped, true);
  const call = lastSiCall(s.calls);
  assert.equal((call.payload as Record<string, unknown>).maxInstances, 1000000);
  assert.equal(((call.payload as Record<string, unknown>).scripts as Record<string, unknown>).perScriptTimeoutMs, 30000);
  assert.equal(call.third, 60000, "derived timeout passed numerically (no client)");
  assert.equal(typeof body.recordPath, "string");
  const record = JSON.parse(await s.exportsVfs.readfile(body.recordPath as string)) as Record<string, unknown>;
  assert.equal(record.exportId, body.exportId);
  assert.equal(record.engine, "builtin");
  assert.match(String(record.artifactPath), /\.rbxl$/, "loader-final place artifact name");
  assert.equal(body.artifactPath, record.artifactPath, "export result passes loader artifactPath verbatim");
  assert.ok(!String(body.artifactPath).endsWith(".partial"), "export artifactPath is never a synthesized .partial");
});

test("export: B1 fidelity counters survive host handler verbatim; complete:false stays success; no option added", async (t) => {
  const s = await setup(t);
  const res = await s.handlers.get("saveinstance_export")!({ root: "sim:counters", confirm: true });
  assert.notEqual(res.isError, true, "complete:false export is still a success result");
  const body = textOf(res);
  assert.equal(body.ok, true);
  assert.equal(body.complete, false, "loader complete:false survives verbatim (never coerced to true)");
  assert.deepEqual(body.skipped, {
    tier2Deferred: { content: 3, terrainVoxel: 1, terrainExpanded: 2, materialColors: 4, unionMesh: 0 },
    attributes: 0,
    attributesDetail: { readFailed: 0, unsupported: {}, invalidName: 0, capped: { count: 0, stringBytes: 0, keypoints: 0 } },
    propReadFailed: 0, typeMismatch: 0, hiddenReadFailed: 0, unknownClass: 1, vanished: 0,
  }, "skipped passes through verbatim (no strip/rename/clamp)");
  const tier2 = (body.skipped as Record<string, unknown>).tier2Deferred as Record<string, number>;
  assert.deepEqual(
    Object.keys(tier2),
    ["content", "terrainVoxel", "terrainExpanded", "materialColors", "unionMesh"],
    "tier2Deferred counter keys intact (Content 0x22 / Terrain honest counters)",
  );
  assert.equal(tier2.content, 3, "content = per-value Object degradations (A1 §4)");
  assert.equal(tier2.terrainVoxel, 1, "terrainVoxel counter");
  assert.equal(tier2.terrainExpanded, 2, "terrainExpanded counter");
  assert.equal(tier2.materialColors, 4, "materialColors counter");
  assert.equal(tier2.unionMesh, 0, "unionMesh counter");
  assert.equal(body.attrsEncoded, 5, "attrsEncoded = AttributesSerialize-encoded instances");
  assert.deepEqual(body.props, { written: 17, discoveredExtra: 0 }, "props summary intact");
  assert.deepEqual(body.scripts, {
    total: 3, decompiled: 2, placeholders: { decompile_failed: 1 },
    bytecodeStored: 0, serverAbsent: 1, dedupHits: 2,
  }, "scripts block intact incl. dedupHits");
  assert.equal((body.scripts as Record<string, unknown>).dedupHits, 2, "dedupHits passthrough");
  // Dispatched payload: frozen §9.2 keys only — B2 added no serializer option.
  const call = lastSiCall(s.calls);
  assert.deepEqual(
    Object.keys(call.payload).sort(),
    ["artifactRelHint", "chunkBytes", "engine", "exportId", "format", "maxBytes", "maxInstances", "root", "scripts", "timeBudgetMs"],
    "loader payload carries no new option key",
  );
  assert.deepEqual(
    Object.keys(call.payload.scripts as Record<string, unknown>).sort(),
    ["mode", "perScriptTimeoutMs", "saveBytecodeIfNoDecompile"],
    "scripts payload keys unchanged",
  );
  // R4 record keeps complete:false for correlation (counters stay on the tool result).
  assert.equal(typeof body.recordPath, "string");
  const record = JSON.parse(await s.exportsVfs.readfile(body.recordPath as string)) as Record<string, unknown>;
  assert.equal(record.complete, false, "persisted R4 record keeps loader complete:false");
  assert.equal(record.engine, "builtin");
  assert.equal(record.artifactPath, body.artifactPath);
});

test("export: older loader without fidelity counters produces no synthesized counters", async (t) => {
  const s = await setup(t);
  const body = textOf(await s.handlers.get("saveinstance_export")!({ confirm: true }));
  assert.equal(body.ok, true);
  assert.equal(body.complete, true);
  assert.equal(body.skipped, undefined, "no invented skipped block");
  assert.equal(body.attrsEncoded, undefined, "no invented attrsEncoded");
  assert.equal(body.props, undefined, "no invented props summary");
  assert.equal(body.scripts, undefined, "no invented scripts block");
});

test("pins: 140 tool requirements / 77 listed startup / 63 gated, protocol 14, saveinstance_export ungated", () => {
  assert.equal(BRIDGE_PROTOCOL_VERSION, "14", "bridge protocol unchanged by B1/B2");
  const reqs = Object.values(TOOL_REQUIREMENTS);
  assert.equal(reqs.length, 140, "140 TOOL_REQUIREMENTS entries");
  assert.equal(new Set(reqs.map((r) => r.tool)).size, 140, "140 unique tool names");
  const listed = reqs
    .filter((r) => evaluateTool(r as never, { platform: "win32", clientPresent: false }).enabled)
    .map((r) => r.tool);
  assert.equal(listed.length, 77, "77 listed at startup (win32, no client)");
  assert.equal(reqs.length - listed.length, 63, "63 gated tools hidden pre-connect");
  assert.ok(listed.includes("saveinstance_export"), "saveinstance_export listed pre-connect");
  assert.ok(listed.includes("saveinstance_retrieve"), "saveinstance_retrieve listed pre-connect");
  assert.ok(listed.includes("saveinstance_bytecode_extract"), "saveinstance_bytecode_extract listed pre-connect (server-side, A3)");
  const bx = TOOL_REQUIREMENTS.saveinstance_bytecode_extract;
  assert.equal(bx.kind, "server-side", "bytecode extract needs no client/capabilities/probes/platform");
  assert.equal(bx.capabilities, undefined);
  assert.equal(bx.probes, undefined);
  assert.equal(bx.platform, undefined);
  const si = TOOL_REQUIREMENTS.saveinstance_export;
  assert.equal(si.kind, "client-job");
  assert.equal(si.alwaysListed, true);
  assert.equal(si.platform, undefined, "not platform-gated");
  assert.equal(si.capabilities, undefined, "public-API reads (GetAttributes/Content typeof) need no capability gate");
  assert.equal(si.probes, undefined, "no probe gate");
});

test("export: unknown args (incl. legacy options) rejected typed, nothing dispatched", async (t) => {
  const s = await setup(t);
  for (const args of [
    { options: { maxNodes: 5 }, confirm: true },
    { format: "yaml", confirm: true },
    { scripts: { bogus: true }, confirm: true },
    { root: "", confirm: true },
    { includeTerrain: false, confirm: true },
  ]) {
    const before = s.calls.length;
    const res = await s.handlers.get("saveinstance_export")!(args);
    assert.equal(res.isError, true, JSON.stringify(args));
    const body = textOf(res);
    assert.equal(body.ok, false);
    assert.equal(body.code, "invalid_argument", JSON.stringify(args));
    assert.equal(s.calls.length, before, "no dispatch on invalid args");
  }
});

test("export: loader typed failures and bridge timeout surface code/reason/attempts/progress", async (t) => {
  const s = await setup(t);
  // Loader failure table (bridge job ok:true, value ok:false).
  const failRes = await s.handlers.get("saveinstance_export")!({ root: "sim:loader-fail", confirm: true });
  assert.equal(failRes.isError, true);
  const failBody = textOf(failRes);
  assert.equal(failBody.ok, false);
  assert.equal(failBody.code, "too_large");
  assert.equal(failBody.reason, "max_instances");
  assert.deepEqual(failBody.attempts, [{ engine: "builtin", outcome: "failed", detail: "max_instances" }]);
  assert.deepEqual(failBody.partial, { artifactPath: ".roblox-mcp/exports/x.rbxm.partial", bytesWritten: 42 });
  assert.equal((failBody.histogram as Record<string, unknown>).total, 10);
  assert.equal((failBody.progress as Record<string, unknown>).bytesWritten, 42);

  // Bridge timeout: progress snapshot from the bridge store is surfaced.
  const toRes = await s.handlers.get("saveinstance_export")!({ root: "sim:timeout", confirm: true, timeoutMs: 5000 });
  assert.equal(toRes.isError, true);
  const toBody = textOf(toRes);
  assert.equal(toBody.code, "timeout");
  assert.equal(toBody.reason, "bridge_timeout");
  assert.equal((toBody.progress as Record<string, unknown>).instancesDone, 3);
  assert.equal(toBody.partial, null, "no synthesized staging path on bridge timeout");
});

test("export: engine=executor requires scan-proven saveinstance (never a blind call)", async (t) => {
  const noScan = await setup(t, { present: {} });
  const refused = await noScan.handlers.get("saveinstance_export")!({ engine: "executor", confirm: true });
  assert.equal(refused.isError, true);
  const rb = textOf(refused);
  assert.equal(rb.code, "io");
  assert.equal(rb.reason, "serializer_unavailable");
  assert.equal((rb.attempts as Array<Record<string, unknown>>)[0].outcome, "unavailable");
  assert.equal(noScan.calls.filter((c) => c.kind === "saveinstance_export").length, 0, "no dispatch without scan proof");

  const s = await setup(t); // default mock caps carry saveinstance:function
  const ok = textOf(await s.handlers.get("saveinstance_export")!({ engine: "executor", confirm: true }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.engine, "executor");
  assert.equal(ok.transport, "executor-fs");
});

test("bridge: /log saveinstance_progress messages are captured (existing endpoint, no new route)", async (t) => {
  const port: number = await new Promise((resolveP, rejectP) => {
    const srv = createServer();
    srv.once("error", rejectP);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as { port: number };
      srv.close(() => resolveP(addr.port));
    });
  });
  process.env.ROBLOX_MCP_TOKEN = "si-tools-test-token";
  const bridge = createBridge(port);
  await bridge.start();
  t.after(async () => { await bridge.stop(); delete process.env.ROBLOX_MCP_TOKEN; });
  const base = `http://127.0.0.1:${port}`;
  const post = (message: string): Promise<Response> => fetch(`${base}/log`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-roblox-mcp-token": "si-tools-test-token" },
    body: JSON.stringify({ level: "info", client_key: "Solara#1", message }),
  });
  const good = await post(JSON.stringify({
    kind: "saveinstance_progress", exportId: "si-test-1", phase: "serialize",
    instancesDone: 5, instancesTotal: 10, bytesWritten: 123, elapsedMs: 7,
  }));
  assert.equal(good.status, 200);
  assert.deepEqual(bridge.getSaveinstanceProgress("si-test-1"), {
    exportId: "si-test-1", phase: "serialize", instancesDone: 5, instancesTotal: 10, bytesWritten: 123, elapsedMs: 7,
  });
  const bad = await post("saveinstance_progress but not json");
  assert.equal(bad.status, 200);
  assert.equal(bridge.getSaveinstanceProgress("si-test-2"), undefined, "malformed progress ignored");
});

test("retrieve: exportId correlation round-trips binary fixture byte-identical with stored-bytes sha", async (t) => {
  const s = await setup(t);
  const exported = textOf(await s.handlers.get("saveinstance_export")!({ confirm: true }));
  assert.equal(exported.ok, true, JSON.stringify(exported));
  const exportId = exported.exportId as string;

  const got = textOf(await s.handlers.get("saveinstance_retrieve")!({ exportId }));
  assert.equal(got.ok, true, JSON.stringify(got));
  assert.equal(got.correlation, "exportId");
  assert.equal(got.exportId, exportId);
  assert.equal(got.format, "binary");
  assert.equal(got.complete, true);
  assert.equal(got.artifactPath, got.storedPath, "top-level artifactPath is the final stored path");
  assert.match(String(got.storedPath), /\.rbxl$/, "stored artifact always final .rbxl/.rbxm");
  assert.ok(!String(got.storedPath).endsWith(".partial"), "stored artifact never .partial");
  assert.equal(got.size, s.fixture.length);
  assert.equal(got.sha256, sha256Buf(s.fixture), "sha256 over stored bytes");
  const storedBuf = await readFile(path.join(s.dir, "exports-vfs", ...(String(got.storedPath).split("/"))));
  assert.ok(storedBuf.equals(s.fixture), "stored bytes identical incl. all 256 byte values");
  // Independent parser also accepts the stored artifact.
  assertSpecInvariants(parseSpecBinary(storedBuf));
});

test("retrieve: explicit-path, incomplete refusal + allowPartial, and legacy mtime correlation", async (t) => {
  const s = await setup(t);
  const srcPath = path.join(s.candDir, "place.rbxm");
  await writeFile(srcPath, s.fixture);
  const explicit = textOf(await s.handlers.get("saveinstance_retrieve")!({ sourcePath: srcPath }));
  assert.equal(explicit.ok, true, JSON.stringify(explicit));
  assert.equal(explicit.correlation, "explicit-path");
  assert.equal(explicit.sha256, sha256Buf(s.fixture));

  const truncated = path.join(s.candDir, "cut.rbxm");
  await writeFile(truncated, s.fixture.subarray(0, s.fixture.length - 10));
  const refused = textOf(await s.handlers.get("saveinstance_retrieve")!({ sourcePath: truncated }));
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.code, "io");
  assert.equal(refused.reason, "incomplete_artifact");
  const partial = textOf(await s.handlers.get("saveinstance_retrieve")!({ sourcePath: truncated, allowPartial: true }));
  assert.equal(partial.ok, true, JSON.stringify(partial));
  assert.equal(partial.complete, false);

  // User fix: a `.partial`-named source stores under the final artifact name.
  const partialNamed = path.join(s.candDir, "place8432.rbxl.partial");
  await writeFile(partialNamed, s.fixture);
  const namedRes = textOf(await s.handlers.get("saveinstance_retrieve")!({ sourcePath: partialNamed, allowPartial: true }));
  assert.equal(namedRes.ok, true, JSON.stringify(namedRes));
  assert.equal(namedRes.storedPath, "exports/place8432.rbxl");
  assert.equal(namedRes.artifactPath, "exports/place8432.rbxl");
  assert.equal(namedRes.complete, false);
  assert.equal(namedRes.sha256, sha256Buf(s.fixture), "hash over stored bytes unchanged by renaming");

  // Legacy newest-mtime search in a clean dir (cut.rbxm above would otherwise
  // be the newest .rbxm match and is incomplete by design).
  const legacyDir = path.join(s.dir, "legacy-cand");
  await mkdir(legacyDir, { recursive: true });
  await writeFile(path.join(legacyDir, "legacy.rbxm"), s.fixture);
  const legacy = textOf(await s.handlers.get("saveinstance_retrieve")!({ candidateDirs: [legacyDir] }));
  assert.equal(legacy.ok, true, JSON.stringify(legacy));
  assert.equal(legacy.correlation, "mtime-window");
  assert.equal(legacy.confidence, "low");
});

// ---------------------------------------------------------------------------
// LZ4 dual-mode (fidelity2-lz4-design §4/§7): the independent parser above
// decodes compLen!=0 chunks with the test-local decoder; golden vectors
// are generated offline by python-lz4 (raw block, store_size=False) and
// pinned as hex — never built with the production encoder.
// ---------------------------------------------------------------------------
function chunkWithBody(name: string, body: Buffer, uncompLen: number): Buffer {
  const nameBuf = Buffer.alloc(4);
  nameBuf.write(name, 0, "latin1");
  return Buffer.concat([nameBuf, u32le(body.length), u32le(uncompLen), u32le(0), body]);
}

function walkRawChunkHeaders(buf: Buffer): Array<{ name: string; compLen: number; uncompLen: number }> {
  const out: Array<{ name: string; compLen: number; uncompLen: number }> = [];
  let pos = 32;
  while (pos < buf.length) {
    const name = buf.subarray(pos, pos + 4).toString("latin1").replace(/\0+$/, "");
    const compLen = buf.readUInt32LE(pos + 4);
    const uncompLen = buf.readUInt32LE(pos + 8);
    out.push({ name, compLen, uncompLen });
    pos += 16 + (compLen !== 0 ? compLen : uncompLen);
  }
  return out;
}

function pseudoRandomBytes(n: number, seed: number): Buffer {
  let s = seed >>> 0;
  const out = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = (s >>> 24) & 0xff;
  }
  return out;
}

// PROP(Name="ABCD"*10) payload (57 B) and its python-lz4 raw-block body
// (32 B), generated per fidelity2-lz4-design §2 method.
const LZ4_GOLDEN_PROP_PAYLOAD = Buffer.from(
  "00000000040000004e616d65012800000041424344414243444142434441424344414243444142434441424344414243444142434441424344",
  "hex",
);
const LZ4_GOLDEN_PROP_BODY = Buffer.from(
  "ff0600000000040000004e616d6501280000004142434404000c504441424344",
  "hex",
);

function buildGoldenFile(propChunk: Buffer): Buffer {
  const header = Buffer.concat([
    Buffer.from("<roblox!", "latin1"),
    Buffer.from([0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0, 0]),
    u32le(1),
    u32le(1),
    Buffer.alloc(8),
  ]);
  const instData = Buffer.concat([
    u32le(0), strBytes("Part"), Buffer.from([0]), u32le(1), encodeReferents([0]),
  ]);
  const prntData = Buffer.concat([
    Buffer.from([0]), u32le(1), encodeReferents([0]), encodeReferents([-1]),
  ]);
  return Buffer.concat([
    header,
    chunk("INST", instData),
    propChunk,
    chunk("PRNT", prntData),
    chunk("END", Buffer.from("</roblox>", "latin1")),
  ]);
}

test("lz4 parser: python-lz4 golden compressed PROP parses deep-equal to uncompressed; truncated/overrun/ZSTD rejected", () => {
  const plain = parseSpecBinary(buildGoldenFile(chunk("PROP", LZ4_GOLDEN_PROP_PAYLOAD)));
  assertSpecInvariants(plain);
  const compressed = parseSpecBinary(
    buildGoldenFile(chunkWithBody("PROP", LZ4_GOLDEN_PROP_BODY, LZ4_GOLDEN_PROP_PAYLOAD.length)),
  );
  assertSpecInvariants(compressed);
  assert.deepEqual(compressed, plain, "compressed chunk decodes byte-identical to the uncompressed fixture");

  const truncatedBody = LZ4_GOLDEN_PROP_BODY.subarray(0, LZ4_GOLDEN_PROP_BODY.length - 3);
  assert.throws(
    () => parseSpecBinary(buildGoldenFile(chunkWithBody("PROP", Buffer.from(truncatedBody), LZ4_GOLDEN_PROP_PAYLOAD.length))),
    SpecParseError,
    "truncated LZ4 body rejected",
  );
  assert.throws(
    () => parseSpecBinary(buildGoldenFile(chunkWithBody("PROP", LZ4_GOLDEN_PROP_BODY, LZ4_GOLDEN_PROP_PAYLOAD.length + 16))),
    SpecParseError,
    "LZ4 output-overrun/short body rejected",
  );
  const zstdBody = Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from("not-a-zstd-frame", "latin1")]);
  assert.throws(
    () => parseSpecBinary(buildGoldenFile(chunkWithBody("PROP", zstdBody, LZ4_GOLDEN_PROP_PAYLOAD.length))),
    /unsupported_zstd/,
    "ZSTD-magic body labelled unsupported_zstd, never LZ4-decoded",
  );
});

test("retrieve lz4: round-trip compresses known file; incompressible chunk stays raw; END untouched; counters", async (t) => {
  const s = await setup(t);
  // Custom source: 1 class / 2 instances. Name column is highly
  // compressible (4 KiB run of 'A'); Desc column is pseudo-random
  // (incompressible) and must stay stored raw.
  const header = Buffer.concat([
    Buffer.from("<roblox!", "latin1"),
    Buffer.from([0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0, 0]),
    u32le(1),
    u32le(2),
    Buffer.alloc(8),
  ]);
  const sstrData = Buffer.concat([u32le(0), u32le(1), Buffer.alloc(16), strBytes("")]);
  const instData = Buffer.concat([
    u32le(0), strBytes("Part"), Buffer.from([0]), u32le(2), encodeReferents([0, 1]),
  ]);
  const nameCol = Buffer.concat([
    strBytes("A".repeat(4096)),
    strBytes(pseudoRandomBytes(300, 12345).toString("latin1")),
  ]);
  const descCol = Buffer.concat([
    strBytes(pseudoRandomBytes(300, 777).toString("latin1")),
    strBytes(pseudoRandomBytes(300, 987654321).toString("latin1")),
  ]);
  const prntData = Buffer.concat([
    Buffer.from([0]), u32le(2), encodeReferents([1, 0]), encodeReferents([-1, -1]),
  ]);
  const source = Buffer.concat([
    header,
    chunk("SSTR", sstrData),
    chunk("INST", instData),
    chunk("PROP", Buffer.concat([u32le(0), strBytes("Name"), Buffer.from([0x01]), nameCol])),
    chunk("PROP", Buffer.concat([u32le(0), strBytes("Desc"), Buffer.from([0x01]), descCol])),
    chunk("PROP", Buffer.concat([u32le(0), strBytes("Archivable"), Buffer.from([0x02]), Buffer.from([1, 0])])),
    chunk("PRNT", prntData),
    chunk("END", Buffer.from("</roblox>", "latin1")),
  ]);
  const srcPath = path.join(s.candDir, "lz4place.rbxm");
  await writeFile(srcPath, source);

  const got = textOf(await s.handlers.get("saveinstance_retrieve")!({ sourcePath: srcPath, compression: "lz4" }));
  assert.equal(got.ok, true, JSON.stringify(got));
  assert.equal(got.format, "binary");
  assert.equal(got.complete, true, "compressed fixture still passes R5 END-tail completeness");
  const comp = got.compression as Record<string, number>;
  assert.equal(comp.mode, "lz4");
  assert.equal(comp.bytesBefore, source.length);
  assert.equal(comp.bytesAfter, got.size);
  assert.ok((comp.bytesAfter as number) < (comp.bytesBefore as number), "stored bytes shrink");
  assert.ok((comp.chunksCompressed as number) >= 1, "at least one chunk compressed");
  assert.ok((comp.chunksStoredRaw as number) >= 1, "fallback/raw chunks counted");
  assert.equal(comp.chunks, (comp.chunksCompressed as number) + (comp.chunksStoredRaw as number));
  assert.equal(comp.verifyFailures, 0);

  const storedBuf = await readFile(path.join(s.dir, "exports-vfs", ...(String(got.storedPath).split("/"))));
  assert.equal(storedBuf.length, got.size);
  assert.equal(got.sha256, sha256Buf(storedBuf), "sha256 over stored (compressed) bytes");
  const parsedStored = parseSpecBinary(storedBuf);
  assertSpecInvariants(parsedStored);
  assert.deepEqual(parsedStored, parseSpecBinary(source), "decompressed stored bytes parse identical to source");

  const headers = walkRawChunkHeaders(storedBuf);
  assert.deepEqual(
    headers.map((h) => h.name),
    ["SSTR", "INST", "PROP", "PROP", "PROP", "PRNT", "END"],
    "chunk order/names unchanged",
  );
  const end = headers[headers.length - 1]!;
  assert.equal(end.compLen, 0, "END never compressed");
  assert.equal(end.uncompLen, 9);
  assert.ok(storedBuf.subarray(storedBuf.length - 9).toString("latin1") === "</roblox>", "END payload verbatim");
  assert.ok(headers[2]!.compLen > 0, "compressible Name PROP stored compressed");
  assert.equal(headers[3]!.compLen, 0, "incompressible Desc PROP stays raw (compLen=0)");
  // Source fixture on disk was not modified by retrieve.
  assert.ok((await readFile(srcPath)).equals(source), "source untouched");

  // Default (no compression option) stays the byte-identical v1 copy.
  const plain = textOf(await s.handlers.get("saveinstance_retrieve")!({ sourcePath: srcPath, placeId: "plain" }));
  assert.equal(plain.ok, true, JSON.stringify(plain));
  assert.equal((plain.compression as Record<string, unknown>).mode, "none");
  assert.equal(plain.size, source.length);
  assert.equal(plain.sha256, sha256Buf(source));

  // Invalid compression value rejected typed, nothing stored.
  const badRes = await s.handlers.get("saveinstance_retrieve")!({ sourcePath: srcPath, compression: "zstd" });
  assert.equal(badRes.isError, true);
  assert.equal(textOf(badRes).code, "invalid_argument");
});

// ---------------------------------------------------------------------------
// saveinstance_bytecode_extract (A3 §3): synthetic RBXL with embedded
// roblox-mcp-bc-b64/v1 placeholders, generated by an independent TS
// reference encoder below (never the Luau/production encoders). LZ4 form
// uses a test-local literal-only LZ4 block encoder (spec-valid raw block),
// never the production encoder — fidelity2 §7 discipline.
// ---------------------------------------------------------------------------
function bcWrap76(b64: string): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join("\n");
}
function embeddedSource(bc: Buffer, p: string, corruptFlip = false): string {
  const md5 = createHash("md5").update(bc).digest("hex");
  let b64 = bc.toString("base64");
  if (corruptFlip) b64 = (b64[0] === "A" ? "B" : "A") + b64.slice(1);
  return [
    "--[[",
    "  saveinstance: source unavailable (reason=decompile_timeout_race)",
    `  class=ModuleScript path=${p}`,
    "  bytecode-format: roblox-mcp-bc-b64/v1",
    "  bytecode-hash-alg: md5",
    `  bytecode-hash: b:${md5}`,
    `  bytecode-len: ${bc.length}`,
    "  bytecode-data:",
    bcWrap76(b64),
    "]]",
  ].join("\n");
}
const KNOWN_BC = (() => {
  const b = Buffer.alloc(4096);
  b[0] = 0x0e; b[1] = 0x03;
  for (let i = 2; i < b.length; i++) b[i] = (i * 31 + 7) & 0xff;
  return b;
})();
// Test-local literal-only LZ4 block encoder (single literals sequence).
function lz4EncodeLiteralOnlyLocal(data: Buffer): Buffer {
  const head: number[] = [];
  let lit = data.length;
  if (lit < 15) head.push(lit << 4);
  else {
    head.push(0xf0);
    let rest = lit - 15;
    while (rest >= 255) { head.push(255); rest -= 255; }
    head.push(rest);
  }
  return Buffer.concat([Buffer.from(head), data]);
}
function buildBytecodeFixture(compressSource: boolean): Buffer {
  const header = Buffer.concat([
    Buffer.from("<roblox!", "latin1"),
    Buffer.from([0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0, 0]), u32le(2), u32le(5), Buffer.alloc(8),
  ]);
  const folderInst = Buffer.concat([u32le(0), strBytes("Folder"), Buffer.from([0]), u32le(1), encodeReferents([0])]);
  const modInst = Buffer.concat([u32le(1), strBytes("ModuleScript"), Buffer.from([0]), u32le(4), encodeReferents([1, 2, 3, 4])]);
  const plain = "--[[\n  saveinstance: source unavailable (reason=decompile_failed)\n  class=ModuleScript path=game.ModPlain\n]]";
  const sources = [
    embeddedSource(KNOWN_BC, "game.ModA"),
    embeddedSource(KNOWN_BC, "game.ModB"),
    embeddedSource(KNOWN_BC, "game.ModBad", true),
    plain,
  ];
  const sourceProp = Buffer.concat([u32le(1), strBytes("Source"), Buffer.from([0x01]), ...sources.map((s) => strBytes(s))]);
  const prnt = Buffer.concat([
    Buffer.from([0]), u32le(5), encodeReferents([0, 1, 2, 3, 4]), encodeReferents([-1, 0, 0, 0, 0]),
  ]);
  return Buffer.concat([
    header,
    chunk("INST", folderInst),
    chunk("PROP", Buffer.concat([u32le(0), strBytes("Name"), Buffer.from([0x01]), strBytes("game")])),
    chunk("INST", modInst),
    chunk("PROP", Buffer.concat([u32le(1), strBytes("Name"), Buffer.from([0x01]),
      strBytes("ModA"), strBytes("ModB"), strBytes("ModBad"), strBytes("ModPlain")])),
    compressSource ? chunkWithBody("PROP", lz4EncodeLiteralOnlyLocal(sourceProp), sourceProp.length) : chunk("PROP", sourceProp),
    chunk("PRNT", prnt),
    chunk("END", Buffer.from("</roblox>", "latin1")),
  ]);
}

test("bytecode extract: parseEmbeddedBytecode round-trips and rejects corrupt/plain/v2", () => {
  const src = embeddedSource(KNOWN_BC, "game.ModA");
  const parsed = parseEmbeddedBytecode(src);
  assert.equal(parsed.kind, "embedded");
  if (parsed.kind === "embedded") {
    assert.ok(parsed.bytes.equals(KNOWN_BC), "byte-identical round-trip");
    assert.equal(parsed.header.md5, createHash("md5").update(KNOWN_BC).digest("hex"));
    assert.equal(parsed.header.byteLen, KNOWN_BC.length);
  }
  assert.equal(parseEmbeddedBytecode(embeddedSource(KNOWN_BC, "game.X", true)).kind, "corrupt");
  assert.equal(parseEmbeddedBytecode("--[[\n saveinstance: source unavailable (reason=decompile_failed)\n]]").kind, "plain");
  assert.equal(parseEmbeddedBytecode(src.replace("roblox-mcp-bc-b64/v1", "roblox-mcp-bc-b64/v2")).kind, "unsupportedVersion");
});

test("bytecode extract: uncompressed + LZ4 forms deep-equal; sidecar written once per unique; corrupt counted", async (t) => {
  const s = await setup(t);
  const results: unknown[] = [];
  for (const [label, compressed] of [["plain", false], ["lz4", true]] as const) {
    const srcPath = path.join(s.dir, `bc-${label}.rbxl`);
    const bytes = buildBytecodeFixture(compressed);
    await writeFile(srcPath, bytes);
    const sidecars = new Map<string, Buffer>();
    const r = await extractSaveinstanceBytecode({
      filePath: srcPath,
      writeSidecar: async (p, b) => { sidecars.set(p, Buffer.from(b)); },
    });
    assert.equal(r.complete, true);
    assert.equal(r.sha256, sha256Buf(bytes));
    assert.equal(r.summary.sourcesScanned, 4);
    assert.equal(r.summary.placeholdersSeen, 4);
    assert.equal(r.summary.plainPlaceholders, 1);
    assert.equal(r.summary.embeddedFound, 3);
    assert.equal(r.summary.extracted, 2, "two clone instances extracted");
    assert.equal(r.summary.uniqueBytecode, 1);
    assert.equal(r.summary.dedupedUniques, 1);
    assert.equal(r.summary.duplicateInstances, 1);
    assert.deepEqual(r.summary.verifyFailed, ["game.ModBad"]);
    assert.equal(r.summary.corrupt, 1);
    assert.equal(r.entries.length, 2);
    assert.equal(r.entries[0]!.path, "game.ModA");
    assert.equal(r.entries[0]!.className, "ModuleScript");
    assert.equal(r.entries[0]!.instanceRef, 1);
    assert.equal(r.entries[0]!.reason, "decompile_timeout_race");
    assert.equal(r.entries[0]!.md5, createHash("md5").update(KNOWN_BC).digest("hex"));
    assert.equal(r.entries[0]!.byteLen, KNOWN_BC.length);
    assert.equal(Buffer.from(r.entries[0]!.bytecodeBase64 ?? "", "base64").equals(KNOWN_BC), true, "entry base64 round-trip");
    assert.equal(sidecars.size, 1, "one sidecar per unique hash");
    const [sidecarPath, sidecarBytes] = [...sidecars.entries()][0]!;
    assert.match(sidecarPath, /^exports\/bytecode\/bc-(plain|lz4)\/game\.ModA-[0-9a-f]{12}\.luac$/);
    assert.ok(sidecarBytes.equals(KNOWN_BC));
    assert.equal(r.entries[0]!.sidecarPath, sidecarPath);
    results.push({
      summary: r.summary,
      entries: r.entries.map((e) => ({ ...e, sidecarPath: e.sidecarPath?.replace(/bc-(plain|lz4)/, "bc-X") })),
    });
    assert.ok((await readFile(srcPath)).equals(bytes), "artifact untouched");
  }
  assert.deepEqual(results[1], results[0], "LZ4 form extracts deep-equal to uncompressed (mode aside, sha differs by file bytes — entries/summary equal)");
});

test("bytecode extract tool: sourcePath handler writes sidecar into exports VFS; missing file + unknown arg typed; storedPath correlation", async (t) => {
  const s = await setup(t);
  const srcPath = path.join(s.dir, "tool-bc.rbxl");
  await writeFile(srcPath, buildBytecodeFixture(false));
  const body = textOf(await s.handlers.get("saveinstance_bytecode_extract")!({ sourcePath: srcPath }));
  assert.equal(body.ok, true, JSON.stringify(body));
  assert.equal(body.correlation, "explicit-path");
  const summary = body.summary as Record<string, unknown>;
  assert.equal(summary.uniqueBytecode, 1);
  assert.equal(summary.corrupt, 1);
  const entries = body.entries as Array<Record<string, unknown>>;
  const sidecarPath = entries[0]!.sidecarPath as string;
  assert.match(sidecarPath, /^exports\/bytecode\/tool-bc\//);
  const onDisk = await readFile(path.join(s.exportsVfs.rootDir, ...sidecarPath.split("/")));
  assert.ok(onDisk.equals(KNOWN_BC), "sidecar bytes in VFS");

  const missing = await s.handlers.get("saveinstance_bytecode_extract")!({ sourcePath: path.join(s.dir, "nope.rbxl") });
  assert.equal(missing.isError, true);
  assert.equal(textOf(missing).code, "not_found");

  const bad = await s.handlers.get("saveinstance_bytecode_extract")!({ sourcePath: srcPath, bogus: 1 });
  assert.equal(bad.isError, true);
  assert.equal(textOf(bad).code, "invalid_argument");

  const none = await s.handlers.get("saveinstance_bytecode_extract")!({});
  assert.equal(none.isError, true);
  assert.equal(textOf(none).code, "invalid_argument");
});

test("bytecode extract: truncated artifact refused without allowPartial, accepted with it", async (t) => {
  const s = await setup(t);
  const full = buildBytecodeFixture(false);
  const truncPath = path.join(s.dir, "trunc.rbxl");
  await writeFile(truncPath, full.subarray(0, full.length - 20));
  await assert.rejects(
    extractSaveinstanceBytecode({ filePath: truncPath }),
    /incomplete/, "truncated refused by default",
  );
  const r = await extractSaveinstanceBytecode({ filePath: truncPath, allowPartial: true, writeSidecars: false });
  assert.equal(r.complete, false);
});

test("export B1 host mirrors: auto-sentinel derived timeout 3660000, hard cap 3600000", async (t) => {
  const s = await setup(t);
  const omitted = textOf(await s.handlers.get("saveinstance_export")!({ confirm: true }));
  assert.equal(omitted.ok, true, JSON.stringify(omitted));
  assert.equal(omitted.timeoutMs, 3660000, "omitted budget derives full hard-cap timeout (loader may rescale)");
  assert.equal(omitted.timeoutDerived, true);
  const sentinel = textOf(await s.handlers.get("saveinstance_export")!({ confirm: true, timeBudgetMs: 600000 }));
  assert.equal(sentinel.timeoutMs, 3660000, "explicit 600000 is the auto sentinel");
  const explicit = textOf(await s.handlers.get("saveinstance_export")!({ confirm: true, timeBudgetMs: 120000 }));
  assert.equal(explicit.timeoutMs, 150000, "explicit non-sentinel derives clamp(budget+30000)");
  const capped = textOf(await s.handlers.get("saveinstance_export")!({ confirm: true, timeBudgetMs: 99999999 }));
  const caps = capped.capsEffective as Record<string, unknown>;
  assert.equal(caps.timeBudgetMs, 3600000, "host hard cap mirrors loader 3600000");
});
