// Tests for src/multi/jobRegistry.ts + src/multi/watchers.ts.
// Run: npm run build && node --experimental-strip-types --test test/watchers-jobs.test.ts
// Erasable TS only for strip-types. Fake bridges are scripted per job kind.
import { test } from "node:test";
import assert from "node:assert/strict";
import { JobRegistry, JobRegistryError } from "../dist/multi/jobRegistry.js";
import { WatcherEngine, WatcherError } from "../dist/multi/watchers.js";
import type { JobResultLike, SubmitJobFn } from "../dist/multi/jobRegistry.js";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

async function flush(): Promise<void> {
  await sleep(0);
  await Promise.resolve();
}

type Handler = (kind: string, payload: unknown, callIndexForKind: number) => JobResultLike | Promise<JobResultLike>;

function fakeBridge(handler: Handler): { submitJob: SubmitJobFn; calls: Array<{ kind: string; payload: unknown }>; count(kind?: string): number } {
  const calls: Array<{ kind: string; payload: unknown }> = [];
  const perKind = new Map<string, number>();
  const submitJob: SubmitJobFn = (kind, payload) => {
    calls.push({ kind, payload });
    const idx = perKind.get(kind) ?? 0;
    perKind.set(kind, idx + 1);
    return Promise.resolve().then(() => handler(kind, payload, idx));
  };
  return { submitJob, calls, count: (kind?: string) => (kind ? calls.filter((c) => c.kind === kind).length : calls.length) };
}

function seq(values: unknown[]): Handler {
  return (_kind, _payload, idx) => {
    const v = values[Math.min(idx, values.length - 1)];
    return { ok: true, value: v };
  };
}

// ---------------------------------------------------------------------------
// JobRegistry
// ---------------------------------------------------------------------------

test("jobRegistry: start -> done stores result; status is a copy; list newest-first", async () => {
  const fake = fakeBridge(() => ({ ok: true, value: { answer: 42 } }));
  const reg = new JobRegistry({ submitJob: fake.submitJob });
  const { jobId } = reg.start("scan", { deep: true }, { clientKey: "k1" });
  assert.equal(jobId, "job-1");
  assert.equal(reg.status(jobId)?.status, "running");
  await waitFor(() => reg.status(jobId)?.status === "done");
  const rec = reg.status(jobId)!;
  assert.equal(rec.kind, "scan");
  assert.equal(rec.clientKey, "k1");
  assert.deepEqual(rec.result, { answer: 42 });
  assert.equal(rec.truncated, false);
  assert.equal(typeof rec.startedAt, "number");
  assert.equal(typeof rec.finishedAt, "number");
  rec.status = "failed"; // copy: mutation must not leak into the registry
  assert.equal(reg.status(jobId)?.status, "done");

  const a = reg.start("execute", { code: "return 1" }).jobId;
  const b = reg.start("execute", { code: "return 2" }).jobId;
  await waitFor(() => reg.status(b)?.status === "done");
  assert.deepEqual(reg.list().map((r) => r.jobId), [b, a, jobId]);
  assert.deepEqual(reg.list(2).map((r) => r.jobId), [b, a]);
  assert.equal(reg.status("nope"), null);
});

test("jobRegistry: rejection and ok:false both record failed with error", async () => {
  const fake = fakeBridge((kind) => {
    if (kind === "boom") throw new Error("kaboom");
    return { ok: false, error: "lua error" };
  });
  const reg = new JobRegistry({ submitJob: fake.submitJob });
  const j1 = reg.start("boom", {}).jobId;
  const j2 = reg.start("sad", {}).jobId;
  await waitFor(() => reg.status(j1)?.status === "failed" && reg.status(j2)?.status === "failed");
  assert.equal(reg.status(j1)?.error, "kaboom");
  assert.equal(reg.status(j2)?.error, "lua error");
  assert.equal(reg.cancel(j1), false); // already finished
});

test("jobRegistry: cancel abandons — late settlement ignored, best-effort job_cancel fired", async () => {
  let resolveLate: (v: JobResultLike) => void = () => {};
  const pending = new Promise<JobResultLike>((r) => { resolveLate = r; });
  const fake = fakeBridge((kind) => (kind === "job_cancel" ? { ok: true, value: true } : pending));
  const reg = new JobRegistry({ submitJob: fake.submitJob });
  const { jobId } = reg.start("execute", { code: "while true do end" });
  assert.equal(reg.cancel(jobId), true);
  assert.equal(reg.cancel(jobId), false); // already cancelled
  assert.equal(fake.count("job_cancel"), 1);
  resolveLate({ ok: true, value: "late" });
  await flush();
  await sleep(10);
  const rec = reg.status(jobId)!;
  assert.equal(rec.status, "cancelled");
  assert.equal(rec.result, undefined);
});

test("jobRegistry: oversize result truncated with marker; cap evicts oldest finished", async () => {
  const big = "x".repeat(500);
  const fake = fakeBridge(() => ({ ok: true, value: big }));
  const reg = new JobRegistry({ submitJob: fake.submitJob, maxResultBytes: 64, maxStored: 2 });
  const j1 = reg.start("big", {}).jobId;
  await waitFor(() => reg.status(j1)?.status === "done");
  const rec = reg.status(j1)!;
  assert.equal(rec.truncated, true);
  const marker = rec.result as { truncated: boolean; estimatedBytes: number; preview: string };
  assert.equal(marker.truncated, true);
  assert.ok(marker.estimatedBytes > 64);
  assert.ok(marker.preview.length <= 64);

  const j2 = reg.start("big", {}).jobId;
  const j3 = reg.start("big", {}).jobId;
  await waitFor(() => reg.status(j3)?.status === "done");
  await flush();
  assert.equal(reg.list().length, 2); // oldest finished evicted beyond cap
  assert.equal(reg.status(j1), null);
  assert.deepEqual(reg.list().map((r) => r.jobId), [j3, j2]);
  assert.equal(reg.prune(), 0); // auto-prune already enforced the cap
});

test("jobRegistry: restore converts persisted running records to failed/interrupted_by_restart (no zombie, no silent drop)", () => {
  const reg = new JobRegistry({ submitJob: async () => ({ ok: true, value: 1 }), nowFn: () => 9999 });
  const n = reg.restoreState({
    counter: 7,
    records: [
      { jobId: "job-5", kind: "scan", status: "running", startedAt: 100, truncated: false },
      { jobId: "job-6", kind: "scan", status: "running", startedAt: 200, finishedAt: 250, truncated: false, clientKey: "c1" },
      { jobId: "job-7", kind: "scan", status: "done", startedAt: 300, finishedAt: 400, truncated: false, result: 42 },
      { jobId: "job-8", kind: "scan", status: "bogus", startedAt: 300, truncated: false },
    ],
  });
  assert.equal(n, 3); // bogus skipped; both running converted and counted
  const r5 = reg.status("job-5")!;
  assert.equal(r5.status, "failed");
  assert.equal(r5.error, "interrupted_by_restart");
  assert.equal(r5.finishedAt, 9999); // stamped at restore via injected clock
  assert.equal(reg.status("job-6")!.status, "failed");
  assert.equal(reg.status("job-6")!.error, "interrupted_by_restart");
  assert.equal(reg.status("job-6")!.finishedAt, 250); // persisted finishedAt preserved
  assert.equal(reg.status("job-6")!.clientKey, "c1");
  assert.equal(reg.status("job-7")!.status, "done");
  assert.equal(reg.status("job-8"), null);
  assert.equal(reg.cancel("job-5"), false); // terminal, not cancellable zombie
  assert.equal(reg.start("scan", {}).jobId, "job-8"); // counter advanced past restored ids/counter
});

test("jobRegistry: invalid kind / missing submitter throw typed errors", () => {
  const reg = new JobRegistry({ submitJob: async () => ({ ok: true }) });
  assert.throws(() => reg.start("", {}), (e: unknown) => e instanceof JobRegistryError && e.code === "invalid_job");
  assert.throws(() => new JobRegistry({}), (e: unknown) => e instanceof JobRegistryError);
  assert.throws(() => new JobRegistry({ submitJob: async () => ({ ok: true }), maxStored: 0 }), (e: unknown) => e instanceof JobRegistryError);
});

// ---------------------------------------------------------------------------
// WatcherEngine
// ---------------------------------------------------------------------------

test("watchers: property_change emits once per real change, not on repeats", async (t) => {
  const fake = fakeBridge(seq([10, 10, 20, 20, 30]));
  const engine = new WatcherEngine({ bridge: fake, minIntervalMs: 10 });
  t.after(() => engine.stopAll());
  const { watcherId } = engine.start({ type: "property_change", path: "Workspace.Part", property: "Transparency", intervalMs: 15 });
  await waitFor(() => {
    const evs = engine.events(watcherId).events;
    return evs.length >= 2;
  });
  await waitFor(() => fake.count("instance_properties") >= 7); // several more polls at the repeated final value (deadline, not fixed sleep)
  const { events, truncated } = engine.events(watcherId);
  assert.equal(truncated, false);
  assert.equal(events.length, 2); // 10->20 and 20->30 only; baseline+repeats silent
  assert.deepEqual(events.map((e) => e.kind), ["change", "change"]);
  const d0 = events[0]!.data as { previous: unknown; value: unknown; property: string };
  assert.equal(d0.previous, 10);
  assert.equal(d0.value, 20);
  assert.equal(d0.property, "Transparency");
  assert.equal(events[0]!.watcherId, watcherId);
  const summary = engine.list()[0]!;
  assert.equal(summary.type, "property_change");
  assert.equal(summary.status, "running");
  assert.equal(summary.events, 2);
  assert.equal(typeof summary.lastPollAt, "number");
  assert.ok(fake.count("instance_properties") >= 5);
  const payload = fake.calls.find((c) => c.kind === "instance_properties")?.payload as { path: string; properties: string[] };
  assert.equal(payload.path, "Workspace.Part");
  assert.deepEqual(payload.properties, ["Transparency"]);
});

test("watchers: remote_activity records a sample per poll with windowMs=interval", async (t) => {
  const fake = fakeBridge((kind) => {
    assert.equal(kind, "remote_spy_poll");
    return { ok: true, value: [{ remotePath: "RS.Ping" }] };
  });
  const engine = new WatcherEngine({ bridge: fake, minIntervalMs: 10 });
  t.after(() => engine.stopAll());
  const { watcherId } = engine.start({ type: "remote_activity", intervalMs: 15 });
  await waitFor(() => engine.events(watcherId).events.length >= 2);
  const evs = engine.events(watcherId).events;
  assert.ok(evs.every((e) => e.kind === "sample"));
  const d = evs[0]!.data as { windowMs: number; data: unknown };
  assert.equal(d.windowMs, 15);
  assert.deepEqual(d.data, [{ remotePath: "RS.Ping" }]);
  const payload = fake.calls[0]!.payload as { windowMs: number };
  assert.equal(payload.windowMs, 15);
});

test("watchers: predicate emits on flips only", async (t) => {
  const fake = fakeBridge(seq([false, false, true, true, false]));
  const engine = new WatcherEngine({ bridge: fake, minIntervalMs: 10 });
  t.after(() => engine.stopAll());
  const { watcherId } = engine.start({ type: "predicate", code: "return game:IsLoaded()", intervalMs: 15 });
  await waitFor(() => engine.events(watcherId).events.length >= 2);
  await sleep(60);
  const evs = engine.events(watcherId).events;
  assert.equal(evs.length, 2);
  assert.deepEqual(evs.map((e) => (e.data as { previous: boolean; value: boolean }).value), [true, false]);
  assert.ok(fake.calls.every((c) => c.kind === "execute"));
});

test("watchers: stop halts polls (call count frozen) and repeat stop is false", async (t) => {
  const fake = fakeBridge(seq([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
  const engine = new WatcherEngine({ bridge: fake, minIntervalMs: 10 });
  const { watcherId } = engine.start({ type: "property_change", path: "P", property: "X", intervalMs: 15 });
  await waitFor(() => fake.count() >= 3);
  assert.equal(engine.stop(watcherId), true);
  t.after(() => engine.stopAll());
  const frozen = fake.count();
  await sleep(90);
  assert.equal(fake.count(), frozen);
  assert.equal(engine.stop(watcherId), false);
  assert.equal(engine.list()[0]!.status, "stopped");
  // events still readable after stop
  assert.ok(Array.isArray(engine.events(watcherId).events));
});

test("watchers: consecutive identical errors collapse into one event with count", async (t) => {
  const fake = fakeBridge(() => { throw new Error("client offline-ish"); });
  const engine = new WatcherEngine({ bridge: fake, minIntervalMs: 10 });
  t.after(() => engine.stopAll());
  const { watcherId } = engine.start({ type: "predicate", code: "return true", intervalMs: 15 });
  await waitFor(() => fake.count() >= 4);
  await sleep(40);
  const evs = engine.events(watcherId).events;
  assert.equal(evs.length, 1);
  assert.equal(evs[0]!.kind, "error");
  const d = evs[0]!.data as { error: string; count: number };
  assert.equal(d.error, "client offline-ish");
  assert.ok(d.count >= 3, `expected collapsed count >= 3, got ${d.count}`);
  assert.equal(engine.list()[0]!.lastError, "client offline-ish");
});

test("watchers: event ring cap evicts oldest and reports truncated sinceId window", async (t) => {
  let n = 0;
  const fake = fakeBridge(() => ({ ok: true, value: ++n }));
  const engine = new WatcherEngine({ bridge: fake, minIntervalMs: 10, eventCapPerWatcher: 3 });
  t.after(() => engine.stopAll());
  const { watcherId } = engine.start({ type: "property_change", path: "P", property: "X", intervalMs: 12 });
  await waitFor(() => fake.count() >= 8);
  await sleep(30);
  const all = engine.events(watcherId);
  assert.ok(all.events.length <= 3);
  const fromStart = engine.events(watcherId, { sinceId: 0 });
  assert.equal(fromStart.truncated, true); // ids 1.. evicted from the ring
  const tail = engine.events(watcherId, { sinceId: all.events[all.events.length - 1]!.id });
  assert.equal(tail.truncated, false);
  const limited = engine.events(watcherId, { limit: 1 });
  assert.equal(limited.events.length, 1);
});

test("watchers: in-flight guard skips ticks while a poll is pending", async (t) => {
  const fake = fakeBridge(async () => {
    await sleep(45);
    return { ok: true, value: true };
  });
  const engine = new WatcherEngine({ bridge: fake, minIntervalMs: 10 });
  t.after(() => engine.stopAll());
  engine.start({ type: "predicate", code: "return true", intervalMs: 10 });
  await sleep(160);
  // 10ms interval but ~45ms polls: far fewer calls than ticks would give.
  assert.ok(fake.count() <= 5, `expected in-flight guard to bound calls, got ${fake.count()}`);
  assert.ok(fake.count() >= 2);
});

test("watchers: invalid specs throw typed WatcherError; maxWatchers enforced; unknown events id throws", async (t) => {
  const fake = fakeBridge(() => ({ ok: true, value: 1 }));
  const engine = new WatcherEngine({ bridge: fake, minIntervalMs: 10, maxWatchers: 1 });
  t.after(() => engine.stopAll());
  const bad = (spec: unknown) =>
    assert.throws(
      () => engine.start(spec as never),
      (e: unknown) => e instanceof WatcherError && e.code === "invalid_spec",
    );
  bad({});
  bad({ type: "nope" });
  bad({ type: "property_change", property: "X" });
  bad({ type: "property_change", path: "P" });
  bad({ type: "predicate" });
  bad({ type: "predicate", code: "return true", intervalMs: 5 }); // below minIntervalMs
  const { watcherId } = engine.start({ type: "remote_activity", intervalMs: 15 });
  assert.throws(
    () => engine.start({ type: "remote_activity", intervalMs: 15 }),
    (e: unknown) => e instanceof WatcherError && e.code === "max_watchers",
  );
  assert.throws(
    () => engine.events("watcher-999"),
    (e: unknown) => e instanceof WatcherError && e.code === "not_found",
  );
  assert.equal(engine.stop(watcherId), true);
});

test("watchers: resumeOnRestart round-trip resumes flagged w/ baseline-only first poll, unflagged stays dormant", async (t) => {
  const fakeA = fakeBridge((_k, payload) => ({ ok: true, value: { Health: (payload as { path: string }).path === "P1" ? 100 : 7 } }));
  const a = new WatcherEngine({ bridge: fakeA, minIntervalMs: 10 });
  const flagged = a.start({ type: "property_change", path: "P1", property: "Health", intervalMs: 15, resumeOnRestart: true }).watcherId;
  const plain = a.start({ type: "property_change", path: "P2", property: "Health", intervalMs: 15 }).watcherId;
  assert.equal(a.list().find((w) => w.id === flagged)!.resumeOnRestart, true);
  assert.equal(a.list().find((w) => w.id === plain)!.resumeOnRestart, false); // default false
  await waitFor(() => fakeA.count() >= 2);
  await sleep(20);
  a.stopAll();
  const exported = a.exportState();
  assert.equal(exported.watchers.find((w) => w.id === flagged)!.spec.resumeOnRestart, true);
  assert.equal(exported.watchers.find((w) => w.id === plain)!.spec.resumeOnRestart, false);

  // Fresh engine/bridge: P1 jumps to 999 on first post-restore poll (must be baseline, no event), then 1000 (one change).
  let p1Calls = 0;
  const fakeB = fakeBridge((_k, payload) => {
    const path = (payload as { path: string }).path;
    if (path === "P1") { p1Calls += 1; return { ok: true, value: { Health: p1Calls === 1 ? 999 : 1000 } }; }
    return { ok: true, value: { Health: 7 } };
  });
  const b = new WatcherEngine({ bridge: fakeB, minIntervalMs: 10 });
  t.after(() => b.stopAll());
  const result = b.restoreState(exported);
  assert.equal(result, 2); // plain number primitive (strict equality)
  assert.equal(b.lastRestoreSummary.restored, 2);
  assert.deepEqual(b.lastRestoreSummary.resumed, [flagged]);
  assert.deepEqual(b.lastRestoreSummary.stayedStopped, [plain]);
  const lb = b.list();
  assert.equal(lb.find((w) => w.id === flagged)!.status, "running");
  assert.equal(lb.find((w) => w.id === flagged)!.resumeOnRestart, true);
  assert.equal(lb.find((w) => w.id === plain)!.status, "stopped");
  await waitFor(() => b.events(flagged).events.length >= 1 && p1Calls >= 3); // 999 baseline + 1000 change + a repeat poll (deadline, not fixed sleep)
  const evs = b.events(flagged).events;
  assert.equal(evs.length, 1); // only 999->1000; 100(A)->999 jump swallowed as new baseline
  assert.deepEqual(evs[0]!.data, { path: "P1", property: "Health", previous: 999, value: 1000 });
  assert.ok(p1Calls >= 3, `flagged resumed polling, got ${p1Calls}`);
  assert.equal(fakeB.calls.filter((c) => (c.payload as { path?: string }).path === "P2").length, 0); // dormant
});

test("watchers: resumeOnRestart invalid type rejected on start and skipped on restore", async (t) => {
  const fake = fakeBridge(() => ({ ok: true, value: 1 }));
  const engine = new WatcherEngine({ bridge: fake, minIntervalMs: 10 });
  t.after(() => engine.stopAll());
  for (const badFlag of ["yes", 1, null]) {
    assert.throws(
      () => engine.start({ type: "predicate", code: "return true", intervalMs: 15, resumeOnRestart: badFlag } as never),
      (e: unknown) => e instanceof WatcherError && e.code === "invalid_spec",
    );
  }
  const bogus = {
    counter: 1,
    watchers: [{ id: "watcher-1", spec: { type: "predicate", code: "return true", intervalMs: 15, resumeOnRestart: "yes" }, status: "running", events: [], nextEventId: 1, lastPollAt: null }],
  };
  const result = engine.restoreState(bogus);
  assert.equal(result, 0);
  assert.deepEqual(engine.lastRestoreSummary.resumed, []);
  assert.deepEqual(engine.lastRestoreSummary.stayedStopped, []);
  await sleep(40);
  assert.equal(fake.count(), 0);
});

test("watchers: default min interval is 250ms", () => {
  const fake = fakeBridge(() => ({ ok: true, value: true }));
  const engine = new WatcherEngine({ bridge: fake });
  assert.throws(
    () => engine.start({ type: "predicate", code: "return true", intervalMs: 100 }),
    (e: unknown) => e instanceof WatcherError,
  );
  engine.stopAll();
});
