// Tests for the additive TF-IDF semantic search on ScriptCorpus
// (src/multi/corpus.ts searchSemantic + corpusTokenize). The substring
// search() path is asserted unchanged here too.
// Run: npm run build && node --experimental-strip-types --test test/corpus-semantic.test.ts
// Imports from dist/ (built output) so NodeNext ".js" imports inside src resolve.
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { ScriptCorpus, CorpusError, corpusTokenize } from "../dist/multi/corpus.js";

function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "rblx-corpus-semantic-"));
}

const SHOP_PATH = "ReplicatedStorage/Modules/Shop";
const COMBAT_PATH = "ReplicatedStorage/Modules/Combat";
const OBF_PATH = "ReplicatedStorage/Obfuscated/Steal";

const SHOP_SRC = [
  "local ShopService = {}",
  "function ShopService:BuyItem(player, itemId)",
  "  local price = 250",
  "  if player.Gold >= price then",
  "    player.Gold = player.Gold - price",
  "  end",
  "end",
  "return ShopService",
].join("\n");

const COMBAT_SRC = [
  "local Combat = {}",
  "function Combat:ApplyDamage(target, amount)",
  "  local health = target.Health",
  "  target.Health = health - amount",
  "end",
  "return Combat",
].join("\n");

// Obfuscated: meaningless local names, real signal only inside string literals.
const OBF_SRC = [
  "local l_0 = 'FireServer'",
  "local l_1 = 'RemoteEvent'",
  "local l_2 = 'BuyItem'",
  "l_0(l_1, l_2, 999)",
].join("\n");

async function seed(root: string): Promise<ScriptCorpus> {
  const corpus = new ScriptCorpus({ rootDir: root });
  await corpus.put("place-1", SHOP_PATH, SHOP_SRC);
  await corpus.put("place-1", COMBAT_PATH, COMBAT_SRC);
  await corpus.put("place-1", OBF_PATH, OBF_SRC);
  return corpus;
}

test("semantic: tokenizer splits camelCase/snake_case and keeps string contents", () => {
  assert.deepEqual(corpusTokenize("FireServer"), ["fire", "server"]);
  assert.deepEqual(corpusTokenize("Buy_Item"), ["buy", "item"]);
  assert.deepEqual(corpusTokenize("local l_0 = 'FireServer'"), ["fire", "server"]);
  assert.deepEqual(corpusTokenize("the and local function end"), []);
  assert.deepEqual(corpusTokenize(""), []);
});

test("semantic: shop query ranks shop script first with matchedTerms", async () => {
  const root = await tempDir();
  try {
    const corpus = await seed(root);
    const hits = await corpus.searchSemantic("buy item price gold");
    assert.ok(hits.length >= 2, "matches more than one document");
    assert.equal(hits[0]?.path, SHOP_PATH);
    assert.deepEqual(hits[0]?.matchedTerms, ["buy", "item", "price", "gold"]);
    assert.ok((hits[0]?.score ?? 0) > (hits[1]?.score ?? 0), "top hit scores strictly higher");
    // Same hit shape as search(), plus the additive fields.
    const top = hits[0];
    assert.equal(top?.placeId, "place-1");
    assert.equal(top?.kind, "source");
    assert.equal(typeof top?.line, "number");
    assert.ok((top?.line ?? 0) >= 1);
    assert.ok(typeof top?.snippet === "string" && top.snippet.length > 0);
    assert.ok((top?.snippet.length ?? 0) <= 200);
    assert.equal(typeof top?.matches, "number");
    assert.ok((top?.matches ?? 0) >= 1);
    assert.equal(typeof top?.score, "number");
    // Combat has none of the query terms.
    assert.ok(!hits.some((h) => h.path === COMBAT_PATH));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("semantic: obfuscated script matches on string-literal identifiers", async () => {
  const root = await tempDir();
  try {
    const corpus = await seed(root);
    const hits = await corpus.searchSemantic("fire server remote");
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.path, OBF_PATH);
    assert.deepEqual(hits[0]?.matchedTerms, ["fire", "server", "remote"]);
    assert.ok(hits[0]?.snippet.includes("FireServer"));
    assert.equal(hits[0]?.line, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("semantic: empty/whitespace query throws, missing terms and empty corpus return []", async () => {
  const root = await tempDir();
  try {
    const corpus = await seed(root);
    await assert.rejects(
      corpus.searchSemantic(""),
      (e: unknown) => e instanceof CorpusError && e.code === "invalid_arg",
    );
    await assert.rejects(
      corpus.searchSemantic("   \t\n"),
      (e: unknown) => e instanceof CorpusError && e.code === "invalid_arg",
    );
    assert.deepEqual(await corpus.searchSemantic("zzzznotpresent"), []);
    assert.deepEqual(await corpus.searchSemantic("the and local"), []);

    const emptyRoot = await tempDir();
    try {
      const empty = new ScriptCorpus({ rootDir: emptyRoot });
      assert.deepEqual(await empty.searchSemantic("buy item"), []);
    } finally {
      await rm(emptyRoot, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("semantic: limit is respected and clamped, placeId filters scoring set", async () => {
  const root = await tempDir();
  try {
    const corpus = await seed(root);
    await corpus.put("place-2", "ReplicatedStorage/OtherShop", "buy item price gold\n");

    const all = await corpus.searchSemantic("buy item price gold");
    assert.ok(all.length >= 3);

    const limited = await corpus.searchSemantic("buy item price gold", { limit: 1 });
    assert.equal(limited.length, 1);
    assert.equal(limited[0]?.path, SHOP_PATH);

    // limit 0 clamps up to 1; huge limits clamp down without throwing.
    assert.equal((await corpus.searchSemantic("buy item price gold", { limit: 0 })).length, 1);
    assert.ok((await corpus.searchSemantic("buy item price gold", { limit: 5000 })).length <= 100);

    const place2 = await corpus.searchSemantic("buy item price gold", { placeId: "place-2" });
    assert.equal(place2.length, 1);
    assert.equal(place2[0]?.placeId, "place-2");
    assert.equal(place2[0]?.path, "ReplicatedStorage/OtherShop");

    await assert.rejects(
      corpus.searchSemantic("buy", { limit: -1 }),
      (e: unknown) => e instanceof CorpusError && e.code === "invalid_arg",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("semantic: cached index is invalidated by put()", async () => {
  const root = await tempDir();
  try {
    const corpus = await seed(root);
    const before = await corpus.searchSemantic("buy item price gold");
    assert.ok(!before.some((h) => h.path === "Workspace/NewShop"));

    await corpus.put("place-1", "Workspace/NewShop", "buy item price gold price gold gold\n");
    const after = await corpus.searchSemantic("buy item price gold");
    assert.ok(after.some((h) => h.path === "Workspace/NewShop"), "new entry is indexed after put");
    // Replacing an entry also refreshes its tokens.
    await corpus.put("place-1", "Workspace/NewShop", "unrelated damage health\n");
    const replaced = await corpus.searchSemantic("buy item price gold");
    assert.ok(!replaced.some((h) => h.path === "Workspace/NewShop"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("semantic: substring search() behavior is unchanged", async () => {
  const root = await tempDir();
  try {
    const corpus = await seed(root);
    const hits = await corpus.search({ query: "BuyItem" });
    assert.deepEqual(
      hits.map((h) => `${h.path}:${h.line}:${h.matches}`),
      [`${SHOP_PATH}:2:1`, `${OBF_PATH}:3:1`],
    );
    // Hit shape has no additive semantic fields.
    assert.deepEqual(Object.keys(hits[0] ?? {}).sort(), [
      "kind",
      "line",
      "matches",
      "path",
      "placeId",
      "snippet",
    ]);
    // Empty query still yields [] (not an error) on the substring path.
    assert.deepEqual(await corpus.search({ query: "" }), []);
    // Case-sensitive and limit paths unchanged.
    const cs = await corpus.search({ query: "BuyItem", caseSensitive: true });
    assert.equal(cs.length, 2);
    const one = await corpus.search({ query: "buy", limit: 1 });
    assert.equal(one.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
