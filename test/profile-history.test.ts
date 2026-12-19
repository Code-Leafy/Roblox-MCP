// Tests for profile version history + diffHistory in src/analyze/profile.ts:
// append-on-change, identical ingests append nothing, hash (sha256 of stable
// inventories), cap eviction, persistence across stores, diff count deltas,
// string-level added/removed, corrupt-history tolerance, maxHistory 0.
// Run: npm.cmd run build && node --experimental-strip-types --test test/profile-history.test.ts
// Erasable TS only for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  GameProfileStore,
  ProfileError,
  DEFAULT_MAX_HISTORY,
  HISTORY_SNAPSHOT_CAP,
  HISTORY_DIFF_CAP,
} from "../dist/analyze/profile.js";
import type { GameProfileStoreOptions } from "../dist/analyze/profile.js";

async function tmpStore(opts: Omit<GameProfileStoreOptions, "dir"> = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "roblox-profile-history-"));
  const dir = path.join(root, "profiles");
  return { root, dir, store: new GameProfileStore({ dir, ...opts }) };
}

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

function baseInventories() {
  return {
    scripts: [] as string[],
    remotes: [] as string[],
    urls: [] as string[],
    services: [] as string[],
    tags: [] as string[],
    gui: [] as string[],
    modules: [] as string[],
    constants: { strings: [] as string[], numbers: [] as number[] },
  };
}

async function writeRawProfile(dir: string, placeId: string, extra: Record<string, unknown> = {}): Promise<void> {
  await mkdir(dir, { recursive: true });
  const profile = {
    schemaVersion: 1,
    placeId,
    updatedAt: "2026-01-01T00:00:00.000Z",
    meta: {},
    inventories: { ...baseInventories(), remotes: ["RAW"] },
    truncated: false,
    truncatedKinds: [],
    ...extra,
  };
  await writeFile(path.join(dir, `${placeId}.json`), JSON.stringify(profile), "utf8");
}

// ---------------------------------------------------------------------------
// Append-on-change + hashing
// ---------------------------------------------------------------------------

test("history: changing ingest appends entry with counts summary + sha256 hash; identical ingest appends nothing", async () => {
  const { store } = await tmpStore();
  const p1 = await store.ingest("100", { discovery: { remotes: ["A"], scripts: ["S1"] } });
  assert.equal(p1.schemaVersion, 1);
  assert.equal(p1.history?.length, 1);
  const h1 = p1.history![0]!;
  assert.equal(h1.at, p1.updatedAt);
  assert.equal(h1.summary["remotes"], 1);
  assert.equal(h1.summary["scripts"], 1);
  assert.equal(h1.summary["urls"], 0);
  assert.equal(h1.summary["constants.strings"], 0);
  assert.equal(h1.summary["constants.numbers"], 0);
  assert.equal(h1.summary["constants"], 0);
  assert.equal(h1.summary["total"], 2);
  assert.match(h1.hash, /^[0-9a-f]{64}$/);

  // listHistory exposes {at, summary, hash} only (no snapshot payload).
  const listed = await store.listHistory("100");
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0], { at: h1.at, summary: h1.summary, hash: h1.hash });
  assert.equal("values" in listed[0]!, false);
  listed[0]!.summary["remotes"] = 999;
  assert.equal((await store.listHistory("100"))[0]!.summary["remotes"], 1); // copy

  // Identical re-ingest (same merged inventories) is NOT a new version.
  const p2 = await store.ingest("100", { discovery: { remotes: ["A"], scripts: ["S1"] } });
  assert.equal(p2.history?.length, 1);
  assert.equal(p2.history![0]!.hash, h1.hash);
  assert.equal((await store.listHistory("100")).length, 1);

  // A real change appends a second entry; the old one stays untouched.
  const p3 = await store.ingest("100", { discovery: { remotes: ["B"] } });
  assert.equal(p3.history?.length, 2);
  assert.equal(p3.history![0]!.hash, h1.hash);
  assert.equal(p3.history![0]!.summary["remotes"], 1);
  assert.notEqual(p3.history![1]!.hash, h1.hash);
  assert.equal(p3.history![1]!.summary["remotes"], 2);
  assert.deepEqual(p3.inventories.remotes, ["A", "B"]);

  // History is persisted in the same profile file.
  const raw = JSON.parse(await readFile(path.join(store.dir, "100.json"), "utf8")) as { history?: unknown[] };
  assert.equal(raw.history?.length, 2);
});

test("history: hash is sha256 over stable-stringified (sorted-key) inventories", async () => {
  const { store } = await tmpStore();
  const p = await store.ingest("hashcheck", { discovery: { remotes: ["A"] } });
  const expected = sha256(
    '{"constants":{"numbers":[],"strings":[]},"gui":[],"modules":[],"remotes":["A"],"scripts":[],"services":[],"tags":[],"urls":[]}',
  );
  assert.equal(p.history![0]!.hash, expected);
  // Deterministic across a fresh store reading the same file.
  const again = new GameProfileStore({ dir: store.dir });
  assert.equal((await again.listHistory("hashcheck"))[0]!.hash, expected);
});

test("history: slow-changing numbers and constants appear in the summary counts", async () => {
  const { store } = await tmpStore();
  const p = await store.ingest("counts", {
    discovery: { remotes: ["R"], constants: { strings: ["s1", "s2"], numbers: [1, 2, 3] } },
  });
  const s = p.history![0]!.summary;
  assert.equal(s["constants.strings"], 2);
  assert.equal(s["constants.numbers"], 3);
  assert.equal(s["constants"], 5);
  assert.equal(s["total"], 6);
});

test("history: capped at maxHistory (oldest dropped), persisted across store instances", async () => {
  const { store, dir } = await tmpStore({ maxHistory: 3 });
  for (let i = 1; i <= 5; i += 1) {
    await store.ingest("cap", { discovery: { remotes: [`R${i}`] } });
  }
  const hist = await store.listHistory("cap");
  assert.equal(hist.length, 3);
  assert.deepEqual(hist.map((h) => h.summary["remotes"]), [3, 4, 5]); // R1/R2 versions evicted
  assert.equal(new Set(hist.map((h) => h.hash)).size, 3);

  const reopened = new GameProfileStore({ dir, maxHistory: 3 });
  assert.deepEqual(await reopened.listHistory("cap"), hist);

  // Default cap is 20: 25 changing ingests keep the last 20.
  const { store: s2 } = await tmpStore();
  for (let i = 1; i <= 25; i += 1) await s2.ingest("dflt", { discovery: { remotes: [`V${i}`] } });
  const h2 = await s2.listHistory("dflt");
  assert.equal(DEFAULT_MAX_HISTORY, 20);
  assert.equal(h2.length, 20);
  assert.deepEqual(h2.map((h) => h.summary["remotes"]), Array.from({ length: 20 }, (_, i) => 6 + i));
});

test("history: maxHistory 0 disables recording; unknown place has empty history", async () => {
  const { store } = await tmpStore({ maxHistory: 0 });
  const p = await store.ingest("off", { discovery: { remotes: ["A"] } });
  assert.deepEqual(p.history, []);
  assert.deepEqual(await store.listHistory("off"), []);
  const d = await store.diffHistory("off");
  assert.equal(d.from, null);
  assert.equal(d.to, null);
  assert.equal(d.changed, false);
  assert.deepEqual(d.added["remotes"], []);
  assert.deepEqual(await store.listHistory("missing"), []);
  const dm = await store.diffHistory("missing");
  assert.equal(dm.from, null);
  assert.equal(dm.hashChanged, false);
  assert.deepEqual(dm.counts["remotes"], { from: 0, to: 0, delta: 0 });
});

test("history: pre-existing profile without a history field gets a first entry on next ingest", async () => {
  const { store, dir } = await tmpStore();
  await writeRawProfile(dir, "legacy");
  const before = await store.get("legacy");
  assert.equal(before?.inventories.remotes[0], "RAW");
  assert.deepEqual(before?.history, []);
  assert.equal(store.lastErrors.length, 0);

  const p = await store.ingest("legacy", { discovery: { remotes: ["NEXT"] } });
  assert.equal(p.history?.length, 1);
  assert.equal(p.history![0]!.summary["remotes"], 2);
  assert.deepEqual(p.inventories.remotes, ["NEXT", "RAW"]);
});

// ---------------------------------------------------------------------------
// diffHistory
// ---------------------------------------------------------------------------

test("diffHistory: default compares previous -> newest with count deltas and string added/removed", async () => {
  const { store } = await tmpStore();
  await store.ingest("p1", {
    discovery: { remotes: ["A"], constants: { strings: ["x"], numbers: [1, 2] } },
  });
  await store.ingest("p1", {
    discovery: { remotes: ["B", "C"], constants: { strings: ["y"], numbers: [3] } },
  });

  const d = await store.diffHistory("p1");
  assert.equal(d.placeId, "p1");
  assert.equal(d.from?.index, 0);
  assert.equal(d.to?.index, 1);
  assert.equal(d.changed, true);
  assert.equal(d.hashChanged, true);
  assert.equal(d.detailAvailable, true);
  assert.equal(d.from!.hash !== d.to!.hash, true);

  assert.deepEqual(d.counts["remotes"], { from: 1, to: 3, delta: 2 });
  assert.deepEqual(d.counts["constants.strings"], { from: 1, to: 2, delta: 1 });
  assert.deepEqual(d.counts["constants.numbers"], { from: 2, to: 3, delta: 1 });
  assert.deepEqual(d.counts["constants"], { from: 3, to: 5, delta: 2 });
  assert.deepEqual(d.counts["urls"], { from: 0, to: 0, delta: 0 });

  assert.deepEqual(d.added["remotes"], ["B", "C"]);
  assert.deepEqual(d.removed["remotes"], []); // merges never remove
  assert.deepEqual(d.added["constants.strings"], ["y"]);
  assert.deepEqual(d.added["constants.numbers"], ["3"]); // numbers stringified
  assert.deepEqual(d.removed["constants.numbers"], []);
  assert.equal(d.truncated["remotes"], false);

  // Reverse direction: same two entries, swapped -> deltas flip, added/removed swap.
  const rev = await store.diffHistory("p1", 1, 0);
  assert.equal(rev.from?.index, 1);
  assert.equal(rev.to?.index, 0);
  assert.deepEqual(rev.counts["remotes"], { from: 3, to: 1, delta: -2 });
  assert.deepEqual(rev.added["remotes"], []);
  assert.deepEqual(rev.removed["remotes"], ["B", "C"]);
  assert.equal(rev.changed, true);

  // Same index -> nothing changed.
  const same = await store.diffHistory("p1", 1, 1);
  assert.equal(same.changed, false);
  assert.equal(same.hashChanged, false);
  assert.deepEqual(same.added["remotes"], []);
  assert.deepEqual(same.counts["remotes"], { from: 3, to: 3, delta: 0 });
});

test("diffHistory: single entry compares it to itself (unchanged)", async () => {
  const { store } = await tmpStore();
  await store.ingest("solo", { discovery: { remotes: ["A"] } });
  const d = await store.diffHistory("solo");
  assert.equal(d.from?.index, 0);
  assert.equal(d.to?.index, 0);
  assert.equal(d.changed, false);
  assert.equal(d.hashChanged, false);
  assert.equal(d.counts["remotes"]?.delta, 0);
  assert.deepEqual(d.added["remotes"], []);
});

test("diffHistory: string-level removed sets work when snapshots differ both ways (hand-written history)", async () => {
  const { store, dir } = await tmpStore();
  await writeRawProfile(dir, "manual", {
    history: [
      {
        at: "2026-01-01T00:00:00.000Z",
        hash: "h1",
        summary: { remotes: 2, scripts: 1 },
        values: { remotes: ["A", "B"], scripts: ["S"] },
      },
      {
        at: "2026-01-02T00:00:00.000Z",
        hash: "h2",
        summary: { remotes: 2, scripts: 2 },
        values: { remotes: ["B", "C"], scripts: ["S", "S2"] },
      },
    ],
  });
  const d = await store.diffHistory("manual");
  assert.equal(d.detailAvailable, true);
  assert.equal(d.changed, true);
  assert.deepEqual(d.added["remotes"], ["C"]);
  assert.deepEqual(d.removed["remotes"], ["A"]);
  assert.deepEqual(d.counts["remotes"], { from: 2, to: 2, delta: 0 });
  assert.deepEqual(d.added["scripts"], ["S2"]);
  assert.deepEqual(d.removed["scripts"], []);
  assert.deepEqual(d.counts["scripts"], { from: 1, to: 2, delta: 1 });
});

test("diffHistory: values missing on an entry disables detail (empty added/removed) while counts still work", async () => {
  const { store, dir } = await tmpStore();
  await writeRawProfile(dir, "nodetail", {
    history: [
      { at: "2026-01-01T00:00:00.000Z", hash: "h1", summary: { remotes: 1 } },
      { at: "2026-01-02T00:00:00.000Z", hash: "h2", summary: { remotes: 4 } },
    ],
  });
  const d = await store.diffHistory("nodetail");
  assert.equal(d.detailAvailable, false);
  assert.equal(d.changed, true);
  assert.deepEqual(d.counts["remotes"], { from: 1, to: 4, delta: 3 });
  assert.deepEqual(d.added["remotes"], []);
  assert.deepEqual(d.removed["remotes"], []);
});

test("diffHistory: out-of-range or non-integer indexes throw ProfileError invalid-input", async () => {
  const { store } = await tmpStore();
  await store.ingest("oob", { discovery: { remotes: ["A"] } });
  await store.ingest("oob", { discovery: { remotes: ["B"] } });
  // diffHistory is async: the error surfaces as a rejection.
  await assert.rejects(() => store.diffHistory("oob", -1), (e: unknown) => e instanceof ProfileError && (e as ProfileError).code === "invalid-input");
  await assert.rejects(() => store.diffHistory("oob", 0, 2), (e: unknown) => e instanceof ProfileError && (e as ProfileError).code === "invalid-input");
  await assert.rejects(() => store.diffHistory("oob", 0.5, 1), (e: unknown) => e instanceof ProfileError && (e as ProfileError).code === "invalid-input");
  await assert.rejects(() => store.diffHistory("oob", 0, Number.NaN), (e: unknown) => e instanceof ProfileError && (e as ProfileError).code === "invalid-input");
});

test("diffHistory: added list is capped at HISTORY_DIFF_CAP with truncated flag; snapshot capped at HISTORY_SNAPSHOT_CAP", async () => {
  const { store } = await tmpStore();
  await store.ingest("big", { discovery: { remotes: ["base"] } });
  const many = Array.from({ length: 150 }, (_, i) => `r${String(i).padStart(3, "0")}`);
  const p = await store.ingest("big", { discovery: { remotes: many } });
  assert.equal(p.inventories.remotes.length, 151);
  assert.equal(HISTORY_DIFF_CAP, 100);
  assert.ok(HISTORY_SNAPSHOT_CAP > HISTORY_DIFF_CAP); // snapshot must exceed diff cap for capping to be reachable
  const d = await store.diffHistory("big");
  assert.equal(d.added["remotes"]?.length, HISTORY_DIFF_CAP);
  assert.equal(d.truncated["remotes"], true);
  assert.deepEqual(d.counts["remotes"], { from: 1, to: 151, delta: 150 });
  assert.deepEqual(d.added["remotes"], many.slice(0, HISTORY_DIFF_CAP)); // sorted, first 100 of the added set
  assert.equal(d.truncated["scripts"], false);
});

// ---------------------------------------------------------------------------
// Corrupt history tolerance
// ---------------------------------------------------------------------------

test("history: corrupt history entries are dropped without failing the profile or losing inventories", async () => {
  const { store, dir } = await tmpStore();
  await writeRawProfile(dir, "corrupt", {
    history: [
      { at: "2026-01-01T00:00:00.000Z", hash: "h1", summary: { remotes: 1 } },
      "not-an-object",
      null,
      { at: "", hash: "h-bad", summary: { remotes: 2 } }, // empty at -> dropped
      { at: "2026-01-02T00:00:00.000Z", hash: "", summary: { remotes: 2 } }, // empty hash -> dropped
      { at: "2026-01-03T00:00:00.000Z", hash: "h3", summary: "nope" }, // summary not object -> dropped
      { at: "2026-01-04T00:00:00.000Z", hash: "h4", summary: { remotes: "bad", scripts: 2 }, values: { remotes: ["X", 5], scripts: "bad" } },
    ],
  });
  const p = await store.get("corrupt");
  assert.ok(p !== null);
  assert.deepEqual(p!.inventories.remotes, ["RAW"]); // inventories untouched
  assert.equal(store.lastErrors.length, 0); // corrupt history is not a profile error
  const hist = await store.listHistory("corrupt");
  assert.equal(hist.length, 2);
  assert.deepEqual(hist[0], { at: "2026-01-01T00:00:00.000Z", hash: "h1", summary: { remotes: 1 } });
  // Non-numeric summary values dropped; only string values kept in the snapshot.
  assert.deepEqual(hist[1]!.summary, { scripts: 2 });

  // Diff over the sanitized history still works (detail only where both entries have snapshots).
  const d = await store.diffHistory("corrupt");
  assert.equal(d.from?.index, 0);
  assert.equal(d.to?.index, 1);
  assert.equal(d.changed, true);
  assert.deepEqual(d.counts["remotes"], { from: 1, to: 0, delta: -1 });
  assert.deepEqual(d.counts["scripts"], { from: 0, to: 2, delta: 2 });
  assert.equal(d.detailAvailable, false);

  // Ingest on top of a corrupt-history file still succeeds and appends normally.
  const p2 = await store.ingest("corrupt", { discovery: { remotes: ["NEXT"] } });
  assert.equal(p2.history?.length, 3);
  assert.deepEqual(p2.history![0]!.hash, "h1");
  assert.equal(p2.inventories.remotes.includes("NEXT"), true);
  assert.equal(store.lastErrors.length, 0);
});

test("history: non-array history garbage and malformed values are tolerated", async () => {
  const { store, dir } = await tmpStore();
  await writeRawProfile(dir, "garbage", { history: "totally not an array" });
  const p = await store.get("garbage");
  assert.equal(p?.inventories.remotes[0], "RAW");
  assert.deepEqual(p?.history, []);
  assert.deepEqual(await store.listHistory("garbage"), []);

  await writeRawProfile(dir, "garbage2", {
    history: [
      {
        at: "2026-01-01T00:00:00.000Z",
        hash: "h1",
        summary: { remotes: 2 },
        values: { remotes: ["X", 5, null, "Y"], scripts: "bad" },
      },
    ],
  });
  const d = await store.diffHistory("garbage2", 0, 0);
  assert.equal(d.changed, false);
  assert.equal(d.detailAvailable, true); // values object present on both (same entry)
  assert.deepEqual(d.added["remotes"], []); // sanitized snapshot ["X","Y"] diffed against itself
});

test("history: diffHistory indexes refer to the retained (capped) window after eviction", async () => {
  const { store } = await tmpStore({ maxHistory: 2 });
  await store.ingest("win", { discovery: { remotes: ["A"] } });
  await store.ingest("win", { discovery: { remotes: ["B"] } });
  await store.ingest("win", { discovery: { remotes: ["C"] } });
  const hist = await store.listHistory("win");
  assert.equal(hist.length, 2);
  assert.deepEqual(hist.map((h) => h.summary["remotes"]), [2, 3]);
  const d = await store.diffHistory("win");
  assert.equal(d.from?.index, 0);
  assert.equal(d.to?.index, 1);
  assert.deepEqual(d.added["remotes"], ["C"]);
  await assert.rejects(() => store.diffHistory("win", 0, 2), (e: unknown) => e instanceof ProfileError);
});
