// harvest pathPrefix targeting tests over fake injected deps (no bridge, no I/O).
// Run: npm run build && node --experimental-strip-types --test test/harvest-prefix.test.ts
// Imports from dist/ (built output), erasable TS only for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { harvestScripts, HarvestError } from "../dist/multi/harvest.js";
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

const P = "game.ReplicatedStorage.LibraryFolder";

test("prefix keeps exact path + descendants and reports filteredOut + manifest.pathPrefix", async () => {
  const paths = [
    `${P}`,
    `${P}.A`,
    `${P}.A.B`,
    `${P}X`,
    `${P}X.A`,
    "game.ReplicatedStorage.Other",
  ];
  const { deps, state } = makeDeps(paths);
  const out = await harvestScripts(deps, { placeId: "p1", concurrency: 2, pathPrefix: P });
  assert.deepEqual(out.results.map((r) => r.path), [P, `${P}.A`, `${P}.A.B`]);
  assert.ok(out.results.every((r) => r.status === "ok"));
  assert.deepEqual(out.summary, { total: 3, ok: 3, failed: 0, skipped: 0, filteredOut: 3, coverage: { ReplicatedStorage: 3 } });
  assert.equal(out.manifest.pathPrefix, P);
  assert.deepEqual(state.decompiled.slice().sort(), [P, `${P}.A`, `${P}.A.B`]);
  assert.deepEqual(out.manifest.completedIds, [`${P}`, `${P}.A`, `${P}.A.B`].sort());
  assert.equal(state.ingested.length, 3);
});

test("prefix normalization strips trailing dots/slashes and records the normalized form", async () => {
  const paths = [`${P}`, `${P}.A`, "game.ReplicatedStorage.Other"];
  for (const raw of [`${P}.`, `${P}/`, `${P}..//`, `  ${P}.  `]) {
    const { deps, state } = makeDeps(paths);
    const out = await harvestScripts(deps, { placeId: "p1", pathPrefix: raw });
    assert.deepEqual(out.results.map((r) => r.path), [P, `${P}.A`], `raw prefix ${JSON.stringify(raw)}`);
    assert.equal(out.manifest.pathPrefix, P);
    assert.equal(out.summary.filteredOut, 1);
    assert.deepEqual(state.decompiled.slice().sort(), [P, `${P}.A`]);
  }
});

test("prefix boundary: GameService does not match GameServiceX", async () => {
  const root = "game.Workspace.GameService";
  const paths = [
    root,
    `${root}X`,
    `${root}.Child`,
    `${root}X.Child`,
    `${root}2`,
  ];
  const { deps, state } = makeDeps(paths);
  const out = await harvestScripts(deps, { placeId: "p1", pathPrefix: root });
  assert.deepEqual(out.results.map((r) => r.path), [root, `${root}.Child`]);
  assert.equal(out.summary.filteredOut, 3);
  assert.deepEqual(state.decompiled.slice().sort(), [root, `${root}.Child`]);
});

test("prefix with no matching scripts filters everything out cleanly", async () => {
  const { deps, state } = makeDeps([`${P}.A`, `${P}.B`, "game.Other.C"]);
  const out = await harvestScripts(deps, { placeId: "p1", pathPrefix: "game.No.Such.Path" });
  assert.deepEqual(out.results, []);
  assert.deepEqual(out.summary, { total: 0, ok: 0, failed: 0, skipped: 0, filteredOut: 3, coverage: {} });
  assert.equal(out.manifest.pathPrefix, "game.No.Such.Path");
  assert.deepEqual(out.manifest.completedIds, []);
  assert.deepEqual(out.manifest.failedIds, []);
  assert.equal(state.decompiled.length, 0);
  assert.equal(state.ingested.length, 0);
});

test("without pathPrefix: filteredOut and manifest.pathPrefix stay absent (summary shape unchanged)", async () => {
  const { deps } = makeDeps([`${P}.A`, "game.Other.C"]);
  const out = await harvestScripts(deps, { placeId: "p1" });
  assert.equal("filteredOut" in out.summary, false);
  assert.equal(out.manifest.pathPrefix, undefined);
  assert.equal(out.summary.total, 2);
});

test("incremental + prefix: only matching scripts are fingerprinted/skipped, other prefix entries ignored", async () => {
  const paths = [P, `${P}.A`, `${P}.B`, "game.Other.C"];
  const r1 = makeDeps(paths);
  const out1 = await harvestScripts(r1.deps, { placeId: "p1", concurrency: 2 });
  assert.equal(r1.state.ingested.length, 4);
  assert.equal(out1.manifest.pathPrefix, undefined);

  // Run 2: incremental + prefix (trailing dot normalized). P.B changed.
  const r2 = makeDeps(paths, {
    decompile: async (script) => {
      r2.state.decompiled.push(script.path);
      return { source: script.path === `${P}.B` ? "-- CHANGED B" : `-- source for ${script.path}` };
    },
  });
  const out2 = await harvestScripts(r2.deps, {
    placeId: "p1",
    concurrency: 2,
    incremental: true,
    resume: out1.manifest,
    pathPrefix: `${P}.`,
  });
  assert.equal(out2.manifest.pathPrefix, P);
  assert.deepEqual(out2.results.map((r) => r.path), [P, `${P}.A`, `${P}.B`]);
  assert.equal(out2.summary.total, 3);
  assert.equal(out2.summary.ok, 3);
  assert.equal(out2.summary.failed, 0);
  assert.equal(out2.summary.skipped, 0);
  assert.equal(out2.summary.skippedUnchanged, 2);
  assert.equal(out2.summary.filteredOut, 1);
  const byPath = new Map(out2.results.map((r) => [r.path, r]));
  assert.deepEqual(byPath.get(P), { path: P, status: "ok", analyzed: false, unchanged: true });
  assert.deepEqual(byPath.get(`${P}.A`), { path: `${P}.A`, status: "ok", analyzed: false, unchanged: true });
  assert.deepEqual(byPath.get(`${P}.B`), { path: `${P}.B`, status: "ok", analyzed: true });
  assert.ok(r2.state.decompiled.includes(`${P}.B`));
  assert.ok(!r2.state.decompiled.includes("game.Other.C"));
  assert.deepEqual(r2.state.ingested.length, 1);
  assert.deepEqual(r2.state.stored, []);
  // Entries carried by path regardless of the prefix difference between runs.
  assert.deepEqual(Object.keys(out2.manifest.entries ?? {}).sort(), paths.slice().sort());
  assert.notEqual(out2.manifest.entries?.[`${P}.B`]?.hash, out1.manifest.entries?.[`${P}.B`]?.hash);

  // Run 3: resume a prefixed manifest under a different prefix -> still by-path hash compare.
  const r3 = makeDeps(paths);
  const out3 = await harvestScripts(r3.deps, {
    placeId: "p1",
    incremental: true,
    resume: out2.manifest,
    pathPrefix: "game.Other",
  });
  assert.equal(out3.manifest.pathPrefix, "game.Other");
  assert.deepEqual(out3.results.map((r) => r.path), ["game.Other.C"]);
  assert.equal(out3.summary.skippedUnchanged, 1);
  assert.equal(out3.summary.filteredOut, 3);
  assert.equal(r3.state.ingested.length, 0);
});

test("maxScripts cap applies to the filtered selection", async () => {
  const paths = [`${P}.A`, `${P}.B`, `${P}.C`, "game.Other.C"];
  const { deps, state } = makeDeps(paths);
  const out = await harvestScripts(deps, { placeId: "p1", pathPrefix: P, maxScripts: 2 });
  assert.deepEqual(out.results.map((r) => r.path), [`${P}.A`, `${P}.B`]);
  assert.equal(out.summary.total, 2);
  assert.equal(out.summary.filteredOut, 1);
  assert.equal(state.decompiled.length, 2);
});

test("invalid or empty pathPrefix throws HarvestError", async () => {
  const { deps } = makeDeps([`${P}.A`]);
  for (const bad of [123, null, {}, true]) {
    await assert.rejects(
      harvestScripts(deps, { placeId: "p1", pathPrefix: bad as unknown as string }),
      (e: unknown) => e instanceof HarvestError,
    );
  }
  for (const empty of ["", ".", "/", "...///"]) {
    await assert.rejects(
      harvestScripts(deps, { placeId: "p1", pathPrefix: empty }),
      (e: unknown) => e instanceof HarvestError,
    );
  }
  const resume: HarvestManifest = { placeId: "p1", completedIds: [], failedIds: [] };
  const { deps: deps2 } = makeDeps([`${P}.A`]);
  const ok = await harvestScripts(deps2, { placeId: "p1", pathPrefix: P, resume });
  assert.equal(ok.summary.ok, 1);
});
