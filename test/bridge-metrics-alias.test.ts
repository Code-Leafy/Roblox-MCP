// Bridge metrics counters + client aliases.
// Run: npm.cmd run build && node --experimental-strip-types --test test/bridge-metrics-alias.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createBridge } from "../dist/bridge.js";

// Bridge now always requires a token: pin a deterministic env token and wrap
// fetch so loopback calls carry it.
const TEST_TOKEN = "bridge-metrics-alias-token";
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
interface RouteErrorShape extends Error { code?: string }
interface ClientEntryLike { clientKey: string; alias?: string; [k: string]: unknown }
interface MetricsLike {
  startedAt: number; uptimeMs: number;
  jobs: { submitted: number; completed: number; failed: number; timedOut: number };
  polls: number; delivery: { viaPoll: number };
  bytes: { inApprox: number; outApprox: number }; sessions: number;
}
interface StatusLike { clients: ClientEntryLike[]; metrics: MetricsLike; [k: string]: unknown }

function sleep(ms: number): Promise<void> { return new Promise<void>((r) => setTimeout(r, ms)); }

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

async function startBridge(opts?: { sessionTtlMs?: number; offlineAfterMs?: number }): Promise<{ bridge: ReturnType<typeof createBridge>; base: string }> {
  const port: number = await freePort();
  const bridge = opts ? createBridge(port, opts) : createBridge(port);
  await bridge.start();
  return { bridge, base: `http://127.0.0.1:${port}` };
}

function startPoll(base: string, key: string): Promise<Response> {
  return fetch(`${base}/poll?client_key=${encodeURIComponent(key)}`);
}

async function completeJob(base: string, job: PollJob, result: JobResultLike, clientKey?: string): Promise<void> {
  const res: Response = await fetch(`${base}/result`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: job.id, ...(clientKey ? { client_key: clientKey } : {}), ...result }),
  });
  assert.equal(res.status, 200, `result status ${res.status}`);
}

async function touchKey(base: string, key: string): Promise<void> {
  const res: Response = await fetch(`${base}/log`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ level: "info", message: "touch", client_key: key }),
  });
  assert.equal(res.status, 200, `log touch status ${res.status}`);
}

function metricsOf(bridge: ReturnType<typeof createBridge>): MetricsLike {
  return bridge.metrics() as MetricsLike;
}

function findClient(clients: ClientEntryLike[], key: string): ClientEntryLike {
  const found = clients.find((c) => c.clientKey === key);
  assert.ok(found, `client ${key} not found`);
  return found as ClientEntryLike;
}

// (1) Metrics snapshot shape + counters across poll/submit/result(fail)/timeout/queued flows.
test("metrics: snapshot shape and counters increment across flows", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const before = Date.now();
    let m = metricsOf(bridge);
    assert.deepEqual(Object.keys(m).sort(), ["bytes", "delivery", "jobs", "polls", "sessions", "startedAt", "uptimeMs"].sort());
    assert.deepEqual(m.jobs, { submitted: 0, completed: 0, failed: 0, timedOut: 0 });
    assert.equal(m.polls, 0);
    assert.deepEqual(m.delivery, { viaPoll: 0 });
    assert.deepEqual(m.bytes, { inApprox: 0, outApprox: 0 });
    assert.equal(m.sessions, 0);
    assert.ok(m.startedAt >= before - 5000 && m.startedAt <= Date.now());
    assert.ok(m.uptimeMs >= 0 && m.uptimeMs <= Date.now() - m.startedAt + 1000);
    assert.deepEqual(JSON.parse(JSON.stringify(m)), m, "snapshot must be JSON-safe");

    const payloads: unknown[] = [];
    const submitTracker = (payload: unknown): unknown => { payloads.push(payload); return JSON.parse(JSON.stringify(payload)) as unknown; };

    // Job 1: waiter delivery + ok result.
    const p1 = submitTracker({ code: "return 1" });
    const poll1 = startPoll(base, "Solara#aaa");
    await sleep(80);
    const job1P: Promise<JobResultLike> = bridge.submitJob("execute", p1, { clientKey: "Solara#aaa", timeoutMs: 5000 });
    const j1 = (await (await poll1).json()) as PollJob;
    await completeJob(base, j1, { ok: true, value: 1 }, "Solara#aaa");
    assert.equal((await job1P).value, 1);

    // Job 2: ok:false result -> failed (not completed).
    const p2 = submitTracker({ code: "return 2" });
    const poll2 = startPoll(base, "Solara#aaa");
    await sleep(80);
    const job2P: Promise<JobResultLike> = bridge.submitJob("execute", p2, { clientKey: "Solara#aaa", timeoutMs: 5000 });
    const j2 = (await (await poll2).json()) as PollJob;
    await completeJob(base, j2, { ok: false, error: "boom" }, "Solara#aaa");
    assert.equal((await job2P).ok, false);

    // Job 3: delivered but never answered -> timedOut (distinct from failed).
    const p3 = submitTracker({ code: "return 3" });
    const poll3 = startPoll(base, "Solara#aaa");
    await sleep(80);
    const job3P: Promise<JobResultLike> = bridge.submitJob("execute", p3, { clientKey: "Solara#aaa", timeoutMs: 400 });
    const j3 = (await (await poll3).json()) as PollJob;
    assert.equal(j3.kind, "execute");
    await assert.rejects(job3P, /timed out/);

    // Job 4: submitted before poll -> queued, delivered on next poll.
    const p4 = submitTracker({ code: "return 4" });
    const job4P: Promise<JobResultLike> = bridge.submitJob("execute", p4, { clientKey: "Solara#aaa", timeoutMs: 5000 });
    const poll4 = startPoll(base, "Solara#aaa");
    const j4 = (await (await poll4).json()) as PollJob;
    await completeJob(base, j4, { ok: true, value: 4 }, "Solara#aaa");
    assert.equal((await job4P).value, 4);

    m = metricsOf(bridge);
    assert.deepEqual(m.jobs, { submitted: 4, completed: 2, failed: 1, timedOut: 1 });
    assert.equal(m.polls, 4, "one per /poll request");
    assert.equal(m.delivery.viaPoll, 4, "waiter (x3) + queued-poll (x1) deliveries, once each");
    const expectedOut = payloads.reduce((acc: number, p: unknown) => acc + JSON.stringify(p).length, 0);
    assert.equal(m.bytes.outApprox, expectedOut, "outApprox = sum of JSON payload lengths");
    assert.ok(m.bytes.inApprox > 0, "inApprox counts /result body lengths");
    assert.equal(m.sessions, 1);

    // clientStatus.metrics is the same snapshot (additive field).
    const st = bridge.clientStatus() as unknown as StatusLike;
    assert.deepEqual(st.metrics.jobs, m.jobs);
    assert.equal(st.metrics.polls, m.polls);
    assert.equal(st.metrics.delivery.viaPoll, m.delivery.viaPoll);
    assert.equal(st.metrics.bytes.outApprox, m.bytes.outApprox);
    assert.equal(st.metrics.sessions, 1);
    assert.equal(st.metrics.startedAt, m.startedAt);
  } finally {
    await bridge.stop();
  }
});

// (2) Alias set/clear, alias_in_use + invalid_alias typed errors.
test("alias: set/clear, uniqueness (alias_in_use), validation (invalid_alias)", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    await touchKey(base, "Solara#aaa");
    await touchKey(base, "Solara#bbb");

    const entry = bridge.setClientAlias("Solara#aaa", "main");
    assert.equal(entry.alias, "main");
    assert.equal(findClient(bridge.listClients() as unknown as ClientEntryLike[], "Solara#aaa").alias, "main");
    assert.equal(findClient(bridge.listClients() as unknown as ClientEntryLike[], "Solara#bbb").alias, undefined);

    // Re-setting the same alias on the same session is idempotent.
    assert.equal(bridge.setClientAlias("Solara#aaa", "main").alias, "main");

    // Second session claiming the same alias -> alias_in_use (typed, no steal).
    assert.throws(() => bridge.setClientAlias("Solara#bbb", "main"), (err: RouteErrorShape) => {
      assert.equal(err.code, "alias_in_use");
      assert.match(err.message, /alias_in_use/);
      assert.match(err.message, /Solara#aaa/);
      return true;
    });
    assert.equal(findClient(bridge.listClients() as unknown as ClientEntryLike[], "Solara#bbb").alias, undefined, "rejected claim must not stick");

    // Invalid aliases.
    for (const bad of ["has#hash", "has space", "", "x".repeat(33)]) {
      assert.throws(() => bridge.setClientAlias("Solara#aaa", bad), (err: RouteErrorShape) => err.code === "invalid_alias", `alias ${JSON.stringify(bad)}`);
    }
    assert.equal(findClient(bridge.listClients() as unknown as ClientEntryLike[], "Solara#aaa").alias, "main", "invalid attempts leave alias untouched");

    // Unknown target keeps the existing unknown_client code.
    assert.throws(() => bridge.setClientAlias("Ghost#zzz", "main2"), (err: RouteErrorShape) => err.code === "unknown_client");

    // Clear with null: field disappears; alias routes no longer resolve; alias reusable.
    bridge.setClientAlias("Solara#aaa", null);
    assert.equal(findClient(bridge.listClients() as unknown as ClientEntryLike[], "Solara#aaa").alias, undefined);
    await assert.rejects(
      bridge.submitJob("execute", {}, { clientKey: "main", timeoutMs: 1000 }),
      (err: RouteErrorShape) => err.code === "unknown_client",
    );
    assert.equal(bridge.setClientAlias("Solara#bbb", "main").alias, "main", "cleared alias is free for another session");
  } finally {
    await bridge.stop();
  }
});

// (3) Alias routing: targeted submitJob + selectClient accept the alias.
test("alias routing: submitJob and selectClient resolve alias to its session only", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const pollA = startPoll(base, "Solara#aaa");
    await sleep(80);
    const pollB = startPoll(base, "Solara#bbb");
    await sleep(120);
    bridge.setClientAlias("Solara#bbb", "second");

    const jobP: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 'alias'" }, { clientKey: "second", timeoutMs: 5000 });
    const resB: Response = await pollB;
    assert.equal(resB.status, 200, "alias-targeted job must reach the aliased session");
    const jB = (await resB.json()) as PollJob;
    await sleep(120);
    let aSettled = false;
    void pollA.then(() => { aSettled = true; });
    await sleep(60);
    assert.equal(aSettled, false, "non-aliased session must not receive the alias-targeted job");
    await completeJob(base, jB, { ok: true, value: "alias" }, "Solara#bbb");
    assert.equal((await jobP).value, "alias");

    // selectClient accepts the alias and pins the resolved key.
    const selected = bridge.selectClient("second");
    assert.equal(selected.clientKey, "Solara#bbb");
    assert.equal(selected.selected, true);
    assert.equal(selected.alias, "second");
    bridge.selectClient(null);
  } finally {
    await bridge.stop();
  }
});

// (4) Precedence: exact key > alias > raw executor name.
test("alias precedence: exact key beats alias; alias beats raw executor name", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    // Alias ("Solara" on bbb) beats raw-name matching (which would be
    // client_ambiguous across Solara#aaa / Solara#bbb).
    await touchKey(base, "Solara#aaa");
    await touchKey(base, "Solara#bbb");
    bridge.setClientAlias("Solara#bbb", "Solara");

    const jobP: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 'prec'" }, { clientKey: "Solara", timeoutMs: 5000 });
    const pollRes: Response = await startPoll(base, "Solara#bbb");
    assert.equal(pollRes.status, 200, "alias must win over ambiguous raw-name match");
    const j = (await pollRes.json()) as PollJob;
    await completeJob(base, j, { ok: true, value: "prec" }, "Solara#bbb");
    assert.equal((await jobP).value, "prec");

    // Exact key beats alias: key "Solo" exists; "Solo" is also an alias of Other#1.
    await touchKey(base, "Solo");
    await touchKey(base, "Other#1");
    bridge.setClientAlias("Other#1", "Solo");

    const job2P: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 'exact'" }, { clientKey: "Solo", timeoutMs: 5000 });
    const pollSolo: Response = await startPoll(base, "Solo");
    assert.equal(pollSolo.status, 200, "exact-key session must receive the job");
    const j2 = (await pollSolo.json()) as PollJob;
    await completeJob(base, j2, { ok: true, value: "exact" }, "Solo");
    assert.equal((await job2P).value, "exact");
  } finally {
    await bridge.stop();
  }
});

// (5) Alias survives /capabilities ingest for the same session; freed on prune.
test("alias survives capabilities ingest; pruned session alias is freed", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge({ sessionTtlMs: 180, offlineAfterMs: 120 });
  try {
    await touchKey(base, "Solara#aaa");
    bridge.setClientAlias("Solara#aaa", "main");

    const capRes: Response = await fetch(`${base}/capabilities`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_key: "Solara#aaa",
        executor: "Solara",
        scannedAt: new Date().toISOString(),
        present: { getgenv: "function" },
        missing: [],
      }),
    });
    assert.equal(capRes.status, 200);
    assert.equal(findClient(bridge.listClients() as unknown as ClientEntryLike[], "Solara#aaa").alias, "main", "caps ingest must not drop the alias");

    // Alias still routes after caps ingest.
    const jobP: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 'caps'" }, { clientKey: "main", timeoutMs: 5000 });
    const pollRes: Response = await startPoll(base, "Solara#aaa");
    assert.equal(pollRes.status, 200);
    const j = (await pollRes.json()) as PollJob;
    await completeJob(base, j, { ok: true, value: "caps" }, "Solara#aaa");
    assert.equal((await jobP).value, "caps");

    // Let the session expire; pruning frees the alias for a new session.
    await sleep(280);
    await touchKey(base, "Fresh#1"); // touch prunes the expired session
    assert.equal(bridge.listClients().length, 1);
    assert.equal(bridge.setClientAlias("Fresh#1", "main").alias, "main", "alias of pruned session must be reusable");
  } finally {
    await bridge.stop();
  }
});
