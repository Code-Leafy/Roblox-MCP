// Bridge /mcp Streamable HTTP suite (cell roblox-mcp-8bybl8-mxt5t88g7q4).
// Run: npm run build && node --experimental-strip-types --test test/bridge-mcp-http.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
// Loopback only; every bridge is stopped in finally.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { request as httpRequestRaw } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createBridge } from "../dist/bridge.js";
import type { Bridge } from "../dist/bridge.js";

const TOKEN = "secret-token-mcp";
const PROTOCOL_VERSION = "2025-03-26"; // SDK 1.32.2 DEFAULT_NEGOTIATED_PROTOCOL_VERSION

interface BridgeLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  port: number;
  setMcpServer(server: McpServer | null): void;
  getBridgeToken(): string | undefined;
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

function makeEchoServer(): McpServer {
  const server = new McpServer({ name: "test-echo", version: "0.0.1" });
  server.registerTool(
    "echo",
    { description: "echo back", inputSchema: { text: z.string() } },
    async ({ text }: { text: string }) => ({ content: [{ type: "text", text }] }),
  );
  return server;
}

async function startBridge(withServer: boolean): Promise<{ bridge: BridgeLike; server: McpServer | null; base: string; root: string }> {
  const root: string = mkdtempSync(join(tmpdir(), "roblox-mcp-http-"));
  const port: number = await freePort();
  const bridge = createBridge(port, { token: TOKEN, vfsDir: root } as never) as unknown as BridgeLike;
  let server: McpServer | null = null;
  if (withServer) {
    server = makeEchoServer();
    bridge.setMcpServer(server);
  }
  await bridge.start();
  return { bridge, server, base: `http://127.0.0.1:${port}`, root };
}

function mcpHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "x-roblox-mcp-token": TOKEN,
    "mcp-protocol-version": PROTOCOL_VERSION,
    ...(extra ?? {}),
  };
}

async function rpc(base: string, body: unknown, extraHeaders?: Record<string, string>): Promise<Response> {
  return fetch(`${base}/mcp`, { method: "POST", headers: mcpHeaders(extraHeaders), body: JSON.stringify(body) });
}

function initializeBody(id: number): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "bridge-mcp-http-test", version: "0.0.1" },
    },
  };
}

interface JsonRpcResult { jsonrpc?: string; id?: unknown; result?: Record<string, any>; error?: Record<string, any> }

/** Raw node:http POST (fetch may refuse to forge Origin). Returns status/headers/body text. */
function rawPost(port: number, path: string, headers: Record<string, string>, body: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((res, rej) => {
    const r = httpRequestRaw({ host: "127.0.0.1", port, path, method: "POST", headers }, (resp) => {
      let data = "";
      resp.on("data", (d: Buffer) => { data += d.toString("utf8"); });
      resp.on("end", () => res({ status: resp.statusCode ?? 0, headers: resp.headers, body: data }));
    });
    r.once("error", rej);
    r.end(body);
  });
}

async function stopAll(bridge: BridgeLike, server: McpServer | null, root?: string): Promise<void> {
  try { await bridge.stop(); } catch { /* ignore */ }
  if (server) { try { await server.close(); } catch { /* ignore */ } }
  if (root) { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } }
}

// ---------------------------------------------------------------------------
// 1. Happy path: initialize (stateful session id) -> tools/list -> tools/call
// ---------------------------------------------------------------------------

test("/mcp: initialize -> session id header; tools/list has echo; tools/call round-trips; second session independent; /health mcpHttp", { timeout: 20000 }, async () => {
  const { bridge, server, base, root } = await startBridge(true);
  try {
    assert.equal(bridge.getBridgeToken(), TOKEN);
    const health = (await (await fetch(`${base}/health`, { headers: { "x-roblox-mcp-token": TOKEN } })).json()) as { mcpHttp?: boolean; protocolVersion: string };
    assert.equal(health.mcpHttp, true, "health advertises mcpHttp when a server is attached");
    assert.equal(health.protocolVersion, "14", "bridge protocol unchanged");

    const initRes: Response = await rpc(base, initializeBody(1));
    assert.equal(initRes.status, 200);
    const sessionId: string | null = initRes.headers.get("mcp-session-id");
    assert.ok(typeof sessionId === "string" && sessionId.length > 0, "stateful session id header present");
    const init = (await initRes.json()) as JsonRpcResult;
    assert.equal(init.id, 1);
    assert.equal(init.result?.protocolVersion, PROTOCOL_VERSION);
    const auth: Record<string, string> = { "mcp-session-id": sessionId as string };

    // initialized notification (202, no body expected)
    const notifRes: Response = await rpc(base, { jsonrpc: "2.0", method: "notifications/initialized" }, auth);
    assert.equal(notifRes.status, 202);

    const listRes: Response = await rpc(base, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, auth);
    assert.equal(listRes.status, 200);
    const list = (await listRes.json()) as JsonRpcResult;
    const tools: Array<{ name: string }> = (list.result?.tools ?? []) as Array<{ name: string }>;
    assert.ok(tools.some((t) => t.name === "echo"), "tools/list contains echo");

    const callRes: Response = await rpc(base, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { text: "hello-bridge" } } }, auth);
    assert.equal(callRes.status, 200);
    const call = (await callRes.json()) as JsonRpcResult;
    const content: Array<{ type: string; text?: string }> = (call.result?.content ?? []) as Array<{ type: string; text?: string }>;
    assert.equal(content[0]?.text, "hello-bridge", "echo result round-trips");

    // Second independent session gets a different id and can list tools.
    const init2: Response = await rpc(base, initializeBody(1));
    assert.equal(init2.status, 200);
    const session2: string | null = init2.headers.get("mcp-session-id");
    assert.ok(session2 && session2 !== sessionId, "second session has distinct id");
    await init2.json();
    const list2 = (await (await rpc(base, { jsonrpc: "2.0", id: 9, method: "tools/list", params: {} }, { "mcp-session-id": session2 as string })).json()) as JsonRpcResult;
    assert.ok(((list2.result?.tools ?? []) as Array<{ name: string }>).some((t) => t.name === "echo"));

    // Unknown session id -> 404 (stateful SDK semantics via bridge map).
    const bogus: Response = await rpc(base, { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }, { "mcp-session-id": "no-such-session" });
    assert.equal(bogus.status, 404);
    await bogus.text();
  } finally { await stopAll(bridge, server, root); }
});

// ---------------------------------------------------------------------------
// 2. Token guard on /mcp (no loader-bootstrap exception)
// ---------------------------------------------------------------------------

test("/mcp: no token -> 401; wrong token -> 401", { timeout: 15000 }, async () => {
  const { bridge, server, base, root } = await startBridge(true);
  try {
    const noToken = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(initializeBody(1)),
    });
    assert.equal(noToken.status, 401);
    await noToken.text();

    const wrong = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...mcpHeaders(), "x-roblox-mcp-token": "wrong-token" },
      body: JSON.stringify(initializeBody(1)),
    });
    assert.equal(wrong.status, 401);
    await wrong.text();
  } finally { await stopAll(bridge, server, root); }
});

// ---------------------------------------------------------------------------
// 3. Origin guard precedes auth on /mcp (403 even with valid token; and 403-not-401 without)
// ---------------------------------------------------------------------------

test("/mcp: Origin header with valid token -> 403 browser_origin_rejected (before auth)", { timeout: 15000 }, async () => {
  const { bridge, server, root } = await startBridge(true);
  try {
    const body: string = JSON.stringify(initializeBody(1));
    const withOrigin = await rawPost(bridge.port, "/mcp", {
      host: `127.0.0.1:${bridge.port}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-roblox-mcp-token": TOKEN,
      origin: "https://evil.example",
      "content-length": String(Buffer.byteLength(body)),
    }, body);
    assert.equal(withOrigin.status, 403);
    assert.ok(withOrigin.body.includes("browser_origin_rejected"), `403 body codes browser_origin_rejected (got ${withOrigin.body})`);

    const originNoToken = await rawPost(bridge.port, "/mcp", {
      host: `127.0.0.1:${bridge.port}`,
      "content-type": "application/json",
      origin: "http://localhost:3000",
      "content-length": String(Buffer.byteLength(body)),
    }, body);
    assert.equal(originNoToken.status, 403, "Origin check precedes token auth on /mcp too");
  } finally { await stopAll(bridge, server, root); }
});

// ---------------------------------------------------------------------------
// 4. Without setMcpServer: /mcp -> 404 (after guards) and no mcpHttp in /health
// ---------------------------------------------------------------------------

test("/mcp without setMcpServer -> 404; /health has no mcpHttp:true", { timeout: 15000 }, async () => {
  const { bridge, server, base, root } = await startBridge(false);
  try {
    assert.equal(server, null);
    const res: Response = await rpc(base, initializeBody(1));
    assert.equal(res.status, 404);
    const body = (await res.json()) as { code?: string };
    assert.equal(body.code, "mcp_not_configured");

    const health = (await (await fetch(`${base}/health`, { headers: { "x-roblox-mcp-token": TOKEN } })).json()) as { mcpHttp?: boolean; protocolVersion: string };
    assert.notEqual(health.mcpHttp, true, "mcpHttp absent/false when no server attached");
    assert.equal(health.protocolVersion, "14");

    // Guards still first: unauthenticated /mcp is 401, not 404.
    const denied = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(denied.status, 401);
    await denied.text();
  } finally { await stopAll(bridge, server, root); }
});

// ---------------------------------------------------------------------------
// 5. Production shape: server already connected to another transport (stdio
//    stand-in). HTTP initialize/tools/call must answer over HTTP and must
//    not leak responses onto the primary transport.
// ---------------------------------------------------------------------------

test("/mcp with server already connected elsewhere (stdio stand-in): HTTP round-trips, primary transport untouched", { timeout: 20000 }, async () => {
  const root: string = mkdtempSync(join(tmpdir(), "roblox-mcp-http-"));
  const port: number = await freePort();
  const bridge = createBridge(port, { token: TOKEN, vfsDir: root } as never) as unknown as BridgeLike;
  const server: McpServer = makeEchoServer();
  const primarySent: unknown[] = [];
  const primary = {
    start: async (): Promise<void> => undefined,
    send: async (m: unknown): Promise<void> => { primarySent.push(m); },
    close: async (): Promise<void> => undefined,
  };
  await server.connect(primary as never); // stdio stand-in: server now owned elsewhere
  bridge.setMcpServer(server);
  const base: string = `http://127.0.0.1:${port}`;
  try {
    await bridge.start();
    const initRes: Response = await rpc(base, initializeBody(1));
    assert.equal(initRes.status, 200);
    const sessionId: string | null = initRes.headers.get("mcp-session-id");
    assert.ok(sessionId, "session id issued in swap mode");
    const init = (await initRes.json()) as JsonRpcResult;
    assert.equal(init.result?.protocolVersion, PROTOCOL_VERSION);
    const auth: Record<string, string> = { "mcp-session-id": sessionId as string };
    assert.equal((await rpc(base, { jsonrpc: "2.0", method: "notifications/initialized" }, auth)).status, 202);
    const call = (await (await rpc(base, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "echo", arguments: { text: "via-http" } } }, auth)).json()) as JsonRpcResult;
    const content: Array<{ text?: string }> = (call.result?.content ?? []) as Array<{ text?: string }>;
    assert.equal(content[0]?.text, "via-http");
    await new Promise<void>((r) => setTimeout(r, 50));
    assert.deepEqual(primarySent, [], "no HTTP responses leaked onto the primary (stdio) transport");
  } finally {
    await stopAll(bridge, server, root);
  }
});
