// Dependency-free static checks over roblox/loader.lua (the loader is Luau and
// is never compiled by tsc; these assertions pin the bridge contract text).
// Run: node --experimental-strip-types --test test/loader-static.test.ts
// Erasable TS only (type annotations / `as`) so Node's strip-types runs it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root: string = resolve(import.meta.dirname, "..");
const loaderPath: string = resolve(root, "roblox", "loader.lua");
const src: string = readFileSync(loaderPath, "utf8");

function indexOfAfter(needle: string, from: number): number {
  return src.indexOf(needle, from);
}

function section(startNeedle: string, endNeedle: string): string {
  const a: number = src.indexOf(startNeedle);
  assert.ok(a >= 0, `section start present: ${startNeedle}`);
  const b: number = src.indexOf(endNeedle, a + startNeedle.length);
  assert.ok(b > a, `section end present: ${endNeedle}`);
  return src.slice(a, b);
}

const JOB_KINDS: string[] = [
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

test("loader static: reload takeover deactivates the previous STATE near the guard", () => {
  const guardIdx: number = src.indexOf("existingGuard()");
  assert.ok(guardIdx >= 0, "existingGuard() lookup present");
  const deactivateIdx: number = indexOfAfter("existing.active = false", guardIdx);
  assert.ok(deactivateIdx > guardIdx, "existing.active = false follows the existingGuard() call");
  const pollRunningIdx: number = indexOfAfter("existing.pollRunning = false", guardIdx);
  assert.ok(pollRunningIdx > guardIdx, "existing.pollRunning = false follows the existingGuard() call");
  const stateIdx: number = src.indexOf("local STATE = {");
  assert.ok(stateIdx > deactivateIdx, "deactivation happens before the new STATE is created");
  // The old early return must be gone from executable code (comment may mention it).
  assert.ok(!/return\s+existing\b/.test(src), "no early `return existing` guard remains");
  assert.ok(!/if\s+type\(existing\)\s*==\s*"table"\s+and\s+existing\.active\s+then/.test(src), "old active-only guard removed");
  // Old wrappers are unwound using the refs the previous STATE stored.
  assert.match(src, /safeIndex\(PREV_STATE,\s*"originalPrint"\)/);
  assert.match(src, /safeIndex\(PREV_STATE,\s*"originalWarn"\)/);
  assert.match(src, /safeIndex\(PREV_STATE,\s*"printOverride"\)/);
  assert.match(src, /safeIndex\(PREV_STATE,\s*"warnOverride"\)/);
});

test("loader static: deactivated instances early-return in appendConsole/postLogEntry/pollLoop", () => {
  assert.match(src, /if STATE\.active == false then return nil end/);
  assert.match(src, /while STATE\.active do/);
  const postIdx: number = src.indexOf("postLogEntry = function(entry)");
  assert.ok(postIdx >= 0, "postLogEntry assignment present");
  const postBlock: string = src.slice(postIdx, postIdx + 700);
  assert.match(postBlock, /if STATE\.active == false then return end/);
});

test("loader static: shutdown job kind stops the loop and restores wrappers", () => {
  const m = /HANDLERS\.shutdown\s*=\s*function\s*\(/.exec(src);
  assert.ok(m, "HANDLERS.shutdown handler registered");
  const start: number = m.index;
  const block: string = src.slice(start, start + 3000);
  assert.match(block, /STATE\.active\s*=\s*false/);
  // A-C1/B7: shutdown clears pollRunning (loop exit clears it too, below).
  assert.match(block, /STATE\.pollRunning\s*=\s*false/);
  assert.match(block, /restoreConsoleIfOurs\(\)/);
  assert.match(block, /shutdown\s*=\s*true/);
  assert.match(block, /hooksRestored/);
  assert.match(block, /polyfillsRestored\s*=\s*false/);
  const pollLoop: string = section("local function pollLoop()", "discardQueuedJobs(\"poll loop stopped\")");
  assert.match(pollLoop, /STATE\.pollRunning\s*=\s*false/);
  // dispatchJob must POST /result after running the handler so shutdown resolves.
  const dispatchIdx: number = src.indexOf("local function dispatchJob(");
  const resultPostIdx: number = src.indexOf('httpPostJson, "/result"');
  assert.ok(dispatchIdx >= 0 && resultPostIdx > dispatchIdx, "dispatchJob posts /result after handler dispatch");
  // restoreConsoleIfOurs only resets globals that still equal our wrappers.
  assert.match(src, /local function restoreConsoleIfOurs\(\)/);
  assert.match(src, /if cur == wrapper then/);
});

test("loader static: CLIENT_KEY computed once from identifyexecutor with urlEncode", () => {
  assert.match(src, /local CLIENT_KEY\s*=\s*"unknown"/);
  assert.match(src, /resolveName\("identifyexecutor"\)/);
  assert.match(src, /pcall\(idFn\)/);
  assert.match(src, /local function urlEncode\(s\)/);
  assert.match(src, /UrlEncode\(s\)/);
  assert.ok(src.includes("[^A-Za-z0-9%-_%.]"), "manual percent-encode charset present");
});

test("loader static: client_key on poll URL, log body, capabilities query + body", () => {
  assert.match(src, /"\/poll\?client_key="\s*\.\.\s*CLIENT_KEY_ENC/);
  assert.match(src, /httpRequest,\s*"GET",\s*POLL_URL/);
  const postIdx: number = src.indexOf("postLogEntry = function(entry)");
  const postBlock: string = src.slice(postIdx, postIdx + 700);
  assert.match(postBlock, /httpPostJson,\s*"\/log",\s*\{/);
  assert.match(postBlock, /client_key\s*=\s*CLIENT_KEY/);
  assert.match(src, /"\/capabilities\?client_key="\s*\.\.\s*CLIENT_KEY_ENC/);
  assert.match(src, /report\.client_key\s*=\s*CLIENT_KEY/);
  // Bootstrap error log body carries client_key too.
  assert.match(src, /httpPostJson\("\/log",\s*\{[^}]*client_key\s*=\s*CLIENT_KEY/);
});

test("loader static: empty Headers table is never sent (Solara JSON guard)", () => {
  assert.match(src, /if next\(headers\) ~= nil then opts\.Headers = headers end/);
});

test("loader static: all 19 job kinds plus shutdown are registered", () => {
  assert.equal(JOB_KINDS.length, 19);
  for (const kind of JOB_KINDS) {
    const re = new RegExp("HANDLERS\\." + kind + "\\s*=");
    assert.match(src, re, `HANDLERS.${kind} registered`);
  }
  assert.match(src, /HANDLERS\.shutdown\s*=/);
  assert.match(src, /HANDLERS\.instance_tree\s*=\s*jobInstanceTree/);
});

test("loader static: pollLoop abandons wedged HTTP fetches instead of dying inline", () => {
  const m = /local function pollLoop\(\)/.exec(src);
  assert.ok(m, "pollLoop exists");
  const block: string = src.slice(m.index, m.index + 2800);
  // Fetch runs on a spawned thread feeding a completion box...
  assert.match(block, /spawnThread\(function\(\)/);
  assert.match(block, /pcall\(httpRequest,\s*"GET",\s*POLL_URL/);
  assert.match(block, /box\.done = true/);
  // ...awaited with a bounded abandon window (bridge holds polls ~10s)...
  assert.match(block, /waited < 15/);
  assert.match(block, /abandoned after 15s/);
  // ...and the old inline fetch is gone from the loop head.
  assert.doesNotMatch(block.slice(0, 900), /local okResp, respOrErr = pcall\(httpRequest/);
});

test("loader static: BRIDGE_TOKEN placeholder substituted only in served copy; header sent when present", () => {
  assert.match(src, /local BRIDGE_TOKEN = "__ROBLOX_MCP_BRIDGE_TOKEN__"/);
  // Guard placeholder is built by concatenation (never the literal text), so
  // the bridge's served-copy substitution cannot rewrite the comparison and
  // nil out a valid substituted token (live 401 bug regression pin).
  assert.match(src, /local BRIDGE_TOKEN_PLACEHOLDER = "__ROBLOX_MCP_BRIDGE_" \.\. "TOKEN__"/);
  assert.match(src, /if BRIDGE_TOKEN == BRIDGE_TOKEN_PLACEHOLDER then\s*\n\s*BRIDGE_TOKEN = nil/);
  assert.doesNotMatch(src, /if BRIDGE_TOKEN == "__ROBLOX_MCP_BRIDGE_TOKEN__" then/);
  // Raw pasted loader fails closed: placeholder -> nil -> no token header.
  const httpStart: number = src.indexOf("local function httpRequest(");
  const httpSection: string = src.slice(httpStart, src.indexOf("local function httpPostJson(", httpStart));
  assert.match(httpSection, /if type\(BRIDGE_TOKEN\) == "string" and BRIDGE_TOKEN ~= "" then\s*\n\s*headers\["x-roblox-mcp-token"\] = BRIDGE_TOKEN/);
  assert.match(httpSection, /headers\["X-Roblox-Mcp-Protocol"\] = PROTOCOL_VERSION/);
});

test("loader static: pollLoop reconnect = capped backoff+jitter, capabilities re-POST, one-time 401 re-fetch hint", () => {
  const poll: string = section("local function pollLoop()", "-- Fetch + run the pure-Luau polyfill");
  assert.match(poll, /local pollFailures = 0/);
  assert.match(poll, /local function pollBackoffWait\(\)/);
  assert.match(poll, /2 \^ pollFailures/);
  assert.match(poll, /if exp > 30 then exp = 30 end/);
  assert.match(poll, /math\.random\(\)/);
  assert.match(poll, /waitSeconds\(math\.min\(30, exp \+ jitter\)\)/);
  // Reconnect: first success after a failure stretch re-POSTs capabilities.
  assert.match(poll, /if needsRecap then\s*\n\s*needsRecap = false\s*\n\s*pcall\(scanAndPost\)/);
  assert.match(poll, /resp\.Status == 200 or resp\.Status == 204/);
  // 401: hint logged once.
  assert.match(poll, /resp\.Status == 401/);
  assert.match(poll, /local auth401Logged = false/);
  assert.match(poll, /if not auth401Logged then/);
  assert.match(poll, /re-fetch the loader from/);
  assert.match(poll, /"\/loader\.lua \(GET \/loader\.lua\) and execute the served copy/);
});

test("loader static: key taps try numeric VK forms (Frost rejects string/EnumItem key args)", () => {
  assert.match(src, /local VK_BY_KEYCODE_NAME = \{/);
  assert.match(src, /Tab = 9/);
  assert.match(src, /local function vkCodeForCandidate\(c\)/);
  const m = /local function tapKeyWithExecutor\(keyCandidates\)([\s\S]*?)\nend/.exec(src);
  assert.ok(m, "tapKeyWithExecutor present");
  assert.match(m[1], /vkCodeForCandidate\(keyCandidates\[i\]\)/);
  assert.match(m[1], /expanded\[#expanded \+ 1\] = vk/);
});

test("loader static: teleport queue shadow wraps queue_on_teleport and read falls back to it", () => {
  assert.match(src, /__ROBLOX_MCP_TPQUEUE_SHADOW__/);
  assert.match(src, /local function installTeleportQueueShadow\(\)/);
  assert.match(src, /pcall\(installTeleportQueueShadow\)/);
  const m = /HANDLERS\.teleport_queue_read = function\(payload\)([\s\S]*?)\nend/.exec(src);
  assert.ok(m, "teleport_queue_read present");
  assert.match(m[1], /round2OptionalFn\("getteleportqueue"\)/);
  assert.match(m[1], /source = "shadow"/);
  const c = /HANDLERS\.teleport_queue_clear = function\(payload\)([\s\S]*?)\nend/.exec(src);
  assert.ok(c, "teleport_queue_clear present");
  assert.match(c[1], /shadowCleared/);
});

test("loader static: remote_list includes UnreliableRemoteEvent alongside RemoteEvent/RemoteFunction", () => {
  const m = /HANDLERS\.remote_list\s*=\s*function\s*\(/.exec(src);
  assert.ok(m, "HANDLERS.remote_list registered");
  const block: string = src.slice(m.index, m.index + 3000);
  assert.match(block, /"RemoteEvent"/);
  assert.match(block, /"UnreliableRemoteEvent"/);
  assert.match(block, /"RemoteFunction"/);
  // Limit/cap semantics preserved; totals always counted (never silent truncation).
  assert.match(block, /numField\(payload,\s*"limit",\s*100000\)/);
  assert.match(block, /total = total \+ 1/);
  assert.match(block, /truncated = total > #out/);
});

test("bootstrapper: fetches the bridge-served loader with no secret in the repo copy", () => {
  const boot: string = readFileSync(resolve(root, "roblox", "bootstrapper.lua"), "utf8");
  assert.ok(boot.includes('"/loader.lua"'), "targets the local bridge loader endpoint");
  assert.ok(boot.includes("loadstring"), "loadstrings the served copy");
  assert.ok(boot.includes("could not fetch"), "failure guidance explains the server must be running");
  assert.ok(!boot.includes("__ROBLOX_MCP_BRIDGE_TOKEN__"), "no token placeholder or secret in the bootstrapper");
  assert.ok(boot.includes("QUICKSTART"), "compact quickstart present for code-only readers");
});

test("loader static: instance_search scan is capped and surfaces scanTruncated (A-L5)", () => {
  const search: string = section("HANDLERS.instance_search = function", "local EXPLORER_MAX_PROPS = 200");
  assert.match(search, /local scanCap = 200000/);
  assert.match(search, /scanLimit = math\.min\(#descs, scanCap\)/);
  assert.match(search, /for i = 1, scanLimit do/);
  assert.match(search, /scanTruncated = #descs > scanCap/);
});

test("loader static: teleport_queue_clear never claims known-cleared without a native clear (A-P4/B1)", () => {
  const c = /HANDLERS\.teleport_queue_clear = function\(payload\)([\s\S]*?)\nend/.exec(src);
  assert.ok(c, "teleport_queue_clear present");
  assert.match(c[1], /clearedKnown = nativeCleared/);
  assert.match(c[1], /source = nativeCleared and "native" or "shadow"/);
  assert.match(c[1], /only the loader-startup mirror was cleared/);
});
