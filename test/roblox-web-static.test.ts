// Fixture-only tests for src/host/robloxWeb.ts — ZERO network.
// Every fetch is an injected mock fetchFn returning canned Responses.
// Run: npm run build && node --experimental-strip-types --test test/roblox-web-static.test.ts
// Erasable TS only (interfaces / annotations / `as`): no enums/namespaces/
// parameter properties, so Node's strip-types can run this file (and src) directly.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RobloxWebClient,
  RobloxWebError,
  buildDeepLink,
  parseDeepLink,
  buildShareLink,
  parseShareLink,
  resolveJoinInput,
} from "../src/host/robloxWeb.ts";

interface Call { url: string; init: Record<string, unknown> }

function jsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...(headers ?? {}) },
  });
}

function makeFetch(handler: (url: string, n: number) => Response): { fetchFn: (u: string, i?: Record<string, unknown>) => Promise<Response>; calls: Call[] } {
  const calls: Call[] = [];
  const fetchFn = async (u: string, i?: Record<string, unknown>): Promise<Response> => {
    calls.push({ url: String(u), init: i ?? {} });
    return handler(String(u), calls.length);
  };
  return { fetchFn, calls };
}

function assertNoAuthHeaders(calls: Call[]): void {
  assert.ok(calls.length > 0, "expected at least one fetch call");
  for (const c of calls) {
    const headers = (c.init.headers ?? {}) as Record<string, string>;
    const names = Object.keys(headers).map((k) => k.toLowerCase());
    assert.ok(!names.includes("cookie"), `Cookie header must never be sent (${c.url})`);
    assert.ok(!names.includes("authorization"), `Authorization header must never be sent (${c.url})`);
  }
}

function universeDetailBody(): unknown {
  return {
    data: [{
      id: 4777817887,
      rootPlaceId: 13772394625,
      name: "Blade Ball",
      description: "A game.",
      creator: { id: 123, name: "Wiggity", type: "Group", isRNVAccount: false, hasVerifiedBadge: true },
      price: null,
      playing: 16649,
      visits: 6596509086,
      maxPlayers: 16,
      created: "2023-07-01T00:00:00Z",
      updated: "2026-12-01T00:00:00Z",
      genre_l1: "Action",
      genre_l2: "Battlegrounds & Fighting",
      genre: null,
      favoritedCount: 13222448,
      isFavoritedByUser: false,
      canonicalUrlPath: "/games/13772394625/Blade-Ball",
    }],
  };
}

test("placeInfo merges place->universe then universe detail (no multiget, no auth)", async () => {
  const { fetchFn, calls } = makeFetch((url) => {
    if (url.includes("apis.roblox.com/universes/v1/places/13772394625/universe")) {
      return jsonResponse(200, { universeId: 4777817887 });
    }
    if (url.includes("games.roblox.com/v1/games?universeIds=4777817887")) {
      return jsonResponse(200, universeDetailBody());
    }
    throw new Error(`unexpected url ${url}`);
  });
  const client = new RobloxWebClient({ fetchFn });
  const info = await client.placeInfo(13772394625);
  assert.equal(info.placeId, 13772394625);
  assert.equal(info.universeId, 4777817887);
  assert.equal(info.name, "Blade Ball");
  assert.equal(info.rootPlaceId, 13772394625);
  assert.equal(info.playing, 16649);
  assert.equal(info.visits, 6596509086);
  assert.equal(info.favorites, 13222448);
  assert.equal(info.favoritedCount, 13222448);
  assert.equal(info.creatorName, "Wiggity");
  assert.equal(info.genre, "Action");
  assert.equal(calls.length, 2);
  assert.ok(!calls.some((c) => c.url.includes("multiget-place-details")), "must not use cookie-only multiget endpoint");
  assertNoAuthHeaders(calls);
});

test("cache hit avoids a second fetch (per-URL TTL)", async () => {
  const { fetchFn, calls } = makeFetch((url) => {
    if (url.includes("/places/")) return jsonResponse(200, { universeId: 4777817887 });
    return jsonResponse(200, universeDetailBody());
  });
  const client = new RobloxWebClient({ fetchFn });
  const a = await client.placeInfo(13772394625);
  const b = await client.placeInfo(13772394625);
  assert.equal(a.name, b.name);
  assert.equal(calls.length, 2, "second placeInfo must be fully cache-served");
});

test("servers mapping, missing fps/ping -> null, and 429 backs off then succeeds", async () => {
  const sleeps: number[] = [];
  let n = 0;
  const { fetchFn, calls } = makeFetch(() => {
    n++;
    if (n === 1) return jsonResponse(429, { errors: [{ code: 0, message: "" }] }, { "retry-after": "0" });
    return jsonResponse(200, {
      previousPageCursor: null,
      nextPageCursor: "cursor-abc",
      data: [
        { id: "job-1", maxPlayers: 16, playing: 16, playerTokens: [], players: [], fps: 59.9, ping: 64 },
        { id: "job-2", maxPlayers: 16, playing: 3, playerTokens: [], players: [] },
      ],
    });
  });
  const client = new RobloxWebClient({
    fetchFn,
    backoffBaseMs: 5,
    randomFn: () => 0,
    sleepFn: async (ms: number) => { sleeps.push(ms); },
  });
  const servers = await client.servers(920587237, { sortOrder: "Asc", limit: 10 });
  assert.equal(calls.length, 2, "429 must be retried");
  assert.equal(sleeps.length, 1, "exactly one backoff sleep before retry");
  assert.ok(sleeps[0] >= 5, `backoff delay ${sleeps[0]} should be >= base`);
  assert.equal(servers.length, 2);
  assert.deepEqual(servers[0], { jobId: "job-1", gameInstanceId: "job-1", playing: 16, maxPlayers: 16, fps: 59.9, ping: 64 });
  assert.equal(servers[1].jobId, "job-2");
  assert.equal(servers[1].fps, null);
  assert.equal(servers[1].ping, null);
  assert.ok(calls[0].url.includes("/games/920587237/servers/Public"));
  assert.ok(calls[0].url.includes("sortOrder=Asc"));
  assert.ok(calls[0].url.includes("limit=10"));
  assertNoAuthHeaders(calls);

  // Cursor passthrough via serversPage (and the same URL is now cache-served).
  const page = await client.serversPage(920587237, { limit: 10 });
  assert.equal(page.nextPageCursor, "cursor-abc");
  assert.equal(page.servers.length, 2);
});

test("pickServer ranking: balanced prefers fuller non-full server, respects filters", async () => {
  const { fetchFn } = makeFetch(() => jsonResponse(200, {
    previousPageCursor: null,
    nextPageCursor: null,
    data: [
      { id: "empty-job", maxPlayers: 16, playing: 1, fps: 60, ping: 20 },
      { id: "full-job", maxPlayers: 16, playing: 16, fps: 60, ping: 20 },
      { id: "busy-job", maxPlayers: 16, playing: 12, fps: 30, ping: 200 },
      { id: "mid-job", maxPlayers: 4, playing: 2, fps: 60, ping: 50 },
    ],
  }));
  const client = new RobloxWebClient({ fetchFn });
  const pick = await client.pickServer(1818);
  assert.ok(pick.reasoning.length >= 2);
  assert.equal(pick.candidates[0].jobId, "busy-job", "balanced: 12/16 fill beats 2/4 and 1/16; full excluded");
  assert.ok(!pick.candidates.some((c) => c.jobId === "full-job"), "full servers excluded");
  assert.equal(pick.best?.jobId, "busy-job");
  assert.equal(pick.candidates[0].rank, 1);

  // Player-count filter + ping sort on a fresh client (no shared cache).
  const { fetchFn: f2 } = makeFetch(() => jsonResponse(200, {
    previousPageCursor: null, nextPageCursor: null,
    data: [
      { id: "busy-job", maxPlayers: 16, playing: 12, fps: 30, ping: 200 },
      { id: "mid-job", maxPlayers: 4, playing: 2, fps: 60, ping: 50 },
      { id: "quiet-job", maxPlayers: 16, playing: 1, fps: 60, ping: 10 },
    ],
  }));
  const client2 = new RobloxWebClient({ fetchFn: f2 });
  const pick2 = await client2.pickServer(1818, { prefer: { minPlayers: 2, sortBy: "ping" } });
  assert.equal(pick2.candidates[0].jobId, "mid-job", "minPlayers=2 drops quiet-job; ping sort picks 50ms over 200ms");

  // Determinism: identical input order shuffled -> same top pick (jobId tie-break).
  const { fetchFn: f3 } = makeFetch(() => jsonResponse(200, {
    previousPageCursor: null, nextPageCursor: null,
    data: [
      { id: "b-job", maxPlayers: 10, playing: 5, fps: 60, ping: 50 },
      { id: "a-job", maxPlayers: 10, playing: 5, fps: 60, ping: 50 },
    ],
  }));
  const pick3 = await new RobloxWebClient({ fetchFn: f3 }).pickServer(1818);
  assert.equal(pick3.candidates[0].jobId, "a-job", "jobId A->Z tie-break");
});

test("searchGames sends sessionId, flattens groups, slices to limit", async () => {
  const { fetchFn, calls } = makeFetch(() => jsonResponse(200, {
    searchResults: [{
      contentGroupType: "Game",
      topicId: "Invalid",
      contents: [
        { universeId: 4777817887, rootPlaceId: 13772394625, name: "Blade Ball", description: "d", playerCount: 16649, totalUpVotes: 8550163, totalDownVotes: 599648, isSponsored: false, creatorName: "Wiggity", creatorId: 123, canonicalUrlPath: "/games/13772394625/Blade-Ball", minimumAge: 0, contentMaturity: "" },
        { universeId: 383310974, rootPlaceId: 920587237, name: "Adopt Me!", description: "", playerCount: 412523, totalUpVotes: 1, totalDownVotes: 0, isSponsored: false, creatorName: "", creatorId: 0, canonicalUrlPath: "/games/920587237/Adopt-Me", minimumAge: 0, contentMaturity: "" },
      ],
    }],
    nextPageToken: "tok123",
  }));
  const client = new RobloxWebClient({ fetchFn, sessionId: "fixed-test-session" });
  const hits = await client.searchGames("blade ball", { limit: 1 });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].name, "Blade Ball");
  assert.equal(hits[0].playing, 16649);
  assert.ok(calls[0].url.includes("searchQuery=blade%20ball"));
  assert.ok(calls[0].url.includes("sessionId=fixed-test-session"), "omni-search requires sessionId (empty 200 without it)");
  assert.ok(calls[0].url.includes("pageType=all"));
  assertNoAuthHeaders(calls);
});

test("deeplink build/parse round-trip (roblox + legacy), verified:false caveat", () => {
  const modern = buildDeepLink({ placeId: 13772394625, gameInstanceId: "job-9", launchData: "eyJyb29tIjoxfQ==" });
  assert.equal(modern.verified, false, "roblox:// formats are research verified:false (never launched)");
  assert.match(modern.notes, /verified:false/);
  assert.equal(modern.uri, "roblox://experiences/start?placeId=13772394625&gameInstanceId=job-9&launchData=eyJyb29tIjoxfQ%3D%3D");
  const parsed = parseDeepLink(modern.uri);
  assert.equal(parsed.placeId, 13772394625);
  assert.equal(parsed.gameInstanceId, "job-9");
  assert.equal(parsed.launchData, "eyJyb29tIjoxfQ==");

  const legacy = buildDeepLink({ placeId: 920587237, launchData: "hello world", format: "legacy" });
  assert.equal(legacy.verified, false);
  assert.ok(legacy.uri.startsWith("roblox://placeId=920587237"), `legacy simple form, got ${legacy.uri}`);
  const parsedLegacy = parseDeepLink(legacy.uri);
  assert.equal(parsedLegacy.placeId, 920587237);
  assert.equal(parsedLegacy.launchData, "hello world");

  // Plain roblox://placeId= form with gameInstanceId (community-confirmed form).
  const p2 = parseDeepLink("roblox://placeId=2650107380&gameInstanceId=02218288-f670-44c9-8e33-f5b0b6845891");
  assert.equal(p2.placeId, 2650107380);
  assert.equal(p2.gameInstanceId, "02218288-f670-44c9-8e33-f5b0b6845891");

  // roblox-player legacy protocol: parse tolerantly, never built.
  const launcher = encodeURIComponent("https://assetgame.roblox.com/game/PlaceLauncher.ashx?request=RequestGame&placeId=11584535867&isPlayTogetherGame=false");
  const rp = parseDeepLink(`roblox-player:1+launchmode:play+gameinfo:FAKE+launchtime:1710789031606+placelauncherurl:${launcher}+robloxLocale:en_us+gameLocale:en_us+channel:`);
  assert.equal(rp.placeId, 11584535867);
  assert.equal(rp.format, "roblox-player");

  assert.throws(() => parseDeepLink("https://example.com/nothing-here"), (e: unknown) => e instanceof RobloxWebError);
});

test("shape mismatch throws typed RobloxWebError with status/snippet", async () => {
  const { fetchFn } = makeFetch(() => jsonResponse(200, { nope: true }));
  const client = new RobloxWebClient({ fetchFn });
  await assert.rejects(client.placeInfo(13772394625), (e: unknown) => {
    assert.ok(e instanceof RobloxWebError, `expected RobloxWebError, got ${String(e)}`);
    assert.equal((e as RobloxWebError).code, "shape_mismatch");
    assert.equal((e as RobloxWebError).status, 200);
    return true;
  });

  // Unknown place (researched {universeId:null} shape) -> typed unknown_place.
  const { fetchFn: f2 } = makeFetch(() => jsonResponse(200, { universeId: null }));
  await assert.rejects(new RobloxWebClient({ fetchFn: f2 }).placeInfo(42), (e: unknown) => {
    assert.ok(e instanceof RobloxWebError);
    assert.equal((e as RobloxWebError).code, "unknown_place");
    return true;
  });
});

// ---------------------------------------------------------------------------
// Share links: buildShareLink / parseShareLink / resolveJoinInput
// Formats + verified flags follow research/fix18-research.json .shareLinks.
// ---------------------------------------------------------------------------

const SHARE_HEX = "0123456789abcdef0123456789abcdef";

test("share links: new opaque /share link build + parse round-trip (verified:true, no placeId)", () => {
  const built = buildShareLink({ code: SHARE_HEX });
  assert.equal(built.uri, `https://www.roblox.com/share?code=${SHARE_HEX}&type=Server`);
  assert.equal(built.verified, true);
  assert.ok(/opaque/i.test(built.notes), built.notes);

  const parsed = parseShareLink(built.uri);
  assert.deepEqual(parsed, { code: SHARE_HEX, type: "Server" });
  assert.equal(parsed!.placeId, undefined, "opaque code must not derive a placeId");
  assert.equal(parsed!.jobId, undefined);

  // placeId/jobId are opaque-unrelated for new links: ignored + noted, never embedded
  const withExtras = buildShareLink({ code: SHARE_HEX, placeId: 987654, jobId: "job-qqq", type: "Server" });
  assert.equal(withExtras.uri, built.uri);
  assert.ok(!withExtras.uri.includes("987654"));
  assert.ok(!withExtras.uri.includes("job-qqq"));
  assert.ok(/ignored/.test(withExtras.notes), withExtras.notes);

  // trim tolerated + type must be exactly "Server"
  assert.deepEqual(parseShareLink(`  ${built.uri}  `), { code: SHARE_HEX, type: "Server" });
  assert.equal(parseShareLink(`https://www.roblox.com/share?code=${SHARE_HEX}&type=ExperienceInvite`), null);
  assert.equal(parseShareLink("https://www.roblox.com/share?code=1234&type=Server"), null);
  assert.equal(parseShareLink(`https://www.roblox.com/share?type=Server`), null);
});

test("share links: legacy private-server link build + parse round-trip (verified:true)", () => {
  const built = buildShareLink({ placeId: 920587237, code: SHARE_HEX, type: "PrivateServer" });
  assert.equal(built.uri, `https://www.roblox.com/games/920587237?privateServerLinkCode=${SHARE_HEX}`);
  assert.equal(built.verified, true);
  assert.ok(/private-server-link-old/.test(built.notes), built.notes);

  const parsed = parseShareLink(built.uri);
  assert.deepEqual(parsed, { placeId: 920587237, code: SHARE_HEX, type: "PrivateServer" });

  // plain game page (no linkCode) is not a share link
  assert.equal(parseShareLink("https://www.roblox.com/games/920587237"), null);
  // malformed linkCode -> rejected (research INVALID_SHARE_CODE), parser returns null
  assert.equal(parseShareLink("https://www.roblox.com/games/920587237?privateServerLinkCode=deadbeef"), null);

  // build-side validation
  for (const bad of ["nope", "z".repeat(32), SHARE_HEX.slice(0, 31), SHARE_HEX + "0"]) {
    assert.throws(
      () => buildShareLink({ placeId: 920587237, code: bad, type: "PrivateServer" }),
      (e: unknown) => e instanceof RobloxWebError && (e as RobloxWebError).code === "INVALID_SHARE_CODE",
      `expected INVALID_SHARE_CODE for ${bad}`,
    );
  }
  assert.throws(
    () => buildShareLink({ code: SHARE_HEX, type: "PrivateServer" }),
    (e: unknown) => e instanceof RobloxWebError && (e as RobloxWebError).code === "invalid_argument",
  );
  assert.throws(
    () => buildShareLink({ code: "short" }),
    (e: unknown) => e instanceof RobloxWebError && (e as RobloxWebError).code === "INVALID_SHARE_CODE",
  );
});

test("share links: public-server / place build falls back to buildDeepLink (verified:false)", () => {
  const built = buildShareLink({ placeId: 2650107380, jobId: "02218288-f670-44c9-8e33-f5b0b6845891" });
  assert.equal(built.uri, "roblox://experiences/start?placeId=2650107380&gameInstanceId=02218288-f670-44c9-8e33-f5b0b6845891");
  assert.equal(built.verified, false);

  const parsed = parseShareLink(built.uri);
  assert.deepEqual(parsed, { placeId: 2650107380, jobId: "02218288-f670-44c9-8e33-f5b0b6845891" });

  const plain = buildShareLink({ placeId: 42 });
  assert.equal(plain.uri, "roblox://experiences/start?placeId=42");
  assert.equal(plain.verified, false);
});

test("share links: parse the researched deeplink + web formats with correct fields/flags", () => {
  // deeplink-roblox-navigation-share-links (verified:false): opaque code, type Server
  assert.deepEqual(
    parseShareLink(`roblox://navigation/share_links?code=${SHARE_HEX}&type=Server`),
    { code: SHARE_HEX, type: "Server" },
  );
  assert.equal(parseShareLink(`roblox://navigation/share_links?code=${SHARE_HEX}&type=ExperienceInvite`), null);
  assert.equal(parseShareLink("roblox://navigation/share_links?code=xyz&type=Server"), null);

  // deeplink-roblox-experiences-start: legacy linkCode form
  assert.deepEqual(
    parseShareLink(`roblox://experiences/start?placeId=42&linkCode=${SHARE_HEX}`),
    { placeId: 42, code: SHARE_HEX, type: "PrivateServer" },
  );
  assert.equal(parseShareLink(`roblox://experiences/start?placeId=42&linkCode=bad`), null);
  // public server form with gameInstanceId
  assert.deepEqual(
    parseShareLink("roblox://experiences/start?placeId=42&gameInstanceId=job-1"),
    { placeId: 42, jobId: "job-1" },
  );
  assert.deepEqual(parseShareLink("roblox://experiences/start?placeId=42"), { placeId: 42 });

  // deeplink-roblox-placeid (gameInstanceId appended community/unverified)
  assert.deepEqual(parseShareLink("roblox://placeId=555&launchData=hello%20world"), { placeId: 555 });
  assert.deepEqual(parseShareLink("roblox://placeId=555&gameInstanceId=job-2"), { placeId: 555, jobId: "job-2" });

  // deeplink-web-games-start: verified URL form, MUST NOT parse gameInstanceId
  const webStart = parseShareLink("https://www.roblox.com/games/start?placeId=777&launchData=x&gameInstanceId=should-be-ignored");
  assert.deepEqual(webStart, { placeId: 777 });
  assert.equal(webStart!.jobId, undefined);

  // non-share / unknown urls -> null (never throws)
  for (const bad of ["", "   ", "not a url", "https://example.com/share?code=" + SHARE_HEX + "&type=Server", "roblox://unknown/thing", "https://www.roblox.com/games/abc"] ) {
    assert.equal(parseShareLink(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
  assert.equal(parseShareLink(undefined as unknown as string), null);
});

test("resolveJoinInput: share links pass through verbatim with researched verified flags", () => {
  // new /share link -> verified:true
  const newLink = `https://www.roblox.com/share?code=${SHARE_HEX}&type=Server`;
  const r1 = resolveJoinInput({ uri: newLink });
  assert.equal(r1.uri, newLink);
  assert.equal(r1.verified, true);
  assert.ok(/private-server-share-link-new/.test(r1.notes), r1.notes);

  // legacy games/{id}?privateServerLinkCode= -> verified:true
  const legacyLink = `https://www.roblox.com/games/920587237?privateServerLinkCode=${SHARE_HEX}`;
  const r2 = resolveJoinInput({ uri: legacyLink });
  assert.equal(r2.uri, legacyLink);
  assert.equal(r2.verified, true);

  // web games/start -> verified:true
  const r3 = resolveJoinInput({ uri: "https://www.roblox.com/games/start?placeId=777" });
  assert.equal(r3.verified, true);
  assert.equal(r3.uri, "https://www.roblox.com/games/start?placeId=777");

  // roblox:// deeplinks (including navigation/share_links) -> verified:false
  const navLink = `roblox://navigation/share_links?code=${SHARE_HEX}&type=Server`;
  const r4 = resolveJoinInput({ uri: navLink });
  assert.equal(r4.uri, navLink);
  assert.equal(r4.verified, false);
  assert.ok(/deeplink-roblox-navigation-share-links/.test(r4.notes), r4.notes);

  const r5 = resolveJoinInput({ uri: "roblox://experiences/start?placeId=9" });
  assert.equal(r5.uri, "roblox://experiences/start?placeId=9");
  assert.equal(r5.verified, false);

  // unrecognized uri passes through as-is with verified:false
  const r6 = resolveJoinInput({ uri: "https://example.com/custom-launch" });
  assert.equal(r6.uri, "https://example.com/custom-launch");
  assert.equal(r6.verified, false);

  // placeId build -> buildDeepLink deeplink, verified:false
  const r7 = resolveJoinInput({ placeId: 123, jobId: "job-9" });
  assert.equal(r7.uri, "roblox://experiences/start?placeId=123&gameInstanceId=job-9");
  assert.equal(r7.verified, false);
  const r8 = resolveJoinInput({ placeId: "456" });
  assert.equal(r8.uri, "roblox://experiences/start?placeId=456");

  // appsflyer one-link: not recognized as a share link; passed through verified:false
  const af = "https://ro.blox.com/Ebh5?af_dp=" + encodeURIComponent(`roblox://placeId=123`);
  const r9 = resolveJoinInput({ uri: af });
  assert.equal(r9.uri, af);
  assert.equal(r9.verified, false);

  // neither uri nor placeId -> typed invalid_argument
  assert.throws(
    () => resolveJoinInput({}),
    (e: unknown) => e instanceof RobloxWebError && (e as RobloxWebError).code === "invalid_argument",
  );
  assert.throws(
    () => resolveJoinInput({ placeId: "not-a-number" }),
    (e: unknown) => e instanceof RobloxWebError && (e as RobloxWebError).code === "invalid_argument",
  );
});

// ---------------------------------------------------------------------------
// Charts (explore-sort-content, verified:true) + assetInfo (economy v2 details,
// live-verified 2026-12-17; not in research/features-web.json — see robloxWeb.ts header)
// ---------------------------------------------------------------------------

function chartBody(): unknown {
  return {
    contentType: "Games",
    sortId: "top-trending",
    sortDisplayName: "Top Trending",
    games: [
      { universeId: 4777817887, rootPlaceId: 13772394625, name: "Blade Ball", playerCount: 16649, totalUpVotes: 8550163, totalDownVotes: 599648, isSponsored: false, minimumAge: 0, contentMaturity: "", genreL1: "Action" },
      { universeId: 383310974, rootPlaceId: 920587237, name: "Adopt Me!", playerCount: 412523, totalUpVotes: 1, totalDownVotes: 0, isSponsored: false, minimumAge: 0, contentMaturity: "" },
    ],
  };
}

test("getCharts normalizes explore-sort-content rows, sends sortId+sessionId, no auth", async () => {
  const { fetchFn, calls } = makeFetch(() => jsonResponse(200, chartBody()));
  const client = new RobloxWebClient({ fetchFn, sessionId: "fixed-test-session" });
  const rows = await client.getCharts({ sort: "top-trending", limit: 1 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].placeId, 13772394625);
  assert.equal(rows[0].rootPlaceId, 13772394625);
  assert.equal(rows[0].universeId, 4777817887);
  assert.equal(rows[0].name, "Blade Ball");
  assert.equal(rows[0].playing, 16649);
  assert.equal(rows[0].playerCount, 16649);
  assert.equal(rows[0].visits, null, "explore rows omit visits -> null");
  assert.equal(rows[0].totalUpVotes, 8550163);
  assert.equal(rows[0].genreL1, "Action");
  assert.ok(calls[0].url.includes("apis.roblox.com/explore-api/v1/get-sort-content"), calls[0].url);
  assert.ok(calls[0].url.includes("sortId=top-trending"), calls[0].url);
  assert.ok(calls[0].url.includes("sessionId=fixed-test-session"), calls[0].url);
  assertNoAuthHeaders(calls);

  // charts(sortId) alias + default sort when omitted.
  const { fetchFn: f2, calls: c2 } = makeFetch(() => jsonResponse(200, chartBody()));
  const all = await new RobloxWebClient({ fetchFn: f2 }).charts("top-playing-now");
  assert.equal(all.length, 2);
  assert.ok(c2[0].url.includes("sortId=top-playing-now"), c2[0].url);
  const { fetchFn: f3, calls: c3 } = makeFetch(() => jsonResponse(200, chartBody()));
  await new RobloxWebClient({ fetchFn: f3 }).getCharts();
  assert.ok(c3[0].url.includes("sortId=top-trending"), `default sort, got ${c3[0].url}`);
});

test("getSorts normalizes explore-sorts (verified endpoint)", async () => {
  const { fetchFn, calls } = makeFetch(() => jsonResponse(200, {
    sorts: [
      { contentType: "Games", id: "top-trending", sortId: "top-trending", sortDisplayName: "Top Trending", treatmentType: "Carousel" },
      { contentType: "Games", sortId: "top-playing-now", sortDisplayName: "Top Playing Now", treatmentType: "Carousel" },
    ],
    nextSortsPageToken: "",
  }));
  const sorts = await new RobloxWebClient({ fetchFn, sessionId: "s1" }).listSorts();
  assert.equal(sorts.length, 2);
  assert.deepEqual(sorts[0], { sortId: "top-trending", displayName: "Top Trending", contentType: "Games", treatmentType: "Carousel" });
  assert.ok(calls[0].url.includes("explore-api/v1/get-sorts"), calls[0].url);
  assert.ok(calls[0].url.includes("sessionId=s1"), calls[0].url);
  assertNoAuthHeaders(calls);
});

test("charts shape mismatch throws typed RobloxWebError", async () => {
  const { fetchFn } = makeFetch(() => jsonResponse(200, { nope: true }));
  await assert.rejects(new RobloxWebClient({ fetchFn }).getCharts({ sort: "top-trending" }), (e: unknown) => {
    assert.ok(e instanceof RobloxWebError);
    assert.equal((e as RobloxWebError).code, "shape_mismatch");
    assert.equal((e as RobloxWebError).status, 200);
    return true;
  });
});

test("assetInfo maps economy v2 details (place asset, null price) with no auth", async () => {
  const { fetchFn, calls } = makeFetch(() => jsonResponse(200, {
    TargetId: 0, ProductType: null, AssetId: 1818, ProductId: 0, Name: "Crossroads",
    Description: "The classic Roblox level is back!", AssetTypeId: 9,
    Creator: { Id: 1, Name: "Roblox", CreatorType: "User", CreatorTargetId: 1, HasVerifiedBadge: true },
    IconImageAssetId: 80122906740766, Created: "2007-05-01T01:07:04.78Z", Updated: "2026-12-07T18:24:15.007Z",
    PriceInRobux: null, PriceInTickets: null, Sales: 0, IsNew: false, IsForSale: false,
    IsPublicDomain: false, IsLimited: false, IsLimitedUnique: false, Remaining: null,
  }));
  const info = await new RobloxWebClient({ fetchFn }).assetInfo(1818);
  assert.equal(info.id, 1818);
  assert.equal(info.assetId, 1818);
  assert.equal(info.name, "Crossroads");
  assert.equal(info.type, "Place");
  assert.equal(info.assetTypeId, 9);
  assert.equal(info.creator.id, 1);
  assert.equal(info.creator.name, "Roblox");
  assert.equal(info.creator.type, "User");
  assert.equal(info.creator.hasVerifiedBadge, true);
  assert.equal(info.creatorName, "Roblox");
  assert.equal(info.priceInRobux, null);
  assert.equal(info.priceCents, null);
  assert.equal(info.isForSale, false);
  assert.equal(info.sales, 0);
  assert.equal(calls[0].url, "https://economy.roblox.com/v2/assets/1818/details");
  assertNoAuthHeaders(calls);
});

test("assetInfo maps a priced asset (priceInRobux + priceCents convention)", async () => {
  const { fetchFn } = makeFetch(() => jsonResponse(200, {
    AssetId: 1026492, ProductId: 555, Name: "Shirt", Description: "d", AssetTypeId: 12,
    Creator: { Id: 26530, Name: "Gamer4D", CreatorType: "User", HasVerifiedBadge: false },
    PriceInRobux: 100, Sales: 42, IsForSale: true, IsLimited: false, IsLimitedUnique: false,
    Created: "2007-05-25T03:13:32.48Z", Updated: "2007-05-25T03:13:32.48Z", IconImageAssetId: 0,
  }));
  const info = await new RobloxWebClient({ fetchFn }).assetInfo(1026492);
  assert.equal(info.name, "Shirt");
  assert.equal(info.type, "Shirt");
  assert.equal(info.priceInRobux, 100);
  assert.equal(info.priceCents, 10000);
  assert.equal(info.productId, 555);
  assert.equal(info.isForSale, true);
  assert.equal(info.sales, 42);
});

test("assetInfo error shapes: invalid id (no fetch), shape mismatch, HTTP error passthrough", async () => {
  const { fetchFn, calls } = makeFetch(() => jsonResponse(200, { AssetId: 7 }));
  const client = new RobloxWebClient({ fetchFn });
  await assert.rejects(client.assetInfo(0), (e: unknown) => {
    assert.ok(e instanceof RobloxWebError);
    assert.equal((e as RobloxWebError).code, "invalid_argument");
    return true;
  });
  assert.equal(calls.length, 0, "invalid id must fail before any fetch");
  // Missing Name -> shape_mismatch with status.
  await assert.rejects(client.assetInfo(7), (e: unknown) => {
    assert.ok(e instanceof RobloxWebError);
    assert.equal((e as RobloxWebError).code, "shape_mismatch");
    assert.equal((e as RobloxWebError).status, 200);
    return true;
  });
  // HTTP 404 from economy endpoint propagates as typed http_error.
  const { fetchFn: f2 } = makeFetch(() => jsonResponse(404, { errors: [{ code: 0, message: "" }] }));
  await assert.rejects(new RobloxWebClient({ fetchFn: f2, maxRetries: 0 }).assetInfo(999999999), (e: unknown) => {
    assert.ok(e instanceof RobloxWebError);
    assert.equal((e as RobloxWebError).status, 404);
    assert.equal((e as RobloxWebError).code, "http_error");
    return true;
  });
});
