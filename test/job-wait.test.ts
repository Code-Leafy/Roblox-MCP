// JobRegistry.waitFor long-poll tests over a fake injected submitter.
// Run: npm run build && node --experimental-strip-types --test test/job-wait.test.ts
// Erasable TS only for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { JobRegistry, JobRegistryError } from "../dist/multi/jobRegistry.js";
import type { JobResultLike, SubmitJobFn } from "../dist/multi/jobRegistry.js";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timed out");
    await sleep(5);
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (v: T) => void = () => {};
  let reject: (e: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface Hold {
  reg: JobRegistry;
  pending: Array<{ kind: string; payload: unknown; d: Deferred<JobResultLike> }>;
}

function makeHold(): Hold {
  const pending: Hold["pending"] = [];
  const submitJob: SubmitJobFn = (kind, payload) => {
    const d = deferred<JobResultLike>();
    pending.push({ kind, payload, d });
    return d.promise;
  };
  const reg = new JobRegistry({ submitJob, cooperativeCancel: false });
  return { reg, pending };
}

test("waitFor: immediate-settled job resolves with a done copy", async () => {
  const reg = new JobRegistry({ submitJob: async () => ({ ok: true, value: 7 }) });
  const { jobId } = reg.start("scan", {});
  await waitUntil(() => reg.status(jobId)?.status === "done");
  const rec = await reg.waitFor(jobId, 5000);
  assert.equal(rec.jobId, jobId);
  assert.equal(rec.status, "done");
  assert.equal(rec.result, 7);
  assert.equal(typeof rec.finishedAt, "number");
  // Returned record is a copy: mutating it does not touch the registry.
  rec.status = "failed";
  assert.equal(reg.status(jobId)?.status, "done");
});

test("waitFor: resolves on completion for multiple concurrent waiters", async () => {
  const { reg, pending } = makeHold();
  const { jobId } = reg.start("execute", { code: "return 1" });
  assert.equal(pending.length, 1);
  const w1 = reg.waitFor(jobId, 2000);
  const w2 = reg.waitFor(jobId, 2000);
  const w3 = reg.waitFor(jobId);
  let settled = false;
  void w1.then(() => { settled = true; });
  await sleep(15);
  assert.equal(settled, false); // still waiting while the bridge job is in flight
  pending[0]!.d.resolve({ ok: true, value: { answer: 42 }, id: "bridge-9" });
  const [r1, r2, r3] = await Promise.all([w1, w2, w3]);
  for (const r of [r1, r2, r3]) {
    assert.equal(r.status, "done");
    assert.equal(r.jobId, jobId);
    assert.deepEqual(r.result, { answer: 42 });
    assert.equal(r.bridgeJobId, "bridge-9");
    assert.equal(typeof r.finishedAt, "number");
  }
  assert.notEqual(r1, r2); // independent copies
  // Already-settled waitFor after the fact stays immediate.
  const again = await reg.waitFor(jobId, 10);
  assert.equal(again.status, "done");
  assert.deepEqual(again.result, { answer: 42 });
});

test("waitFor: failure settlements (ok:false and rejection) resolve failed records", async () => {
  const { reg, pending } = makeHold();
  const j1 = reg.start("a", {}).jobId;
  const j2 = reg.start("b", {}).jobId;
  const w1 = reg.waitFor(j1, 2000);
  const w2 = reg.waitFor(j2, 2000);
  pending[0]!.d.resolve({ ok: false, error: "lua error" });
  pending[1]!.d.reject(new Error("kaboom"));
  const [r1, r2] = await Promise.all([w1, w2]);
  assert.equal(r1.status, "failed");
  assert.equal(r1.error, "lua error");
  assert.equal(r2.status, "failed");
  assert.equal(r2.error, "kaboom");
});

test("waitFor: timeout resolves with the current running record (never rejects) and later settlement still lands", async () => {
  const { reg, pending } = makeHold();
  const { jobId } = reg.start("scan", {});
  const t0 = Date.now();
  const rec = await reg.waitFor(jobId, 30);
  assert.ok(Date.now() - t0 >= 20, "should have actually waited for the timeout");
  assert.equal(rec.status, "running");
  assert.equal(rec.result, undefined);
  assert.equal(reg.status(jobId)?.status, "running");
  // timeoutMs: 0 returns the live snapshot immediately.
  const snap = await reg.waitFor(jobId, 0);
  assert.equal(snap.status, "running");
  // Late bridge settlement still updates the record after the timed-out waiter left.
  pending[0]!.d.resolve({ ok: true, value: "late-ok" });
  await waitUntil(() => reg.status(jobId)?.status === "done");
  assert.equal(reg.status(jobId)?.result, "late-ok");
});

test("waitFor: one waiter times out while another concurrent waiter still resolves on settlement", async () => {
  const { reg, pending } = makeHold();
  const { jobId } = reg.start("scan", {});
  const short = reg.waitFor(jobId, 20);
  const long = reg.waitFor(jobId, 2000);
  const shortRec = await short;
  assert.equal(shortRec.status, "running");
  pending[0]!.d.resolve({ ok: true, value: { v: 1 } });
  const longRec = await long;
  assert.equal(longRec.status, "done");
  assert.deepEqual(longRec.result, { v: 1 });
});

test("waitFor: cancel resolves all waiters with the cancelled record; late settlement ignored", async () => {
  const { reg, pending } = makeHold();
  const { jobId } = reg.start("execute", { code: "while true do end" });
  const w1 = reg.waitFor(jobId, 5000);
  const w2 = reg.waitFor(jobId, 5000);
  assert.equal(reg.cancel(jobId), true);
  const [r1, r2] = await Promise.all([w1, w2]);
  for (const r of [r1, r2]) {
    assert.equal(r.jobId, jobId);
    assert.equal(r.status, "cancelled");
    assert.equal(r.result, undefined);
    assert.equal(typeof r.finishedAt, "number");
  }
  pending[0]!.d.resolve({ ok: true, value: "late" });
  await sleep(10);
  assert.equal(reg.status(jobId)?.status, "cancelled");
  assert.equal(reg.status(jobId)?.result, undefined);
  // waitFor on an already-cancelled record resolves immediately.
  const again = await reg.waitFor(jobId, 10);
  assert.equal(again.status, "cancelled");
});

test("waitFor: cancelling a scheduled job wakes waiters without ever submitting", async () => {
  const { reg, pending } = makeHold();
  const { jobId } = reg.start("scan", {}, { delayMs: 5000 });
  assert.equal(reg.status(jobId)?.status, "scheduled");
  const w = reg.waitFor(jobId, 5000);
  assert.equal(reg.cancel(jobId), true);
  const rec = await w;
  assert.equal(rec.status, "cancelled");
  assert.equal(pending.length, 0);
});

test("waitFor: compound sequences wake waiters on stopOnError failure and on done", async () => {
  const calls: string[] = [];
  const submitJob: SubmitJobFn = async (kind) => {
    calls.push(kind);
    if (kind === "failstep") return { ok: false, error: "step boom" };
    return { ok: true, value: kind };
  };
  const reg = new JobRegistry({ submitJob });
  const failing = reg.start("seq", {}, {
    steps: [{ kind: "okstep" }, { kind: "failstep" }, { kind: "never" }],
    stopOnError: true,
  }).jobId;
  const failRec = await reg.waitFor(failing, 2000);
  assert.equal(failRec.status, "failed");
  assert.match(failRec.error ?? "", /step 1 \(failstep\) failed: step boom/);
  assert.equal(failRec.steps?.length, 2);
  assert.deepEqual(calls, ["okstep", "failstep"]);

  calls.length = 0;
  const continuing = reg.start("seq", {}, {
    steps: [{ kind: "failstep" }, { kind: "okstep" }],
  }).jobId;
  const doneRec = await reg.waitFor(continuing, 2000);
  assert.equal(doneRec.status, "done");
  assert.equal(doneRec.steps?.length, 2);
  assert.deepEqual(calls, ["failstep", "okstep"]);
});

test("waitFor: unknown jobId rejects with the same typed not_found status() reports as null", async () => {
  const reg = new JobRegistry({ submitJob: async () => ({ ok: true }) });
  assert.equal(reg.status("ghost"), null);
  await assert.rejects(
    reg.waitFor("ghost", 10),
    (e: unknown) =>
      e instanceof JobRegistryError &&
      e.code === "not_found" &&
      e.message === 'unknown job "ghost"',
  );
  // Eviction produces the same unknown condition.
  const fake: SubmitJobFn = async () => ({ ok: true, value: 1 });
  const small = new JobRegistry({ submitJob: fake, maxStored: 1 });
  const j1 = small.start("a", {}).jobId;
  await waitUntil(() => small.status(j1)?.status === "done");
  const j2 = small.start("b", {}).jobId;
  await waitUntil(() => small.status(j2)?.status === "done");
  assert.equal(small.status(j1), null);
  await assert.rejects(
    small.waitFor(j1, 10),
    (e: unknown) => e instanceof JobRegistryError && e.code === "not_found",
  );
});

test("waitFor: invalid timeoutMs rejects typed invalid_option", async () => {
  const reg = new JobRegistry({ submitJob: async () => ({ ok: true }) });
  const { jobId } = reg.start("scan", {});
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, "10" as unknown as number]) {
    await assert.rejects(
      reg.waitFor(jobId, bad),
      (e: unknown) => e instanceof JobRegistryError && e.code === "invalid_option",
    );
  }
});
