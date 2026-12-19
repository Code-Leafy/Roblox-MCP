// Perf metrics + bounded bench smoke. Erasable TS only.
// Run: npm run build && node --experimental-strip-types --test test/perf.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createBridge } from "../dist/bridge.js";
import { Counter, Histogram, Registry } from "../dist/perf/metrics.js";

// Bridge now always requires a token: pin a deterministic env token and wrap
// fetch so loopback calls carry it (header cost negligible vs perf thresholds).
const TEST_TOKEN = "perf-token";
process.env.ROBLOX_MCP_TOKEN = TEST_TOKEN;
const realFetch = globalThis.fetch;
const fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.includes("127.0.0.1:") && !url.includes("localhost:")) return realFetch(input, init);
  const headers = new Headers(init?.headers);
  if (!headers.has("x-roblox-mcp-token")) headers.set("x-roblox-mcp-token", TEST_TOKEN);
  return realFetch(input, { ...init, headers });
}) as typeof fetch;

interface PollJob { id: string; kind: string; payload: { seq?: number; pad?: string }; timeoutMs: number }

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

test("histogram quantiles on known arrays (nearest-rank)", () => {
  const h = new Histogram("known");
  for (let i = 1; i <= 100; i++) h.observe(i);
  const s = h.snapshot();
  assert.equal(s.count, 100);
  assert.equal(s.total, 100);
  assert.equal(s.min, 1);
  assert.equal(s.p50, 50);
  assert.equal(s.p95, 95);
  assert.equal(s.max, 100);
  assert.equal(s.mean, 50.5);

  const h2 = new Histogram("small");
  for (const v of [10, 20, 30, 40]) h2.observe(v);
  const s2 = h2.snapshot();
  assert.equal(s2.p50, 20); // ceil(0.5*4)-1 = index 1
  assert.equal(s2.p95, 40);
  assert.equal(s2.mean, 25);
});

test("empty histogram snapshot is zeroed and JSON-safe", () => {
  const h = new Histogram("empty");
  const s = h.snapshot();
  assert.deepEqual(
    { count: s.count, min: s.min, p50: s.p50, p95: s.p95, max: s.max, mean: s.mean },
    { count: 0, min: 0, p50: 0, p95: 0, max: 0, mean: 0 },
  );
  const round = JSON.parse(JSON.stringify(s)) as unknown;
  assert.deepEqual(round, JSON.parse(JSON.stringify({ ...s })) as unknown);
  // Non-finite observations are ignored, not poisoned into the snapshot.
  h.observe(Number.NaN);
  h.observe(Number.POSITIVE_INFINITY);
  assert.equal(h.snapshot().count, 0);
});

test("histogram cap bounds retained samples but keeps total", () => {
  const h = new Histogram("capped", 4096);
  for (let i = 0; i < 5000; i++) h.observe(i);
  const s = h.snapshot();
  assert.equal(s.count, 4096);
  assert.equal(s.total, 5000);
});

test("counter and registry snapshot are JSON-safe", () => {
  const reg = new Registry();
  const c = reg.counter("jobs");
  c.inc(); c.inc(2); c.add(3);
  assert.equal(c.value, 6);
  assert.equal(c.snapshot(), 6);
  assert.equal(reg.counter("jobs"), c, "counter(name) returns same instance");
  const h = reg.histogram("rtt");
  h.observe(5); h.observe(15);
  assert.equal(reg.histogram("rtt"), h, "histogram(name) returns same instance");
  const snap = reg.snapshot();
  assert.equal(snap.counters.jobs, 6);
  assert.equal(snap.histograms.rtt?.count, 2);
  const round = JSON.parse(JSON.stringify(snap)) as { counters: Record<string, number> };
  assert.equal(round.counters.jobs, 6);
  reg.reset();
  assert.deepEqual(reg.snapshot(), { counters: {}, histograms: {} });
});

// Bounded bench smoke: 2 fake-loader clients, 20 jobs over real HTTP
// long-poll against the built bridge. Asserts completion + throughput > 0
// + finite p95 (no timing-floor assertions that would flake on loaded CI).
test("bench smoke: 2 clients x 20 jobs completes with finite p95", { timeout: 15000 }, async () => {
  const port: number = await freePort();
  const bridge = createBridge(port);
  await bridge.start();
  const base = `http://127.0.0.1:${port}`;
  let stopped = false;
  let loops: Promise<void>[] = [];
  const controllers: AbortController[] = [];
  const hist = new Histogram("smoke-rtt");
  try {
    const clientLoop = async (key: string): Promise<void> => {
      while (!stopped) {
        const ctl = new AbortController();
        controllers.push(ctl);
        let res: Response;
        try {
          res = await fetch(`${base}/poll?client_key=${key}`, { signal: ctl.signal });
        } catch {
          if (stopped) return;
          await sleep(2);
          continue;
        }
        if (res.status === 204) { await sleep(2); continue; }
        if (res.status !== 200) { await sleep(2); continue; }
        const job = (await res.json()) as PollJob;
        const padLen = typeof job.payload?.pad === "string" ? job.payload.pad.length : 0;
        await fetch(`${base}/result`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: job.id, client_key: key, ok: true, value: { seq: job.payload?.seq ?? -1, echo: "x".repeat(padLen) } }),
        });
      }
    };
    loops = [clientLoop("fake0"), clientLoop("fake1")];
    await sleep(30);
    const t0: number = Date.now();
    // Sequential half, then parallel batch of 4 (<= 8 in-flight cap target).
    for (let seq = 0; seq < 10; seq++) {
      const s0: number = Date.now();
      const r = await bridge.submitJob("bench", { seq, pad: "x".repeat(64) }, 10000);
      hist.observe(Date.now() - s0);
      assert.equal(r.ok, true);
    }
    const batch: Promise<unknown>[] = [];
    for (let seq = 10; seq < 20; seq++) {
      const s0: number = Date.now();
      batch.push(bridge.submitJob("bench", { seq, pad: "x".repeat(64) }, 10000).then((r) => {
        hist.observe(Date.now() - s0);
        return r;
      }));
      if (batch.length >= 4) { await Promise.all(batch.splice(0)); }
    }
    if (batch.length) await Promise.all(batch);
    const wallMs: number = Date.now() - t0;
    const snap = hist.snapshot();
    const throughput = (20 / wallMs) * 1000;
    assert.equal(snap.count, 20);
    assert.ok(Number.isFinite(snap.p95), "p95 must be finite");
    assert.ok(snap.p95 >= 0);
    assert.ok(throughput > 0, "throughput must be > 0");
    assert.ok(wallMs < 14000, `smoke must stay bounded, took ${wallMs}ms`);
  } finally {
    stopped = true;
    for (const c of controllers) { try { c.abort(); } catch { /* gone */ } }
    // Stop the bridge FIRST: it resolves any held poll waiter with 204,
    // freeing loader loops that abort alone may not release promptly.
    // (Awaiting the loops before stop() deadlocks test teardown.)
    try { await bridge.stop(); } catch { /* already stopped */ }
    await Promise.race([
      Promise.allSettled(loops),
      sleep(2000),
    ]);
  }
});
