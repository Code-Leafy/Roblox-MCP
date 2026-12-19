// Static checks over roblox/loader.lua for the new loader jobs
// (game_info, teleport_to_place, server_hop, remote_spy_poll) plus pure unit
// tests for src/host/spyFallback.ts. No network, no timers, deterministic.
// Run: node --experimental-strip-types --test test/loader-jobs-static.test.ts test/loader-static.test.ts
// Erasable TS only (interfaces / type annotations / `as`) for Node strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  analyzeSpyPoll,
  diffSnapshots,
  type SpySample,
  type SpyDiff,
} from "../src/host/spyFallback.ts";

const root: string = resolve(import.meta.dirname, "..");
const loaderPath: string = resolve(root, "roblox", "loader.lua");
const src: string = readFileSync(loaderPath, "utf8");

function handlerBlock(kind: string, endMarkers: string[], maxLen: number = 9000): string {
  const marker: string = `HANDLERS.${kind} = function`;
  const start: number = src.indexOf(marker);
  assert.ok(start >= 0, `${marker} registered`);
  let end: number = src.length;
  for (const em of endMarkers) {
    const i: number = src.indexOf(em, start + marker.length);
    if (i >= 0 && i < end) end = i;
  }
  return src.slice(start, Math.min(end, start + maxLen));
}

const EXISTING_KINDS: string[] = [
  "execute",
  "scan",
  "instance_tree",
  "instance_search",
  "remote_list",
  "remote_spy_start",
  "remote_spy_stop",
  "remote_events",
  "script_list",
  "script_search",
  "script_decompile",
  "screenshot",
  "click",
  "key_press",
  "type_text",
  "console_read",
  "console_clear",
  "snapshot_take",
  "wait_for",
];

const NEW_KINDS: string[] = ["game_info", "teleport_to_place", "server_hop", "remote_spy_poll"];

// ---------------------------------------------------------------------------
// loader.lua static checks
// ---------------------------------------------------------------------------

test("loader jobs static: the 4 new HANDLERS are registered", () => {
  for (const kind of NEW_KINDS) {
    const re = new RegExp("HANDLERS\\." + kind + "\\s*=\\s*function\\s*\\(");
    assert.match(src, re, `HANDLERS.${kind} registered as a function`);
  }
});

test("loader jobs static: existing 19 kinds plus shutdown remain registered", () => {
  assert.equal(EXISTING_KINDS.length, 19);
  for (const kind of [...EXISTING_KINDS, "shutdown"]) {
    const re = new RegExp("HANDLERS\\." + kind + "\\s*=");
    assert.match(src, re, `HANDLERS.${kind} still registered`);
  }
  assert.match(src, /HANDLERS\.instance_tree\s*=\s*jobInstanceTree/);
});

test("loader jobs static: empty-Headers guard intact", () => {
  assert.match(src, /if next\(headers\) ~= nil then opts\.Headers = headers end/);
});

test("loader jobs static: game_info returns pcall-safe game/player/camera summary", () => {
  const block: string = handlerBlock("game_info", ["-- Teleport helpers"]);
  for (const field of [
    "placeId", "gameId", "jobId", "playerCount", "maxPlayers", "playerName", "userId", "camera",
  ]) {
    assert.ok(block.includes(field), `game_info mentions ${field}`);
  }
  assert.match(block, /pcall\(function\(\) return GAME\.PlaceId end\)/);
  assert.match(block, /pcall\(function\(\) return GAME\.GameId end\)/);
  assert.match(block, /pcall\(function\(\) return GAME\.JobId end\)/);
  assert.match(block, /getService\("Players"\)/);
  assert.match(block, /players:GetPlayers\(\)/);
  assert.match(block, /players\.MaxPlayers/);
  assert.match(block, /players\.LocalPlayer/);
  assert.match(block, /lp\.Name/);
  assert.match(block, /lp\.UserId/);
  assert.match(block, /GAME:GetService\("Workspace"\)/);
  assert.match(block, /CurrentCamera/);
  assert.match(block, /cameraInfo\.cframe = serializeValue\(cf, 1, \{\}\)/);
  assert.match(block, /info\.camera = cameraInfo/);
  // Missing fields must not error: the only error() in the handler is the
  // game-missing capability guard; every field read is guarded by pcall/type.
  const errorCalls = block.match(/error\(/g) ?? [];
  assert.equal(errorCalls.length, 1, "only the game-missing guard errors");
  assert.match(block, /error\("missing capability: game \(DataModel global not available\)", 0\)/);
});

test("loader jobs static: teleport_to_place validates placeId and uses pcall TeleportAsync + Teleport fallback", () => {
  const block: string = handlerBlock("teleport_to_place", ["-- server_hop:"]);
  // Validation: positive numeric placeId.
  assert.match(block, /local placeId = validatePlaceId\(payload\)/);
  assert.match(src, /local function validatePlaceId\(payload\)/);
  assert.match(src, /tonumber\(payload\.placeId\)/);
  assert.match(src, /error\("missing payload field: placeId \(positive number expected\)", 0\)/);
  // Service + LocalPlayer resolved safely.
  assert.match(src, /getService\("TeleportService"\)/);
  assert.match(block, /teleportTarget\(\)/);
  // TeleportOptions built only when launchData needs it.
  assert.match(block, /if hasLaunchData then[\s\S]*?newTeleportOptions\(\)[\s\S]*?pcall\(function\(\) opts:SetLaunchData\(launchData\) end\)/);
  // Correct Luau API shape: TeleportService:TeleportAsync(placeId, {player}, opts?) inside pcall.
  assert.match(block, /isFunctionValue\(teleportAsync\)/);
  assert.match(block, /pcall\(function\(\) return service:TeleportAsync\(placeId, \{ player \}, options\) end\)/);
  assert.match(block, /pcall\(function\(\) return service:TeleportAsync\(placeId, \{ player \}\) end\)/);
  assert.match(block, /safeIndex\(service, "TeleportAsync"\)/);
  // Legacy fallback: TeleportService:Teleport(placeId, LocalPlayer) inside pcall.
  assert.match(block, /isFunctionValue\(teleport\)/);
  assert.match(block, /pcall\(function\(\) return service:Teleport\(placeId, player\) end\)/);
  assert.match(block, /safeIndex\(service, "Teleport"\)/);
  // Success + structured error result shapes.
  assert.match(block, /teleporting = true, placeId = placeId/);
  assert.match(block, /teleporting = false, placeId = placeId, ok = false/);
  assert.match(block, /table\.concat\(attempts, "; "\)/);
});

test("loader jobs static: server_hop guards SetServerInstanceId + TeleportToPlaceInstance with pcall/type checks", () => {
  const block: string = handlerBlock("server_hop", ["-- remote_spy_poll:"]);
  // jobId is required.
  assert.match(block, /type\(rawJobId\) ~= "string" or trimString\(rawJobId\) == ""/);
  assert.match(block, /error\("missing payload field: jobId \(non-empty string expected\)", 0\)/);
  // SetServerInstanceId: method looked up via safeIndex, type-checked, then pcall.
  assert.match(block, /safeIndex\(opts, "SetServerInstanceId"\)/);
  assert.match(block, /isFunctionValue\(setServerInstanceId\)/);
  assert.match(block, /pcall\(function\(\) opts:SetServerInstanceId\(jobId\) end\)/);
  // TeleportAsync only attempted with the pinned TeleportOptions.
  assert.match(block, /isFunctionValue\(teleportAsync\) and options ~= nil/);
  assert.match(block, /pcall\(function\(\) return service:TeleportAsync\(placeId, \{ player \}, options\) end\)/);
  // Fallback: TeleportToPlaceInstance(placeId, jobId, LocalPlayer), guarded.
  assert.match(block, /safeIndex\(service, "TeleportToPlaceInstance"\)/);
  assert.match(block, /isFunctionValue\(toInstance\)/);
  assert.match(block, /pcall\(function\(\) return service:TeleportToPlaceInstance\(placeId, jobId, player\) end\)/);
  assert.match(block, /method = "TeleportAsync\+SetServerInstanceId"/);
  assert.match(block, /method = "TeleportToPlaceInstance"/);
  assert.match(block, /teleporting = false, placeId = placeId, jobId = jobId, ok = false/);
});

test("loader jobs static: remote_spy_poll samples signatures and never requires hooks", () => {
  const block: string = handlerBlock("remote_spy_poll", ["-- Poll loop: GET /poll"]);
  // Honest fallback: no metamethod/function hooking referenced in the handler.
  assert.doesNotMatch(block, /hookmetamethod/);
  assert.doesNotMatch(block, /hookfunction/);
  assert.match(block, /hooks = false/);
  // Bounded knobs.
  assert.match(block, /if windowMs > 30000 then windowMs = 30000 end/);
  assert.match(block, /if intervalMs < 25 then intervalMs = 25 end/);
  assert.match(block, /if intervalMs > 5000 then intervalMs = 5000 end/);
  assert.match(block, /if maxSamples > 100 then maxSamples = 100 end/);
  assert.match(block, /numField\(payload, "windowMs", 3000\)/);
  assert.match(block, /numField\(payload, "intervalMs", 250\)/);
  assert.match(block, /numField\(payload, "maxSamples", 20\)/);
  // Sampling is pcall-isolated per sample and returns the pinned shape.
  assert.match(block, /pcall\(spyPollSample, elapsedInt\)/);
  assert.match(src, /local function spyPollSample\(elapsedMs\)/);
  assert.match(src, /ev=%d\|fn=%d\|rem=%d\|desc=%d\|h=%s/);
  assert.match(src, /return \{ t = elapsedMs, remoteCount = remoteCount, descendantCount = descendantCount, sig = sig \}/);
  assert.match(block, /samples = samples/);
  assert.match(block, /windowMs = windowMs/);
  // Both RemoteEvent and RemoteFunction are counted.
  assert.match(src, /cl == "RemoteEvent" or cl == "UnreliableRemoteEvent" or cl == "RemoteFunction"/);
});

// ---------------------------------------------------------------------------
// spyFallback.ts unit tests
// ---------------------------------------------------------------------------

const BASE_A: SpySample = {
  t: 0,
  remoteCount: 3,
  descendantCount: 100,
  sig: "ev=2|fn=1|rem=3|desc=100|h=aaaa",
};

test("spyFallback: diffSnapshots reports added/removed/changed for grown remotes and shrunk tree", () => {
  const b: SpySample = {
    t: 250,
    remoteCount: 5,
    descendantCount: 96,
    sig: "ev=4|fn=1|rem=5|desc=96|h=bbbb",
  };
  const diff: SpyDiff = diffSnapshots(BASE_A, b);
  assert.deepEqual(diff.added, ["remoteCount +2", "sig.ev +2"]);
  assert.deepEqual(diff.removed, ["descendantCount 4"]);
  assert.deepEqual(diff.changed, [
    "remoteCount 3 -> 5",
    "descendantCount 100 -> 96",
    "sig.ev 2 -> 4",
    "sig.h aaaa -> bbbb",
  ]);
  assert.deepEqual(diff.deltas, { remoteCount: 2, descendantCount: -4 });
  assert.equal(diff.comparable, true);
  assert.equal(diff.confidence, "high");
  assert.deepEqual(diff.sampleCounts, { a: 1, b: 1 });
  assert.ok(diff.likelyActivity.some((s) => s.includes("remote instance count grew")));
  assert.ok(diff.likelyActivity.some((s) => s.includes("descendant count shrank")));
  assert.ok(diff.likelyActivity.some((s) => s.includes("no hooks installed")));
});

test("spyFallback: diffSnapshots reports removed remotes and grown tree", () => {
  const a: SpySample = { remoteCount: 6, descendantCount: 50, sig: "ev=6|fn=0|rem=6|desc=50|h=1111" };
  const b: SpySample = { remoteCount: 4, descendantCount: 55, sig: "ev=4|fn=0|rem=4|desc=55|h=2222" };
  const diff: SpyDiff = diffSnapshots(a, b);
  assert.deepEqual(diff.added, ["descendantCount +5"]);
  assert.deepEqual(diff.removed, ["remoteCount 2", "sig.ev 2"]);
  assert.deepEqual(diff.changed, [
    "remoteCount 6 -> 4",
    "descendantCount 50 -> 55",
    "sig.ev 6 -> 4",
    "sig.h 1111 -> 2222",
  ]);
  assert.deepEqual(diff.deltas, { remoteCount: -2, descendantCount: 5 });
  assert.equal(diff.confidence, "high");
  assert.ok(diff.likelyActivity.some((s) => s.includes("remote instance count shrank")));
  assert.ok(diff.likelyActivity.some((s) => s.includes("descendant count grew")));
});

test("spyFallback: identical snapshots -> no change, low confidence", () => {
  const diff: SpyDiff = diffSnapshots(BASE_A, { ...BASE_A, t: 500 });
  assert.deepEqual(diff.added, []);
  assert.deepEqual(diff.removed, []);
  assert.deepEqual(diff.changed, []);
  assert.deepEqual(diff.deltas, { remoteCount: 0, descendantCount: 0 });
  assert.equal(diff.comparable, true);
  assert.equal(diff.confidence, "low");
  assert.ok(diff.likelyActivity[0].includes("no observable change"));
  assert.ok(diff.likelyActivity.some((s) => s.includes("no hooks installed")));
});

test("spyFallback: same counts with changed hash -> changed only, medium confidence, local-activity hint", () => {
  const b: SpySample = { remoteCount: 3, descendantCount: 100, sig: "ev=2|fn=1|rem=3|desc=100|h=zzzz" };
  const diff: SpyDiff = diffSnapshots(BASE_A, b);
  assert.deepEqual(diff.added, []);
  assert.deepEqual(diff.removed, []);
  assert.deepEqual(diff.changed, ["sig.h aaaa -> zzzz"]);
  assert.equal(diff.comparable, true);
  assert.equal(diff.confidence, "medium");
  assert.ok(diff.likelyActivity.some((s) => s.includes("likely local or cosmetic activity")));
});

test("spyFallback: hash-only change without count fields -> medium confidence", () => {
  const diff: SpyDiff = diffSnapshots({ sig: "ev=1|fn=0|rem=1|desc=10|h=aa" }, { sig: "ev=1|fn=0|rem=1|desc=10|h=bb" });
  assert.deepEqual(diff.added, []);
  assert.deepEqual(diff.removed, []);
  assert.deepEqual(diff.changed, ["sig.h aa -> bb"]);
  assert.equal(diff.comparable, true);
  assert.equal(diff.confidence, "medium");
  assert.ok(diff.likelyActivity.some((s) => s.includes("only the instance tree signature changed")));
});

test("spyFallback: sig-only samples derive added/removed from count parts", () => {
  const diff: SpyDiff = diffSnapshots(
    { sig: "ev=1|fn=0|rem=1|desc=10|h=aa" },
    { sig: "ev=2|fn=1|rem=3|desc=10|h=bb" },
  );
  assert.ok(diff.added.includes("sig.ev +1"));
  assert.ok(diff.added.includes("sig.fn +1"));
  assert.ok(diff.added.includes("sig.rem +2"));
  assert.deepEqual(diff.removed, []);
  assert.ok(diff.changed.includes("sig.ev 1 -> 2"));
  assert.ok(diff.changed.includes("sig.fn 0 -> 1"));
  assert.ok(diff.changed.includes("sig.rem 1 -> 3"));
  assert.ok(diff.changed.includes("sig.h aa -> bb"));
  assert.equal(diff.confidence, "medium");
});

test("spyFallback: opaque signatures are tolerated and compared as a single value", () => {
  const diff: SpyDiff = diffSnapshots({ sig: "opaque-a" }, { sig: "opaque-b" });
  assert.deepEqual(diff.added, []);
  assert.deepEqual(diff.removed, []);
  assert.deepEqual(diff.changed, ["sig opaque-a -> opaque-b"]);
  assert.equal(diff.comparable, true);
  assert.equal(diff.confidence, "medium");
  const same: SpyDiff = diffSnapshots({ sig: "opaque-a" }, { sig: "opaque-a" });
  assert.deepEqual(same.changed, []);
  assert.equal(same.confidence, "low");
});

test("spyFallback: empty and partial inputs are safe and low confidence", () => {
  const emptyBoth: SpyDiff = diffSnapshots(undefined, undefined);
  assert.deepEqual(emptyBoth.added, []);
  assert.deepEqual(emptyBoth.removed, []);
  assert.deepEqual(emptyBoth.changed, []);
  assert.equal(emptyBoth.comparable, false);
  assert.equal(emptyBoth.confidence, "low");
  assert.deepEqual(emptyBoth.deltas, { remoteCount: 0, descendantCount: 0 });
  assert.ok(emptyBoth.likelyActivity.some((s) => s.includes("insufficient data")));

  const emptyObjects: SpyDiff = diffSnapshots({}, {});
  assert.equal(emptyObjects.comparable, false);
  assert.equal(emptyObjects.confidence, "low");
  assert.deepEqual(emptyObjects.sampleCounts, { a: 1, b: 1 });

  const baselineOnly: SpyDiff = diffSnapshots(BASE_A, undefined);
  assert.equal(baselineOnly.comparable, false);
  assert.equal(baselineOnly.confidence, "low");
  assert.deepEqual(baselineOnly.sampleCounts, { a: 1, b: 0 });
  assert.ok(baselineOnly.likelyActivity.some((s) => s.includes("current sample missing")));
  assert.deepEqual(baselineOnly.changed, []);

  const currentOnly: SpyDiff = diffSnapshots(null, { remoteCount: 4 });
  assert.equal(currentOnly.comparable, false);
  assert.deepEqual(currentOnly.sampleCounts, { a: 0, b: 1 });
  assert.ok(currentOnly.added.includes("remoteCount 4 (baseline missing)"));
  assert.ok(currentOnly.likelyActivity.some((s) => s.includes("baseline missing")));
});

test("spyFallback: analyzeSpyPoll intra-window compares first and last sample", () => {
  const samples: SpySample[] = [
    { t: 0, remoteCount: 2, descendantCount: 40, sig: "ev=2|fn=0|rem=2|desc=40|h=aa" },
    { t: 150, remoteCount: 2, descendantCount: 40, sig: "ev=2|fn=0|rem=2|desc=40|h=aa" },
    { t: 300, remoteCount: 3, descendantCount: 42, sig: "ev=3|fn=0|rem=3|desc=42|h=bb" },
  ];
  const diff: SpyDiff = analyzeSpyPoll({ samples, windowMs: 300 });
  assert.deepEqual(diff.sampleCounts, { a: 3, b: 0 });
  assert.deepEqual(diff.added, ["remoteCount +1", "descendantCount +2", "sig.ev +1"]);
  assert.deepEqual(diff.changed, [
    "remoteCount 2 -> 3",
    "descendantCount 40 -> 42",
    "sig.ev 2 -> 3",
    "sig.h aa -> bb",
  ]);
  assert.equal(diff.confidence, "high");
  // Array input works the same as the envelope.
  const viaArray: SpyDiff = analyzeSpyPoll(samples);
  assert.deepEqual(viaArray, { ...diff, sampleCounts: { a: 3, b: 0 } });
});

test("spyFallback: analyzeSpyPoll cross-poll compares last sample of A with last sample of B", () => {
  const pollA: SpySample[] = [
    { t: 0, remoteCount: 3, descendantCount: 100, sig: "ev=2|fn=1|rem=3|desc=100|h=aaaa" },
    { t: 250, remoteCount: 3, descendantCount: 100, sig: "ev=2|fn=1|rem=3|desc=100|h=aaaa" },
  ];
  const pollB: SpySample[] = [
    { t: 0, remoteCount: 3, descendantCount: 100, sig: "ev=2|fn=1|rem=3|desc=100|h=aaaa" },
    { t: 250, remoteCount: 4, descendantCount: 101, sig: "ev=3|fn=1|rem=4|desc=101|h=cccc" },
  ];
  const diff: SpyDiff = analyzeSpyPoll(pollA, { samples: pollB, windowMs: 250 });
  assert.deepEqual(diff.sampleCounts, { a: 2, b: 2 });
  assert.deepEqual(diff.added, ["remoteCount +1", "descendantCount +1", "sig.ev +1"]);
  assert.deepEqual(diff.changed, [
    "remoteCount 3 -> 4",
    "descendantCount 100 -> 101",
    "sig.ev 2 -> 3",
    "sig.h aaaa -> cccc",
  ]);
  assert.equal(diff.confidence, "high");
  // End-state to end-state: identical last samples -> no change.
  const same: SpyDiff = analyzeSpyPoll(pollA, pollA);
  assert.deepEqual(same.added, []);
  assert.deepEqual(same.changed, []);
  assert.equal(same.confidence, "low");
});

test("spyFallback: analyzeSpyPoll is safe on empty / undersized / missing inputs", () => {
  const single: SpyDiff = analyzeSpyPoll([BASE_A]);
  assert.equal(single.comparable, false);
  assert.equal(single.confidence, "low");
  assert.deepEqual(single.sampleCounts, { a: 1, b: 0 });
  assert.ok(single.likelyActivity[0].includes("only one sample"));

  const none: SpyDiff = analyzeSpyPoll([]);
  assert.equal(none.comparable, false);
  assert.deepEqual(none.sampleCounts, { a: 0, b: 0 });

  const missing: SpyDiff = analyzeSpyPoll(undefined, undefined);
  assert.equal(missing.comparable, false);
  assert.equal(missing.confidence, "low");

  const oneSide: SpyDiff = analyzeSpyPoll([BASE_A, BASE_A], []);
  assert.equal(oneSide.comparable, false);
  assert.equal(oneSide.confidence, "low");
  assert.deepEqual(oneSide.sampleCounts, { a: 2, b: 0 });

  const envelopeEmpty: SpyDiff = analyzeSpyPoll({ samples: null } as unknown as SpySample[]);
  assert.equal(envelopeEmpty.comparable, false);
  assert.deepEqual(envelopeEmpty.added, []);

  // No throw on junk entries inside samples.
  const junk: SpyDiff = analyzeSpyPoll([null, "x", 4] as unknown as SpySample[]);
  assert.equal(junk.comparable, false);
  assert.equal(junk.confidence, "low");
});

test("spyFallback: analyzer is deterministic across repeated calls", () => {
  const b: SpySample = { t: 250, remoteCount: 5, descendantCount: 96, sig: "ev=4|fn=1|rem=5|desc=96|h=bbbb" };
  const first: SpyDiff = diffSnapshots(BASE_A, b);
  const second: SpyDiff = diffSnapshots(BASE_A, b);
  assert.deepEqual(first, second);
  assert.deepEqual(analyzeSpyPoll([BASE_A, BASE_A]), analyzeSpyPoll([BASE_A, BASE_A]));
});
