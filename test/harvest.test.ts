// Bulk harvest pipeline tests over fake injected deps (no bridge, no I/O).
// Run: npm run build && node --experimental-strip-types --test test/harvest.test.ts
// Imports from dist/ (built output) so NodeNext ".js" imports inside src
// (analyze/bytecode.js, corpus.js) resolve under --experimental-strip-types.
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { harvestScripts, HarvestError, FALLBACK_DISASM_MAX_CHARS } from "../dist/multi/harvest.js";
import type { HarvestDeps, HarvestManifest } from "../dist/multi/harvest.js";

function sleep(ms: number): Promise<void> {
  return new Promise<void>((r) => setTimeout(r, ms));
}

interface FakeState {
  decompiled: string[];
  ingested: { placeId: string; data: unknown }[];
  analyzed: { source?: string; bytecode?: string }[];
}

function makeDeps(paths: string[], overrides?: Partial<HarvestDeps>): { deps: HarvestDeps; state: FakeState } {
  const state: FakeState = { decompiled: [], ingested: [], analyzed: [] };
  const deps: HarvestDeps = {
    listScripts: async (opts) => {
      void opts;
      return { scripts: paths.map((p) => ({ path: p })) };
    },
    decompile: async (script) => {
      state.decompiled.push(script.path);
      return { source: `-- source for ${script.path}` };
    },
    analyze: (input) => {
      state.analyzed.push(input);
      return { strings: [], forSource: input.source };
    },
    profileIngest: async (placeId, data) => {
      state.ingested.push({ placeId, data });
      return { ok: true };
    },
    ...overrides,
  };
  return { deps, state };
}

test("happy path: all ok, analyzed and ingested per script", async () => {
  const { deps, state } = makeDeps(["b.lua", "a.lua", "c.lua"]);
  const out = await harvestScripts(deps, { placeId: "place-1", concurrency: 2 });
  assert.deepEqual(out.results.map((r) => r.path), ["a.lua", "b.lua", "c.lua"]); // sorted
  assert.ok(out.results.every((r) => r.status === "ok" && r.analyzed === true));
  assert.deepEqual(out.summary, { total: 3, ok: 3, failed: 0, skipped: 0, coverage: { lua: 3 } });
  assert.equal(state.ingested.length, 3);
  assert.ok(state.ingested.every((i) => i.placeId === "place-1"));
  const ingestedScripts = state.ingested.map((i) => (i.data as { discovery?: { scripts?: string[] } }).discovery?.scripts);
  assert.deepEqual(ingestedScripts.map((s) => s?.[0]).sort(), ["a.lua", "b.lua", "c.lua"]);
  assert.equal(state.analyzed.length, 3);
  assert.deepEqual(out.manifest.completedIds, ["a.lua", "b.lua", "c.lua"]);
  assert.deepEqual(out.manifest.failedIds, []);
  assert.equal(out.manifest.placeId, "place-1");
  assert.ok(typeof out.manifest.startedAt === "string" && typeof out.manifest.updatedAt === "string");
});

test("partial failure isolation: one decompile error, others ok", async () => {
  const { deps, state } = makeDeps(["a.lua", "bad.lua", "c.lua"], {
    decompile: async (script) => {
      state.decompiled.push(script.path);
      if (script.path === "bad.lua") return { error: "cannot decompile" };
      if (script.path === "c.lua") throw new Error("bridge exploded");
      return { source: "ok" };
    },
  });
  // c.lua throws -> also a decompile failure, still isolated.
  const out = await harvestScripts(deps, { placeId: "p1", concurrency: 3 });
  const byPath = new Map(out.results.map((r) => [r.path, r]));
  assert.equal(byPath.get("a.lua")?.status, "ok");
  assert.equal(byPath.get("bad.lua")?.status, "decompile-failed");
  assert.equal(byPath.get("bad.lua")?.error, "cannot decompile");
  assert.equal(byPath.get("c.lua")?.status, "decompile-failed");
  assert.equal(byPath.get("c.lua")?.error, "bridge exploded");
  assert.deepEqual(out.summary, { total: 3, ok: 1, failed: 2, skipped: 0, coverage: { lua: 3 } });
  assert.equal(state.ingested.length, 1); // only the ok script ingested
  assert.deepEqual(out.manifest.completedIds, ["a.lua"]);
  assert.deepEqual(
    out.manifest.failedIds,
    [
      { path: "bad.lua", error: "cannot decompile" },
      { path: "c.lua", error: "bridge exploded" },
    ],
  );
});

test("single script happy path", async () => {
  const { deps } = makeDeps(["only.lua"]);
  const out = await harvestScripts(deps, { placeId: "p1" });
  assert.equal(out.summary.ok, 1);
});

test("resume: completed skipped, previously failed retried once", async () => {
  const resume: HarvestManifest = {
    placeId: "p1",
    completedIds: ["a.lua"],
    failedIds: [{ path: "b.lua", error: "earlier failure" }],
    startedAt: "2026-01-01T00:00:00.000Z",
  };
  const { deps, state } = makeDeps(["a.lua", "b.lua", "c.lua"]);
  const out = await harvestScripts(deps, { placeId: "p1", concurrency: 2, resume });
  const byPath = new Map(out.results.map((r) => [r.path, r]));
  assert.equal(byPath.get("a.lua")?.status, "skipped-done");
  assert.equal(byPath.get("b.lua")?.status, "ok"); // retried, now succeeds
  assert.equal(byPath.get("c.lua")?.status, "ok");
  assert.ok(!state.decompiled.includes("a.lua"), "completed script must not be re-decompiled");
  assert.deepEqual([...state.decompiled].sort(), ["b.lua", "c.lua"]);
  assert.equal(state.ingested.length, 2);
  assert.deepEqual(out.summary, { total: 3, ok: 2, failed: 0, skipped: 1, coverage: { lua: 3 } });
  assert.deepEqual(out.manifest.completedIds, ["a.lua", "b.lua", "c.lua"]);
  assert.deepEqual(out.manifest.failedIds, []);
  assert.equal(out.manifest.startedAt, resume.startedAt);
});

test("caps: maxScripts enforced after deterministic sort", async () => {
  const { deps, state } = makeDeps(["d.lua", "b.lua", "a.lua", "c.lua"]);
  const out = await harvestScripts(deps, { placeId: "p1", maxScripts: 2 });
  assert.deepEqual(out.results.map((r) => r.path), ["a.lua", "b.lua"]);
  assert.equal(out.summary.total, 2);
  assert.equal(state.decompiled.length, 2);
});

test("caps: oversize source is an error, not analyzed/ingested", async () => {
  const { deps, state } = makeDeps(["big.lua", "small.lua"], {
    decompile: async (script) => {
      state.decompiled.push(script.path);
      return { source: script.path === "big.lua" ? "x".repeat(64) : "tiny" };
    },
  });
  const out = await harvestScripts(deps, { placeId: "p1", maxSourceBytes: 16, concurrency: 1 });
  const byPath = new Map(out.results.map((r) => [r.path, r]));
  assert.equal(byPath.get("big.lua")?.status, "error");
  assert.match(byPath.get("big.lua")?.error ?? "", /maxSourceBytes/);
  assert.equal(byPath.get("small.lua")?.status, "ok");
  assert.equal(state.analyzed.length, 1);
  assert.equal(state.ingested.length, 1);
  assert.deepEqual(out.manifest.failedIds.map((f) => f.path), ["big.lua"]);
});

test("progress emissions: one per processed script, final done == total", async () => {
  const progress: { done: number; total?: number; current?: string }[] = [];
  const { deps } = makeDeps(["c.lua", "a.lua", "b.lua"]);
  const out = await harvestScripts(deps, {
    placeId: "p1",
    concurrency: 2,
    onProgress: (p) => progress.push({ ...p }),
  });
  assert.equal(out.summary.total, 3);
  assert.equal(progress.length, 3);
  assert.deepEqual(progress.map((p) => p.done).sort((x, y) => x - y), [1, 2, 3]);
  assert.ok(progress.every((p) => p.total === 3));
  assert.deepEqual(progress.map((p) => p.current).sort(), ["a.lua", "b.lua", "c.lua"]);
});

test("abort stops launches: in-flight finishes, remaining never decompiled", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const deps: HarvestDeps = {
    listScripts: async () => ({
      scripts: ["a.lua", "b.lua", "c.lua", "d.lua"].map((p) => ({ path: p })),
    }),
    decompile: async (script) => {
      calls.push(script.path);
      controller.abort();
      return { source: "ok" };
    },
  };
  const out = await harvestScripts(deps, {
    placeId: "p1",
    concurrency: 1,
    signal: controller.signal,
  });
  assert.deepEqual(calls, ["a.lua"]);
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0]?.status, "ok");
  assert.deepEqual(out.manifest.completedIds, ["a.lua"]);
});

test("time budget of 0 launches nothing", async () => {
  const { deps, state } = makeDeps(["a.lua", "b.lua"]);
  const out = await harvestScripts(deps, { placeId: "p1", timeBudgetMs: 0 });
  assert.equal(state.decompiled.length, 0);
  assert.equal(out.results.length, 0);
  assert.deepEqual(out.summary, { total: 0, ok: 0, failed: 0, skipped: 0, coverage: {} });
});

test("deterministic order despite out-of-order concurrent completion", async () => {
  const completionOrder: string[] = [];
  const delays: Record<string, number> = { "a.lua": 40, "b.lua": 20, "c.lua": 0, "d.lua": 10 };
  const deps: HarvestDeps = {
    listScripts: async () => ({
      scripts: ["d.lua", "c.lua", "b.lua", "a.lua"].map((p) => ({ path: p })),
    }),
    decompile: async (script) => {
      await sleep(delays[script.path] ?? 0);
      completionOrder.push(script.path);
      return { source: "ok" };
    },
  };
  const out = await harvestScripts(deps, { placeId: "p1", concurrency: 4 });
  // Completion really was out of order (c finishes first)...
  assert.equal(completionOrder[0], "c.lua");
  // ...but results are in sorted path order.
  assert.deepEqual(out.results.map((r) => r.path), ["a.lua", "b.lua", "c.lua", "d.lua"]);
  assert.ok(out.results.every((r) => r.status === "ok"));
});

test("pagination: follows nextCursor and de-duplicates paths", async () => {
  const seenCursors: (string | undefined)[] = [];
  const deps: HarvestDeps = {
    listScripts: async (opts) => {
      seenCursors.push(opts.cursor);
      if (opts.cursor === undefined) return { scripts: [{ path: "b.lua" }, { path: "a.lua" }], nextCursor: "n1" };
      return { scripts: [{ path: "a.lua" }, { path: "c.lua" }] };
    },
    decompile: async () => ({ source: "ok" }),
  };
  const out = await harvestScripts(deps, { placeId: "p1" });
  assert.deepEqual(seenCursors, [undefined, "n1"]);
  assert.deepEqual(out.results.map((r) => r.path), ["a.lua", "b.lua", "c.lua"]);
  assert.equal(out.manifest.cursor, undefined);
});

test("invalid opts/deps throw HarvestError", async () => {
  const { deps } = makeDeps(["a.lua"]);
  await assert.rejects(
    harvestScripts(deps, { placeId: "p1", concurrency: 0 }),
    (e: unknown) => e instanceof HarvestError,
  );
  await assert.rejects(
    harvestScripts(deps, { placeId: "" }),
    (e: unknown) => e instanceof HarvestError,
  );
  await assert.rejects(
    harvestScripts({ decompile: deps.decompile } as HarvestDeps, { placeId: "p1" }),
    (e: unknown) => e instanceof HarvestError,
  );
  await assert.rejects(
    harvestScripts(deps, {
      placeId: "p1",
      resume: { placeId: "other", completedIds: [], failedIds: [] },
    }),
    (e: unknown) => e instanceof HarvestError,
  );
});

test("getBytecode flows into analyze when provided", async () => {
  const { deps, state } = makeDeps(["a.lua"], {
    getBytecode: async (script) => ({ bytecode: `bc:${script.path}` }),
  });
  const out = await harvestScripts(deps, { placeId: "p1" });
  assert.equal(out.results[0]?.status, "ok");
  assert.deepEqual(state.analyzed, [{ source: "-- source for a.lua", bytecode: "bc:a.lua" }]);
});

// ---------------------------------------------------------------------------
// Bytecode fallback fixture: hand-built minimal v14 Luau blob.
// strings: ["game","Workspace","needleConstant"]
// constants: 0=STRING(2) "needleConstant", 1=NUMBER 3.5, 2=IMPORT game.Workspace
// code: LOADK A=1 D=0 ; GETIMPORT A=0 D=2 (+AUX iid) ; RETURN
// ---------------------------------------------------------------------------

class W {
  private bytes: number[] = [];
  u8(v: number): this { this.bytes.push(v & 0xff); return this; }
  varint(v: number): this {
    let n = Math.floor(v);
    while (n >= 0x80) { this.bytes.push((n % 128) | 0x80); n = Math.floor(n / 128); }
    this.bytes.push(n); return this;
  }
  u32(v: number): this {
    const n = v >>> 0;
    this.bytes.push(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff);
    return this;
  }
  f64(v: number): this {
    const b = new ArrayBuffer(8);
    new DataView(b).setFloat64(0, v, true);
    for (const x of new Uint8Array(b)) this.bytes.push(x);
    return this;
  }
  raw(bs: number[]): this { for (const x of bs) this.bytes.push(x & 0xff); return this; }
  latin1(s: string): this { for (let i = 0; i < s.length; i++) this.bytes.push(s.charCodeAt(i) & 0xff); return this; }
  toBytes(): number[] { return [...this.bytes]; }
  get length(): number { return this.bytes.length; }
}

function fallbackBytecodeLatin1(): string {
  const insnAD = (op: number, a: number, d: number): number => ((op & 0xff) | (a << 8) | (d << 16)) >>> 0;
  const iid = (((2 & 0x3) << 30) | (0 << 20) | (1 << 10)) >>> 0; // game.Workspace
  const code = [insnAD(5, 1, 0), insnAD(12, 0, 2), iid, insnAD(22, 0, 0)];
  const proto = new W();
  proto.u8(8).u8(0).u8(0).u8(0); // maxStack, params, upvalues, vararg
  proto.u8(0).varint(0); // flags, typeinfo size (v4+)
  proto.varint(code.length);
  for (const word of code) proto.u32(word);
  proto.varint(3); // constants
  proto.u8(3).varint(2); // 0: STRING idx2
  proto.u8(2).f64(3.5); // 1: NUMBER
  proto.u8(4).u32(iid); // 2: IMPORT
  proto.varint(0); // children
  proto.varint(0).varint(0); // lineDefined, debugName
  proto.u8(0); // hasLines
  proto.u8(0); // hasDebug
  proto.varint(0); // feedback (v11+)
  const w = new W();
  w.u8(14).u8(3); // version, typeVersion
  const strings = ["game", "Workspace", "needleConstant"];
  w.varint(strings.length);
  for (const s of strings) w.varint(s.length).latin1(s);
  w.u8(0); // userdata map terminator (typeVersion>=3 probe)
  w.varint(1); // functionCount
  w.varint(proto.length); // v12+ proto size prefix
  w.raw(proto.toBytes());
  w.varint(0); // mainFunctionIndex
  const bytes = w.toBytes();
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode.apply(null, bytes.slice(i, i + 0x8000));
  }
  return out;
}

test("fallback: decompile fails, bytecode ok -> summary ingested + disasm stored, status stays decompile-failed", async () => {
  const stored: { placeId: string; path: string; source: string }[] = [];
  let getBytecodeCalls = 0;
  let analyzeCalls = 0;
  const { deps, state } = makeDeps(["bad.lua"], {
    decompile: async () => ({ error: "cannot decompile" }),
    getBytecode: async () => { getBytecodeCalls++; return { bytecode: fallbackBytecodeLatin1() }; },
    analyze: () => { analyzeCalls++; return { strings: [] }; },
  });
  const out = await harvestScripts(deps, {
    placeId: "p1",
    storeSources: (placeId, path, source) => { stored.push({ placeId, path, source }); },
  });
  const r = out.results[0];
  assert.equal(r?.status, "decompile-failed");
  assert.equal(r?.error, "cannot decompile");
  assert.equal(getBytecodeCalls, 1);
  assert.equal(analyzeCalls, 0); // fallback does not route through analyze
  assert.ok(r?.fallback?.ok === true);
  if (r?.fallback?.ok === true) {
    const s = r.fallback.summary;
    assert.equal(s.version, 14);
    assert.equal(s.stringCount, 3);
    assert.ok(s.constants.strings.includes("needleConstant"));
    assert.ok(s.constants.numbers.includes(3.5));
    assert.ok(s.importsResolved.includes("game.Workspace"));
    assert.equal(s.opcodeHistogram["LOP_LOADK"], 1);
    assert.equal(s.opcodeHistogram["LOP_GETIMPORT"], 1);
    assert.equal(s.evidence?.protoCount, 1);
  }
  // Ingested via profileIngest as {bytecode: summary, discovery: {scripts: [path]}}.
  assert.equal(state.ingested.length, 1);
  const ingestData = state.ingested[0]?.data as { bytecode?: unknown; discovery?: unknown };
  assert.deepEqual(ingestData.bytecode, r?.fallback?.ok ? r.fallback.summary : null);
  assert.deepEqual(ingestData.discovery, { scripts: ["bad.lua"] });
  // Corpus sink received the disasm rendering under the same path.
  assert.equal(stored.length, 1);
  assert.equal(stored[0]?.path, "bad.lua");
  assert.ok(stored[0]?.source.startsWith("-- ROM bytecode disasm fallback (decompile failed)\n"));
  assert.ok(stored[0]?.source.includes("needleConstant"));
  assert.ok(stored[0]?.source.includes("game.Workspace"));
  assert.ok(stored[0]?.source.includes("LOP_LOADK"));
  assert.ok((stored[0]?.source.length ?? Infinity) <= FALLBACK_DISASM_MAX_CHARS);
  assert.equal(out.summary.failed, 1);
  assert.equal(out.summary.storedSources, 1);
  assert.deepEqual(out.manifest.completedIds, []);
  assert.deepEqual(out.manifest.failedIds, [{ path: "bad.lua", error: "cannot decompile" }]);
});

test("fallback: decompile fails + bytecode fails -> fallback.ok=false, never throws", async () => {
  // getBytecode throws.
  const a = makeDeps(["bad.lua"], {
    decompile: async () => ({ error: "cannot decompile" }),
    getBytecode: async () => { throw new Error("no bytecode available"); },
  });
  const outA = await harvestScripts(a.deps, {
    placeId: "p1",
    storeSources: () => { throw new Error("must not be called on fallback failure"); },
  });
  assert.equal(outA.results[0]?.status, "decompile-failed");
  assert.equal(outA.results[0]?.error, "cannot decompile");
  assert.deepEqual(outA.results[0]?.fallback, { ok: false, error: "no bytecode available" });
  assert.equal(a.state.ingested.length, 0);
  assert.equal(outA.summary.storedSources, 0);

  // getBytecode returns unparseable bytecode.
  const b = makeDeps(["bad.lua"], {
    decompile: async () => { throw new Error("bridge exploded"); },
    getBytecode: async () => ({ bytecode: "not luau bytecode at all" }),
  });
  const outB = await harvestScripts(b.deps, { placeId: "p1" });
  assert.equal(outB.results[0]?.status, "decompile-failed");
  assert.equal(outB.results[0]?.error, "bridge exploded");
  assert.ok(outB.results[0]?.fallback?.ok === false);
  if (outB.results[0]?.fallback?.ok === false) assert.ok(outB.results[0].fallback.error.length > 0);
  assert.equal(b.state.ingested.length, 0);
});

test("fallback only on failure: decompile ok -> no fallback fetch/summary (legacy analyze fetch unchanged)", async () => {
  // Semantics defined here: the fallback adds a bytecode fetch ONLY on
  // decompile failure. On success the pre-existing single getBytecode fetch
  // for analyze/ingest (covered by "getBytecode flows into analyze") is the
  // only fetch; no fallback summary is produced or ingested.
  let getBytecodeCalls = 0;
  const { deps, state } = makeDeps(["a.lua"], {
    getBytecode: async () => { getBytecodeCalls++; return { bytecode: fallbackBytecodeLatin1() }; },
  });
  const out = await harvestScripts(deps, { placeId: "p1" });
  assert.equal(out.results[0]?.status, "ok");
  assert.equal(out.results[0]?.fallback, undefined);
  assert.equal(getBytecodeCalls, 1); // legacy analyze-path fetch only, no fallback fetch
  assert.equal(state.ingested.length, 1);
  const d = state.ingested[0]?.data as { forSource?: unknown; bytecode?: unknown };
  assert.equal(d.forSource, "-- source for a.lua"); // analyze result, not a fallback summary
  assert.equal(d.bytecode, undefined);
});
