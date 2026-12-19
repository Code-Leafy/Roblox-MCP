// Tests for GameProfileStore.prune (src/analyze/profile.ts): count cap, age
// cap with injected nowFn, combined caps, corrupt files tolerated, non-profile
// files untouched, constructor opts applied on ingest, default prune policy
// (50 profiles / 90 days), and preserved existing API.
// Run: npm run build && node --experimental-strip-types --test test/profile-prune.test.ts
// Erasable TS only for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  GameProfileStore,
  ProfileError,
  DEFAULT_PRUNE_MAX_PROFILES,
  DEFAULT_PRUNE_MAX_AGE_MS,
} from "../dist/analyze/profile.js";
import type { GameProfileStoreOptions } from "../dist/analyze/profile.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const nowFn = (): number => NOW;
const isoAgo = (ms: number): string => new Date(NOW - ms).toISOString();

async function tmpStore(opts: Omit<GameProfileStoreOptions, "dir"> = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "roblox-profile-prune-"));
  const dir = path.join(root, "profiles");
  return { root, dir, store: new GameProfileStore({ dir, ...opts }) };
}

/** Write a valid profile file straight to disk with a chosen updatedAt. */
async function writeProfile(dir: string, placeId: string, updatedAt: string): Promise<void> {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(dir, { recursive: true });
  const profile = {
    schemaVersion: 1,
    placeId,
    updatedAt,
    meta: {},
    inventories: {
      scripts: [],
      remotes: [`${placeId}-remote`],
      urls: [],
      services: [],
      tags: [],
      gui: [],
      modules: [],
      constants: { strings: [], numbers: [] },
    },
    truncated: false,
    truncatedKinds: [],
  };
  await writeFile(path.join(dir, `${placeId}.json`), JSON.stringify(profile), "utf8");
}

async function profileFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((f) => f.endsWith(".json") && /^[A-Za-z0-9_-]+\.json$/.test(f)).sort();
  } catch {
    return [];
  }
}

// ===========================================================================
// Basics
// ===========================================================================

test("defaults are exported and constructor option is exposed", async () => {
  assert.equal(DEFAULT_PRUNE_MAX_PROFILES, 50);
  assert.equal(DEFAULT_PRUNE_MAX_AGE_MS, 90 * DAY);
  const { store } = await tmpStore();
  assert.equal(store.maxProfiles, 1000); // existing default preserved
  assert.equal(store.maxAgeMs, DEFAULT_PRUNE_MAX_AGE_MS);
  const custom = await tmpStore({ maxProfiles: 7, maxAgeMs: 5 * DAY });
  assert.equal(custom.store.maxProfiles, 7);
  assert.equal(custom.store.maxAgeMs, 5 * DAY);
});

test("prune on a missing directory returns empty result", async () => {
  const { dir, store } = await tmpStore();
  const res = await store.prune({ nowFn });
  assert.deepEqual(res, { removed: [], kept: 0 });
  assert.equal(path.basename(dir), "profiles");
});

// ===========================================================================
// Count cap
// ===========================================================================

test("prune by count removes oldest updatedAt first, removed sorted, kept counted", async () => {
  const { dir, store } = await tmpStore();
  await writeProfile(dir, "p1", isoAgo(5 * DAY));
  await writeProfile(dir, "p2", isoAgo(4 * DAY));
  await writeProfile(dir, "p3", isoAgo(3 * DAY));
  await writeProfile(dir, "p4", isoAgo(2 * DAY));
  await writeProfile(dir, "p5", isoAgo(1 * DAY));
  const res = await store.prune({ maxProfiles: 2, maxAgeMs: 0, nowFn });
  assert.deepEqual(res.removed, ["p1", "p2", "p3"]); // sorted ascending
  assert.equal(res.kept, 2);
  assert.deepEqual(await profileFiles(dir), ["p4.json", "p5.json"]);
});

test("count cap keeps the newest; a profile at the cap boundary is untouched", async () => {
  const { dir, store } = await tmpStore();
  await writeProfile(dir, "old", isoAgo(10 * DAY));
  await writeProfile(dir, "mid", isoAgo(5 * DAY));
  await writeProfile(dir, "new", isoAgo(1 * DAY));
  const res = await store.prune({ maxProfiles: 3, maxAgeMs: 0, nowFn });
  assert.deepEqual(res, { removed: [], kept: 3 });
  const res2 = await store.prune({ maxProfiles: 1, maxAgeMs: 0, nowFn });
  assert.deepEqual(res2.removed, ["mid", "old"]);
  assert.equal(res2.kept, 1);
  assert.deepEqual(await profileFiles(dir), ["new.json"]);
});

test("prune({}) applies its own defaults: 50 profiles / 90 days", async () => {
  const { dir, store } = await tmpStore();
  // 55 fresh profiles -> default count cap 50 removes the 5 oldest.
  const base = NOW - 60 * DAY;
  for (let i = 0; i < 55; i += 1) {
    const t = new Date(base + i * 1000).toISOString();
    await writeProfile(dir, `r${String(i).padStart(2, "0")}`, t);
  }
  const res = await store.prune({ nowFn });
  assert.equal(res.removed.length, 5);
  assert.deepEqual(res.removed, ["r00", "r01", "r02", "r03", "r04"]);
  assert.equal(res.kept, 50);
  const files = await profileFiles(dir);
  assert.equal(files.length, 50);
  assert.equal(files.includes("r50.json"), true);
  assert.equal(files.includes("r00.json"), false);
});

// ===========================================================================
// Age cap
// ===========================================================================

test("prune by age removes profiles older than maxAgeMs", async () => {
  const { dir, store } = await tmpStore();
  await writeProfile(dir, "ancient", isoAgo(200 * DAY));
  await writeProfile(dir, "old", isoAgo(91 * DAY));
  await writeProfile(dir, "fresh", isoAgo(1 * DAY));
  const res = await store.prune({ nowFn }); // default maxAgeMs = 90d
  assert.deepEqual(res.removed, ["ancient", "old"]);
  assert.equal(res.kept, 1);
  assert.deepEqual(await profileFiles(dir), ["fresh.json"]);
});

test("age boundary is strict: exactly maxAgeMs old is kept, +1ms is removed", async () => {
  const { dir, store } = await tmpStore();
  await writeProfile(dir, "edge", new Date(NOW - 90 * DAY).toISOString());
  await writeProfile(dir, "over", new Date(NOW - 90 * DAY - 1).toISOString());
  const res = await store.prune({ nowFn });
  assert.deepEqual(res.removed, ["over"]);
  assert.deepEqual(await profileFiles(dir), ["edge.json"]);
});

test("maxAgeMs 0 disables age eviction", async () => {
  const { dir, store } = await tmpStore();
  await writeProfile(dir, "ancient", isoAgo(3650 * DAY));
  const res = await store.prune({ maxAgeMs: 0, maxProfiles: 50, nowFn });
  assert.deepEqual(res, { removed: [], kept: 1 });
  // negative / non-numeric options are rejected
  await assert.rejects(() => store.prune({ maxAgeMs: -1, nowFn }), ProfileError);
  await assert.rejects(() => store.prune({ maxProfiles: -5, nowFn }), ProfileError);
  await assert.rejects(() => store.prune({ nowFn: "now" as unknown as () => number }), ProfileError);
  await assert.rejects(() => store.prune({ nowFn: () => Number.NaN }), ProfileError);
  await assert.rejects(() => store.prune(null as unknown as object), ProfileError);
});

// ===========================================================================
// Combined caps + corrupt tolerance
// ===========================================================================

test("age eviction runs before count eviction", async () => {
  const { dir, store } = await tmpStore();
  await writeProfile(dir, "expired1", isoAgo(120 * DAY));
  await writeProfile(dir, "expired2", isoAgo(100 * DAY));
  await writeProfile(dir, "b", isoAgo(3 * DAY));
  await writeProfile(dir, "c", isoAgo(2 * DAY));
  await writeProfile(dir, "d", isoAgo(1 * DAY));
  // age removes the two expired; 3 survivors with cap 1 -> keep only "d".
  const res = await store.prune({ maxProfiles: 1, maxAgeMs: 90 * DAY, nowFn });
  assert.deepEqual(res.removed, ["b", "c", "expired1", "expired2"]);
  assert.equal(res.kept, 1);
  assert.deepEqual(await profileFiles(dir), ["d.json"]);
});

test("corrupt profiles are tolerated: kept by age, evicted first by count", async () => {
  const { dir, store } = await tmpStore();
  await writeProfile(dir, "good1", isoAgo(2 * DAY));
  await writeProfile(dir, "good2", isoAgo(1 * DAY));
  await writeProfile(dir, "good3", isoAgo(3 * DAY));
  await writeFile(path.join(dir, "broken.json"), "this is not json {{{", "utf8");
  await writeFile(path.join(dir, "wrongshape.json"), JSON.stringify({ schemaVersion: 99 }), "utf8");

  // Age-only prune: unknown age never expires, and nothing throws.
  const ageOnly = await store.prune({ maxAgeMs: 90 * DAY, maxProfiles: 50, nowFn });
  assert.deepEqual(ageOnly, { removed: [], kept: 5 });

  // Count cap 3: the two unparseable files sort as oldest and go first.
  const counted = await store.prune({ maxProfiles: 3, maxAgeMs: 0, nowFn });
  assert.deepEqual(counted.removed, ["broken", "wrongshape"]);
  assert.equal(counted.kept, 3);
  assert.deepEqual(await profileFiles(dir), ["good1.json", "good2.json", "good3.json"]);
  // The quiet prune reads did not spam lastErrors.
  assert.deepEqual(store.lastErrors, []);
  // Store still fully usable afterwards.
  const p = await store.ingest("good4", { discovery: { remotes: ["Fresh"] } });
  assert.deepEqual(p.inventories.remotes, ["Fresh"]);
});

test("non-profile files in the directory are never removed", async () => {
  const { dir, store } = await tmpStore();
  await writeProfile(dir, "p1", isoAgo(400 * DAY));
  await writeFile(path.join(dir, "README.txt"), "keep me", "utf8");
  await writeFile(path.join(dir, "notes.json.bak-1"), "{}", "utf8");
  await writeFile(path.join(dir, "bad name.json"), "{}", "utf8");
  await writeFile(path.join(dir, "p1.json.tmp"), "partial", "utf8");
  const res = await store.prune({ maxProfiles: 0, maxAgeMs: 0 });
  assert.deepEqual(res.removed, ["p1"]);
  assert.equal(res.kept, 0);
  const files = (await readdir(dir)).sort();
  assert.deepEqual(files, ["README.txt", "bad name.json", "notes.json.bak-1", "p1.json.tmp"].sort());
});

// ===========================================================================
// Constructor options applied on ingest
// ===========================================================================

test("constructor maxProfiles is applied on every ingest", async () => {
  const { dir, store } = await tmpStore({ maxProfiles: 2 });
  await store.ingest("a1", { discovery: { remotes: ["a1-r"] } });
  await store.ingest("a2", { discovery: { remotes: ["a2-r"] } });
  await store.ingest("a3", { discovery: { remotes: ["a3-r"] } });
  // Same-millisecond updatedAt ties are broken by file name: a1 and a2 go first.
  const files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  assert.equal(files.length, 2);
  assert.equal(files.includes("a3.json"), true);
});

test("constructor maxAgeMs is applied on ingest; fresh profiles survive", async () => {
  const { dir, store } = await tmpStore({ maxAgeMs: 90 * DAY });
  await writeProfile(dir, "stale", isoAgo(200 * DAY));
  const fresh = await store.ingest("fresh1", { discovery: { remotes: ["X"] } });
  const files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
  assert.deepEqual(files, ["fresh1.json"]);
  const raw = JSON.parse(await readFile(path.join(dir, "fresh1.json"), "utf8")) as { placeId: string };
  assert.equal(raw.placeId, "fresh1");
  assert.deepEqual(fresh.inventories.remotes, ["X"]);
});

test("prune racing ingest of same place never loses the fresh profile", async () => {
  // Regression: prune selected removals from a read snapshot, then unlinked
  // without re-checking — a concurrent ingest rewrite (fresh updatedAt) could
  // be deleted after selection. Removal now re-checks raw bytes inside the
  // per-place queue. Any interleaving must leave the ingested profile intact.
  for (let round = 0; round < 5; round++) {
    const { store } = await tmpStore({ maxProfiles: 1000, maxAgeMs: 0 });
    await writeProfile(store.dir, "race1", isoAgo(200 * DAY));
    const prunePromise = store.prune({ maxAgeMs: 90 * DAY, maxProfiles: 50, nowFn });
    const ingestPromise = store.ingest("race1", { discovery: { remotes: ["FreshRemote"] } });
    const [pruneRes, ingested] = await Promise.all([prunePromise, ingestPromise]);
    assert.ok(ingested.inventories.remotes.includes("FreshRemote"), "ingest result carries fresh data (old inventories may merge in, by design)");
    const after = await store.get("race1");
    assert.ok(after, `round ${round}: fresh profile must survive concurrent prune (prune removed=${pruneRes.removed.join(",")})`);
    assert.ok(after.inventories.remotes.includes("FreshRemote"), `round ${round}: ingested data retained`);
    // Sequential prune after ingest: fresh profile (updatedAt=now) is not age-expired at the fake NOW? Real now may differ from fake NOW; use real clock prune with age cap 0 / count cap high instead.
    const seq = await store.prune({ maxAgeMs: 0, maxProfiles: 50 });
    assert.deepEqual(seq.removed, []);
    assert.ok(await store.get("race1"));
  }
});

test("existing store API is preserved alongside prune", async () => {
  const { store } = await tmpStore({ maxProfiles: 10 });
  await store.ingest("111", { discovery: { remotes: ["BuyItem"], tags: ["shop"] } });
  await store.ingest("222", { discovery: { remotes: ["SellItem"] } });
  assert.equal((await store.get("111"))?.placeId, "111");
  assert.deepEqual((await store.list()).map((s) => s.placeId), ["111", "222"]);
  assert.equal((await store.search("buy")).length, 1);
  const d = await store.diff("111", "222");
  assert.deepEqual(d.added["remotes"], ["SellItem"]);
  const res = await store.prune({ maxProfiles: 10, nowFn });
  assert.deepEqual(res, { removed: [], kept: 2 });
});
