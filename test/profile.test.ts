// GameProfileStore tests: merge/dedupe, persistence, query/search/diff,
// corrupt recovery, concurrent ingest, traversal rejection, caps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GameProfileStore, ProfileError } from "../dist/analyze/profile.js";

async function tmpStore(opts?: { maxEntriesPerKind?: number; maxProfiles?: number }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "roblox-profile-"));
  const dir = path.join(root, "profiles");
  return { root, dir, store: new GameProfileStore({ dir, ...opts }) };
}

const fakeSource = {
  strings: [{ value: "hello" }, { value: "ShopRemote" }, { value: "hello" }],
  urls: [{ value: "https://example.com/api" }],
  remoteNames: [{ value: "BuyItem" }, { value: "ShopRemote" }],
  numbers: [{ raw: "42", value: 42 }, { raw: "7", value: 7 }],
  requires: [{ target: "ShopModule" }, { target: 123 }],
};

const fakeBytecode = {
  strings: ["world", "hello"],
  protos: [
    { constants: { strings: ["protoStr", 9], numbers: [42, 3.5] } },
    { name: "MainProto", constants: { strings: [], numbers: [] } },
  ],
};

const fakeDiscovery = {
  remotes: ["BuyItem", { name: "SellItem" }, { path: "ReplicatedStorage/TradeRemote" }],
  scripts: [{ name: "ClientMain", path: "StarterPlayer/ClientMain" }],
  services: ["ReplicatedStorage", { name: "HttpService" }],
  tags: ["shop", "shop"],
  gui: [{ name: "ShopGui" }],
  modules: [{ path: "ReplicatedStorage/ShopModule" }, "UtilModule"],
};

test("ingest merges source+bytecode+discovery, deduped and sorted", async () => {
  const { store } = await tmpStore();
  const p = await store.ingest("12345", {
    sourceAnalysis: fakeSource, bytecode: fakeBytecode, discovery: fakeDiscovery,
    meta: { placeName: "Shop Game", universeId: 999 },
  });
  assert.equal(p.schemaVersion, 1);
  assert.equal(p.placeId, "12345");
  assert.equal(p.inventories.remotes.includes("BuyItem"), true);
  assert.equal(p.inventories.remotes.includes("SellItem"), true);
  assert.equal(p.inventories.remotes.includes("ReplicatedStorage/TradeRemote"), true);
  assert.equal(p.inventories.remotes.includes("ShopRemote"), true);
  assert.deepEqual(p.inventories.urls, ["https://example.com/api"]);
  assert.deepEqual(p.inventories.services, ["HttpService", "ReplicatedStorage"]);
  assert.deepEqual(p.inventories.tags, ["shop"]);
  assert.deepEqual(p.inventories.gui, ["ShopGui"]);
  assert.equal(p.inventories.modules.includes("ShopModule"), true);
  assert.equal(p.inventories.modules.includes("UtilModule"), true);
  assert.equal(p.inventories.modules.includes("ReplicatedStorage/ShopModule"), true);
  assert.equal(p.inventories.scripts.includes("123"), true); // numeric require id
  assert.equal(p.inventories.scripts.includes("MainProto"), true);
  assert.equal(p.inventories.scripts.includes("ClientMain"), true);
  // constants merged across source + bytecode
  assert.equal(p.inventories.constants.strings.includes("hello"), true);
  assert.equal(p.inventories.constants.strings.includes("world"), true);
  assert.equal(p.inventories.constants.strings.includes("protoStr"), true);
  assert.deepEqual(p.inventories.constants.numbers, [3.5, 7, 42]);
  // dedupe + sorted
  assert.equal(new Set(p.inventories.remotes).size, p.inventories.remotes.length);
  const sorted = [...p.inventories.remotes].sort();
  assert.deepEqual(p.inventories.remotes, sorted);
  assert.equal(p.meta.placeName, "Shop Game");
  assert.equal(p.meta.universeId, 999);
  assert.equal(p.truncated, false);
});

test("second ingest merges, never duplicates", async () => {
  const { store } = await tmpStore();
  await store.ingest(777, { discovery: { remotes: ["A", "B"] } });
  const p2 = await store.ingest(777, { discovery: { remotes: ["B", "C"] }, meta: { placeName: "Now Named" } });
  assert.deepEqual(p2.inventories.remotes, ["A", "B", "C"]);
  assert.equal(p2.meta.placeName, "Now Named");
  const got = await store.get(777);
  assert.deepEqual(got?.inventories.remotes, ["A", "B", "C"]);
});

test("get/list/search/diff", async () => {
  const { store } = await tmpStore();
  await store.ingest("111", { discovery: { remotes: ["BuyItem", "SellItem"], tags: ["shop"] } });
  await store.ingest("222", { discovery: { remotes: ["BuyItem", "TradeItem"], tags: ["shop", "quest"] } });

  assert.equal(await store.get("missing"), null);

  const list = await store.list();
  assert.deepEqual(list.map((s) => s.placeId), ["111", "222"]);
  assert.equal(list[0]?.counts["remotes"], 2);
  assert.equal(list[1]?.counts["tags"], 2);

  const hits = await store.search("buy");
  assert.equal(hits.length, 2);
  assert.ok(hits.every((h) => h.kind === "remotes"));
  assert.ok(hits[0]!.score >= hits[1]!.score);

  const tagHits = await store.search("SHOP", { kinds: ["tags"] });
  assert.equal(tagHits.length, 2);
  assert.ok(tagHits.every((h) => h.kind === "tags"));

  const none = await store.search("buy", { kinds: ["gui"] });
  assert.deepEqual(none, []);

  const exact = await store.search("buyitem", { limit: 10 });
  assert.ok((exact[0]?.score ?? 0) >= 50);

  const d = await store.diff("111", "222");
  assert.deepEqual(d.added["remotes"], ["TradeItem"]);
  assert.deepEqual(d.removed["remotes"], ["SellItem"]);
  assert.deepEqual(d.added["tags"], ["quest"]);
  assert.deepEqual(d.removed["tags"], []);
  assert.equal(d.common, 2); // BuyItem + shop tag
});

test("corrupt profile file: get=null, list excludes, no throw", async () => {
  const { store, dir } = await tmpStore();
  await store.ingest("good1", { discovery: { remotes: ["Ok"] } });
  await store.ingest("bad1", { discovery: { remotes: ["Nope"] } });
  await writeFile(path.join(dir, "bad1.json"), "this is not json{{{", "utf8");
  assert.equal(await store.get("bad1"), null);
  const list = await store.list();
  assert.deepEqual(list.map((s) => s.placeId), ["good1"]);
  assert.ok(store.lastErrors.length >= 1);
  // ingest over corrupt file recovers with fresh content
  const p = await store.ingest("bad1", { discovery: { remotes: ["Fresh"] } });
  assert.deepEqual(p.inventories.remotes, ["Fresh"]);
});

test("concurrent ingest x10 same placeId: valid final JSON, all values present", async () => {
  const { store, dir } = await tmpStore();
  await Promise.all(
    Array.from({ length: 10 }, (_, i) => store.ingest("conc1", { discovery: { remotes: [`Remote${i}`] } })),
  );
  const raw = await readFile(path.join(dir, "conc1.json"), "utf8");
  const parsed = JSON.parse(raw) as { placeId: string; inventories: { remotes: string[] } };
  assert.equal(parsed.placeId, "conc1");
  assert.equal(parsed.inventories.remotes.length, 10);
  for (let i = 0; i < 10; i++) assert.ok(parsed.inventories.remotes.includes(`Remote${i}`));
  const got = await store.get("conc1");
  assert.equal(got?.inventories.remotes.length, 10);
});

test("traversal placeId rejected", async () => {
  const { store } = await tmpStore();
  await assert.rejects(() => store.ingest("../evil", { discovery: { remotes: ["X"] } }), ProfileError);
  await assert.rejects(() => store.ingest("a/b", {}), ProfileError);
  await assert.rejects(() => store.ingest("", {}), ProfileError);
  await assert.rejects(() => store.get("../evil"), ProfileError);
  assert.deepEqual(await store.list(), []);
});

test("invalid ingest input throws ProfileError", async () => {
  const { store } = await tmpStore();
  await assert.rejects(() => store.ingest("ok1", null as unknown as object), ProfileError);
  await assert.rejects(
    () => store.ingest("ok1", { meta: { universeId: "nope" as unknown as number } }),
    ProfileError,
  );
});

test("caps truncation flag set and entries capped per kind", async () => {
  const { store } = await tmpStore({ maxEntriesPerKind: 2 });
  const p = await store.ingest("cap1", {
    discovery: { remotes: ["r1", "r2", "r3", "r4"], tags: ["t1"] },
    sourceAnalysis: { strings: [{ value: "s1" }, { value: "s2" }, { value: "s3" }] },
  });
  assert.equal(p.inventories.remotes.length, 2);
  assert.equal(p.inventories.constants.strings.length, 2);
  assert.equal(p.truncated, true);
  assert.ok(p.truncatedKinds.includes("remotes"));
  assert.ok(p.truncatedKinds.includes("constants.strings"));
  const got = await store.get("cap1");
  assert.equal(got?.truncated, true);
});
