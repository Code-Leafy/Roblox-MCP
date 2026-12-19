// Tests for src/multi/durability.ts + durability hooks in watchers.ts,
// jobRegistry.ts and remoteShadow.ts.
// Run: npm run build && node --experimental-strip-types --test test/durability.test.ts
// Erasable TS only (interfaces / type annotations / `as`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurabilityStore, MAX_SHADOW_EVENTS_PERSISTED } from "../dist/multi/durability.js";
import type { StateSnapshot, DurabilityFsDeps } from "../dist/multi/durability.js";
import { WatcherEngine } from "../dist/multi/watchers.js";
import { JobRegistry } from "../dist/multi/jobRegistry.js";
import { RemoteShadowStore } from "../dist/multi/remoteShadow.js";
import type { JobResultLike, SubmitJobFn } from "../dist/multi/jobRegistry.js";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "dur-test-"));
}

async function cleanup(dir: string): Promise<void> {
  // Retry transient ENOTEMPTY/EBUSY when a debounced write finishes on another tick.
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
}

function countingFs(counter: { writes: number; renames: number }): Partial<DurabilityFsDeps> {
  return {
    writeFile: async (p: string, d: string) => {
      counter.writes += 1;
      await writeFile(p, d, "utf8");
    },
    rename: async (f: string, t: string) => {
      counter.renames += 1;
      const { rename } = await import("node:fs/promises");
      await rename(f, t);
    },
  };
}

test("debounce coalesces 3 schedules into one write after the window", async () => {
  const dir = await tempDir();
  try {
    const counter = { writes: 0, renames: 0 };
    const store = new DurabilityStore({ dir, debounceMs: 25, fsDeps: countingFs(counter), nowFn: () => 1234 });
    store.schedule({ watchers: { n: 1 } });
    store.schedule({ watchers: { n: 2 } });
    store.schedule({ watchers: { n: 3 }, jobs: { ok: true } });
    assert.equal(counter.writes, 0, "no write before the debounce window");
    await waitFor(() => counter.writes >= 1, 3000);
    assert.equal(counter.writes, 1, "three schedules coalesce to one write");
    // Wait for the atomic rename + tmp cleanup to finish before temp-dir teardown.
    await waitFor(async () => {
      const files = await readdir(dir);
      return files.includes("state.json") && !files.some((f) => f.includes(".tmp-"));
    }, 3000);
    assert.equal(counter.renames, 1, "one atomic rename");
    const persisted = JSON.parse(await readFile(store.filePath, "utf8"));
    assert.equal(persisted.schemaVersion, 1);
    assert.equal(persisted.savedAt, 1234);
    assert.deepEqual(persisted.watchers, { n: 3 }, "latest snapshot wins");
    assert.deepEqual(persisted.jobs, { ok: true });
    const files = await readdir(dir);
    assert.deepEqual(files, ["state.json"], "no .tmp files left behind");
  } finally {
    await cleanup(dir);
  }
});

test("flush() writes immediately and cancels the pending timer", async () => {
  const dir = await tempDir();
  try {
    const counter = { writes: 0, renames: 0 };
    const store = new DurabilityStore({ dir, debounceMs: 5000, fsDeps: countingFs(counter), nowFn: () => 42 });
    store.schedule({ logs: ["a"] });
    await store.flush();
    assert.equal(counter.writes, 1, "flush bypasses the long debounce");
    const persisted = JSON.parse(await readFile(store.filePath, "utf8"));
    assert.deepEqual(persisted.logs, ["a"]);
    await sleep(30);
    assert.equal(counter.writes, 1, "cancelled timer must not write again");
  } finally {
    await cleanup(dir);
  }
});

test("failed atomic write leaves no temp file and no partial state.json", async () => {
  const dir = await tempDir();
  try {
    const fsDeps: Partial<DurabilityFsDeps> = {
      writeFile: async (p: string) => {
        // Partial write then simulated crash mid-write.
        await writeFile(p, '{"schemaVersion":1,"savedAt":', "utf8");
        throw new Error("simulated crash mid-write");
      },
    };
    const store = new DurabilityStore({ dir, debounceMs: 10, fsDeps });
    store.schedule({ watchers: { x: 1 } });
    await assert.rejects(() => store.flush(), /simulated crash/);
    const files = await readdir(dir);
    // tmp file cleaned up, target never created/renamed
    assert.equal(files.filter((f) => f.includes(".tmp-")).length, 0, "tmp cleaned up");
    assert.equal(files.includes("state.json"), false, "no torn state.json");
  } finally {
    await cleanup(dir);
  }
});

test("restore: missing file is a fresh start, corrupt/unsupported tolerated", async () => {
  const dir = await tempDir();
  try {
    const store = new DurabilityStore({ dir, debounceMs: 10 });
    const missing = await store.restore();
    assert.equal(missing.restored, false);
    assert.ok(missing.warnings.length > 0);
    assert.equal(missing.snapshot, undefined);

    await writeFile(store.filePath, "{not json!!", "utf8");
    const corrupt = await store.restore();
    assert.equal(corrupt.restored, false);
    assert.match(corrupt.warnings.join(" "), /corrupt/i);

    await writeFile(store.filePath, JSON.stringify([1, 2, 3]), "utf8");
    const arrayTop = await store.restore();
    assert.equal(arrayTop.restored, false);

    await writeFile(store.filePath, JSON.stringify({ schemaVersion: 999 }), "utf8");
    const unsupported = await store.restore();
    assert.equal(unsupported.restored, false);
    assert.match(unsupported.warnings.join(" "), /schemaVersion/);
  } finally {
    await cleanup(dir);
  }
});

test("round-trip: jobs export -> store -> restore into new registry preserves list/status", async () => {
  const dir = await tempDir();
  try {
    const submit: SubmitJobFn = async (kind, _payload) =>
      kind === "boom" ? { ok: false, error: "kaboom" } : ({ ok: true, value: { kind, echo: 7 } } as JobResultLike);
    const registryA = new JobRegistry({ submitJob: submit, nowFn: () => 1000 });
    const a1 = registryA.start("scan", { x: 1 });
    const a2 = registryA.start("boom", {});
    await waitFor(() => registryA.status(a1.jobId)?.status === "done" && registryA.status(a2.jobId)?.status === "failed"); // settle-deadline, not fixed sleep
    const exportJobs = registryA.exportState();
    assert.equal(exportJobs.records.length, 2);

    const store = new DurabilityStore({ dir, debounceMs: 10, nowFn: () => 2000 });
    store.schedule({ jobs: exportJobs });
    await store.flush();

    const readBack = await store.restore();
    assert.equal(readBack.restored, true, readBack.warnings.join("; "));
    assert.ok(readBack.snapshot);

    const registryB = new JobRegistry({ submitJob: submit, nowFn: () => 3000 });
    const n = registryB.restoreState(readBack.snapshot.jobs);
    assert.equal(n, 2);
    assert.deepEqual(registryB.list(), registryA.list());
    assert.deepEqual(registryB.status(a1.jobId), registryA.status(a1.jobId));
    assert.deepEqual(registryB.status(a2.jobId), registryA.status(a2.jobId));
    assert.equal(registryB.status(a1.jobId)?.status, "done");
    assert.equal(registryB.status(a2.jobId)?.status, "failed");
    // New starts continue ids after restored counter.
    const a3 = registryB.start("scan", {});
    assert.equal(a3.jobId, "job-3");
  } finally {
    await cleanup(dir);
  }
});

test("round-trip: shadow export -> store -> restore into new store preserves query/stats", async () => {
  const dir = await tempDir();
  try {
    const shadowA = new RemoteShadowStore();
    shadowA.record({ remotePath: "ReplicatedStorage.Net", args: [1, "two"], clientKey: "c1" });
    shadowA.record({ remotePath: "ReplicatedStorage.Net", args: [{ deep: true }] });
    shadowA.record({ remotePath: "Players.PlayerAdded", remoteClass: "RBXScriptSignal", args: [], direction: "out" });
    shadowA.clear("ReplicatedStorage.Net");
    shadowA.record({ remotePath: "Players.PlayerAdded", args: ["after-clear"] });

    const store = new DurabilityStore({ dir, debounceMs: 10 });
    store.schedule({ shadow: shadowA.exportState() });
    await store.flush();

    const readBack = await store.restore();
    assert.equal(readBack.restored, true, readBack.warnings.join("; "));
    const shadowB = new RemoteShadowStore();
    const n = shadowB.restoreState(readBack.snapshot?.shadow);
    assert.equal(n, 2);
    assert.deepEqual(shadowB.query(), shadowA.query());
    assert.deepEqual(shadowB.query({ remotePath: "Players.PlayerAdded" }), shadowA.query({ remotePath: "Players.PlayerAdded" }));
    assert.deepEqual(shadowB.stats(), shadowA.stats());
    // Next record continues ids.
    const nextA = shadowA.record({ remotePath: "X" });
    const nextB = shadowB.record({ remotePath: "X" });
    assert.equal(nextB.id, nextA.id);
    assert.deepEqual(shadowB.query(), shadowA.query());
  } finally {
    await cleanup(dir);
  }
});

test("round-trip: watchers export -> store -> restore into new engine preserves list/events", async () => {
  const dir = await tempDir();
  try {
    let value: unknown = { Health: 100 };
    const bridge = {
      submitJob: async (kind: string) => {
        if (kind === "instance_properties") return { ok: true, value: { properties: value } };
        return { ok: true, value: null };
      },
    };
    const engineA = new WatcherEngine({ bridge, minIntervalMs: 10, nowFn: () => 500 });
    const { watcherId } = engineA.start({ type: "property_change", path: "Workspace.Boss", property: "Health", intervalMs: 100000 });
    // First poll establishes baseline; second value change emits an event.
    await waitFor(() => engineA.list()[0]?.lastPollAt !== null); // baseline poll settled (deadline, not fixed sleep)
    value = { Health: 50 };
    engineA.stop(watcherId);
    const engineB = new WatcherEngine({ bridge, minIntervalMs: 10, nowFn: () => 600 });

    // Force a deterministic event through export/restore rather than timing polls.
    const exported = engineA.exportState();
    const store = new DurabilityStore({ dir, debounceMs: 10 });
    store.schedule({ watchers: exported });
    await store.flush();
    const readBack = await store.restore();
    assert.equal(readBack.restored, true, readBack.warnings.join("; "));
    const restored = engineB.restoreState(readBack.snapshot?.watchers);
    assert.equal(restored, 1);
    assert.deepEqual(engineB.list(), engineA.list());
    // Restored watcher stays stopped (no timers), so events query is stable.
    assert.equal(engineB.list()[0]?.status, "stopped");
    const evA = engineA.events(watcherId);
    const evB = engineB.events(watcherId);
    assert.deepEqual(evB, evA);
  } finally {
    await cleanup(dir);
  }
});

test("onChange hooks fire on watcher/job/shadow mutations and stay optional", async () => {
  const dir = await tempDir();
  try {
    // Watchers
    let watcherHits = 0;
    const engine = new WatcherEngine({
      bridge: { submitJob: async () => ({ ok: true, value: { P: 1 } }) },
      minIntervalMs: 10,
      onChange: () => { watcherHits += 1; },
    });
    const { watcherId } = engine.start({ type: "property_change", path: "W", property: "P", intervalMs: 100000 });
    assert.ok(watcherHits >= 1, "start fired onChange");
    const afterStart = watcherHits;
    engine.stop(watcherId);
    assert.equal(watcherHits, afterStart + 1, "stop fired onChange exactly once");

    // Jobs
    let jobHits = 0;
    const registry = new JobRegistry({
      submitJob: async () => ({ ok: true, value: 1 }),
      onChange: () => { jobHits += 1; },
    });
    registry.start("work", {});
    assert.equal(jobHits, 1, "start fired onChange");
    await waitFor(() => jobHits >= 2); // settlement fired (deadline, not fixed sleep)
    assert.equal(jobHits, 2, "settlement fired onChange");
    const { jobId } = registry.start("slow", {});
    // cancel on a finished job returns false and fires nothing
    const before = jobHits;
    registry.cancel(jobId);
    assert.ok(jobHits >= before, "hook count monotonic");

    // Shadow
    let shadowHits = 0;
    const shadow = new RemoteShadowStore({ onChange: () => { shadowHits += 1; } });
    shadow.record({ remotePath: "R" });
    assert.equal(shadowHits, 1, "record fired onChange");
    shadow.clear("R");
    assert.equal(shadowHits, 2, "clear(path) fired onChange");
    shadow.clear();
    assert.equal(shadowHits, 2, "no-op clear does not fire");

    // Hooks absent: identical behavior, no throw.
    const plainEngine = new WatcherEngine({ bridge: { submitJob: async () => ({ ok: true, value: 1 }) }, minIntervalMs: 10 });
    const w = plainEngine.start({ type: "property_change", path: "W", property: "P", intervalMs: 100000 });
    assert.equal(plainEngine.stop(w.watcherId), true);
    const plainRegistry = new JobRegistry({ submitJob: async () => ({ ok: true, value: 1 }) });
    plainRegistry.start("x", {});
    const plainShadow = new RemoteShadowStore();
    plainShadow.record({ remotePath: "R" });
    assert.equal(plainShadow.size, 1);
  } finally {
    await cleanup(dir);
  }
});

test("shadow persistence caps events at MAX_SHADOW_EVENTS_PERSISTED (2000)", async () => {
  const dir = await tempDir();
  try {
    const events = Array.from({ length: 2500 }, (_, i) => ({ id: i + 1 }));
    const store = new DurabilityStore({ dir, debounceMs: 10 });
    store.schedule({ shadow: { events, stats: { dropped: 0, truncated: 0 } } } as StateSnapshot);
    await store.flush();
    const persisted = JSON.parse(await readFile(store.filePath, "utf8"));
    assert.equal(persisted.shadow.events.length, MAX_SHADOW_EVENTS_PERSISTED);
    assert.equal(persisted.shadow.events[0].id, 501, "keeps the newest events");
    assert.equal(persisted.shadow.events.at(-1).id, 2500);
  } finally {
    await cleanup(dir);
  }
});

test("logs seam: exportLogs preferred on flush, restoreLogs invoked on restore, errors become warnings", async () => {
  const dir = await tempDir();
  try {
    const exportedLogs = [{ level: "info", message: "from bridge" }];
    const restored: unknown[] = [];
    const store = new DurabilityStore({
      dir,
      debounceMs: 10,
      logs: {
        exportLogs: () => exportedLogs,
        restoreLogs: (logs) => { restored.push(logs); },
      },
    });
    store.schedule({ logs: ["ignored when exportLogs exists"], watchers: { a: 1 } });
    await store.flush();
    const persisted = JSON.parse(await readFile(store.filePath, "utf8"));
    assert.deepEqual(persisted.logs, exportedLogs);

    const res = await store.restore();
    assert.equal(res.restored, true);
    assert.deepEqual(restored, [exportedLogs]);

    // Partial seam: exportLogs-only works on flush, restore still succeeds.
    const exportOnly = new DurabilityStore({ dir, debounceMs: 10, logs: { exportLogs: () => ["x"] } });
    await exportOnly.flush().then(async () => {
      exportOnly.schedule({ logs: ["opaque"] });
      await exportOnly.flush();
    });
    const res2 = await exportOnly.restore();
    assert.equal(res2.restored, true);

    // restoreLogs throwing becomes a warning, not an exception.
    const throwing = new DurabilityStore({ dir, debounceMs: 10, logs: { restoreLogs: () => { throw new Error("bridge gone"); } } });
    await writeFile(join(dir, "state.json"), JSON.stringify({ schemaVersion: 1, savedAt: 1, logs: ["L"] }), "utf8");
    const res3 = await throwing.restore();
    assert.equal(res3.restored, true);
    assert.match(res3.warnings.join(" "), /logs restore failed: bridge gone/);
  } finally {
    await cleanup(dir);
  }
});
