// Param-edge regression tests for src/host/robloxWeb.ts, windows.ts, screenshot.ts.
// Zero network / zero PowerShell: fake fetchFn + mocked exec only.
// Each test names the confirmed bug it reproduces (written BEFORE the fix).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RobloxWebClient, RobloxWebError, buildDeepLink, parseDeepLink,
} from "../src/host/robloxWeb.ts";
import * as win from "../dist/host/windows.js";
import * as shot from "../dist/host/screenshot.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
function makeFetch(body: unknown) {
  const calls: string[] = [];
  const fetchFn = async (u: string): Promise<Response> => { calls.push(String(u)); return jsonResponse(200, body); };
  return { fetchFn, calls };
}
const SERVERS = { previousPageCursor: null, nextPageCursor: null, data: [{ id: "j1", maxPlayers: 10, playing: 1 }] };
const SEARCH = { searchResults: [{ contents: [
  { universeId: 1, rootPlaceId: 2, name: "A", playerCount: 1 },
  { universeId: 3, rootPlaceId: 4, name: "B", playerCount: 2 },
] }], nextPageToken: "" };
const CHARTS = { games: [
  { universeId: 1, rootPlaceId: 2, name: "A", playerCount: 1 },
  { universeId: 3, rootPlaceId: 4, name: "B", playerCount: 2 },
] };

test("BUG serversPage: limit NaN produced limit=NaN in URL (HTTP400 class)", async () => {
  const { fetchFn, calls } = makeFetch(SERVERS);
  await new RobloxWebClient({ fetchFn }).servers(1818, { limit: NaN });
  assert.ok(calls[0].includes("limit=10"), calls[0]);
});
test("serversPage exemplar clamp protected: limit 5->10, 500->100, float floored; sortOrder case-insensitive", async () => {
  const { fetchFn, calls } = makeFetch(SERVERS);
  const c = new RobloxWebClient({ fetchFn, cacheTtlMs: 0, serversCacheTtlMs: 0 });
  await c.servers(1818, { limit: 5 }); assert.ok(calls.at(-1)!.includes("limit=10"), calls.at(-1)!);
  await c.servers(1818, { limit: 500 }); assert.ok(calls.at(-1)!.includes("limit=100"), calls.at(-1)!);
  await c.servers(1818, { limit: 10.9 }); assert.ok(calls.at(-1)!.includes("limit=10"), calls.at(-1)!);
  // BUG: sortOrder "asc"/"ASC" silently became Desc
  await c.servers(1818, { sortOrder: "asc" as never }); assert.ok(calls.at(-1)!.includes("sortOrder=Asc"), calls.at(-1)!);
  await c.servers(1818, { sortOrder: "ASC" as never }); assert.ok(calls.at(-1)!.includes("sortOrder=Asc"), calls.at(-1)!);
  // BUG: whitespace-only cursor was sent as a real cursor
  await c.servers(1818, { cursor: "   " }); assert.ok(!calls.at(-1)!.includes("cursor="), calls.at(-1)!);
});
test("BUG constructor: maxRetries NaN made zero attempts; Infinity was unbounded", async () => {
  const { fetchFn, calls } = makeFetch(SERVERS);
  const c = new RobloxWebClient({ fetchFn, maxRetries: NaN });
  await c.servers(1818); assert.equal(calls.length, 1, "NaN maxRetries must fall back to default (attempt happens)");
  const c2 = new RobloxWebClient({ fetchFn, maxRetries: Infinity });
  assert.ok(Number.isFinite(c2.maxRetries) && c2.maxRetries <= 100, `capped, got ${c2.maxRetries}`);
  const c3 = new RobloxWebClient({ fetchFn, timeoutMs: Infinity, cacheTtlMs: NaN });
  assert.ok(Number.isFinite(c3.timeoutMs), "timeoutMs Infinity sanitized");
  assert.ok(Number.isFinite(c3.cacheTtlMs), "cacheTtlMs NaN sanitized");
});
test("BUG search/charts: limit NaN silently returned [] (slice(0,NaN))", async () => {
  const s = makeFetch(SEARCH);
  const hits = await new RobloxWebClient({ fetchFn: s.fetchFn }).searchGames("x", { limit: NaN });
  assert.equal(hits.length, 2, "NaN limit -> default/unlimited result, not empty");
  const ch = makeFetch(CHARTS);
  const rows = await new RobloxWebClient({ fetchFn: ch.fetchFn }).charts("top-trending", { limit: NaN });
  assert.equal(rows.length, 2);
  // negative limit clamps to 0 = documented unlimited semantics (pin, already true)
  const s2 = makeFetch(SEARCH);
  assert.equal((await new RobloxWebClient({ fetchFn: s2.fetchFn }).searchGames("x", { limit: -5 })).length, 2);
});
test("BUG sessionId/pageToken whitespace-only sent verbatim", async () => {
  const { fetchFn, calls } = makeFetch(SEARCH);
  const c = new RobloxWebClient({ fetchFn, sessionId: "   " });
  await c.searchGames("x", { pageToken: "  " });
  assert.ok(!calls[0].includes("sessionId=%20"), calls[0]);
  assert.ok(!calls[0].includes("pageToken="), calls[0]);
});
test("BUG pickServer: sortBy case variant silently fell back to balanced; NaN prefer bounds poisoned filter", async () => {
  const body = { previousPageCursor: null, nextPageCursor: null, data: [
    { id: "a-job", maxPlayers: 10, playing: 9, fps: 60, ping: 200 },
    { id: "b-job", maxPlayers: 10, playing: 1, fps: 60, ping: 10 },
  ] };
  const { fetchFn } = makeFetch(body);
  const pick = await new RobloxWebClient({ fetchFn }).pickServer(1818, { prefer: { sortBy: "Ping" } });
  assert.equal(pick.best?.jobId, "b-job", "case-insensitive sortBy=ping");
  const { fetchFn: f2 } = makeFetch(body);
  const pick2 = await new RobloxWebClient({ fetchFn: f2 }).pickServer(1818, { prefer: { minPlayers: NaN, maxPlayers: -1 } });
  assert.equal(pick2.candidates.length, 2, "invalid bounds ignored, not empty-then-fallback confusion");
  // pickServer(limit) passthrough still lands inside the servers clamp (no limit=NaN URL).
  const srv = makeFetch(SERVERS);
  await new RobloxWebClient({ fetchFn: srv.fetchFn }).pickServer(1818, { limit: NaN });
  assert.ok(srv.calls[0].includes("limit=10"), srv.calls[0]);
});
test("BUG buildDeepLink: null input threw TypeError (not RobloxWebError); huge launchData produced >4096 uri launchUri rejects", () => {
  assert.throws(() => buildDeepLink(null as never), (e: unknown) => e instanceof RobloxWebError && (e as RobloxWebError).code === "invalid_argument");
  assert.throws(() => buildDeepLink({ placeId: 42, launchData: "x".repeat(5000) }), (e: unknown) => e instanceof RobloxWebError && (e as RobloxWebError).code === "invalid_argument");
  assert.throws(() => buildDeepLink({ placeId: 1.5 }), (e: unknown) => e instanceof RobloxWebError);
});
test("pinned: id validation (0/negative/float/string/huge) throws invalid_argument before fetch; parseDeepLink empty/malformed-% tolerant", async () => {
  const { fetchFn, calls } = makeFetch(SERVERS);
  const c = new RobloxWebClient({ fetchFn });
  for (const bad of [0, -1, 1.5, "123" as never, 1e21, NaN]) {
    await assert.rejects(c.placeInfo(bad), (e: unknown) => e instanceof RobloxWebError && (e as RobloxWebError).code === "invalid_argument");
    await assert.rejects(c.assetInfo(bad), (e: unknown) => e instanceof RobloxWebError);
  }
  assert.equal(calls.length, 0);
  assert.throws(() => parseDeepLink(""));
  assert.throws(() => parseDeepLink("   "));
  // malformed % encoding: tolerant parse still finds placeId (documented tolerance, pinned)
  assert.equal(parseDeepLink("roblox://experiences/start?placeId=42&launchData=%zz").placeId, 42);
});
test("BUG screenshot: maxWidth=0 documented as 'none' but threw INVALID_ARGUMENT", () => {
  const s = shot.buildCaptureWindowScript(4242, { maxWidth: 0 });
  assert.ok(s.includes("$maxWidth = 0"), "0 means no downscale");
  assert.throws(() => shot.buildCaptureWindowScript(4242, { maxWidth: NaN }), (e: unknown) => e instanceof win.HostError);
  assert.throws(() => shot.buildCaptureWindowScript(4242, { maxWidth: 99999 }), (e: unknown) => e instanceof win.HostError);
  assert.throws(() => shot.buildCaptureWindowScript("x" as never), (e: unknown) => e instanceof win.HostError);
});
test("BUG windows sendType: control chars other than tab/CR/LF passed into EncodedCommand script", () => {
  assert.throws(() => win.buildSendTypeScript("a\u0000b"), (e: unknown) => e instanceof win.HostError && (e as win.HostError).code === "INVALID_ARGUMENT");
  assert.throws(() => win.buildSendTypeScript("a\u0007b"), (e: unknown) => e instanceof win.HostError);
  // newline/tab/quote/unicode remain legal via psQuote single-quoted literal
  const s = win.buildSendTypeScript("a\tb\nit's é");
  assert.ok(s.includes(win.psQuote("a\tb\nit's é")));
});
test("pinned: video clamps already safe (fps/duration 0/negative/NaN clamp, not crash); focus pid/hwnd string/float/0 rejected", () => {
  const v = shot.buildCaptureVideoScript({ hwnd: 4242, fps: 0, durationMs: -5, maxFrames: NaN });
  assert.ok(v.includes("$fps = 1") && v.includes("$durationMs = 100") && v.includes("$maxFrames = 20"), v.slice(0, 400));
  for (const bad of [0, -1, 1.5, "123" as never]) {
    assert.throws(() => win.resolveFocusTarget(bad), (e: unknown) => e instanceof win.HostError);
  }
  assert.throws(() => win.resolveFocusTarget({ hwnd: 0 }), (e: unknown) => e instanceof win.HostError);
  assert.throws(() => shot.buildCaptureVideoScript({ hwnd: "1.5" }), (e: unknown) => e instanceof win.HostError);
});
