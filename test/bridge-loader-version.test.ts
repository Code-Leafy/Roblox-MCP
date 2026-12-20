// Bridge loader/server version headers (loader-version-announce design §6.3):
// parseLoaderVersion anchor units, GET /loader.lua + /poll 200/204 header
// fixtures, poll-200 body untouched, protocol stays "14".
// Run: npm run build && node --experimental-strip-types --test test/bridge-loader-version.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createBridge,
  BRIDGE_PROTOCOL_VERSION,
  LOADER_VERSION_HEADER,
  SERVER_VERSION_HEADER,
  parseLoaderVersion,
} from "../dist/bridge.js";

delete process.env.ROBLOX_MCP_TOKEN;

const root: string = resolve(import.meta.dirname, "..");

// The test's own copy of the anchor regex — independent of the bridge export.
const ANCHOR_RE = /local LOADER_VERSION\s*=\s*"(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)"\s*--\s*ROBLOX_MCP_LOADER_VERSION/;

function expectedLoaderVersion(): string {
  const text = readFileSync(resolve(root, "roblox", "loader.lua"), "utf8");
  const m = ANCHOR_RE.exec(text);
  assert.ok(m, "on-disk loader.lua carries the anchored LOADER_VERSION line");
  return m![1]!;
}

function expectedServerVersion(): string {
  const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { version: string };
  return pkg.version;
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

let TOK = "";
function credFetch(url: string, init?: RequestInit): Promise<Response> {
  const headers: Record<string, string> = { ...(((init?.headers ?? {}) as Record<string, string>)) };
  if (TOK && !headers["x-roblox-mcp-token"]) headers["x-roblox-mcp-token"] = TOK;
  return fetch(url, { ...init, headers });
}

async function startBridge(vfsDir: string): Promise<{ bridge: ReturnType<typeof createBridge>; base: string }> {
  const port: number = await freePort();
  const bridge = createBridge(port, { vfsDir } as never);
  await bridge.start();
  TOK = bridge.getBridgeToken() ?? "";
  assert.ok(TOK.length > 0, "generated per-session token available");
  return { bridge, base: `http://127.0.0.1:${port}` };
}

function tempVfsRoot(): string { return mkdtempSync(join(tmpdir(), "roblox-mcp-ver-")); }

async function postJson(base: string, path: string, body: unknown): Promise<Response> {
  return credFetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

// ---------------------------------------------------------------------------
// parseLoaderVersion units
// ---------------------------------------------------------------------------

test("parseLoaderVersion: valid anchor, suffixes preserved, first duplicate wins", () => {
  assert.equal(parseLoaderVersion('local LOADER_VERSION = "1.0.1" -- ROBLOX_MCP_LOADER_VERSION'), "1.0.1");
  assert.equal(parseLoaderVersion('local LOADER_VERSION = "1.2.3-beta.1" -- ROBLOX_MCP_LOADER_VERSION'), "1.2.3-beta.1");
  assert.equal(parseLoaderVersion('local LOADER_VERSION = "1.2.3+build.5" -- ROBLOX_MCP_LOADER_VERSION'), "1.2.3+build.5");
  assert.equal(
    parseLoaderVersion('local LOADER_VERSION = "1.0.1" -- ROBLOX_MCP_LOADER_VERSION\nlocal LOADER_VERSION = "9.9.9" -- ROBLOX_MCP_LOADER_VERSION'),
    "1.0.1",
    "duplicate anchors: first match wins",
  );
});

test("parseLoaderVersion: prose decoys and malformed values -> null", () => {
  // Prose mention without the trailing anchor.
  assert.equal(parseLoaderVersion("-- LOADER_VERSION tracks the release train"), null);
  assert.equal(parseLoaderVersion('local LOADER_VERSION = "1.0.1" -- some other note'), null);
  assert.equal(parseLoaderVersion('STATE.loaderVersion = LOADER_VERSION'), null);
  // Anchor present but malformed value.
  assert.equal(parseLoaderVersion('local LOADER_VERSION = "1.0" -- ROBLOX_MCP_LOADER_VERSION'), null);
  assert.equal(parseLoaderVersion('local LOADER_VERSION = "x.y.z" -- ROBLOX_MCP_LOADER_VERSION'), null);
  assert.equal(parseLoaderVersion('local LOADER_VERSION = "1.0.1 -- ROBLOX_MCP_LOADER_VERSION'), null);
  assert.equal(parseLoaderVersion(""), null);
});

test("header name constants exported with the frozen spellings", () => {
  assert.equal(LOADER_VERSION_HEADER, "X-Roblox-Mcp-Loader-Version");
  assert.equal(SERVER_VERSION_HEADER, "X-Roblox-Mcp-Server-Version");
  assert.equal(BRIDGE_PROTOCOL_VERSION, "14");
});

// ---------------------------------------------------------------------------
// Header fixtures over HTTP
// ---------------------------------------------------------------------------

test("GET /loader.lua carries both version headers equal to anchor + package.json", { timeout: 15000 }, async () => {
  const vfs: string = tempVfsRoot();
  const { bridge, base } = await startBridge(vfs);
  try {
    const res = await credFetch(`${base}/loader.lua`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-roblox-mcp-loader-version"), expectedLoaderVersion());
    assert.equal(res.headers.get("x-roblox-mcp-server-version"), expectedServerVersion());
    assert.equal(res.headers.get("x-roblox-mcp-protocol"), "14");
    const body = await res.text();
    assert.ok(body.length > 0, "served loader body present");
  } finally { await bridge.stop(); rmSync(vfs, { recursive: true, force: true }); }
});

test("poll 200 (job) and poll 204 (idle) carry both headers; job body untouched", { timeout: 30000 }, async () => {
  const vfs: string = tempVfsRoot();
  const { bridge, base } = await startBridge(vfs);
  try {
    await postJson(base, "/log", { level: "info", message: "register", client_key: "Solara#ver" });
    const jobPromise = bridge.submitJob("ping", {}, { clientKey: "Solara#ver", timeoutMs: 8000 }) as unknown as Promise<{ ok: boolean }>;
    const poll = await credFetch(`${base}/poll?client_key=${encodeURIComponent("Solara#ver")}`);
    assert.equal(poll.status, 200);
    assert.equal(poll.headers.get("x-roblox-mcp-loader-version"), expectedLoaderVersion());
    assert.equal(poll.headers.get("x-roblox-mcp-server-version"), expectedServerVersion());
    const job = (await poll.json()) as Record<string, unknown>;
    assert.equal(typeof job.id, "string");
    assert.equal(job.kind, "ping");
    // No version fields leaked into the job payload.
    for (const k of Object.keys(job)) {
      assert.ok(!/version/i.test(k), `job body must not carry a version field, found: ${k}`);
    }
    await postJson(base, "/result", { id: job.id, ok: true, value: 1, client_key: "Solara#ver" });
    assert.equal((await jobPromise).ok, true);

    const idle = await credFetch(`${base}/poll?client_key=${encodeURIComponent("Solara#ver-idle")}`);
    assert.equal(idle.status, 204);
    assert.equal(idle.headers.get("x-roblox-mcp-loader-version"), expectedLoaderVersion());
    assert.equal(idle.headers.get("x-roblox-mcp-server-version"), expectedServerVersion());
  } finally { await bridge.stop(); rmSync(vfs, { recursive: true, force: true }); }
});
