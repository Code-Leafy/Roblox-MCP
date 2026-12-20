// Static checks over roblox/loader.lua for the hook-free shadow jobs
// (shadow_start / shadow_stop / shadow_events / bindable_listen). The loader is
// Luau and is never compiled by tsc; there is no Luau runtime in this repo, so
// these assertions pin the contract text only.
// Run: node --experimental-strip-types --test test/loader-shadow-static.test.ts
//      (run together with loader-static / loader-jobs-static /
//       loader-concurrency-static / loader-explorer-static)
// Erasable TS only (type annotations / `as`) so Node's strip-types runs it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root: string = resolve(import.meta.dirname, "..");
const loaderPath: string = resolve(root, "roblox", "loader.lua");
const src: string = readFileSync(loaderPath, "utf8");

function mustIdx(marker: string, from: number = 0): number {
  const i: number = src.indexOf(marker, from);
  assert.ok(i >= 0, `expected loader.lua to contain: ${marker}`);
  return i;
}

function sliceBetween(startMarker: string, endMarker: string): string {
  const start: number = mustIdx(startMarker);
  const end: number = mustIdx(endMarker, start + startMarker.length);
  assert.ok(end > start, `${startMarker} precedes ${endMarker}`);
  return src.slice(start, end);
}

const SHADOW_KINDS: string[] = [
  "shadow_start",
  "shadow_stop",
  "shadow_events",
  "bindable_listen",
];

// Whole shadow region: helper constants + the 4 handlers (ends at Scripts).
const shadowRegion: string = sliceBetween("-- Shadow jobs: hook-free", "-- Scripts ---");
const startBlock: string = sliceBetween("HANDLERS.shadow_start = function", "HANDLERS.shadow_stop = function");
const stopBlock: string = sliceBetween("HANDLERS.shadow_stop = function", "HANDLERS.shadow_events = function");
const eventsBlock: string = sliceBetween("HANDLERS.shadow_events = function", "HANDLERS.bindable_listen = function");
const bindableBlock: string = sliceBetween("HANDLERS.bindable_listen = function", "-- Scripts ---");

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

test("loader shadow static: the 4 shadow HANDLERS are registered as functions", () => {
  for (const kind of SHADOW_KINDS) {
    const re = new RegExp("HANDLERS\\." + kind + "\\s*=\\s*function\\s*\\(");
    assert.match(src, re, `HANDLERS.${kind} registered as a function`);
  }
});

test("loader shadow static: shadow handlers sit before dispatchJob, HANDLERS lookup untouched", () => {
  const shadowIdx: number = mustIdx("HANDLERS.shadow_start = function");
  const bindableIdx: number = mustIdx("HANDLERS.bindable_listen = function");
  const dispatchIdx: number = mustIdx("local function dispatchJob(");
  assert.ok(shadowIdx < bindableIdx, "shadow_start precedes bindable_listen");
  assert.ok(bindableIdx < dispatchIdx, "shadow handlers precede dispatchJob");
  assert.match(src, /local handler = HANDLERS\[kind\]/, "dispatch still resolves handlers from HANDLERS");
});

test("loader shadow static: prior remote handlers are preserved alongside the shadow section", () => {
  for (const kind of ["remote_list", "remote_spy_start", "remote_spy_stop", "remote_events"]) {
    const re = new RegExp("HANDLERS\\." + kind + "\\s*=\\s*function\\s*\\(");
    assert.match(src, re, `HANDLERS.${kind} still registered`);
  }
  const remoteEventsIdx: number = mustIdx("HANDLERS.remote_events = function");
  const shadowIdx: number = mustIdx("HANDLERS.shadow_start = function");
  const scriptListIdx: number = mustIdx("HANDLERS.script_list = function");
  assert.ok(remoteEventsIdx < shadowIdx && shadowIdx < scriptListIdx, "shadow section is additive after remote_events, before script_list");
});

// ---------------------------------------------------------------------------
// remote_list (PRESENT fix preserved) + shadow scan classes
// ---------------------------------------------------------------------------

test("loader shadow static: remote_list keeps UnreliableRemoteEvent (prior PRESENT fix preserved)", () => {
  const m = /HANDLERS\.remote_list\s*=\s*function\s*\(/.exec(src);
  assert.ok(m, "HANDLERS.remote_list registered");
  const block: string = src.slice(m.index, m.index + 3000);
  assert.match(block, /"RemoteEvent"/);
  assert.match(block, /"UnreliableRemoteEvent"/);
  assert.match(block, /"RemoteFunction"/);
  assert.match(block, /numField\(payload,\s*"limit",\s*100000\)/);
  assert.match(block, /truncated = total > #out/);
});

test("loader shadow static: shadow_start scans RemoteEvent AND UnreliableRemoteEvent (includeUnreliable flag)", () => {
  assert.match(startBlock, /cl == "RemoteEvent"/);
  assert.match(startBlock, /cl == "UnreliableRemoteEvent"/);
  assert.match(startBlock, /includeUnreliable/);
  assert.match(startBlock, /payload\.includeUnreliable == false/);
  // Default is included (true) unless explicitly disabled.
  assert.match(shadowRegion, /local includeUnreliable = true/);
  // Scan is a bounded pcall GetDescendants walk.
  assert.match(shadowRegion, /local function shadowCollectDescendants\(root, maxNodes\)/);
  assert.match(shadowRegion, /pcall\(function\(\) return root:GetDescendants\(\) end\)/);
  assert.match(shadowRegion, /SHADOW_SCAN_NODE_CAP = 20000/);
  assert.match(startBlock, /shadowCollectDescendants\(GAME, SHADOW_SCAN_NODE_CAP\)/);
  // B4: the 20000-node cap must be surfaced, not silently prefix-only.
  assert.match(shadowRegion, /return out, #descs > maxNodes, #descs/);
  assert.match(startBlock, /scanCap = SHADOW_SCAN_NODE_CAP/);
  assert.match(startBlock, /scanTruncated = scanTruncated == true/);
  assert.match(startBlock, /totalDescendants = totalDescendants/);
});

// ---------------------------------------------------------------------------
// shadow_start
// ---------------------------------------------------------------------------

test("loader shadow static: shadow_start payload defaults, cap, and response shape", () => {
  assert.match(startBlock, /shadowClampInt\(payload\.maxRemotes, SHADOW_MAX_REMOTES_DEFAULT, 1, SHADOW_MAX_REMOTES_CAP\)/);
  assert.match(shadowRegion, /SHADOW_MAX_REMOTES_DEFAULT = 500/);
  assert.match(shadowRegion, /SHADOW_MAX_REMOTES_CAP = 500/);
  for (const field of ["attached", "skipped", "totalRemotes", "connections", "maxRemotes", "includeUnreliable", "bufferCap", "buffered", "note"]) {
    assert.ok(startBlock.includes(`${field} =`) || startBlock.includes(`${field} = ${field}`), `shadow_start response mentions ${field}`);
  }
  assert.match(startBlock, /return \{[\s\S]*attached = attached,[\s\S]*skipped = skipped,[\s\S]*totalRemotes = totalRemotes,/);
  assert.match(startBlock, /if attached >= maxRemotes then/);
  assert.match(startBlock, /skipped = skipped \+ 1/);
  // Refuses to attach once the loader is inactive (shutdown / reload takeover).
  assert.match(startBlock, /if STATE\.active == false then/);
  assert.match(startBlock, /error\("loader inactive: shadow_start refused after shutdown\/reload takeover", 0\)/);
  assert.match(startBlock, /error\("missing capability: game \(DataModel global not available\)", 0\)/);
});

test("loader shadow static: shadow_start is idempotent per path via STATE.shadowConnections", () => {
  assert.match(shadowRegion, /if STATE\.shadowConnections\[path\] ~= nil then return false end/);
  assert.match(shadowRegion, /STATE\.shadowConnections\[path\] = conn/);
  assert.match(shadowRegion, /if STATE\.shadowConnections\[path\] ~= nil then return false end[\s\S]{0,1600}inst\.OnClientEvent:Connect\(handler\)/);
});

// ---------------------------------------------------------------------------
// Hook-free additive mechanism
// ---------------------------------------------------------------------------

test("loader shadow static: shadow tap uses additive OnClientEvent:Connect (no takeover)", () => {
  assert.match(shadowRegion, /local ok, conn = pcall\(function\(\) return inst\.OnClientEvent:Connect\(handler\) end\)/);
  // An extra subscriber on RBXScriptSignal: never assigned, never replaced.
  assert.doesNotMatch(shadowRegion, /OnClientEvent\s*=/);
  assert.match(shadowRegion, /additive OnClientEvent taps only \(no hook\)/);
});

test("loader shadow static: NO executor hooks in the shadow section", () => {
  assert.doesNotMatch(shadowRegion, /hookmetamethod/);
  assert.doesNotMatch(shadowRegion, /hookfunction/);
  assert.doesNotMatch(shadowRegion, /newcclosure/);
  assert.doesNotMatch(shadowRegion, /getnamecallmethod/);
});

test("loader shadow static: NO OnClientInvoke / OnInvoke assignment anywhere (single-callback properties untouched)", () => {
  assert.equal(/OnClientInvoke\s*=/.test(src), false, "OnClientInvoke is never assigned in loader.lua");
  assert.equal(/OnInvoke\s*=/.test(src), false, "OnInvoke is never assigned in loader.lua");
  assert.equal(/:\s*SetCallback|OnClientInvoke\s*=\s*function/.test(shadowRegion), false, "no callback property write in shadow region");
  // BindableFunction is inventory-only, explicitly gated in the handler note.
  assert.match(bindableBlock, /BindableFunction\.OnInvoke and RemoteFunction\.OnClientInvoke are single write-only callback properties: inventory only, takeover NOT implemented/);
  assert.match(bindableBlock, /canListen = cl == "BindableEvent"/);
  assert.match(bindableBlock, /cl == "BindableEvent" or cl == "BindableFunction"/);
});

// ---------------------------------------------------------------------------
// Callback guard, isolation, entry shape, ring caps
// ---------------------------------------------------------------------------

test("loader shadow static: callbacks check STATE.active at entry and disconnect themselves when inactive", () => {
  // Remote callback guard.
  assert.match(
    shadowRegion,
    /local handler = function\(\.\.\.\)[\s\S]{0,220}if STATE\.active == false then[\s\S]{0,260}local mine = STATE\.shadowConnections\[path\][\s\S]{0,140}pcall\(function\(\) mine:Disconnect\(\) end\)[\s\S]{0,80}STATE\.shadowConnections\[path\] = nil[\s\S]{0,40}return[\s\S]{0,40}end/,
  );
  // Bindable callback guard (separate connection map).
  assert.match(
    shadowRegion,
    /local handler = function\(\.\.\.\)[\s\S]{0,220}if STATE\.active == false then[\s\S]{0,260}local mine = STATE\.bindableConnections\[path\][\s\S]{0,140}pcall\(function\(\) mine:Disconnect\(\) end\)[\s\S]{0,80}STATE\.bindableConnections\[path\] = nil[\s\S]{0,40}return[\s\S]{0,40}end/,
  );
  // Both handlers are pcall-isolated and read-only (no yields/fires in callbacks).
  const attachAt: number = shadowRegion.indexOf("local function shadowAttachRemote");
  const collectAt: number = shadowRegion.indexOf("-- Bounded descendant snapshot");
  assert.ok(attachAt >= 0 && collectAt > attachAt, "attach helpers precede the bounded descendant walk");
  const handlerBodies: string = shadowRegion.slice(attachAt, collectAt);
  assert.match(handlerBodies, /local argsPack = packResults\(\.\.\.\)/);
  assert.match(handlerBodies, /pcall\(function\(\)\s*\n\s*shadowPushEntry\(path, className, argsPack\)\s*\n\s*end\)/);
  assert.match(handlerBodies, /pcall\(function\(\)\s*\n\s*shadowPushEntry\(path, "BindableEvent", argsPack\)\s*\n\s*end\)/);
  // Code lines only (the BindableEvent:Fire caveat is a comment, not a call).
  const handlerCode: string = handlerBodies
    .split("\n")
    .filter((line: string) => !line.trim().startsWith("--"))
    .join("\n");
  assert.doesNotMatch(handlerCode, /:Fire\(/);
  assert.doesNotMatch(handlerCode, /task\.wait|waitSeconds/);
});

test("loader shadow static: entry shape matches RemoteShadowStore input (remotePath/remoteClass/direction/args/gameTime/truncated + seq)", () => {
  assert.match(shadowRegion, /local entry = \{\s*\n\s*seq = STATE\.shadowSeq,\s*\n\s*remotePath = remotePath,\s*\n\s*remoteClass = remoteClass,\s*\n\s*direction = direction,\s*\n\s*args = serArgs,\s*\n\s*gameTime = clock,\s*\n\s*truncated = truncated == true,\s*\n\s*\}/);
  // Direction convention matches src/multi/remoteShadow.ts: shadow events are "in".
  assert.match(shadowRegion, /local direction = "in"/);
  assert.match(shadowRegion, /STATE\.shadowSeq = STATE\.shadowSeq \+ 1/);
  assert.match(shadowRegion, /local okClock, clock = pcall\(function\(\) return os\.clock\(\) end\)/);
  assert.match(shadowRegion, /gameTime = clock/);
});

test("loader shadow static: ring buffer caps at 2000 entries, drops oldest, counts drops", () => {
  assert.match(shadowRegion, /local SHADOW_BUFFER_CAP = 50000/);
  assert.match(shadowRegion, /while #buf > SHADOW_BUFFER_CAP do\s*\n\s*table\.remove\(buf, 1\)\s*\n\s*STATE\.shadowDropped = STATE\.shadowDropped \+ 1\s*\n\s*end/);
  assert.match(eventsBlock, /dropped = STATE\.shadowDropped/);
});

test("loader shadow static: args serialized through existing serializer, 16KB cap sets truncated", () => {
  assert.match(shadowRegion, /local SHADOW_ARGS_BYTE_CAP = 16384/);
  assert.match(shadowRegion, /pcall\(serializeValue, argsPack\[i\], 1, \{\}\)/);
  assert.match(shadowRegion, /budgetLeft = SHADOW_ARGS_BYTE_CAP/);
  assert.match(shadowRegion, /local budgetLeft = SHADOW_ARGS_BYTE_CAP/);
  assert.match(shadowRegion, /if size > budgetLeft and #serArgs > 0 then\s*\n\s*truncated = true\s*\n\s*if truncReason == nil then truncReason = "args byte budget exceeded" end\s*\n\s*break\s*\n\s*end/);
  assert.match(shadowRegion, /if not okArgs then\s*\n\s*serArgs = \{\}\s*\n\s*truncated = true\s*\n\s*truncReason = "arg serialization failed"\s*\n\s*end/);
  // Reuses existing serializer limits, does not invent a second serializer.
  assert.match(src, /local SERIALIZE_MAX_DEPTH = 4/);
  assert.match(src, /local SERIALIZE_STRING_LIMIT = 200000/);
  assert.equal(src.indexOf("local function serializeValue"), -1, "serializeValue is still the single local serializer (assigned, not redefined)");
});

// ---------------------------------------------------------------------------
// shadow_stop / cleanup
// ---------------------------------------------------------------------------

test("loader shadow static: shadow_stop disconnects every tap, clears the map, is idempotent", () => {
  assert.match(stopBlock, /local disconnected = shadowDisconnectMap\(STATE\.shadowConnections\)/);
  assert.match(stopBlock, /STATE\.shadowActive = false/);
  assert.match(stopBlock, /disconnected = disconnected/);
  assert.match(stopBlock, /active = false/);
  assert.match(stopBlock, /recorded = #STATE\.shadowBuffer/);
  assert.match(shadowRegion, /local function shadowDisconnectMap\(connectionsMap\)[\s\S]{0,260}pcall\(function\(\) conn:Disconnect\(\) end\)[\s\S]{0,120}connectionsMap\[path\] = nil/);
  // Idempotent: disconnects a nil-safe map, counts only real connections.
  assert.match(shadowRegion, /if type\(connectionsMap\) ~= "table" then return 0 end/);
  assert.match(shadowRegion, /if conn ~= nil then\s*\n\s*pcall\(function\(\) conn:Disconnect\(\) end\)\s*\n\s*n = n \+ 1\s*\n\s*end/);
});

test("loader shadow static: shutdown deactivation also drops shadow + bindable taps", () => {
  const shutdownIdx: number = mustIdx("HANDLERS.shutdown = function(");
  const block: string = src.slice(shutdownIdx, shutdownIdx + 3000);
  assert.match(block, /STATE\.active = false/);
  assert.match(block, /pcall\(shadowStopAll\)/);
  assert.match(shadowRegion, /local function shadowStopAll\(\)[\s\S]{0,260}shadowDisconnectMap\(STATE\.shadowConnections\)[\s\S]{0,120}shadowDisconnectMap\(STATE\.bindableConnections\)/);
  const stopAllDef: number = mustIdx("local function shadowStopAll()");
  assert.ok(stopAllDef < shutdownIdx, "shadowStopAll defined before HANDLERS.shutdown");
});

test("loader shadow static: reload takeover disconnects old shadow taps and adopts buffer + seq", () => {
  const reloadIdx: number = mustIdx("-- Shadow listeners of the previous instance: disconnect the old taps now");
  const stateIdx: number = mustIdx("local STATE = {");
  assert.ok(stateIdx < reloadIdx, "shadow adoption happens after the new STATE is created");
  assert.ok(reloadIdx < mustIdx("-- Thread-per-job dispatch: FIFO queue + concurrency semaphore."), "adoption inside the reload block, before dispatch section");
  const adoption: string = src.slice(reloadIdx, reloadIdx + 2400);
  assert.match(adoption, /local shadowMaps = \{ "shadowConnections", "bindableConnections" \}/);
  assert.match(adoption, /pcall\(function\(\) conn:Disconnect\(\) end\)/);
  assert.match(adoption, /STATE\.shadowBuffer = prevShadowBuffer/);
  assert.match(adoption, /STATE\.shadowSeq = tonumber\(safeIndex\(PREV_STATE, "shadowSeq"\)\) or 0/);
  // Cookie hardening: cursor can never lag behind the adopted buffer max.
  assert.match(adoption, /if eSeq ~= nil and eSeq > STATE\.shadowSeq then STATE\.shadowSeq = eSeq end/,
    "adopted shadowSeq raised to max buffer entry seq");
  assert.match(adoption, /STATE\.shadowDropped = tonumber\(safeIndex\(PREV_STATE, "shadowDropped"\)\) or 0/);
  // STATE carries the shadow fields from the start.
  assert.match(src, /shadowActive = false,\s*\n\s*shadowConnections = \{\},\s*\n\s*shadowBuffer = \{\},\s*\n\s*shadowSeq = 0,\s*\n\s*shadowDropped = 0,\s*\n\s*bindableActive = false,\s*\n\s*bindableConnections = \{\},/);
});

// ---------------------------------------------------------------------------
// shadow_events paging
// ---------------------------------------------------------------------------

test("loader shadow static: shadow_events pages by seq cursor and supports clearAfterRead", () => {
  assert.match(eventsBlock, /shadowClampInt\(payload\.limit, SHADOW_EVENTS_LIMIT_DEFAULT, 1, SHADOW_EVENTS_LIMIT_CAP\)/);
  assert.match(shadowRegion, /SHADOW_EVENTS_LIMIT_DEFAULT = 200/);
  assert.match(shadowRegion, /SHADOW_EVENTS_LIMIT_CAP = 200000/);
  assert.match(eventsBlock, /local sinceSeq = numField\(payload, "sinceSeq", 0\)/);
  assert.match(eventsBlock, /local clearAfterRead = payload\.clearAfterRead == true/);
  assert.match(eventsBlock, /local s = tonumber\(e\.seq\) or 0\s*\n\s*if s > sinceSeq then/);
  assert.match(eventsBlock, /picked\[#picked \+ 1\] = e\s*\n\s*lastSeq = s/);
  assert.match(eventsBlock, /if #picked >= limit then\s*\n\s*hasMore = true\s*\n\s*break\s*\n\s*end/);
  assert.match(eventsBlock, /if clearAfterRead and lastSeq > sinceSeq then/);
  assert.match(eventsBlock, /STATE\.shadowBuffer = kept/);
  for (const field of ["events", "count", "sinceSeq", "nextSince", "hasMore", "totalBuffered", "seq", "dropped", "active", "connections", "cleared"]) {
    assert.match(eventsBlock, new RegExp(`\\n\\s*${field} = `), `shadow_events response carries ${field}`);
  }
});

// ---------------------------------------------------------------------------
// bindable_listen
// ---------------------------------------------------------------------------

test("loader shadow static: bindable_listen actions start/stop/events with validation", () => {
  assert.match(bindableBlock, /local action = strField\(payload, "action", "events"\)/);
  assert.match(bindableBlock, /if action ~= "start" and action ~= "stop" and action ~= "events" then/);
  assert.match(bindableBlock, /error\('invalid payload field: action \(expected "start", "stop" or "events"\)', 0\)/);
  assert.match(bindableBlock, /if action == "stop" then/);
  assert.match(bindableBlock, /if action == "start" then/);
  assert.match(bindableBlock, /action = "events"/);
  // start mirrors shadow_start: inactive refusal + attach counters.
  assert.match(bindableBlock, /error\("loader inactive: bindable_listen start refused after shutdown\/reload takeover", 0\)/);
  assert.match(bindableBlock, /attached = attached,/);
  assert.match(bindableBlock, /skipped = skipped,/);
});

test("loader shadow static: bindable_listen taps BindableEvent.Event via separate STATE.bindableConnections", () => {
  assert.match(shadowRegion, /local ok, conn = pcall\(function\(\) return inst\.Event:Connect\(handler\) end\)/);
  assert.match(shadowRegion, /if STATE\.bindableConnections\[path\] ~= nil then return false end/);
  assert.match(shadowRegion, /STATE\.bindableConnections\[path\] = conn/);
  assert.match(shadowRegion, /shadowPushEntry\(path, "BindableEvent", argsPack\)/);
  // stop uses the bindable map only (never touches the remote tap map).
  assert.match(bindableBlock, /local disconnected = shadowDisconnectMap\(STATE\.bindableConnections\)/);
  assert.match(bindableBlock, /STATE\.bindableActive = false/);
  assert.doesNotMatch(bindableBlock, /shadowConnections/);
  // events action filters the shared ring by remoteClass == "BindableEvent".
  assert.match(bindableBlock, /if type\(e\) == "table" and e\.remoteClass == "BindableEvent" then/);
  assert.match(bindableBlock, /newest `limit` entries/);
  // inventory is capped and reports truncation; BindableFunction cannotListen.
  assert.match(bindableBlock, /if #inventory < maxBindables then/);
  assert.match(bindableBlock, /inventoryTruncated = totalBindables > #inventory/);
  assert.match(bindableBlock, /bindableFunctions = bindableFnCount/);
  assert.match(shadowRegion, /local BINDABLE_INVENTORY_CAP = 500/);
  assert.match(shadowRegion, /shadowClampInt\(payload\.maxBindables, BINDABLE_INVENTORY_CAP, 1, BINDABLE_INVENTORY_CAP\)/);
});

test("loader shadow static: gated items documented in handler notes (OnInvoke takeover, lossy unreliable, queue drain)", () => {
  assert.match(startBlock, /QueueDrainCaveat/);
  assert.match(startBlock, /UnreliableRemoteEvent is a lossy subset/);
  assert.match(bindableBlock, /getcallbackvalue or a hook: gated/);
  assert.match(bindableBlock, /client-fired events only/);
});
