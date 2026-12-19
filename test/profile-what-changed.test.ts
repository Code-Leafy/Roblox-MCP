// Tests for GameProfileStore.whatChanged in src/analyze/profile.ts (from dist).
// Run: npm.cmd run build && node --experimental-strip-types --test test/profile-what-changed.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GameProfileStore } from "../dist/analyze/profile.js";

async function tmpStore() {
  const root = await mkdtemp(path.join(os.tmpdir(), "roblox-what-changed-"));
  const dir = path.join(root, "profiles");
  return { root, dir, store: new GameProfileStore({ dir }) };
}

function baseInventories() {
  return {
    scripts: [] as string[], remotes: [] as string[], urls: [] as string[],
    services: [] as string[], tags: [] as string[], gui: [] as string[], modules: [] as string[],
    constants: { strings: [] as string[], numbers: [] as number[] },
  };
}

async function writeRawProfile(dir: string, placeId: string, extra: Record<string, unknown> = {}): Promise<void> {
  await mkdir(dir, { recursive: true });
  const profile = {
    schemaVersion: 1, placeId, updatedAt: "2026-01-01T00:00:00.000Z", meta: {},
    inventories: { ...baseInventories(), remotes: ["RAW"] },
    truncated: false, truncatedKinds: [], ...extra,
  };
  await writeFile(path.join(dir, `${placeId}.json`), JSON.stringify(profile), "utf8");
}

test("whatChanged: two ingests, default previous->newest, added script+remote+url", async () => {
  const { store } = await tmpStore();
  await store.ingest("wc1", { discovery: { remotes: ["A"], scripts: ["S1"], urls: ["https://a.example"] } });
  await store.ingest("wc1", { discovery: { remotes: ["B"], scripts: ["S2"], urls: ["https://b.example"], constants: { strings: ["c1"] } } });

  const w = await store.whatChanged("wc1");
  assert.equal(w.placeId, "wc1");
  assert.equal(w.from?.index, 0);
  assert.equal(w.to?.index, 1);
  assert.ok(w.from && w.to && w.from.hash !== w.to.hash);
  assert.deepEqual(w.counts.scripts, { from: 1, to: 2, delta: 1 });
  assert.deepEqual(w.counts.remotes, { from: 1, to: 2, delta: 1 });
  assert.deepEqual(w.counts.urls, { from: 1, to: 2, delta: 1 });
  assert.deepEqual(w.counts.constants, { from: 0, to: 1, delta: 1 });
  assert.deepEqual(w.changes.addedScripts, ["S2"]);
  assert.deepEqual(w.changes.addedRemotes, ["B"]);
  assert.deepEqual(w.changes.addedUrls, ["https://b.example"]);
  assert.deepEqual(w.changes.removedScripts, []);
  assert.deepEqual(w.changes.removedRemotes, []);
  assert.equal(w.truncated.scripts, false);
  assert.deepEqual(w.notes, []);

  // Reverse direction surfaces removed sets (ingests merge, so removals only
  // appear looking backwards).
  const rev = await store.whatChanged("wc1", 1, 0);
  assert.deepEqual(rev.changes.removedScripts, ["S2"]);
  assert.deepEqual(rev.changes.removedRemotes, ["B"]);
  assert.deepEqual(rev.changes.removedUrls, ["https://b.example"]);
  assert.equal(rev.counts.scripts.delta, -1);
});

test("whatChanged: hand-written snapshots with removals both ways", async () => {
  const { store, dir } = await tmpStore();
  await writeRawProfile(dir, "manualwc", {
    history: [
      { at: "2026-01-01T00:00:00.000Z", hash: "h1", summary: { scripts: 2, remotes: 2, urls: 1, constants: 0 },
        values: { scripts: ["S", "Sgone"], remotes: ["A", "B"], urls: ["https://a.example"] } },
      { at: "2026-01-02T00:00:00.000Z", hash: "h2", summary: { scripts: 2, remotes: 2, urls: 1, constants: 0 },
        values: { scripts: ["S", "S2"], remotes: ["B", "C"], urls: ["https://a.example"] } },
    ],
  });
  const w = await store.whatChanged("manualwc");
  assert.deepEqual(w.changes.addedScripts, ["S2"]);
  assert.deepEqual(w.changes.removedScripts, ["Sgone"]);
  assert.deepEqual(w.changes.addedRemotes, ["C"]);
  assert.deepEqual(w.changes.removedRemotes, ["A"]);
  assert.deepEqual(w.notes, []);
});

test("whatChanged: missing values degrade to empty lists + note (no fabrication)", async () => {
  const { store, dir } = await tmpStore();
  await writeRawProfile(dir, "nodetailwc", {
    history: [
      { at: "2026-01-01T00:00:00.000Z", hash: "h1", summary: { scripts: 1, remotes: 1, urls: 0 } },
      { at: "2026-01-02T00:00:00.000Z", hash: "h2", summary: { scripts: 3, remotes: 4, urls: 2 } },
    ],
  });
  const w = await store.whatChanged("nodetailwc");
  assert.equal(w.from?.index, 0);
  assert.deepEqual(w.counts.scripts, { from: 1, to: 3, delta: 2 });
  assert.deepEqual(w.counts.remotes, { from: 1, to: 4, delta: 3 });
  assert.deepEqual(w.changes.addedScripts, []);
  assert.deepEqual(w.changes.addedRemotes, []);
  assert.deepEqual(w.changes.addedUrls, []);
  assert.ok(w.notes.some((n) => n.includes("script names unavailable for history entry")));
  assert.ok(w.notes.some((n) => n.includes("remote names unavailable")));
});

test("whatChanged: unknown place mirrors diffHistory (nulls, zero counts)", async () => {
  const { store } = await tmpStore();
  const d = await store.diffHistory("missingwc");
  const w = await store.whatChanged("missingwc");
  assert.equal(w.placeId, "missingwc");
  assert.equal(w.from, d.from);
  assert.equal(w.to, d.to);
  assert.deepEqual(w.counts.scripts, { from: 0, to: 0, delta: 0 });
  assert.deepEqual(w.counts.constants, { from: 0, to: 0, delta: 0 });
  assert.deepEqual(w.changes.addedScripts, []);
  assert.equal(w.truncated.remotes, false);
  assert.ok(w.notes.length > 0);
  assert.deepEqual(await store.listHistory("missingwc"), []);
});

test("whatChanged: explicit indexes + out-of-range parity with diffHistory", async () => {
  const { store } = await tmpStore();
  await store.ingest("wcidx", { discovery: { remotes: ["A"] } });
  await store.ingest("wcidx", { discovery: { remotes: ["B"] } });
  const w = await store.whatChanged("wcidx", 0, 0);
  assert.equal(w.from?.index, 0);
  assert.equal(w.to?.index, 0);
  assert.deepEqual(w.changes.addedRemotes, []);
  await assert.rejects(() => store.whatChanged("wcidx", 0, 9));
});
