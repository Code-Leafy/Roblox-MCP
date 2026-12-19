// Incremental (hash-skip) harvest tests over fake injected deps.
// Run: npm run build && node --experimental-strip-types --test test/harvest-incremental.test.ts
// Imports from dist/ (built output) so NodeNext ".js" imports inside src
// resolve under --experimental-strip-types. Erasable TS only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { harvestScripts } from "../dist/multi/harvest.js";
import type { HarvestDeps, HarvestManifest } from "../dist/multi/harvest.js";

interface FakeState {
  decompiled: string[];
  ingested: { placeId: string; data: unknown }[];
  analyzed: { source?: string; bytecode?: string }[];
  stored: { placeId: string; path: string; source: string }[];
}

function makeDeps(paths: string[], overrides?: Partial<HarvestDeps>): { deps: HarvestDeps; state: FakeState } {
  const state: FakeState = { decompiled: [], ingested: [], analyzed: [], stored: [] };
  const deps: HarvestDeps = {
    listScripts: async () => ({ scripts: paths.map((p) => ({ path: p })) }),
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

const storeSources = (state: FakeState) => (placeId: string, path: string, source: string): void => {
  state.stored.push({ placeId, path, source });
};

test("run1 records entries, run2 incremental skips all, run3 re-ingests only the changed one", async () => {
  const paths = ["a.lua", "b.lua", "c.lua"];

  // ---- run1: master switch off (default) -> full flow, entries recorded ----
  const r1 = makeDeps(paths);
  const out1 = await harvestScripts(r1.deps, {
    placeId: "p1",
    concurrency: 2,
    storeSources: storeSources(r1.state),
  });
  assert.deepEqual(out1.summary, { total: 3, ok: 3, failed: 0, skipped: 0, coverage: { lua: 3 }, storedSources: 3, storeErrors: 0 });
  assert.equal(out1.summary.skippedUnchanged, undefined);
  assert.equal(r1.state.ingested.length, 3);
  assert.equal(r1.state.analyzed.length, 3);
  assert.ok(out1.results.every((r) => r.status === "ok" && r.analyzed === true && r.unchanged === undefined));
  const entries1 = out1.manifest.entries ?? {};
  assert.deepEqual(Object.keys(entries1).sort(), paths);
  for (const p of paths) assert.match(entries1[p]?.hash ?? "", /^[0-9a-f]{64}$/);

  // ---- run2: incremental, same sources -> all skipped, sinks untouched ----
  const r2 = makeDeps(paths);
  const out2 = await harvestScripts(r2.deps, {
    placeId: "p1",
    concurrency: 2,
    incremental: true,
    resume: out1.manifest,
    storeSources: storeSources(r2.state),
  });
  assert.equal(out2.summary.skippedUnchanged, 3);
  assert.equal(out2.summary.ok, 3);
  assert.equal(out2.summary.failed, 0);
  assert.equal(out2.summary.storedSources, 0);
  assert.equal(r2.state.ingested.length, 0);
  assert.equal(r2.state.analyzed.length, 0);
  assert.equal(r2.state.stored.length, 0);
  assert.ok(out2.results.every((r) => r.status === "ok" && r.analyzed === false && r.unchanged === true));
  assert.deepEqual(out2.manifest.completedIds, paths);
  assert.deepEqual(out2.manifest.entries, entries1);

  // ---- run3: incremental, b.lua source changed -> only it re-ingested ----
  const r3 = makeDeps(paths, {
    decompile: async (script) => ({
      source: script.path === "b.lua" ? "-- CHANGED source for b.lua" : `-- source for ${script.path}`,
    }),
  });
  const out3 = await harvestScripts(r3.deps, {
    placeId: "p1",
    concurrency: 2,
    incremental: true,
    resume: out2.manifest,
    storeSources: storeSources(r3.state),
  });
  assert.equal(out3.summary.skippedUnchanged, 2);
  assert.equal(out3.summary.ok, 3);
  assert.equal(out3.summary.storedSources, 1);
  assert.deepEqual(r3.state.ingested.length, 1);
  assert.deepEqual(r3.state.analyzed.map((a) => a.source), ["-- CHANGED source for b.lua"]);
  assert.deepEqual(r3.state.stored.map((s) => s.path), ["b.lua"]);
  const byPath = new Map(out3.results.map((r) => [r.path, r]));
  assert.deepEqual(byPath.get("b.lua"), { path: "b.lua", status: "ok", analyzed: true });
  assert.deepEqual(byPath.get("a.lua"), { path: "a.lua", status: "ok", analyzed: false, unchanged: true });
  assert.deepEqual(byPath.get("c.lua"), { path: "c.lua", status: "ok", analyzed: false, unchanged: true });
  assert.notEqual(out3.manifest.entries?.["b.lua"]?.hash, entries1["b.lua"]?.hash);
  assert.equal(out3.manifest.entries?.["a.lua"]?.hash, entries1["a.lua"]?.hash);

  // ---- run4: incremental off again -> entries present but nothing skipped ----
  const r4 = makeDeps(paths);
  const out4 = await harvestScripts(r4.deps, {
    placeId: "p1",
    resume: { placeId: "p1", completedIds: [], failedIds: [], entries: out3.manifest.entries },
    storeSources: storeSources(r4.state),
  });
  assert.equal(out4.summary.skippedUnchanged, undefined);
  assert.equal(r4.state.ingested.length, 3);
  assert.equal(r4.state.analyzed.length, 3);
  assert.equal(r4.state.stored.length, 3);
  assert.ok(out4.results.every((r) => r.status === "ok" && r.analyzed === true && r.unchanged === undefined));
});

test("manifest without entries + incremental -> everything processed, no crash", async () => {
  const resume: HarvestManifest = { placeId: "p1", completedIds: [], failedIds: [] };
  const { deps, state } = makeDeps(["a.lua", "b.lua"]);
  const out = await harvestScripts(deps, { placeId: "p1", incremental: true, resume });
  assert.equal(out.summary.skippedUnchanged, 0);
  assert.equal(state.ingested.length, 2);
  assert.equal(state.analyzed.length, 2);
  assert.ok(out.results.every((r) => r.status === "ok" && r.analyzed === true));
  assert.deepEqual(Object.keys(out.manifest.entries ?? {}).sort(), ["a.lua", "b.lua"]);
});

test("incremental ignores completedIds short-circuit: listed scripts are re-fingerprinted", async () => {
  const { deps, state } = makeDeps(["a.lua"]);
  const resume: HarvestManifest = { placeId: "p1", completedIds: ["a.lua"], failedIds: [] };
  const out = await harvestScripts(deps, { placeId: "p1", incremental: true, resume });
  assert.equal(state.decompiled.length, 1); // not "skipped-done"
  assert.equal(out.results[0]?.status, "ok");
  assert.equal(out.summary.skipped, 0);
  assert.equal(out.summary.skippedUnchanged, 0); // no prior entry -> full flow
  assert.equal(state.ingested.length, 1);
});

test("fingerprint prefers bytecode: same bytecode, changed source still skips", async () => {
  const run1 = makeDeps(["a.lua"], { getBytecode: async () => ({ bytecode: "bc:a" }) });
  const out1 = await harvestScripts(run1.deps, { placeId: "p1" });
  assert.equal(run1.state.ingested.length, 1);
  const run2 = makeDeps(["a.lua"], {
    decompile: async () => ({ source: "-- different source text" }),
    getBytecode: async () => ({ bytecode: "bc:a" }),
  });
  const out2 = await harvestScripts(run2.deps, {
    placeId: "p1",
    incremental: true,
    resume: out1.manifest,
  });
  assert.equal(out2.summary.skippedUnchanged, 1);
  assert.equal(run2.state.ingested.length, 0);
  assert.equal(out2.results[0]?.unchanged, true);
});

test("invalid incremental option throws", async () => {
  const { deps } = makeDeps(["a.lua"]);
  await assert.rejects(
    harvestScripts(deps, { placeId: "p1", incremental: "yes" as unknown as boolean }),
    /opts.incremental must be a boolean/,
  );
});
