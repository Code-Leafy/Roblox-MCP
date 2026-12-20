// Regression tests for bridge /poll lifecycle + client_key plumbing.
// Run: npm run build && node --experimental-strip-types --test test/bridge-poll.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createBridge } from "../dist/bridge.js";

// Bridge now always requires a token: pin a deterministic env token and wrap
// fetch so loopback calls carry it.
const TEST_TOKEN = "bridge-poll-token";
process.env.ROBLOX_MCP_TOKEN = TEST_TOKEN;
const realFetch = globalThis.fetch;
const fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.includes("127.0.0.1:") && !url.includes("localhost:")) return realFetch(input, init);
  const headers = new Headers(init?.headers);
  if (!headers.has("x-roblox-mcp-token")) headers.set("x-roblox-mcp-token", TEST_TOKEN);
  return realFetch(input, { ...init, headers });
}) as typeof fetch;

interface PollJob { id: string; kind: string; payload: unknown; timeoutMs: number }
interface JobResultLike { ok: boolean; value?: unknown; error?: string }

function sleep(ms: number): Promise<void> {
  return new Promise<void>((r) => setTimeout(r, ms));
}

function freePort(): Promise<number> {
  return new Promise<number>((res, rej) => {
    const srv = createServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => res(port));
    });
  });
}

async function startBridge(): Promise<{ bridge: ReturnType<typeof createBridge>; base: string }> {
  const port: number = await freePort();
  const bridge = createBridge(port);
  await bridge.start();
  return { bridge, base: `http://127.0.0.1:${port}` };
}

async function completeJob(base: string, job: PollJob, result: JobResultLike, clientKey?: string): Promise<void> {
  const res: Response = await fetch(`${base}/result`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: job.id, ...(clientKey ? { client_key: clientKey } : {}), ...result }),
  });
  assert.equal(res.status, 200, `result status ${res.status}`);
}

// Poll (expecting a job), complete it, and await the submitted promise.
async function pollAndComplete(
  base: string,
  pollUrl: string,
  jobPromise: Promise<JobResultLike>,
  result: JobResultLike,
  clientKey?: string,
): Promise<PollJob> {
  const pollRes: Response = await fetch(pollUrl);
  assert.equal(pollRes.status, 200, `poll status ${pollRes.status}`);
  const job = (await pollRes.json()) as PollJob;
  await completeJob(base, job, result, clientKey);
  const settled = await jobPromise;
  assert.equal(settled.ok, result.ok);
  assert.deepEqual(settled.value, result.value);
  return job;
}

// (a) 204 timeout ends response + releases waiter. POLL_MS=10s: this is the one slow test.
test("poll times out with 204 and releases waiter (next job still delivered)", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const t0: number = Date.now();
    const res: Response = await fetch(`${base}/poll?client_key=timeout-client`);
    assert.equal(res.status, 204);
    assert.ok(Date.now() - t0 >= 9000, `expected ~10s poll timeout, got ${Date.now() - t0}ms`);
    assert.equal(bridge.status().pendingJobs, 0);
    // Waiter released: a job submitted now queues and is delivered on next poll.
    const jobPromise: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 1" }, 5000);
    await pollAndComplete(base, `${base}/poll?client_key=timeout-client`, jobPromise, { ok: true, value: 1 });
  } finally {
    await bridge.stop();
  }
});

// (b) Job submitted while waiter active wakes it immediately with 200 job.
test("submit while poll waiter active wakes it immediately with 200 job", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const pollPromise: Promise<Response> = fetch(`${base}/poll?client_key=waiter-client`);
    await sleep(150); // let poll register its waiter
    const t0: number = Date.now();
    const jobPromise: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 2" }, 5000);
    const pollRes: Response = await pollPromise;
    assert.ok(Date.now() - t0 < 5000, "waiter should wake immediately, not at poll timeout");
    assert.equal(pollRes.status, 200);
    const job = (await pollRes.json()) as PollJob;
    assert.equal(job.kind, "execute");
    await completeJob(base, job, { ok: true, value: 2 });
    const settled = await jobPromise;
    assert.equal(settled.value, 2);
  } finally {
    await bridge.stop();
  }
});

// (c) Job queued with no waiter delivered on next poll entry.
test("job queued with no waiter delivered on next poll", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const jobPromise: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 3" }, 5000);
    assert.equal(bridge.status().queuedJobs, 1);
    const t0: number = Date.now();
    await pollAndComplete(base, `${base}/poll?client_key=queued-client`, jobPromise, { ok: true, value: 3 });
    assert.ok(Date.now() - t0 < 5000, "queued job should be delivered immediately");
    assert.equal(bridge.status().queuedJobs, 0);
  } finally {
    await bridge.stop();
  }
});

// (d) Client disconnect mid-poll: waiter cleared, no hang/leak, subsequent poll+job work.
test("client disconnect mid-poll clears waiter; subsequent poll+job still work", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const controller: AbortController = new AbortController();
    const pollPromise: Promise<Response> = fetch(`${base}/poll?client_key=gone-client`, { signal: controller.signal });
    await sleep(150); // waiter registered
    controller.abort();
    await assert.rejects(pollPromise);
    await sleep(200); // let server observe res close and clean up
    assert.equal(bridge.status().queuedJobs, 0);
    // Subsequent round-trip via waiter path must work (no stale waiter stealing the job).
    const livePoll: Promise<Response> = fetch(`${base}/poll?client_key=gone-client`);
    await sleep(150);
    const jobPromise: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 4" }, 5000);
    const pollRes: Response = await livePoll;
    assert.equal(pollRes.status, 200);
    const job = (await pollRes.json()) as PollJob;
    await completeJob(base, job, { ok: true, value: 4 });
    assert.equal((await jobPromise).value, 4);
  } finally {
    await bridge.stop();
  }
});

// (e) Second poll replaces first: first gets 204, exactly one waiter (second receives the job).
test("second poll replaces first (first gets 204, second waiter gets job)", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const first: Promise<Response> = fetch(`${base}/poll?client_key=first-client`);
    await sleep(150);
    const second: Promise<Response> = fetch(`${base}/poll?client_key=second-client`);
    await sleep(150);
    const firstRes: Response = await first;
    assert.equal(firstRes.status, 204, "replaced poll must end with 204");
    const t0: number = Date.now();
    const jobPromise: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 5" }, 5000);
    const secondRes: Response = await second;
    assert.ok(Date.now() - t0 < 5000, "second waiter should receive job immediately");
    assert.equal(secondRes.status, 200);
    const job = (await secondRes.json()) as PollJob;
    await completeJob(base, job, { ok: true, value: 5 });
    assert.equal((await jobPromise).value, 5);
  } finally {
    await bridge.stop();
  }
});

// client_key persistence: poll query, result body, log body, capabilities body + query.
test("client_key persists from poll/result/log/capabilities(body+query) into status", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    assert.equal(bridge.status().clientKey, null, "clientKey null before any key sent");

    // Poll with ?client_key=Solara (queued job so poll returns immediately).
    const jobPromise: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 6" }, 5000);
    const job = await pollAndComplete(base, `${base}/poll?client_key=Solara`, jobPromise, { ok: true, value: 6 }, "ResultKey");
    assert.ok(job.id.length > 0);
    assert.equal(bridge.status().clientKey, "ResultKey", "result body client_key should set session key");

    // Re-poll with Solara to prove poll query sets it (queued job again).
    const jobPromise2: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 7" }, 5000);
    await pollAndComplete(base, `${base}/poll?client_key=Solara`, jobPromise2, { ok: true, value: 7 });
    assert.equal(bridge.status().clientKey, "Solara");

    // Log body client_key.
    const logRes: Response = await fetch(`${base}/log`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ level: "info", message: "hi", client_key: "LogKey" }),
    });
    assert.equal(logRes.status, 200);
    assert.equal(bridge.status().clientKey, "LogKey");

    // Capabilities POST with body client_key.
    const capRes: Response = await fetch(`${base}/capabilities`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_key: "CapBody",
        executor: "fake-exec",
        scannedAt: new Date().toISOString(),
        present: { getgenv: "function" },
        missing: ["decompile"],
      }),
    });
    assert.equal(capRes.status, 200);
    const capBody = (await capRes.json()) as { ok: boolean; capabilities: Record<string, unknown> };
    assert.equal(capBody.ok, true);
    assert.equal(capBody.capabilities.client_key, undefined, "client_key must not leak into report shape");
    assert.deepEqual(capBody.capabilities.present, { getgenv: "function" });
    assert.deepEqual(capBody.capabilities.missing, ["decompile"]);
    assert.equal(capBody.capabilities.executor, "fake-exec");
    assert.equal(bridge.status().clientKey, "CapBody", "capabilities body client_key should set session key");
    assert.equal(bridge.clientStatus().clientKey, "CapBody");

    // Capabilities POST with query client_key (no body key).
    const capRes2: Response = await fetch(`${base}/capabilities?client_key=CapQuery`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ present: { getgenv: "function" }, missing: [] }),
    });
    assert.equal(capRes2.status, 200);
    assert.equal(bridge.status().clientKey, "CapQuery", "capabilities query client_key should set session key");
  } finally {
    await bridge.stop();
  }
});

// B7: an ok shutdown result expires the session immediately instead of
// leaving the cached client "active" until offlineAfterMs (60s) elapses.
test("bridge-poll: ok shutdown result expires the client session immediately", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const jobPromise: Promise<JobResultLike> = bridge.submitJob("shutdown", {}, 5000);
    await pollAndComplete(base, `${base}/poll?client_key=shut-client`, jobPromise, { ok: true, value: { shutdown: true } }, "shut-client");
    assert.deepEqual(bridge.listClients(), [], "session expired on shutdown result, not cached active");
    assert.equal(bridge.clientStatus().attached, false);
  } finally {
    await bridge.stop();
  }
});
