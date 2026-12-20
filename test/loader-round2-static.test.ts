// Static checks for the round2 loader additions: PROTOCOL_VERSION +
// X-Roblox-Mcp-Protocol header / warn-once-on-mismatch, and the 10 gated
// jobs (fpscap, thread identity, actors, metatable read-only, hidden props,
// signal extras, teleport queue, script provenance, status pill).
// Run: node --experimental-strip-types --test test/loader-round2-static.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root: string = resolve(import.meta.dirname, "..");
const src: string = readFileSync(resolve(root, "roblox", "loader.lua"), "utf8");

function section(startNeedle: string, endNeedle: string): string {
  const a: number = src.indexOf(startNeedle);
  assert.ok(a >= 0, `section start present: ${startNeedle}`);
  const b: number = src.indexOf(endNeedle, a + startNeedle.length);
  assert.ok(b > a, `section end present: ${endNeedle}`);
  return src.slice(a, b);
}

const ROUND2_JOBS: string[] = [
  "fpscap_get",
  "fpscap_set",
  "thread_identity_get",
  "thread_identity_set",
  "actors_list",
  "metatable_inspect",
  "hidden_props",
  "signal_extras",
  "teleport_queue_read",
  "teleport_queue_clear",
  "script_provenance",
  "status_pill",
];

test("round2 protocol: PROTOCOL_VERSION const, header sent, Headers returned", () => {
  assert.match(src, /local PROTOCOL_VERSION = "14"/);
  const httpStart: number = src.indexOf("local function httpRequest(");
  const httpSection: string = section("local function httpRequest(", "local function httpPostJson(");
  assert.ok(httpStart >= 0);
  // Header is injected on every request (poll/log/caps/result all flow here).
  assert.match(httpSection, /headers\["X-Roblox-Mcp-Protocol"\] = PROTOCOL_VERSION/);
  // Empty-headers omission is preserved (only omitted when truly empty).
  assert.match(httpSection, /if next\(headers\) ~= nil then opts\.Headers = headers end/);
  // Response normalization exposes Headers for the pollLoop protocol check.
  assert.match(httpSection, /Headers = respHeaders/);
  assert.match(httpSection, /resp\.Headers or resp\.headers/);
});

test("round2 protocol: pollLoop warns once on mismatch and sets protocolStale; scan report additive fields", () => {
  const poll: string = section("local function pollLoop()", "-- Fetch + run the pure-Luau polyfill");
  assert.match(poll, /X-Roblox-Mcp-Protocol/);
  assert.match(poll, /~= PROTOCOL_VERSION/);
  assert.match(poll, /STATE\.protocolStale = true/);
  assert.match(poll, /STATE\.protocolWarned/);
  assert.match(poll, /appendConsole\("warn"/);
  assert.match(poll, /_origPrint/);
  // scanAndPost surfaces raw.protocolVersion / raw.protocolStale.
  const scan: string = section("local function scanAndPost()", "local function readonlyChildren(");
  assert.match(scan, /report\.raw\.protocolVersion = PROTOCOL_VERSION/);
  assert.match(scan, /report\.raw\.protocolStale = STATE\.protocolStale == true/);
  // STATE carries the flags.
  assert.match(src, /protocolStale = false/);
  assert.match(src, /protocolWarned = false/);
});

test("round2 reconnect: poll loop backoff+jitter, capabilities re-POST on reconnect, 401 hint once", () => {
  const poll: string = section("local function pollLoop()", "-- Fetch + run the pure-Luau polyfill");
  assert.match(poll, /pollBackoffWait/);
  assert.match(poll, /math\.min\(30, exp \+ jitter\)/);
  assert.match(poll, /needsRecap = true/);
  assert.match(poll, /pcall\(scanAndPost\)/);
  assert.match(poll, /resp\.Status == 401/);
  assert.match(poll, /auth401Logged = true/);
  assert.match(poll, /re-fetch the loader/);
  // Success resets the failure counter.
  assert.match(poll, /pollFailures = 0/);
  // Protocol check surface unchanged by the reconnect additions.
  assert.match(poll, /srvProto ~= PROTOCOL_VERSION/);
  assert.match(poll, /spawnThread\(function\(\)/);
});

test("round2 jobs: every handler is registered", () => {
  for (const job of ROUND2_JOBS) {
    assert.match(src, new RegExp(`HANDLERS\\.${job} = function`), `HANDLERS.${job} registered`);
  }
});

test("round2 jobs: typeof gating present for each executor function", () => {
  const gated: string[][] = [
    ["fpscap_get", "getfpscap"],
    ["fpscap_set", "setfpscap"],
    ["thread_identity_get", "getthreadidentity"],
    ["thread_identity_set", "setthreadidentity"],
    ["actors_list", "getactors"],
    ["actors_list", "checkparallel"],
    ["metatable_inspect", "getrawmetatable"],
    ["metatable_inspect", "isreadonly"],
    ["hidden_props", "gethiddenproperty"],
    ["hidden_props", "sethiddenproperty"],
    ["hidden_props", "isscriptable"],
    ["signal_extras", "getsignalarguments"],
    ["signal_extras", "setconnectionenabled"],
    ["signal_extras", "replicatesignal"],
    ["teleport_queue_read", "getteleportqueue"],
    ["teleport_queue_clear", "clearteleportqueue"],
    ["teleport_queue_clear", "clear_teleport_queue"],
    ["script_provenance", "getcallingscript"],
    ["script_provenance", "getscriptfromthread"],
  ];
  for (const [job, fnName] of gated) {
    const sec: string = section(`HANDLERS.${job} = function`, "HANDLERS.");
    assert.ok(sec.includes(`"${fnName}"`), `${job} references ${fnName}`);
  }
  // Shared gating helpers use typeof checks (typeofSafe) and name missing fns.
  assert.match(src, /local function round2GatedFn\(name\)/);
  assert.match(src, /typeofSafe\(fn\) ~= "function"/);
  assert.match(src, /missing capability: " \.\. name/);
  assert.match(src, /local function round2OptionalFn\(name\)/);
});

test("round2 fpscap/thread identity: value validation + pcall", () => {
  const fpsSet: string = section("HANDLERS.fpscap_set = function", "HANDLERS.thread_identity_get");
  assert.match(fpsSet, /tonumber\(p\.value\)/);
  assert.match(fpsSet, /pcall\(fn, value\)/);
  const tiSet: string = section("HANDLERS.thread_identity_set = function", "HANDLERS.actors_list");
  assert.match(tiSet, /tonumber\(p\.value\)/);
  assert.match(tiSet, /pcall\(fn, value\)/);
  // Identity-change risk documented above the handlers.
  const tiComment: string = src.slice(src.indexOf("-- thread identity"), src.indexOf("HANDLERS.thread_identity_get"));
  assert.match(tiComment, /RISK/);
});

test("round2 actors_list: capped + checkparallel flag + safe fields only", () => {
  const sec: string = section("HANDLERS.actors_list = function", "HANDLERS.metatable_inspect");
  assert.match(sec, /round2CapNum/);
  assert.match(sec, /checkparallel/);
  assert.match(sec, /threadCount/);
  assert.match(sec, /truncated/);
});

test("round2 metatable_inspect: READ-ONLY (no setrawmetatable( call, no setreadonly)", () => {
  const sec: string = section("HANDLERS.metatable_inspect = function", "HANDLERS.hidden_props");
  assert.match(sec, /getrawmetatable/);
  assert.match(sec, /isreadonly/);
  assert.match(sec, /hasMetatable/);
  assert.match(sec, /__indexType/);
  assert.ok(!sec.includes("setrawmetatable("), "metatable handler must not call setrawmetatable(");
  assert.ok(!sec.includes("setreadonly("), "metatable handler must not call setreadonly(");
});

test("round2 hidden_props: writes only when payload.setHidden == true explicitly", () => {
  const sec: string = section("HANDLERS.hidden_props = function", "local function round2ResolveSignal");
  assert.match(sec, /gethiddenproperty/);
  assert.match(sec, /isscriptable/);
  assert.match(sec, /local doSet = p\.setHidden == true/);
  assert.match(sec, /if doSet then/);
  assert.match(sec, /sethiddenproperty/);
});

test("round2 signal_extras: pcall signal resolve + gated extras", () => {
  const sec: string = section("local function round2ResolveSignal", "HANDLERS.teleport_queue_read");
  assert.match(sec, /HANDLERS\.signal_extras = function/);
  assert.match(sec, /inst\[signalName\]/);
  assert.match(sec, /getsignalarguments/);
  assert.match(sec, /setconnectionenabled/);
  assert.match(sec, /argumentsSkipped/);
  assert.match(sec, /enabledSkipped/);
});

test("round2 teleport queue: capped read + either clear spelling", () => {
  const read: string = section("HANDLERS.teleport_queue_read = function", "HANDLERS.teleport_queue_clear");
  assert.match(read, /getteleportqueue/);
  assert.match(read, /round2CapNum/);
  const clear: string = section("HANDLERS.teleport_queue_clear = function", "HANDLERS.script_provenance");
  assert.match(clear, /round2OptionalFn\("clearteleportqueue"\)/);
  assert.match(clear, /round2OptionalFn\("clear_teleport_queue"\)/);
  // A-P4/B1: mirror-only clears must not claim cleared-known.
  assert.match(clear, /clearedKnown = nativeCleared/);
  assert.match(read, /nativeAvailable = false/);
  assert.match(read, /source = "shadow"/);
});

test("round2 script_provenance: getcallingscript + getscriptfromthread(coroutine.running())", () => {
  const sec: string = section("HANDLERS.script_provenance = function", "HANDLERS.status_pill");
  assert.match(sec, /getcallingscript/);
  assert.match(sec, /getscriptfromthread/);
  assert.match(sec, /coroutine\.running\(\)/);
  assert.match(sec, /callingScriptAvailable/);
  assert.match(sec, /scriptFromThreadAvailable/);
});

test("round2 status_pill: PlayerGui RobloxMCPStatus tracked, destroy on hide/shutdown/takeover", () => {
  const sec: string = section("HANDLERS.status_pill = function", "HANDLERS.scan");
  assert.match(sec, /PlayerGui/);
  assert.match(sec, /RobloxMCPStatus/);
  assert.match(sec, /ScreenGui/);
  assert.match(sec, /TextLabel/);
  assert.match(sec, /STATE\.statusPillGui/);
  assert.match(sec, /destroyStatusPill\(\)/);
  // Shutdown handler destroys the pill.
  const shutdown: string = section("HANDLERS.shutdown = function", "HANDLERS.game_info");
  assert.match(shutdown, /destroyStatusPill/);
  // Takeover block destroys the previous instance's pill.
  const takeoverIdx: number = src.indexOf("existing.draining = true");
  assert.ok(takeoverIdx >= 0);
  const afterTakeover: string = src.slice(takeoverIdx, takeoverIdx + 600);
  assert.match(afterTakeover, /statusPillGui/);
  assert.match(afterTakeover, /Destroy\(\)/);
  // STATE field exists.
  assert.match(src, /statusPillGui = nil/);
});

test("round2: caps are declared and applied", () => {
  assert.match(src, /local ROUND2_CAP = 50/);
  assert.match(src, /local function round2CapNum\(/);
  const usages: number = (src.match(/round2CapNum\(/g) || []).length;
  assert.ok(usages >= 5, `round2CapNum applied across handlers (got ${usages})`);
});

test("round2: prior loader surfaces remain intact", () => {
  for (const prior of [
    "HANDLERS.execute",
    "HANDLERS.instance_tree",
    "HANDLERS.shadow_start",
    "HANDLERS.remote_spy_start",
    "HANDLERS.drawing_create",
    "HANDLERS.ws_connect",
    "HANDLERS.gc_scan",
    "HANDLERS.saveinstance_export",
    "HANDLERS.telemetry",
    "HANDLERS.instance_set_properties",
    "HANDLERS.scan",
    "HANDLERS.shutdown",
  ]) {
    assert.ok(src.includes(prior), `prior handler still present: ${prior}`);
  }
  assert.match(src, /local function pollLoop\(\)/);
  assert.match(src, /local function dispatchJob\(/);
  assert.match(src, /local function scanAndPost\(\)/);
});
