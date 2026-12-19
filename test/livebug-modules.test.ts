// Regression tests for module-level live-test bug fixes (A1-Modules).
// Imports the TypeScript sources directly via a tiny resolve hook that maps
// relative `./x.js` specifiers inside src/ to `./x.ts`, so these tests can run
// against the working tree without rebuilding dist/:
//   node --experimental-strip-types --test test/livebug-modules.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";
import * as path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

registerHooks({
  resolve(specifier: string, context: { parentURL?: string }, nextResolve: (s: string, c: unknown) => unknown) {
    try {
      const parent = context.parentURL;
      if (parent && parent.startsWith("file:") && specifier.startsWith(".") && specifier.endsWith(".js")) {
        const parentPath = fileURLToPath(parent).replace(/\\/g, "/");
        if (parentPath.includes("/src/")) {
          const candidate = path.resolve(path.dirname(fileURLToPath(parent)), specifier.slice(0, -3) + ".ts");
          return nextResolve(pathToFileURL(candidate).href, context);
        }
      }
    } catch {
      /* fall through to default resolution */
    }
    return nextResolve(specifier, context);
  },
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function load(rel: string): Promise<any> {
  return import(pathToFileURL(path.join(ROOT, "src", rel)).href);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// ---------------------------------------------------------------------------
// MB-42: apiGuard std-lib receivers
// ---------------------------------------------------------------------------

test("MB-42 apiGuard: os.* calls are clean, genuine near-misses still warn", async () => {
  const { guardApiUsage } = await load("analyze/apiGuard.ts");
  assert.deepEqual(guardApiUsage('os.exit(0)\nos.date("*t")\nos.clock()\nos.time()'), []);
  assert.deepEqual(guardApiUsage('local x = os.date("*t")\nprint(x)'), []);
  // Near-miss on a non-library receiver still warns (date -> Rate).
  const w = guardApiUsage("bar:date()");
  assert.equal(w.length, 1);
  assert.match(w[0].message, /Rate/);
  // Near-miss on a declared class receiver still warns (Anchord -> Anchored).
  const w2 = guardApiUsage('local part = Instance.new("Part")\npart:Anchord(true)');
  assert.equal(w2.length, 1);
  assert.match(w2[0].message, /Anchored/);
  // A locally-built plain table stays shadowed (not Roblox API surface).
  assert.deepEqual(guardApiUsage("local humanoid = {}\nhumanoid:TakeDamag(5)"), []);
});

// ---------------------------------------------------------------------------
// MB-25: coverage effective vs raw sums
// ---------------------------------------------------------------------------

test("MB-25 coverage: effective and raw summary counts both sum to the cell count", async () => {
  const cov = await load("analyze/coverage.ts");
  const r = cov.reportCoverage();
  const s = r.summary;
  assert.equal(r.cells.length, 120);
  assert.equal(s.covered + s.gated + s.impossible, r.cells.length);
  assert.equal(s.rawCovered + s.rawGated + s.rawImpossible, r.cells.length);
  assert.deepEqual(s.effective, { covered: s.covered, gated: s.gated, impossible: s.impossible });
  assert.deepEqual(s.raw, { covered: s.rawCovered, gated: s.rawGated, impossible: s.rawImpossible });
  assert.equal(
    s.effective.covered,
    s.raw.covered - s.coveredDowngradedToGated + s.gatedUpgradedToCovered,
  );
  assert.equal(
    s.effective.gated,
    s.raw.gated + s.coveredDowngradedToGated - s.gatedUpgradedToCovered,
  );
  assert.equal(s.effective.impossible, s.raw.impossible);

  const full = cov.reportCoverage({
    executor: "full",
    present: {
      hookmetamethod: "function",
      hookfunction: "function",
      decompile: "function",
      getscriptbytecode: "function",
      request: "function",
      gethui: "function",
    },
  });
  const fs = full.summary;
  assert.equal(fs.covered + fs.gated + fs.impossible, full.cells.length);
  assert.equal(fs.rawCovered + fs.rawGated + fs.rawImpossible, full.cells.length);
  assert.ok(fs.gatedUpgradedToCovered > 0);
  const md = cov.renderCoverageMarkdown(r);
  assert.match(md, /Covered: 89/);
  assert.match(md, /Gated: 30/);
  assert.match(md, /Impossible: 1/);
  assert.match(md, /effective/i);
  assert.match(md, /raw/i);
});

// ---------------------------------------------------------------------------
// MB-15 / MB-33: roblox_servers + roblox_charts effective-limit echoes
// ---------------------------------------------------------------------------

test("MB-15 robloxWeb: serversPage echoes requested/effective limits on clamp", async () => {
  const { RobloxWebClient } = await load("host/robloxWeb.ts");
  const urls: string[] = [];
  const web = new RobloxWebClient({
    sessionId: "livebug",
    cacheTtlMs: 0,
    fetchFn: async (url: string) => {
      urls.push(String(url));
      return jsonResponse(200, {
        data: [{ id: "job-1", maxPlayers: 16, playing: 3, fps: 60, ping: 40 }],
        nextPageCursor: "cur-2",
        previousPageCursor: null,
      });
    },
  });

  const def = await web.serversPage(920587237);
  assert.equal(def.limitRequested, null);
  assert.equal(def.effectiveLimit, 10);
  assert.equal(def.limitDefaulted, true);
  assert.equal(def.limitClamped, false);
  assert.ok(urls[0].includes("limit=10"), urls[0]);

  const low = await web.serversPage(920587237, { limit: 5 });
  assert.equal(low.limitRequested, 5);
  assert.equal(low.effectiveLimit, 10);
  assert.equal(low.limitClamped, true);
  assert.equal(low.limitDefaulted, false);
  assert.ok(urls[1].includes("limit=10"), urls[1]);

  const high = await web.serversPage(920587237, { limit: 500 });
  assert.equal(high.limitRequested, 500);
  assert.equal(high.effectiveLimit, 100);
  assert.equal(high.limitClamped, true);
  assert.ok(urls[2].includes("limit=100"), urls[2]);

  const ok = await web.serversPage(920587237, { limit: 50 });
  assert.equal(ok.limitRequested, 50);
  assert.equal(ok.effectiveLimit, 50);
  assert.equal(ok.limitClamped, false);
  assert.ok(urls[3].includes("limit=50"), urls[3]);

  // servers() keeps returning the plain array for existing callers.
  const arr = await web.servers(920587237, { limit: 50 });
  assert.equal(Array.isArray(arr), true);
  assert.equal(arr.length, 1);
});

test("MB-33 robloxWeb: charts default cap, effectiveSort/limit echoes, detail omitted by default", async () => {
  const { RobloxWebClient, DEFAULT_CHARTS_LIMIT, MAX_CHARTS_LIMIT } = await load("host/robloxWeb.ts");
  const games = Array.from({ length: 105 }, (_, i) => ({
    universeId: 1000 + i,
    rootPlaceId: 5000 + i,
    name: `Game ${i}`,
    playerCount: 100 - i,
    totalUpVotes: 10,
    totalDownVotes: 1,
    isSponsored: false,
    minimumAge: 0,
    contentMaturity: "",
    genreL1: "All",
  }));
  const web = new RobloxWebClient({
    sessionId: "livebug",
    fetchFn: async () => jsonResponse(200, { contentType: "Games", sortId: "top-trending", games }),
  });

  const page = await web.getChartsPage({});
  assert.equal(DEFAULT_CHARTS_LIMIT, 20);
  assert.equal(page.totalCount, 105);
  assert.equal(page.charts.length, 20);
  assert.equal(page.truncated, true);
  assert.equal(page.effectiveSort, "top-trending");
  assert.equal(page.limitRequested, null);
  assert.equal(page.effectiveLimit, 20);
  assert.equal(page.limitDefaulted, true);
  assert.equal(page.limitClamped, false);
  assert.equal("detail" in page.charts[0], false, "raw detail is omitted by default");

  const sorted = await web.getChartsPage({ sort: "top-playing-now", limit: 100, includeDetail: true });
  assert.equal(sorted.effectiveSort, "top-playing-now");
  assert.equal(sorted.limitRequested, 100);
  assert.equal(sorted.effectiveLimit, 100);
  assert.equal(sorted.charts.length, 100);
  assert.equal(sorted.totalCount, 105);
  assert.equal(sorted.truncated, true);
  assert.deepEqual(sorted.charts[0].detail, games[0]);

  const clamped = await web.getChartsPage({ limit: 500 });
  assert.equal(MAX_CHARTS_LIMIT, 100);
  assert.equal(clamped.limitRequested, 500);
  assert.equal(clamped.effectiveLimit, 100);
  assert.equal(clamped.limitClamped, true);
  assert.equal(clamped.charts.length, 100);
  assert.equal(clamped.truncated, true);

  const small = await web.getChartsPage({ limit: 3 });
  assert.equal(small.charts.length, 3);
  assert.equal(small.truncated, true);
  assert.equal(small.limitClamped, false);

  // Back-compat: getCharts/charts still resolve to ChartEntry[] and honor the default cap.
  const rows = await web.getCharts({ limit: 2 });
  assert.equal(Array.isArray(rows), true);
  assert.equal(rows.length, 2);
  const all = await web.charts("top-trending");
  assert.equal(all.length, 20);
});

// ---------------------------------------------------------------------------
// MB-29 / MB-31: corpus detailed search (no_corpus, totalHits, clamp)
// ---------------------------------------------------------------------------

test("MB-29/MB-31 corpus: searchDetailed reports no_corpus, totalHits, truncation and 500->200 clamp", async () => {
  const { ScriptCorpus, CorpusError } = await load("multi/corpus.ts");
  const root = await mkdtemp(path.join(tmpdir(), "livebug-corpus-"));
  try {
    const corpus = new ScriptCorpus({ rootDir: root });
    assert.equal(await corpus.hasCorpus(), false);
    assert.equal(await corpus.hasCorpus("place-1"), false);
    await assert.rejects(
      corpus.searchDetailed({ query: "needle" }),
      (e: any) => e instanceof CorpusError && e.code === "no_corpus",
    );
    await assert.rejects(
      corpus.searchDetailed({ query: "needle", placeId: "place-1" }),
      (e: any) => e instanceof CorpusError && e.code === "no_corpus",
    );
    // Empty query is a typed invalid_arg in the detailed API.
    await assert.rejects(
      corpus.searchDetailed({ query: "" }),
      (e: any) => e instanceof CorpusError && e.code === "invalid_arg",
    );

    await corpus.put("place-1", "ReplicatedStorage/Alpha", "needle one\nplain line\nneedle two\nneedle three\n");
    assert.equal(await corpus.hasCorpus(), true);
    assert.equal(await corpus.hasCorpus("place-1"), true);
    assert.equal(await corpus.hasCorpus("place-2"), false);
    await assert.rejects(
      corpus.searchDetailed({ query: "needle", placeId: "place-2" }),
      (e: any) => e instanceof CorpusError && e.code === "no_corpus",
    );

    const one = await corpus.searchDetailed({ query: "needle", limit: 1 });
    assert.equal(one.hits.length, 1);
    assert.equal(one.totalHits, 3);
    assert.equal(one.truncated, true);
    assert.equal(one.limitRequested, 1);
    assert.equal(one.effectiveLimit, 1);
    assert.equal(one.limitClamped, false);

    const clamped = await corpus.searchDetailed({ query: "needle", limit: 500 });
    assert.equal(clamped.hits.length, 3);
    assert.equal(clamped.totalHits, 3);
    assert.equal(clamped.truncated, false);
    assert.equal(clamped.limitRequested, 500);
    assert.equal(clamped.effectiveLimit, 200);
    assert.equal(clamped.limitClamped, true);

    // Legacy search() shape is unchanged.
    const legacy = await corpus.search({ query: "" });
    assert.deepEqual(legacy, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// MB-30: harvest listing truncation disclosure
// ---------------------------------------------------------------------------

test("MB-30 harvest: summary/manifest report listed, totalCount, listTruncated and cursor", async () => {
  const { harvestScripts } = await load("multi/harvest.ts");
  const makeDeps = (pages: Record<string, { scripts: any[]; nextCursor?: string; totalCount?: number }>) => {
    const listCalls: any[] = [];
    const deps = {
      listScripts: async (opts: any) => {
        listCalls.push(opts);
        return pages[opts.cursor ?? "start"] ?? { scripts: [] };
      },
      decompile: async (s: any) => ({ source: `-- source for ${s.path}` }),
      analyze: (input: any) => ({ strings: [], forSource: input.source }),
      profileIngest: async () => ({ ok: true }),
    };
    return { deps, listCalls };
  };

  const cut = makeDeps({
    start: { scripts: [{ path: "a.lua" }, { path: "b.lua" }], nextCursor: "page-2", totalCount: 5 },
    "page-2": { scripts: [{ path: "c.lua" }, { path: "d.lua" }, { path: "e.lua" }] },
  });
  const out = await harvestScripts(cut.deps, { placeId: "place-1", maxScripts: 2 });
  assert.equal(out.results.length, 2);
  assert.equal(out.summary.total, 2);
  assert.equal(out.summary.listed, 2);
  assert.equal(out.summary.totalCount, 5);
  assert.equal(out.summary.listTruncated, true);
  assert.equal(out.summary.cursor, "page-2");
  assert.equal(out.manifest.cursor, "page-2");
  assert.equal(out.manifest.listTruncated, true);
  assert.equal(out.manifest.totalCount, 5);

  // A complete listing keeps the historical summary shape (no new keys).
  const whole = makeDeps({ start: { scripts: [{ path: "a.lua" }] } });
  const out2 = await harvestScripts(whole.deps, { placeId: "place-1" });
  assert.equal(out2.summary.total, 1);
  assert.equal("listTruncated" in out2.summary, false);
  assert.equal("listed" in out2.summary, false);
  assert.equal("totalCount" in out2.summary, false);
  assert.equal("listTruncated" in out2.manifest, false);
});

// ---------------------------------------------------------------------------
// MB-40: remoteTemplate Instance placeholder
// ---------------------------------------------------------------------------

test("MB-40 remoteTemplate: Instance args render as __INSTANCE placeholders, never bare nil", async () => {
  const { renderArgsLuau } = await load("analyze/remoteTemplate.ts");
  const out = renderArgsLuau(
    [
      { __instance: "Part", class: "Part", path: "Workspace.Part" },
      { __type: "Instance", path: "Workspace.Part" },
      { a: { b: { c: 1 } } },
    ],
    400,
  );
  assert.equal(
    out,
    '__INSTANCE("Part", "Part", "Workspace.Part"), __INSTANCE("Instance", "", "Workspace.Part"), { a = { b = nil } }',
  );
  assert.equal(out.includes("__INSTANCE"), true);
  assert.equal(out.split(",")[0]!.trim() === "nil", false);
  assert.equal(
    renderArgsLuau([{ __instance: "Part", class: "Part", path: "Workspace.Part" }]),
    '__INSTANCE("Part", "Part", "Workspace.Part")',
  );
  // Plain data tables still render normally.
  assert.equal(renderArgsLuau(["x", 42, true, null]), '"x", 42, true, nil');

  // flowReplay (shared renderer from remoteTemplate) emits the same placeholders,
  // so replay scripts never send a bare nil in place of a recorded Instance.
  const { toReplayCode } = await load("analyze/flowReplay.ts");
  const replay = toReplayCode([
    {
      t: 1,
      remote: "ReplicatedStorage.R",
      method: "FireServer",
      args: [
        { __instance: "Part", class: "Part", path: "Workspace.Part" },
        { __type: "Instance", path: "Workspace.Part" },
        "tail",
      ],
    },
  ]);
  assert.ok(
    replay.code.includes(
      ':FireServer(__INSTANCE("Part", "Part", "Workspace.Part"), __INSTANCE("Instance", "", "Workspace.Part"), "tail")',
    ),
    replay.code,
  );
  assert.ok(
    replay.notes.some((n: string) => n.startsWith("instance arg rendered as __INSTANCE placeholder")),
  );
});

// ---------------------------------------------------------------------------
// MB-19 / MB-41 / MB-34: remoteSchema path normalization, direction, shadow truncation
// ---------------------------------------------------------------------------

test("MB-19 remoteSchema: game:// and bare Workspace paths normalize to one schema", async () => {
  const { RemoteSchemaLearner, normalizeRemotePath, remotePathKey } = await load("multi/remoteSchema.ts");
  const P = "game.Workspace.GameService.OvenPizzaReadyAnimation";
  assert.equal(normalizeRemotePath("game://Workspace/GameService/OvenPizzaReadyAnimation"), P);
  assert.equal(normalizeRemotePath("game:/Workspace/GameService/OvenPizzaReadyAnimation"), P);
  // Bare dotted paths keep their stored spelling (existing data compatibility)...
  assert.equal(normalizeRemotePath("Workspace.GameService.OvenPizzaReadyAnimation"), "Workspace.GameService.OvenPizzaReadyAnimation");
  assert.equal(normalizeRemotePath("game.Workspace.GameService.OvenPizzaReadyAnimation"), P);
  assert.equal(normalizeRemotePath("  game://Workspace/GameService/OvenPizzaReadyAnimation "), P);
  assert.equal(normalizeRemotePath("Rep.Buy"), "Rep.Buy"); // short forms untouched
  assert.equal(normalizeRemotePath(""), null);
  assert.equal(normalizeRemotePath(123), null);
  assert.equal(remotePathKey("game://Workspace/GameService/OvenPizzaReadyAnimation"), remotePathKey(P));
  assert.equal(remotePathKey("Workspace/GameService/OvenPizzaReadyAnimation"), remotePathKey(P));

  const events = [
    { remotePath: P, remoteClass: "RemoteEvent", direction: "out", method: "FireServer", args: ["x", 2], receivedAtSeq: 1 },
    { remotePath: P, remoteClass: "RemoteEvent", direction: "out", method: "FireServer", args: ["y", 3], receivedAtSeq: 2 },
    { remotePath: P, remoteClass: "RemoteEvent", direction: "in", args: [true], receivedAtSeq: 3 },
  ];
  const store = {
    query(filter: any) {
      const fp = filter?.remotePath;
      return events.filter((e) => fp === undefined || e.remotePath === fp);
    },
  };
  const learner = new RemoteSchemaLearner({ store });

  const viaUrl = learner.learn("game://Workspace/GameService/OvenPizzaReadyAnimation");
  assert.equal(viaUrl.length, 2, "out and in schemas stay separate");
  assert.ok(viaUrl.every((s: any) => s.remotePath === P));

  const bare = learner.learn("Workspace.GameService.OvenPizzaReadyAnimation");
  assert.equal(bare.length, 2);

  const canonical = learner.learn(P);
  assert.equal(canonical.length, 2);

  assert.deepEqual(learner.learn("Workspace.GameService.Nope"), []);
  assert.throws(() => learner.learn(""), TypeError);
  assert.throws(() => learner.learn(123), TypeError);
});

test("MB-41 direction convention: FireServer=out, OnClientEvent=in everywhere, aliases accepted", async () => {
  const { RemoteSchemaLearner } = await load("multi/remoteSchema.ts");
  const { directionForMethod, normalizeDirection } = await load("multi/remoteShadow.ts");
  assert.equal(directionForMethod("FireServer"), "out");
  assert.equal(directionForMethod("InvokeServer"), "out");
  assert.equal(directionForMethod("FireClient"), "in");
  assert.equal(directionForMethod("InvokeClient"), "in");
  assert.equal(directionForMethod("OnClientEvent"), "in");
  assert.equal(directionForMethod("nope"), undefined);
  assert.equal(normalizeDirection("c2s"), "out");
  assert.equal(normalizeDirection("s2c"), "in");
  assert.equal(normalizeDirection("client->server"), "out");
  assert.equal(normalizeDirection("server->client"), "in");
  assert.equal(normalizeDirection("sideways"), undefined);

  const P = "game.ReplicatedStorage.BuyItem";
  const events = [
    { remotePath: P, remoteClass: "RemoteEvent", direction: "out", method: "FireServer", args: [1, "sword"], receivedAtSeq: 1 },
    { remotePath: P, remoteClass: "RemoteEvent", direction: "out", method: "FireServer", args: [2, "shield"], receivedAtSeq: 2 },
    { remotePath: P, remoteClass: "RemoteEvent", direction: "in", args: [true], receivedAtSeq: 3 },
  ];
  const store = {
    query(filter: any) {
      const fp = filter?.remotePath;
      return events.filter((e) => fp === undefined || e.remotePath === fp);
    },
  };
  const learner = new RemoteSchemaLearner({ store });
  const c2s = learner.learn(P, { direction: "c2s" });
  assert.equal(c2s.length, 1);
  assert.equal(c2s[0].direction, "out");
  assert.equal(c2s[0].samples, 2);
  assert.deepEqual(c2s[0].methods, ["FireServer"]);
  const s2c = learner.learn(P, { direction: "server->client" });
  assert.equal(s2c.length, 1);
  assert.equal(s2c[0].direction, "in");
  assert.equal(s2c[0].samples, 1);
  // Same convention via the event's own direction alias and a method-only spy event.
  const derived = learner.merge([
    { remotePath: "game.ReplicatedStorage.Ping", method: "FireServer", args: ["a"] },
    { remotePath: "game.ReplicatedStorage.Ping", method: "OnClientEvent", args: ["b"] },
  ]);
  assert.deepEqual(derived.map((s: any) => s.direction).sort(), ["in", "out"]);
  assert.throws(() => learner.learn(P, { direction: "sideways" }), TypeError);
});

test("MB-34 remoteShadow: nested truncated:true marker flips event-level truncated", async () => {
  const { RemoteShadowStore } = await load("multi/remoteShadow.ts");
  const shadow = new RemoteShadowStore();
  shadow.record({
    remotePath: "game.ReplicatedStorage.RefreshOrderBoard",
    remoteClass: "RemoteEvent",
    direction: "in",
    args: [{ __type: "table", truncated: true, reason: "max depth 4" }],
    gameTime: 4680.6841503,
  });
  shadow.record({
    remotePath: "game.ReplicatedStorage.RefreshOrderBoard",
    remoteClass: "RemoteEvent",
    direction: "in",
    args: [{ __type: "table", rows: [1, 2, 3] }],
    gameTime: 4680.6841503,
  });
  const stored = shadow.query({});
  assert.equal(stored.length, 2);
  assert.equal(stored[0].truncated, true, "nested marker flips the event flag");
  assert.equal(stored[1].truncated, false);
  const recent = shadow.recent("game.ReplicatedStorage.RefreshOrderBoard", { limit: 10 });
  assert.equal(recent.events.some((e: any) => e.truncated === true), true);
});

// ---------------------------------------------------------------------------
// MB-48: imageDiff 1x1 PNGs
// ---------------------------------------------------------------------------

test("MB-48 imageDiff: valid 1x1 PNG variants decode and diff without throwing", async () => {
  const { diffPngBase64, pngBase64ToBytes, decodePng } = await load("analyze/imageDiff.ts");
  // colorType 6 (RGBA) variant whose inflated scanline stream is 3 bytes (short of 5).
  const pngCt6 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=";
  // colorType 4 (gray+alpha) variant.
  const pngCt4 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

  const decoded = decodePng(pngBase64ToBytes(pngCt6));
  assert.equal(decoded.width, 1);
  assert.equal(decoded.height, 1);
  assert.equal(decoded.colorType, 6);

  const decoded4 = decodePng(pngBase64ToBytes(pngCt4));
  assert.equal(decoded4.width, 1);
  assert.equal(decoded4.height, 1);
  assert.equal(decoded4.colorType, 4);

  const same = diffPngBase64(pngCt6, pngCt6);
  assert.equal(same.sameSize, true);
  assert.equal(same.width, 1);
  assert.equal(same.height, 1);
  assert.equal(same.totalPixels, 1);
  assert.equal(same.changedPixels, 0);
  assert.equal(same.pctChanged, 0);
  assert.equal(same.bbox, null);

  const cross = diffPngBase64(pngCt6, pngCt4);
  assert.equal(cross.sameSize, true);
  assert.equal(cross.width, 1);
  assert.equal(cross.height, 1);
  assert.equal(cross.totalPixels, 1);
  assert.equal(typeof cross.changedPixels, "number");
});

// ---------------------------------------------------------------------------
// MB-52: jobRegistry startedAt is null until launch
// ---------------------------------------------------------------------------

test("MB-52 jobRegistry: startedAt null until launch, createdAt distinct, compound marker, cancelOutcome", async () => {
  const { JobRegistry } = await load("multi/jobRegistry.ts");
  let clock = 10_000;
  const calls: any[] = [];
  const reg = new JobRegistry({
    submitJob: async (...args: any[]) => {
      calls.push(args);
      return { ok: true, value: args[0] };
    },
    nowFn: () => clock,
    cooperativeCancel: false,
  });

  // Immediate job: createdAt == startedAt == enqueue time.
  const single = reg.start("scan", { x: 1 });
  const sr = reg.status(single.jobId);
  assert.equal(sr.status, "running");
  assert.equal(sr.createdAt, 10_000);
  assert.equal(sr.startedAt, 10_000);
  await waitFor(() => reg.status(single.jobId).status === "done");

  // Scheduled job: createdAt set now, startedAt null until the timer fires.
  clock = 20_000;
  const delayed = reg.start("later", {}, { delayMs: 25 });
  const dr = reg.status(delayed.jobId);
  assert.equal(dr.status, "scheduled");
  assert.equal(dr.createdAt, 20_000);
  assert.equal(dr.startedAt, null);
  assert.equal(dr.delayMs, 25);
  assert.equal(dr.scheduledFor, 20_025);
  assert.equal(calls.length, 1, "scheduled job not submitted yet");

  clock = 30_000; // advance before the timer fires
  await waitFor(() => reg.status(delayed.jobId).status === "done");
  const launched = reg.status(delayed.jobId);
  assert.equal(launched.createdAt, 20_000, "createdAt stays the enqueue time");
  assert.equal(launched.startedAt, 30_000, "startedAt is the launch time, not enqueue time");
  assert.equal(launched.scheduledFor, 20_025);
  assert.equal(calls.length, 2);

  // Compound jobs advertise compound/stepCount.
  const seq = reg.start("compound", {}, { steps: [{ kind: "step-a" }, { kind: "step-b" }] });
  const srec = reg.status(seq.jobId);
  assert.equal(srec.compound, true);
  assert.equal(srec.stepCount, 2);
  await waitFor(() => reg.status(seq.jobId).status === "done");

  // cancelOutcome gives the same typed not_found symmetry as status/waitFor.
  const unknown = reg.cancelOutcome("job-does-not-exist");
  assert.deepEqual(unknown, { cancelled: false, code: "not_found", status: null, jobId: "job-does-not-exist" });
  assert.equal(reg.status("job-does-not-exist"), null);

  clock = 40_000;
  const cancelMe = reg.start("later2", {}, { delayMs: 1000 });
  const cancelled = reg.cancelOutcome(cancelMe.jobId);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.code, "cancelled");
  assert.equal(cancelled.status, "cancelled");
  const again = reg.cancelOutcome(cancelMe.jobId);
  assert.equal(again.cancelled, false);
  assert.equal(again.code, "already_terminal");
  assert.equal(again.status, "cancelled");
});

// ---------------------------------------------------------------------------
// MB-27: bridge clients[].game is populated from session game identity
// ---------------------------------------------------------------------------

test("MB-27 bridge: clients[].game stays null until game_info reports a place, then carries {placeId,jobId,name}", async () => {
  const { createBridge, extractGameIdentity } = await load("bridge.ts");
  const { createServer } = await import("node:net");

  // Pure extractor rules: anchor required, non-game objects rejected.
  assert.equal(extractGameIdentity({ name: "just a name" }), null);
  assert.equal(extractGameIdentity({ note: "x" }), null);
  assert.equal(extractGameIdentity(null), null);
  assert.equal(extractGameIdentity([1, 2]), null);
  assert.deepEqual(extractGameIdentity({ placeId: 920587237, jobId: "job-1", name: "Work at a Pizza Place" }), {
    placeId: "920587237",
    jobId: "job-1",
    name: "Work at a Pizza Place",
  });
  assert.deepEqual(extractGameIdentity({ game: { placeId: "123", jobId: "j" } }), {
    placeId: "123",
    jobId: "j",
    name: null,
  });

  const TOKEN = "livebug-modules-token";
  process.env.ROBLOX_MCP_TOKEN = TOKEN;
  const realFetch = globalThis.fetch;
  const authedFetch = ((input: any, init?: any) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.includes("127.0.0.1:") && !url.includes("localhost:")) return realFetch(input, init);
    const headers = new Headers(init?.headers);
    if (!headers.has("x-roblox-mcp-token")) headers.set("x-roblox-mcp-token", TOKEN);
    return realFetch(input, { ...init, headers });
  }) as typeof fetch;

  const port: number = await new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const p = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => resolve(p));
    });
  });
  const bridge = createBridge(port);
  await bridge.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const KEY = "Solara#aaa";
    const poll = authedFetch(`${base}/poll?client_key=${encodeURIComponent(KEY)}`);
    await sleep(80);
    const before = bridge.status().clients.find((c: any) => c.clientKey === KEY);
    assert.ok(before);
    assert.equal(before.game, null, "no game identity known yet");

    const jobP = bridge.submitJob("game_info", {}, { clientKey: KEY, timeoutMs: 5000 });
    const pollRes = await poll;
    assert.equal(pollRes.status, 200);
    const job = await pollRes.json();
    assert.equal(job.kind, "game_info");
    const resultRes = await authedFetch(`${base}/result`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: job.id,
        client_key: KEY,
        ok: true,
        value: { placeId: 920587237, gameId: 111, jobId: "job-abc", playerCount: 3, name: "Work at a Pizza Place" },
      }),
    });
    assert.equal(resultRes.status, 200);
    await jobP;

    const after = bridge.status().clients.find((c: any) => c.clientKey === KEY);
    assert.ok(after);
    assert.deepEqual(after.game, { placeId: "920587237", jobId: "job-abc", name: "Work at a Pizza Place" });
    const listed = bridge.listClients().find((c: any) => c.clientKey === KEY);
    assert.deepEqual(listed.game, after.game, "listClients and status agree");

    // A later result without game identity (or a non-game object) must not wipe it.
    const job2P = bridge.submitJob("execute", { code: "return {name='x'}" }, { clientKey: KEY, timeoutMs: 5000 });
    const pollRes2 = await authedFetch(`${base}/poll?client_key=${encodeURIComponent(KEY)}`);
    const job2 = await pollRes2.json();
    await authedFetch(`${base}/result`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: job2.id, client_key: KEY, ok: true, value: { name: "not a game" } }),
    });
    await job2P;
    const still = bridge.status().clients.find((c: any) => c.clientKey === KEY);
    assert.deepEqual(still.game, { placeId: "920587237", jobId: "job-abc", name: "Work at a Pizza Place" });
  } finally {
    await bridge.stop();
    globalThis.fetch = realFetch;
  }
});

// ---------------------------------------------------------------------------
// MB-24: referenceGraph local-variable callees
// ---------------------------------------------------------------------------

test("MB-24 referenceGraph: local-variable callees stay out of the remote ranking + miss caveat", async () => {
  const { buildReferenceGraph, queryRemote, queryScript } = await load("analyze/referenceGraph.ts");
  const source = [
    "local loaded = false",
    "local Clicked = false",
    'local FilterString = ""',
    "local IsNewPlayer = true",
    'game:GetService("Players").PlayerAdded:Connect(function()',
    "  if not loaded then loaded = true end",
    "end)",
    "loaded:FireServer()",
    "Clicked:FireServer()",
    'FilterString:FireServer("x")',
    "IsNewPlayer:FireServer()",
    'game.ReplicatedStorage.Remotes.BuyItem:FireServer("Axe", 5)',
  ].join("\n");
  const graph = buildReferenceGraph({ scripts: [{ path: "s", source }] });
  const sum = graph.summary();
  assert.equal(sum.remoteCalls, 5, "all call sites still counted");
  assert.equal(sum.distinctRemotes, 1, "only the path-qualified remote is ranked");
  assert.equal(sum.localCalleeCalls, 4);
  assert.deepEqual(
    [...sum.excludedLocalCallees].sort(),
    ["Clicked", "FilterString", "IsNewPlayer", "loaded"],
  );

  assert.deepEqual(graph.topRemotes(), [{ name: "BuyItem", calls: 1 }]);
  assert.deepEqual(queryRemote(graph, "loaded"), []);
  assert.deepEqual(queryRemote(graph, "Clicked"), []);
  assert.equal(queryRemote(graph, "BuyItem").length, 1);

  // The local calls remain queryable per script, flagged low confidence.
  const scriptEntry = queryScript(graph, "s");
  assert.equal(scriptEntry.calls.length, 5);
  const localCalls = scriptEntry.calls.filter((c: any) => c.localCallee === true);
  assert.equal(localCalls.length, 4);
  assert.ok(localCalls.every((c: any) => c.confidence === "low"));

  // 0-call remote queries carry an honest partial-corpus caveat.
  const miss = graph.missCaveat("NeverSeenRemote");
  assert.ok(miss && miss.includes("no call sites"));
  assert.ok(miss && miss.includes("partial"));
  assert.ok(miss && miss.includes("not proof"));
  const localMiss = graph.missCaveat("loaded");
  assert.ok(localMiss && localMiss.includes("local-variable callee"));
  assert.equal(graph.missCaveat("BuyItem"), null);
});
