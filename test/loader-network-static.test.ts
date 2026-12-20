// Static checks over roblox/loader.lua for network_list/network_fire (blanked
// Communication.Events resolution via the live Network module), registry_table
// handles, connections_of/upvalues helpers, the decompile guard, executor_execute
// log capture on every call, and script_list filters.
// The loader is Luau and is never compiled by tsc, so these assertions pin the
// contract text. Erasable TS only so Node's strip-types runs it.
// Run: node --experimental-strip-types --test test/loader-network-static.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root: string = resolve(import.meta.dirname, "..");
const src: string = readFileSync(resolve(root, "roblox", "loader.lua"), "utf8");

function mustIdx(marker: string, from: number = 0): number {
  const i: number = src.indexOf(marker, from);
  assert.ok(i >= 0, `expected loader.lua to contain: ${marker}`);
  return i;
}

function sliceBetween(fromMarker: string, toMarker: string): string {
  const start: number = mustIdx(fromMarker);
  const end: number = mustIdx(toMarker, start + fromMarker.length);
  assert.ok(end > start, `${fromMarker} precedes ${toMarker}`);
  return src.slice(start, end);
}

const lcBlock: string = sliceBetween("local LC = {}", "HANDLERS.remote_list = function");
const networkListBlock: string = sliceBetween("HANDLERS.remote_list = function", "HANDLERS.network_list");
const remoteFireBlock: string = sliceBetween("HANDLERS.remote_fire = function", "-- Remote spy");
const registryTableBlock: string = sliceBetween("HANDLERS.registry_table = function", "HANDLERS.connections_of = function");
const connectionsBlock: string = sliceBetween("HANDLERS.connections_of = function", "HANDLERS.upvalues = function");
const upvaluesBlock: string = sliceBetween("HANDLERS.upvalues = function", "HANDLERS.get_upvalues");
const decompileBlock: string = sliceBetween("HANDLERS.script_decompile = function", "HANDLERS.script_grep = function");
const scriptListBlock: string = sliceBetween("HANDLERS.script_list = function", "HANDLERS.script_search = function");
const executeBlock: string = sliceBetween("HANDLERS.execute = function", "HANDLERS.compile = function");
const dispatchBlock: string = sliceBetween("local function dispatchJob(ticket)", "runJobThread = function(ticket)");

// ---------------------------------------------------------------------------
// LC helpers: one top-level local, Network-module blanked-name resolution
// ---------------------------------------------------------------------------

test("loader network static: LC is the single new top-level local and resolves blanked names via the live Network module, not a registry index", () => {
  assert.match(lcBlock, /^local LC = \{\}/m);
  assert.equal((lcBlock.match(/^local /gm) ?? []).length, 1, "network helpers add exactly one top-level local (LC)");
  // Live Network ModuleScript found by name under the game, required at call time.
  assert.match(lcBlock, /instanceName\(descs\[i\]\) == "Network"/);
  assert.match(lcBlock, /"ModuleScript"/);
  assert.match(lcBlock, /pcall\(function\(\) return require\(mod\) end\)/);
  // Blanked Communication.Events children: empty instance name mapped from module keys.
  assert.match(lcBlock, /Communication/);
  assert.match(lcBlock, /blanked/);
  // Handler/upvalue walking: functions' upvalues are inspected for Instance values.
  assert.match(lcBlock, /LC\.upvaluesOf = function\(fn\)/);
  assert.match(lcBlock, /resolveName\("getupvalues"\)/);
  assert.match(lcBlock, /debug\.getupvalues/);
  assert.match(lcBlock, /local byInstance, byName = LC\.networkNameMap\(\)|LC\.networkNameMap = function/);
  // No hardcoded registry index anywhere in the resolution helper.
  assert.doesNotMatch(lcBlock, /reg\[\d+\]/, "no hardcoded registry index");
  assert.doesNotMatch(lcBlock, /getreg\(\)\[\d+\]/, "no getreg()[n] shortcut");
});

test("loader network static: registry scan fallback keys on FireServer presence, never an index", () => {
  assert.match(lcBlock, /LC\.registry = function\(\)/);
  assert.match(lcBlock, /resolveName\("getreg"\)/);
  assert.match(lcBlock, /rawget\(entry, "FireServer"\) ~= nil/);
});

// ---------------------------------------------------------------------------
// network_list / remote_list shape
// ---------------------------------------------------------------------------

test("loader network static: network_list is a distinct Network-module view with the same entry aliases + totalCount", () => {
  assert.match(src, /HANDLERS\.network_list = function\(payload\)/);
  assert.match(src, /view = "network-module"/);
  assert.match(src, /note = "Network-module endpoint view/);
  assert.match(networkListBlock, /local rp = instancePath\(descs\[i\]\)/);
  assert.match(networkListBlock, /remotePath = rp/);
  assert.match(networkListBlock, /class = cl/);
  assert.match(networkListBlock, /totalCount = total/);
  assert.match(networkListBlock, /blankedResolved/);
  // Logical (resolved) name wins over the blanked instance name.
  assert.match(networkListBlock, /local byInstance/);
  assert.match(networkListBlock, /byInstance\[descs\[i\]\]/);
});

// ---------------------------------------------------------------------------
// network_fire / remote_fire aliases
// ---------------------------------------------------------------------------

test("loader network static: network_fire wraps remote_fire and prefixes its own errors", () => {
  assert.match(src, /HANDLERS\.network_fire = function\(payload\)/);
  assert.match(src, /error\("network_fire: " \.\. msg, 0\)/);
  assert.match(remoteFireBlock, /local pathStr = payload\.path/);
  assert.match(remoteFireBlock, /pathStr = payload\.remotePath/);
  assert.match(remoteFireBlock, /pathStr = payload\.name/);
  assert.match(remoteFireBlock, /LC\.resolveRemoteInstance\(payload\)/);
  assert.match(lcBlock, /LC\.resolveRemoteInstance = function\(payload\)/);
  // Bare-name fallback scans descendants and the Network name map.
  assert.match(lcBlock, /byName\[raw\]/);
  // Result carries both path and remotePath/name for every alias caller.
  assert.match(remoteFireBlock, /remotePath = instancePath\(inst\)/);
  assert.match(remoteFireBlock, /name = instanceName\(inst\)/);
});

test("loader network static: resolveRemoteInstance never computes paths for every descendant (client-freeze regression)", () => {
  const resolveBlock: string = sliceBetween("LC.resolveRemoteInstance = function(payload)", "LC.isCharacterPath = function");
  // A full game path was already conclusively resolved by resolveInstancePath:
  // falling back to a whole-game descendant scan froze the client for ~48s.
  assert.match(resolveBlock, /string\.sub\(raw, 1, 5\) == "game\." then return nil/);
  // The suffix pass only computes instancePath for name-matched candidates and
  // caps the expensive work instead of calling instancePath on every descendant.
  assert.match(resolveBlock, /local lastSeg = string\.match\(raw/);
  assert.match(resolveBlock, /if instanceName\(d\) == lastSeg then/);
  assert.match(resolveBlock, /pathComputations = pathComputations \+ 1/);
  assert.match(resolveBlock, /pathComputations > 100 then break/);
  assert.doesNotMatch(resolveBlock, /for j = 1, #descs do\s*\n\s*local p = instancePath\(descs\[j\]\)/);
});

// ---------------------------------------------------------------------------
// registry_table
// ---------------------------------------------------------------------------

test("loader network static: registry_table resolves a registry_find index/key/handle to a stored safe handle", () => {
  assert.match(registryTableBlock, /LC\.findRegistryEntry\(payload\)/);
  assert.match(lcBlock, /LC\.findRegistryEntry = function\(payload\)/);
  assert.match(lcBlock, /STATE\.registryHandles/);
  assert.match(lcBlock, /handles\[payload\.handle\]/);
  assert.match(lcBlock, /rawget\(reg, idx\)/);
  assert.match(lcBlock, /"reg_" \.\. tostring\(STATE\.registryHandleSeq\)/);
  assert.match(registryTableBlock, /handle = handle/);
  assert.match(registryTableBlock, /alias = handle/);
  assert.match(registryTableBlock, /safeHandle = true/);
});

test("loader network static: registry_table serializes entries safely and only invokes on explicit request", () => {
  assert.match(registryTableBlock, /LC\.serializeGraph\(v, 0, \{\}\)/);
  assert.match(registryTableBlock, /totalKeys/);
  assert.match(registryTableBlock, /truncated = totalKeys > #keys/);
  assert.match(registryTableBlock, /payload\.invoke == true or payload\.action == "call"/);
  assert.match(registryTableBlock, /registry member not found/);
  assert.match(registryTableBlock, /result\.result = /);
  // Inspecting never calls: the invoke branch is gated before any pcall of the member.
  const invokeIdx: number = registryTableBlock.indexOf("payload.invoke == true");
  const callIdx: number = registryTableBlock.indexOf("pcall(function() return fn(unpackArgs");
  assert.ok(invokeIdx >= 0 && callIdx > invokeIdx, "member invocation is explicit-invoke gated");
});

// ---------------------------------------------------------------------------
// connections_of / upvalues
// ---------------------------------------------------------------------------

test("loader network static: connections_of uses getconnections on OnClientEvent/Event with a Connect-hook fallback tap", () => {
  assert.match(connectionsBlock, /resolveName\("getconnections"\)/);
  assert.match(connectionsBlock, /getsignalconnections/);
  assert.match(connectionsBlock, /"OnClientEvent"/);
  assert.match(connectionsBlock, /signal:Connect\(handler\)/);
  assert.match(connectionsBlock, /LC\.upvaluesOf\(fn\)/);
  assert.match(connectionsBlock, /totalCount/);
  assert.match(connectionsBlock, /truncated = totalCount > #connections/);
  assert.match(connectionsBlock, /remotePath = instancePath\(inst\)/);
});

test("loader network static: upvalues handler resolves functions via handle/path/name and serializes the upvalue graph", () => {
  assert.match(src, /HANDLERS\.get_upvalues = HANDLERS\.upvalues/);
  assert.match(upvaluesBlock, /payload\.handle/);
  assert.match(upvaluesBlock, /LC\.upvaluesOf\(fn\)/);
  assert.match(upvaluesBlock, /LC\.serializeGraph\(v, 0, \{\}\)/);
  assert.match(upvaluesBlock, /missing capability: getupvalues/);
  assert.match(lcBlock, /LC\.serializeGraph = function\(v, depth, seen\)/);
  assert.match(lcBlock, /cycle = true/);
  assert.match(lcBlock, /depth > 4/);
});

// ---------------------------------------------------------------------------
// decompile guard
// ---------------------------------------------------------------------------

test("loader network static: decompile guard never returns error text as source and falls back to bytecode/constants", () => {
  assert.match(decompileBlock, /looksLikeErrorText/);
  assert.match(decompileBlock, /failed to decompile/);
  assert.match(decompileBlock, /ok = false/);
  assert.match(decompileBlock, /errorCategory = "decompile_failed"/);
  assert.match(decompileBlock, /constantsFallback/);
  assert.match(decompileBlock, /debug\.getconstants/);
  assert.match(decompileBlock, /getscriptclosure/);
  // Error text is carried in error/note fields, never assigned to source.
  assert.doesNotMatch(decompileBlock, /source = decompileErr/);
  assert.doesNotMatch(decompileBlock, /source = tostringSafe\(src\)/);
  // Fallback result keeps paging fields for the bytecode chunk.
  assert.match(decompileBlock, /mode = "bytecode", fallback = true/);
  assert.match(decompileBlock, /mode = "fallback", fallback = true/);
});

test("loader network static: decompile resolution never substitutes a prefix-sibling or server Script (PizzaTool regression)", () => {
  // Exact paths resolve directly first; a server Script errors honestly
  // instead of falling through to name/substring matching.
  assert.match(decompileBlock, /local okDirect, directInst = pcall\(resolveInstancePath, target\)/);
  assert.match(decompileBlock, /if dcls == "Script" then/);
  assert.match(decompileBlock, /is a server Script; its source is not visible to the client/);
  assert.match(decompileBlock, /script not found on the client/);
  // Substring pass is segment-boundary guarded: "...PizzaTool" must not
  // match "...PizzaToolLocal" (the char after the match is a word char).
  assert.match(decompileBlock, /string\.match\(after, "\[%w_\]"\) == nil/);
  assert.doesNotMatch(decompileBlock, /ciContains\(e\.name, target\) or ciContains\(e\.path, target\)/);
});

// ---------------------------------------------------------------------------
// executor_execute logs on every call
// ---------------------------------------------------------------------------

test("loader network static: executor_execute aliases execute and returns logs on success AND error paths", () => {
  assert.match(src, /HANDLERS\.executor_execute = HANDLERS\.execute/);
  assert.match(executeBlock, /local logs = consoleSince\(startSeq\)/);
  assert.match(executeBlock, /return res\[2\], logs/);
  // Error path returns (error-table, logs) instead of throwing the logs away.
  assert.match(executeBlock, /__robloxMcpError = true/);
  assert.match(executeBlock, /logs = logs/);
  // Dispatcher converts the marker back to the wire {ok=false,error} shape.
  assert.match(dispatchBlock, /__robloxMcpError == true/);
  assert.match(dispatchBlock, /valueOrErr = valueOrErr\.error/);
});

// ---------------------------------------------------------------------------
// script_list filters
// ---------------------------------------------------------------------------

test("loader network static: script_list filters exclude/class/root/gameOnly with totalCount/truncated", () => {
  assert.match(scriptListBlock, /payload\.exclude/);
  assert.match(scriptListBlock, /payload\.className/);
  assert.match(scriptListBlock, /payload\.class/);
  assert.match(scriptListBlock, /payload\.root/);
  // A-F1: resolver+arg passed separately into pcall; the eager-evaluation
  // form pcall(resolveInstancePath(rootArg)) must not return.
  assert.match(scriptListBlock, /pcall\(resolveInstancePath, rootArg\)/);
  assert.doesNotMatch(scriptListBlock, /pcall\(resolveInstancePath\(/);
  assert.match(scriptListBlock, /gameOnly/);
  assert.match(scriptListBlock, /LC\.isCharacterPath/);
  assert.match(scriptListBlock, /totalCount = filteredTotal/);
  assert.match(scriptListBlock, /total = filteredTotal/);
  assert.match(scriptListBlock, /truncated = filteredTotal > #out/);
  assert.match(scriptListBlock, /scanned = #insts/);
});
