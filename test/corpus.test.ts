// Tests for src/multi/corpus.ts (harvested-source corpus store+search) and the
// harvest storeSources hook in src/multi/harvest.ts.
// Run: npm run build && node --experimental-strip-types --test test/corpus.test.ts
// Imports from dist/ (built output) so NodeNext ".js" imports inside src resolve.
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  ScriptCorpus,
  CorpusError,
  sanitizeScriptPath,
  corpusFilePath,
  corpusKindForSource,
  BYTECODE_DISASM_HEADER,
} from "../dist/multi/corpus.js";
import { harvestScripts } from "../dist/multi/harvest.js";
import type { HarvestDeps, HarvestSummary } from "../dist/multi/harvest.js";
import { VirtualFS } from "../dist/host/vfs.js";

function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "rblx-corpus-"));
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

test("corpus: put/get/list round-trip and index persistence", async () => {
  const root = await tempDir();
  try {
    const corpus = new ScriptCorpus({ rootDir: root });
    const src = "local a = 1\nprint('hello')\nreturn a\n";
    const entry = await corpus.put("place-1", "ReplicatedStorage/Modules/Combat", src);
    assert.equal(entry.placeId, "place-1");
    assert.equal(entry.path, "ReplicatedStorage/Modules/Combat");
    assert.equal(entry.bytes, Buffer.byteLength(src, "utf8"));
    assert.equal(entry.sha256, sha256(src));
    assert.ok(typeof entry.updatedAt === "string" && entry.updatedAt.length > 0);

    // File + index on disk inside the VFS root.
    const rel = corpusFilePath("place-1", "ReplicatedStorage/Modules/Combat");
    assert.equal(rel, "place-1/ReplicatedStorage/Modules/Combat.lua");
    const onDisk = await readFile(path.join(root, ...rel.split("/")), "utf8");
    assert.equal(onDisk, src);
    const indexRaw = await readFile(path.join(root, "index.json"), "utf8");
    const index = JSON.parse(indexRaw) as { version: number; entries: { path: string }[] };
    assert.equal(index.version, 1);
    assert.equal(index.entries.length, 1);
    assert.equal(index.entries[0]?.path, "ReplicatedStorage/Modules/Combat");

    assert.equal(await corpus.get("place-1", "ReplicatedStorage/Modules/Combat"), src);
    assert.equal(await corpus.get("place-1", "missing"), null);

    await corpus.put("place-1", "Workspace/Door", "print('door')\n");
    await corpus.put("place-2", "ReplicatedStorage/Other", "print('other')\n");
    const listed = await corpus.list();
    assert.deepEqual(listed.map((e) => `${e.placeId}:${e.path}`), [
      "place-1:ReplicatedStorage/Modules/Combat",
      "place-1:Workspace/Door",
      "place-2:ReplicatedStorage/Other",
    ]);
    assert.ok(listed.every((e) => typeof e.bytes === "number" && typeof e.updatedAt === "string"));
    const onlyPlace2 = await corpus.list("place-2");
    assert.deepEqual(onlyPlace2.map((e) => e.path), ["ReplicatedStorage/Other"]);

    // Reopen from disk: index is reloaded without rebuilding.
    const reopened = new ScriptCorpus({ rootDir: root });
    assert.deepEqual((await reopened.list()).map((e) => e.path), [
      "ReplicatedStorage/Modules/Combat",
      "Workspace/Door",
      "ReplicatedStorage/Other",
    ]);
    assert.equal(reopened.rebuiltFromFiles, false);
    assert.deepEqual(reopened.warnings, []);
    assert.equal(await reopened.get("place-1", "Workspace/Door"), "print('door')\n");

    // New instance overwrites an existing entry cleanly.
    const replaced = await reopened.put("place-1", "Workspace/Door", "print('door v2')\n");
    assert.equal(replaced.sha256, sha256("print('door v2')\n"));
    assert.equal(await reopened.get("place-1", "Workspace/Door"), "print('door v2')\n");
    assert.equal((await reopened.list()).length, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("corpus: path sanitization rejects traversal/absolute/colon paths", async () => {
  assert.equal(sanitizeScriptPath("ReplicatedStorage/Modules/Combat"), "ReplicatedStorage/Modules/Combat");
  assert.ok(sanitizeScriptPath('game.Workspace.Map["A.B"]').includes("~"));
  assert.equal(corpusFilePath("p1", "a/b.lua"), "p1/a/b.lua");
  assert.equal(corpusFilePath("p1", "a/b"), "p1/a/b.lua");

  for (const bad of ["../evil", "a/../b", "/etc/passwd", "C:\\Windows\\x", "\\\\host\\share\\x", "a:b/c", "a\u0000b"]) {
    assert.throws(() => sanitizeScriptPath(bad), (e: unknown) => e instanceof CorpusError && e.code === "invalid_path", bad);
  }
  assert.throws(() => sanitizeScriptPath(""), (e: unknown) => e instanceof CorpusError && e.code === "invalid_path");

  const root = await tempDir();
  try {
    const corpus = new ScriptCorpus({ rootDir: root });
    await assert.rejects(
      corpus.put("place-1", "../escape", "x"),
      (e: unknown) => e instanceof CorpusError && e.code === "invalid_path",
    );
    await assert.rejects(
      corpus.put("../place", "ok/path", "x"),
      (e: unknown) => e instanceof CorpusError && e.code === "invalid_arg",
    );
    assert.deepEqual(await corpus.list(), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("corpus: search substring, line numbers, snippets, case sensitivity, filters and limits", async () => {
  const root = await tempDir();
  try {
    const corpus = new ScriptCorpus({ rootDir: root });
    const longLine = "local padding = '" + "x".repeat(400) + "' -- NEEDLE here";
    await corpus.put("p1", "a.lua", "local one = 1\nprint('Needle') -- needle needle\n" + longLine + "\n");
    await corpus.put("p1", "b.lua", "nothing interesting\n");
    await corpus.put("p2", "c.lua", "NEEDLE in another place\n");

    // Case-insensitive by default.
    const ci = await corpus.search({ query: "needle" });
    assert.equal(ci.length, 3);
    assert.deepEqual(ci.map((h) => `${h.placeId}:${h.path}:${h.line}:${h.matches}`), [
      "p1:a.lua:2:3",
      "p1:a.lua:3:1",
      "p2:c.lua:1:1",
    ]);
    assert.equal(ci[0]?.snippet, "print('Needle') -- needle needle");
    assert.ok((ci[1]?.snippet.length ?? 0) <= 200, "snippet capped at 200 chars");
    assert.ok(ci[1]?.snippet.includes("NEEDLE"));

    // Case-sensitive: only uppercase occurrences.
    const cs = await corpus.search({ query: "NEEDLE", caseSensitive: true });
    assert.deepEqual(cs.map((h) => `${h.path}:${h.line}`), ["a.lua:3", "c.lua:1"]);

    // placeId filter and limit.
    const p2 = await corpus.search({ query: "needle", placeId: "p2" });
    assert.deepEqual(p2.map((h) => h.path), ["c.lua"]);
    const limited = await corpus.search({ query: "needle", limit: 1 });
    assert.equal(limited.length, 1);
    assert.equal(limited[0]?.path, "a.lua");
    assert.equal(await corpus.search({ query: "needle", limit: 0 }).then((r) => r.length), 0);
    assert.deepEqual(await corpus.search({ query: "" }), []);
    assert.deepEqual(await corpus.search({ query: "definitely-absent" }), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("corpus: caps (maxScriptBytes, maxTotalBytes, maxSearchScanBytes)", async () => {
  const root = await tempDir();
  try {
    const corpus = new ScriptCorpus({ rootDir: root, maxScriptBytes: 16, maxTotalBytes: 24, maxSearchScanBytes: 8 });
    await assert.rejects(
      corpus.put("p1", "big.lua", "x".repeat(17)),
      (e: unknown) => e instanceof CorpusError && e.code === "too_large",
    );
    await corpus.put("p1", "a.lua", "12345678needle12"); // 16 bytes
    assert.equal(await corpus.get("p1", "a.lua"), "12345678needle12");
    // Replacing the same entry does not double-count its bytes.
    await corpus.put("p1", "a.lua", "12345678needle34");
    assert.equal((await corpus.list()).length, 1);
    // A second entry exceeding maxTotalBytes (24) is rejected.
    await assert.rejects(
      corpus.put("p1", "b.lua", "123456789"),
      (e: unknown) => e instanceof CorpusError && e.code === "too_large",
    );
    assert.deepEqual((await corpus.list()).map((e) => e.path), ["a.lua"]);

    // Search scan cap stops before reading the second entry's bytes beyond 8.
    await corpus.put("p1", "b.lua", "needle"); // total 16 <= 24
    const hits = await corpus.search({ query: "needle" });
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.path, "a.lua");

    // VFS-level containment still rejects bad paths (defence in depth).
    const vfs = new VirtualFS(root);
    await assert.rejects(vfs.readfile("../outside.lua"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("corpus: corrupt index is rebuilt from the file listing", async () => {
  const root = await tempDir();
  try {
    const corpus = new ScriptCorpus({ rootDir: root });
    await corpus.put("p1", "ReplicatedStorage/A", "print('a')\n");
    await corpus.put("p1", "Workspace/B", "print('b')\n");

    // Corrupt the index JSON entirely.
    await writeFile(path.join(root, "index.json"), "{not valid json", "utf8");
    const rebuilt = new ScriptCorpus({ rootDir: root });
    const listed = await rebuilt.list();
    assert.equal(rebuilt.rebuiltFromFiles, true);
    assert.ok(rebuilt.warnings.some((w) => w.includes("index.json")));
    assert.deepEqual(listed.map((e) => e.path), ["ReplicatedStorage/A", "Workspace/B"]);
    assert.equal(await rebuilt.get("p1", "Workspace/B"), "print('b')\n");
    assert.ok(listed.every((e) => typeof e.bytes === "number" && typeof e.updatedAt === "string"));
    // Rebuilt index was persisted: reopening is clean.
    const clean = new ScriptCorpus({ rootDir: root });
    assert.deepEqual((await clean.list()).map((e) => e.path), ["ReplicatedStorage/A", "Workspace/B"]);
    assert.equal(clean.rebuiltFromFiles, false);

    // Wrong shape/version also triggers rebuild; bad individual entries are skipped.
    await writeFile(path.join(root, "index.json"), JSON.stringify({ version: 99, entries: [] }), "utf8");
    const wrongVersion = new ScriptCorpus({ rootDir: root });
    assert.equal((await wrongVersion.list()).length, 2);
    assert.equal(wrongVersion.rebuiltFromFiles, true);

    await writeFile(
      path.join(root, "index.json"),
      JSON.stringify({
        version: 1,
        entries: [
          { placeId: "p1", path: "ReplicatedStorage/A", bytes: 10, updatedAt: "2026-01-01T00:00:00.000Z", sha256: "a".repeat(64) },
          { placeId: "bad/place", path: "x", bytes: 1, updatedAt: "t", sha256: "b".repeat(64) },
          "not-an-object",
        ],
      }),
      "utf8",
    );
    const partial = new ScriptCorpus({ rootDir: root });
    assert.deepEqual((await partial.list()).map((e) => e.path), ["ReplicatedStorage/A"]);
    assert.equal(partial.rebuiltFromFiles, false);
    assert.ok(partial.warnings.length >= 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// harvest storeSources hook
// ---------------------------------------------------------------------------

function makeHarvestDeps(sources: Record<string, string>, overrides?: Partial<HarvestDeps>): HarvestDeps {
  return {
    listScripts: async () => ({ scripts: Object.keys(sources).map((p) => ({ path: p })) }),
    decompile: async (script) => ({ source: sources[script.path] ?? "" }),
    analyze: () => ({ strings: [] }),
    profileIngest: async () => ({ ok: true }),
    ...overrides,
  };
}

test("harvest storeSources hook: stores successful scripts, non-fatal sink errors", async () => {
  const root = await tempDir();
  try {
    const corpus = new ScriptCorpus({ rootDir: root });
    const deps = makeHarvestDeps({
      "ReplicatedStorage/A": "print('alpha needle')\n",
      "Workspace/B": "print('beta needle')\n",
      "Workspace/Bad": "print('never stored')\n",
    }, {
      decompile: async (script) => {
        if (script.path === "Workspace/Bad") return { error: "cannot decompile" };
        return { source: `print('source for ${script.path} needle')\n` };
      },
    });
    const out = await harvestScripts(deps, {
      placeId: "place-9",
      concurrency: 2,
      storeSources: async (placeId, scriptPath, source) => {
        if (scriptPath === "Workspace/B") throw new Error("disk full");
        await corpus.put(placeId, scriptPath, source);
      },
    });
    // All scripts still processed; sink failure non-fatal.
    const byPath = new Map(out.results.map((r) => [r.path, r]));
    assert.equal(byPath.get("ReplicatedStorage/A")?.status, "ok");
    assert.equal(byPath.get("Workspace/B")?.status, "ok");
    assert.equal(byPath.get("Workspace/Bad")?.status, "decompile-failed");
    const summary = out.summary as HarvestSummary;
    assert.equal(summary.total, 3);
    assert.equal(summary.ok, 2);
    assert.equal(summary.failed, 1);
    assert.equal(summary.storedSources, 1);
    assert.equal(summary.storeErrors, 1);

    // Stored script is retrievable + searchable; failed sink script absent.
    assert.equal(await corpus.get("place-9", "ReplicatedStorage/A"), "print('source for ReplicatedStorage/A needle')\n");
    assert.equal(await corpus.get("place-9", "Workspace/B"), null);
    const hits = await corpus.search({ query: "needle" });
    assert.deepEqual(hits.map((h) => `${h.placeId}:${h.path}`), ["place-9:ReplicatedStorage/A"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("harvest storeSources hook: stores 2 scripts via corpus put; summary additive only when hook set", async () => {
  const root = await tempDir();
  try {
    const corpus = new ScriptCorpus({ rootDir: root });
    const deps = makeHarvestDeps({
      "ReplicatedStorage/One": "local one = 'needle one'\n",
      "Workspace/Two": "local two = 'needle two'\n",
    });
    const out = await harvestScripts(deps, {
      placeId: "p2",
      storeSources: async (placeId, scriptPath, source) => {
        await corpus.put(placeId, scriptPath, source);
      },
    });
    assert.deepEqual(out.results.map((r) => r.path), ["ReplicatedStorage/One", "Workspace/Two"]);
    assert.ok(out.results.every((r) => r.status === "ok" && r.analyzed === true));
    assert.deepEqual(out.summary, { total: 2, ok: 2, failed: 0, skipped: 0, coverage: { 'ReplicatedStorage/One': 1, 'Workspace/Two': 1 }, storedSources: 2, storeErrors: 0 });
    assert.equal((await corpus.list("p2")).length, 2);
    assert.equal((await corpus.search({ query: "needle two" })).length, 1);
    assert.equal(await corpus.get("p2", "Workspace/Two"), "local two = 'needle two'\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Corpus kind tagging: bytecode-disasm fallback vs source
// ---------------------------------------------------------------------------

const DISASM_TEXT =
  BYTECODE_DISASM_HEADER + "\n" +
  "-- version=14 protos=1 strings=3 constants=3 truncated=false\n" +
  "-- proto 0\n" +
  '0: LOP_LOADK 1 0 1 ; "needleConstant"\n' +
  "1: LOP_GETIMPORT 0 0 2 0 ; game.Workspace\n" +
  "3: LOP_RETURN 0 0 0\n";

test("corpus kind: source vs bytecode-disasm detection, list/search annotation, persistence + rebuild", async () => {
  assert.equal(corpusKindForSource("print(1)\n"), "source");
  assert.equal(corpusKindForSource(DISASM_TEXT), "bytecode-disasm");
  assert.equal(corpusKindForSource(" " + DISASM_TEXT), "source"); // must start with header

  const root = await tempDir();
  try {
    const corpus = new ScriptCorpus({ rootDir: root });
    const srcEntry = await corpus.put("p1", "Normal", "print('needleConstant')\n");
    assert.equal(srcEntry.kind, "source");
    const disasmEntry = await corpus.put("p1", "Fallback", DISASM_TEXT);
    assert.equal(disasmEntry.kind, "bytecode-disasm");
    assert.equal(await corpus.get("p1", "Fallback"), DISASM_TEXT);

    const listed = await corpus.list("p1");
    assert.deepEqual(listed.map((e) => `${e.path}:${e.kind}`), ["Fallback:bytecode-disasm", "Normal:source"]);

    // Search finds the constant in both kinds, annotated per stored text.
    const hits = await corpus.search({ query: "needleConstant" });
    assert.deepEqual(hits.map((h) => `${h.path}:${h.kind}`), ["Fallback:bytecode-disasm", "Normal:source"]);

    // Kind persists in index.json and survives reopen.
    const index = JSON.parse(await readFile(path.join(root, "index.json"), "utf8")) as { entries: { path: string; kind?: string }[] };
    assert.deepEqual(index.entries.map((e) => `${e.path}:${e.kind}`), ["Fallback:bytecode-disasm", "Normal:source"]);
    const reopened = new ScriptCorpus({ rootDir: root });
    assert.deepEqual((await reopened.list("p1")).map((e) => `${e.path}:${e.kind}`), ["Fallback:bytecode-disasm", "Normal:source"]);

    // Corrupt index -> rebuild from files still detects kind from content.
    await writeFile(path.join(root, "index.json"), "{corrupt", "utf8");
    const rebuilt = new ScriptCorpus({ rootDir: root });
    assert.deepEqual((await rebuilt.list("p1")).map((e) => `${e.path}:${e.kind}`), ["Fallback:bytecode-disasm", "Normal:source"]);
    assert.equal(rebuilt.rebuiltFromFiles, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function fallbackBytecodeLatin1(): string {
  const bytes: number[] = [];
  const u8 = (v: number): void => { bytes.push(v & 0xff); };
  const varint = (v: number): void => {
    let n = Math.floor(v);
    while (n >= 0x80) { bytes.push((n % 128) | 0x80); n = Math.floor(n / 128); }
    bytes.push(n);
  };
  const u32 = (v: number): void => {
    const n = v >>> 0;
    bytes.push(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff);
  };
  const f64 = (v: number): void => {
    const b = new ArrayBuffer(8);
    new DataView(b).setFloat64(0, v, true);
    for (const x of new Uint8Array(b)) bytes.push(x);
  };
  const latin1 = (s: string): void => { for (let i = 0; i < s.length; i++) bytes.push(s.charCodeAt(i) & 0xff); };
  const insnAD = (op: number, a: number, d: number): number => ((op & 0xff) | (a << 8) | (d << 16)) >>> 0;
  const iid = (((2 & 0x3) << 30) | (1 << 10)) >>> 0; // game.Workspace
  const code = [insnAD(5, 1, 0), insnAD(12, 0, 2), iid, insnAD(22, 0, 0)];
  const proto: number[] = [];
  const pU8 = (v: number): void => { proto.push(v & 0xff); };
  const pVarint = (v: number): void => {
    let n = Math.floor(v);
    while (n >= 0x80) { proto.push((n % 128) | 0x80); n = Math.floor(n / 128); }
    proto.push(n);
  };
  const pU32 = (v: number): void => {
    const n = v >>> 0;
    proto.push(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff);
  };
  pU8(8); pU8(0); pU8(0); pU8(0);
  pU8(0); pVarint(0);
  pVarint(code.length);
  for (const word of code) pU32(word);
  pVarint(3);
  pU8(3); pVarint(2);
  pU8(2);
  // f64 3.5 appended directly to proto bytes
  {
    const b = new ArrayBuffer(8);
    new DataView(b).setFloat64(0, 3.5, true);
    for (const x of new Uint8Array(b)) proto.push(x);
  }
  pU8(4); pU32(iid);
  pVarint(0);
  pVarint(0); pVarint(0);
  pU8(0); pU8(0); pVarint(0);
  void f64;
  u8(14); u8(3);
  const strings = ["game", "Workspace", "needleConstant"];
  varint(strings.length);
  for (const s of strings) { varint(s.length); latin1(s); }
  u8(0);
  varint(1);
  varint(proto.length);
  for (const x of proto) bytes.push(x);
  varint(0);
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.slice(i, i + 0x8000));
  return out;
}

test("harvest fallback -> corpus: disasm stored under same path, search finds constant with kind bytecode-disasm", async () => {
  const root = await tempDir();
  try {
    const corpus = new ScriptCorpus({ rootDir: root });
    const deps = makeHarvestDeps({ "Workspace/Fallback": "" }, {
      decompile: async () => ({ error: "cannot decompile" }),
      getBytecode: async () => ({ bytecode: fallbackBytecodeLatin1() }),
    });
    const out = await harvestScripts(deps, {
      placeId: "p9",
      storeSources: async (placeId, scriptPath, source) => { await corpus.put(placeId, scriptPath, source); },
    });
    assert.equal(out.results[0]?.status, "decompile-failed");
    assert.ok(out.results[0]?.fallback?.ok === true);
    assert.equal(out.summary.storedSources, 1);

    const storedText = await corpus.get("p9", "Workspace/Fallback");
    assert.ok(storedText !== null && storedText.startsWith(BYTECODE_DISASM_HEADER + "\n"));
    assert.ok(storedText.includes("needleConstant"));
    assert.ok(storedText.includes("game.Workspace"));

    assert.deepEqual((await corpus.list("p9")).map((e) => `${e.path}:${e.kind}`), ["Workspace/Fallback:bytecode-disasm"]);
    const hits = await corpus.search({ query: "needleConstant" });
    assert.ok(hits.length >= 1);
    assert.ok(hits.every((h) => h.kind === "bytecode-disasm" && h.path === "Workspace/Fallback"));
    const importHits = await corpus.search({ query: "game.Workspace" });
    assert.ok(importHits.length >= 1 && importHits.every((h) => h.kind === "bytecode-disasm"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("harvest without storeSources keeps the original summary shape", async () => {
  const out = await harvestScripts(makeHarvestDeps({ "a.lua": "print(1)\n" }), { placeId: "p1" });
  assert.deepEqual(out.summary, { total: 1, ok: 1, failed: 0, skipped: 0, coverage: { lua: 1 } });
  assert.equal("storedSources" in out.summary, false);
  assert.equal("storeErrors" in out.summary, false);
  await assert.rejects(
    harvestScripts(makeHarvestDeps({ "a.lua": "print(1)\n" }), { placeId: "p1", storeSources: "nope" as unknown as (p: string, s: string, src: string) => void }),
    (e: unknown) => e instanceof Error && e.name === "HarvestError",
  );
});
