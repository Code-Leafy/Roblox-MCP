// Bridge round 2: protocol version header + stale flag, per-client /fs namespace,
// and the in-memory log export/restore seam.
// Run: npm run build && node --experimental-strip-types --test test/bridge-round2.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridge, BRIDGE_PROTOCOL_VERSION } from "../dist/bridge.js";

delete process.env.ROBLOX_MCP_TOKEN;

interface EntryLike {
  clientKey: string;
  protocolVersion?: string;
  protocolStale?: boolean;
}
interface StatusLike { clients: EntryLike[] }
interface LogLike { level: string; message: string; at: string }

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

// This file deletes ROBLOX_MCP_TOKEN above, so each bridge generates its own
// per-session token; capture it from the bridge accessor and present it on
// every HTTP call (all routes require x-roblox-mcp-token now).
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

function tempVfsRoot(): string { return mkdtempSync(join(tmpdir(), "roblox-mcp-r2-")); }

async function postJson(base: string, path: string, body: unknown, headers?: Record<string, string>): Promise<Response> {
  return credFetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(headers ?? {}) },
    body: JSON.stringify(body),
  });
}

function findClient(status: StatusLike, key: string): EntryLike {
  const found = status.clients.find((c) => c.clientKey === key);
  assert.ok(found, `client ${key} missing from [${status.clients.map((c) => c.clientKey).join(", ")}]`);
  return found as EntryLike;
}

// ---------------------------------------------------------------------------
// Protocol version header
// ---------------------------------------------------------------------------

test("BRIDGE_PROTOCOL_VERSION is the string \"3\"", () => {
  assert.equal(BRIDGE_PROTOCOL_VERSION, "14");
  assert.equal(typeof BRIDGE_PROTOCOL_VERSION, "string");
});

test("poll 200 job + poll 204 + log responses carry X-Roblox-Mcp-Protocol: 2", { timeout: 15000 }, async () => {
  const root: string = tempVfsRoot();
  const { bridge, base } = await startBridge(root);
  try {
    // (a) 200 with a queued job (register the client first so it is routable).
    await postJson(base, "/log", { level: "info", message: "register", client_key: "Solara#proto" });
    const jobPromise: Promise<{ ok: boolean }> = bridge.submitJob("ping", {}, { clientKey: "Solara#proto", timeoutMs: 5000 }) as unknown as Promise<{ ok: boolean }>;
    const poll = await credFetch(`${base}/poll?client_key=${encodeURIComponent("Solara#proto")}`);
    assert.equal(poll.status, 200);
    assert.equal(poll.headers.get("x-roblox-mcp-protocol"), BRIDGE_PROTOCOL_VERSION, "200 poll advertises the version");
    const job = (await poll.json()) as { id: string };
    assert.equal(typeof job.id, "string");
    await postJson(base, "/result", { id: job.id, ok: true, value: 1, client_key: "Solara#proto" });
    assert.equal((await jobPromise).ok, true);

    // (b) 204 after the poll window expires (no job).
    const idle = await credFetch(`${base}/poll?client_key=${encodeURIComponent("Solara#idle")}`);
    assert.equal(idle.status, 204);
    assert.equal(idle.headers.get("x-roblox-mcp-protocol"), BRIDGE_PROTOCOL_VERSION, "204 poll advertises the version");

    // (c) /log response.
    const log = await postJson(base, "/log", { level: "info", message: "hi", client_key: "Solara#proto" });
    assert.equal(log.status, 200);
    assert.equal(log.headers.get("x-roblox-mcp-protocol"), BRIDGE_PROTOCOL_VERSION, "log response advertises the version");
  } finally { await bridge.stop(); rmSync(root, { recursive: true, force: true }); }
});

test("inbound protocol mismatch: stale flag in status, warn-once, requests still succeed", { timeout: 15000 }, async () => {
  const root: string = tempVfsRoot();
  const { bridge, base } = await startBridge(root);
  try {
    // Matching header: not stale.
    const okLog = await postJson(base, "/log", { level: "info", message: "match", client_key: "Solara#match" }, { "X-Roblox-Mcp-Protocol": BRIDGE_PROTOCOL_VERSION });
    assert.equal(okLog.status, 200, "matching protocol never breaks the request");
    let status = (await (await credFetch(`${base}/health`)).json()) as StatusLike;
    const matchEntry: EntryLike = findClient(status, "Solara#match");
    assert.equal(matchEntry.protocolVersion, BRIDGE_PROTOCOL_VERSION);
    assert.ok(!matchEntry.protocolStale, "matching protocol is never stale");

    // Mismatched header on /log: request still 200, session flagged stale.
    const staleLog = await postJson(base, "/log", { level: "info", message: "old", client_key: "Solara#old" }, { "X-Roblox-Mcp-Protocol": "1" });
    assert.equal(staleLog.status, 200, "mismatch never breaks requests");
    status = (await (await credFetch(`${base}/health`)).json()) as StatusLike;
    const staleEntry: EntryLike = findClient(status, "Solara#old");
    assert.equal(staleEntry.protocolVersion, "1");
    assert.equal(staleEntry.protocolStale, true, "status reports protocolStale");

    // A second mismatched call still succeeds and keeps the flag (warn is one-shot in dbg only).
    const again = await postJson(base, "/log", { level: "info", message: "old2", client_key: "Solara#old" }, { "X-Roblox-Mcp-Protocol": "1" });
    assert.equal(again.status, 200);
    status = (await (await credFetch(`${base}/health`)).json()) as StatusLike;
    assert.equal(findClient(status, "Solara#old").protocolStale, true);

    // Mismatch via /poll also flags, and the poll itself completes normally.
    const poll = await credFetch(`${base}/poll?client_key=${encodeURIComponent("Solara#pollold")}`, { headers: { "X-Roblox-Mcp-Protocol": "0" } });
    assert.equal(poll.status, 204);
    assert.equal(poll.headers.get("x-roblox-mcp-protocol"), BRIDGE_PROTOCOL_VERSION);
    status = (await (await credFetch(`${base}/health`)).json()) as StatusLike;
    const pollEntry: EntryLike = findClient(status, "Solara#pollold");
    assert.equal(pollEntry.protocolVersion, "0");
    assert.equal(pollEntry.protocolStale, true);

    // Recovery: a matching header clears the stale flag.
    await postJson(base, "/log", { level: "info", message: "upgraded", client_key: "Solara#old" }, { "X-Roblox-Mcp-Protocol": BRIDGE_PROTOCOL_VERSION });
    status = (await (await credFetch(`${base}/health`)).json()) as StatusLike;
    const recovered: EntryLike = findClient(status, "Solara#old");
    assert.equal(recovered.protocolVersion, BRIDGE_PROTOCOL_VERSION);
    assert.ok(!recovered.protocolStale, "matching header clears staleness");

    // /capabilities inbound header is honoured too.
    const caps = await postJson(base, "/capabilities", { executor: "Solara", present: {}, missing: [] }, { "X-Roblox-Mcp-Protocol": "93", "X-Roblox-Mcp-Client-Key": "Solara#caps" });
    assert.equal(caps.status, 200);
    status = (await (await credFetch(`${base}/health`)).json()) as StatusLike;
    const capsEntry: EntryLike = findClient(status, "Solara#caps");
    assert.equal(capsEntry.protocolVersion, "93");
    assert.equal(capsEntry.protocolStale, true);

    // No header at all: no protocol fields on the entry (pinned shape preserved).
    await postJson(base, "/log", { level: "info", message: "plain", client_key: "Solara#plain" });
    status = (await (await credFetch(`${base}/health`)).json()) as StatusLike;
    const plain: EntryLike = findClient(status, "Solara#plain");
    assert.equal(plain.protocolVersion, undefined);
    assert.equal(plain.protocolStale, undefined);
    await sleep(1);
  } finally { await bridge.stop(); rmSync(root, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// Per-client /fs namespace
// ---------------------------------------------------------------------------

test("/fs per-client isolation: A invisible to B and to the legacy root; header or query key both work", { timeout: 20000 }, async () => {
  const root: string = tempVfsRoot();
  const { bridge, base } = await startBridge(root);
  const keyA: string = "Solara#1234";
  const keyB: string = "Solara#5678";
  try {
    // A writes via the QUERY key form.
    const writeA = await postJson(base, `/fs/write?client_key=${encodeURIComponent(keyA)}`, { path: "shared/a.txt", content: "from-A" });
    assert.equal(writeA.status, 200);
    // A reads its own file back.
    const readA = await postJson(base, `/fs/read?client_key=${encodeURIComponent(keyA)}`, { path: "shared/a.txt" });
    assert.deepEqual(await readA.json(), { ok: true, content: "from-A" });

    // B (HEADER key form) does not see it.
    const readB = await postJson(base, "/fs/read", { path: "shared/a.txt" }, { "X-Roblox-Mcp-Client-Key": keyB });
    assert.equal(readB.status, 404, "client B must not see client A's file");
    assert.equal(((await readB.json()) as { code: string }).code, "not_found");
    // B's listing shows none of A's relative paths.
    const listB = await postJson(base, "/fs/list", {}, { "X-Roblox-Mcp-Client-Key": keyB });
    assert.deepEqual(await listB.json(), { ok: true, entries: [] }, "B starts with an empty namespace");

    // B writes its own same-named file; both stay separate.
    assert.equal((await postJson(base, "/fs/write", { path: "shared/a.txt", content: "from-B" }, { "X-Roblox-Mcp-Client-Key": keyB })).status, 200);
    const readA2 = await postJson(base, `/fs/read?client_key=${encodeURIComponent(keyA)}`, { path: "shared/a.txt" });
    assert.deepEqual(await readA2.json(), { ok: true, content: "from-A" }, "A's file is untouched by B");
    const readB2 = await postJson(base, "/fs/read", { path: "shared/a.txt" }, { "X-Roblox-Mcp-Client-Key": keyB });
    assert.deepEqual(await readB2.json(), { ok: true, content: "from-B" });

    // Legacy root (no key): the same relative path does not resolve to a client file.
    // Layout note: client roots live at <vfsRoot>/<sanitized key>, so the legacy
    // root's listing may show those subdirectories, but no client-relative file
    // path resolves through it.
    const readDefault = await postJson(base, "/fs/read", { path: "shared/a.txt" });
    assert.equal(readDefault.status, 404, "default root is separate from per-client roots");
    const listDefault = await postJson(base, "/fs/list", {});
    const defaultEntries: string[] = ((await listDefault.json()) as { entries: string[] }).entries;
    assert.equal(defaultEntries.includes("shared/a.txt"), false, "legacy listing never yields a client-relative file");
    // Legacy write still works and is invisible to A.
    assert.equal((await postJson(base, "/fs/write", { path: "legacy.txt", content: "root" })).status, 200);
    const readLegacy = await postJson(base, "/fs/read", { path: "legacy.txt" });
    assert.deepEqual(await readLegacy.json(), { ok: true, content: "root" });
    assert.equal((await postJson(base, `/fs/read?client_key=${encodeURIComponent(keyA)}`, { path: "legacy.txt" })).status, 404);

    // Sanitization is documented: "Solara#1234" -> subdir "Solara_1234".
    assert.equal(bridge.constructor.sanitizeClientKey(keyA), "Solara_1234");
    assert.equal(bridge.constructor.sanitizeClientKey("a/b\\c d"), "a_b_c_d");
    assert.equal(bridge.constructor.sanitizeClientKey(".."), "_");
    assert.equal(bridge.constructor.sanitizeClientKey(""), "_");
    const onDisk = await postJson(base, `/fs/stat?client_key=${encodeURIComponent(keyA)}`, { path: "shared" });
    assert.deepEqual(await onDisk.json(), { ok: true, isfile: false, isfolder: true });

    // Traversal out of a client namespace is still refused.
    const esc = await postJson(base, `/fs/read?client_key=${encodeURIComponent(keyA)}`, { path: "../../etc/passwd" });
    assert.equal(esc.status, 400);
    assert.equal(((await esc.json()) as { code: string }).code, "traversal");
  } finally { await bridge.stop(); rmSync(root, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// Log export / restore seam
// ---------------------------------------------------------------------------

test("exportLogs/restoreLogs: capped in-memory snapshot round-trip, no file I/O", { timeout: 15000 }, async () => {
  const root: string = tempVfsRoot();
  const { bridge, base } = await startBridge(root);
  try {
    for (let i = 0; i < 5; i += 1) bridge.addLog("info", `line-${i}`);
    const exported: LogLike[] = bridge.exportLogs();
    assert.equal(exported.length, 5);
    assert.equal(exported[4].message, "line-4", "oldest -> newest order preserved");
    assert.equal(typeof exported[0].at, "string");
    const limited: LogLike[] = bridge.exportLogs(2);
    assert.deepEqual(limited.map((l) => l.message), ["line-3", "line-4"], "limit keeps the newest entries");

    // Snapshot is a copy: mutating it does not affect the ring.
    exported[0].message = "mutated";
    assert.equal(bridge.exportLogs()[0].message, "line-0");

    // Restore into a fresh bridge.
    const port2: number = await freePort();
    const other = createBridge(port2, { vfsDir: root } as never);
    const restored: number = other.restoreLogs(bridge.exportLogs());
    assert.equal(restored, 5);
    assert.deepEqual(other.exportLogs().map((l) => l.message), ["line-0", "line-1", "line-2", "line-3", "line-4"]);
    assert.equal(other.clientStatus().logCount, 5);

    // Malformed entries are skipped, not thrown.
    assert.equal(other.restoreLogs([{ level: "warn" }, null, 5, { level: "warn", message: "ok", at: "2020-01-01T00:00:00.000Z" }]), 1);
    assert.equal(other.exportLogs().slice(-1)[0].message, "ok");
    assert.equal(other.restoreLogs("nope" as never), 0);

    // Cap: MAX_LOGS (10000) is enforced on restore.
    const flood: LogLike[] = [];
    for (let i = 0; i < 10050; i += 1) flood.push({ level: "info", message: `f-${i}`, at: new Date().toISOString() });
    other.restoreLogs(flood);
    const capped: LogLike[] = other.exportLogs(20000);
    assert.equal(capped.length, 10000, "ring caps at MAX_LOGS");
    assert.equal(capped[capped.length - 1].message, "f-10049", "newest entries survive the cap");

    // /log still feeds the same ring the seam exposes.
    const before: number = bridge.clientStatus().logCount;
    await postJson(base, "/log", { level: "info", message: "via-route" });
    assert.equal(bridge.clientStatus().logCount, before + 1);
    assert.equal(bridge.exportLogs().slice(-1)[0].message, "via-route");
  } finally { await bridge.stop(); rmSync(root, { recursive: true, force: true }); }
});

test("additive handshake (generated token): /health carries authMode/features/changelog, protocol stays \"14\", unauth -> 401", { timeout: 15000 }, async () => {
  const root: string = tempVfsRoot();
  const { bridge, base } = await startBridge(root);
  try {
    assert.equal((await fetch(`${base}/health`)).status, 401, "generated token gates /health");
    const res = await credFetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-roblox-mcp-protocol"), "14", "NO protocol bump");
    const health = (await res.json()) as { protocolVersion: string; authMode: string; features: string[]; changelog: unknown[] };
    assert.equal(health.protocolVersion, "14");
    assert.equal(health.authMode, "token");
    assert.ok(health.features.includes("per-session-token"));
    assert.ok(Array.isArray(health.changelog) && health.changelog.length > 0);
  } finally { await bridge.stop(); rmSync(root, { recursive: true, force: true }); }
});
