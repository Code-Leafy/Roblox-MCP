// Tests for the pure-TS Luau bytecode parser.
// Run: npm run build && node --experimental-strip-types --test test/bytecode.test.ts
//
// Fixtures are hand-built from the documented format (research/discover-bytecode.md):
//   version [typeVersion (v4+)] stringTable [userdataMap (tv>=3)] functionCount
//   functionCount x proto [mainFunctionIndex]
// with v12+ per-proto varint size prefixes and v3..v11 sequential protos.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBytecode, disassembleBytecode } from "../dist/analyze/bytecode.js";
import { luauOpcodeName, LUAU_OPCODE_COUNT } from "../dist/analyze/bytecode.js";

// ---------------------------------------------------------------------------
// Fixture writers
// ---------------------------------------------------------------------------

class W {
  private bytes: number[] = [];
  u8(v: number): this {
    this.bytes.push(v & 0xff);
    return this;
  }
  varint(v: number): this {
    let n = Math.floor(v);
    while (n >= 0x80) {
      this.bytes.push((n % 128) | 0x80);
      n = Math.floor(n / 128);
    }
    this.bytes.push(n);
    return this;
  }
  u32(v: number): this {
    const n = v >>> 0;
    this.bytes.push(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff);
    return this;
  }
  i32(v: number): this {
    return this.u32(v >>> 0);
  }
  f32(v: number): this {
    const b = new ArrayBuffer(4);
    new DataView(b).setFloat32(0, v, true);
    return this.raw(new Uint8Array(b));
  }
  f64(v: number): this {
    const b = new ArrayBuffer(8);
    new DataView(b).setFloat64(0, v, true);
    return this.raw(new Uint8Array(b));
  }
  raw(b: Uint8Array | number[]): this {
    for (const x of b) this.bytes.push(x & 0xff);
    return this;
  }
  latin1(s: string): this {
    for (let i = 0; i < s.length; i++) this.bytes.push(s.charCodeAt(i) & 0xff);
    return this;
  }
  get length(): number {
    return this.bytes.length;
  }
  toBytes(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

// Constant record builders (each returns the raw tagged record).
const cNil = (): W => new W().u8(0);
const cBool = (v: number): W => new W().u8(1).u8(v);
const cNum = (v: number): W => new W().u8(2).f64(v);
const cStr = (idx: number): W => new W().u8(3).varint(idx);
function cImport(ids: number[]): W {
  const count = ids.length;
  let v = 0;
  for (let i = 0; i < 3; i++) {
    const id = ids[i] ?? 0;
    v |= (id & 0x3ff) << (20 - i * 10);
  }
  v = ((v | ((count & 0x3) << 30)) >>> 0);
  return new W().u8(4).u32(v);
}
function cTable(keys: number[]): W {
  const w = new W().u8(5).varint(keys.length);
  for (const k of keys) w.varint(k);
  return w;
}
const cClosure = (protoIdx: number): W => new W().u8(6).varint(protoIdx);
const cVector = (x: number, y: number, z: number, w: number): W => new W().u8(7).f32(x).f32(y).f32(z).f32(w);
function cTableWithConstants(pairs: [number, number][]): W {
  const w = new W().u8(8).varint(pairs.length);
  for (const [key, idx] of pairs) w.varint(key).i32(idx);
  return w;
}
const cVectorD = (x: number, y: number, z: number, w: number): W => new W().u8(11).f64(x).f64(y).f64(z).f64(w);
// Kind 9 payload is intentionally opaque to the parser; give it 8 dummy bytes.
const cKind9 = (): W => new W().u8(9).raw([0, 0, 0, 0, 0, 0, 0, 0]);
function cClassShape(className: number, props: number[], methods: number[]): W {
  const w = new W().u8(10).varint(className).u8(0).u8(0).varint(props.length).varint(methods.length);
  for (const p of props) w.varint(p);
  for (const m of methods) w.varint(m);
  return w;
}

// Word helpers for code sections.
const INSN = (op: number, rest = 0): number => ((rest << 8) | (op & 0xff)) >>> 0;

interface ProtoSpec {
  maxStack?: number;
  params?: number;
  upvals?: number;
  vararg?: boolean;
  flags?: number;
  typeinfo?: Uint8Array;
  code?: number[];
  constants?: W[];
  children?: number[];
  lineDefined?: number;
  debugName?: number;
  lines?: { logSpan: number; deltas: number[]; baselines: number[] } | null;
  debug?: { locals: { name: number; start: number; end: number; reg: number }[]; upvals: number[] } | null;
  feedback?: { kind: number; payload?: number }[];
  cost?: number;
}

function buildProtoBody(version: number, spec: ProtoSpec): W {
  const w = new W();
  w.u8(spec.maxStack ?? 2).u8(spec.params ?? 0).u8(spec.upvals ?? 0).u8(spec.vararg ? 1 : 0);
  if (version >= 4) {
    w.u8(spec.flags ?? 0);
    const ti = spec.typeinfo ?? new Uint8Array(0);
    w.varint(ti.length);
    w.raw(ti);
  }
  const code = spec.code ?? [INSN(22)];
  w.varint(code.length);
  for (const word of code) w.u32(word);
  const consts = spec.constants ?? [];
  w.varint(consts.length);
  for (const c of consts) w.raw(c.toBytes());
  const children = spec.children ?? [];
  w.varint(children.length);
  for (const ch of children) w.varint(ch);
  w.varint(spec.lineDefined ?? 0).varint(spec.debugName ?? 0);
  if (spec.lines) {
    w.u8(1).u8(spec.lines.logSpan);
    for (const d of spec.lines.deltas) w.u8(d);
    for (const bl of spec.lines.baselines) w.i32(bl);
  } else {
    w.u8(0);
  }
  if (spec.debug) {
    w.u8(1).varint(spec.debug.locals.length);
    for (const l of spec.debug.locals) w.varint(l.name).varint(l.start).varint(l.end).u8(l.reg);
    w.varint(spec.debug.upvals.length);
    for (const u of spec.debug.upvals) w.varint(u);
  } else {
    w.u8(0);
  }
  if (version >= 11) {
    const fb = spec.feedback ?? [];
    w.varint(fb.length);
    for (const slot of fb) {
      w.u8(slot.kind);
      if (slot.kind === 0 || slot.kind === 1) w.varint(slot.payload ?? 0);
    }
  }
  if (version >= 12 && ((spec.flags ?? 0) & 8) !== 0) {
    w.varint(spec.cost ?? 0);
  }
  return w;
}

interface BlobSpec {
  version: number;
  typeVersion?: number;
  strings?: string[];
  userdata?: [number, number][];
  protos: ProtoSpec[];
  mainIndex?: number;
}

function buildBlob(spec: BlobSpec): Uint8Array {
  const w = new W();
  w.u8(spec.version);
  const tv = spec.typeVersion ?? 3;
  if (spec.version >= 4) w.u8(tv);
  const strings = spec.strings ?? [];
  w.varint(strings.length);
  for (const s of strings) {
    w.varint(s.length);
    w.latin1(s);
  }
  if (spec.version >= 4 && tv >= 3) {
    for (const [idxPlusOne, ref] of spec.userdata ?? []) {
      w.u8(idxPlusOne);
      w.varint(ref);
    }
    w.u8(0);
  }
  w.varint(spec.protos.length);
  for (const p of spec.protos) {
    const body = buildProtoBody(spec.version, p);
    if (spec.version >= 12) w.varint(body.length);
    w.raw(body.toBytes());
  }
  w.varint(spec.mainIndex ?? 0);
  return w.toBytes();
}

// ---------------------------------------------------------------------------
// Main fixture: v14, one proto with mixed constants + sections
// ---------------------------------------------------------------------------

const MAIN_STRINGS = ["foo", "bar", "foo", "baz"]; // "foo" duplicated

function mainFixture(): Uint8Array {
  return buildBlob({
    version: 14,
    typeVersion: 3,
    strings: MAIN_STRINGS,
    protos: [
      {
        maxStack: 8,
        params: 2,
        upvals: 1,
        vararg: false,
        flags: 0,
        typeinfo: new Uint8Array(0),
        // 8 words: LOADK, GETGLOBAL+AUX, ADD, RETURN, SETTABLEKS+AUX, NOP
        code: [INSN(5), INSN(7), 0xdeadbeef, INSN(33), INSN(22), INSN(16), 0xcafebabe, INSN(0)],
        constants: [
          cNil(),
          cBool(1),
          cNum(3.5),
          cStr(0),
          cStr(1),
          cStr(9), // out of range on purpose
          cImport([0, 1]),
          cTable([0, 1]),
          cClosure(0),
          cVector(1.5, 2.5, 3.5, 4.5),
          cTableWithConstants([
            [0, 2],
            [3, -1],
          ]),
          cVectorD(1, 2, 3, 4),
        ],
        children: [],
        lineDefined: 12,
        debugName: 0,
        lines: { logSpan: 3, deltas: [1, 0, 0, 0, 0, 0, 0, 0], baselines: [10] },
        debug: { locals: [{ name: 0, start: 0, end: 4, reg: 0 }], upvals: [1] },
        feedback: [],
      },
    ],
    mainIndex: 0,
  });
}

function twoProtoFixture(): Uint8Array {
  return buildBlob({
    version: 14,
    typeVersion: 3,
    strings: ["foo", "bar"],
    protos: [
      {
        // Proto 0: has a CLASS_SHAPE constant (kind 10); parser must stop and
        // skip to the declared proto end, then still parse proto 1.
        code: [INSN(5), INSN(22)],
        constants: [cNil(), cClassShape(0, [0], [1])],
        children: [],
        lineDefined: 1,
        debugName: 0,
      },
      {
        // Proto 1: inlinable (flags 8) + cost, with feedback slots.
        maxStack: 3,
        params: 1,
        upvals: 2,
        vararg: true,
        flags: 8,
        code: [INSN(5), INSN(22)],
        constants: [cStr(1)],
        children: [0],
        lineDefined: 2,
        debugName: 1,
        feedback: [
          { kind: 0, payload: 3 },
          { kind: 1, payload: 2 },
        ],
        cost: 7,
      },
    ],
    mainIndex: 0,
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("main fixture: header, deduped strings, proto fields, constants, histogram", () => {
  const res = parseBytecode(mainFixture());
  assert.equal(res.ok, true, `errors: ${res.errors.join("; ")}`);
  assert.equal(res.version, 14);
  assert.equal(res.typeVersion, 3);
  assert.equal(res.versionSupported, true);
  assert.equal(res.experimental, false);
  assert.equal(res.functionCount, 1);
  assert.equal(res.mainFunctionIndex, 0);
  assert.deepEqual(res.errors, []);

  // Deduped strings (foo appears twice in the table).
  assert.deepEqual(res.strings, ["foo", "bar", "baz"]);
  assert.equal(res.stringsTruncated, false);
  assert.ok(res.warnings.some((w) => /deduplicated/.test(w)), "dedupe warning present");

  assert.equal(res.protos.length, 1);
  const p = res.protos[0]!;
  assert.equal(p.index, 0);
  assert.equal(p.maxStackSize, 8);
  assert.equal(p.numParams, 2);
  assert.equal(p.numUpvalues, 1);
  assert.equal(p.isVararg, false);
  assert.equal(p.flags, 0);
  assert.equal(p.sizeCode, 8);
  assert.equal(p.codeLength, 8);
  assert.equal(p.childProtoCount, 0);
  assert.equal(p.opcodeExact, true);

  const c = p.constants;
  // String constants: resolved values, out-of-range index reported numerically.
  assert.deepEqual(c.strings, ["foo", "bar", 9]);
  assert.deepEqual(c.numbers, [3.5]);
  assert.deepEqual(c.bools, [true]);
  assert.equal(c.nils, 1);
  assert.deepEqual(c.vectors, [
    { x: 1.5, y: 2.5, z: 3.5, w: 4.5 },
    { x: 1, y: 2, z: 3, w: 4 },
  ]);
  assert.equal(c.imports.length, 1);
  const im = c.imports[0]!;
  assert.equal((im >>> 30) & 0x3, 2);
  assert.equal((im >>> 20) & 0x3ff, 0);
  assert.equal((im >>> 10) & 0x3ff, 1);
  assert.equal(im & 0x3ff, 0);
  assert.deepEqual(c.closures, [0]);
  assert.deepEqual(c.ints, []);
  assert.deepEqual(c.skippedKinds, { kind9: 0, kind10: 0 });
  assert.ok(c.warnings.some((w) => /out of range/.test(w)), "out-of-range string constant warned");

  // Histogram: AUX words of GETGLOBAL/SETTABLEKS are not counted as opcodes.
  assert.deepEqual(p.opcodeHistogram, {
    LOP_LOADK: 1,
    LOP_GETGLOBAL: 1,
    LOP_ADD: 1,
    LOP_RETURN: 1,
    LOP_SETTABLEKS: 1,
    LOP_NOP: 1,
  });

  // Totals.
  assert.equal(res.totals.protoCount, 1);
  assert.equal(res.totals.stringCount, 3);
  assert.equal(res.totals.constantCount, 12);
  assert.deepEqual(res.totals.opcodeHistogram, p.opcodeHistogram);
});

test("two-proto fixture: kind 10 stops proto cleanly (v12+ skip), feedback + cost parse", () => {
  const res = parseBytecode(twoProtoFixture());
  assert.equal(res.ok, true, `errors: ${res.errors.join("; ")}`);
  assert.equal(res.protos.length, 2);
  assert.equal(res.functionCount, 2);

  const p0 = res.protos[0]!;
  assert.deepEqual(p0.constants.skippedKinds, { kind9: 0, kind10: 1 });
  assert.equal(p0.constants.nils, 1);
  assert.ok(p0.constants.warnings.some((w) => /kind 10/.test(w)));
  assert.ok(res.warnings.some((w) => /kind 10/.test(w)));
  assert.deepEqual(p0.opcodeHistogram, { LOP_LOADK: 1, LOP_RETURN: 1 });

  // Proto 1 resynchronized after proto 0's declared size.
  const p1 = res.protos[1]!;
  assert.equal(p1.maxStackSize, 3);
  assert.equal(p1.numParams, 1);
  assert.equal(p1.numUpvalues, 2);
  assert.equal(p1.isVararg, true);
  assert.equal(p1.flags, 8);
  assert.equal(p1.childProtoCount, 1);
  assert.deepEqual(p1.constants.strings, ["bar"]);
  assert.deepEqual(p1.opcodeHistogram, { LOP_LOADK: 1, LOP_RETURN: 1 });

  // Merged histogram.
  assert.deepEqual(res.totals.opcodeHistogram, { LOP_LOADK: 2, LOP_RETURN: 2 });
  assert.equal(res.totals.constantCount, 3); // nil + class_shape(skipped) + string
});

test("kind 9 (INTEGER_DEPRECATED): counted, warned, skipped via proto size on v12+", () => {
  const blob = buildBlob({
    version: 14,
    strings: ["s"],
    protos: [
      {
        code: [INSN(22)],
        constants: [cKind9()],
        children: [],
        lineDefined: 0,
        debugName: 0,
      },
    ],
    mainIndex: 0,
  });
  const res = parseBytecode(blob);
  assert.equal(res.ok, true, `errors: ${res.errors.join("; ")}`);
  const p = res.protos[0]!;
  assert.deepEqual(p.constants.skippedKinds, { kind9: 1, kind10: 0 });
  assert.ok(res.warnings.some((w) => /kind 9/.test(w)));
  assert.deepEqual(p.opcodeHistogram, { LOP_RETURN: 1 });
});

test("kind 10 on v11 (no proto size prefix): stops with error, partial result preserved", () => {
  const blob = buildBlob({
    version: 11,
    strings: ["x"],
    protos: [
      {
        code: [INSN(5), INSN(22)],
        constants: [cNil(), cClassShape(0, [], []), cNil()],
        children: [],
        lineDefined: 0,
        debugName: 0,
      },
    ],
    mainIndex: 0,
  });
  const res = parseBytecode(blob);
  assert.equal(res.ok, false);
  assert.ok(res.errors.length > 0);
  assert.equal(res.protos.length, 1);
  assert.equal(res.protos[0]!.constants.skippedKinds.kind10, 1);
  assert.equal(res.protos[0]!.constants.nils, 1);
  assert.ok(res.warnings.some((w) => /kind 10/.test(w)));
});

test("v3 layout: no typeVersion byte, no flags/typeinfo, no feedback slots, no size prefix", () => {
  const blob = buildBlob({
    version: 3,
    strings: ["main"],
    protos: [
      {
        maxStack: 4,
        params: 1,
        upvals: 0,
        vararg: false,
        code: [INSN(5), INSN(22)],
        constants: [cNil(), cNum(2)],
        children: [],
        lineDefined: 0,
        debugName: 0,
      },
    ],
    mainIndex: 0,
  });
  const res = parseBytecode(blob);
  assert.equal(res.ok, true, `errors: ${res.errors.join("; ")}`);
  assert.equal(res.version, 3);
  assert.equal(res.typeVersion, undefined);
  assert.equal(res.protos.length, 1);
  const p = res.protos[0]!;
  assert.equal(p.maxStackSize, 4);
  assert.equal(p.numParams, 1);
  assert.equal(p.flags, undefined);
  assert.deepEqual(p.constants.numbers, [2]);
  assert.deepEqual(p.opcodeHistogram, { LOP_LOADK: 1, LOP_RETURN: 1 });
});

test("version-aware opcode naming and AUX length: v5 vs v6 slot 60/71", () => {
  const v5 = buildBlob({
    version: 5,
    typeVersion: 2,
    strings: [],
    protos: [{ code: [INSN(60), INSN(71), INSN(22)], constants: [], children: [], lineDefined: 0, debugName: 0 }],
  });
  const r5 = parseBytecode(v5);
  assert.equal(r5.ok, true, r5.errors.join("; "));
  assert.equal(r5.protos[0]!.opcodeExact, true);
  assert.equal(r5.protos[0]!.codeLength, 3);
  assert.deepEqual(r5.protos[0]!.opcodeHistogram, {
    LOP_DEP_FORGLOOP_INEXT: 1,
    LOP_SUBRK: 1,
    LOP_RETURN: 1,
  });

  const v6 = buildBlob({
    version: 6,
    typeVersion: 2,
    strings: [],
    protos: [{ code: [INSN(60), 0x11223344, INSN(71), INSN(22)], constants: [], children: [], lineDefined: 0, debugName: 0 }],
  });
  const r6 = parseBytecode(v6);
  assert.equal(r6.ok, true, r6.errors.join("; "));
  assert.equal(r6.protos[0]!.opcodeExact, true);
  assert.equal(r6.protos[0]!.codeLength, 4);
  assert.deepEqual(r6.protos[0]!.opcodeHistogram, {
    LOP_FASTCALL3: 1,
    LOP_SUBRK: 1,
    LOP_RETURN: 1,
  });

  // Direct mapping checks.
  assert.equal(luauOpcodeName(5), "LOP_LOADK");
  assert.equal(luauOpcodeName(60, 5), "LOP_DEP_FORGLOOP_INEXT");
  assert.equal(luauOpcodeName(60, 6), "LOP_FASTCALL3");
  assert.equal(luauOpcodeName(62, 3), "LOP_DEP_FORGLOOP_NEXT");
  assert.equal(luauOpcodeName(62, 4), "LOP_NATIVECALL");
  assert.equal(luauOpcodeName(71, 4), "LOP_DEP_JUMPIFEQK");
  assert.equal(luauOpcodeName(71, 5), "LOP_SUBRK");
  assert.equal(luauOpcodeName(99), "OP_99");
  assert.equal(LUAU_OPCODE_COUNT, 95);
});

test("unknown opcode byte -> OP_<n>, opcodeExact false, warning", () => {
  const blob = buildBlob({
    version: 14,
    strings: [],
    protos: [{ code: [200, INSN(22)], constants: [], children: [], lineDefined: 0, debugName: 0 }],
  });
  const res = parseBytecode(blob);
  assert.equal(res.ok, true, res.errors.join("; "));
  const p = res.protos[0]!;
  assert.equal(p.opcodeExact, false);
  assert.deepEqual(p.opcodeHistogram, { OP_200: 1, LOP_RETURN: 1 });
  assert.ok(res.warnings.some((w) => /unknown opcode/.test(w)));
});

test("AUX opcode as last word: warns, does not read past code section, no throw", () => {
  const blob = buildBlob({
    version: 14,
    strings: [],
    protos: [{ code: [INSN(7)], constants: [], children: [], lineDefined: 0, debugName: 0 }],
  });
  const res = parseBytecode(blob);
  assert.equal(res.ok, true, res.errors.join("; "));
  const p = res.protos[0]!;
  assert.equal(p.opcodeExact, false);
  assert.deepEqual(p.opcodeHistogram, { LOP_GETGLOBAL: 1 });
  assert.ok(res.warnings.some((w) => /AUX word/.test(w)));
});

test("truncation at every byte boundary: never throws, ok=false, errors non-empty", () => {
  const full = mainFixture();
  for (let cut = 0; cut < full.length; cut++) {
    const slice = full.slice(0, cut);
    let res: ReturnType<typeof parseBytecode> | undefined;
    assert.doesNotThrow(() => {
      res = parseBytecode(slice);
    }, `cut=${cut}`);
    const r = res!;
    assert.equal(r.ok, false, `cut=${cut} should not be ok`);
    assert.ok(r.errors.length > 0, `cut=${cut} should report an error`);
    if (cut >= 1) assert.equal(r.version, 14, `cut=${cut} should echo version`);
  }
  // Same for the v3 fixture.
  const fullV3 = buildBlob({
    version: 3,
    strings: ["a"],
    protos: [{ code: [INSN(5), INSN(22)], constants: [cNil(), cNum(1)], children: [], lineDefined: 0, debugName: 0 }],
  });
  for (let cut = 0; cut < fullV3.length; cut++) {
    assert.doesNotThrow(() => parseBytecode(fullV3.slice(0, cut)), `v3 cut=${cut}`);
    const r = parseBytecode(fullV3.slice(0, cut));
    assert.equal(r.ok, false, `v3 cut=${cut}`);
    assert.ok(r.errors.length > 0, `v3 cut=${cut}`);
  }
});

test("empty input and unsupported version byte: structured errors, never throw", () => {
  const e1 = parseBytecode(new Uint8Array(0));
  assert.equal(e1.ok, false);
  assert.ok(e1.errors.length > 0);

  assert.doesNotThrow(() => parseBytecode(""));
  const e2 = parseBytecode("");
  assert.equal(e2.ok, false);
  assert.ok(e2.errors.length > 0);

  const e3 = parseBytecode(new Uint8Array([0x99, 0x00, 0x01, 0x02]));
  assert.equal(e3.ok, false);
  assert.equal(e3.version, 0x99);
  assert.equal(e3.versionSupported, false);
  assert.ok(e3.errors.length > 0);
  assert.deepEqual(e3.protos, []);
  assert.deepEqual(e3.strings, []);

  const e4 = parseBytecode(new Uint8Array([0x02])); // below LBC_VERSION_MIN
  assert.equal(e4.ok, false);
  assert.equal(e4.version, 2);
  assert.ok(e4.errors.length > 0);
});

test("experimental version 100 is flagged but parsed best-effort", () => {
  const blob = buildBlob({
    version: 100,
    strings: ["c"],
    protos: [{ code: [INSN(22)], constants: [], children: [], lineDefined: 0, debugName: 0 }],
  });
  const res = parseBytecode(blob);
  assert.equal(res.version, 100);
  assert.equal(res.experimental, true);
  assert.equal(res.versionSupported, false);
  assert.ok(res.warnings.some((w) => /experimental/.test(w)));
  assert.equal(res.ok, true, res.errors.join("; "));
});

test("userdata type map: probe consumes validated entries; skipped for typeVersion < 3", () => {
  // typeVersion 3 + userdata map with one entry.
  const withMap = buildBlob({
    version: 14,
    typeVersion: 3,
    strings: ["Vector3", "foo"],
    userdata: [[1, 0]],
    protos: [{ code: [INSN(22)], constants: [cStr(0)], children: [], lineDefined: 0, debugName: 1 }],
  });
  const r1 = parseBytecode(withMap);
  assert.equal(r1.ok, true, r1.errors.join("; "));
  assert.deepEqual(r1.protos[0]!.constants.strings, ["Vector3"]);

  // typeVersion 2: map is not written and must not be probed.
  const noMap = buildBlob({
    version: 14,
    typeVersion: 2,
    strings: ["foo"],
    protos: [{ code: [INSN(22)], constants: [cStr(0)], children: [], lineDefined: 0, debugName: 0 }],
  });
  const r2 = parseBytecode(noMap);
  assert.equal(r2.ok, true, r2.errors.join("; "));
  assert.deepEqual(r2.protos[0]!.constants.strings, ["foo"]);
});

test("caps: maxStrings truncates output but keeps structure and flags truncation", () => {
  const res = parseBytecode(mainFixture(), { maxStrings: 1 });
  assert.equal(res.ok, true, res.errors.join("; "));
  assert.deepEqual(res.strings, ["foo"]);
  assert.equal(res.stringsTruncated, true);
  assert.ok(res.warnings.some((w) => /string table truncated/.test(w)));
  // idx 1 is valid in the table but dropped by the cap -> numeric fallback.
  assert.deepEqual(res.protos[0]!.constants.strings, ["foo", 1, 9]);
  assert.ok(res.protos[0]!.constants.warnings.some((w) => /not resolvable/.test(w)));
});

test("caps: maxProtos skips remaining protos by declared size on v12+", () => {
  const res = parseBytecode(twoProtoFixture(), { maxProtos: 1 });
  assert.equal(res.ok, true, res.errors.join("; "));
  assert.equal(res.protos.length, 1);
  assert.ok(res.warnings.some((w) => /proto cap reached/.test(w)));
  assert.equal(res.functionCount, 2);
});

test("caps: maxConstantsPerProto stops constant scan; v12+ resyncs, v11 errors", () => {
  const res = parseBytecode(mainFixture(), { maxConstantsPerProto: 2 });
  assert.equal(res.ok, true, res.errors.join("; "));
  const c = res.protos[0]!.constants;
  assert.equal(c.nils, 1);
  assert.deepEqual(c.bools, [true]);
  assert.deepEqual(c.numbers, []);
  assert.deepEqual(c.strings, []);
  assert.ok(c.warnings.some((w) => /constant cap/.test(w)));
  assert.equal(res.totals.constantCount, 2);

  const v11 = buildBlob({
    version: 11,
    strings: ["a"],
    protos: [{ code: [INSN(22)], constants: [cNil(), cNum(1), cStr(0)], children: [], lineDefined: 0, debugName: 0 }],
  });
  const r11 = parseBytecode(v11, { maxConstantsPerProto: 1 });
  assert.equal(r11.ok, false);
  assert.ok(r11.errors.length > 0);
  assert.equal(r11.protos.length, 1);
  assert.ok(r11.protos[0]!.constants.warnings.some((w) => /constant cap/.test(w)));
});

test("invalid cross-references produce warnings, not crashes", () => {
  const blob = buildBlob({
    version: 14,
    strings: ["a"],
    protos: [
      {
        code: [INSN(22)],
        constants: [cStr(5), cClosure(9), cTable([7]), cTableWithConstants([[4, 99]]), cBool(2)],
        children: [8],
        lineDefined: 0,
        debugName: 3,
        debug: { locals: [{ name: 6, start: 0, end: 1, reg: 0 }], upvals: [9] },
      },
    ],
    mainIndex: 0,
  });
  const res = parseBytecode(blob);
  assert.equal(res.ok, true, res.errors.join("; "));
  const c = res.protos[0]!.constants;
  assert.deepEqual(c.strings, [5]);
  assert.deepEqual(c.closures, [9]);
  assert.deepEqual(c.bools, [null]);
  const w = res.warnings.join("\n");
  assert.match(w, /string index 5 out of range/);
  assert.match(w, /closure proto index 9 out of range/);
  assert.match(w, /table key string index 7 out of range/);
  assert.match(w, /table_with_constants key 4 out of range/);
  assert.match(w, /table_with_constants constant index 99 out of range/);
  assert.match(w, /boolean payload 2/);
  assert.match(w, /child proto index 8 out of range/);
  assert.match(w, /debug name string index 3 out of range/);
  assert.match(w, /debug local name index 6 out of range/);
});

test("string inputs: latin1 and base64 decode to identical results; non-bytecode string rejected", () => {
  const bytes = mainFixture();
  let latin1 = "";
  for (const b of bytes) latin1 += String.fromCharCode(b);
  const fromLatin1 = parseBytecode(latin1);
  const fromBytes = parseBytecode(bytes);
  assert.equal(fromLatin1.ok, true, fromLatin1.errors.join("; "));
  assert.deepEqual(fromLatin1.strings, fromBytes.strings);
  assert.deepEqual(fromLatin1.protos, fromBytes.protos);

  const b64 = Buffer.from(bytes).toString("base64");
  const fromB64 = parseBytecode(b64);
  assert.equal(fromB64.ok, true, fromB64.errors.join("; "));
  assert.deepEqual(fromB64.protos, fromBytes.protos);

  const junk = parseBytecode("hello world, this is Lua source not bytecode");
  assert.equal(junk.ok, false);
  assert.ok(junk.errors.length > 0);
  assert.equal(junk.version, "h".charCodeAt(0));
});

test("fuzz: deterministic random buffers and mutations never throw", () => {
  let seed = 0x12345678;
  const rand = (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed;
  };
  for (let iter = 0; iter < 400; iter++) {
    const len = rand() % 128;
    const buf = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      buf[i] = i === 0 && iter % 2 === 0 ? 3 + (rand() % 12) : rand() & 0xff;
    }
    let res: ReturnType<typeof parseBytecode> | undefined;
    assert.doesNotThrow(() => {
      res = parseBytecode(buf, { maxStrings: 64, maxProtos: 16, maxConstantsPerProto: 64 });
    }, `random iter=${iter} len=${len}`);
    const r = res!;
    assert.equal(typeof r.ok, "boolean");
    assert.ok(Array.isArray(r.errors));
    assert.ok(Array.isArray(r.warnings));
    assert.ok(Array.isArray(r.protos));
    assert.ok(Array.isArray(r.strings));
    assert.ok(r.protos.length <= 16, "maxProtos cap respected");
    assert.ok(r.strings.length <= 64, "maxStrings cap respected");
  }
  // Random single-byte mutations of the valid fixture, capped runs.
  const base = mainFixture();
  for (let iter = 0; iter < 250; iter++) {
    const mutated = base.slice();
    const idx = rand() % mutated.length;
    mutated[idx] = rand() & 0xff;
    assert.doesNotThrow(() => {
      parseBytecode(mutated, { maxStrings: 50, maxProtos: 20, maxConstantsPerProto: 100 });
    }, `mutation iter=${iter} idx=${idx}`);
  }
});

test("mainFunctionIndex and trailing bytes handling", () => {
  const badMain = buildBlob({
    version: 14,
    strings: [],
    protos: [{ code: [INSN(22)], constants: [], children: [], lineDefined: 0, debugName: 0 }],
    mainIndex: 5,
  });
  const r1 = parseBytecode(badMain);
  assert.equal(r1.ok, false);
  assert.ok(r1.errors.some((e) => /mainFunctionIndex 5 out of range/.test(e)));

  const withTrailing = new W();
  withTrailing.raw(buildBlob({
    version: 14,
    strings: [],
    protos: [{ code: [INSN(22)], constants: [], children: [], lineDefined: 0, debugName: 0 }],
    mainIndex: 0,
  }));
  withTrailing.u8(0xaa).u8(0xbb);
  const r2 = parseBytecode(withTrailing.toBytes());
  assert.equal(r2.ok, true, r2.errors.join("; "));
  assert.ok(r2.warnings.some((w) => /trailing byte/.test(w)));
});

// ---------------------------------------------------------------------------
// Disassembly v2 (disassembleBytecode) - additive export over the same parser
// ---------------------------------------------------------------------------

// v14 proto with: LOADK(D=const), GETIMPORT(D=const+AUX iid), GETGLOBAL+AUX,
// MOVE (no AUX), GETGLOBAL with out-of-range AUX (unresolvable), an unknown
// opcode byte (250), RETURN; line info with baseline 10 + first delta 1.
function disasmFixture(): Uint8Array {
  // GETIMPORT AUX iid: count=1 << 30 | id0=1 << 20 | id1=2 << 10 ("game.GetService")
  const importAux = ((1 << 30) | (1 << 20) | (2 << 10)) >>> 0;
  const code = [
    INSN(5, 1 | (1 << 8)), // pc0 LOADK A=1 D=1 -> const 1 = 3.5
    INSN(12, 0 | (3 << 8)), // pc1 GETIMPORT A=0 D=3 -> const 3 = import "game.GetService"
    importAux, // pc2 AUX
    INSN(7, 0), // pc3 GETGLOBAL A=0, AUX=0 -> const 0 = "print"
    0, // pc4 AUX = constant index 0
    INSN(6, 1 | (0 << 8)), // pc5 MOVE A=1 B=0 (no AUX)
    INSN(7, 0), // pc6 GETGLOBAL A=0, AUX=99 (out of range)
    99, // pc7 AUX
    INSN(250, 0), // pc8 unknown opcode byte
    INSN(22, 0), // pc9 RETURN
  ];
  const deltas = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  return buildBlob({
    version: 14,
    typeVersion: 3,
    strings: ["print", "game", "GetService"],
    protos: [
      {
        maxStack: 4,
        params: 0,
        upvals: 0,
        flags: 0,
        typeinfo: new Uint8Array(0),
        code,
        constants: [cStr(0), cNum(3.5), cBool(1), cImport([1, 2])],
        children: [],
        lineDefined: 1,
        debugName: 0,
        lines: { logSpan: 4, deltas, baselines: [10] },
        feedback: [],
      },
    ],
    mainIndex: 0,
  });
}

test("disassembleBytecode: opcodes, AUX operands, constant resolution, line info", () => {
  const res = disassembleBytecode(disasmFixture());
  assert.equal(res.ok, true, `errors: ${res.errors.join("; ")}`);
  assert.equal(res.version, 14);
  assert.deepEqual(res.errors, []);
  assert.equal(res.protos.length, 1);
  const p = res.protos[0]!;
  assert.equal(p.index, 0);
  assert.equal(p.truncated, false);
  assert.equal(p.instructions.length, 7);

  const rows = p.instructions;
  // pc0 LOADK A=1 D=1 -> constantsResolved ["3.5"], line 11
  assert.deepEqual(rows[0], {
    offset: 0,
    opcode: 5,
    name: "LOP_LOADK",
    operands: [1, 1, 0],
    constantsResolved: ["3.5"],
    line: 11,
  });
  // pc1 GETIMPORT A=0 D=3, AUX appended as operand; import path resolved via const 3
  assert.equal(rows[1]!.offset, 1);
  assert.equal(rows[1]!.opcode, 12);
  assert.equal(rows[1]!.name, "LOP_GETIMPORT");
  assert.deepEqual(rows[1]!.operands, [0, 3, 0, ((1 << 30) | (1 << 20) | (2 << 10)) >>> 0]);
  assert.deepEqual(rows[1]!.constantsResolved, ["game.GetService"]);
  assert.equal(rows[1]!.line, 11);
  // pc3 GETGLOBAL A=0 AUX=0 -> operands [0,0,0,0], const 0 = "print"
  assert.equal(rows[2]!.offset, 3);
  assert.equal(rows[2]!.name, "LOP_GETGLOBAL");
  assert.deepEqual(rows[2]!.operands, [0, 0, 0, 0]);
  assert.deepEqual(rows[2]!.constantsResolved, ["print"]);
  // pc5 MOVE (no AUX) -> 3 operands, no constantsResolved key
  assert.equal(rows[3]!.offset, 5);
  assert.equal(rows[3]!.name, "LOP_MOVE");
  assert.deepEqual(rows[3]!.operands, [1, 0, 0]);
  assert.equal("constantsResolved" in rows[3]!, false);
  // pc6 GETGLOBAL with out-of-range AUX=99 -> 4 operands, nothing resolved
  assert.equal(rows[4]!.offset, 6);
  assert.equal(rows[4]!.name, "LOP_GETGLOBAL");
  assert.deepEqual(rows[4]!.operands, [0, 0, 0, 99]);
  assert.equal("constantsResolved" in rows[4]!, false);
  // pc8 unknown opcode -> OP_250
  assert.equal(rows[5]!.offset, 8);
  assert.equal(rows[5]!.opcode, 250);
  assert.equal(rows[5]!.name, "OP_250");
  assert.deepEqual(rows[5]!.operands, [0, 0, 0]);
  // pc9 RETURN
  assert.equal(rows[6]!.offset, 9);
  assert.equal(rows[6]!.opcode, 22);
  assert.equal(rows[6]!.name, "LOP_RETURN");
  // offsets are strictly increasing and AUX words were consumed, not emitted as rows
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i]!.offset > rows[i - 1]!.offset);
});

test("disassembleBytecode: truncation caps (maxInstructionsPerProto / maxProtos)", () => {
  // Per-proto instruction cap: first 2 instructions (LOADK + GETIMPORT+AUX), then stop.
  const capped = disassembleBytecode(disasmFixture(), { maxInstructionsPerProto: 2 });
  assert.equal(capped.ok, true, capped.errors.join("; "));
  const p = capped.protos[0]!;
  assert.equal(p.instructions.length, 2);
  assert.equal(p.truncated, true);
  assert.deepEqual(p.instructions.map((i) => i.offset), [0, 1]);
  assert.ok(capped.warnings.some((w) => /truncated to 2 instruction/.test(w)), capped.warnings.join("; "));

  // Proto cap on the two-proto fixture: only proto 0 emitted, warning notes the omission.
  const oneProto = disassembleBytecode(twoProtoFixture(), { maxProtos: 1 });
  assert.equal(oneProto.ok, true, oneProto.errors.join("; "));
  assert.equal(oneProto.protos.length, 1);
  assert.equal(oneProto.protos[0]!.index, 0);
  assert.ok(oneProto.warnings.some((w) => /1 proto\(s\) omitted \(maxProtos=1\)/.test(w)), oneProto.warnings.join("; "));

  // Without caps, both protos come back.
  const both = disassembleBytecode(twoProtoFixture());
  assert.equal(both.protos.length, 2);
  assert.ok(both.protos.every((pr) => pr.truncated === false));
});

test("disassembleBytecode: never throws on malformed input; unknown opcode handled", () => {
  assert.doesNotThrow(() => disassembleBytecode(new Uint8Array(0)));
  assert.doesNotThrow(() => disassembleBytecode(new Uint8Array([1, 2, 3])));
  const bad = disassembleBytecode(new Uint8Array([250, 250, 250, 250, 250]));
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.length > 0);
  assert.deepEqual(bad.protos, []);

  // Unknown opcode inside a valid code stream: row named OP_<n>, parse still ok.
  const res = disassembleBytecode(disasmFixture());
  assert.equal(res.protos[0]!.instructions[5]!.name, "OP_250");
  assert.equal(res.ok, true);

  // caps clamp to 0 without throwing
  const zero = disassembleBytecode(disasmFixture(), { maxInstructionsPerProto: 0 });
  assert.equal(zero.ok, true);
  assert.equal(zero.protos[0]!.instructions.length, 0);
  assert.equal(zero.protos[0]!.truncated, true);
  const zeroProtos = disassembleBytecode(disasmFixture(), { maxProtos: 0 });
  assert.equal(zeroProtos.protos.length, 0);
  assert.ok(zeroProtos.warnings.some((w) => /omitted \(maxProtos=0\)/.test(w)));
});

// ---------------------------------------------------------------------------
// Disassembly v2.1: jump targets, basic blocks, import chains, fold previews,
// evidence header (all additive to the v2 rows above)
// ---------------------------------------------------------------------------

// Word builders for AD (16-bit D), ABC and E (24-bit) instruction shapes.
const insnABC = (op: number, a: number, b: number, c: number): number =>
  ((op | (a << 8) | (b << 16) | (c << 24)) >>> 0);
const insnAD = (op: number, a: number, d: number): number =>
  ((op & 0xff) | ((a & 0xff) << 8) | ((d & 0xffff) << 16)) >>> 0;
const insnE = (op: number, e: number): number => (((e & 0xffffff) << 8) | (op & 0xff)) >>> 0;
// GETIMPORT AUX import id: count<<30 | id0<<20 | id1<<10 | id2.
function iidOf(ids: number[]): number {
  let v = ((ids.length & 0x3) << 30) >>> 0;
  for (let i = 0; i < 3; i++) v = (v | (((ids[i] ?? 0) & 0x3ff) << (20 - i * 10))) >>> 0;
  return v >>> 0;
}
function codeBlob(code: number[], strings: string[] = [], constants: W[] = [], version = 14): Uint8Array {
  return buildBlob({
    version,
    strings,
    protos: [{ code, constants, children: [], lineDefined: 0, debugName: 0 }],
  });
}

test("disasm v2.1: jump targets (JUMPIF/JUMP forward, JUMPBACK back-edge) + basicBlocks", () => {
  // 0 LOADN A=1 D=5
  // 1 JUMPIF A=0 D=3      -> target 5
  // 2 ADD A=2 B=1 C=1
  // 3 JUMP D=2            -> target 6
  // 4 NOP
  // 5 RETURN
  // 6 MOVE A=1 B=2
  // 7 JUMPBACK D=-7       -> target 1 (back edge)
  // 8 RETURN
  const blob = codeBlob([
    insnAD(4, 1, 5),
    insnAD(25, 0, 3),
    insnABC(33, 2, 1, 1),
    insnAD(23, 0, 2),
    INSN(0),
    INSN(22),
    insnABC(6, 1, 2, 0),
    insnAD(24, 0, -7),
    INSN(22),
  ], ["d"]);
  const res = disassembleBytecode(blob);
  assert.equal(res.ok, true, res.errors.join("; "));
  assert.deepEqual(res.warnings, []);
  const p = res.protos[0]!;
  assert.deepEqual(p.instructions.map((r) => r.offset), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(
    p.instructions.map((r) => r.jumpTarget),
    [undefined, 5, undefined, 6, undefined, undefined, undefined, 1, undefined],
  );
  // Non-jump rows do not carry the key at all.
  assert.equal("jumpTarget" in p.instructions[0]!, false);
  assert.equal("jumpTarget" in p.instructions[2]!, false);
  assert.deepEqual(p.leaderOffsets, [0, 1, 2, 4, 5, 6, 8]);
  assert.deepEqual(p.basicBlocks, [
    { start: 0, end: 0, leaders: true },
    { start: 1, end: 1, leaders: true },
    { start: 2, end: 3, leaders: true },
    { start: 4, end: 4, leaders: true },
    { start: 5, end: 5, leaders: true },
    { start: 6, end: 7, leaders: true },
    { start: 8, end: 8, leaders: true },
  ]);
});

test("disasm v2.1: JUMPX signed 24-bit E and FORNPREP/FORNLOOP jump targets", () => {
  // JUMPX: 0 JUMPX E=2 -> 3 ; 4 JUMPX E=-3 -> 2
  const jx = codeBlob([
    insnE(67, 2),
    INSN(0),
    INSN(0),
    INSN(22),
    insnE(67, -3),
    INSN(22),
  ], ["d"]);
  const r1 = disassembleBytecode(jx);
  assert.equal(r1.ok, true, r1.errors.join("; "));
  assert.deepEqual(r1.warnings, []);
  const p1 = r1.protos[0]!;
  assert.deepEqual(
    p1.instructions.map((r) => r.jumpTarget),
    [3, undefined, undefined, undefined, 2, undefined],
  );
  assert.deepEqual(p1.leaderOffsets, [0, 1, 2, 3, 4, 5]);
  assert.equal(p1.basicBlocks!.length, 6);
  assert.deepEqual(p1.basicBlocks![2], { start: 2, end: 2, leaders: true });

  // Numeric for loop: 1 FORNPREP D=3 -> 5 ; 3 FORNLOOP D=-2 -> 2
  const forn = codeBlob([
    insnAD(4, 1, 1),
    insnAD(56, 0, 3),
    insnABC(33, 2, 2, 2),
    insnAD(57, 0, -2),
    INSN(0),
    INSN(22),
  ], ["d"]);
  const r2 = disassembleBytecode(forn);
  assert.equal(r2.ok, true, r2.errors.join("; "));
  assert.deepEqual(r2.warnings, []);
  const p2 = r2.protos[0]!;
  assert.equal(p2.instructions[1]!.jumpTarget, 5);
  assert.equal(p2.instructions[3]!.jumpTarget, 2);
  assert.deepEqual(p2.leaderOffsets, [0, 2, 4, 5]);
  assert.deepEqual(p2.basicBlocks, [
    { start: 0, end: 1, leaders: true },
    { start: 2, end: 3, leaders: true },
    { start: 4, end: 4, leaders: true },
    { start: 5, end: 5, leaders: true },
  ]);
});

test("disasm v2.1: invalid jump targets omit jumpTarget and warn (past end, negative, mid-AUX)", () => {
  // Past the end of the code section: target = 0 + 1 + 100 = 101.
  const past = codeBlob([insnAD(23, 0, 100), INSN(22)]);
  const r1 = disassembleBytecode(past);
  assert.equal(r1.ok, true, r1.errors.join("; "));
  assert.equal("jumpTarget" in r1.protos[0]!.instructions[0]!, false);
  assert.ok(
    r1.warnings.some((w) => /LOP_JUMP at pc 0 targets 101, which is not an instruction boundary/.test(w)),
    r1.warnings.join("; "),
  );
  assert.deepEqual(r1.protos[0]!.basicBlocks, [
    { start: 0, end: 0, leaders: true },
    { start: 1, end: 1, leaders: true },
  ]);

  // Negative target: 0 + 1 + (-5) = -4.
  const neg = codeBlob([insnAD(23, 0, -5), INSN(22)]);
  const r2 = disassembleBytecode(neg);
  assert.equal(r2.ok, true, r2.errors.join("; "));
  assert.equal("jumpTarget" in r2.protos[0]!.instructions[0]!, false);
  assert.ok(r2.warnings.some((w) => /targets -4, which is not an instruction boundary/.test(w)));

  // Mid-AUX target: JUMP at pc0 with D=1 -> 2, but pc1 GETGLOBAL consumes words 1+2.
  const mid = codeBlob([insnAD(23, 0, 1), INSN(7), 0, INSN(22)]);
  const r3 = disassembleBytecode(mid);
  assert.equal(r3.ok, true, r3.errors.join("; "));
  const p3 = r3.protos[0]!;
  assert.deepEqual(p3.instructions.map((r) => r.offset), [0, 1, 3]);
  assert.equal("jumpTarget" in p3.instructions[0]!, false);
  assert.ok(r3.warnings.some((w) => /LOP_JUMP at pc 0 targets 2/.test(w)));
  // Fall-through after JUMP is still a leader; the bogus target creates no block.
  assert.deepEqual(p3.leaderOffsets, [0, 1]);
});

test("disasm v2.1: GETIMPORT dotted resolution (importsResolved + per-row importName, AUX fallback)", () => {
  // strings: 0 game, 1 GetService, 2 Workspace, 3 Part, 4 math, 5 max, 6 print
  const strings = ["game", "GetService", "Workspace", "Part", "math", "max", "print"];
  const constants = [
    cStr(0), // 0 "game"
    cImport([0, 1]), // 1 game.GetService
    cImport([0, 2, 3]), // 2 game.Workspace.Part
    cImport([4, 5]), // 3 math.max
    cNum(2), // 4
    cImport([6]), // 5 print
    cStr(6), // 6 "print"
  ];
  const code = [
    insnAD(12, 0, 1), iidOf([0, 1]), // pc0 GETIMPORT -> const 1
    insnAD(12, 0, 2), iidOf([0, 2, 3]), // pc2 GETIMPORT -> const 2
    insnAD(12, 0, 3), iidOf([4, 5]), // pc4 GETIMPORT -> const 3
    insnAD(12, 0, 5), iidOf([6]), // pc6 GETIMPORT -> const 5
    insnAD(12, 0, 99), iidOf([4, 5]), // pc8 GETIMPORT -> D out of range, AUX iid fallback
    INSN(22), // pc10 RETURN
  ];
  const res = disassembleBytecode(codeBlob(code, strings, constants));
  assert.equal(res.ok, true, res.errors.join("; "));
  assert.deepEqual(res.warnings, []);
  const p = res.protos[0]!;
  assert.deepEqual(p.instructions.map((r) => r.offset), [0, 2, 4, 6, 8, 10]);
  assert.deepEqual(
    p.instructions.map((r) => r.importName),
    ["game.GetService", "game.Workspace.Part", "math.max", "print", "math.max", undefined],
  );
  assert.equal("importName" in p.instructions[5]!, false);
  // Existing constantsResolved still present alongside importName.
  assert.deepEqual(p.instructions[0]!.constantsResolved, ["game.GetService"]);
  assert.deepEqual(p.instructions[4]!.constantsResolved, ["math.max"]);
  assert.deepEqual(p.importsResolved, [
    { constantIndex: 1, dotted: "game.GetService", segments: ["game", "GetService"] },
    { constantIndex: 2, dotted: "game.Workspace.Part", segments: ["game", "Workspace", "Part"] },
    { constantIndex: 3, dotted: "math.max", segments: ["math", "max"] },
    { constantIndex: 5, dotted: "print", segments: ["print"] },
  ]);
});

test("disasm v2.1: safe constant-fold previews (K-op, K-K binary, LOADN, MOVE, -0)", () => {
  // constants: 0=2, 1=3, 2=0, 3=NaN, 4=5, 5="a", 6=-0, 7=10
  const strings = ["a"];
  const constants = [cNum(2), cNum(3), cNum(0), cNum(NaN), cNum(5), cStr(0), cNum(-0), cNum(10)];
  const code = [
    insnAD(5, 1, 0), // pc0  LOADK A=1 K[0]=2
    insnABC(39, 2, 1, 1), // pc1  ADDK A=2 B=1 C=1 -> K[0]+K[1] = 5
    insnABC(41, 3, 2, 3), // pc2  MULK A=3 B=2 C=3 (NaN const) -> omitted
    insnAD(5, 4, 0), // pc3  LOADK A=4 K[0]=2
    insnABC(42, 5, 4, 2), // pc4  DIVK A=5 B=4 C=2 (K[2]=0) -> omitted
    insnAD(5, 6, 3), // pc5  LOADK A=6 K[3]=NaN -> not tracked
    insnABC(39, 7, 6, 4), // pc6  ADDK A=7 B=6 C=4 (unknown left) -> omitted
    insnAD(5, 8, 7), // pc7  LOADK A=8 K[7]=10
    insnAD(5, 9, 4), // pc8  LOADK A=9 K[4]=5
    insnABC(34, 10, 8, 9), // pc9  SUB A=10 B=8 C=9 -> K[7]-K[4] = 5
    insnABC(49, 11, 8, 9), // pc10 CONCAT -> never folded
    insnABC(36, 12, 2, 9), // pc11 DIV A=12 B=2 C=9 -> 5/K[4] = 1
    insnABC(43, 13, 9, 2), // pc12 MODK A=13 B=9 C=2 (K[2]=0) -> omitted
    insnABC(82, 14, 8, 4), // pc13 IDIVK A=14 B=8 C=4 -> K[7]//K[4] = 2
    insnAD(5, 15, 6), // pc14 LOADK A=15 K[6]=-0
    insnABC(41, 16, 15, 1), // pc15 MULK A=16 B=15 C=1 -> K[6]*K[1] = -0
    insnABC(43, 17, 8, 4), // pc16 MODK A=17 B=8 C=4 -> K[7]%K[4] = 0
    INSN(22), // pc17 RETURN
  ];
  const res = disassembleBytecode(codeBlob(code, strings, constants));
  assert.equal(res.ok, true, res.errors.join("; "));
  const rows = res.protos[0]!.instructions;
  assert.equal(rows.length, 18);
  const preview = (i: number): string | undefined => rows[i]!.foldPreview;
  assert.equal(preview(0), undefined);
  assert.equal(preview(1), "K[0]+K[1] = 5");
  assert.equal(preview(2), undefined); // NaN constant
  assert.equal(preview(4), undefined); // div by zero
  assert.equal(preview(6), undefined); // untracked left
  assert.equal(preview(9), "K[7]-K[4] = 5");
  assert.equal(preview(10), undefined); // CONCAT: no string coercion fold
  assert.equal(preview(11), "5/K[4] = 1");
  assert.equal(preview(12), undefined); // mod by zero
  assert.equal(preview(13), "K[7]//K[4] = 2");
  assert.equal(preview(15), "K[6]*K[1] = -0"); // negative zero kept distinct
  assert.equal(preview(16), "K[7]%K[4] = 0");
  assert.equal(preview(17), undefined);
  // Omitted folds do not create the key at all.
  assert.equal("foldPreview" in rows[2]!, false);
  assert.equal("foldPreview" in rows[4]!, false);
  assert.equal("foldPreview" in rows[10]!, false);
});

test("disasm v2.1: fold allowlist guards (//0, %0, /0, NaN operand, non-finite result, concat)", () => {
  // constants: 0=1, 1=0, 2=NaN, 3=1e308, 4="a", 5=3
  const constants = [cNum(1), cNum(0), cNum(NaN), cNum(1e308), cStr(0), cNum(3)];
  const code = [
    insnAD(5, 1, 0), // pc0 R1 = K[0] = 1
    insnAD(5, 2, 1), // pc1 R2 = K[1] = 0
    insnAD(5, 3, 2), // pc2 R3: NaN constant -> not tracked
    insnAD(5, 4, 3), // pc3 R4 = K[3] = 1e308
    insnABC(36, 5, 1, 2), // pc4 DIV R5 = 1 / 0 -> omitted
    insnABC(37, 6, 1, 2), // pc5 MOD R6 = 1 % 0 -> omitted
    insnABC(82, 7, 1, 2), // pc6 IDIVK R7 = 1 // K[1](0) -> omitted
    insnABC(33, 8, 1, 3), // pc7 ADD R8 = 1 + NaN (R3 untracked) -> omitted
    insnABC(35, 9, 4, 4), // pc8 MUL R9 = 1e308 * 1e308 -> inf -> omitted
    insnABC(49, 10, 1, 5), // pc9 CONCAT -> omitted
    insnABC(44, 11, 1, 5), // pc10 POWK R11 = 1 ^ K[5](3) = 1 (safe)
    INSN(22),
  ];
  const res = disassembleBytecode(codeBlob(code, ["a"], constants));
  assert.equal(res.ok, true, res.errors.join("; "));
  const rows = res.protos[0]!.instructions;
  for (const i of [4, 5, 6, 7, 8, 9]) {
    assert.equal(rows[i]!.foldPreview, undefined, `row ${i} must not fold: ${rows[i]!.foldPreview}`);
    assert.equal("foldPreview" in rows[i]!, false, `row ${i} must not carry foldPreview`);
  }
  assert.equal(rows[10]!.foldPreview, "K[0]^K[5] = 1");
});

test("disasm v2.1: fold state does not cross basic-block boundaries", () => {
  // 0 LOADK A=1 K[0]=4 ; 1 JUMP D=1 -> 3 ; 2 ADDK (leader: fallthrough after JUMP)
  // 3 ADDK (leader: jump target) ; 4 RETURN
  const code = [
    insnAD(5, 1, 0),
    insnAD(23, 0, 1),
    insnABC(39, 2, 1, 1),
    insnABC(39, 3, 1, 1),
    INSN(22),
  ];
  const res = disassembleBytecode(codeBlob(code, [], [cNum(4), cNum(9)]));
  assert.equal(res.ok, true, res.errors.join("; "));
  const p = res.protos[0]!;
  assert.deepEqual(p.leaderOffsets, [0, 2, 3]);
  assert.equal(p.instructions[1]!.jumpTarget, 3);
  assert.equal(p.instructions[2]!.foldPreview, undefined);
  assert.equal(p.instructions[3]!.foldPreview, undefined);

  // Without the branch the same fold IS previewed.
  const straight = disassembleBytecode(codeBlob([insnAD(5, 1, 0), insnABC(39, 2, 1, 1), INSN(22)], [], [cNum(4), cNum(9)]));
  assert.equal(straight.ok, true, straight.errors.join("; "));
  assert.equal(straight.protos[0]!.instructions[1]!.foldPreview, "K[0]+K[1] = 13");
});

test("disasm v2.1: fold preview propagates through MOVE and LOADN", () => {
  const code = [
    insnAD(4, 1, 4), // LOADN A=1 D=4 (signed int16)
    insnABC(6, 2, 1, 0), // MOVE A=2 B=1
    insnABC(33, 3, 2, 2), // ADD A=3 B=2 C=2 -> LOADN(4)+LOADN(4) = 8
    insnAD(4, 4, -6), // LOADN A=4 D=-6
    insnABC(35, 5, 4, 4), // MUL -> (-6)*(-6) = 36
    INSN(22),
  ];
  const res = disassembleBytecode(codeBlob(code));
  assert.equal(res.ok, true, res.errors.join("; "));
  const rows = res.protos[0]!.instructions;
  assert.equal(rows[2]!.foldPreview, "LOADN(4)+LOADN(4) = 8");
  assert.equal(rows[4]!.foldPreview, "LOADN(-6)*LOADN(-6) = 36");
});

test("disasm v2.1: evidence header (version/typeVersion/counts/truncated/warnings)", () => {
  const res = disassembleBytecode(disasmFixture());
  assert.equal(res.ok, true, res.errors.join("; "));
  assert.deepEqual(res.evidence, {
    version: 14,
    typeVersion: 3,
    protoCount: 1,
    stringCount: 3,
    constantCount: 4,
    truncated: false,
    // disasmFixture contains the unknown opcode byte 250, which the parser warns about.
    warnings: ["proto 0: 1 unknown opcode byte(s) (>= 95) counted as OP_<n>; histogram may be approximate or opcode-shuffled"],
  });

  // Truncated run: flag + warnings mirrored into the evidence header.
  const capped = disassembleBytecode(disasmFixture(), { maxInstructionsPerProto: 2 });
  const ev = capped.evidence!;
  assert.equal(ev.truncated, true);
  assert.equal(ev.protoCount, 1);
  assert.equal(ev.warnings.length, capped.warnings.length);
  assert.ok(ev.warnings.some((w) => /truncated to 2 instruction/.test(w)), ev.warnings.join("; "));

  // v3 has no typeVersion byte: the key is omitted entirely.
  const v3 = buildBlob({
    version: 3,
    strings: ["a"],
    protos: [{ code: [INSN(22)], constants: [], children: [], lineDefined: 0, debugName: 0 }],
  });
  const r3 = disassembleBytecode(v3);
  assert.equal(r3.ok, true, r3.errors.join("; "));
  assert.equal(r3.evidence!.version, 3);
  assert.equal("typeVersion" in r3.evidence!, false);
  assert.equal(r3.evidence!.stringCount, 1);
  assert.equal(r3.evidence!.constantCount, 0);

  // Error path still yields an evidence header (never throws).
  const bad = disassembleBytecode(new Uint8Array([250, 250, 250, 250, 250]));
  assert.equal(bad.ok, false);
  assert.equal(bad.evidence!.protoCount, 0);
  assert.equal(bad.evidence!.version, 250);
  assert.equal(bad.evidence!.truncated, false);
});

