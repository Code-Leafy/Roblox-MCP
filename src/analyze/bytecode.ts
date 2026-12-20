// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Pure-TypeScript, tolerant Luau bytecode structural parser (v1 scope).
//
// Static analysis only: nothing here executes bytecode, evaluates strings, or
// touches the network/filesystem. Every read is bounds-checked; the public
// entry point never throws.
//
// Format sources (see ,json}):
//   - Common/include/Luau/Bytecode.h            (LBC_VERSION_MIN=3 .. MAX=14, CLASSES=100)
//   - Bytecode/src/BytecodeBuilder.cpp          (writeStringTable / finalize / writeFunction)
//   - Bytecode/include/Luau/BytecodeBuilder.h   (getOpLength -> AUX opcode set)
//   - tags 0.544 / 0.600 / 0.640                (opcode slot renames, version targets)
//
// Notes / discrepancies vs. the research doc:
//   * Research: v3 has NO typeVersion byte (0.544 finalize). Upstream master
//     writes the typesversion byte unconditionally, but we follow research and
//     treat version 3 as having no second header byte.
//   * Userdata type map: master writes it unconditionally; research says it is
//     feature-flag gated (typeVersion >= 3). We therefore probe it only when
//     typeVersion >= 3, requiring monotonic indices, in-range string refs and a
//     0 terminator, and backtrack on failure (never for v3 / typeVersion < 3).
//   * Opcode slots 60/62/71/72 were renamed in place across versions (verified
//     against 0.544, 0.600, 0.640): 60 = FASTCALL3 (v6+), 62 = NATIVECALL (v4+),
//     71/72 = SUBRK/DIVRK (v5+). Numeric slots of shared opcodes are stable.
//     Research lists SUBRK/DIVRK as v5; 0.640 (LBC_VERSION_TARGET=5) confirms.
//   * Proto layout: v4+ has flags+typeinfo, v11+ has feedback slots, v12+ has
//     per-proto size prefix + optional cost varint (flags & LPF_INLINABLE).
//   * Constants kinds 9 (INTEGER_DEPRECATED) and 10 (CLASS_SHAPE) are not decoded
//     (per research): we count them, warn, and stop that proto cleanly. With a
//     v12+ proto size prefix we can skip to the declared proto end; without one
//     (v3..v11) the parse stops with an error and preserves partial results.
//   * NEWCLOSURE is followed by one CAPTURE word per upvalue. CAPTURE is a fixed
//     one-word opcode, so a linear AUX-aware walk still lands exactly on every
//     word: the CAPTURE words are simply counted as LOP_CAPTURE.
//   * Transport (A-F2/A-F3, live Frost v14 specimens): the parser needs the
//     EXACT source bytes. Raw latin1 chunks carried in JSON strings are not
//     byte-exact across UTF-8 HTTP/JSON transports (bytes >= 128 expand or
//     collapse), which shifts offsets and surfaces as "varint-too-long" /
//     bogus proto sizes after the (mostly ASCII) string table. The loader
//     therefore sends base64; callers must not feed UTF-8-mangled text here.
//     A blob that still fails after byte-exact transport is reported as a
//     typed partial (recovered strings, errors[]) - never guessed at.

export interface BytecodeParseOptions {
  /** Maximum string-table entries kept/exposed (default 20000). */
  maxStrings?: number;
  /** Maximum protos parsed (default 5000). */
  maxProtos?: number;
  /** Maximum constants decoded per proto (default 50000). */
  maxConstantsPerProto?: number;
}

export interface BytecodeVector {
  x: number;
  y: number;
  z: number;
  w?: number;
}

export interface ProtoConstants {
  /** Resolved string values, or the raw index when it cannot be resolved. */
  strings: (string | number)[];
  numbers: number[];
  /** Reserved for integer-valued constant payloads (none in the v1 subset). */
  ints: number[];
  bools: (boolean | null)[];
  nils: number;
  vectors: BytecodeVector[];
  /** Raw encoded import ids (kind 4), validated against the string table. */
  imports: number[];
  /** Child proto indices from CLOSURE constants (kind 6). */
  closures: number[];
  /** Total constant records decoded for this proto (including table kinds, skipped kinds and capped scans). */
  constantCount: number;
  skippedKinds: { kind9: number; kind10: number };
  warnings: string[];
}

export interface BytecodeProto {
  index: number;
  maxStackSize: number;
  numParams: number;
  numUpvalues: number;
  isVararg: boolean;
  flags?: number;
  sizeCode: number;
  /** Alias of sizeCode (word count including AUX words). */
  codeLength: number;
  constants: ProtoConstants;
  opcodeHistogram: Record<string, number>;
  /** True when the linear walk was exact (all opcodes known, landed on sizecode). */
  opcodeExact: boolean;
  childProtoCount: number;
}

export interface BytecodeTotals {
  protoCount: number;
  stringCount: number;
  constantCount: number;
  opcodeHistogram: Record<string, number>;
}

export interface BytecodeParseResult {
  ok: boolean;
  version?: number;
  typeVersion?: number;
  versionSupported?: boolean;
  experimental?: boolean;
  functionCount?: number;
  mainFunctionIndex?: number;
  /** Deduped, capped, UTF-8-decoded (replacement chars) string table entries. */
  strings: string[];
  stringsTruncated: boolean;
  protos: BytecodeProto[];
  totals: BytecodeTotals;
  errors: string[];
  warnings: string[];
}

export interface BytecodeDisasmOptions {
  /** Maximum instructions emitted per proto (default 10000, hard cap 1000000). */
  maxInstructionsPerProto?: number;
  /** Maximum protos emitted (default 500, hard cap 5000). */
  maxProtos?: number;
}

export interface BytecodeDisasmInstruction {
  /** Word offset of the instruction inside the proto code section (AUX words count as words). */
  offset: number;
  opcode: number;
  name: string;
  /**
   * Raw A, B, C bytes decoded from the instruction word ([A, B, C]) with the
   * AUX word appended as a fourth operand when the (version-aware) opcode
   * carries one. Instructions whose AUX word is missing keep 3 operands.
   */
  operands: number[];
  /**
   * Resolved string/number/boolean constant values (or dotted import path for
   * GETIMPORT/IMPORT constants) referenced by the instruction, in operand
   * order. Omitted when no referenced constant index resolves.
   */
  constantsResolved?: string[];
  /** Source line when the proto carries line info; omitted otherwise. */
  line?: number;
  /**
   * Absolute instruction index (a row `offset`) this jump opcode transfers to.
   * Resolved from the opcode's own operand (signed 16-bit D for JUMP, JUMPIF
   * variants, FOR-prefixed loop jumps and JUMPXEQK variants; signed 24-bit E
   * for JUMPX) as `offset + instructionLength + delta`. Omitted for non-jumps,
   * and omitted (with a warning) when the computed target is not an
   * instruction boundary.
   */
  jumpTarget?: number;
  /**
   * Dotted import path for a GETIMPORT-family row whose operand maps to a
   * tag-4 IMPORT constant (or, as a fallback, to the AUX import id). Omitted
   * when the import cannot be resolved.
   */
  importName?: string;
  /**
   * Straight-line constant-fold preview, e.g. `K[3]+K[4] = 7`. Emitted only for
   * folds that are exactly reproducible under Luau semantics (see the allowlist
   * in `foldArithmetic`); unsafe cases (div by zero, NaN/inf operands or
   * results, string concat coercion, comparisons) are omitted rather than
   * guessed.
   */
  foldPreview?: string;
}

/** One basic block of a proto code section (offsets are instruction indices, end inclusive). */
export interface BytecodeDisasmBlock {
  start: number;
  /** Offset of the last instruction in the block (inclusive). */
  end: number;
  /** True when the block starts on a leader (entry 0, a jump target, or fall-through after a branch/return). */
  leaders: boolean;
}

/** A resolved tag-4 IMPORT constant of a proto. */
export interface BytecodeDisasmImport {
  constantIndex: number;
  /** Dotted path, e.g. `game.Workspace.Part`. */
  dotted: string;
  /** Raw path segments from the string table (1..3 entries). */
  segments: string[];
}

export interface BytecodeDisasmProto {
  index: number;
  instructions: BytecodeDisasmInstruction[];
  /** True when instructions were capped or the code section could not be walked completely. */
  truncated: boolean;
  /** Basic blocks derived from instruction leaders (empty when no instructions were emitted). */
  basicBlocks?: BytecodeDisasmBlock[];
  /** Sorted leader offsets (entry 0 + jump targets + fall-through after branches/returns). */
  leaderOffsets?: number[];
  /** Tag-4 import constants resolved to dotted paths, in constant-table order. */
  importsResolved?: BytecodeDisasmImport[];
}

/** Additive parse-evidence header for a disassembly run. */
export interface BytecodeDisasmEvidence {
  version?: number;
  typeVersion?: number;
  protoCount: number;
  stringCount: number;
  constantCount: number;
  truncated: boolean;
  warnings: string[];
}

export interface BytecodeDisasmResult {
  ok: boolean;
  version?: number;
  protos: BytecodeDisasmProto[];
  errors: string[];
  warnings: string[];
  /** Evidence header summarising what was parsed and what was degraded. */
  evidence?: BytecodeDisasmEvidence;
}

// ---------------------------------------------------------------------------
// Limits and constants
// ---------------------------------------------------------------------------

const VERSION_MIN = 3;
const VERSION_MAX = 14;
const VERSION_CLASSES = 100;
const LPF_INLINABLE = 8;

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_CODE_WORDS = 4_000_000;
const MAX_CONSTANT_ITEMS = 1_000_000;
const MAX_CHILD_PROTOS = 100_000;
const MAX_DEBUG_LOCALS = 100_000;
const MAX_FEEDBACK_SLOTS = 1_000_000;
const MAX_TYPED_INFO_BYTES = 8 * 1024 * 1024;
const MAX_USERDATA_MAP_ENTRIES = 256;

const DEFAULT_MAX_STRINGS = 20_000;
const DEFAULT_MAX_PROTOS = 5_000;
const DEFAULT_MAX_CONSTANTS_PER_PROTO = 50_000;

const DEFAULT_DISASM_MAX_INSTRUCTIONS_PER_PROTO = 10_000;
const DEFAULT_DISASM_MAX_PROTOS = 500;
const ABS_MAX_DISASM_INSTRUCTIONS_PER_PROTO = 1_000_000;

// ---------------------------------------------------------------------------
// Opcode tables
// ---------------------------------------------------------------------------

// Master LuauOpcode enum (LOP__COUNT = 95). Order-sensitive; values are baked
// into bytecode. Deprecated slot names for older versions are applied in
// opcodeName() below.
const OPCODE_NAMES: readonly string[] = [
  "LOP_NOP", // 0
  "LOP_BREAK", // 1
  "LOP_LOADNIL", // 2
  "LOP_LOADB", // 3
  "LOP_LOADN", // 4
  "LOP_LOADK", // 5
  "LOP_MOVE", // 6
  "LOP_GETGLOBAL", // 7
  "LOP_SETGLOBAL", // 8
  "LOP_GETUPVAL", // 9
  "LOP_SETUPVAL", // 10
  "LOP_CLOSEUPVALS", // 11
  "LOP_GETIMPORT", // 12
  "LOP_GETTABLE", // 13
  "LOP_SETTABLE", // 14
  "LOP_GETTABLEKS", // 15
  "LOP_SETTABLEKS", // 16
  "LOP_GETTABLEN", // 17
  "LOP_SETTABLEN", // 18
  "LOP_NEWCLOSURE", // 19
  "LOP_NAMECALL", // 20
  "LOP_CALL", // 21
  "LOP_RETURN", // 22
  "LOP_JUMP", // 23
  "LOP_JUMPBACK", // 24
  "LOP_JUMPIF", // 25
  "LOP_JUMPIFNOT", // 26
  "LOP_JUMPIFEQ", // 27
  "LOP_JUMPIFLE", // 28
  "LOP_JUMPIFLT", // 29
  "LOP_JUMPIFNOTEQ", // 30
  "LOP_JUMPIFNOTLE", // 31
  "LOP_JUMPIFNOTLT", // 32
  "LOP_ADD", // 33
  "LOP_SUB", // 34
  "LOP_MUL", // 35
  "LOP_DIV", // 36
  "LOP_MOD", // 37
  "LOP_POW", // 38
  "LOP_ADDK", // 39
  "LOP_SUBK", // 40
  "LOP_MULK", // 41
  "LOP_DIVK", // 42
  "LOP_MODK", // 43
  "LOP_POWK", // 44
  "LOP_AND", // 45
  "LOP_OR", // 46
  "LOP_ANDK", // 47
  "LOP_ORK", // 48
  "LOP_CONCAT", // 49
  "LOP_NOT", // 50
  "LOP_MINUS", // 51
  "LOP_LENGTH", // 52
  "LOP_NEWTABLE", // 53
  "LOP_DUPTABLE", // 54
  "LOP_SETLIST", // 55
  "LOP_FORNPREP", // 56
  "LOP_FORNLOOP", // 57
  "LOP_FORGLOOP", // 58
  "LOP_FORGPREP_INEXT", // 59
  "LOP_FASTCALL3", // 60 (v6+; DEP_FORGLOOP_INEXT before)
  "LOP_FORGPREP_NEXT", // 61
  "LOP_NATIVECALL", // 62 (v4+; DEP_FORGLOOP_NEXT on v3)
  "LOP_GETVARARGS", // 63
  "LOP_DUPCLOSURE", // 64
  "LOP_PREPVARARGS", // 65
  "LOP_LOADKX", // 66
  "LOP_JUMPX", // 67
  "LOP_FASTCALL", // 68
  "LOP_COVERAGE", // 69
  "LOP_CAPTURE", // 70
  "LOP_SUBRK", // 71 (v5+; DEP_JUMPIFEQK before)
  "LOP_DIVRK", // 72 (v5+; DEP_JUMPIFNOTEQK before)
  "LOP_FASTCALL1", // 73
  "LOP_FASTCALL2", // 74
  "LOP_FASTCALL2K", // 75
  "LOP_FORGPREP", // 76
  "LOP_JUMPXEQKNIL", // 77
  "LOP_JUMPXEQKB", // 78
  "LOP_JUMPXEQKN", // 79
  "LOP_JUMPXEQKS", // 80
  "LOP_IDIV", // 81
  "LOP_IDIVK", // 82
  "LOP_GETUDATAKS", // 83
  "LOP_SETUDATAKS", // 84
  "LOP_NAMECALLUDATA", // 85
  "LOP_NEWCLASSMEMBER", // 86
  "LOP_CALLFB", // 87
  "LOP_CMPPROTO", // 88
  "LOP_FASTPCALL", // 89
  "LOP_NEWCLASS", // 90
  "LOP_CONSTRUCT", // 91
  "LOP_FINCONSTRUCT", // 92
  "LOP_GETPRIVATEFIELD", // 93
  "LOP_SETPRIVATEFIELD", // 94
];

// Opcodes that carry one trailing AUX 32-bit word (from getOpLength in
// BytecodeBuilder.h). FASTCALL3 (60) is gated to v6+ in opcodeLength().
const AUX_OPCODES: ReadonlySet<number> = new Set<number>([
  7, 8, 12, 15, 16, 20, 27, 28, 29, 30, 31, 32, 53, 55, 58, 60, 66, 74, 75,
  77, 78, 79, 80, 83, 84, 85, 86, 87, 88, 90, 91, 93, 94,
]);

function opcodeName(op: number, version: number): string {
  if (op >= 0 && op < OPCODE_NAMES.length) {
    if (op === 60 && version < 6) return "LOP_DEP_FORGLOOP_INEXT";
    if (op === 62 && version < 4) return "LOP_DEP_FORGLOOP_NEXT";
    if (op === 71 && version < 5) return "LOP_DEP_JUMPIFEQK";
    if (op === 72 && version < 5) return "LOP_DEP_JUMPIFNOTEQK";
    return OPCODE_NAMES[op] as string;
  }
  return "OP_" + op;
}

function opcodeLength(op: number, version: number): number {
  if (op === 60 && version < 6) return 1; // DEP_FORGLOOP_INEXT, no AUX
  return AUX_OPCODES.has(op) ? 2 : 1;
}

// ---------------------------------------------------------------------------
// Low-level reader (internal; throws ReadError, caught at the public boundary)
// ---------------------------------------------------------------------------

class ReadError extends Error {
  code: string;
  offset: number;
  constructor(code: string, offset: number, message: string) {
    super(message);
    this.name = "ReadError";
    this.code = code;
    this.offset = offset;
  }
}

class Reader {
  data: Uint8Array;
  view: DataView;
  pos: number;

  constructor(data: Uint8Array) {
    this.data = data;
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    this.pos = 0;
  }

  get remaining(): number {
    return this.data.length - this.pos;
  }

  private need(n: number): void {
    if (n < 0 || this.pos + n > this.data.length) {
      throw new ReadError("truncated", this.pos, `unexpected end of input: need ${n} byte(s) at offset ${this.pos}, have ${this.remaining}`);
    }
  }

  u8(): number {
    this.need(1);
    const v = this.data[this.pos] as number;
    this.pos += 1;
    return v;
  }

  skip(n: number): void {
    this.need(n);
    this.pos += n;
  }

  u32le(): number {
    this.need(4);
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  i32le(): number {
    this.need(4);
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  f32le(): number {
    this.need(4);
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  f64le(): number {
    this.need(8);
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  // Unsigned LEB128 (Luau writeVarInt): 7 bits per byte, 0x80 = continuation,
  // at most 5 bytes, value must fit in uint32.
  varint(): number {
    let value = 0;
    let shift = 0;
    for (let i = 0; i < 5; i++) {
      const start = this.pos;
      const b = this.u8();
      value += (b & 0x7f) * Math.pow(2, shift);
      if ((b & 0x80) === 0) {
        if (value > 0xffffffff) {
          throw new ReadError("varint-overflow", start, "varint value exceeds uint32");
        }
        return value;
      }
      shift += 7;
    }
    throw new ReadError("varint-too-long", this.pos, "varint exceeds 5 bytes");
  }
}

// ---------------------------------------------------------------------------
// Input normalization
// ---------------------------------------------------------------------------

function latin1ToBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
}

function bytesToLatin1(bytes: Uint8Array): string {
  // Chunked to avoid call-stack limits on long strings.
  let out = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const end = Math.min(bytes.length, i + CHUNK);
    out += String.fromCharCode.apply(null, Array.prototype.slice.call(bytes, i, end) as number[]);
  }
  return out;
}

let utf8Decoder: { decode(input?: Uint8Array): string } | null = null;
function decodeUtf8Safe(bytes: Uint8Array): string {
  if (utf8Decoder === null) utf8Decoder = new TextDecoder("utf-8", { fatal: false });
  return utf8Decoder.decode(bytes);
}

function tryBase64(s: string): Uint8Array | null {
  const cleaned = s.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (cleaned.length === 0 || cleaned.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return null;
  try {
    const bin = atob(cleaned);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
    return out;
  } catch {
    return null;
  }
}

function normalizeInput(input: Uint8Array | string): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (typeof input !== "string") {
    // Defensive: callers typed against Uint8Array | string, but JS callers can pass anything.
    return new Uint8Array(0);
  }
  if (input.length === 0) return new Uint8Array(0);
  const first = input.charCodeAt(0);
  // Raw latin1 bytecode always starts with a small version/control byte, which
  // is not in the base64 alphabet, so the two encodings are unambiguous.
  if (first >= VERSION_MIN && first <= VERSION_MAX) return latin1ToBytes(input);
  const b64 = tryBase64(input);
  if (b64 !== null) return b64;
  return latin1ToBytes(input);
}

// ---------------------------------------------------------------------------
// Parser internals
// ---------------------------------------------------------------------------

// Disassembly capture (only populated when disassembleBytecode runs; parseBytecode
// passes null and takes the exact same read paths, so its results are unchanged).
type CapturedConstant =
  | { kind: "string"; value: string }
  | { kind: "number"; value: number }
  | { kind: "boolean"; value: boolean }
  | { kind: "import"; path: string; segments: string[] }
  | { kind: "other" };

interface CapturedLineInfo {
  logSpan: number;
  /** Raw per-word lineinfo bytes (incremental offsets from the interval baseline). */
  deltas: number[];
  /** Raw per-interval baselines (incremental from the previous baseline). */
  baselines: number[];
}

interface CapturedCode {
  sizecode: number;
  /** Raw instruction + AUX words captured while walking the code section. */
  words: number[];
  /** True when the AUX-aware walk consumed the whole sizecode without overrun. */
  complete: boolean;
  lineInfo?: CapturedLineInfo;
}

interface Capture {
  code: Map<number, CapturedCode>;
  constants: Map<number, CapturedConstant[]>;
  /** Alias of ctx.rawStrings (filled in place by readStringTable). */
  strings: string[];
}

interface Ctx {
  r: Reader;
  version: number;
  functionCount: number;
  stringCount: number;
  rawStrings: string[];
  maxStrings: number;
  maxProtos: number;
  maxConstantsPerProto: number;
  result: BytecodeParseResult;
  capture: Capture | null;
}

interface ProtoParseOutcome {
  proto: BytecodeProto;
  stopped: boolean;
}

function makeEmptyConstants(): ProtoConstants {
  return {
    strings: [],
    numbers: [],
    ints: [],
    bools: [],
    nils: 0,
    vectors: [],
    imports: [],
    closures: [],
    constantCount: 0,
    skippedKinds: { kind9: 0, kind10: 0 },
    warnings: [],
  };
}

function readStringTable(ctx: Ctx): void {
  const { r, result } = ctx;
  const count = r.varint();
  ctx.stringCount = count;
  if (count > r.remaining) {
    throw new ReadError("bad-string-count", r.pos - 1, `string table count ${count} exceeds remaining ${r.remaining} byte(s)`);
  }
  const keep = Math.min(count, ctx.maxStrings);
  const seen = new Map<string, true>();
  let duplicates = 0;
  for (let i = 0; i < count; i++) {
    const lenStart = r.pos;
    const len = r.varint();
    if (len > r.remaining) {
      throw new ReadError("truncated", lenStart, `string ${i} length ${len} exceeds remaining ${r.remaining} byte(s)`);
    }
    if (i < keep) {
      const raw = r.data.subarray(r.pos, r.pos + len);
      const key = bytesToLatin1(raw);
      const decoded = decodeUtf8Safe(raw);
      ctx.rawStrings.push(decoded);
      if (!seen.has(key)) {
        seen.set(key, true);
        result.strings.push(decoded);
      } else {
        duplicates++;
      }
    }
    r.skip(len);
  }
  if (count > keep) {
    result.stringsTruncated = true;
    result.warnings.push(`string table truncated: kept ${keep} of ${count} entries (maxStrings=${ctx.maxStrings})`);
  }
  if (duplicates > 0) {
    result.warnings.push(`string table deduplicated: ${duplicates} duplicate entr${duplicates === 1 ? "y" : "ies"} removed from output`);
  }
}

// Probing the optional userdata type map: repeated (u8 indexPlusOne != 0,
// varint stringTableIndex) terminated by u8 0. Validates monotonic indices and
// in-range string refs; backtracks (restores position) on any anomaly.
function probeUserdataMap(r: Reader, stringCount: number): boolean {
  const start = r.pos;
  let prev = 0;
  try {
    for (let i = 0; i < MAX_USERDATA_MAP_ENTRIES; i++) {
      const indexPlusOne = r.u8();
      if (indexPlusOne === 0) return true;
      if (indexPlusOne <= prev) {
        r.pos = start;
        return false;
      }
      const ref = r.varint();
      if (ref >= stringCount) {
        r.pos = start;
        return false;
      }
      prev = indexPlusOne;
    }
    r.pos = start;
    return false;
  } catch {
    r.pos = start;
    return false;
  }
}

function parseConstants(ctx: Ctx, index: number, constants: ProtoConstants, captured?: CapturedConstant[]): boolean {
  const { r, version, result } = ctx;
  const count = r.varint();
  const cap = Math.min(count, ctx.maxConstantsPerProto);
  const warnConst = (msg: string): void => {
    constants.warnings.push(msg);
    result.warnings.push(`proto ${index}: ${msg}`);
  };
  let unresolvedWarned = false;
  let stopped = false;
  let decoded = 0;

  for (let c = 0; c < cap; c++) {
    decoded++;
    const tag = r.u8();
    switch (tag) {
      case 0: // LBC_CONSTANT_NIL
        constants.nils++;
        if (captured) captured[c] = { kind: "other" };
        break;
      case 1: {
        // LBC_CONSTANT_BOOLEAN
        const b = r.u8();
        if (b === 0) {
          constants.bools.push(false);
          if (captured) captured[c] = { kind: "boolean", value: false };
        } else if (b === 1) {
          constants.bools.push(true);
          if (captured) captured[c] = { kind: "boolean", value: true };
        } else {
          constants.bools.push(null);
          if (captured) captured[c] = { kind: "other" };
          warnConst(`constant ${c}: boolean payload ${b} is not 0/1`);
        }
        break;
      }
      case 2: {
        // LBC_CONSTANT_NUMBER (f64)
        const num = r.f64le();
        constants.numbers.push(num);
        if (captured) captured[c] = { kind: "number", value: num };
        break;
      }
      case 3: {
        // LBC_CONSTANT_STRING (varint string table index)
        const idx = r.varint();
        if (idx >= ctx.stringCount) {
          warnConst(`constant ${c}: string index ${idx} out of range (stringCount=${ctx.stringCount})`);
          constants.strings.push(idx);
          if (captured) captured[c] = { kind: "other" };
        } else if (idx < ctx.rawStrings.length) {
          const s = ctx.rawStrings[idx] as string;
          constants.strings.push(s);
          if (captured) captured[c] = { kind: "string", value: s };
        } else {
          // Index is valid in the table but its entry was dropped by the cap.
          constants.strings.push(idx);
          if (captured) captured[c] = { kind: "other" };
          if (!unresolvedWarned) {
            unresolvedWarned = true;
            warnConst(`constant ${c}: string index ${idx} not resolvable (beyond maxStrings cap); index reported`);
          }
        }
        break;
      }
      case 4: {
        // LBC_CONSTANT_IMPORT: u32 = count<<30 | id0<<20 | id1<<10 | id2
        const v = r.u32le();
        const importCount = (v >>> 30) & 0x3;
        const ids = [(v >>> 20) & 0x3ff, (v >>> 10) & 0x3ff, v & 0x3ff];
        if (importCount < 1 || importCount > 3) {
          warnConst(`constant ${c}: import count ${importCount} outside 1..3`);
        }
        for (let k = 0; k < Math.min(importCount, 3); k++) {
          const id = ids[k] as number;
          if (id >= ctx.stringCount) {
            warnConst(`constant ${c}: import string index ${id} out of range (stringCount=${ctx.stringCount})`);
          }
        }
        constants.imports.push(v);
        if (captured) {
          let path: string | undefined;
          let segments: string[] | undefined;
          if (importCount >= 1 && importCount <= 3) {
            const parts: string[] = [];
            let allResolved = true;
            for (let k = 0; k < importCount; k++) {
              const id = ids[k] as number;
              if (id >= ctx.rawStrings.length) {
                allResolved = false;
                break;
              }
              parts.push(ctx.rawStrings[id] as string);
            }
            if (allResolved) {
              path = parts.join(".");
              segments = parts;
            }
          }
          captured[c] = path !== undefined && segments !== undefined
            ? { kind: "import", path, segments }
            : { kind: "other" };
        }
        break;
      }
      case 5: {
        // LBC_CONSTANT_TABLE: varint length, length x varint keyStringIndex
        if (captured) captured[c] = { kind: "other" };
        const len = r.varint();
        if (len > MAX_CONSTANT_ITEMS) {
          throw new ReadError("table-too-large", r.pos, `constant ${c}: table shape length ${len} exceeds cap ${MAX_CONSTANT_ITEMS}`);
        }
        for (let k = 0; k < len; k++) {
          const key = r.varint();
          if (key >= ctx.stringCount) {
            warnConst(`constant ${c}: table key string index ${key} out of range (stringCount=${ctx.stringCount})`);
          }
        }
        break;
      }
      case 6: {
        // LBC_CONSTANT_CLOSURE: varint childProtoIndex
        if (captured) captured[c] = { kind: "other" };
        const child = r.varint();
        if (child >= ctx.functionCount) {
          warnConst(`constant ${c}: closure proto index ${child} out of range (functionCount=${ctx.functionCount})`);
        }
        constants.closures.push(child);
        break;
      }
      case 7: {
        // LBC_CONSTANT_VECTOR: 4 x f32 (v5+)
        if (captured) captured[c] = { kind: "other" };
        if (version < 5) warnConst(`constant ${c}: VECTOR constant in bytecode v${version} (introduced v5)`);
        const x = r.f32le();
        const y = r.f32le();
        const z = r.f32le();
        const w = r.f32le();
        constants.vectors.push({ x, y, z, w });
        break;
      }
      case 8: {
        // LBC_CONSTANT_TABLE_WITH_CONSTANTS (v7+):
        // varint length, length x (varint keyStringIndex, i32 constantIndexOrMinus1)
        if (captured) captured[c] = { kind: "other" };
        if (version < 7) warnConst(`constant ${c}: TABLE_WITH_CONSTANTS in bytecode v${version} (introduced v7)`);
        const len = r.varint();
        if (len > MAX_CONSTANT_ITEMS) {
          throw new ReadError("table-too-large", r.pos, `constant ${c}: table_with_constants length ${len} exceeds cap ${MAX_CONSTANT_ITEMS}`);
        }
        for (let k = 0; k < len; k++) {
          const key = r.varint();
          const constIdx = r.i32le();
          if (key >= ctx.stringCount) {
            warnConst(`constant ${c}: table_with_constants key ${key} out of range (stringCount=${ctx.stringCount})`);
          }
          if (constIdx < -1) {
            warnConst(`constant ${c}: table_with_constants constant index ${constIdx} below -1 sentinel`);
          } else if (constIdx >= 0 && constIdx >= count) {
            warnConst(`constant ${c}: table_with_constants constant index ${constIdx} out of range (constantCount=${count})`);
          }
        }
        break;
      }
      case 9: {
        // LBC_CONSTANT_INTEGER_DEPRECATED: payload format not decoded (research v1 skip).
        if (captured) captured[c] = { kind: "other" };
        constants.skippedKinds.kind9++;
        warnConst(`constant ${c}: kind 9 (INTEGER_DEPRECATED) not decoded; stopping constant scan for this proto`);
        stopped = true;
        break;
      }
      case 10: {
        // LBC_CONSTANT_CLASS_SHAPE: payload not decoded (research v1 skip).
        if (captured) captured[c] = { kind: "other" };
        constants.skippedKinds.kind10++;
        warnConst(`constant ${c}: kind 10 (CLASS_SHAPE) not decoded; stopping constant scan for this proto`);
        stopped = true;
        break;
      }
      case 11: {
        // LBC_CONSTANT_VECTORD: 4 x f64 (v13+)
        if (captured) captured[c] = { kind: "other" };
        if (version < 13) warnConst(`constant ${c}: VECTORD constant in bytecode v${version} (introduced v13)`);
        const x = r.f64le();
        const y = r.f64le();
        const z = r.f64le();
        const w = r.f64le();
        constants.vectors.push({ x, y, z, w });
        break;
      }
      default: {
        if (captured) captured[c] = { kind: "other" };
        warnConst(`constant ${c}: unknown constant tag ${tag}; stopping constant scan for this proto`);
        stopped = true;
        break;
      }
    }
    if (stopped) break;
  }

  constants.constantCount = decoded;
  if (count > cap && !stopped) {
    warnConst(`constant cap reached: decoded ${cap} of ${count} constants (maxConstantsPerProto=${ctx.maxConstantsPerProto})`);
    stopped = true;
  }
  return stopped;
}

function parseProto(ctx: Ctx, index: number): ProtoParseOutcome {
  const { r, version, result } = ctx;

  const maxStackSize = r.u8();
  const numParams = r.u8();
  const numUpvalues = r.u8();
  const isVararg = r.u8() !== 0;

  let flags: number | undefined;
  if (version >= 4) {
    flags = r.u8();
    const typeinfoSize = r.varint();
    if (typeinfoSize > MAX_TYPED_INFO_BYTES) {
      throw new ReadError("typeinfo-too-large", r.pos, `proto ${index}: typeinfo size ${typeinfoSize} exceeds cap ${MAX_TYPED_INFO_BYTES}`);
    }
    r.skip(typeinfoSize);
  }

  // Code section + AUX-aware opcode histogram.
  const sizecode = r.varint();
  if (sizecode > MAX_CODE_WORDS) {
    throw new ReadError("code-too-large", r.pos, `proto ${index}: sizecode ${sizecode} exceeds cap ${MAX_CODE_WORDS}`);
  }
  const capture = ctx.capture;
  let capturedCode: CapturedCode | undefined;
  if (capture !== null) {
    capturedCode = { sizecode, words: [], complete: false };
    capture.code.set(index, capturedCode);
  }
  const histogram: Record<string, number> = {};
  let exact = true;
  let unknownOps = 0;
  let overrunOp = -1;
  let overrunName = "";
  let consumed = 0;
  let overrun = false;

  while (consumed < sizecode) {
    const word = r.u32le();
    if (capturedCode) capturedCode.words.push(word);
    const op = word & 0xff;
    let name: string;
    if (op >= OPCODE_NAMES.length) {
      name = "OP_" + op;
      exact = false;
      unknownOps++;
    } else {
      name = opcodeName(op, version);
    }
    histogram[name] = (histogram[name] ?? 0) + 1;
    consumed++;
    const len = opcodeLength(op, version);
    for (let k = 1; k < len; k++) {
      if (consumed >= sizecode) {
        overrun = true;
        overrunOp = op;
        overrunName = name;
        exact = false;
        break;
      }
      const auxWord = r.u32le();
      if (capturedCode) capturedCode.words.push(auxWord);
      consumed++;
    }
    if (overrun) break;
  }
  if (capturedCode) capturedCode.complete = !overrun;
  if (overrun) {
    result.warnings.push(`proto ${index}: opcode ${overrunName} (${overrunOp}) expects an AUX word but the code section ended; histogram approximate`);
  }
  if (unknownOps > 0) {
    result.warnings.push(`proto ${index}: ${unknownOps} unknown opcode byte(s) (>= ${OPCODE_NAMES.length}) counted as OP_<n>; histogram may be approximate or opcode-shuffled`);
  }

  // Constants.
  const constants = makeEmptyConstants();
  let capturedConstants: CapturedConstant[] | undefined;
  if (capture !== null) {
    capturedConstants = [];
    capture.constants.set(index, capturedConstants);
  }
  const stopped = parseConstants(ctx, index, constants, capturedConstants);
  let childProtoCount = 0;

  if (!stopped) {
    // Child protos.
    const childCount = r.varint();
    childProtoCount = childCount;
    if (childCount > MAX_CHILD_PROTOS) {
      throw new ReadError("child-cap", r.pos, `proto ${index}: child proto count ${childCount} exceeds cap ${MAX_CHILD_PROTOS}`);
    }
    for (let i = 0; i < childCount; i++) {
      const child = r.varint();
      if (child >= ctx.functionCount) {
        result.warnings.push(`proto ${index}: child proto index ${child} out of range (functionCount=${ctx.functionCount})`);
      }
    }

    // Debug info: line defined + name.
    r.varint(); // debugLineDefined
    const debugName = r.varint();
    if (debugName >= ctx.stringCount) {
      result.warnings.push(`proto ${index}: debug name string index ${debugName} out of range (stringCount=${ctx.stringCount})`);
    }

    // Line info.
    const hasLines = r.u8();
    if (hasLines !== 0) {
      const logSpan = r.u8();
      let deltas: number[] | undefined;
      if (capturedCode) {
        deltas = new Array<number>(sizecode);
        for (let i = 0; i < sizecode; i++) deltas[i] = r.u8();
      } else {
        r.skip(sizecode); // one u8 delta per code word
      }
      let baselineCount = 0;
      if (sizecode > 0 && logSpan <= 31) {
        baselineCount = Math.floor((sizecode - 1) / Math.pow(2, logSpan)) + 1;
      } else if (sizecode > 0) {
        throw new ReadError("bad-logspan", r.pos - 1, `proto ${index}: line info logSpan ${logSpan} out of range`);
      }
      let baselines: number[] | undefined;
      if (capturedCode) {
        baselines = new Array<number>(baselineCount);
        for (let i = 0; i < baselineCount; i++) baselines[i] = r.i32le();
      } else {
        r.skip(baselineCount * 4);
      }
      if (capturedCode && deltas !== undefined && baselines !== undefined) {
        capturedCode.lineInfo = { logSpan, deltas, baselines };
      }
    }

    // Debug locals / upvalues.
    const hasDebug = r.u8();
    if (hasDebug !== 0) {
      const localCount = r.varint();
      if (localCount > MAX_DEBUG_LOCALS) {
        throw new ReadError("debug-cap", r.pos, `proto ${index}: debug local count ${localCount} exceeds cap ${MAX_DEBUG_LOCALS}`);
      }
      for (let i = 0; i < localCount; i++) {
        const nameIdx = r.varint();
        r.varint(); // startpc
        r.varint(); // endpc
        r.u8(); // reg
        if (nameIdx >= ctx.stringCount) {
          result.warnings.push(`proto ${index}: debug local name index ${nameIdx} out of range (stringCount=${ctx.stringCount})`);
        }
      }
      const upvalueCount = r.varint();
      if (upvalueCount > MAX_DEBUG_LOCALS) {
        throw new ReadError("debug-cap", r.pos, `proto ${index}: debug upvalue count ${upvalueCount} exceeds cap ${MAX_DEBUG_LOCALS}`);
      }
      for (let i = 0; i < upvalueCount; i++) {
        const nameIdx = r.varint();
        if (nameIdx >= ctx.stringCount) {
          result.warnings.push(`proto ${index}: debug upvalue name index ${nameIdx} out of range (stringCount=${ctx.stringCount})`);
        }
      }
    }

    // Feedback slots (v11+): varint count, each (u8 kind, payload).
    if (version >= 11) {
      const slotCount = r.varint();
      if (slotCount > MAX_FEEDBACK_SLOTS) {
        throw new ReadError("feedback-cap", r.pos, `proto ${index}: feedback slot count ${slotCount} exceeds cap ${MAX_FEEDBACK_SLOTS}`);
      }
      for (let i = 0; i < slotCount; i++) {
        const kind = r.u8();
        if (kind === 0) r.varint(); // LFT_CALLTARGET -> pc
        else if (kind === 1) r.varint(); // LFT_CONSTRUCT -> shape
        else {
          throw new ReadError("bad-feedback-slot", r.pos - 1, `proto ${index}: unknown feedback slot kind ${kind}; cannot skip payload`);
        }
      }
    }

    // Cost (v12+, only when LPF_INLINABLE).
    if (version >= 12 && flags !== undefined && (flags & LPF_INLINABLE) !== 0) {
      r.varint();
    }
  }

  // NOTE: TABLE_WITH_CONSTANTS indices were validated inline in parseConstants
  // against the proto's total constant count (and the -1 sentinel allowed).

  const proto: BytecodeProto = {
    index,
    maxStackSize,
    numParams,
    numUpvalues,
    isVararg,
    ...(flags !== undefined ? { flags } : {}),
    sizeCode: sizecode,
    codeLength: sizecode,
    constants,
    opcodeHistogram: histogram,
    opcodeExact: exact,
    childProtoCount,
  };
  return { proto, stopped };
}

function computeTotals(result: BytecodeParseResult): BytecodeTotals {
  const merged: Record<string, number> = {};
  let constantCount = 0;
  for (const p of result.protos) {
    for (const [k, v] of Object.entries(p.opcodeHistogram)) {
      merged[k] = (merged[k] ?? 0) + v;
    }
    constantCount += p.constants.constantCount;
  }
  return {
    protoCount: result.protos.length,
    stringCount: result.strings.length,
    constantCount,
    opcodeHistogram: merged,
  };
}

function clampCap(v: unknown, fallback: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  if (v <= 0) return 0;
  return Math.floor(v);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Parse a Luau bytecode blob into a structural summary. Never throws.
 *
 * `input` may be a Uint8Array, a latin1/binary string (charCode & 0xff), or a
 * base64 string. Static only: no execution, no evaluation, no I/O.
 */
export function parseBytecode(
  input: Uint8Array | string,
  opts?: BytecodeParseOptions,
): BytecodeParseResult {
  return runParse(input, opts, null);
}

/** Shared parser core: capture is null for parseBytecode, populated for disassembleBytecode. */
function runParse(
  input: Uint8Array | string,
  opts: BytecodeParseOptions | undefined,
  capture: Capture | null,
): BytecodeParseResult {
  const result: BytecodeParseResult = {
    ok: false,
    strings: [],
    stringsTruncated: false,
    protos: [],
    totals: { protoCount: 0, stringCount: 0, constantCount: 0, opcodeHistogram: {} },
    errors: [],
    warnings: [],
  };

  try {
    const maxStrings = clampCap(opts?.maxStrings, DEFAULT_MAX_STRINGS);
    const maxProtos = clampCap(opts?.maxProtos, DEFAULT_MAX_PROTOS);
    const maxConstantsPerProto = clampCap(opts?.maxConstantsPerProto, DEFAULT_MAX_CONSTANTS_PER_PROTO);

    let data: Uint8Array;
    try {
      data = normalizeInput(input);
    } catch (e) {
      result.errors.push(`input normalization failed: ${e instanceof Error ? e.message : String(e)}`);
      return result;
    }

    if (data.length === 0) {
      result.errors.push("empty input: bytecode blob has 0 bytes");
      return result;
    }

    const r = new Reader(data);
    const version = r.u8();
    result.version = version;
    const supported = version >= VERSION_MIN && version <= VERSION_MAX;
    result.versionSupported = supported;
    result.experimental = version === VERSION_CLASSES;

    if (!supported && version !== VERSION_CLASSES) {
      result.errors.push(`unsupported bytecode version ${version} (expected ${VERSION_MIN}..${VERSION_MAX}, or ${VERSION_CLASSES} experimental)`);
      return result;
    }
    if (version === VERSION_CLASSES) {
      result.warnings.push(`bytecode version ${version} is the experimental Luau Classes WIP; layout may not match and results are best-effort`);
    }

    if (version >= 4) {
      const typeVersion = r.u8();
      result.typeVersion = typeVersion;
      if (version !== VERSION_CLASSES && (typeVersion < 1 || typeVersion > 3)) {
        result.warnings.push(`type encoding version ${typeVersion} outside known range 1..3; continuing defensively`);
      }
    }

    if (data.length > MAX_INPUT_BYTES) {
      result.errors.push(`input size ${data.length} exceeds cap ${MAX_INPUT_BYTES} bytes`);
      return result;
    }

    const ctx: Ctx = {
      r,
      version,
      functionCount: 0,
      stringCount: 0,
      rawStrings: [],
      maxStrings,
      maxProtos,
      maxConstantsPerProto,
      result,
      capture,
    };
    if (capture !== null) capture.strings = ctx.rawStrings;

    // String table.
    readStringTable(ctx);

    // Optional userdata type map: only probed for typeVersion >= 3.
    if (result.typeVersion !== undefined && result.typeVersion >= 3) {
      const mapStart = r.pos;
      const ok = probeUserdataMap(r, ctx.stringCount);
      if (!ok) {
        r.pos = mapStart;
        result.warnings.push("userdata type map probe did not validate; assuming the section is absent");
      }
    }

    // Function count.
    const functionCount = r.varint();
    ctx.functionCount = functionCount;
    result.functionCount = functionCount;
    if (functionCount === 0) {
      throw new ReadError("no-functions", r.pos, "functionCount is 0; a bytecode blob must contain at least one proto");
    }

    // Protos.
    let protoCapWarned = false;
    let skippedByCap = 0;
    for (let i = 0; i < functionCount; i++) {
      if (i >= maxProtos) {
        if (version >= 12) {
          if (!protoCapWarned) {
            protoCapWarned = true;
            result.warnings.push(`proto cap reached: parsed ${result.protos.length} of ${functionCount} protos (maxProtos=${maxProtos}); remaining protos skipped by size`);
          }
          const size = r.varint();
          if (size > r.remaining) {
            throw new ReadError("truncated", r.pos, `proto ${i} declared size ${size} exceeds remaining ${r.remaining} byte(s)`);
          }
          r.skip(size);
          skippedByCap++;
          continue;
        }
        throw new ReadError("proto-cap", r.pos, `functionCount ${functionCount} exceeds maxProtos=${maxProtos} and bytecode v${version} has no per-proto size prefix`);
      }

      let protoEnd = -1;
      if (version >= 12) {
        const size = r.varint();
        if (size > r.remaining) {
          throw new ReadError("truncated", r.pos, `proto ${i} declared size ${size} exceeds remaining ${r.remaining} byte(s)`);
        }
        protoEnd = r.pos + size;
      }

      const outcome = parseProto(ctx, i);
      result.protos.push(outcome.proto);

      if (protoEnd >= 0) {
        if (r.pos > protoEnd) {
          throw new ReadError("proto-overrun", protoEnd, `proto ${i} parse read ${r.pos - protoEnd} byte(s) past its declared size`);
        }
        const leftover = protoEnd - r.pos;
        if (leftover > 0) {
          if (!outcome.stopped) {
            result.warnings.push(`proto ${i}: skipped ${leftover} trailing byte(s) inside declared proto size`);
          }
          r.pos = protoEnd;
        }
      } else if (outcome.stopped) {
        throw new ReadError("unsupported-constant-kind", r.pos, `proto ${i}: stopped early (unsupported constant payload) and bytecode v${version} has no proto size prefix to resynchronize`);
      }
    }

    // Trailing main function index.
    const mainIndex = r.varint();
    result.mainFunctionIndex = mainIndex;
    if (mainIndex >= functionCount) {
      result.errors.push(`mainFunctionIndex ${mainIndex} out of range (functionCount=${functionCount})`);
    }
    if (skippedByCap > 0) {
      result.warnings.push(`${skippedByCap} proto(s) skipped due to maxProtos cap; mainFunctionIndex may refer to an unparsed proto`);
    }
    if (r.remaining > 0) {
      result.warnings.push(`${r.remaining} trailing byte(s) after mainFunctionIndex were not parsed`);
    }

    result.ok = result.errors.length === 0;
    return result;
  } catch (e) {
    if (e instanceof ReadError) {
      result.errors.push(`${e.code} at offset ${e.offset}: ${e.message}`);
    } else {
      result.errors.push(`internal error: ${e instanceof Error ? e.message : String(e)}`);
    }
    result.ok = false;
    return result;
  } finally {
    result.totals = computeTotals(result);
  }
}

/** Exposed for callers/tests that want the opcode name mapping without parsing. */
export function luauOpcodeName(op: number, version: number = VERSION_MAX): string {
  return opcodeName(op, version);
}

/** Number of known opcodes in the master Luau enum. */
export const LUAU_OPCODE_COUNT = OPCODE_NAMES.length;

// ---------------------------------------------------------------------------
// Disassembly v2 (additive; reuses the parser core above)
// ---------------------------------------------------------------------------

function clampDisasmInstructions(v: unknown): number {
  const n = clampCap(v, DEFAULT_DISASM_MAX_INSTRUCTIONS_PER_PROTO);
  return Math.min(n, ABS_MAX_DISASM_INSTRUCTIONS_PER_PROTO);
}

function clampDisasmProtos(v: unknown): number {
  const n = clampCap(v, DEFAULT_DISASM_MAX_PROTOS);
  return Math.min(n, DEFAULT_MAX_PROTOS);
}

function resolveCapturedConstant(consts: CapturedConstant[] | undefined, index: number): string | undefined {
  if (consts === undefined || !Number.isFinite(index)) return undefined;
  const i = Math.trunc(index);
  if (i < 0 || i >= consts.length) return undefined;
  const c = consts[i];
  if (c === undefined) return undefined;
  switch (c.kind) {
    case "string":
      return c.value;
    case "number":
      return String(c.value);
    case "boolean":
      return c.value ? "true" : "false";
    case "import":
      return c.path;
    default:
      return undefined;
  }
}

function decodeImportPathFromIid(iid: number, strings: string[]): string | undefined {
  const count = (iid >>> 30) & 0x3;
  if (count < 1 || count > 3) return undefined;
  const ids = [(iid >>> 20) & 0x3ff, (iid >>> 10) & 0x3ff, iid & 0x3ff];
  const parts: string[] = [];
  for (let k = 0; k < count; k++) {
    const id = ids[k] as number;
    if (id >= strings.length) return undefined;
    parts.push(strings[id] as string);
  }
  return parts.join(".");
}

/** Constant table indices referenced by an instruction (AUX-aware, per Bytecode.h operand docs). */function instructionConstantIndices(op: number, version: number, word: number, aux: number | undefined): number[] {
  const cByte = (word >>> 24) & 0xff;
  const d = (word >>> 16) & 0xffff;
  switch (op) {
    case 5: // LOADK: D = constant index
    case 12: // GETIMPORT: D = constant index (IMPORT constant)
    case 54: // DUPTABLE: D = constant index (TABLE_WITH_CONSTANTS)
    case 64: // DUPCLOSURE: D = constant index (CLOSURE)
      return [d];
    case 7: // GETGLOBAL: AUX = constant index
    case 8: // SETGLOBAL: AUX = constant index
    case 15: // GETTABLEKS: AUX = constant index
    case 16: // SETTABLEKS: AUX = constant index
    case 20: // NAMECALL: AUX = constant index
    case 66: // LOADKX: AUX = constant index
      return aux !== undefined ? [aux] : [];
    case 39: // ADDK C = constant index
    case 40: // SUBK
    case 41: // MULK
    case 42: // DIVK
    case 43: // MODK
    case 44: // POWK
    case 47: // ANDK
    case 48: // ORK
    case 82: // IDIVK
      return [cByte];
    case 71: // SUBRK (v5+; older slots are DEP_JUMPIFEQK*)
    case 72: // DIVRK (v5+; older slots are DEP_JUMPIFNOTEQK*)
      return version >= 5 ? [cByte] : [];
    case 75: // FASTCALL2K: AUX = constant index
      return aux !== undefined ? [aux] : [];
    case 79: // JUMPXEQKN: AUX low 24 bits = constant index
    case 80: // JUMPXEQKS: AUX low 24 bits = constant index
      return aux !== undefined ? [aux & 0xffffff] : [];
    case 83: // GETUDATAKS: AUX low 16 bits = constant index
    case 84: // SETUDATAKS
    case 85: // NAMECALLUDATA
      return aux !== undefined ? [aux & 0xffff] : [];
    case 86: {
      // NEWCLASSMEMBER: public method -> AUX is the name constant index; private -> index only
      const b = (word >>> 16) & 0xff;
      return (b & 1) === 0 && aux !== undefined ? [aux] : [];
    }
    case 90: // NEWCLASS (experimental): AUX = constant index
      return aux !== undefined ? [aux] : [];
    default:
      return [];
  }
}

function instructionConstants(
  op: number,
  version: number,
  word: number,
  aux: number | undefined,
  consts: CapturedConstant[] | undefined,
  strings: string[],
): string[] | undefined {
  const out: string[] = [];
  if (op === 12) {
    // GETIMPORT: resolve the constant index in D; fall back to decoding the AUX iid.
    const d = (word >>> 16) & 0xffff;
    const direct = resolveCapturedConstant(consts, d);
    if (direct !== undefined) out.push(direct);
    else if (aux !== undefined) {
      const path = decodeImportPathFromIid(aux, strings);
      if (path !== undefined) out.push(path);
    }
    return out.length > 0 ? out : undefined;
  }
  for (const idx of instructionConstantIndices(op, version, word, aux)) {
    const v = resolveCapturedConstant(consts, idx);
    if (v !== undefined) out.push(v);
  }
  return out.length > 0 ? out : undefined;
}

// ---------------------------------------------------------------------------
// Disassembly v2.1 helpers: jump targets, basic blocks, safe constant folds
// ---------------------------------------------------------------------------

/** Operand width that carries a jump's relative word offset. */
function jumpOperandKind(op: number): "D" | "E" | null {
  switch (op) {
    case 23: // JUMP
    case 24: // JUMPBACK
    case 25: // JUMPIF
    case 26: // JUMPIFNOT
    case 27: // JUMPIFEQ (+AUX)
    case 28: // JUMPIFLE (+AUX)
    case 29: // JUMPIFLT (+AUX)
    case 30: // JUMPIFNOTEQ (+AUX)
    case 31: // JUMPIFNOTLE (+AUX)
    case 32: // JUMPIFNOTLT (+AUX)
    case 56: // FORNPREP
    case 57: // FORNLOOP
    case 58: // FORGLOOP (+AUX)
    case 59: // FORGPREP_INEXT
    case 61: // FORGPREP_NEXT
    case 76: // FORGPREP
    case 77: // JUMPXEQKNIL (+AUX)
    case 78: // JUMPXEQKB (+AUX)
    case 79: // JUMPXEQKN (+AUX)
    case 80: // JUMPXEQKS (+AUX)
      return "D";
    case 67: // JUMPX: signed 24-bit E
      return "E";
    default:
      return null;
  }
}

/** Signed 16-bit D field (bits 16..31). */
function signedD(word: number): number {
  const d = (word >>> 16) & 0xffff;
  return d >= 0x8000 ? d - 0x10000 : d;
}

/** Signed 24-bit E field (bits 8..31). */
function signedE(word: number): number {
  const e = (word >>> 8) & 0xffffff;
  return e >= 0x800000 ? e - 0x1000000 : e;
}

/** Ops that end a straight-line run of code (fall-through after them is a leader). */
function endsStraightLine(op: number): boolean {
  return op === 22 || op === 1 || jumpOperandKind(op) !== null;
}

/** Ops that write registers we cannot track one-by-one (call results, loops, upvalues). */
const FULL_CLEAR_OPS: ReadonlySet<number> = new Set<number>([
  1, // BREAK
  8, // SETGLOBAL
  10, // SETUPVAL
  11, // CLOSEUPVALS
  14, // SETTABLE
  16, // SETTABLEKS
  18, // SETTABLEN
  19, // NEWCLOSURE
  21, // CALL
  22, // RETURN
  55, // SETLIST
  56, // FORNPREP
  57, // FORNLOOP
  58, // FORGLOOP
  59, // FORGPREP_INEXT
  61, // FORGPREP_NEXT
  63, // GETVARARGS
  64, // DUPCLOSURE
  65, // PREPVARARGS
  70, // CAPTURE
  76, // FORGPREP
  84, // SETUDATAKS
  87, // CALLFB
  89, // FASTPCALL
  91, // CONSTRUCT
  92, // FINCONSTRUCT
]);

const BINARY_FOLD_SYMBOLS: ReadonlyMap<number, string> = new Map<number, string>([
  [33, "+"], // ADD
  [34, "-"], // SUB
  [35, "*"], // MUL
  [36, "/"], // DIV
  [37, "%"], // MOD
  [38, "^"], // POW
]);

const K_FOLD_SYMBOLS: ReadonlyMap<number, string> = new Map<number, string>([
  [39, "+"], // ADDK
  [40, "-"], // SUBK
  [41, "*"], // MULK
  [42, "/"], // DIVK
  [43, "%"], // MODK
  [44, "^"], // POWK
  [82, "//"], // IDIVK
]);

/**
 * Luau-safe arithmetic fold allowlist (
 * liftingTechniques[4]). Returns null whenever Luau semantics would not be
 * exactly reproduced by a JS number op, so callers omit the preview instead of
 * guessing:
 *   - any non-finite operand (NaN / inf) is refused;
 *   - `/`, `//` and `%` with a zero divisor are refused (Luau `//0` raises,
 *     `/0` yields inf);
 *   - any non-finite result is refused (overflow to inf, 0/0, negative base
 *     with fractional exponent -> NaN);
 *   - string concat coercion never reaches here (CONCAT is not a fold opcode).
 * Comparisons are deliberately not folded (NaN compares all-false in Luau).
 */
function foldArithmetic(sym: string, a: number, b: number): number | null {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  let r: number;
  switch (sym) {
    case "+":
      r = a + b;
      break;
    case "-":
      r = a - b;
      break;
    case "*":
      r = a * b;
      break;
    case "/":
      if (b === 0) return null;
      r = a / b;
      break;
    case "//":
      if (b === 0) return null;
      r = Math.floor(a / b);
      break;
    case "%":
      if (b === 0) return null;
      r = a % b;
      break;
    case "^":
      r = Math.pow(a, b);
      break;
    default:
      return null;
  }
  if (!Number.isFinite(r)) return null;
  return r;
}

/** Deterministic f64 rendering for fold previews (keeps negative zero distinct). */
function formatFoldNumber(v: number): string {
  if (Object.is(v, -0)) return "-0";
  return String(v);
}

function numberConstantAt(consts: CapturedConstant[] | undefined, index: number): number | null {
  if (consts === undefined || !Number.isFinite(index)) return null;
  const i = Math.trunc(index);
  if (i < 0 || i >= consts.length) return null;
  const c = consts[i];
  if (c === undefined || c.kind !== "number") return null;
  if (!Number.isFinite(c.value)) return null;
  return c.value;
}

interface DecodedInsn {
  offset: number;
  word: number;
  op: number;
  name: string;
  /** Words actually consumed by this instruction (1, or 2 when the AUX word is present). */
  length: number;
  aux?: number;
}

function buildDisasmProto(
  index: number,
  entry: CapturedCode,
  version: number,
  maxInstructions: number,
  consts: CapturedConstant[] | undefined,
  strings: string[],
): { proto: BytecodeDisasmProto; capHit: boolean; partial: boolean; warnings: string[] } {
  const instructions: BytecodeDisasmInstruction[] = [];
  const warnings: string[] = [];
  let truncated = !entry.complete || entry.words.length < entry.sizecode;
  let capHit = false;
  let partial = false;

  // Precompute decoded line values (baselines and deltas are stored incrementally
  // by BytecodeBuilder::writeLineInfo: baselines are differences from the previous
  // baseline, deltas are running offsets from the interval baseline).
  let lineBase: number[] | undefined;
  let lineOffset: number[] | undefined;
  if (entry.lineInfo !== undefined && entry.lineInfo.logSpan >= 0 && entry.lineInfo.logSpan <= 31) {
    const li = entry.lineInfo;
    lineBase = new Array<number>(li.baselines.length);
    let acc = 0;
    for (let i = 0; i < li.baselines.length; i++) {
      acc += li.baselines[i] as number;
      lineBase[i] = acc;
    }
    lineOffset = new Array<number>(li.deltas.length);
    let off = 0;
    for (let i = 0; i < li.deltas.length; i++) {
      off = (off + (li.deltas[i] as number)) & 0xff;
      lineOffset[i] = off;
    }
  }
  const lineFor = (pc: number): number | undefined => {
    if (lineBase === undefined || lineOffset === undefined || entry.lineInfo === undefined) return undefined;
    const bi = pc >> entry.lineInfo.logSpan;
    if (bi < 0 || bi >= lineBase.length || pc < 0 || pc >= lineOffset.length) return undefined;
    return (lineBase[bi] as number) + (lineOffset[pc] as number);
  };

  // Pass 1: decode the whole captured code section into instruction records.
  const decoded: DecodedInsn[] = [];
  let i = 0;
  while (i < entry.words.length) {
    const word = entry.words[i] as number;
    const op = word & 0xff;
    const name = op < OPCODE_NAMES.length ? opcodeName(op, version) : "OP_" + op;
    let aux: number | undefined;
    if (opcodeLength(op, version) === 2) {
      if (i + 1 < entry.words.length) {
        aux = entry.words[i + 1] as number;
      } else {
        partial = true;
        truncated = true;
      }
    }
    decoded.push({ offset: i, word, op, name, length: aux !== undefined ? 2 : 1, ...(aux !== undefined ? { aux } : {}) });
    i += aux !== undefined ? 2 : 1;
  }
  if (entry.words.length === 0 && entry.sizecode > 0 && !entry.complete) truncated = true;

  const emitted = decoded.length > maxInstructions ? decoded.slice(0, maxInstructions) : decoded;
  if (emitted.length < decoded.length) {
    truncated = true;
    capHit = true;
  }

  const allOffsets = new Set<number>(decoded.map((d) => d.offset));
  const emittedOffsets = new Set<number>(emitted.map((d) => d.offset));

  // Pass 2: resolve jump targets (opcode-operand semantics only: D int16 / E int24).
  const jumpTargets = new Map<number, number>();
  for (const insn of emitted) {
    const kind = jumpOperandKind(insn.op);
    if (kind === null) continue;
    const delta = kind === "D" ? signedD(insn.word) : signedE(insn.word);
    const target = insn.offset + insn.length + delta;
    if (!allOffsets.has(target)) {
      warnings.push(
        `proto ${index}: ${insn.name} at pc ${insn.offset} targets ${target}, which is not an instruction boundary (codeLength=${entry.words.length}); jumpTarget omitted`,
      );
      continue;
    }
    jumpTargets.set(insn.offset, target);
  }

  // Pass 3: basic blocks. Leaders = entry 0 + every jump target + fall-through
  // after a branch/return, restricted to emitted instruction starts.
  const leaders = new Set<number>();
  if (emitted.length > 0) leaders.add((emitted[0] as DecodedInsn).offset);
  for (let k = 0; k < emitted.length; k++) {
    const insn = emitted[k] as DecodedInsn;
    const target = jumpTargets.get(insn.offset);
    if (target !== undefined && emittedOffsets.has(target)) leaders.add(target);
    if (endsStraightLine(insn.op) && k + 1 < emitted.length) {
      leaders.add((emitted[k + 1] as DecodedInsn).offset);
    }
  }
  const leaderOffsets = Array.from(leaders)
    .filter((off) => emittedOffsets.has(off))
    .sort((a, b) => a - b);

  const basicBlocks: BytecodeDisasmBlock[] = [];
  if (emitted.length > 0) {
    let start = (emitted[0] as DecodedInsn).offset;
    for (let k = 1; k < emitted.length; k++) {
      const insn = emitted[k] as DecodedInsn;
      if (leaders.has(insn.offset)) {
        basicBlocks.push({ start, end: (emitted[k - 1] as DecodedInsn).offset, leaders: true });
        start = insn.offset;
      }
    }
    basicBlocks.push({ start, end: (emitted[emitted.length - 1] as DecodedInsn).offset, leaders: true });
  }

  // Pass 4: emit rows, resolving constants, imports and straight-line folds.
  // The register->constant map is dropped at every block boundary, so a preview
  // never crosses a jump/return or an untracked multi-register write.
  const regConst = new Map<number, { value: number; origin: string }>();
  for (const insn of emitted) {
    const word = insn.word;
    const aByte = (word >>> 8) & 0xff;
    const bByte = (word >>> 16) & 0xff;
    const cByte = (word >>> 24) & 0xff;
    if (leaders.has(insn.offset) && insn.offset !== (emitted[0] as DecodedInsn).offset) regConst.clear();

    const row: BytecodeDisasmInstruction = {
      offset: insn.offset,
      opcode: insn.op,
      name: insn.name,
      operands: [aByte, bByte, cByte],
    };
    if (insn.aux !== undefined) row.operands.push(insn.aux);

    const resolved = instructionConstants(insn.op, version, word, insn.aux, consts, strings);
    if (resolved !== undefined) row.constantsResolved = resolved;

    if (insn.op === 12) {
      // GETIMPORT-family: name the import directly when the operand maps to one.
      const constIdx = (word >>> 16) & 0xffff;
      const direct = consts !== undefined && constIdx < consts.length ? consts[constIdx] : undefined;
      if (direct !== undefined && direct.kind === "import") {
        row.importName = direct.path;
      } else if (insn.aux !== undefined) {
        const path = decodeImportPathFromIid(insn.aux, strings);
        if (path !== undefined) row.importName = path;
      }
    }

    const target = jumpTargets.get(insn.offset);
    if (target !== undefined) row.jumpTarget = target;

    const line = lineFor(insn.offset);
    if (line !== undefined) row.line = line;

    // Straight-line fold tracking.
    const kSym = K_FOLD_SYMBOLS.get(insn.op);
    const bSym = BINARY_FOLD_SYMBOLS.get(insn.op);
    if (insn.op === 5) {
      const constIdx = (word >>> 16) & 0xffff;
      const k = numberConstantAt(consts, constIdx);
      if (k !== null) regConst.set(aByte, { value: k, origin: `K[${constIdx}]` });
      else regConst.delete(aByte);
    } else if (insn.op === 4) {
      const v = signedD(word);
      regConst.set(aByte, { value: v, origin: `LOADN(${v})` });
    } else if (insn.op === 6) {
      const src = regConst.get(bByte);
      if (src !== undefined) regConst.set(aByte, { value: src.value, origin: src.origin });
      else regConst.delete(aByte);
    } else if (insn.op === 2) {
      for (let r = aByte; r < aByte + bByte && r < 256; r++) regConst.delete(r);
    } else if (kSym !== undefined) {
      const left = regConst.get(bByte);
      const k = numberConstantAt(consts, cByte);
      const folded = left !== undefined && k !== null ? foldArithmetic(kSym, left.value, k) : null;
      if (left !== undefined && k !== null && folded !== null) {
        row.foldPreview = `${left.origin}${kSym}K[${cByte}] = ${formatFoldNumber(folded)}`;
        regConst.set(aByte, { value: folded, origin: formatFoldNumber(folded) });
      } else {
        regConst.delete(aByte);
      }
    } else if (bSym !== undefined) {
      const left = regConst.get(bByte);
      const right = regConst.get(cByte);
      const folded = left !== undefined && right !== undefined ? foldArithmetic(bSym, left.value, right.value) : null;
      if (left !== undefined && right !== undefined && folded !== null) {
        row.foldPreview = `${left.origin}${bSym}${right.origin} = ${formatFoldNumber(folded)}`;
        regConst.set(aByte, { value: folded, origin: formatFoldNumber(folded) });
      } else {
        regConst.delete(aByte);
      }
    } else if (FULL_CLEAR_OPS.has(insn.op)) {
      regConst.clear();
    } else {
      regConst.delete(aByte);
    }

    instructions.push(row);
  }

  const importsResolved: BytecodeDisasmImport[] = [];
  if (consts !== undefined) {
    for (let ci = 0; ci < consts.length; ci++) {
      const c = consts[ci];
      if (c !== undefined && c.kind === "import") {
        importsResolved.push({ constantIndex: ci, dotted: c.path, segments: c.segments.slice() });
      }
    }
  }

  return {
    proto: { index, instructions, truncated, basicBlocks, leaderOffsets, importsResolved },
    capHit,
    partial,
    warnings,
  };
}

/**
 * Disassemble a Luau bytecode blob into per-proto instruction rows. Never throws.
 *
 * Reuses the same tolerant parser core as parseBytecode: unknown opcodes are
 * named OP_<n>; AUX words are attached per the version-aware opcode table;
 * constantsResolved carries resolved string/number/boolean constants (and
 * dotted import paths) where the referenced constant index resolves. Caps are
 * enforced via opts.maxInstructionsPerProto / opts.maxProtos and reported via
 * truncated / warnings.
 *
 * v2.1 additive fields (existing row shape unchanged):
 *   - per-instruction `jumpTarget` (resolved absolute instruction index for the
 *     D int16 / E int24 jump families; omitted + warned when not a boundary);
 *   - per-instruction `importName` (dotted import path for GETIMPORT-family
 *     rows resolving to a tag-4 IMPORT constant, AUX iid as fallback);
 *   - per-instruction `foldPreview` (straight-line Luau-safe arithmetic fold
 *     previews only; unsafe cases omitted, never guessed);
 *   - per-proto `basicBlocks` / `leaderOffsets` / `importsResolved`;
 *   - top-level `evidence` header (version, counts, truncation, warnings).
 */
export function disassembleBytecode(
  input: Uint8Array | string,
  opts?: BytecodeDisasmOptions,
): BytecodeDisasmResult {
  const out: BytecodeDisasmResult = { ok: false, protos: [], errors: [], warnings: [] };
  try {
    const maxInstr = clampDisasmInstructions(opts?.maxInstructionsPerProto);
    const maxProtos = clampDisasmProtos(opts?.maxProtos);
    const capture: Capture = { code: new Map(), constants: new Map(), strings: [] };
    // Parse with at least the parser's default proto budget so a small disasm
    // proto cap never turns into a parse error on v3..v11 blobs.
    const parseMaxProtos = Math.max(DEFAULT_MAX_PROTOS, maxProtos);
    const parsed = runParse(input, { maxProtos: parseMaxProtos }, capture);
    if (parsed.version !== undefined) out.version = parsed.version;
    out.errors = parsed.errors.slice();
    out.warnings = parsed.warnings.slice();
    const version = parsed.version !== undefined ? parsed.version : VERSION_MAX;

    const indices = Array.from(capture.code.keys()).sort((a, b) => a - b);
    let omitted = 0;
    for (const idx of indices) {
      if (out.protos.length >= maxProtos) {
        omitted++;
        continue;
      }
      const entry = capture.code.get(idx) as CapturedCode;
      const consts = capture.constants.get(idx);
      const built = buildDisasmProto(idx, entry, version, maxInstr, consts, capture.strings);
      out.protos.push(built.proto);
      if (built.capHit) {
        out.warnings.push(`proto ${idx}: disassembly truncated to ${built.proto.instructions.length} instruction(s) (maxInstructionsPerProto=${maxInstr})`);
      }
      if (built.partial) {
        out.warnings.push(`proto ${idx}: code section ended before an AUX word; last instruction is incomplete`);
      }
      for (const w of built.warnings) out.warnings.push(w);
    }
    if (omitted > 0) {
      out.warnings.push(`disassembly truncated: ${omitted} proto(s) omitted (maxProtos=${maxProtos})`);
    }
    out.evidence = buildDisasmEvidence(parsed, out, omitted);
    out.ok = parsed.ok && out.errors.length === 0;
    return out;
  } catch (e) {
    out.errors.push(`internal disassembly error: ${e instanceof Error ? e.message : String(e)}`);
    out.evidence = buildDisasmEvidence(null, out, 0);
    out.ok = false;
    return out;
  }
}

/** Evidence header: what was parsed and where output was degraded. */
function buildDisasmEvidence(
  parsed: BytecodeParseResult | null,
  out: BytecodeDisasmResult,
  omittedProtos: number,
): BytecodeDisasmEvidence {
  const ev: BytecodeDisasmEvidence = {
    protoCount: out.protos.length,
    stringCount: parsed !== null ? parsed.totals.stringCount : 0,
    constantCount: parsed !== null ? parsed.totals.constantCount : 0,
    truncated: omittedProtos > 0 || out.protos.some((p) => p.truncated === true),
    warnings: out.warnings.slice(),
  };
  const version = parsed !== null ? parsed.version : out.version;
  if (version !== undefined) ev.version = version;
  if (parsed !== null && parsed.typeVersion !== undefined) ev.typeVersion = parsed.typeVersion;
  return ev;
}
