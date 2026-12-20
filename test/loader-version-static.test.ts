// Static checks for loader-version announce (docs/research/loader-version-announce.md §6.3):
// LOADER_VERSION anchor/tripwire, compare pins, announce-once, the GitHub-check
// token-free security pin, and prior surfaces (protocol warn, self-update,
// banner, bootstrap spawn order).
// Honest limitation (house style — the suite has no Luau interpreter): the TS
// mirror below pins the *spec* vector table; the Luau code is pinned
// statically, so live-client execution of the compare stays unverified by
// `npm test` (per repo AGENTS.md, that was never what `npm test` proves).
// Run: node --experimental-strip-types --test test/loader-version-static.test.ts
// Erasable TS only (type annotations) so Node's strip-types runs it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root: string = resolve(import.meta.dirname, "..");
const src: string = readFileSync(resolve(root, "roblox", "loader.lua"), "utf8");
const pkgVersion: string = (JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as { version: string }).version;

function section(startNeedle: string, endNeedle: string): string {
  const a: number = src.indexOf(startNeedle);
  assert.ok(a >= 0, `section start present: ${startNeedle}`);
  const b: number = src.indexOf(endNeedle, a + startNeedle.length);
  assert.ok(b > a, `section end present: ${endNeedle}`);
  return src.slice(a, b);
}

const compareSection: string = section("local function compareLoaderVersions(", "local CLIENT_KEY = ");
const announceSection: string = section("local function announceLoaderVersion(", "local function checkGithubLoaderVersion(");
const githubSection: string = section("local function checkGithubLoaderVersion(", "-- Capability scanner.");
const pollSection: string = section("local function pollLoop()", "-- Fetch + run the pure-Luau polyfill");
const bootstrapIdx: number = src.indexOf("local function bootstrap()");

// ---------------------------------------------------------------------------
// TS mirror of the §3.1 spec (steps implemented exactly, suffix ignored)
// ---------------------------------------------------------------------------

function parseParts(v: unknown): [number, number, number] | null {
  if (typeof v !== "string") return null;
  let s: string = v.trim();
  if (s === "") return null;
  if (s[0] === "v") s = s.slice(1);
  const plus: number = s.indexOf("+");
  if (plus >= 0) {
    const build: string = s.slice(plus + 1);
    if (!/^[A-Za-z0-9.\-]+$/.test(build)) return null;
    s = s.slice(0, plus);
  }
  const dash: number = s.indexOf("-");
  if (dash >= 0) {
    const pre: string = s.slice(dash + 1);
    if (!/^[A-Za-z0-9.\-]+$/.test(pre)) return null;
    s = s.slice(0, dash);
  }
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (!m) return null;
  if (m[1]!.length > 6 || m[2]!.length > 6 || m[3]!.length > 6) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareLoaderVersions(a: unknown, b: unknown): number | null {
  const pa = parseParts(a);
  if (pa === null) return null;
  const pb = parseParts(b);
  if (pb === null) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! < pb[i]! ? -1 : 1;
  }
  return 0;
}

test("compare mirror: §3.1 frozen vector table", () => {
  const vectors: Array<[unknown, unknown, number | null]> = [
    ["1.0.1", "1.0.1", 0],
    ["1.0.2", "1.0.1", 1],
    ["1.0.0", "1.0.1", -1],
    ["2.0.0", "1.9.9", 1],
    ["1.10.0", "1.9.9", 1],
    ["v1.2.3", "1.2.3", 0],
    ["1.2.3-beta.1", "1.2.3", 0],
    ["1.2.3+build.5", "1.2.3", 0],
    ["1.2.3-rc", "1.2.4", -1],
    ["01.02.003", "1.2.3", 0],
    [" 1.2.3 ", "1.2.3", 0],
    ["", "1.2.3", null],
    ["1.2", "1.2.3", null],
    ["1.2.3.4", "1.2.3", null],
    ["a.b.c", "1.2.3", null],
    ["1..3", "1.2.3", null],
    ["1.2.x", "1.2.3", null],
    ["v1", "1.2.3", null],
    ["1.2.3-", "1.2.3", null],
    ["1.2.3-alpha_1", "1.2.3", null],
    ["1234567.0.0", "1.2.3", null],
    [null, "1.2.3", null],
    [42, "1.2.3", null],
    ["1.2.3", "garbage", null],
  ];
  for (const [a, b, want] of vectors) {
    assert.equal(compareLoaderVersions(a, b), want, `compare(${JSON.stringify(a)}, ${JSON.stringify(b)})`);
  }
});

// ---------------------------------------------------------------------------
// Static pins
// ---------------------------------------------------------------------------

test("anchor: exactly one assignment, equals package.json, before STATE.loaderVersion and pollLoop", () => {
  const assignments = src.match(/local LOADER_VERSION\s*=\s*"/g) ?? [];
  assert.equal(assignments.length, 1, "exactly one local LOADER_VERSION assignment");
  const line = src.split("\n").find((l) => /local LOADER_VERSION\s*=\s*"/.test(l)) ?? "";
  const m = /local LOADER_VERSION = "([^"]+)" -- ROBLOX_MCP_LOADER_VERSION/.exec(line);
  assert.ok(m, `anchor line shape frozen, got: ${line.trim()}`);
  assert.equal(m![1], pkgVersion, "LOADER_VERSION == package.json version (§1.3 tripwire)");
  assert.match(src, /local PROTOCOL_VERSION = "14"/);
  const constIdx: number = src.indexOf("local LOADER_VERSION =");
  const stateIdx: number = src.indexOf("STATE.loaderVersion = LOADER_VERSION");
  const pollIdx: number = src.indexOf("local function pollLoop()");
  assert.ok(constIdx > 0 && stateIdx > constIdx, "STATE.loaderVersion assigned after the constant");
  assert.ok(pollIdx > constIdx, "constant declared before pollLoop");
  assert.ok(constIdx < src.indexOf('local PROTOCOL_VERSION = "14"'), "constant above PROTOCOL_VERSION");
});

test("compare: static pins for §3.1 steps (core pattern, 6-digit cap, suffix charsets, tonumber)", () => {
  assert.match(compareSection, /\^\(\%d\+\)\%\.\(\%d\+\)\%\.\(\%d\+\)\$/);
  assert.ok(compareSection.includes('"^(%d+)%.(%d+)%.(%d+)$"'), "anchored core pattern literal");
  assert.match(compareSection, /#maj > 6 or #min > 6 or #pat > 6/, "6-digit component cap");
  const charsetPins: number = (compareSection.match(/\^\[A-Za-z0-9\%\.\%\-\]\+\$/g) ?? []).length;
  assert.ok(charsetPins >= 2, `build + prerelease suffix charsets pinned (found ${charsetPins})`);
  assert.match(compareSection, /return tonumber\(maj\), tonumber\(min\), tonumber\(pat\)/);
  assert.match(compareSection, /aMaj < bMaj and -1 or 1/);
  assert.doesNotMatch(compareSection, /parseProtocolInt\(/, "semver compare must not reuse parseProtocolInt");
});

test("announce: once-flag set before _origPrint; bridge block guarded on verdict nil; no getgenv persistence", () => {
  assert.match(src, /loaderVersionAnnounced = false,/);
  assert.match(src, /loaderVersionBridgeVerdict = nil,/);
  const setIdx: number = announceSection.indexOf("STATE.loaderVersionAnnounced = true");
  const printIdx: number = announceSection.indexOf("pcall(_origPrint, msg)");
  assert.ok(setIdx >= 0 && printIdx > setIdx, "flag set BEFORE printing");
  assert.match(announceSection, /appendConsole\("warn", msg\)/);
  assert.match(pollSection, /STATE\.loaderVersionBridgeVerdict == nil/);
  assert.match(pollSection, /X-Roblox-Mcp-Loader-Version/);
  // Per-session only: nothing persists the announced flag to getgenv/_G.
  assert.doesNotMatch(announceSection + githubSection, /setGlobalValue\(/);
  assert.doesNotMatch(announceSection + githubSection, /SELFUPDATE_FLAG_KEY/);
});

test("bridge announce texts verbatim (newer / older / equal-silent shape)", () => {
  assert.match(pollSection, /New loader version available: you are running loader /);
  assert.match(pollSection, /this server serves loader /);
  assert.match(pollSection, /re-paste the bootstrapper one-liner \(or rerun START\.bat to copy it\): loadstring\(game:HttpGet/);
  assert.match(pollSection, /is newer than the loader this server serves \(/);
  assert.match(pollSection, /restart the server \(STOP\.bat, then START\.bat\) or update it \(git pull \+ npm run build\)/);
  assert.match(pollSection, /protocol unchanged, session keeps working\./);
  // Equal records the verdict with no announce call in that branch.
  assert.match(pollSection, /loaderVersionBridgeVerdict = cmp > 0 and "newer" or \(cmp < 0 and "older" or "equal"\)/);
});

test("github check: token-free fetch, anchor parse, dedupe guards, exact announce text", () => {
  assert.ok(githubSection.includes("https://raw.githubusercontent.com/Code-Leafy/Roblox-MCP/main/roblox/loader.lua"));
  assert.match(githubSection, /GAME:HttpGet\(url\)/);
  assert.match(githubSection, /resolveHttpFn\(\)/);
  assert.match(githubSection, /Headers = \{ Accept = "text\/plain" \}/);
  // SECURITY PIN: the token-injecting bridge helper is never used here.
  assert.doesNotMatch(githubSection, /httpRequest\(/, "GitHub check must never route through the token-injecting helper");
  assert.match(githubSection, /string\.match\(body, 'local LOADER_VERSION\%s\*=\%s\*"\(\[\^"\]\+\)"\%s\*\%-\%-\%s\*ROBLOX_MCP_LOADER_VERSION'\)/);
  assert.match(githubSection, /compareLoaderVersions\(gh, LOADER_VERSION\)/);
  // Dedupe: stands down when already announced or when the bridge said newer.
  const firstGuard: number = githubSection.indexOf("STATE.loaderVersionAnnounced");
  const fetchIdx: number = githubSection.indexOf("GAME:HttpGet(url)");
  assert.ok(firstGuard >= 0 && firstGuard < fetchIdx, "announced guard before any fetch");
  assert.match(githubSection, /loaderVersionBridgeVerdict == "newer"/);
  assert.match(githubSection, /available on GitHub \(you: /);
  assert.match(githubSection, /Update: git pull, npm run build, restart the server \(START\.bat\), then re-paste the bootstrapper one-liner\./);
  assert.match(githubSection, /Releases: https:\/\/github\.com\/Code-Leafy\/Roblox-MCP\/releases/);
});

test("prior surfaces intact: protocol warn, self-update gate, banner, spawn order", () => {
  assert.match(pollSection, /protocol version mismatch: loader PROTOCOL_VERSION=/);
  assert.match(pollSection, /local bridgeNewer = srvNum ~= nil and loaderNum ~= nil and srvNum > loaderNum/);
  assert.match(pollSection, /httpRequest\("GET", BRIDGE_BASE \.\. "\/loader\.lua", nil, nil\)/);
  assert.ok(bootstrapIdx > 0, "bootstrap present");
  const boot = src.slice(bootstrapIdx);
  assert.match(boot, /===== MCP LIVE =====/);
  const pollSpawn: number = boot.indexOf("spawnThread(pollLoop)");
  const ghSpawn: number = boot.indexOf("spawnThread(checkGithubLoaderVersion)");
  assert.ok(pollSpawn >= 0 && ghSpawn > pollSpawn, "GitHub check spawned after pollLoop spawn");
  assert.match(boot, /pcall\(function\(\) spawnThread\(checkGithubLoaderVersion\) end\)/);
});
