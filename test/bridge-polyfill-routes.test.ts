// Bridge polyfill routes: /polyfills.lua, /proxy/http, /fs/* + loader bootstrap statics.
// Run: npm run build && node --experimental-strip-types --test test/bridge-polyfill-routes.test.ts
// Erasable TS only. Proxy success uses injected fake fetchFn (zero external network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBridge } from "../dist/bridge.js";

// Bridge now always requires a token: pin a deterministic env token and wrap
// fetch so loopback calls carry it. (GET /loader.lua is the no-token
// bootstrap and is unaffected: the header is simply also accepted there.)
const TEST_TOKEN = "bridge-polyfill-routes-token";
process.env.ROBLOX_MCP_TOKEN = TEST_TOKEN;
const realFetch = globalThis.fetch;
const fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.includes("127.0.0.1:") && !url.includes("localhost:")) return realFetch(input, init);
  const headers = new Headers(init?.headers);
  if (!headers.has("x-roblox-mcp-token")) headers.set("x-roblox-mcp-token", TEST_TOKEN);
  return realFetch(input, { ...init, headers });
}) as typeof fetch;
delete process.env.ROBLOX_MCP_VFS_DIR;

interface ProxyBody { ok: boolean; code?: string; message?: string; error?: string; StatusCode?: number; Body?: string; Success?: boolean }
interface FsBody { ok: boolean; code?: string; message?: string; content?: string; entries?: string[]; isfile?: boolean; isfolder?: boolean }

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

async function startBridge(opts?: { proxyFetchFn?: typeof fetch; vfsDir?: string }): Promise<{ bridge: ReturnType<typeof createBridge>; base: string }> {
  const port: number = await freePort();
  const bridge = createBridge(port, opts);
  await bridge.start();
  return { bridge, base: `http://127.0.0.1:${port}` };
}

async function postJson(base: string, path: string, body: unknown): Promise<{ status: number; body: FsBody & ProxyBody }> {
  const res: Response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as FsBody & ProxyBody };
}

test("GET /polyfills.lua serves pack with GENv tracking marker", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const res = await fetch(`${base}/polyfills.lua`);
    assert.equal(res.status, 200);
    assert.match(String(res.headers.get("content-type")), /lua/);
    const text = await res.text();
    assert.ok(text.includes("__ROBLOX_MCP_POLYFILLS__"), "missing GENv tracking marker");
    assert.strictEqual(text, await readFile(join(process.cwd(), "roblox/polyfills.lua"), "utf8"));
  } finally { await bridge.stop(); }
});

test("POST /proxy/http validation errors -> 400 without network, success via injected fetch", { timeout: 15000 }, async () => {
  let calls = 0;
  const proxyFetchFn = (async (input: unknown, init?: RequestInit): Promise<Response> => {
    calls += 1;
    assert.equal(String(input), "https://api.example.com/items");
    assert.equal(init?.method, "POST");
    assert.equal(init?.body, "payload");
    return new Response("created", { status: 201, headers: { "x-one": "1" } });
  }) as unknown as typeof fetch;
  const { bridge, base } = await startBridge({ proxyFetchFn });
  try {
    const badMethod = await postJson(base, "/proxy/http", { method: "BLEH", url: "https://api.example.com/" });
    assert.equal(badMethod.status, 400);
    assert.equal(badMethod.body.ok, false);
    assert.equal(badMethod.body.code, "invalid_method");
    assert.ok(typeof badMethod.body.message === "string" && badMethod.body.message.length > 0);

    const badUrl = await postJson(base, "/proxy/http", { method: "GET", url: "not a url" });
    assert.equal(badUrl.status, 400);
    assert.equal(badUrl.body.code, "invalid_url");

    const cookie = await postJson(base, "/proxy/http", { method: "GET", url: "https://api.example.com/", headers: { Cookie: "secret=1" } });
    assert.equal(cookie.status, 400);
    assert.equal(cookie.body.code, "forbidden_header");
    assert.equal(calls, 0, "validation must happen before any fetch");

    const ok = await postJson(base, "/proxy/http", { method: "post", url: "https://api.example.com/items", headers: { "x-req": "v" }, body: "payload" });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.StatusCode, 201);
    assert.equal(ok.body.Success, true);
    assert.equal(ok.body.Body, "created");
    assert.equal(calls, 1);
  } finally { await bridge.stop(); }
});

test("/fs/* round-trip in temp VFS dir; traversal rejected; missing -> 404", { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "roblox-mcp-vfs-"));
  const { bridge, base } = await startBridge({ vfsDir: dir });
  try {
    assert.equal((await postJson(base, "/fs/write", { path: "a/b.txt", content: "hello" })).body.ok, true);
    const read1 = await postJson(base, "/fs/read", { path: "a/b.txt" });
    assert.equal(read1.status, 200);
    assert.equal(read1.body.content, "hello");

    assert.equal((await postJson(base, "/fs/append", { path: "a/b.txt", content: "!" })).body.ok, true);
    assert.equal((await postJson(base, "/fs/read", { path: "a/b.txt" })).body.content, "hello!");

    assert.ok((await postJson(base, "/fs/mkdir", { path: "a/sub" })).body.ok);
    const listed = await postJson(base, "/fs/list", { path: "a" });
    assert.equal(listed.status, 200);
    assert.ok(listed.body.entries?.includes("a/b.txt"));
    assert.ok(listed.body.entries?.includes("a/sub"));
    assert.ok((await postJson(base, "/fs/list", {})).body.entries?.includes("a/b.txt"), "list default root");

    const statFile = await postJson(base, "/fs/stat", { path: "a/b.txt" });
    assert.deepEqual([statFile.body.isfile, statFile.body.isfolder], [true, false]);
    const statDir = await postJson(base, "/fs/stat", { path: "a/sub" });
    assert.deepEqual([statDir.body.isfile, statDir.body.isfolder], [false, true]);
    const statMissing = await postJson(base, "/fs/stat", { path: "a/nope.txt" });
    assert.deepEqual([statMissing.body.isfile, statMissing.body.isfolder], [false, false]);

    const missing = await postJson(base, "/fs/read", { path: "a/nope.txt" });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.ok, false);
    assert.equal(missing.body.code, "not_found");

    const traversal = await postJson(base, "/fs/read", { path: "../escape.txt" });
    assert.equal(traversal.status, 400);
    assert.equal(traversal.body.code, "traversal");
    const traversalWrite = await postJson(base, "/fs/write", { path: "a/../../escape.txt", content: "x" });
    assert.equal(traversalWrite.status, 400);
    assert.equal(traversalWrite.body.code, "traversal");

    assert.ok((await postJson(base, "/fs/remove", { path: "a/b.txt" })).body.ok);
    assert.equal((await postJson(base, "/fs/stat", { path: "a/b.txt" })).body.isfile, false);
    assert.ok((await postJson(base, "/fs/remove", { path: "a", recursive: true })).body.ok);
    assert.equal((await postJson(base, "/fs/stat", { path: "a" })).body.isfolder, false);
  } finally {
    await bridge.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test("loader.lua bootstrap fetches polyfills pcall-isolated via httpRequest", { timeout: 15000 }, async () => {
  const loaderPath = join(fileURLToPath(new URL(".", import.meta.url)), "../roblox/loader.lua");
  const text = await readFile(loaderPath, "utf8");
  assert.ok(text.includes('BRIDGE_BASE .. "/polyfills.lua"'), "loader must fetch /polyfills.lua from BRIDGE_BASE");
  assert.ok(text.includes("polyfillsLoaded"), "STATE.polyfillsLoaded guard missing");
  assert.ok(text.includes("__ROBLOX_MCP_POLYFILLS__"), "installed-count tracking missing");
  assert.ok(text.includes("pcall(loadPolyfills)"), "bootstrap polyfill load must be pcall-isolated");

  const fnStart = text.indexOf("local function loadPolyfills()");
  const fnEnd = text.indexOf("local function bootstrap()");
  assert.ok(fnStart >= 0 && fnEnd > fnStart, "loadPolyfills definition not found before bootstrap");
  const section = text.slice(fnStart, fnEnd);
  assert.ok(section.includes('httpRequest("GET", BRIDGE_BASE .. "/polyfills.lua", nil, nil)'), "polyfill fetch must reuse httpRequest GET with no body");
  assert.ok(section.includes("pcall("), "polyfill fetch/run must be pcall-isolated");
  assert.ok(!section.includes("Headers = {}"), "polyfill fetch must not pass raw Headers={}");
  assert.ok(!/\brequest\s*\(/.test(section), "polyfill fetch must not call raw request()");

  const boot = text.slice(text.indexOf("local function bootstrap()"));
  const pollIdx = boot.indexOf("spawnThread(pollLoop)");
  const polyIdx = boot.indexOf("pcall(loadPolyfills)");
  assert.ok(pollIdx >= 0 && polyIdx > pollIdx, "polyfills must load after poll loop is spawned");
});
