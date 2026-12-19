// Bridge probe-trigger hook tests: client-connected once per new session,
// capabilities per POST /capabilities ingest with stable scanVersion,
// handler exceptions swallowed, constructor opt vs setter.
// Run: npm run build && node --experimental-strip-types --test test/bridge-probe-hook.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createBridge, computeScanVersion } from "../dist/bridge.js";

// Bridge now always requires a token: pin a deterministic env token and wrap
// fetch so loopback calls carry it.
const TEST_TOKEN = "bridge-probe-hook-token";
process.env.ROBLOX_MCP_TOKEN = TEST_TOKEN;
const realFetch = globalThis.fetch;
const fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.includes("127.0.0.1:") && !url.includes("localhost:")) return realFetch(input, init);
  const headers = new Headers(init?.headers);
  if (!headers.has("x-roblox-mcp-token")) headers.set("x-roblox-mcp-token", TEST_TOKEN);
  return realFetch(input, { ...init, headers });
}) as typeof fetch;

interface Evt {
  type: string;
  clientKey: string;
  executor?: string | null;
  scanVersion?: string;
  capabilities?: { executor?: string; present: Record<string, string>; missing: string[]; raw?: unknown } | null;
  raw?: unknown;
}
interface BridgeLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  listClients(): unknown[];
  setClientEventHandler(fn: ((evt: Evt) => void) | null): void;
}

function sleep(ms: number): Promise<void> { return new Promise<void>((r) => setTimeout(r, ms)); }

// Poll condition-driven (10-25ms) instead of fixed sleeps: fixed sleeps race
// TTL expiry under parallel load (120ms TTL vs 80ms sleeps overshooting).
async function waitFor(cond: () => boolean, timeoutMs = 3000, label = "condition"): Promise<void> {
  const deadline: number = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) assert.fail(`waitFor timed out after ${timeoutMs}ms: ${label}`);
    await sleep(15);
  }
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

async function startBridge(opts?: { sessionTtlMs?: number; offlineAfterMs?: number; onClientEvent?: (evt: Evt) => void }): Promise<{ bridge: BridgeLike; base: string }> {
  const port: number = await freePort();
  const bridge = createBridge(port, opts) as unknown as BridgeLike;
  await bridge.start();
  return { bridge, base: `http://127.0.0.1:${port}` };
}

async function postCaps(base: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(`${base}/capabilities`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function touchKey(base: string, key: string): Promise<void> {
  const res: Response = await fetch(`${base}/log`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ level: "info", message: "touch", client_key: key }),
  });
  assert.equal(res.status, 200);
}

// (1) client-connected fires once per key across multiple polls/logs.
// Default (120s) TTL here: a short TTL raced fixed sleeps under load —
// sleep overshoot past TTL legitimately prunes+recreates the session,
// which correctly re-fires. waitFor on the event itself proves poll1
// registered before poll2 replaces its waiter.
test("client-connected fires once per key across multiple polls/logs", { timeout: 15000 }, async () => {
  const events: Evt[] = [];
  const { bridge, base } = await startBridge({ onClientEvent: (e: Evt) => { events.push(e); } });
  try {
    const poll1: Promise<Response> = fetch(`${base}/poll?client_key=${encodeURIComponent("Solara#aaa")}`);
    await waitFor(() => events.some((e) => e.type === "client-connected" && e.clientKey === "Solara#aaa"), 3000, "poll1 connected event");
    // Second poll from same key (replaces waiter -> poll1 settles 204) must not re-fire.
    const poll2: Promise<Response> = fetch(`${base}/poll?client_key=${encodeURIComponent("Solara#aaa")}`);
    const firstRes: Response = await poll1;
    assert.equal(firstRes.status, 204);
    await touchKey(base, "Solara#aaa");
    await touchKey(base, "Solara#bbb");
    assert.equal(events.filter((e) => e.type === "client-connected" && e.clientKey === "Solara#aaa").length, 1);
    assert.equal(events.filter((e) => e.type === "client-connected" && e.clientKey === "Solara#bbb").length, 1);
    // poll2 waiter is resolved by bridge.stop() in finally.
    void poll2.catch(() => undefined);
  } finally {
    await bridge.stop();
  }
});

// (1b) client-connected fires again after TTL prune + return (short-TTL bridge,
// prune observed via waitFor polling listClients(), which prunes lazily).
test("client-connected fires again after TTL prune + return", { timeout: 15000 }, async () => {
  const events: Evt[] = [];
  const { bridge, base } = await startBridge({ sessionTtlMs: 120, offlineAfterMs: 90, onClientEvent: (e: Evt) => { events.push(e); } });
  try {
    await touchKey(base, "Solara#aaa");
    assert.equal(events.filter((e) => e.type === "client-connected" && e.clientKey === "Solara#aaa").length, 1);
    await waitFor(() => bridge.listClients().length === 0, 3000, "session pruned past TTL");
    await touchKey(base, "Solara#aaa");
    assert.equal(events.filter((e) => e.type === "client-connected" && e.clientKey === "Solara#aaa").length, 2, "return after prune fires again");
  } finally {
    await bridge.stop();
  }
});

// (2) capabilities fires per ingest with stable scanVersion; raw body exposed (probes survives).
test("capabilities fires per ingest with stable scanVersion and raw body", { timeout: 15000 }, async () => {
  const events: Evt[] = [];
  const { bridge, base } = await startBridge({ onClientEvent: (e: Evt) => { events.push(e); } });
  try {
    const body1: Record<string, unknown> = {
      client_key: "Solara#aaa", executor: "Solara", scannedAt: "2026-01-01T00:00:00.000Z",
      present: { getgenv: "function", request: "function" }, missing: ["decompile"],
      probes: { ranAt: "x", results: [{ id: "probe.getgenv", status: "pass" }] },
    };
    const r1: Response = await postCaps(base, body1);
    assert.equal(r1.status, 200);
    assert.equal(((await r1.json()) as { ok: boolean }).ok, true);

    // Same content, different key order + scannedAt -> same scanVersion.
    const r2: Response = await postCaps(base, {
      missing: ["decompile"], present: { request: "function", getgenv: "function" },
      executor: "Solara", scannedAt: "2026-01-02T00:00:00.000Z", client_key: "Solara#aaa",
    });
    assert.equal(r2.status, 200);

    const capsEvents = events.filter((e) => e.type === "capabilities");
    assert.equal(capsEvents.length, 2, "one capabilities event per ingest");
    assert.equal(capsEvents[0]!.clientKey, "Solara#aaa");
    assert.equal(capsEvents[0]!.executor, "Solara");
    assert.match(capsEvents[0]!.scanVersion ?? "", /^[0-9a-f]{16}$/);
    assert.equal(capsEvents[0]!.scanVersion, capsEvents[1]!.scanVersion, "identical report content -> identical scanVersion");

    // Raw body exposed to callback despite normalize dropping top-level probes.
    const raw = capsEvents[0]!.raw as { probes?: unknown };
    assert.deepEqual(raw.probes, { ranAt: "x", results: [{ id: "probe.getgenv", status: "pass" }] });
    assert.equal(capsEvents[0]!.capabilities?.executor, "Solara");

    // client-connected also fired (first sight via caps) with scanVersion.
    const conn = events.filter((e) => e.type === "client-connected" && e.clientKey === "Solara#aaa");
    assert.equal(conn.length, 1);
    assert.equal(conn[0]!.executor, "Solara");
    assert.equal(conn[0]!.scanVersion, capsEvents[0]!.scanVersion);

    // Changed present set -> new scanVersion.
    const r3: Response = await postCaps(base, {
      client_key: "Solara#aaa", executor: "Solara", scannedAt: "2026-01-03T00:00:00.000Z",
      present: { getgenv: "function", request: "function", decompile: "function" }, missing: [],
    });
    assert.equal(r3.status, 200);
    const caps3 = events.filter((e) => e.type === "capabilities");
    assert.equal(caps3.length, 3);
    assert.notEqual(caps3[2]!.scanVersion, capsEvents[0]!.scanVersion, "changed present set changes scanVersion");

    // Exported helper agrees and is stable regardless of scannedAt/order.
    const v1 = computeScanVersion({ executor: "Solara", scannedAt: "a", present: { request: "function", getgenv: "function" }, missing: ["decompile"] });
    const v2 = computeScanVersion({ executor: "Solara", scannedAt: "b", present: { getgenv: "function", request: "function" }, missing: ["decompile"] });
    assert.equal(v1, v2);
    assert.equal(v1, capsEvents[0]!.scanVersion);
    assert.notEqual(computeScanVersion({ executor: "Frost", scannedAt: "a", present: { getgenv: "function", request: "function" }, missing: ["decompile"] }), v1);
    assert.notEqual(computeScanVersion({ executor: "Solara", scannedAt: "a", present: { getgenv: "function", request: "function" }, missing: [] }), v1);
  } finally {
    await bridge.stop();
  }
});

// (3) Handler throwing never breaks ingest / poll registration.
test("throwing handler does not break POST /capabilities response", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge({
    onClientEvent: () => { throw new Error("boom from handler"); },
  });
  try {
    const res: Response = await postCaps(base, {
      client_key: "Solara#aaa", executor: "Solara", scannedAt: "2026-01-01T00:00:00.000Z",
      present: { getgenv: "function" }, missing: [],
    });
    assert.equal(res.status, 200, "handler throw must not break ingest");
    const body = (await res.json()) as { ok: boolean; capabilities?: { executor?: string } };
    assert.equal(body.ok, true);
    assert.equal(body.capabilities?.executor, "Solara");
    await touchKey(base, "Solara#bbb"); // connected event also throws inside handler
    assert.equal(bridge.listClients().length, 2);
  } finally {
    await bridge.stop();
  }
});

// (4) Setter vs constructor opt: setter installs/replaces/clears.
test("setClientEventHandler installs, replaces, and clears handler", { timeout: 15000 }, async () => {
  const first: Evt[] = [];
  const second: Evt[] = [];
  const { bridge, base } = await startBridge({ onClientEvent: (e: Evt) => { first.push(e); } });
  try {
    await touchKey(base, "Solara#aaa");
    assert.equal(first.length, 1);

    bridge.setClientEventHandler((e: Evt) => { second.push(e); });
    await touchKey(base, "Solara#bbb");
    assert.equal(first.length, 1, "constructor handler replaced by setter");
    assert.equal(second.length, 1);
    assert.equal(second[0]!.clientKey, "Solara#bbb");

    bridge.setClientEventHandler(null);
    await touchKey(base, "Solara#ccc");
    assert.equal(second.length, 1, "cleared handler receives nothing");

    const res: Response = await postCaps(base, {
      client_key: "Solara#aaa", executor: "Solara", scannedAt: "2026-01-01T00:00:00.000Z",
      present: { getgenv: "function" }, missing: [],
    });
    assert.equal(res.status, 200);
    assert.equal(second.length, 1);
  } finally {
    await bridge.stop();
  }
});
