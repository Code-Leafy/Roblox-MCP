// Bridge waitForClient + explicit attachment/heartbeat state tests.
// Run: npm run build && node --experimental-strip-types --test test/bridge-wait-client.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createBridge, BRIDGE_PROTOCOL_VERSION } from "../dist/bridge.js";

// Bridge now always requires a token: pin a deterministic env token and wrap
// fetch so loopback calls carry it.
const TEST_TOKEN = "bridge-wait-client-token";
process.env.ROBLOX_MCP_TOKEN = TEST_TOKEN;
const realFetch = globalThis.fetch;
const fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.includes("127.0.0.1:") && !url.includes("localhost:")) return realFetch(input, init);
  const headers = new Headers(init?.headers);
  if (!headers.has("x-roblox-mcp-token")) headers.set("x-roblox-mcp-token", TEST_TOKEN);
  return realFetch(input, { ...init, headers });
}) as typeof fetch;

interface ClientEntryLike {
  clientKey: string; state: string; ready: boolean; connected: boolean;
  attached?: boolean; heartbeatAt?: string; heartbeatAgeMs?: number;
  pollCount?: number; heartbeatCount?: number; lastPollAt: string | null;
}
interface AttachmentLike {
  attached: boolean; protocolVersion: string;
  connectedClients: number; attachedClients: number;
  heartbeatAt: string | null; heartbeatAgeMs: number | null;
}
interface WaitResultLike {
  connected: boolean; timedOut: boolean; aborted: boolean;
  waitedMs: number; client: ClientEntryLike | null;
  status: { attachment?: AttachmentLike; clients: ClientEntryLike[] };
}
interface BridgeLike {
  start(): Promise<void>; stop(): Promise<void>;
  listClients(): ClientEntryLike[];
  clientStatus(): { attachment?: AttachmentLike; clients: ClientEntryLike[]; connected: boolean };
  attachmentState(): AttachmentLike;
  waitForClient(opts?: unknown): Promise<WaitResultLike>;
}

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

async function startBridge(opts?: { sessionTtlMs?: number; offlineAfterMs?: number }): Promise<{ bridge: BridgeLike; base: string }> {
  const port: number = await freePort();
  const bridge = createBridge(port, opts) as unknown as BridgeLike;
  await bridge.start();
  return { bridge, base: `http://127.0.0.1:${port}` };
}

async function postCaps(base: string, key: string): Promise<void> {
  const res = await fetch(`${base}/capabilities`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_key: key, executor: "Solara", present: { execute: "function" }, missing: [] }),
  });
  assert.equal(res.status, 200);
}

async function touchLog(base: string, key: string): Promise<void> {
  const res = await fetch(`${base}/log`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ level: "info", message: "hb", client_key: key }),
  });
  assert.equal(res.status, 200);
}

/** Fire a poll in the background (it long-waits ~10s unless a job lands; bridge.stop releases it). */
function backgroundPoll(base: string, key: string): Promise<Response> {
  const p = fetch(`${base}/poll?client_key=${encodeURIComponent(key)}`);
  void p.catch(() => undefined);
  return p;
}

test("protocol version stays 14", () => {
  assert.equal(BRIDGE_PROTOCOL_VERSION, "14");
});

test("attachment/heartbeat: log-only client is connected but NOT attached; polling attaches", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    await touchLog(base, "Solara#hb1");
    let entry = bridge.listClients().find((c) => c.clientKey === "Solara#hb1");
    assert.ok(entry, "entry after /log");
    assert.equal(entry!.connected, true);
    // Pinned entry key set: per-entry attachment detail is omitted until the loader polls.
    assert.equal(entry!.attached, undefined);
    assert.equal(entry!.pollCount, undefined);
    assert.equal(entry!.heartbeatAt, undefined);
    assert.equal(entry!.lastPollAt, null);
    const pre = bridge.attachmentState();
    assert.equal(pre.attached, false, "log-only client is not attached");
    assert.equal(pre.connectedClients, 1);
    assert.equal(pre.attachedClients, 0);
    assert.equal(typeof pre.heartbeatAt, "string");
    assert.ok((pre.heartbeatAgeMs ?? 9999) < 5000, "fresh heartbeat age");

    void backgroundPoll(base, "Solara#hb1");
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      entry = bridge.listClients().find((c) => c.clientKey === "Solara#hb1");
      if (entry?.attached) break;
      await sleep(15);
    }
    assert.ok(entry, "entry after poll");
    assert.equal(entry!.attached, true, "polling loader is attached");
    assert.ok((entry!.pollCount ?? 0) >= 1);
    assert.ok((entry!.heartbeatCount ?? 0) >= 2, "log + poll heartbeats");
    assert.equal(typeof entry!.heartbeatAt, "string");
    assert.ok((entry!.heartbeatAgeMs ?? 9999) < 5000);
    assert.ok(entry!.lastPollAt, "lastPollAt recorded");

    const att = bridge.attachmentState();
    assert.equal(att.attached, true);
    assert.equal(att.protocolVersion, "14");
    assert.equal(att.attachedClients, 1);
    assert.equal(att.connectedClients, 1);
    assert.equal(typeof att.heartbeatAt, "string");
    assert.ok((att.heartbeatAgeMs ?? 9999) < 5000);
    const st = bridge.clientStatus();
    // heartbeatAgeMs is a live value recomputed on each call, so compare the
    // stable fields exactly and allow a small drift on the age itself.
    assert.equal(st.attachment?.attached, att.attached);
    assert.equal(st.attachment?.protocolVersion, att.protocolVersion);
    assert.equal(st.attachment?.connectedClients, att.connectedClients);
    assert.equal(st.attachment?.attachedClients, att.attachedClients);
    assert.equal(st.attachment?.heartbeatAt, att.heartbeatAt);
    assert.ok(
      Math.abs((st.attachment?.heartbeatAgeMs ?? 0) - (att.heartbeatAgeMs ?? 0)) <= 50,
      "heartbeat age is live; allow sub-100ms drift between two reads",
    );
  } finally { await bridge.stop(); }
});

test("attachment goes stale/offline after offlineAfterMs with no heartbeat", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge({ offlineAfterMs: 120, sessionTtlMs: 60_000 });
  try {
    await touchLog(base, "Solara#stale");
    assert.equal(bridge.listClients()[0]!.connected, true);
    await sleep(220);
    const entry = bridge.listClients()[0]!;
    assert.equal(entry.connected, false);
    assert.equal(entry.state, "offline");
    const att = bridge.attachmentState();
    assert.equal(att.attached, false);
    assert.equal(att.connectedClients, 0);
    assert.ok((att.heartbeatAgeMs ?? 0) >= 120, "heartbeat age reflects idle time");
  } finally { await bridge.stop(); }
});

test("waitForClient resolves immediately when a ready client is already attached", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    void backgroundPoll(base, "Solara#ready1");
    await postCaps(base, "Solara#ready1");
    const res = await bridge.waitForClient({ timeoutMs: 2000, requireReady: true, pollIntervalMs: 20 });
    assert.equal(res.connected, true);
    assert.equal(res.timedOut, false);
    assert.equal(res.aborted, false);
    assert.equal(res.client?.clientKey, "Solara#ready1");
    assert.equal(res.client?.attached, true);
    assert.equal(res.client?.ready, true);
    assert.equal(res.status.attachment?.attached, true);
    assert.ok(res.waitedMs < 2000);
  } finally { await bridge.stop(); }
});

test("waitForClient waits for a later poll and wakes promptly", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const waiting = bridge.waitForClient({ timeoutMs: 5000, pollIntervalMs: 25 });
    await sleep(120);
    void backgroundPoll(base, "Solara#late");
    const res = await waiting;
    assert.equal(res.connected, true);
    assert.equal(res.timedOut, false);
    assert.equal(res.client?.clientKey, "Solara#late");
    assert.ok(res.waitedMs >= 80, `waited ${res.waitedMs}ms`);
    assert.ok(res.waitedMs < 4000, `woke promptly, waited ${res.waitedMs}ms`);
  } finally { await bridge.stop(); }
});

test("waitForClient(requireReady) keeps waiting past a polled-but-unscanned client, then resolves after capabilities", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    void backgroundPoll(base, "Solara#needs-scan");
    await sleep(80);
    const waiting = bridge.waitForClient({ timeoutMs: 5000, requireReady: true, pollIntervalMs: 20 });
    await sleep(150);
    await postCaps(base, "Solara#needs-scan");
    const res = await waiting;
    assert.equal(res.connected, true);
    assert.equal(res.timedOut, false);
    assert.equal(res.client?.ready, true);
  } finally { await bridge.stop(); }
});

test("waitForClient times out honestly (no client, then wrong client)", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const t0 = Date.now();
    const none = await bridge.waitForClient({ timeoutMs: 250, pollIntervalMs: 20 });
    assert.equal(none.connected, false);
    assert.equal(none.timedOut, true);
    assert.equal(none.client, null);
    assert.ok(Date.now() - t0 >= 200, "actually waited");
    assert.equal(none.status.attachment?.protocolVersion, "14");

    await touchLog(base, "Solara#other");
    const wrong = await bridge.waitForClient({ timeoutMs: 250, clientKey: "Solara#wanted", pollIntervalMs: 20 });
    assert.equal(wrong.connected, false);
    assert.equal(wrong.timedOut, true);
    assert.equal(wrong.client, null);
    // ...but the wanted key arriving resolves a fresh wait immediately.
    void backgroundPoll(base, "Solara#wanted");
    const hit = await bridge.waitForClient({ timeoutMs: 3000, clientKey: "Solara#wanted", pollIntervalMs: 20 });
    assert.equal(hit.connected, true);
    assert.equal(hit.client?.clientKey, "Solara#wanted");
  } finally { await bridge.stop(); }
});

test("waitForClient honors AbortSignal without rejecting", { timeout: 15000 }, async () => {
  const { bridge } = await startBridge();
  try {
    const ctl = new AbortController();
    const waiting = bridge.waitForClient({ timeoutMs: 30_000, pollIntervalMs: 20, signal: ctl.signal });
    await sleep(80);
    ctl.abort();
    const res = await waiting;
    assert.equal(res.aborted, true);
    assert.equal(res.connected, false);
    assert.equal(res.timedOut, false);
    assert.ok(res.waitedMs < 5000);
  } finally { await bridge.stop(); }
});

test("waitForClient(0) is an immediate snapshot check", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const empty = await bridge.waitForClient({ timeoutMs: 0 });
    assert.equal(empty.connected, false);
    assert.equal(empty.timedOut, true);
    void backgroundPoll(base, "Solara#snap");
    await sleep(80);
    const hit = await bridge.waitForClient(0);
    assert.equal(hit.connected, true);
    assert.equal(hit.timedOut, false);
  } finally { await bridge.stop(); }
});

test("GET /health exposes attachment + protocol 14 header; GET /wait-for-client long-polls", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const healthRes = await fetch(`${base}/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get("x-roblox-mcp-protocol"), "14");
    const health = (await healthRes.json()) as { ok: boolean; attachment?: AttachmentLike };
    assert.equal(health.ok, true);
    assert.equal(health.attachment?.attached, false, "nothing attached at session start");
    assert.equal(health.attachment?.protocolVersion, "14");

    const waiting = fetch(`${base}/wait-for-client?timeoutMs=5000&ready=1&attached=1`);
    await sleep(120);
    void backgroundPoll(base, "Solara#httpwait");
    await postCaps(base, "Solara#httpwait");
    const res = await waiting;
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; connected: boolean; timedOut: boolean; client?: { clientKey: string } | null; attachment?: AttachmentLike };
    assert.equal(body.ok, true);
    assert.equal(body.connected, true);
    assert.equal(body.timedOut, false);
    assert.equal(body.client?.clientKey, "Solara#httpwait");
    assert.equal(body.attachment?.attached, true);

    const miss = await (await fetch(`${base}/wait-for-client?timeoutMs=150&client_key=${encodeURIComponent("Solara#absent")}`)).json() as { connected: boolean; timedOut: boolean };
    assert.equal(miss.connected, false);
    assert.equal(miss.timedOut, true);
  } finally { await bridge.stop(); }
});
