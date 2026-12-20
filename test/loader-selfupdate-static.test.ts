// Static checks for loader self-update on wire-protocol mismatch:
// when the bridge echoes a STRICTLY NEWER X-Roblox-Mcp-Protocol version the
// loader one-shot fetches /loader.lua on a spawned thread, loadstrings and
// runs it; the new chunk's takeover deactivates the old STATE. Older bridge
// (downgrade) is refused (warn only); equal is the unchanged no-mismatch path.
// The attempted flag is set BEFORE the fetch and persisted on STATE + getgenv
// so failures and takeover reloads never retry within the session.
// Run: node --experimental-strip-types --test test/loader-selfupdate-static.test.ts
// Erasable TS only (type annotations) so Node's strip-types runs it.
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

const poll: string = section("local function pollLoop()", "-- Fetch + run the pure-Luau polyfill");

test("selfupdate: PROTOCOL_VERSION const and numeric parse helper", () => {
  assert.match(src, /local PROTOCOL_VERSION = "14"/);
  assert.match(src, /local function parseProtocolInt\(v\)/);
  assert.match(src, /string\.match\(trimString\(v\), "\^%d\+"\)/);
  assert.match(src, /return tonumber\(digits\)/);
});

test("selfupdate: STATE carries protocolUpdateAttempted, seeded from getgenv flag", () => {
  assert.match(src, /local SELFUPDATE_FLAG_KEY = "__ROBLOX_MCP_SELFUPDATE_ATTEMPTED__"/);
  assert.match(src, /protocolUpdateAttempted = safeIndex\(GENv, SELFUPDATE_FLAG_KEY\) == true/);
  assert.match(src, /or safeIndex\(_G, SELFUPDATE_FLAG_KEY\) == true/);
  // Flag key is declared before the STATE literal uses it.
  const keyIdx: number = src.indexOf("local SELFUPDATE_FLAG_KEY");
  const stateIdx: number = src.indexOf("local STATE = {");
  assert.ok(keyIdx > 0 && keyIdx < stateIdx, "flag key declared before STATE");
});

test("selfupdate: pollLoop gate requires strictly newer numeric bridge version", () => {
  assert.match(poll, /local srvNum = parseProtocolInt\(srvProto\)/);
  assert.match(poll, /local loaderNum = parseProtocolInt\(PROTOCOL_VERSION\)/);
  assert.match(poll, /local bridgeNewer = srvNum ~= nil and loaderNum ~= nil and srvNum > loaderNum/);
  // The existing mismatch check (warn-once) is unchanged.
  assert.match(poll, /srvProto ~= PROTOCOL_VERSION/);
  assert.match(poll, /STATE\.protocolStale = true/);
  assert.match(poll, /STATE\.protocolWarned = true/);
});

test("selfupdate: no downgrade path - older bridge never fetches /loader.lua", () => {
  // Fetch is nested under `if bridgeNewer ... then`, so <= never reaches it.
  const gateIdx: number = poll.indexOf("local bridgeNewer =");
  const branchIdx: number = poll.indexOf("if bridgeNewer and STATE.active and STATE.pollRunning", gateIdx);
  assert.ok(gateIdx > 0 && branchIdx > gateIdx, "fetch branch guarded by bridgeNewer");
  const fetchIdx: number = poll.indexOf('httpRequest("GET", BRIDGE_BASE .. "/loader.lua"', branchIdx);
  assert.ok(fetchIdx > branchIdx, "/loader.lua fetch inside the newer-only branch");
  // No reversed comparison gate (loader > bridge) anywhere in pollLoop.
  assert.doesNotMatch(poll, /srvNum\s*<\s*loaderNum/);
  assert.doesNotMatch(poll, /loaderNum\s*>\s*srvNum/);
});

test("selfupdate: attempted flags are set BEFORE the fetch; guards active/pollRunning", () => {
  // Per-version one-shot: getgenv flag stores the attempted server version;
  // a later, even newer bridge may still update (legacy boolean true from
  // older loaders never equals a version string, so it cannot block forever).
  assert.match(poll, /attemptedSrv ~= srvProto/);
  assert.match(poll, /safeIndex\(GENv, SELFUPDATE_FLAG_KEY\)/);
  assert.match(poll, /if bridgeNewer and STATE\.active and STATE\.pollRunning/);
  const branchIdx: number = poll.indexOf("if bridgeNewer and STATE.active and STATE.pollRunning");
  const setStateIdx: number = poll.indexOf("STATE.protocolUpdateAttempted = true", branchIdx);
  const setEnvIdx: number = poll.indexOf("setGlobalValue(SELFUPDATE_FLAG_KEY, srvProto)", branchIdx);
  const fetchIdx: number = poll.indexOf('httpRequest("GET", BRIDGE_BASE .. "/loader.lua"', branchIdx);
  const spawnIdx: number = poll.indexOf("spawnThread(function()", branchIdx);
  assert.ok(setStateIdx > branchIdx, "STATE.protocolUpdateAttempted set in branch");
  assert.ok(setEnvIdx > setStateIdx, "getgenv flag set after STATE flag");
  assert.ok(spawnIdx > setEnvIdx, "spawnThread starts after attempted flags set");
  assert.ok(fetchIdx > spawnIdx, "fetch happens inside spawned thread, after flags");
  assert.ok(!poll.slice(branchIdx, spawnIdx).includes("httpRequest("), "no synchronous fetch before spawnThread");
});

test("selfupdate: spawned fetch uses httpRequest GET /loader.lua then loadstring + pcall run", () => {
  const branchIdx: number = poll.indexOf("if bridgeNewer and STATE.active and STATE.pollRunning");
  const branch: string = poll.slice(branchIdx, poll.indexOf("-- Fetch + run the pure-Luau polyfill", branchIdx));
  assert.match(branch, /spawnThread\(function\(\)/);
  assert.match(branch, /httpRequest\("GET", BRIDGE_BASE \.\. "\/loader\.lua", nil, nil\)/);
  assert.match(branch, /upResp\.Status ~= 200/);
  assert.match(branch, /type\(upResp\.Body\) ~= "string" or trimString\(upResp\.Body\) == ""/);
  assert.match(branch, /requireFunction\("loadstring"\)/);
  assert.match(branch, /local chunk, loadErr = loadstringFn\(upResp\.Body\)/);
  assert.match(branch, /if not isFunctionValue\(chunk\) then/);
  assert.match(branch, /local okRun, runErr = pcall\(chunk\)/);
  // Failure path warns and never retries (attempted flag already set).
  assert.match(branch, /loader self-update failed \(will not retry this session\)/);
  assert.match(branch, /appendConsole\("warn", failMsg\)/);
});

test("selfupdate: successful update run relies on the new chunk takeover to deactivate this STATE", () => {
  const branchIdx: number = poll.indexOf("if bridgeNewer and STATE.active and STATE.pollRunning");
  // Rescope to the poll-loop BODY: the loop-exit tail (after the while loop)
  // legitimately clears pollRunning on shutdown/takeover exit (A-C1/B7) and
  // is asserted separately below; the invariant under test is that the
  // in-loop self-update branch never self-deactivates mid-loop.
  const exitIdx: number = poll.indexOf("-- Loop exit (shutdown job or reload takeover)", branchIdx);
  assert.ok(exitIdx > branchIdx, "poll loop-exit tail present after the loop body");
  const branch: string = poll.slice(branchIdx, exitIdx);
  assert.match(branch, /loader self-update applied/);
  // Takeover block in the reloaded chunk still deactivates the previous STATE.
  const guardIdx: number = src.indexOf("existingGuard()");
  assert.ok(src.indexOf("existing.active = false", guardIdx) > guardIdx);
  assert.ok(src.indexOf("existing.pollRunning = false", guardIdx) > guardIdx);
  // The spawned in-loop logic never mutates active/pollRunning itself: takeover owns it.
  assert.doesNotMatch(branch, /STATE\.active = false/);
  assert.doesNotMatch(branch, /STATE\.pollRunning = false/);
  // Loop-exit path (after the while loop ends) does clear pollRunning.
  const loopExit: string = poll.slice(exitIdx);
  assert.match(loopExit, /STATE\.pollRunning = false/);
});

test("selfupdate: fetched loader carries the bridge token header (substituted copy authenticates)", () => {
  // The self-update fetch goes through httpRequest, which injects
  // x-roblox-mcp-token when BRIDGE_TOKEN is present (served-copy substitution).
  const httpSection: string = section("local function httpRequest(", "local function httpPostJson(");
  assert.match(httpSection, /headers\["x-roblox-mcp-token"\] = BRIDGE_TOKEN/);
  // And the on-disk placeholder is nil-ed out so a raw paste sends no header.
  assert.match(src, /local BRIDGE_TOKEN = "__ROBLOX_MCP_BRIDGE_TOKEN__"/);
  // Guard uses a concatenated placeholder (never the literal), so served-copy
  // substitution cannot corrupt the comparison (live 401 regression pin).
  assert.match(src, /local BRIDGE_TOKEN_PLACEHOLDER = "__ROBLOX_MCP_BRIDGE_" \.\. "TOKEN__"/);
  assert.match(src, /if BRIDGE_TOKEN == BRIDGE_TOKEN_PLACEHOLDER then/);
});

test("selfupdate: prior loader surfaces remain intact", () => {
  assert.match(src, /local function spawnThread\(fn\)/);
  assert.match(src, /local function pollLoop\(\)/);
  assert.match(src, /local function loadPolyfills\(\)/);
  assert.match(src, /local function httpRequest\(method, url, body, extraHeaders\)/);
  assert.match(src, /local function requireFunction\(name\)/);
  assert.match(src, /HANDLERS\.execute/);
  assert.match(src, /HANDLERS\.shutdown/);
  assert.match(src, /spawnThread\(pollLoop\)/);
});
