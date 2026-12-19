// Mock-client replay harness: fake Roblox client over the REAL bridge HTTP
// surface (test-only, loopback-only). Exercises cancel-free scenarios:
//   1. happy submitJob -> long-poll -> /result round-trip (execute / instance_tree / remote_fire fixtures)
//   2. job timeout when the poller receives the job but never answers
//   3. client_offline after the heartbeat TTL once polling stops
//   4. crash/reconnect mid-job: pending job settles, capabilities re-post on reconnect
//   5. wrong-token /poll -> 401
//   6. Origin-bearing /poll -> 403 (requires the bridge Origin guard; fails loudly if not landed yet)
//
// Run: npm run build && node --experimental-strip-types --test test/mock-client-replay.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Bridge, BridgeOptions } from "../dist/bridge.js";
import {
  MockClient,
  delay,
  fetchWithinDeadline,
  loadMockFixtures,
  resolveBridgeToken,
  waitForCondition,
} from "./helpers/mock-client.ts";
import type { MockCapabilityReport, MockClientOptions } from "./helpers/mock-client.ts";

// Set the env token BEFORE bridge.js evaluates (robust regardless of whether
// the bridge resolves the env override at module load or in its constructor).
const TEST_TOKEN = "mock-client-replay-token";
process.env.ROBLOX_MCP_TOKEN = TEST_TOKEN;
const { createBridge } = await import("../dist/bridge.js");

const fixtures = loadMockFixtures();
const CLIENT_KEY: string = fixtures.replay.client_key ?? "MockClient#replay";

function makeClient(base: string, overrides?: Partial<MockClientOptions>): MockClient {
  return new MockClient({
    base,
    clientKey: CLIENT_KEY,
    capabilities: fixtures.capabilities,
    replay: fixtures.replay,
    ...(overrides ?? {}),
  });
}

function freePort(): Promise<number> {
  return new Promise<number>((resolveP, rejectP) => {
    const srv = createServer();
    srv.once("error", rejectP);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => resolveP(port));
    });
  });
}

interface BridgeHandle {
  bridge: Bridge;
  base: string;
  root: string;
  cleanup: () => Promise<void>;
}

async function startReplayBridge(opts?: BridgeOptions): Promise<BridgeHandle> {
  const root = mkdtempSync(join(tmpdir(), "roblox-mcp-mock-client-"));
  const port = await freePort();
  const bridge = createBridge(port, { vfsDir: root, ...(opts ?? {}) });
  try {
    await bridge.start();
  } catch (e) {
    rmSync(root, { recursive: true, force: true });
    throw e;
  }
  return {
    bridge,
    base: `http://127.0.0.1:${port}`,
    root,
    cleanup: async () => {
      await bridge.stop();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function attachedEntry(bridge: Bridge, clientKey: string) {
  return bridge.listClients().find((c) => c.clientKey === clientKey && c.connected && c.attached === true);
}

interface BridgeJobResult {
  ok: boolean;
  value?: unknown;
  error?: string;
  logs?: unknown;
}

type SettledJob =
  | { state: "pending" }
  | { state: "resolved"; value: BridgeJobResult }
  | { state: "rejected"; error: Error };

async function settleWithin(jobPromise: Promise<BridgeJobResult>, ms: number): Promise<SettledJob> {
  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<SettledJob>((resolveP) => {
    timer = setTimeout(() => resolveP({ state: "pending" }), ms);
    if (typeof timer.unref === "function") timer.unref();
  });
  const settled: Promise<SettledJob> = jobPromise.then(
    (value) => ({ state: "resolved", value }) as SettledJob,
    (err: unknown) => ({ state: "rejected", error: err instanceof Error ? err : new Error(String(err)) }) as SettledJob,
  );
  try {
    return await Promise.race([settled, timeout]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// 1. Happy path: submitJob -> long-poll -> /result round-trip per fixture kind.
// ---------------------------------------------------------------------------
test("happy path: submitJob -> long-poll -> /result round-trip for execute, instance_tree, remote_fire", { timeout: 15000 }, async () => {
  const handle = await startReplayBridge();
  const client = makeClient(handle.base);
  try {
    assert.equal(resolveBridgeToken().source, "env", "harness token resolves from ROBLOX_MCP_TOKEN");
    await client.connect();
    assert.equal(client.capabilitiesPosts, 1);
    await waitForCondition(() => attachedEntry(handle.bridge, CLIENT_KEY) !== undefined, 2500, "mock client attached");

    const kinds = ["execute", "instance_tree", "remote_fire"];
    for (const kind of kinds) {
      const fx = fixtures.replay.kinds[kind];
      assert.ok(fx, `fixture kind ${kind} must exist`);
      const result = await handle.bridge.submitJob(fx.job.kind, fx.job.payload, { clientKey: CLIENT_KEY, timeoutMs: 5000 });
      assert.equal(result.ok, true, `${kind} job resolves ok`);
      assert.deepEqual(result.value, fx.result.value, `${kind} fixture value round-trips`);
      assert.deepEqual(result.logs, fx.result.logs, `${kind} fixture logs round-trip`);
    }

    assert.deepEqual(client.jobsReceived.map((j) => j.kind), kinds, "poller saw each job once in order");
    // The bridge resolves submitJob when /result is received; the mock client
    // counts resultsPosted after the HTTP response is consumed, so wait briefly.
    await waitForCondition(() => client.resultsPosted === kinds.length, 1000, "mock client finished posting all results");
    assert.equal(client.resultsPosted, kinds.length);
    assert.deepEqual(client.resultErrors, []);
    assert.deepEqual(client.errors, []);

    const entry = handle.bridge.listClients().find((c) => c.clientKey === CLIENT_KEY);
    assert.ok(entry, "client entry present");
    assert.equal(entry.connected, true);
    assert.equal(entry.ready, true);
    assert.equal(entry.protocolVersion, "14", "protocol header X-Roblox-Mcp-Protocol: 14 observed by bridge");
    assert.equal(entry.protocolStale, undefined);
    assert.equal(entry.executor, fixtures.capabilities.executor);
    assert.equal(entry.executorVersion, "mock-1.0.0");
    assert.equal(entry.pendingJobs, 0);
    assert.equal(entry.queuedJobs, 0);
  } finally {
    await client.stop();
    await handle.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 2. Job timeout when the poller receives the job but never answers.
// ---------------------------------------------------------------------------
test("job timeout when poller receives the job but never POSTs /result", { timeout: 10000 }, async () => {
  const handle = await startReplayBridge();
  const client = makeClient(handle.base, { autoAnswer: false });
  try {
    await client.connect();
    await waitForCondition(() => attachedEntry(handle.bridge, CLIENT_KEY) !== undefined, 2500, "silent mock client attached");

    const fx = fixtures.replay.kinds.execute;
    const startedAt = Date.now();
    const jobPromise = handle.bridge.submitJob(fx.job.kind, fx.job.payload, { clientKey: CLIENT_KEY, timeoutMs: 300 });
    const delivered = await client.nextJob(1500);
    assert.equal(delivered.kind, "execute");
    assert.deepEqual(delivered.payload, fx.job.payload);

    await assert.rejects(jobPromise, (err: Error) => {
      assert.match(err.message, /timed out after 300ms/);
      return true;
    });
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 250, `timeout should honor timeoutMs (~300ms), elapsed ${elapsed}ms`);
    assert.ok(elapsed < 3000, `timeout should stay bounded, elapsed ${elapsed}ms`);
    assert.equal(client.resultsPosted, 0, "silent poller posted no result");
    assert.equal(handle.bridge.status().pendingJobs, 0, "timed-out job removed from pending");
    assert.ok(handle.bridge.metrics().jobs.timedOut >= 1, "metrics count the timeout");
  } finally {
    await client.stop();
    await handle.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 3. client_offline after the heartbeat TTL once polling stops.
// ---------------------------------------------------------------------------
test("client_offline after heartbeat TTL once polling stops", { timeout: 10000 }, async () => {
  const handle = await startReplayBridge({ offlineAfterMs: 180, sessionTtlMs: 5000 });
  const client = makeClient(handle.base);
  try {
    await client.connect();
    await waitForCondition(() => attachedEntry(handle.bridge, CLIENT_KEY) !== undefined, 2500, "mock client attached");

    await client.stop(); // stop polling: no more heartbeats
    await delay(320); // past offlineAfterMs, still inside sessionTtlMs

    const entry = handle.bridge.listClients().find((c) => c.clientKey === CLIENT_KEY);
    assert.ok(entry, "session still within sessionTtlMs (offline, not pruned)");
    assert.equal(entry.connected, false);
    assert.equal(entry.state, "offline");
    assert.equal(entry.ready, false);
    assert.equal(handle.bridge.status().connected, false);

    const fx = fixtures.replay.kinds.execute;
    await assert.rejects(
      handle.bridge.submitJob(fx.job.kind, fx.job.payload, { clientKey: CLIENT_KEY, timeoutMs: 1000 }),
      (err: Error & { code?: string }) => {
        assert.equal(err.code, "client_offline");
        assert.match(err.message, /client_offline/);
        return true;
      },
    );
  } finally {
    await client.stop();
    await handle.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 4. Crash/reconnect: poller dies mid-job, reconnects after TTL, pending job
//    settles (client_offline) instead of hanging; capabilities re-post.
// ---------------------------------------------------------------------------
test("crash/reconnect: pending job settles and capabilities re-post after poller restart", { timeout: 15000 }, async () => {
  const SESSION_TTL_MS = 300;
  const handle = await startReplayBridge({ sessionTtlMs: SESSION_TTL_MS, offlineAfterMs: 150 });
  const first = makeClient(handle.base, { autoAnswer: false });
  let reconnected: MockClient | null = null;
  try {
    await first.connect();
    await waitForCondition(() => attachedEntry(handle.bridge, CLIENT_KEY) !== undefined, 2500, "first poller attached");

    const fx = fixtures.replay.kinds.execute;
    // Long job timeout so a hang fails our bounded settle check, not the timer.
    const jobPromise = handle.bridge.submitJob(fx.job.kind, fx.job.payload, { clientKey: CLIENT_KEY, timeoutMs: 10_000 });
    jobPromise.catch(() => undefined);
    const delivered = await first.nextJob(2000);
    assert.equal(delivered.kind, "execute");

    // Crash mid-job: abort the long-poll without posting /result.
    await first.stop();
    assert.equal(first.resultsPosted, 0, "crashed poller never answered");

    // Let the crashed session age past the session TTL, then reconnect a new
    // poller with the same clientKey. Its first /poll lazily prunes the dead
    // session, settling the pending job instead of leaving it to hang.
    await delay(SESSION_TTL_MS + 150);
    const reconnectedCaps: MockCapabilityReport = {
      ...fixtures.capabilities,
      scannedAt: "2026-12-18T12:00:01.000Z",
      raw: { ...(fixtures.capabilities.raw ?? {}), executorVersion: "mock-2.0.0" },
    };
    reconnected = makeClient(handle.base, { capabilities: reconnectedCaps, autoAnswer: true });
    reconnected.startPolling();

    const settled = await settleWithin(jobPromise, 2500);
    assert.notEqual(settled.state, "pending", "pending job must settle after poller reconnect, not hang");
    if (settled.state === "resolved") {
      assert.equal(settled.value.ok, true, "if bridge redelivered the job, reconnected poller answers ok");
    } else if (settled.state === "rejected") {
      assert.match(settled.error.message, /client_offline/, "crashed session's pending job rejects client_offline");
    }

    // Reconnect re-posts capabilities (new scannedAt / executorVersion proves ingest).
    const capRes = await reconnected.postCapabilities();
    assert.equal(capRes.status, 200);
    assert.equal(reconnected.capabilitiesPosts, 1);
    assert.equal(first.capabilitiesPosts + reconnected.capabilitiesPosts, 2, "capabilities posted on connect and re-posted on reconnect");
    await waitForCondition(() => {
      const e = handle.bridge.listClients().find((c) => c.clientKey === CLIENT_KEY);
      return (
        e !== undefined &&
        e.connected === true &&
        e.capabilitiesScannedAt === reconnectedCaps.scannedAt &&
        e.executorVersion === "mock-2.0.0"
      );
    }, 2500, "reconnected capabilities ingested by bridge");

    const entry = handle.bridge.listClients().find((c) => c.clientKey === CLIENT_KEY);
    assert.ok(entry);
    assert.equal(entry.executor, fixtures.capabilities.executor);
    assert.equal(entry.executorVersion, "mock-2.0.0");
    assert.equal(entry.capabilitiesScannedAt, "2026-12-18T12:00:01.000Z");
    assert.equal(entry.pendingJobs, 0, "settled job no longer pending");
  } finally {
    if (reconnected !== null) await reconnected.stop();
    await first.stop();
    await handle.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 5. Wrong-token poll -> 401 (ROBLOX_MCP_TOKEN is set for the spawned bridge).
// ---------------------------------------------------------------------------
test("wrong-token poll is rejected with 401", { timeout: 10000 }, async () => {
  const handle = await startReplayBridge();
  const client = makeClient(handle.base);
  try {
    assert.equal(resolveBridgeToken().source, "env");
    const wrong = await fetchWithinDeadline((signal) => client.requestPoll({ token: "definitely-wrong-token", signal }), 1500);
    assert.equal(wrong.timedOut, false, "wrong-token poll must answer immediately, not long-poll");
    assert.equal(wrong.status, 401, `wrong-token poll expected 401, got ${String(wrong.status)} (body: ${wrong.body.slice(0, 200)})`);

    const missing = await fetchWithinDeadline((signal) => client.requestPoll({ token: null, signal }), 1500);
    assert.equal(missing.timedOut, false, "missing-token poll must answer immediately");
    assert.equal(missing.status, 401, `missing-token poll expected 401, got ${String(missing.status)}`);
  } finally {
    await handle.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6. Origin-bearing poll -> 403.
//    Depends on the bridge's Origin guard (parallel auth worker). If that
//    guard has not landed, this fails loudly with the observed status/timeout
//    rather than weakening the assertion.
// ---------------------------------------------------------------------------
test("origin-bearing poll is rejected with 403", { timeout: 10000 }, async () => {
  const handle = await startReplayBridge();
  const client = makeClient(handle.base);
  try {
    const originRes = await fetchWithinDeadline(
      (signal) => client.requestPoll({ headers: { Origin: "https://evil.example" }, signal }),
      1500,
    );
    assert.equal(
      originRes.timedOut,
      false,
      "Origin-bearing /poll expected 403 promptly; request was still pending after 1500ms (bridge Origin guard not present in dist?)",
    );
    assert.equal(originRes.error, null, `Origin-bearing /poll request errored: ${String(originRes.error)}`);
    assert.equal(
      originRes.status,
      403,
      `Origin-bearing /poll expected 403, got ${String(originRes.status)} (body: ${originRes.body.slice(0, 200)})`,
    );
  } finally {
    await handle.cleanup();
  }
});
