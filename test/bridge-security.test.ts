// Bridge route/security regression suite (cell B): auth matrix, /fs namespace
// isolation, poll-waiter + session-TTL prune races.
// Run: npm run build && node --experimental-strip-types --test test/bridge-security.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequestRaw } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createBridge } from "../dist/bridge.js";
import type { Bridge, ClipboardExecFn } from "../dist/bridge.js";

const TOKEN = "secret-token";
// NOTE: Bridge reads ROBLOX_MCP_TOKEN in its constructor.
process.env.ROBLOX_MCP_TOKEN = TOKEN;
const AUTH: Record<string, string> = { "x-roblox-mcp-token": TOKEN };

interface BridgeLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  port: number;
  getBridgeToken(): string | undefined;
  lockNonce: string;
  submitJob(kind: string, payload?: unknown, opts?: number | { clientKey?: string; timeoutMs?: number }): Promise<{ ok: boolean; value?: unknown }>;
  listClients(): unknown[];
  getCapabilities(): { executor?: string } | null;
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
function sleep(ms: number): Promise<void> { return new Promise<void>((r) => setTimeout(r, ms)); }
function tempRoot(): string { return mkdtempSync(join(tmpdir(), "roblox-mcp-sec-")); }

const clipExec: ClipboardExecFn = async () => ({ stdout: '{"ok":true,"text":"clip"}', stderr: "", exitCode: 0 });
const proxyFetch = (async () => new Response("proxied", { status: 200 })) as unknown as typeof fetch;

async function startBridge(opts?: { sessionTtlMs?: number; offlineAfterMs?: number }): Promise<{ bridge: BridgeLike; base: string; root: string }> {
  const root: string = tempRoot();
  const port: number = await freePort();
  const bridge = createBridge(port, {
    vfsDir: root,
    platform: "win32",
    clipboardExecFn: clipExec,
    proxyFetchFn: proxyFetch,
    ...(opts ?? {}),
  } as never) as unknown as BridgeLike;
  await bridge.start();
  return { bridge, base: `http://127.0.0.1:${port}`, root };
}

async function req(base: string, path: string, init?: RequestInit, auth: boolean = true): Promise<Response> {
  const headers: Record<string, string> = { ...(auth ? AUTH : {}), ...(((init?.headers ?? {}) as Record<string, string>)) };
  return fetch(`${base}${path}`, { ...init, headers });
}
async function postJson(base: string, path: string, body: unknown, headers?: Record<string, string>, auth: boolean = true): Promise<Response> {
  return req(base, path, { method: "POST", headers: { "content-type": "application/json", ...(headers ?? {}) }, body: JSON.stringify(body) }, auth);
}

/** Raw node:http request (fetch may refuse to forge Host/Origin headers). */
function rawReq(port: number, path: string, headers: Record<string, string>, method: string = "GET"): Promise<{ status: number; body: string }> {
  return new Promise((res, rej) => {
    const r = httpRequestRaw({ host: "127.0.0.1", port, path, method, headers }, (resp) => {
      let data = "";
      resp.on("data", (d: Buffer) => { data += d.toString("utf8"); });
      resp.on("end", () => res({ status: resp.statusCode ?? 0, body: data }));
    });
    r.once("error", rej);
    r.end();
  });
}

// ---------------------------------------------------------------------------
// 1. AUTH COVERAGE: every route requires the token when one is configured.
//    Decision: /health is NOT public when a token is set (its client list is
//    not for unauthenticated callers); with no token at all the bridge is
//    loopback-only by design (see bridge.ts `authorized` comment).
// ---------------------------------------------------------------------------

test("auth matrix: no/wrong token -> 401 on every route; correct token reaches handlers", { timeout: 20000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const cases: Array<{ name: string; run: (auth: boolean) => Promise<Response> }> = [
      { name: "GET /health", run: (a) => req(base, "/health", undefined, a) },
      // GET /loader.lua is the token bootstrap (loopback non-browser): it is
      // deliberately NOT 401 without a token; it serves the substituted
      // loader. Covered separately below; Host/Origin still gate it.
      { name: "GET /polyfills.lua", run: (a) => req(base, "/polyfills.lua", undefined, a) },
      { name: "GET /clipboard", run: (a) => req(base, "/clipboard", undefined, a) },
      { name: "POST /clipboard", run: (a) => postJson(base, "/clipboard", { text: "x" }, undefined, a) },
      { name: "POST /proxy/http", run: (a) => postJson(base, "/proxy/http", { method: "GET", url: "https://api.example.com/" }, undefined, a) },
      { name: "POST /fs/read", run: (a) => postJson(base, "/fs/read", { path: "x.txt" }, undefined, a) },
      { name: "POST /fs/write", run: (a) => postJson(base, "/fs/write", { path: "x.txt", content: "y" }, undefined, a) },
      { name: "POST /fs/list", run: (a) => postJson(base, "/fs/list", {}, undefined, a) },
      { name: "GET /capabilities", run: (a) => req(base, "/capabilities", undefined, a) },
      { name: "POST /capabilities", run: (a) => postJson(base, "/capabilities", { present: {}, missing: [] }, undefined, a) },
      { name: "POST /log", run: (a) => postJson(base, "/log", { level: "info", message: "m" }, undefined, a) },
      { name: "POST /result", run: (a) => postJson(base, "/result", { id: "nope", ok: true }, undefined, a) },
      // Must 401 promptly; an auth bypass here would hang ~10s as a poll waiter.
      { name: "GET /poll", run: (a) => req(base, "/poll?client_key=AuthPoll", undefined, a) },
    ];
    for (const c of cases) {
      const denied: Response = await c.run(false);
      assert.equal(denied.status, 401, `${c.name} without token must be 401`);
    }
    // Wrong token also denied (spot-check two routes).
    const wrong: Record<string, string> = { "x-roblox-mcp-token": "wrong" };
    assert.equal((await fetch(`${base}/health`, { headers: wrong })).status, 401);
    assert.equal((await fetch(`${base}/fs/list`, { method: "POST", headers: { "content-type": "application/json", ...wrong }, body: "{}" })).status, 401);

    // Correct token reaches every handler (status may be 404 for unknown job/assets, never 401).
    assert.equal((await req(base, "/health")).status, 200);
    assert.notEqual((await req(base, "/loader.lua")).status, 401);
    assert.notEqual((await req(base, "/polyfills.lua")).status, 401);
    assert.equal((await req(base, "/clipboard")).status, 200);
    assert.equal((await postJson(base, "/clipboard", { text: "hi" })).status, 200);
    assert.equal((await postJson(base, "/proxy/http", { method: "GET", url: "https://api.example.com/" })).status, 200);
    assert.equal((await postJson(base, "/fs/write", { path: "auth.txt", content: "v" })).status, 200);
    assert.equal((await postJson(base, "/fs/read", { path: "auth.txt" })).status, 200);
    assert.equal((await req(base, "/capabilities")).status, 200);
    assert.equal((await postJson(base, "/capabilities", { present: {}, missing: [] })).status, 200);
    assert.equal((await postJson(base, "/log", { level: "info", message: "reg", client_key: "AuthPoll" })).status, 200);
    assert.equal((await postJson(base, "/result", { id: "unknown-job", ok: true })).status, 404);
    // /poll with token + a queued job returns the job immediately.
    const jobPromise = bridge.submitJob("execute", { code: "return 1" }, { clientKey: "AuthPoll", timeoutMs: 5000 });
    const poll: Response = await req(base, "/poll?client_key=AuthPoll");
    assert.equal(poll.status, 200);
    const job = (await poll.json()) as { id: string };
    assert.equal((await postJson(base, "/result", { id: job.id, ok: true, value: 1, client_key: "AuthPoll" })).status, 200);
    assert.equal((await jobPromise).ok, true);
  } finally { await bridge.stop(); }
});

// ---------------------------------------------------------------------------
// 2. /fs per-client namespace: sanitization collisions + legacy-root bleed
// ---------------------------------------------------------------------------

test("/fs namespace: '#'-vs-'_' and %2F collisions isolated; legacy root cannot reach client dirs", { timeout: 20000 }, async () => {
  const { bridge, base, root } = await startBridge();
  try {
    const keyHash = "Solara#1";
    const keyUnder = "Solara_1";
    // Lossy-sanitize collision pair must be isolated (was: shared dir).
    assert.equal((await postJson(base, `/fs/write?client_key=${encodeURIComponent(keyHash)}`, { path: "x.txt", content: "from-hash" })).status, 200);
    assert.equal((await postJson(base, `/fs/read?client_key=${encodeURIComponent(keyUnder)}`, { path: "x.txt" })).status, 404, "Solara_1 must not see Solara#1 files");
    assert.equal((await postJson(base, `/fs/write?client_key=${encodeURIComponent(keyUnder)}`, { path: "x.txt", content: "from-under" })).status, 200);
    assert.deepEqual(await (await postJson(base, `/fs/read?client_key=${encodeURIComponent(keyHash)}`, { path: "x.txt" })).json(), { ok: true, content: "from-hash" });
    // Encoded slash in query decodes to '/' whose sanitized form also collided with '_'.
    assert.equal((await postJson(base, "/fs/write?client_key=Solara%2F9", { path: "x.txt", content: "from-slash" })).status, 200);
    assert.equal((await postJson(base, "/fs/read?client_key=Solara_9", { path: "x.txt" })).status, 404, "Solara_9 must not see Solara/9 files");
    // Header-vs-query precedence (pinned): header wins over ?client_key=.
    assert.equal((await postJson(base, `/fs/write?client_key=${encodeURIComponent(keyUnder)}`, { path: "prec.txt", content: "via-header" }, { "X-Roblox-Mcp-Client-Key": keyHash })).status, 200);
    assert.deepEqual(await (await postJson(base, "/fs/read", { path: "prec.txt" }, { "X-Roblox-Mcp-Client-Key": keyHash })).json(), { ok: true, content: "via-header" });
    assert.equal((await postJson(base, `/fs/read?client_key=${encodeURIComponent(keyUnder)}`, { path: "prec.txt" })).status, 404);

    // Legacy root bleed (was: no-key read of "Solara_1/x.txt" hit client dir).
    assert.equal((await postJson(base, "/fs/read", { path: "Solara_1/x.txt" })).status, 404, "legacy root must not reach per-client dirs");
    const legacyList = (await (await postJson(base, "/fs/list", {})).json()) as { entries: string[] };
    assert.equal(legacyList.entries.includes("Solara_1/x.txt"), false);
    assert.equal(legacyList.entries.includes("x.txt"), false);
    // Legacy functionality itself still works, incl. empty client_key=.
    assert.equal((await postJson(base, "/fs/write?client_key=", { path: "legacy.txt", content: "root" })).status, 200);
    assert.deepEqual(await (await postJson(base, "/fs/read?client_key=", { path: "legacy.txt" })).json(), { ok: true, content: "root" });
    assert.equal((await postJson(base, `/fs/read?client_key=${encodeURIComponent(keyHash)}`, { path: "legacy.txt" })).status, 404);

    // Traversal via client_key itself is confined inside the vfs root.
    assert.equal((await postJson(base, `/fs/write?client_key=${encodeURIComponent("../evil")}`, { path: "y.txt", content: "evil" })).status, 200);
    assert.equal(existsSync(join(root, "..", "evil", "y.txt")), false, "client_key ../evil must not escape the root");
    assert.equal((await postJson(base, "/fs/write?client_key=%2e%2e%2fevil2", { path: "y.txt", content: "evil2" })).status, 200);
    assert.equal(existsSync(join(root, "..", "evil2", "y.txt")), false, "encoded ../evil2 must not escape the root");
    // Traversal via ordinary body path is still refused at handler level.
    const esc = await postJson(base, `/fs/read?client_key=${encodeURIComponent(keyHash)}`, { path: "../../etc/passwd" });
    assert.equal(esc.status, 400);
    assert.equal(((await esc.json()) as { code: string }).code, "traversal");
    void existsSync;
  } finally { await bridge.stop(); rmSync(root, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// 3/4. Poll waiter storms + session TTL races
// ---------------------------------------------------------------------------

test("poll: second poll from the SAME session replaces the first (204), job goes to the new waiter", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    assert.equal((await postJson(base, "/log", { level: "info", message: "reg", client_key: "Same#1" })).status, 200);
    const first: Promise<Response> = req(base, "/poll?client_key=Same%231");
    await sleep(200);
    const second: Promise<Response> = req(base, "/poll?client_key=Same%231");
    await sleep(200);
    assert.equal((await first).status, 204, "replaced same-session poll ends 204");
    const jobPromise = bridge.submitJob("execute", { code: "return 5" }, { clientKey: "Same#1", timeoutMs: 5000 });
    const secondRes: Response = await second;
    assert.equal(secondRes.status, 200, "newest waiter receives the job exactly once");
    const job = (await secondRes.json()) as { id: string; kind: string };
    assert.equal(job.kind, "execute");
    assert.equal((await postJson(base, "/result", { id: job.id, ok: true, value: 5, client_key: "Same#1" })).status, 200);
    assert.equal((await jobPromise).value, 5);
  } finally { await bridge.stop(); }
});

test("session TTL prune rejects DELIVERED pending jobs promptly (no hang to job timeout) and clears stale global caps", { timeout: 15000 }, async () => {
  const { bridge, base, root } = await startBridge({ sessionTtlMs: 150, offlineAfterMs: 100 });
  try {
    assert.equal((await postJson(base, "/capabilities", { client_key: "Caps#1", executor: "Solara", present: { getgenv: "function" }, missing: [] })).status, 200);
    assert.equal(bridge.getCapabilities()?.executor, "Solara");
    assert.equal((await postJson(base, "/log", { level: "info", message: "reg", client_key: "Deliv#1" })).status, 200);
    const jobPromise = bridge.submitJob("execute", { code: "1" }, { clientKey: "Deliv#1", timeoutMs: 60000 });
    jobPromise.catch(() => undefined);
    const poll: Response = await req(base, "/poll?client_key=Deliv%231");
    assert.equal(poll.status, 200);
    const job = (await poll.json()) as { id: string };
    assert.equal(typeof job.id, "string");
    await sleep(350); // past TTL; next status/list call prunes lazily
    bridge.listClients();
    await assert.rejects(jobPromise, /client_offline/, "delivered job must reject on prune, not hang for 60s");
    await sleep(350);
    bridge.listClients();
    assert.equal(bridge.getCapabilities(), null, "global caps must not outlive their pruned session");
    assert.equal(bridge.listClients().length, 0);
    // Selecting a pruned key fails cleanly (unknown_client), never resurrects it.
    assert.throws(() => (bridge as unknown as { selectClient(k: string): unknown }).selectClient("Caps#1"), /unknown_client/);
  } finally { await bridge.stop(); rmSync(root, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// 5. Host/Origin validation BEFORE auth + loader token distribution + handshake
// ---------------------------------------------------------------------------

test("Host/Origin: browser-shaped requests -> 403 browser_origin_rejected before auth; loopback Host passes", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const port: number = bridge.port;
    const hostOk = { host: `127.0.0.1:${port}` };
    // Origin + VALID token -> still 403 (browser rejected before auth).
    const withOrigin = await rawReq(port, "/health", { ...hostOk, ...AUTH, origin: "https://evil.example" });
    assert.equal(withOrigin.status, 403);
    assert.equal((JSON.parse(withOrigin.body) as { error: string }).error, "browser_origin_rejected");
    // Origin + NO token -> 403, not 401 (validation runs before auth).
    const originNoToken = await rawReq(port, "/health", { ...hostOk, origin: "http://localhost:3000" });
    assert.equal(originNoToken.status, 403, "Origin check precedes auth");
    // Sec-Fetch-Site cross-site / same-site -> 403 even with token.
    for (const site of ["cross-site", "same-site"]) {
      const r = await rawReq(port, "/health", { ...hostOk, ...AUTH, "sec-fetch-site": site });
      assert.equal(r.status, 403, `Sec-Fetch-Site: ${site} rejected`);
      assert.equal((JSON.parse(r.body) as { error: string }).error, "browser_origin_rejected");
    }
    // Sec-Fetch-Site: none is not a browser signal -> falls through to auth (401 without token).
    const noneSite = await rawReq(port, "/health", { ...hostOk, "sec-fetch-site": "none" });
    assert.equal(noneSite.status, 401);
    // Bad Host -> 403 even with valid token.
    const badHost = await rawReq(port, "/health", { host: `evil.example:${port}`, ...AUTH });
    assert.equal(badHost.status, 403);
    assert.equal((JSON.parse(badHost.body) as { error: string }).error, "browser_origin_rejected");
    const wrongPortHost = await rawReq(port, "/health", { host: `127.0.0.1:${port + 1}`, ...AUTH });
    assert.equal(wrongPortHost.status, 403, "Host port must match the bridge port");
    // localhost:<port> is accepted.
    const lh = await rawReq(port, "/health", { host: `localhost:${port}`, ...AUTH });
    assert.equal(lh.status, 200, "localhost Host accepted");
    // /loader.lua is gated too: browser Origin -> 403 (no token distribution to web).
    const loaderOrigin = await rawReq(port, "/loader.lua", { ...hostOk, origin: "https://evil.example" });
    assert.equal(loaderOrigin.status, 403);
    void base;
  } finally { await bridge.stop(); }
});

test("loader distribution: served /loader.lua embeds the token (no placeholder); raw file keeps placeholder; 401 hint", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const servedRes = await fetch(`${base}/loader.lua`); // no token: bootstrap for loopback non-browser
    assert.equal(servedRes.status, 200);
    const served: string = await servedRes.text();
    assert.ok(served.includes(TOKEN), "served loader contains the active token");
    // Anchored substitution pins (live-bug regression): ONLY the const
    // assignment is rewritten; the placeholder guard (built by concatenation
    // in loader.lua) must survive verbatim so a substituted token is never
    // compared against itself and nilled out.
    assert.ok(served.includes(`local BRIDGE_TOKEN = "${TOKEN}"`), "const assignment substituted in served copy");
    assert.ok(!served.includes(`local BRIDGE_TOKEN = "__ROBLOX_MCP_BRIDGE_TOKEN__"`), "raw placeholder assignment gone from served copy");
    assert.ok(!served.includes(`BRIDGE_TOKEN == "${TOKEN}"`), "guard comparison must NOT be rewritten with the actual token");
    assert.ok(served.includes(`local BRIDGE_TOKEN_PLACEHOLDER = "__ROBLOX_MCP_BRIDGE_" .. "TOKEN__"`), "guard placeholder construction intact in served copy");
    assert.ok(served.includes("if BRIDGE_TOKEN == BRIDGE_TOKEN_PLACEHOLDER then"), "guard compares against the constructed placeholder, not the token");
    assert.ok(served.includes('"x-roblox-mcp-token"'), "loader sends the x-roblox-mcp-token header");
    // Port substitution: the served BRIDGE_URL must name THIS bridge's port
    // (ephemeral in tests), not the on-disk default 8787.
    const servedPort = new URL(base).port;
    assert.ok(served.includes(`local BRIDGE_URL = "http://127.0.0.1:${servedPort}"`), "served BRIDGE_URL carries the bound port");
    const rawDisk: string = readFileSync(resolve(import.meta.dirname, "..", "roblox", "loader.lua"), "utf8");
    assert.ok(rawDisk.includes("__ROBLOX_MCP_BRIDGE_TOKEN__"), "raw loader.lua keeps the placeholder");
    assert.ok(!rawDisk.includes(TOKEN), "raw loader.lua contains no secret");
    // 401 bodies carry the re-fetch hint (fail-closed guidance for raw loaders).
    const denied = await fetch(`${base}/health`);
    assert.equal(denied.status, 401);
    const deniedBody = (await denied.json()) as { error: string; hint?: string };
    assert.equal(deniedBody.error, "invalid or missing x-roblox-mcp-token");
    assert.ok((deniedBody.hint ?? "").includes("/loader.lua"), "401 hint tells the user to fetch the served loader");
  } finally { await bridge.stop(); }
});

test("handshake: /health + /capabilities gain authMode/features/changelog; protocol stays \"14\"", { timeout: 15000 }, async () => {
  const { bridge, base } = await startBridge();
  try {
    const healthRes = await req(base, "/health");
    assert.equal(healthRes.headers.get("x-roblox-mcp-protocol"), "14");
    assert.equal(healthRes.headers.get("x-roblox-mcp-auth-mode"), "token");
    assert.ok((healthRes.headers.get("x-roblox-mcp-features") ?? "").includes("per-session-token"));
    const health = (await healthRes.json()) as { protocolVersion: string; authMode: string; features: string[]; changelog: unknown[]; pid: number; lockNonce: string; tokenHash: string };
    assert.equal(health.protocolVersion, "14", "NO protocol bump");
    assert.equal(health.authMode, "token");
    assert.ok(Array.isArray(health.features) && health.features.includes("per-session-token"));
    assert.ok(Array.isArray(health.changelog) && health.changelog.length > 0);
    assert.equal(health.pid, process.pid);
    assert.equal(health.lockNonce, bridge.lockNonce);
    assert.equal(typeof health.tokenHash, "string");

    const capsRes = await req(base, "/capabilities");
    assert.equal(capsRes.headers.get("x-roblox-mcp-protocol"), "14");
    const caps = (await capsRes.json()) as { authMode: string; features: string[]; changelog: unknown[] };
    assert.equal(caps.authMode, "token");
    assert.ok(caps.features.includes("host-origin-validation"));
    assert.ok(caps.changelog.length > 0);

    const capsPost = (await postJson(base, "/capabilities", { present: {}, missing: [] })).headers.get("x-roblox-mcp-protocol");
    assert.equal(capsPost, "14");
  } finally { await bridge.stop(); }
});

test("generated per-session token: env unset -> random token persisted to bridge-token file, gates every route", { timeout: 15000 }, async () => {
  const savedEnv: string | undefined = process.env.ROBLOX_MCP_TOKEN;
  const dir: string = tempRoot();
  const port: number = await freePort();
  let bridge: BridgeLike | null = null;
  try {
    delete process.env.ROBLOX_MCP_TOKEN;
    bridge = createBridge(port, { vfsDir: join(dir, "vfs"), tokenDir: dir } as never) as unknown as BridgeLike;
    process.env.ROBLOX_MCP_TOKEN = savedEnv; // constructor already read env; restore for siblings
    await bridge.start();
    const gen: string | undefined = bridge.getBridgeToken();
    assert.ok(typeof gen === "string" && gen.length >= 32, "a random token was generated");
    assert.notEqual(gen, TOKEN);
    const onDisk: string = readFileSync(join(dir, "bridge-token"), "utf8").trim();
    assert.equal(onDisk, gen, "generated token persisted under the state dir");
    const base: string = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(`${base}/health`)).status, 401, "no token -> 401");
    assert.equal((await fetch(`${base}/health`, { headers: { "x-roblox-mcp-token": "wrong" } })).status, 401, "wrong token -> 401");
    const okRes = await fetch(`${base}/health`, { headers: { "x-roblox-mcp-token": onDisk } });
    assert.equal(okRes.status, 200, "token-file token authenticates");
    const health = (await okRes.json()) as { authMode: string };
    assert.equal(health.authMode, "token");
    // Served loader embeds THIS generated token.
    const loader: string = await (await fetch(`${base}/loader.lua`)).text();
    assert.ok(loader.includes(gen as string), "loader distribution uses the generated token");
  } finally {
    if (savedEnv === undefined) delete process.env.ROBLOX_MCP_TOKEN; else process.env.ROBLOX_MCP_TOKEN = savedEnv;
    if (bridge) await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
