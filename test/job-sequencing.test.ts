// Tests for compound (sequential steps) + scheduled (delayMs) jobs in
// src/multi/jobRegistry.ts.
// Run: npm.cmd run build && node --experimental-strip-types --test test/job-sequencing.test.ts
// Erasable TS only for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { JobRegistry, JobRegistryError } from "../dist/multi/jobRegistry.js";
import type { JobResultLike, SubmitJobFn, JobStep } from "../dist/multi/jobRegistry.js";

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

interface Call {
  kind: string;
  payload: unknown;
  opts?: { clientKey?: string; timeoutMs?: number };
}

type Handler = (kind: string, payload: unknown, opts?: { clientKey?: string; timeoutMs?: number }) => JobResultLike | Promise<JobResultLike>;

function fakeBridge(handler: Handler): { submitJob: SubmitJobFn; calls: Call[]; kinds(): string[] } {
  const calls: Call[] = [];
  const submitJob: SubmitJobFn = (kind, payload, opts) => {
    calls.push({ kind, payload, ...(opts !== undefined ? { opts } : {}) });
    return Promise.resolve().then(() => handler(kind, payload, opts));
  };
  return { submitJob, calls, kinds: () => calls.map((c) => c.kind) };
}

// ---------------------------------------------------------------------------
// Compound sequences
// ---------------------------------------------------------------------------

test("sequence: steps run strictly in order, results collected, overall done", async () => {
  const order: string[] = [];
  const fake = fakeBridge(async (kind, payload) => {
    order.push(`start:${kind}`);
    await sleep(kind === "one" ? 20 : 1);
    order.push(`end:${kind}`);
    return { ok: true, value: { kind, payload } };
  });
  const reg = new JobRegistry({ submitJob: fake.submitJob });
  const steps: JobStep[] = [
    { kind: "one", payload: { n: 1 } },
    { kind: "two", payload: { n: 2 }, clientKey: "step-key" },
    { kind: "three" },
  ];
  const { jobId } = reg.start("batch", { top: true }, { steps, clientKey: "job-key", timeoutMs: 500 });
  const rec0 = reg.status(jobId)!;
  assert.equal(rec0.status, "running");
  assert.deepEqual(rec0.steps, []);
  await waitFor(() => reg.status(jobId)?.status === "done");

  // Sequential: no step starts before the previous one has settled.
  assert.deepEqual(order, ["start:one", "end:one", "start:two", "end:two", "start:three", "end:three"]);
  assert.deepEqual(fake.kinds(), ["one", "two", "three"]);
  // Client key override + inheritance; timeoutMs propagated to each step.
  assert.equal(fake.calls[0]!.opts?.clientKey, "job-key");
  assert.equal(fake.calls[1]!.opts?.clientKey, "step-key");
  assert.equal(fake.calls[2]!.opts?.clientKey, "job-key");
  assert.ok(fake.calls.every((c) => c.opts?.timeoutMs === 500));
  assert.deepEqual(fake.calls[0]!.payload, { n: 1 });
  assert.deepEqual(fake.calls[2]!.payload, {});

  const rec = reg.status(jobId)!;
  assert.equal(rec.result, undefined); // the step list is the result
  assert.equal(rec.truncated, false);
  assert.equal(typeof rec.finishedAt, "number");
  assert.deepEqual(rec.steps, [
    { index: 0, kind: "one", ok: true, result: { kind: "one", payload: { n: 1 } } },
    { index: 1, kind: "two", ok: true, result: { kind: "two", payload: { n: 2 } } },
    { index: 2, kind: "three", ok: true, result: { kind: "three", payload: {} } },
  ]);
  // The record is a copy: mutating steps must not leak.
  rec.steps!.push({ index: 9, kind: "x", ok: true });
  assert.equal(reg.status(jobId)!.steps!.length, 3);
});

test("sequence: continue-on-error is the default — failed step recorded, later steps still run, overall done", async () => {
  const fake = fakeBridge((kind) => {
    if (kind === "boom") throw new Error("kaboom");
    if (kind === "nope") return { ok: false, error: "lua nope", value: { detail: 1 } };
    return { ok: true, value: kind };
  });
  const reg = new JobRegistry({ submitJob: fake.submitJob });
  const { jobId } = reg.start("seq", {}, { steps: [{ kind: "a" }, { kind: "boom" }, { kind: "nope" }, { kind: "z" }] });
  await waitFor(() => reg.status(jobId)?.status === "done");
  const rec = reg.status(jobId)!;
  assert.deepEqual(fake.kinds(), ["a", "boom", "nope", "z"]);
  assert.deepEqual(rec.steps, [
    { index: 0, kind: "a", ok: true, result: "a" },
    { index: 1, kind: "boom", ok: false, error: "kaboom" },
    { index: 2, kind: "nope", ok: false, error: "lua nope", result: { detail: 1 } },
    { index: 3, kind: "z", ok: true, result: "z" },
  ]);
  assert.equal(rec.error, undefined); // continue-on-error keeps the job itself done
});

test("sequence: stopOnError fails the job at the first failed step and launches nothing after", async () => {
  const fake = fakeBridge((kind) => {
    if (kind === "nope") return { ok: false, error: "lua nope" };
    if (kind === "throws") throw new Error("socket closed");
    return { ok: true, value: kind };
  });
  const reg = new JobRegistry({ submitJob: fake.submitJob });

  const first = reg.start("seq", {}, { steps: [{ kind: "a" }, { kind: "nope" }, { kind: "never" }], stopOnError: true }).jobId;
  await waitFor(() => reg.status(first)?.status === "failed");
  const recA = reg.status(first)!;
  assert.deepEqual(fake.kinds(), ["a", "nope"]);
  assert.equal(recA.error, "step 1 (nope) failed: lua nope");
  assert.equal(recA.finishedAt !== undefined, true);
  assert.deepEqual(recA.steps, [
    { index: 0, kind: "a", ok: true, result: "a" },
    { index: 1, kind: "nope", ok: false, error: "lua nope" },
  ]);

  const before = fake.kinds().length;
  const second = reg.start("seq", {}, { steps: [{ kind: "throws" }, { kind: "never2" }], stopOnError: true }).jobId;
  await waitFor(() => reg.status(second)?.status === "failed");
  const recB = reg.status(second)!;
  assert.equal(fake.kinds().length, before + 1); // never2 not launched
  assert.equal(recB.error, "step 0 (throws) failed: socket closed");
  assert.deepEqual(recB.steps, [{ index: 0, kind: "throws", ok: false, error: "socket closed" }]);
});

test("sequence: cancel mid-flight abandons — no further steps launch, in-flight settlement ignored", async () => {
  let release: (v: JobResultLike) => void = () => {};
  const pending = new Promise<JobResultLike>((r) => { release = r; });
  const fake = fakeBridge((kind) => (kind === "one" ? pending : { ok: true, value: kind }));
  const reg = new JobRegistry({ submitJob: fake.submitJob, cooperativeCancel: false });
  const { jobId } = reg.start("seq", {}, { steps: [{ kind: "one" }, { kind: "two" }, { kind: "three" }] });
  await waitFor(() => fake.calls.length === 1);
  assert.equal(reg.status(jobId)?.status, "running");
  assert.equal(reg.cancel(jobId), true);
  assert.equal(reg.cancel(jobId), false);
  assert.equal(reg.status(jobId)?.status, "cancelled");

  release({ ok: true, value: "late" });
  await flush();
  await sleep(20);
  assert.deepEqual(fake.kinds(), ["one"]); // two/three never launched
  const rec = reg.status(jobId)!;
  assert.equal(rec.status, "cancelled");
  assert.deepEqual(rec.steps, []); // late settlement ignored, not recorded
});

test("sequence: cancel after first step settled records that step but stops the rest", async () => {
  let release: (v: JobResultLike) => void = () => {};
  const second = new Promise<JobResultLike>((r) => { release = r; });
  const fake = fakeBridge((kind) => (kind === "a" ? { ok: true, value: "A" } : second));
  const reg = new JobRegistry({ submitJob: fake.submitJob, cooperativeCancel: false });
  const { jobId } = reg.start("seq", {}, { steps: [{ kind: "a" }, { kind: "b" }, { kind: "c" }] });
  await waitFor(() => fake.calls.length === 2);
  await waitFor(() => (reg.status(jobId)?.steps?.length ?? 0) === 1);
  assert.equal(reg.cancel(jobId), true);
  release({ ok: true, value: "B" });
  await flush();
  await sleep(20);
  assert.deepEqual(fake.kinds(), ["a", "b"]);
  const rec = reg.status(jobId)!;
  assert.equal(rec.status, "cancelled");
  assert.deepEqual(rec.steps, [{ index: 0, kind: "a", ok: true, result: "A" }]);
});

test("sequence: step results obey maxResultBytes truncation marker", async () => {
  const fake = fakeBridge((kind) => (kind === "big" ? { ok: true, value: "y".repeat(400) } : { ok: true, value: "ok" }));
  const reg = new JobRegistry({ submitJob: fake.submitJob, maxResultBytes: 64 });
  const { jobId } = reg.start("seq", {}, { steps: [{ kind: "big" }, { kind: "small" }] });
  await waitFor(() => reg.status(jobId)?.status === "done");
  const steps = reg.status(jobId)!.steps!;
  const marker = steps[0]!.result as { truncated: boolean; preview: string };
  assert.equal(marker.truncated, true);
  assert.ok(marker.preview.length <= 64);
  assert.equal(steps[1]!.result, "ok");
});

test("sequence: invalid steps shapes throw typed invalid_job errors", () => {
  const reg = new JobRegistry({ submitJob: async () => ({ ok: true }) });
  const bad = (steps: unknown) =>
    assert.throws(
      () => reg.start("seq", {}, { steps } as never),
      (e: unknown) => e instanceof JobRegistryError && e.code === "invalid_job",
    );
  bad([]);
  bad("nope");
  bad([{}]);
  bad([{ kind: "" }]);
  bad([{ kind: "ok" }, null]);
  bad(["a"]);
  assert.equal(reg.list().length, 0); // rejected calls never consume ids or create records
  assert.equal(reg.start("single", {}).jobId, "job-1");
});

// ---------------------------------------------------------------------------
// Scheduled jobs (delayMs)
// ---------------------------------------------------------------------------

test("delayMs: job is scheduled until the delay elapses, then runs and completes", async () => {
  const fake = fakeBridge(() => ({ ok: true, value: "ran" }));
  let clock = 10_000;
  const reg = new JobRegistry({ submitJob: fake.submitJob, nowFn: () => clock });
  const { jobId } = reg.start("scan", { x: 1 }, { delayMs: 45, clientKey: "ck" });
  const rec = reg.status(jobId)!;
  assert.equal(rec.status, "scheduled");
  assert.equal(rec.delayMs, 45);
  assert.equal(rec.scheduledFor, 10_045);
  assert.equal(rec.createdAt, 10_000);
  assert.equal(rec.startedAt, null); // MB-52: not launched yet
  assert.equal(fake.calls.length, 0); // not submitted yet
  assert.equal(reg.cancel("nonexistent"), false);
  await waitFor(() => reg.status(jobId)?.status === "done");
  assert.equal(fake.calls.length, 1);
  assert.deepEqual(fake.calls[0], { kind: "scan", payload: { x: 1 }, opts: { clientKey: "ck" } });
  assert.equal(reg.status(jobId)!.result, "ran");
  assert.equal(reg.status(jobId)!.scheduledFor, 10_045); // stable after launch
});

test("delayMs + cancel before the timer fires: cancelled, submitter never called", async () => {
  const fake = fakeBridge(() => ({ ok: true, value: 1 }));
  const reg = new JobRegistry({ submitJob: fake.submitJob, cooperativeCancel: false });
  const { jobId } = reg.start("late", {}, { delayMs: 40 });
  assert.equal(reg.status(jobId)?.status, "scheduled");
  assert.equal(reg.cancel(jobId), true);
  assert.equal(reg.cancel(jobId), false); // already terminal
  const rec = reg.status(jobId)!;
  assert.equal(rec.status, "cancelled");
  assert.equal(typeof rec.finishedAt, "number");
  await sleep(90);
  assert.equal(fake.calls.length, 0); // timer cleared: nothing fired
  assert.equal(reg.status(jobId)?.status, "cancelled");
});

test("delayMs + steps: delayed compound job waits, then runs steps sequentially", async () => {
  const fake = fakeBridge((kind) => ({ ok: true, value: kind }));
  const reg = new JobRegistry({ submitJob: fake.submitJob });
  const { jobId } = reg.start(
    "batch",
    {},
    { delayMs: 30, steps: [{ kind: "s1" }, { kind: "s2" }] },
  );
  assert.equal(reg.status(jobId)?.status, "scheduled");
  assert.deepEqual(fake.kinds(), []);
  await waitFor(() => reg.status(jobId)?.status === "done");
  assert.deepEqual(fake.kinds(), ["s1", "s2"]);
  assert.deepEqual(reg.status(jobId)!.steps, [
    { index: 0, kind: "s1", ok: true, result: "s1" },
    { index: 1, kind: "s2", ok: true, result: "s2" },
  ]);
});

test("delayMs: non-positive or non-finite delay is ignored (runs immediately)", () => {
  const reg = new JobRegistry({ submitJob: async () => ({ ok: true, value: 1 }) });
  for (const delayMs of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const { jobId } = reg.start("now", {}, { delayMs });
    const rec = reg.status(jobId)!;
    assert.equal(rec.status, "running");
    assert.equal(rec.scheduledFor, undefined);
    assert.equal(rec.delayMs, undefined);
  }
});

test("delayMs: scheduled records are never pruned; prune only evicts terminal records", async () => {
  const reg = new JobRegistry({ submitJob: async () => ({ ok: true, value: 1 }), maxStored: 1 });
  const s = reg.start("slow", {}, { delayMs: 5000 }).jobId;
  const a = reg.start("fast", {}).jobId;
  await waitFor(() => reg.status(a)?.status === "done");
  const b = reg.start("fast", {}).jobId;
  await waitFor(() => reg.status(b)?.status === "done");
  assert.equal(reg.status(a), null); // terminal evicted beyond maxStored=1
  assert.equal(reg.status(b)?.status, "done");
  assert.equal(reg.status(s)?.status, "scheduled"); // untouched
  assert.equal(reg.cancel(s), true);
});

// ---------------------------------------------------------------------------
// Durability: export / restore
// ---------------------------------------------------------------------------

test("durability: export includes scheduled + terminal; restore converts scheduled/running to failed/interrupted_by_restart", async () => {
  const fake = fakeBridge(() => ({ ok: true, value: 1 }));
  const regA = new JobRegistry({ submitJob: fake.submitJob, nowFn: () => 1000, cooperativeCancel: false });
  const sch = regA.start("later", {}, { delayMs: 5000, clientKey: "ck" }).jobId;
  const done = regA.start("seq", {}, { steps: [{ kind: "a" }, { kind: "b" }] }).jobId;
  await waitFor(() => regA.status(done)?.status === "done");
  const exported = regA.exportState();
  assert.deepEqual(exported.records.map((r) => r.jobId).sort(), [sch, done].sort());
  assert.equal(exported.records.find((r) => r.jobId === sch)!.status, "scheduled");

  const regB = new JobRegistry({ submitJob: fake.submitJob, nowFn: () => 5000, cooperativeCancel: false });
  const n = regB.restoreState(exported);
  assert.equal(n, 2);
  const rs = regB.status(sch)!;
  assert.equal(rs.status, "failed");
  assert.equal(rs.error, "interrupted_by_restart");
  assert.equal(rs.finishedAt, 5000);
  assert.equal(rs.delayMs, 5000);
  assert.equal(rs.scheduledFor, 6000);
  assert.equal(rs.clientKey, "ck");
  assert.equal(regB.cancel(sch), false); // terminal after restore
  // A finished sequence restores as done with its step results intact.
  const rd = regB.status(done)!;
  assert.equal(rd.status, "done");
  assert.deepEqual(rd.steps, [
    { index: 0, kind: "a", ok: true, result: 1 },
    { index: 1, kind: "b", ok: true, result: 1 },
  ]);
  // Round-trip deep equality for terminal records (existing durability contract).
  assert.deepEqual(regB.status(done), regA.status(done));
  // Timers from the old registry were unref'd; ensure the scheduled record does not fire here.
  await sleep(30);
  assert.equal(regB.status(sch)?.status, "failed");
  void sch;
});

test("durability: an interrupted sequence restores as failed with partial steps preserved", () => {
  const reg = new JobRegistry({ submitJob: async () => ({ ok: true, value: 1 }), nowFn: () => 777 });
  const n = reg.restoreState({
    counter: 3,
    records: [
      {
        jobId: "job-2",
        kind: "batch",
        status: "running",
        startedAt: 10,
        truncated: false,
        steps: [{ index: 0, kind: "a", ok: true, result: 1 }],
      },
      {
        jobId: "job-3",
        kind: "batch",
        status: "scheduled",
        startedAt: 20,
        truncated: false,
        scheduledFor: 1020,
        delayMs: 1000,
        steps: [],
      },
    ],
  });
  assert.equal(n, 2);
  const r2 = reg.status("job-2")!;
  assert.equal(r2.status, "failed");
  assert.equal(r2.error, "interrupted_by_restart");
  assert.equal(r2.finishedAt, 777);
  assert.deepEqual(r2.steps, [{ index: 0, kind: "a", ok: true, result: 1 }]);
  const r3 = reg.status("job-3")!;
  assert.equal(r3.status, "failed");
  assert.equal(r3.error, "interrupted_by_restart");
  assert.equal(r3.scheduledFor, 1020);
  assert.equal(r3.delayMs, 1000);
  assert.deepEqual(r3.steps, []);
  assert.equal(reg.start("next", {}).jobId, "job-4");
});

// ---------------------------------------------------------------------------
// Back-compat: single jobs unchanged alongside sequences
// ---------------------------------------------------------------------------

test("single jobs still behave as before when no steps/delay are passed", async () => {
  const fake = fakeBridge(() => ({ ok: true, value: { ok: true } }));
  const reg = new JobRegistry({ submitJob: fake.submitJob });
  const { jobId } = reg.start("scan", { p: 1 }, { clientKey: "c" });
  const rec = reg.status(jobId)!;
  assert.equal(rec.status, "running");
  assert.equal(rec.steps, undefined);
  assert.equal(rec.delayMs, undefined);
  assert.equal(rec.scheduledFor, undefined);
  await waitFor(() => reg.status(jobId)?.status === "done");
  assert.deepEqual(reg.status(jobId)!.result, { ok: true });
  assert.equal(reg.status(jobId)!.steps, undefined);
});

test("sequence: onChange hook fires on start, each step settlement, and final done", async () => {
  let hits = 0;
  const fake = fakeBridge((kind) => ({ ok: true, value: kind }));
  const reg = new JobRegistry({ submitJob: fake.submitJob, onChange: () => { hits += 1; } });
  const { jobId } = reg.start("seq", {}, { steps: [{ kind: "a" }, { kind: "b" }] });
  assert.equal(hits, 1); // start
  await waitFor(() => reg.status(jobId)?.status === "done");
  assert.equal(hits, 4); // start + 2 step settlements + done
});
