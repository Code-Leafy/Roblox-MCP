// Tests for src/perf/cache.ts (ResultCache + cacheKeyFor) and
// src/multi/scriptLibrary.ts (ScriptLibrary: CRUD, run/broadcast, autoexec,
// corrupt-store recovery).
// Run: npm run build && node --experimental-strip-types --test test/library-cache.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  ScriptLibrary,
  ScriptLibraryError,
  MAX_SOURCE_BYTES,
  AUTORUN_ENV,
  RECONNECT_REARM_MS,
} from "../dist/multi/scriptLibrary.js";
import { ResultCache, cacheKeyFor, CacheKeyError } from "../dist/perf/cache.js";
import { Registry } from "../dist/perf/metrics.js";
import { VirtualFS } from "../dist/host/vfs.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "rblx-lib-"));
}

interface FakeCall {
  mode: "single" | "multi";
  kind: string;
  payload: unknown;
  opts: unknown;
}
interface FakeJobResult {
  ok: boolean;
  value?: unknown;
  error?: string;
  logs?: unknown;
}
interface FakeMultiEntry {
  key: string;
  ok: boolean;
  result?: FakeJobResult;
  error?: string;
  code?: string;
}
type SingleHandler = (kind: string, payload: unknown, opts: unknown) => FakeJobResult | Promise<FakeJobResult>;
type MultiHandler = (kind: string, payload: unknown, opts: unknown) => FakeMultiEntry[] | Promise<FakeMultiEntry[]>;

function makeFakeBridge() {
  const state = {
    calls: [] as FakeCall[],
    singleHandler: (async (kind: string, payload: unknown, opts: unknown): Promise<FakeJobResult> => ({
      ok: true,
      value: { kind, payload, opts },
    })) as SingleHandler,
    multiHandler: (async (_kind: string, _payload: unknown, _opts: unknown): Promise<FakeMultiEntry[]> => [
      { key: "Solara#1", ok: true, result: { ok: true, value: "one" } },
    ]) as MultiHandler,
  };
  const bridge = {
    async submitJob(kind: string, payload?: unknown, third?: unknown): Promise<FakeJobResult> {
      state.calls.push({ mode: "single", kind, payload, opts: third });
      return state.singleHandler(kind, payload, third);
    },
    async submitJobMulti(kind: string, payload?: unknown, opts?: unknown): Promise<FakeMultiEntry[]> {
      state.calls.push({ mode: "multi", kind, payload, opts });
      return state.multiHandler(kind, payload, opts);
    },
  };
  return { state, bridge };
}

function hasCode(expected: string) {
  return (e: unknown): boolean => e instanceof ScriptLibraryError && e.code === expected;
}

// ===========================================================================
// ResultCache
// ===========================================================================

test("cache: pinned stats shape, hit/miss accounting, delete/clear", () => {
  const c = new ResultCache<string>({ now: () => 1000 });
  assert.deepEqual(c.stats(), { hits: 0, misses: 0, entries: 0 });
  assert.deepEqual(Object.keys(c.stats()).sort(), ["entries", "hits", "misses"]);

  assert.equal(c.get("a"), undefined);
  assert.deepEqual(c.stats(), { hits: 0, misses: 1, entries: 0 });

  c.set("a", "alpha");
  assert.equal(c.get("a"), "alpha");
  assert.equal(c.get("a"), "alpha");
  c.set("a", "alpha2"); // overwrite in place, still one entry
  assert.equal(c.get("a"), "alpha2");
  assert.deepEqual(c.stats(), { hits: 3, misses: 1, entries: 1 });

  // has() is a liveness probe: no hit/miss accounting, no LRU touch
  assert.equal(c.has("a"), true);
  assert.equal(c.has("zzz"), false);
  assert.deepEqual(c.stats(), { hits: 3, misses: 1, entries: 1 });

  assert.equal(c.delete("a"), true);
  assert.equal(c.delete("a"), false);
  assert.deepEqual(c.stats(), { hits: 3, misses: 1, entries: 0 });

  c.set("b", "beta");
  c.clear();
  assert.deepEqual(c.stats(), { hits: 3, misses: 1, entries: 0 }, "clear keeps cumulative hits/misses");

  // stats is JSON-safe / pinned three fields
  const round = JSON.parse(JSON.stringify(c.stats())) as Record<string, number>;
  assert.deepEqual(Object.keys(round).sort(), ["entries", "hits", "misses"]);
});

test("cache: TTL expiry (injected clock), per-entry override, pruneExpired", () => {
  let t = 1000;
  const c = new ResultCache<number>({ ttlMs: 100, now: () => t });

  c.set("k", 1); // expires at 1100
  t = 1099;
  assert.equal(c.get("k"), 1);
  t = 1100;
  assert.equal(c.get("k"), undefined, "expires exactly at expiresAt");
  assert.deepEqual(c.stats(), { hits: 1, misses: 1, entries: 0 });

  c.set("short", 2, { ttlMs: 10 }); // expires 1110
  c.set("long", 3, { ttlMs: 500 }); // expires 1610
  t = 1110;
  assert.equal(c.has("short"), false, "has() drops expired entry without counting a miss");
  assert.equal(c.get("long"), 3);
  assert.deepEqual(c.stats(), { hits: 2, misses: 1, entries: 1 });

  c.set("p1", 4, { ttlMs: 5 }); // expires 1115
  c.set("p2", 5, { ttlMs: 500 }); // expires 1910
  t = 1120;
  assert.equal(c.pruneExpired(), 1, "only p1 expired");
  assert.equal(c.stats().entries, 2); // long + p2
  assert.equal(c.expirations, 3); // k (lazy get) + short (via has) + p1 (via prune)
  assert.equal(c.get("p1"), undefined);
  assert.equal(c.expirations, 3, "p1 was already swept, so this is a plain miss, not another expiration");

  // stats() itself prunes, so `entries` is always the live count
  c.set("x", 6, { ttlMs: 1 }); // expires 1121
  t = 1122;
  assert.equal(c.stats().entries, 2, "x expired lazily via stats()");
  assert.equal(c.size, 2);

  // validation
  assert.throws(() => new ResultCache({ ttlMs: 0 }), RangeError);
  assert.throws(() => new ResultCache({ maxEntries: 0 }), RangeError);
  assert.throws(() => c.set("bad", 1, { ttlMs: -5 }), RangeError);
});

test("cache: LRU eviction by access order", () => {
  const c = new ResultCache<number>({ maxEntries: 3, ttlMs: 10_000, now: () => 500 });
  c.set("a", 1);
  c.set("b", 2);
  c.set("c", 3);
  assert.equal(c.get("a"), 1); // refresh a -> order b,c,a
  c.set("d", 4); // evicts b (least recently used)
  assert.equal(c.has("b"), false, "b evicted");
  assert.equal(c.has("a"), true);
  assert.equal(c.has("c"), true);
  assert.equal(c.has("d"), true);
  assert.deepEqual(c.stats(), { hits: 1, misses: 0, entries: 3 });
  assert.equal(c.evictions, 1);

  // overwriting an existing key refreshes it and does not evict
  c.set("c", 33); // order a,d,c
  assert.equal(c.evictions, 1);
  c.set("e", 5); // evicts a
  assert.equal(c.has("a"), false);
  assert.equal(c.get("c"), 33);
  assert.equal(c.evictions, 2);

  // misses never evict and never change entry count
  assert.equal(c.get("nope"), undefined);
  assert.equal(c.stats().entries, 3);
  assert.equal(c.get("nope"), undefined);
  assert.equal(c.stats().misses, 2);
});

test("cache: optional metrics Registry counters", () => {
  let t = 0;
  const reg = new Registry();
  const c = new ResultCache<number>({ ttlMs: 50, maxEntries: 2, now: () => t, metrics: reg });
  assert.equal(c.get("miss"), undefined);
  c.set("a", 1);
  c.set("b", 2);
  assert.equal(c.get("a"), 1); // order b,a
  c.set("c", 3); // evicts b
  t = 100;
  c.pruneExpired(); // a and c both expired
  const snap = reg.snapshot().counters;
  assert.equal(snap["cache.hits"], 1);
  assert.equal(snap["cache.misses"], 1);
  assert.equal(snap["cache.sets"], 3);
  assert.equal(snap["cache.evictions"], 1);
  assert.equal(snap["cache.expired"], 2);

  // custom prefix + no registry stays self-contained
  const reg2 = new Registry();
  const c2 = new ResultCache<string>({ metrics: reg2, metricPrefix: "decompile" });
  c2.set("k", "v");
  c2.get("k");
  assert.equal(reg2.snapshot().counters["decompile.hits"], 1);
  assert.deepEqual(c2.stats(), { hits: 1, misses: 0, entries: 1 });
});

test("cacheKeyFor: sha256 hex, key-order-insensitive, type/structure-sensitive", () => {
  const k1 = cacheKeyFor("decompile", { path: "game.Workspace.Script", hash: "abc" });
  const k2 = cacheKeyFor("decompile", { hash: "abc", path: "game.Workspace.Script" });
  assert.equal(k1, k2, "object key order must not matter");
  assert.match(k1, /^[0-9a-f]{64}$/, "sha256 hex");
  assert.equal(k1, cacheKeyFor("decompile", { path: "game.Workspace.Script", hash: "abc" }), "deterministic");

  // nested key order
  assert.equal(
    cacheKeyFor({ a: { x: 1, y: 2 }, b: [{ p: 1, q: 2 }] }),
    cacheKeyFor({ b: [{ q: 2, p: 1 }], a: { y: 2, x: 1 } }),
  );
  // arrays are order-sensitive; object vs array differ; types differ
  assert.notEqual(cacheKeyFor(["a", "b"]), cacheKeyFor(["b", "a"]));
  assert.notEqual(cacheKeyFor({ a: 1, b: 2 }), cacheKeyFor([1, 2]));
  assert.notEqual(cacheKeyFor(1), cacheKeyFor("1"));
  assert.notEqual(cacheKeyFor(true), cacheKeyFor("true"));
  assert.notEqual(cacheKeyFor(0), cacheKeyFor("0"));
  // parts boundary is preserved
  assert.notEqual(cacheKeyFor("ab", "c"), cacheKeyFor("a", "bc"));
  assert.notEqual(cacheKeyFor("a", "b"), cacheKeyFor("a:b"));
  // JSON array semantics for undefined / null / function / symbol
  assert.equal(cacheKeyFor(undefined), cacheKeyFor(null));
  assert.equal(cacheKeyFor("x", undefined), cacheKeyFor("x", null));
  // object props with undefined are omitted, like JSON.stringify
  assert.equal(cacheKeyFor({ a: 1, b: undefined }), cacheKeyFor({ a: 1 }));
  // Date uses its JSON form
  assert.equal(cacheKeyFor(new Date("2026-01-02T03:04:05.000Z")), cacheKeyFor("2026-01-02T03:04:05.000Z"));
  // shared non-circular references are allowed and serialized twice
  const shared = { x: 1 };
  assert.equal(cacheKeyFor([shared, shared]), cacheKeyFor([{ x: 1 }, { x: 1 }]));

  // circular -> typed CacheKeyError("circular")
  const circ: Record<string, unknown> = { a: 1 };
  circ.self = circ;
  assert.throws(
    () => cacheKeyFor(circ),
    (e: unknown): boolean => e instanceof CacheKeyError && e.code === "circular",
  );
  const arrCirc: unknown[] = [];
  arrCirc.push({ inner: arrCirc });
  assert.throws(
    () => cacheKeyFor("prefix", arrCirc),
    (e: unknown): boolean => e instanceof CacheKeyError && e.code === "circular",
  );
  // bigint -> typed unsupported_type
  assert.throws(
    () => cacheKeyFor(10n),
    (e: unknown): boolean => e instanceof CacheKeyError && e.code === "unsupported_type",
  );
});

test("cache: cross-client isolation with the tools.ts decompile key construction", () => {
  // tools.ts builds decompile keys as cacheKeyFor("decompile", effectiveClientKey(a), payload)
  // (same pattern at instance_tree/snapshot sites). cache.ts is key-agnostic:
  // isolation comes from including clientKey in the key. Prove two clients'
  // entries for the identical payload never collide/serve each other.
  const cache = new ResultCache<string>({ now: () => 1000 });
  const payload = { path: "game.Workspace.Script", hash: "abc" };
  const keyA = cacheKeyFor("decompile", "Solara#1", payload);
  const keyB = cacheKeyFor("decompile", "Solara#2", payload);
  const keyAnon = cacheKeyFor("decompile", undefined, payload);
  assert.notEqual(keyA, keyB, "different clients -> different keys for identical payload");
  assert.notEqual(keyA, keyAnon, "named client differs from anonymous/default routing");
  assert.equal(keyA, cacheKeyFor("decompile", "Solara#1", { hash: "abc", path: "game.Workspace.Script" }), "same client+payload is stable (key-order-insensitive)");

  cache.set(keyA, "decompile-of-client-1");
  assert.equal(cache.get(keyB), undefined, "client 2 must not be served client 1's entry");
  assert.equal(cache.get(keyA), "decompile-of-client-1");
  cache.set(keyB, "decompile-of-client-2");
  assert.equal(cache.get(keyA), "decompile-of-client-1", "client 1 entry untouched by client 2 set");
  assert.equal(cache.get(keyB), "decompile-of-client-2");
  assert.deepEqual(cache.stats(), { hits: 3, misses: 1, entries: 2 });
});

// ===========================================================================
// ScriptLibrary: CRUD + persistence
// ===========================================================================

test("library: save/list/get/remove round-trip persists across instances", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = makeFakeBridge();
  const fixedNow = (): number => Date.parse("2026-12-17T00:00:00.000Z");
  const lib = new ScriptLibrary({ bridge: fake.bridge, storeDir: dir, env: {}, now: fixedNow });

  const saved = await lib.save("hello.world", "return 1 + 1", { autoRun: true });
  assert.equal(saved.name, "hello.world");
  assert.equal(saved.created, true);
  assert.equal(saved.updated, false);
  assert.equal(saved.autoRun, true);
  assert.equal(saved.updatedAt, "2026-12-17T00:00:00.000Z");
  assert.equal(saved.size, 12);
  assert.match(saved.hash, /^[0-9a-f]{64}$/);

  // list carries metadata only (no source), exact keys
  const list = await lib.list();
  assert.deepEqual(list, [{ name: "hello.world", size: 12, autoRun: true, updatedAt: "2026-12-17T00:00:00.000Z" }]);
  assert.deepEqual(Object.keys(list[0]).sort(), ["autoRun", "name", "size", "updatedAt"]);

  const rec = await lib.get("hello.world");
  assert.ok(rec);
  assert.equal(rec.source, "return 1 + 1");
  assert.equal(rec.autoRun, true);
  assert.equal(rec.hash, saved.hash);
  assert.equal(rec.size, 12);

  // store layout: index.json + scripts/<name>.lua
  const idx = JSON.parse(await readFile(path.join(dir, "index.json"), "utf8")) as {
    version: number;
    scripts: Array<{ name: string; hash: string; size: number }>;
  };
  assert.equal(idx.version, 1);
  assert.equal(idx.scripts.length, 1);
  assert.equal(idx.scripts[0].name, "hello.world");
  assert.equal(idx.scripts[0].hash, saved.hash);
  assert.equal(await readFile(path.join(dir, "scripts", "hello.world.lua"), "utf8"), "return 1 + 1");

  // overwrite replaces record + hash
  const saved2 = await lib.save("hello.world", "return 2");
  assert.equal(saved2.created, false);
  assert.equal(saved2.updated, true);
  assert.equal(saved2.autoRun, false, "autoRun defaults to false and overwrite replaces whole record");
  assert.notEqual(saved2.hash, saved.hash);

  // fresh instance reads persisted state from disk
  const fresh = new ScriptLibrary({ bridge: fake.bridge, storeDir: dir, env: {} });
  assert.deepEqual(fresh.warnings, []);
  const rec2 = await fresh.get("hello.world");
  assert.ok(rec2);
  assert.equal(rec2.source, "return 2");
  assert.equal(rec2.autoRun, false);
  assert.equal(await fresh.get("nope"), null);
  assert.equal(await fresh.get("no.pe"), null);

  // pre-built VirtualFS is accepted and used as-is
  const viaVfs = new ScriptLibrary({ bridge: fake.bridge, vfs: new VirtualFS(dir), env: {} });
  const rec3 = await viaVfs.get("hello.world");
  assert.ok(rec3);
  assert.equal(rec3.source, "return 2");

  // remove
  assert.equal(await fresh.remove("hello.world"), true);
  assert.equal(await fresh.remove("hello.world"), false);
  assert.equal(await fresh.get("hello.world"), null);
  assert.deepEqual(await fresh.list(), []);
  const idxAfter = JSON.parse(await readFile(path.join(dir, "index.json"), "utf8")) as { scripts: unknown[] };
  assert.deepEqual(idxAfter.scripts, []);
  const afterRemove = new ScriptLibrary({ bridge: fake.bridge, storeDir: dir, env: {} });
  assert.deepEqual(await afterRemove.list(), []);
  assert.deepEqual(afterRemove.warnings, []);
});

test("library: name validation rejects traversal/reserved/invalid names, oversize and non-string sources", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = makeFakeBridge();
  const lib = new ScriptLibrary({ bridge: fake.bridge, storeDir: dir, env: {} });

  const bad = [
    "../evil",
    "..\\evil",
    "a/b",
    "a\\b",
    "",
    "x".repeat(65),
    ".",
    "..",
    "foo.",
    "has space",
    "semi;colon",
    "CON",
    "nul",
    "com1",
    "LPT9",
    "a..b",
    "caf\u00e9", // non-ASCII
  ];
  for (const name of bad) {
    await assert.rejects(() => lib.save(name, "return 1"), hasCode("invalid_name"), `save should reject ${JSON.stringify(name)}`);
  }
  await assert.rejects(() => lib.get("../x"), hasCode("invalid_name"));
  await assert.rejects(() => lib.remove("../x"), hasCode("invalid_name"));
  await assert.rejects(() => lib.run("../x"), hasCode("invalid_name"));
  assert.equal(await lib.list().then((l) => l.length), 0, "nothing was created by rejected names");

  // valid edge names (case preserved, dots inside ok, non-reserved prefix ok)
  for (const name of ["a", "A_b-c.1", "x".repeat(64), "script.lua", "CONSOLE"]) {
    const r = await lib.save(name, "return 1");
    assert.equal(r.name, name);
  }
  const names = (await lib.list()).map((s) => s.name);
  assert.ok(names.includes("CONSOLE"));
  assert.ok(names.includes("script.lua"));
  // nothing escaped the store dir
  assert.deepEqual((await readdir(dir)).sort(), ["index.json", "scripts"]);
  // script files are always stored as scripts/<name>.lua (so "script.lua" -> script.lua.lua)
  assert.deepEqual((await readdir(path.join(dir, "scripts"))).sort(), ["A_b-c.1.lua", "CONSOLE.lua", "a.lua", "script.lua.lua", `${"x".repeat(64)}.lua`]);

  // size cap: 256 KiB (UTF-8 bytes)
  const tooBig = "x".repeat(MAX_SOURCE_BYTES + 1);
  await assert.rejects(() => lib.save("big", tooBig), hasCode("too_large"));
  const exact = await lib.save("exact", "y".repeat(MAX_SOURCE_BYTES));
  assert.equal(exact.size, MAX_SOURCE_BYTES);
  assert.equal(await lib.get("big"), null);

  // non-string source / bad options
  await assert.rejects(() => lib.save("nonstring", 123 as unknown as string), hasCode("invalid_source"));
  await assert.rejects(() => lib.save("nullsrc", null as unknown as string), hasCode("invalid_source"));
  await assert.rejects(() => lib.save("opt", "return 1", { autoRun: "yes" as unknown as boolean }), hasCode("invalid_arg"));
});

// ===========================================================================
// ScriptLibrary: run / broadcast
// ===========================================================================

test("library: run targeted forwards execute job with clientKey and preserves errors", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = makeFakeBridge();
  const lib = new ScriptLibrary({ bridge: fake.bridge, storeDir: dir, env: {} });
  const saved = await lib.save("greet", "return 'hi'");

  // targeted with clientKey + timeoutMs
  fake.state.singleHandler = async (_kind, payload, opts) => ({
    ok: true,
    value: { echo: (payload as { code: string }).code, opts },
    logs: ["l1"],
  });
  const r1 = await lib.run("greet", { clientKey: "Solara#1", timeoutMs: 1234 });
  assert.equal(fake.state.calls.length, 1);
  const c1 = fake.state.calls[0];
  assert.equal(c1.mode, "single");
  assert.equal(c1.kind, "execute");
  assert.deepEqual(c1.payload, { code: "return 'hi'" });
  assert.deepEqual(c1.opts, { clientKey: "Solara#1", timeoutMs: 1234 });
  assert.equal(r1.ok, true);
  assert.equal(r1.broadcast, false);
  assert.equal(r1.clientKey, "Solara#1");
  assert.equal(r1.hash, saved.hash);
  assert.equal(r1.name, "greet");
  assert.deepEqual(r1.value, { echo: "return 'hi'", opts: { clientKey: "Solara#1", timeoutMs: 1234 } });
  assert.deepEqual(r1.logs, ["l1"]);
  assert.equal(r1.results.length, 1);
  assert.equal(r1.results[0].ok, true);
  assert.equal(r1.results[0].clientKey, "Solara#1");
  assert.ok(typeof r1.durationMs === "number" && r1.durationMs >= 0);

  // without clientKey/timeoutMs: empty opts object (bridge picks active client)
  fake.state.singleHandler = async () => ({ ok: true, value: 7 });
  const r2 = await lib.run("greet");
  assert.deepEqual(fake.state.calls[1].opts, {});
  assert.equal(r2.ok, true);
  assert.equal(r2.clientKey, null);
  assert.equal(r2.value, 7);

  // job resolving ok:false is returned, not thrown
  fake.state.singleHandler = async () => ({ ok: false, error: "boom in luau" });
  const r3 = await lib.run("greet", { clientKey: "Solara#1" });
  assert.equal(r3.ok, false);
  assert.equal(r3.error, "boom in luau");
  assert.equal(r3.results[0].error, "boom in luau");
  assert.equal(r3.results[0].ok, false);

  // ClientRouteError-shaped rejection: code preserved verbatim
  fake.state.singleHandler = async () => {
    const e = new Error("client_offline: session gone") as Error & { code?: string };
    e.code = "client_offline";
    throw e;
  };
  const r4 = await lib.run("greet", { clientKey: "Ghost#1" });
  assert.equal(r4.ok, false);
  assert.equal(r4.code, "client_offline");
  assert.equal(r4.results[0].code, "client_offline");
  assert.equal(r4.results[0].clientKey, "Ghost#1");
  assert.match(r4.error ?? "", /client_offline/);

  // invalid options and unknown script are typed local errors
  await assert.rejects(() => lib.run("greet", { broadcast: true, clientKey: "Solara#1" }), hasCode("invalid_arg"));
  await assert.rejects(() => lib.run("greet", { timeoutMs: 0 }), hasCode("invalid_arg"));
  await assert.rejects(() => lib.run("greet", { clientKey: "" }), hasCode("invalid_arg"));
  await assert.rejects(() => lib.run("does-not-exist"), hasCode("not_found"));
});

test("library: broadcast uses submitJobMulti and returns per-target results/errors", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = makeFakeBridge();
  const lib = new ScriptLibrary({ bridge: fake.bridge, storeDir: dir, env: {} });
  await lib.save("greet", "return 'hi'");

  fake.state.multiHandler = async () => [
    { key: "Solara#1", ok: true, result: { ok: true, value: "one", logs: ["a"] } },
    { key: "Solara#2", ok: false, result: { ok: false, error: "lua error: attempt to index nil" }, error: "lua error: attempt to index nil" },
    { key: "Solara#3", ok: false, error: "client_offline: expired", code: "client_offline" },
  ];
  const rb = await lib.run("greet", { broadcast: true, timeoutMs: 555 });
  assert.equal(fake.state.calls.length, 1);
  const call = fake.state.calls[0];
  assert.equal(call.mode, "multi", "broadcast must go through submitJobMulti, not submitJob");
  assert.equal(call.kind, "execute");
  assert.deepEqual(call.payload, { code: "return 'hi'" });
  assert.deepEqual(call.opts, { timeoutMs: 555 });

  assert.equal(rb.broadcast, true);
  assert.equal(rb.ok, false, "ok = every target ok");
  assert.equal(rb.clientKey, null);
  assert.deepEqual(rb.results.map((r) => r.clientKey), ["Solara#1", "Solara#2", "Solara#3"]);
  assert.equal(rb.results[0].ok, true);
  assert.equal(rb.results[0].value, "one");
  assert.deepEqual(rb.results[0].logs, ["a"]);
  assert.equal(rb.results[1].ok, false);
  assert.equal(rb.results[1].error, "lua error: attempt to index nil");
  assert.equal(rb.results[2].ok, false);
  assert.equal(rb.results[2].code, "client_offline");
  assert.match(rb.results[2].error ?? "", /client_offline/);
  assert.equal(rb.results[2].value, undefined);

  // clientKey "*" is equivalent to broadcast:true
  fake.state.multiHandler = async () => [
    { key: "Solara#1", ok: true, result: { ok: true, value: 1 } },
    { key: "Solara#2", ok: true, result: { ok: true, value: 2 } },
  ];
  const rbStar = await lib.run("greet", { clientKey: "*" });
  assert.equal(rbStar.broadcast, true);
  assert.equal(rbStar.ok, true);
  assert.deepEqual(rbStar.results.map((r) => r.value), [1, 2]);
  assert.deepEqual(fake.state.calls[1].opts, {}, "no timeoutMs forwarded when omitted");

  // zero connected clients: empty results; every([]) => ok true
  fake.state.multiHandler = async () => [];
  const rbEmpty = await lib.run("greet", { broadcast: true });
  assert.deepEqual(rbEmpty.results, []);
  assert.equal(rbEmpty.ok, true);
  assert.equal(rbEmpty.broadcast, true);

  // bridge without submitJobMulti -> typed broadcast_unsupported
  const noMulti = new ScriptLibrary({
    bridge: { submitJob: async () => ({ ok: true }) },
    storeDir: dir,
    env: {},
  });
  await noMulti.save("greet", "return 'hi'");
  await assert.rejects(() => noMulti.run("greet", { broadcast: true }), hasCode("broadcast_unsupported"));
});

// ===========================================================================
// ScriptLibrary: autoexec
// ===========================================================================

test("library: autoexec env gate off (default) queues nothing and reports skipped", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = makeFakeBridge();
  const lib = new ScriptLibrary({ bridge: fake.bridge, storeDir: dir, env: {} });
  await lib.save("auto", "return 'auto'", { autoRun: true });
  assert.equal(lib.autoexecEnabled, false);
  assert.equal((await lib.get("auto"))?.autoRun, true, "autoRun is still recorded/listed");

  const scan = await lib.onClientScan("Solara#1");
  assert.deepEqual(scan, { clientKey: "Solara#1", jobs: [], delivered: 0, skipped: "autorun_disabled" });

  const run = await lib.runAutoexecFor("Solara#1");
  assert.deepEqual(run, { clientKey: "Solara#1", results: [], skipped: "autorun_disabled" });
  assert.equal(fake.state.calls.length, 0, "gate off must never call the bridge");

  // only the exact value "1" opens the gate
  for (const v of ["true", "0", "yes", "", undefined]) {
    const env: Record<string, string | undefined> = { [AUTORUN_ENV]: v };
    const other = new ScriptLibrary({ bridge: fake.bridge, storeDir: dir, env });
    assert.equal(other.autoexecEnabled, false, `env ${JSON.stringify(v)} must not enable autoexec`);
  }
});

test("library: autoexec env on drains only autoRun scripts once per hash/client, re-arms on hash change and reconnect", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = makeFakeBridge();
  let now = 1_000_000;
  const lib = new ScriptLibrary({
    bridge: fake.bridge,
    storeDir: dir,
    env: { [AUTORUN_ENV]: "1" },
    now: () => now,
  });
  assert.equal(lib.autoexecEnabled, true);
  await lib.save("b-auto", "return 'b'", { autoRun: true });
  await lib.save("a-auto", "return 'a'", { autoRun: true });
  await lib.save("manual", "return 'm'", { autoRun: false });
  await lib.save("c-auto", "return 'c'", { autoRun: true });

  const s1 = await lib.onClientScan("Solara#1");
  assert.equal(s1.skipped, undefined);
  assert.deepEqual(s1.jobs, [
    { name: "a-auto", code: "return 'a'" },
    { name: "b-auto", code: "return 'b'" },
    { name: "c-auto", code: "return 'c'" },
  ]);
  assert.equal(s1.delivered, 3);
  assert.deepEqual(Object.keys(s1.jobs[0]).sort(), ["code", "name"], "jobs are {name, code} only");
  assert.equal(fake.state.calls.length, 0, "onClientScan queues; it does not execute");

  // repeat scan for same client: nothing redelivered
  const s2 = await lib.onClientScan("Solara#1");
  assert.deepEqual(s2.jobs, []);
  assert.equal(s2.delivered, 0);

  // a different client gets all autoRun scripts
  const sOther = await lib.onClientScan("Solara#2");
  assert.deepEqual(sOther.jobs.map((j) => j.name), ["a-auto", "b-auto", "c-auto"]);

  // hash change re-arms that script for every client
  await lib.save("a-auto", "return 'a v2'", { autoRun: true });
  const s3 = await lib.onClientScan("Solara#1");
  assert.deepEqual(s3.jobs, [{ name: "a-auto", code: "return 'a v2'" }]);

  // reconnect after >= 60s absence re-arms all autoRun scripts for that client
  now += RECONNECT_REARM_MS;
  const s4 = await lib.onClientScan("Solara#1");
  assert.deepEqual(s4.jobs.map((j) => j.name), ["a-auto", "b-auto", "c-auto"]);
  assert.equal(s4.jobs[0].code, "return 'a v2'");

  // shorter gap does not re-arm
  now += RECONNECT_REARM_MS - 1;
  const s5 = await lib.onClientScan("Solara#1");
  assert.deepEqual(s5.jobs, []);

  // manual (autoRun:false) never appears
  assert.equal([...s1.jobs, ...s3.jobs, ...s4.jobs].some((j) => j.name === "manual"), false);

  // clientKey validation
  await assert.rejects(() => lib.onClientScan(""), hasCode("invalid_arg"));
  await assert.rejects(() => lib.onClientScan("*"), hasCode("invalid_arg"));
});

test("library: runAutoexecFor executes drained jobs targeted at the client and settles failures", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = makeFakeBridge();
  const lib = new ScriptLibrary({
    bridge: fake.bridge,
    storeDir: dir,
    env: { [AUTORUN_ENV]: "1" },
    now: () => 5000,
  });
  await lib.save("one", "return 1", { autoRun: true });
  await lib.save("two", "return 2", { autoRun: true });
  await lib.save("manual", "return 0");

  fake.state.singleHandler = async (_kind, payload, _opts) => {
    const code = (payload as { code: string }).code;
    if (code === "return 2") {
      const e = new Error("client_offline: gone") as Error & { code?: string };
      e.code = "client_offline";
      throw e;
    }
    return { ok: true, value: code, logs: ["ran"] };
  };

  const res = await lib.runAutoexecFor("Solara#9", { timeoutMs: 900 });
  assert.equal(fake.state.calls.length, 2, "only autoRun scripts executed");
  for (const call of fake.state.calls) {
    assert.equal(call.mode, "single");
    assert.equal(call.kind, "execute");
    assert.deepEqual(call.opts, { clientKey: "Solara#9", timeoutMs: 900 });
  }
  assert.equal(res.clientKey, "Solara#9");
  assert.equal(res.skipped, undefined);
  assert.deepEqual(res.results.map((r) => r.name), ["one", "two"]);
  assert.equal(res.results[0].ok, true);
  assert.equal(res.results[0].value, "return 1");
  assert.deepEqual(res.results[0].logs, ["ran"]);
  assert.equal(res.results[1].ok, false);
  assert.equal(res.results[1].code, "client_offline");
  assert.match(res.results[1].error ?? "", /client_offline/);
  // payload was the saved source
  assert.deepEqual(fake.state.calls.map((c) => c.payload), [{ code: "return 1" }, { code: "return 2" }]);

  // drained: rerun does nothing and makes no bridge calls
  const before = fake.state.calls.length;
  const res2 = await lib.runAutoexecFor("Solara#9");
  assert.deepEqual(res2.results, []);
  assert.equal(res2.skipped, undefined);
  assert.equal(fake.state.calls.length, before);

  // validation
  await assert.rejects(() => lib.runAutoexecFor(""), hasCode("invalid_arg"));
  await assert.rejects(() => lib.runAutoexecFor("Solara#1", { timeoutMs: -1 }), hasCode("invalid_arg"));
});

// ===========================================================================
// ScriptLibrary: corrupt-store recovery
// ===========================================================================

test("library: corrupt index.json is detected, starts empty with typed warning, and is repaired by save", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = makeFakeBridge();
  const fixedNow = (): number => Date.parse("2026-01-01T00:00:00.000Z");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "index.json"), "{ not json !!", "utf8");

  const lib = new ScriptLibrary({ bridge: fake.bridge, storeDir: dir, env: {}, now: fixedNow });
  assert.deepEqual(await lib.list(), [], "corrupt index -> empty library, no throw");
  assert.equal(lib.warnings.length, 1);
  assert.equal(lib.warnings[0].code, "corrupt_index");
  assert.match(lib.warnings[0].message, /not valid JSON/);

  // save repairs the store
  await lib.save("fresh", "return 0");
  const repaired = new ScriptLibrary({ bridge: fake.bridge, storeDir: dir, env: {}, now: fixedNow });
  assert.deepEqual(await repaired.list(), [
    { name: "fresh", size: 8, autoRun: false, updatedAt: "2026-01-01T00:00:00.000Z" },
  ]);
  assert.deepEqual(repaired.warnings, []);

  // wrong shape -> corrupt_index
  await writeFile(path.join(dir, "index.json"), JSON.stringify({ version: 1, scripts: "nope" }), "utf8");
  const shapeLib = new ScriptLibrary({ bridge: fake.bridge, storeDir: dir, env: {} });
  assert.deepEqual(await shapeLib.list(), []);
  assert.equal(shapeLib.warnings[0].code, "corrupt_index");

  // unsupported version -> corrupt_index
  await writeFile(path.join(dir, "index.json"), JSON.stringify({ version: 99, scripts: [] }), "utf8");
  const verLib = new ScriptLibrary({ bridge: fake.bridge, storeDir: dir, env: {} });
  assert.deepEqual(await verLib.list(), []);
  assert.equal(verLib.warnings[0].code, "corrupt_index");
});

test("library: missing script file, tampered file and malformed index entries are skipped with typed warnings", async (t) => {
  const dir = await tempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = makeFakeBridge();
  const seed = new ScriptLibrary({ bridge: fake.bridge, storeDir: dir, env: {} });
  await seed.save("ok-one", "return 1");
  await seed.save("missing-one", "return 2");
  await seed.save("tampered", "return 3");

  // damage the store behind the library's back
  await rm(path.join(dir, "scripts", "missing-one.lua"));
  await writeFile(path.join(dir, "scripts", "tampered.lua"), "return 666", "utf8");
  const idxPath = path.join(dir, "index.json");
  const idx = JSON.parse(await readFile(idxPath, "utf8")) as { version: number; scripts: unknown[] };
  idx.scripts.push({ name: "../escape", autoRun: false, updatedAt: "x", hash: "0".repeat(64), size: 1 });
  idx.scripts.push({ name: "badmeta", autoRun: "yes", updatedAt: "x", hash: "nothex", size: 1 });
  idx.scripts.push({ name: "not-an-object" });
  await writeFile(idxPath, JSON.stringify(idx), "utf8");

  const lib = new ScriptLibrary({ bridge: fake.bridge, storeDir: dir, env: {} });
  assert.deepEqual((await lib.list()).map((s) => s.name), ["ok-one"], "only the healthy entry survives");
  const codes = lib.warnings.map((w) => w.code).sort();
  assert.deepEqual(codes, ["hash_mismatch", "invalid_entry", "invalid_entry", "invalid_entry", "missing_script"]);
  assert.ok(lib.warnings.some((w) => w.code === "missing_script" && w.entry === "missing-one"));
  assert.ok(lib.warnings.some((w) => w.code === "hash_mismatch" && w.entry === "tampered"));
  assert.ok(lib.warnings.some((w) => w.code === "invalid_entry" && w.entry === "../escape"));

  const okOne = await lib.get("ok-one");
  assert.ok(okOne);
  assert.equal(okOne.source, "return 1");
  assert.equal(await lib.get("tampered"), null, "tampered source is never served");
  assert.equal(await lib.get("missing-one"), null);

  // re-saving the tampered name heals it; next load drops the bad entries
  await lib.save("tampered", "return 3b");
  const healed = new ScriptLibrary({ bridge: fake.bridge, storeDir: dir, env: {} });
  assert.deepEqual((await healed.list()).map((s) => s.name), ["ok-one", "tampered"]);
  assert.deepEqual(healed.warnings, []);
  const re = await healed.get("tampered");
  assert.ok(re);
  assert.equal(re.source, "return 3b");
});
