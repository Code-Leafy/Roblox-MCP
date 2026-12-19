// Durability round-trip for probes / remote schemas / shadow seq continuity,
// plus corrupt-section tolerance. Imports from dist (run build first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurabilityStore } from "../dist/multi/durability.js";
import { ProbeRunner } from "../dist/probe/runner.js";
import { PROBES } from "../dist/probe/probes.js";
import { RemoteShadowStore } from "../dist/multi/remoteShadow.js";
import { RemoteSchemaLearner, RemoteSchemaStore } from "../dist/multi/remoteSchema.js";

async function tempDir(): Promise<string> { return mkdtemp(join(tmpdir(), "dur-probes-")); }
async function cleanup(dir: string): Promise<void> { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }); }

function fakeBridge(counter: { calls: number }) {
  return {
    submitJob: async () => {
      counter.calls += 1;
      return { ok: true, value: { ok: true, detail: "ok" } };
    },
  };
}

test("probe seedCache: map seed honored only at matching scanVersion (no submits)", async () => {
  const counter = { calls: 0 };
  const runner = new ProbeRunner({ bridge: fakeBridge(counter) });
  const results: Record<string, string> = {};
  for (const p of PROBES) results[p.name] = p.tier === "presence" ? "pass" : "skipped";
  const seeded = runner.seedCache("client-a", "scan-1", results as never, { ranAt: "2026-01-01T00:00:00.000Z" });
  assert.equal(seeded.ranAt, "2026-01-01T00:00:00.000Z");
  assert.equal(seeded.probes.length, PROBES.length);
  assert.equal(seeded.summary.pass, PROBES.filter((p) => p.tier === "presence").length);

  const hit = await runner.runForClient("client-a", "scan-1");
  assert.equal(counter.calls, 0, "seeded cache hit makes no bridge submits");
  assert.deepEqual(hit, seeded);

  await runner.runForClient("client-a", "scan-2"); // stale version naturally misses
  assert.ok(counter.calls > 0, "different scanVersion re-probes");
});

test("probe exportState -> fresh runner restoreState -> cache hit with same shape", async () => {
  const c1 = { calls: 0 };
  const runnerA = new ProbeRunner({ bridge: fakeBridge(c1) });
  const reportA = await runnerA.runForClient("client-a", "scan-9");
  const exported = runnerA.exportState();
  assert.equal(exported["client-a"]!.scanVersion, "scan-9");
  assert.equal(exported["client-a"]!.results["probe.getgenv"], "pass");
  assert.equal(exported["client-a"]!.ranAt, reportA.ranAt);

  const c2 = { calls: 0 };
  const runnerB = new ProbeRunner({ bridge: fakeBridge(c2) });
  assert.equal(runnerB.restoreState(exported), 1);
  const reportB = await runnerB.runForClient("client-a", "scan-9");
  assert.equal(c2.calls, 0, "restored seed hit makes no submits");
  assert.equal(reportB.probes.length, reportA.probes.length);
  assert.deepEqual(reportB.summary, reportA.summary);
  assert.deepEqual(reportB.probes.map((p) => [p.name, p.tier, p.status]), reportA.probes.map((p) => [p.name, p.tier, p.status]));
});

test("probe onRunComplete hook fires on completed runs (durability save point)", async () => {
  const seen: string[] = [];
  const runner = new ProbeRunner({
    bridge: fakeBridge({ calls: 0 }),
    onRunComplete: (r) => { seen.push(r.clientKey); },
  });
  await runner.runForClient("client-a", "s1");
  assert.deepEqual(seen, ["client-a"]);
  await runner.runForClient("client-a", "s1"); // cache hit: no new run/hook
  assert.deepEqual(seen, ["client-a"]);
});

test("durability round-trip: probes + schemas + shadow persist and restore with seq continuity", async () => {
  const dir = await tempDir();
  try {
    // Build source state.
    const shadowA = new RemoteShadowStore();
    shadowA.record({ remotePath: "ReplicatedStorage.Net", args: ["Ping", 1], clientKey: "c1" });
    shadowA.record({ remotePath: "ReplicatedStorage.Net", args: ["Ping", 2], clientKey: "c1" });
    shadowA.record({ remotePath: "Players.PlayerAdded", remoteClass: "RBXScriptSignal", args: [], direction: "out" });
    const learnerA = new RemoteSchemaLearner({ store: shadowA as never });
    const schemasA = new RemoteSchemaStore();
    assert.ok(schemasA.remember(learnerA.learn()) >= 2);

    const runnerA = new ProbeRunner({ bridge: fakeBridge({ calls: 0 }) });
    await runnerA.runForClient("c1", "scan-x");

    const store = new DurabilityStore({ dir, debounceMs: 10 });
    store.schedule({ shadow: shadowA.exportState(), probes: runnerA.exportState(), schemas: schemasA.exportState() });
    await store.flush();

    const persisted = JSON.parse(await readFile(store.filePath, "utf8"));
    assert.ok(persisted.probes && persisted.schemas && persisted.shadow, "all sections persisted");

    // Fresh instances restore.
    const restored = await new DurabilityStore({ dir, debounceMs: 10 }).restore();
    assert.equal(restored.restored, true, restored.warnings.join("; "));
    const snap = restored.snapshot!;

    const shadowB = new RemoteShadowStore();
    const nShadow = shadowB.restoreState(snap.shadow);
    assert.equal(nShadow, 3);
    assert.deepEqual(shadowB.query(), shadowA.query());
    const nextB = shadowB.record({ remotePath: "ReplicatedStorage.Net", args: ["Ping", 3] });
    assert.equal(nextB.id, 4, "seq continuity: next id = max restored + 1");
    assert.equal(nextB.receivedAtSeq, 4);

    const schemasB = new RemoteSchemaStore();
    assert.ok(schemasB.restoreState(snap.schemas) >= 2);
    const net = schemasB.get("ReplicatedStorage.Net") as { samples: number; args: unknown[] } | null;
    assert.ok(net, "schema present after restore");
    assert.equal(net!.samples, 2);
    assert.deepEqual(schemasB.exportAll(), schemasA.exportAll());

    const c = { calls: 0 };
    const runnerB = new ProbeRunner({ bridge: fakeBridge(c) });
    assert.equal(runnerB.restoreState(snap.probes), 1);
    const report = await runnerB.runForClient("c1", "scan-x");
    assert.equal(c.calls, 0, "probe cache hit after durability restore");
    assert.ok(report.summary.pass > 0);
  } finally {
    await cleanup(dir);
  }
});

test("schema store importAll/exportAll aliases + garbage tolerance", () => {
  const store = new RemoteSchemaStore();
  store.importAll({ schemas: [{ remotePath: "A.B", samples: 3, args: [{ index: 0, types: { string: 3 }, optional: false }] }, { nope: 1 }, null, "x"] });
  assert.equal(store.size, 1);
  assert.deepEqual(store.snapshot(), store.exportAll());
  assert.equal((store.get("A.B") as { samples: number }).samples, 3);
  assert.equal(store.restore([null, 42]), 0);
  assert.equal(store.size, 0, "restore replaces contents");
});

test("corrupt sections tolerated: garbage probes/schemas/shadow ignored, boot unaffected", async () => {
  const dir = await tempDir();
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "state.json"), JSON.stringify({
      schemaVersion: 1,
      savedAt: 1,
      probes: { "c1": { scanVersion: 42, results: "garbage" }, "": null, bad: [1, 2] },
      schemas: "not-a-schema-section",
      shadow: { events: "nope", stats: "nope" },
      watchers: 12345,
    }), "utf8");
    const restored = await new DurabilityStore({ dir, debounceMs: 10 }).restore();
    assert.equal(restored.restored, true, "valid envelope still restores");
    const snap = restored.snapshot!;

    const c = { calls: 0 };
    const runner = new ProbeRunner({ bridge: fakeBridge(c) });
    assert.equal(runner.restoreState(snap.probes), 0, "garbage probe entries seed nothing");
    assert.equal(runner.seedCache("c", "s", null as never).probes.length, 0);

    const schemas = new RemoteSchemaStore();
    assert.equal(schemas.restoreState(snap.schemas), 0);

    const shadow = new RemoteShadowStore();
    assert.equal(shadow.restoreState(snap.shadow), 0);
    assert.equal(shadow.record({ remotePath: "X" }).id, 1, "fresh seq after garbage restore");
  } finally {
    await cleanup(dir);
  }
});
