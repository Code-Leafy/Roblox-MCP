// Tests for the additive constant search on ScriptCorpus (src/multi/corpus.ts
// searchConstants + extractCorpusConstants). The substring search() and TF-IDF
// searchSemantic() paths are spot-checked unchanged here too.
// Run: npm run build && node --experimental-strip-types --test test/corpus-constants.test.ts
// Imports from dist/ (built output) so NodeNext ".js" imports inside src resolve.
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  ScriptCorpus,
  CorpusError,
  BYTECODE_DISASM_HEADER,
  extractCorpusConstants,
} from "../dist/multi/corpus.js";

function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "rblx-corpus-constants-"));
}

const SHOP_PATH = "ReplicatedStorage/Modules/Shop";
const COMBAT_PATH = "ReplicatedStorage/Modules/Combat";
const OBF_PATH = "ReplicatedStorage/Obfuscated/Steal";

const SHOP_SRC = [
  "local ShopService = {}",
  'local REMOTE = "BuyItem"',
  "local LABEL = 'BuyItem'",
  'local PRICE = "250"',
  "local VERSION = `BuyItem-v2`",
  "function ShopService:BuyItem(player, itemId)",
  "  return REMOTE, LABEL, PRICE, VERSION",
  "end",
  "return ShopService",
].join("\n");

const COMBAT_SRC = [
  "local Combat = {}",
  'local ACTION = "ApplyDamage"',
  'local STAT = "Health"',
  "function Combat:ApplyDamage(target, amount)",
  "  return ACTION, STAT, amount",
  "end",
  "return Combat",
].join("\n");

// Obfuscated: meaningless local names; real signal only inside string literals.
const OBF_SRC = [
  "local l_0 = 'Clicked'",
  'local l_1 = "FireServer"',
  "l_0(l_1, 999)",
].join("\n");

async function seed(root: string): Promise<ScriptCorpus> {
  const corpus = new ScriptCorpus({ rootDir: root });
  await corpus.put("place-1", SHOP_PATH, SHOP_SRC);
  await corpus.put("place-1", COMBAT_PATH, COMBAT_SRC);
  await corpus.put("place-1", OBF_PATH, OBF_SRC);
  return corpus;
}

test("constants: literal extraction dedups, decodes escapes, enforces min length", () => {
  const found = extractCorpusConstants([
    'local a = "BuyItem"',
    "local b = 'BuyItem'", // dedup
    "local c = `RemoteEvent`",
    'local d = "x"', // below min length
    'local e = "a\\"b"', // escaped quote must not end the literal early
    "local f = 'line\\nnext'",
  ].join("\n"));
  assert.deepEqual(found, ["BuyItem", "RemoteEvent", 'a"b', "line\nnext"]);
  assert.deepEqual(extractCorpusConstants(""), []);
  const many = Array.from({ length: 700 }, (_, i) => `local v${i} = "K${i}"`).join("\n");
  assert.equal(extractCorpusConstants(many).length, 500);
});

test("constants: BuyItem query finds shop with stored matchedConstants", async () => {
  const root = await tempDir();
  try {
    const corpus = await seed(root);
    const hits = await corpus.searchConstants("BuyItem");
    assert.equal(hits.length, 1);
    const top = hits[0];
    assert.equal(top?.placeId, "place-1");
    assert.equal(top?.path, SHOP_PATH);
    assert.equal(top?.kind, "source");
    assert.deepEqual(top?.matchedConstants, ["BuyItem", "BuyItem-v2"]);
    assert.equal(top?.score, 2);
    assert.equal(typeof top?.line, "number");
    assert.ok((top?.line ?? 0) >= 1);
    assert.ok(typeof top?.snippet === "string" && top.snippet.length > 0);
    assert.ok((top?.snippet.length ?? 0) <= 200);
    assert.ok((top?.matches ?? 0) >= 1);
    assert.deepEqual(Object.keys(top ?? {}).sort(), [
      "kind", "line", "matchedConstants", "matches", "path", "placeId", "score", "snippet",
    ]);
    assert.ok(!hits.some((h) => h.path === COMBAT_PATH));
    assert.ok(!hits.some((h) => h.path === OBF_PATH));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("constants: case-insensitive fallback reports constants in stored form", async () => {
  const root = await tempDir();
  try {
    const corpus = await seed(root);
    const hits = await corpus.searchConstants("buyitem");
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.path, SHOP_PATH);
    assert.deepEqual(hits[0]?.matchedConstants, ["BuyItem", "BuyItem-v2"]);
    assert.ok(hits[0]?.snippet.includes("BuyItem"));

    const clicked = await corpus.searchConstants("clicked");
    assert.equal(clicked.length, 1);
    assert.equal(clicked[0]?.path, OBF_PATH);
    assert.deepEqual(clicked[0]?.matchedConstants, ["Clicked"]);

    assert.deepEqual(await corpus.searchConstants("zzzznotpresent"), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("constants: ranking by matched constant count then path, limit clamps 1..100", async () => {
  const root = await tempDir();
  try {
    const corpus = await seed(root);
    await corpus.put("place-1", "Workspace/Extra", '"BuyItem"\n');
    const all = await corpus.searchConstants("BuyItem");
    assert.equal(all.length, 2);
    assert.equal(all[0]?.score, 2);
    assert.equal(all[0]?.path, SHOP_PATH);
    assert.equal(all[1]?.score, 1);
    assert.equal(all[1]?.path, "Workspace/Extra");

    assert.equal((await corpus.searchConstants("BuyItem", { limit: 1 })).length, 1);
    assert.equal((await corpus.searchConstants("BuyItem", { limit: 0 })).length, 1);
    assert.ok((await corpus.searchConstants("BuyItem", { limit: 5000 })).length <= 100);
    await assert.rejects(
      corpus.searchConstants("BuyItem", { limit: -1 }),
      (e: unknown) => e instanceof CorpusError && e.code === "invalid_arg",
    );

    const place2 = await corpus.searchConstants("BuyItem", { placeId: "place-2" });
    assert.deepEqual(place2, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("constants: empty query throws, no entries returns [], cache invalidated by put", async () => {
  const root = await tempDir();
  try {
    const corpus = await seed(root);
    for (const bad of ["", "  \t\n"]) {
      await assert.rejects(
        corpus.searchConstants(bad),
        (e: unknown) => e instanceof CorpusError && e.code === "invalid_arg",
      );
    }
    await assert.rejects(
      corpus.searchConstants("x", { placeId: "../bad" }),
      (e: unknown) => e instanceof CorpusError && e.code === "invalid_arg",
    );

    assert.deepEqual(await corpus.searchConstants("NewConst"), []);
    await corpus.put("place-1", "Workspace/NewConst", 'local x = "NewConst"\n');
    const after = await corpus.searchConstants("NewConst");
    assert.equal(after.length, 1);
    assert.deepEqual(after[0]?.matchedConstants, ["NewConst"]);
    await corpus.put("place-1", "Workspace/NewConst", 'local x = "ReplacedValue"\n');
    assert.deepEqual(await corpus.searchConstants("NewConst"), []);

    const emptyRoot = await tempDir();
    try {
      const empty = new ScriptCorpus({ rootDir: emptyRoot });
      assert.deepEqual(await empty.searchConstants("anything"), []);
    } finally {
      await rm(emptyRoot, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("constants: bytecode-disasm fallback text constants are searchable", async () => {
  const root = await tempDir();
  try {
    const corpus = await seed(root);
    const fallback = [
      BYTECODE_DISASM_HEADER,
      "-- version=5 protos=1 strings=2 constants=2 truncated=false",
      '-- 0: LOADK 0 0 ; "RemoteKey"',
      '-- 1: GETTABLEKS 1 2 0 ; "Clicked"',
    ].join("\n");
    await corpus.put("place-1", "Workspace/Fallback", fallback);
    const hits = await corpus.searchConstants("RemoteKey");
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.path, "Workspace/Fallback");
    assert.equal(hits[0]?.kind, "bytecode-disasm");
    assert.deepEqual(hits[0]?.matchedConstants, ["RemoteKey"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("constants: existing search() and searchSemantic() behavior unchanged", async () => {
  const root = await tempDir();
  try {
    const corpus = await seed(root);
    const substrings = await corpus.search({ query: "BuyItem" });
    assert.ok(substrings.length >= 3);
    assert.ok(substrings.every((h) => h.path === SHOP_PATH));
    assert.deepEqual(Object.keys(substrings[0] ?? {}).sort(), [
      "kind", "line", "matches", "path", "placeId", "snippet",
    ]);
    assert.deepEqual(await corpus.search({ query: "" }), []);

    const semantic = await corpus.searchSemantic("buy item price");
    assert.equal(semantic[0]?.path, SHOP_PATH);
    assert.ok((semantic[0]?.score ?? 0) > 0);
    assert.ok(Array.isArray(semantic[0]?.matchedTerms));
    await assert.rejects(
      corpus.searchSemantic(""),
      (e: unknown) => e instanceof CorpusError && e.code === "invalid_arg",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
