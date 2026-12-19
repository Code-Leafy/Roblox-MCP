// Multi-client bridge tests: per-client_key session registry, targeted job
// routing, sticky selection, clients status, broadcast fan-out and expiry.
// Run: npm run build && node --experimental-strip-types --test test/multi-client.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createBridge } from "../dist/bridge.js";

// Bridge now always requires a token: pin a deterministic env token and wrap
// fetch so loopback calls carry it.
const TEST_TOKEN = "multi-client-token";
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
interface ClientEntryLike {
  clientKey: string;
  baseClientKey: string;
  executor: string | null;
  executorVersion: string | null;
  pid: number | null;
  state: string;
  ready: boolean;
  connected: boolean;
  active: boolean;
  selected: boolean;
  firstSeenAt: string;
  lastSeenAt: string;
  lastPollAt: string | null;
  pendingJobs: number;
  queuedJobs: number;
  capabilitiesScannedAt: string | null;
  game: { placeId: string | null; jobId: string | null; name: string | null } | null;
}
interface StatusLike {
  connected: boolean;
  clientKey: string | null;
  lastSeenAt: string | null;
  pendingJobs: number;
  queuedJobs: number;
  logCount: number;
  capabilitiesScannedAt: string | null;
  executor: string | null;
  port: number;
  clients: ClientEntryLike[];
}
interface MultiEntryLike { key: string; ok: boolean; result?: JobResultLike; error?: string; code?: string }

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

async function startBridge(opts?: { sessionTtlMs?: number; offlineAfterMs?: number }): Promise<{ bridge: ReturnType<typeof createBridge>; base: string }> {
  const port: number = await freePort();
  const bridge = opts ? createBridge(port, opts) : createBridge(port);
  await bridge.start();
  return { bridge, base: `http://127.0.0.1:${port}` };
}

function startPoll(base: string, key: string, signal?: AbortSignal): Promise<Response> {
  return fetch(`${base}/poll?client_key=${encodeURIComponent(key)}`, signal ? { signal } : undefined);
}

// True when the poll promise settles (200/204/error) within ms; false when it is still waiting.
async function pollSettledWithin(pollPromise: Promise<Response>, ms: number): Promise<boolean> {
  let settled = false;
  await Promise.race([
    pollPromise.then(() => { settled = true; }, () => { settled = true; }),
    sleep(ms),
  ]);
  return settled;
}

async function completeJob(base: string, job: PollJob, result: JobResultLike, clientKey?: string): Promise<void> {
  const res: Response = await fetch(`${base}/result`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: job.id, ...(clientKey ? { client_key: clientKey } : {}), ...result }),
  });
  assert.equal(res.status, 200, `result status ${res.status}`);
}

// Register/touch a session without polling (via /log body client_key).
async function touchKey(base: string, key: string): Promise<void> {
  const res: Response = await fetch(`${base}/log`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ level: "info", message: "touch", client_key: key }),
  });
  assert.equal(res.status, 200, `log touch status ${res.status}`);
}

function findClient(clients: ClientEntryLike[], key: string): ClientEntryLike {
  const found = clients.find((c) => c.clientKey === key);
  assert.ok(found, `client ${key} not found in [${clients.map((c) => c.clientKey).join(", ")}]`);
  return found as ClientEntryLike;
}

// (1) Two fake loaders: targeted routing delivers only to the named key.
test("two fake loaders: targeted submitJob delivers only to the named clientKey", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const pollAaa: Promise<Response> = startPoll(base, "Solara#aaa");
    await sleep(60);
    const pollBbb: Promise<Response> = startPoll(base, "Solara#bbb");
    await sleep(120); // both waiters registered

    const jobA: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 'aaa'" }, { clientKey: "Solara#aaa", timeoutMs: 5000 });
    const resA: Response = await pollAaa;
    assert.equal(resA.status, 200, "aaa should receive the targeted job");
    const jA = (await resA.json()) as PollJob;
    assert.equal(jA.kind, "execute");
    assert.equal(await pollSettledWithin(pollBbb, 180), false, "bbb must NOT receive a job targeted at aaa");

    await completeJob(base, jA, { ok: true, value: "aaa" }, "Solara#aaa");
    assert.equal((await jobA).value, "aaa");

    // Reverse direction: bbb's still-open waiter receives its targeted job.
    const jobB: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 'bbb'" }, { clientKey: "Solara#bbb", timeoutMs: 5000 });
    const resB: Response = await pollBbb;
    assert.equal(resB.status, 200, "bbb should receive its targeted job");
    const jB = (await resB.json()) as PollJob;
    assert.equal(jB.kind, "execute");
    await completeJob(base, jB, { ok: true, value: "bbb" }, "Solara#bbb");
    assert.equal((await jobB).value, "bbb");

    const st = bridge.status() as StatusLike;
    assert.equal(st.clients.length, 2);
    for (const c of st.clients) {
      assert.equal(c.baseClientKey, "Solara");
      assert.equal(c.connected, true);
      assert.equal(c.pendingJobs, 0);
      assert.equal(c.queuedJobs, 0);
    }
  } finally {
    await bridge.stop();
  }
});

// (2) Omitted target -> most-recently-active session (lastSeen desc).
test("omitted target routes to most-recent-active session", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const pollA: Promise<Response> = startPoll(base, "Solara#aaa");
    await sleep(80);
    const pollB: Promise<Response> = startPoll(base, "Solara#bbb"); // polled later -> more recent
    await sleep(120);

    // Omitted -> bbb (most recent) even though aaa is also waiting.
    const job1: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 1" }, 5000);
    const resB: Response = await pollB;
    assert.equal(resB.status, 200, "bbb (most recent) should get the omitted-target job");
    assert.equal(await pollSettledWithin(pollA, 150), false, "aaa must stay waiting for job1");
    const j1 = (await resB.json()) as PollJob;
    await completeJob(base, j1, { ok: true, value: 1 }, "Solara#bbb");
    assert.equal((await job1).value, 1);

    // Touch aaa via /log so aaa becomes the most recently seen session.
    await touchKey(base, "Solara#aaa");
    await sleep(20); // strictly newer timestamp than bbb's result touch

    const job2: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 2" }, 5000);
    const resA: Response = await pollA;
    assert.equal(resA.status, 200, "aaa (now most recent) should get the next omitted-target job");
    const j2 = (await resA.json()) as PollJob;
    await completeJob(base, j2, { ok: true, value: 2 }, "Solara#aaa");
    assert.equal((await job2).value, 2);
  } finally {
    await bridge.stop();
  }
});

// (3a) unknown_client, client_ambiguous, and raw executor name resolving to one session.
test("targeting errors: unknown_client, client_ambiguous; raw name resolves when unique", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    await touchKey(base, "Solara#aaa");
    await touchKey(base, "Solara#bbb");
    await touchKey(base, "Frost#one");

    await assert.rejects(
      bridge.submitJob("execute", {}, { clientKey: "Ghost#zzz", timeoutMs: 1000 }),
      (err: RouteErrorShape) => {
        assert.equal(err.code, "unknown_client");
        assert.match(err.message, /unknown_client/);
        return true;
      },
    );

    await assert.rejects(
      bridge.submitJob("execute", {}, { clientKey: "Solara", timeoutMs: 1000 }),
      (err: RouteErrorShape) => {
        assert.equal(err.code, "client_ambiguous");
        assert.match(err.message, /client_ambiguous/);
        assert.match(err.message, /Solara#aaa/);
        assert.match(err.message, /Solara#bbb/);
        return true;
      },
    );

    // Raw executor name maps to exactly one session -> accepted and queued to it.
    const single: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 9" }, { clientKey: "Frost", timeoutMs: 5000 });
    const resFrost: Response = await startPoll(base, "Frost#one");
    assert.equal(resFrost.status, 200);
    const jFrost = (await resFrost.json()) as PollJob;
    await completeJob(base, jFrost, { ok: true, value: 9 }, "Frost#one");
    assert.equal((await single).value, 9);
  } finally {
    await bridge.stop();
  }
});

// (3b) Known-but-offline client fails fast with client_offline (no queueing).
test("offline client rejects with client_offline for explicit and omitted targets", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge({ offlineAfterMs: 120, sessionTtlMs: 5000 });
  try {
    await touchKey(base, "Sleepy#x");
    await sleep(200);

    await assert.rejects(
      bridge.submitJob("execute", {}, { clientKey: "Sleepy#x", timeoutMs: 1000 }),
      (err: RouteErrorShape) => {
        assert.equal(err.code, "client_offline");
        assert.match(err.message, /client_offline/);
        return true;
      },
    );

    await assert.rejects(
      bridge.submitJob("execute", {}, { timeoutMs: 1000 }),
      (err: RouteErrorShape) => {
        assert.equal(err.code, "client_offline");
        assert.match(err.message, /client_offline/);
        return true;
      },
    );

    const st = bridge.status() as StatusLike;
    assert.equal(st.clients.length, 1);
    assert.equal(st.clients[0].connected, false);
    assert.equal(st.clients[0].state, "offline");
    assert.equal(st.clients[0].ready, false);
    assert.equal(st.connected, false);
  } finally {
    await bridge.stop();
  }
});

// (4) selectClient stickiness, explicit override, clearing.
test("selectClient pins sticky target; explicit clientKey overrides; null clears", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const pollA: Promise<Response> = startPoll(base, "Solara#aaa");
    await sleep(80);
    const pollB: Promise<Response> = startPoll(base, "Solara#bbb"); // bbb is most-recent
    await sleep(120);

    const selected = bridge.selectClient("Solara#aaa");
    assert.ok(selected, "selectClient returns the selected entry");
    assert.equal(selected.clientKey, "Solara#aaa");
    assert.equal(selected.selected, true);
    assert.equal(selected.active, true);

    // Omitted -> sticky aaa despite bbb being more recent.
    const job1: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 'sticky'" }, 5000);
    const resA: Response = await pollA;
    assert.equal(resA.status, 200, "sticky selected aaa should receive the omitted-target job");
    const j1 = (await resA.json()) as PollJob;
    await completeJob(base, j1, { ok: true, value: "sticky" }, "Solara#aaa");
    assert.equal((await job1).value, "sticky");

    // Explicit clientKey overrides sticky and never changes the selection.
    const job2: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 'explicit'" }, { clientKey: "Solara#bbb", timeoutMs: 5000 });
    const resB: Response = await pollB;
    assert.equal(resB.status, 200);
    const j2 = (await resB.json()) as PollJob;
    await completeJob(base, j2, { ok: true, value: "explicit" }, "Solara#bbb");
    assert.equal((await job2).value, "explicit");
    let st = bridge.status() as StatusLike;
    assert.equal(findClient(st.clients, "Solara#aaa").selected, true);
    assert.equal(findClient(st.clients, "Solara#bbb").selected, false);

    // selectClient(null) -> active falls back to most-recent-active (bbb, touched last).
    bridge.selectClient(null);
    st = bridge.status() as StatusLike;
    assert.equal(findClient(st.clients, "Solara#aaa").selected, false);
    assert.equal(findClient(st.clients, "Solara#bbb").selected, false);
    assert.equal(findClient(st.clients, "Solara#bbb").active, true);
    assert.equal(findClient(st.clients, "Solara#aaa").active, false);

    assert.throws(() => bridge.selectClient("Nope#1"), (err: RouteErrorShape) => err.code === "unknown_client");
    assert.throws(() => bridge.selectClient("Solara"), (err: RouteErrorShape) => err.code === "client_ambiguous");
  } finally {
    await bridge.stop();
  }
});

// (5) status.clients pinned entry shape + legacy fields + queue/pending lifecycle.
test("status.clients exposes pinned entry shape; legacy fields stay back-compatible", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const scannedAt: string = new Date().toISOString();
    const capRes: Response = await fetch(`${base}/capabilities`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_key: "Solara#aaa",
        executor: "Solara",
        scannedAt,
        present: { getgenv: "function" },
        missing: ["decompile"],
      }),
    });
    assert.equal(capRes.status, 200);

    let st = bridge.status() as StatusLike;
    assert.equal(st.clients.length, 1);
    const entry = st.clients[0];
    assert.deepEqual(Object.keys(entry).sort(), [
      "active", "baseClientKey", "capabilitiesScannedAt", "clientKey", "connected", "executor", "executorVersion",
      "firstSeenAt", "game", "lastPollAt", "lastSeenAt", "pendingJobs", "pid", "queuedJobs", "ready", "selected", "state",
    ].sort());
    assert.equal(entry.clientKey, "Solara#aaa");
    assert.equal(entry.baseClientKey, "Solara");
    assert.equal(entry.executor, "Solara");
    assert.equal(entry.executorVersion, null);
    assert.equal(entry.pid, null);
    assert.equal(entry.state, "connected");
    assert.equal(entry.connected, true);
    assert.equal(entry.ready, true);
    assert.equal(entry.active, false, "never-polled session is not the default dispatch target");
    assert.equal(entry.selected, false);
    assert.equal(entry.lastPollAt, null);
    assert.equal(entry.pendingJobs, 0);
    assert.equal(entry.queuedJobs, 0);
    assert.equal(entry.capabilitiesScannedAt, scannedAt);
    assert.equal(entry.game, null);
    assert.ok(!Number.isNaN(Date.parse(entry.firstSeenAt)));
    assert.ok(!Number.isNaN(Date.parse(entry.lastSeenAt)));

    // Legacy top-level fields.
    assert.equal(st.clientKey, "Solara#aaa");
    assert.equal(st.executor, "Solara");
    assert.equal(st.capabilitiesScannedAt, scannedAt);
    assert.equal(st.connected, true);
    assert.equal(bridge.clientStatus().port, bridge.port);

    // Queue -> deliver -> pending lifecycle visible per entry.
    const job: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 5" }, { clientKey: "Solara#aaa", timeoutMs: 5000 });
    st = bridge.status() as StatusLike;
    assert.equal(findClient(st.clients, "Solara#aaa").queuedJobs, 1);
    assert.equal(findClient(st.clients, "Solara#aaa").pendingJobs, 0);
    assert.equal(st.queuedJobs, 1);

    const pollRes: Response = await startPoll(base, "Solara#aaa");
    assert.equal(pollRes.status, 200);
    const jobBody = (await pollRes.json()) as PollJob;
    st = bridge.status() as StatusLike;
    assert.equal(findClient(st.clients, "Solara#aaa").queuedJobs, 0);
    assert.equal(findClient(st.clients, "Solara#aaa").pendingJobs, 1);
    assert.equal(findClient(st.clients, "Solara#aaa").active, true);
    assert.notEqual(findClient(st.clients, "Solara#aaa").lastPollAt, null);

    await completeJob(base, jobBody, { ok: true, value: 5 }, "Solara#aaa");
    assert.equal((await job).value, 5);
    st = bridge.status() as StatusLike;
    assert.equal(findClient(st.clients, "Solara#aaa").pendingJobs, 0);
    assert.equal(st.pendingJobs, 0);

    // listClients() returns the same snapshot shape as status.clients.
    // heartbeatAgeMs is derived from Date.now() per snapshot, so two back-to-
    // back snapshots legitimately differ by a millisecond; compare the stable
    // fields (same flake class as bridge-wait-client).
    const stripVolatile = (list: unknown[]): Record<string, unknown>[] =>
      (list as Record<string, unknown>[]).map(({ heartbeatAgeMs: _h, ...rest }) => rest);
    assert.deepEqual(stripVolatile(bridge.listClients()), stripVolatile(bridge.status().clients));
  } finally {
    await bridge.stop();
  }
});

// (6) Single-client legacy regression: submit before any poll -> queued -> delivered.
test("single-client legacy flow still works (submit before poll, poll, result, status)", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const jobPromise: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 42" }, 5000);
    assert.equal(bridge.status().queuedJobs, 1);

    const pollRes: Response = await startPoll(base, "Solara");
    assert.equal(pollRes.status, 200);
    const job = (await pollRes.json()) as PollJob;
    await completeJob(base, job, { ok: true, value: 42 }, "Solara");
    const settled = await jobPromise;
    assert.equal(settled.ok, true);
    assert.equal(settled.value, 42);

    const st = bridge.status() as StatusLike;
    assert.equal(st.clientKey, "Solara");
    assert.equal(st.connected, true);
    assert.equal(st.pendingJobs, 0);
    assert.equal(st.queuedJobs, 0);
    assert.equal(st.clients.length, 1);
    assert.equal(st.clients[0].clientKey, "Solara");
    assert.equal(st.clients[0].baseClientKey, "Solara");
    assert.equal(st.clients[0].pendingJobs, 0);
  } finally {
    await bridge.stop();
  }
});

// (7) Same-session second poll replaces its waiter with 204; other sessions unaffected.
test("second poll from the SAME session replaces its waiter with 204", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const first: Promise<Response> = startPoll(base, "Same#1");
    await sleep(120);
    const second: Promise<Response> = startPoll(base, "Same#1");
    await sleep(120);

    const firstRes: Response = await first;
    assert.equal(firstRes.status, 204, "replaced waiter must end with 204");

    const t0: number = Date.now();
    const jobP: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 'same'" }, 5000);
    const secondRes: Response = await second;
    assert.ok(Date.now() - t0 < 2000, "second waiter should wake immediately");
    assert.equal(secondRes.status, 200);
    const job = (await secondRes.json()) as PollJob;
    await completeJob(base, job, { ok: true, value: "same" }, "Same#1");
    assert.equal((await jobP).value, "same");
  } finally {
    await bridge.stop();
  }
});

// (8) TTL expiry: idle sessions pruned lazily; selection cleared; key becomes unknown_client.
test("sessions idle past TTL are pruned lazily; selection cleared; key becomes unknown_client", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge({ sessionTtlMs: 120, offlineAfterMs: 90 });
  try {
    await touchKey(base, "Ghost#1");
    assert.equal(bridge.listClients().length, 1);
    bridge.selectClient("Ghost#1");
    assert.equal(bridge.listClients()[0].selected, true);

    await sleep(200);

    assert.equal(bridge.listClients().length, 0, "idle session should be pruned");
    const st = bridge.status() as StatusLike;
    assert.equal(st.clients.length, 0);
    assert.equal(st.clientKey, null, "selection cleared with pruned session");

    await assert.rejects(
      bridge.submitJob("execute", {}, { clientKey: "Ghost#1", timeoutMs: 1000 }),
      (err: RouteErrorShape) => err.code === "unknown_client",
    );

    // No sessions left -> omitted submit falls back to the legacy untargeted queue.
    const jobP: Promise<JobResultLike> = bridge.submitJob("execute", { code: "return 'late'" }, 5000);
    assert.equal(bridge.status().queuedJobs, 1);
    const pollRes: Response = await startPoll(base, "Fresh#2");
    assert.equal(pollRes.status, 200);
    const j = (await pollRes.json()) as PollJob;
    await completeJob(base, j, { ok: true, value: "late" }, "Fresh#2");
    assert.equal((await jobP).value, "late");
  } finally {
    await bridge.stop();
  }
});

// (9) submitJobMulti: fan out to connected sessions, per-client settled results.
test("submitJobMulti fans out to connected sessions with per-client settled results", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const pollA: Promise<Response> = startPoll(base, "Solara#aaa");
    await sleep(60);
    const pollB: Promise<Response> = startPoll(base, "Solara#bbb");
    await sleep(120);

    const multi: Promise<MultiEntryLike[]> = bridge.submitJobMulti("execute", { code: "return 'multi'" }, { timeoutMs: 3000 });
    const [resA, resB] = await Promise.all([pollA, pollB]);
    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);
    const jobA = (await resA.json()) as PollJob;
    const jobB = (await resB.json()) as PollJob;
    assert.equal(jobA.kind, "execute");
    assert.equal(jobB.kind, "execute");
    await completeJob(base, jobA, { ok: true, value: "A" }, "Solara#aaa");
    await completeJob(base, jobB, { ok: false, error: "boom" }, "Solara#bbb");
    const entries = await multi;
    assert.equal(entries.length, 2);
    const byKey = new Map<string, MultiEntryLike>(entries.map((e) => [e.key, e]));
    assert.equal(byKey.get("Solara#aaa")?.ok, true);
    assert.equal(byKey.get("Solara#aaa")?.result?.value, "A");
    assert.equal(byKey.get("Solara#bbb")?.ok, false);
    assert.equal(byKey.get("Solara#bbb")?.error, "boom");
    assert.equal(byKey.get("Solara#bbb")?.result?.ok, false);

    // Timeout path: one client never answers -> settled error entry, others unaffected.
    const pollA2: Promise<Response> = startPoll(base, "Solara#aaa");
    await sleep(60);
    const pollB2: Promise<Response> = startPoll(base, "Solara#bbb");
    await sleep(120);
    const multi2: Promise<MultiEntryLike[]> = bridge.submitJobMulti("execute", { code: "return 'slow'" }, { timeoutMs: 500 });
    const [rA2, rB2] = await Promise.all([pollA2, pollB2]);
    assert.equal(rA2.status, 200);
    assert.equal(rB2.status, 200);
    const jA2 = (await rA2.json()) as PollJob;
    await rB2.json(); // bbb receives the job but never posts a result
    await completeJob(base, jA2, { ok: true, value: "fast" }, "Solara#aaa");
    const entries2 = await multi2;
    const byKey2 = new Map<string, MultiEntryLike>(entries2.map((e) => [e.key, e]));
    assert.equal(byKey2.get("Solara#aaa")?.ok, true);
    assert.equal(byKey2.get("Solara#aaa")?.result?.value, "fast");
    assert.equal(byKey2.get("Solara#bbb")?.ok, false);
    assert.match(String(byKey2.get("Solara#bbb")?.error), /timed out/);
    assert.equal(bridge.status().pendingJobs, 0);
  } finally {
    await bridge.stop();
  }
});
