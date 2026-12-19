// Static audit regression checks for roblox/loader.lua (subtask D bughunt).
// The loader is Luau and is never compiled here, so these assertions pin the
// contract text for the eight audited bug classes:
//   1. status-pill orphan on reload takeover
//   2. shadow seq/buffer adoption after takeover
//   3. deserializeValue tag coverage + CFrame/Enum validation + arg-index errors
//   4. self-update one-shot flag ordering + case-insensitive protocol header
//   5. CLIENT_KEY seed entropy + #NNNN suffix consistency with bridge sanitize
//   6. telemetry fallback order (fps, ping/LocalPlayer, memory honesty)
//   7. ReflectionService GetPropertiesOfClass shape variance
//   8. Drawing props + instance property writes deserialize tagged values
// Run: node --experimental-strip-types --test test/loader-bughunt-static.test.ts
// Erasable TS only (type annotations / `as`) so Node's strip-types runs it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root: string = resolve(import.meta.dirname, "..");
const src: string = readFileSync(resolve(root, "roblox", "loader.lua"), "utf8");
const toolsSrc: string = readFileSync(resolve(root, "src", "tools.ts"), "utf8");
const bridgeSrc: string = readFileSync(resolve(root, "src", "bridge.ts"), "utf8");

function section(startNeedle: string, endNeedle: string): string {
  const a: number = src.indexOf(startNeedle);
  assert.ok(a >= 0, `section start present: ${startNeedle}`);
  const b: number = src.indexOf(endNeedle, a + startNeedle.length);
  assert.ok(b > a, `section end present after start: ${endNeedle}`);
  return src.slice(a, b);
}

function loaderDeserializeTags(): string[] {
  const m: RegExpExecArray | null = /local REMOTE_DESERIALIZE_TAGS = \{([^}]+)\}/.exec(src);
  assert.ok(m, "REMOTE_DESERIALIZE_TAGS present");
  return [...m![1].matchAll(/"([^"]+)"/g)].map((x: RegExpMatchArray) => x[1] as string);
}

// ---------------------------------------------------------------------------
// 1. Status pill orphan on takeover
// ---------------------------------------------------------------------------

test("bughunt 1: takeover destroys the previous loader's status pill ScreenGui (no orphan)", () => {
  const takeover: string = section("local PREV_STATE = nil", "-- Shared loader state");
  const activeIdx: number = takeover.indexOf("existing.active = false");
  const pillLookup: number = takeover.indexOf('local prevPill = safeIndex(existing, "statusPillGui")');
  const destroyIdx: number = takeover.indexOf("prevPill:Destroy()");
  const clearIdx: number = takeover.indexOf("existing.statusPillGui = nil");
  assert.ok(activeIdx >= 0, "previous STATE deactivated on takeover");
  assert.ok(pillLookup > activeIdx, "pill teardown happens inside the takeover block");
  assert.ok(destroyIdx > pillLookup, "old pill is Destroy()'d");
  assert.ok(clearIdx > destroyIdx, "old STATE slot cleared after Destroy");
  assert.match(takeover, /pcall\(function\(\)\s*\n\s*local prevPill = safeIndex\(existing, "statusPillGui"\)/, "teardown is pcall-guarded");
  assert.match(takeover, /if prevPill ~= nil then\s*\n\s*pcall\(function\(\) prevPill:Destroy\(\) end\)/, "nil-safe, pcall Destroy");
});

// ---------------------------------------------------------------------------
// 2. Shadow seq/buffer adoption after takeover
// ---------------------------------------------------------------------------

test("bughunt 2: shadow takeover adopts buffer + seq and recomputes seq from buffer max", () => {
  const adoption: string = section(
    "-- Shadow listeners of the previous instance: disconnect the old taps now",
    "local function setEnvKey",
  );
  assert.match(adoption, /local shadowMaps = \{ "shadowConnections", "bindableConnections" \}/);
  assert.match(adoption, /pcall\(function\(\) conn:Disconnect\(\) end\)/, "old taps disconnected");
  assert.match(adoption, /if type\(prevShadowBuffer\) == "table" then STATE\.shadowBuffer = prevShadowBuffer end/,
    "buffer adopted");
  assert.match(adoption, /STATE\.shadowSeq = tonumber\(safeIndex\(PREV_STATE, "shadowSeq"\)\) or 0/,
    "previous cursor adopted");
  // The audit bug: a stale/reset previous cursor must never leave adopted
  // entries with seq >= next seq. Recompute from the buffer max.
  const loopIdx: number = adoption.indexOf("for i = 1, #prevShadowBuffer do");
  const eSeqIdx: number = adoption.indexOf('local eSeq = type(e) == "table" and tonumber(e.seq) or nil');
  const maxIdx: number = adoption.indexOf("if eSeq ~= nil and eSeq > STATE.shadowSeq then STATE.shadowSeq = eSeq end");
  assert.ok(loopIdx > 0 && eSeqIdx > loopIdx && maxIdx > eSeqIdx, "seq recomputed from adopted buffer max");
  assert.match(adoption, /STATE\.shadowDropped = tonumber\(safeIndex\(PREV_STATE, "shadowDropped"\)\) or 0/);
  // Push increments BEFORE assigning, so adopted max seq yields strictly higher next seq.
  const pushStart: number = src.indexOf("local function shadowPushEntry");
  assert.ok(pushStart > 0);
  const push: string = src.slice(pushStart, pushStart + 1400);
  const incIdx: number = push.indexOf("STATE.shadowSeq = STATE.shadowSeq + 1");
  const useIdx: number = push.indexOf("seq = STATE.shadowSeq,");
  assert.ok(incIdx >= 0 && useIdx > incIdx, "entry seq is the incremented cursor");
});

// ---------------------------------------------------------------------------
// 3. deserializeValue tag coverage / CFrame / Enum / arg-index errors
// ---------------------------------------------------------------------------

test("bughunt 3: deserializeValue lists every wire tag and validates CFrame/Enum edges", () => {
  const listed: string[] = loaderDeserializeTags();
  assert.deepEqual(listed, [
    "Vector3", "Vector2", "CFrame", "Color3", "UDim2", "UDim", "Rect",
    "Enum", "EnumItem", "BrickColor", "Instance",
  ], "exact 11-tag contract");
  const deser: string = section("local deserializeValue", "local unpackArgs =");
  // CFrame: 12-number components path kept, malformed shapes error (no silent zero CFrame).
  assert.match(deser, /if type\(comps\) == "table" and #comps >= 12 then/);
  assert.match(deser, /if n == nil or n ~= n then\s*\n\s*error\("CFrame tag components\[" \.\. tostring\(i\) \.\. "\] is not a number", 0\)/);
  assert.match(deser, /elseif comps ~= nil then\s*\n\s*error\("CFrame tag components needs 12 numbers/);
  assert.match(deser, /if tonumber\(v\.x\) == nil or tonumber\(v\.y\) == nil or tonumber\(v\.z\) == nil then/);
  assert.match(deser, /error\("CFrame tag needs components\[12\] or numeric x,y,z", 0\)/);
  // Enum/EnumItem parses dotted names with or without the "Enum." prefix.
  const enumFn: string = section("local function deserEnumItem", "local DESERIALIZE_MAX_DEPTH");
  assert.match(enumFn, /string\.sub\(spec\.name, 1, 5\) == "Enum\."/);
  assert.match(enumFn, /local dottedEnum, dottedItem = string\.match\(spec\.name, "\^\(\[\^%\.\]\+\)%\.\(\[\^%\.\]\+\)\$"\)/);
  assert.match(enumFn, /enumName == nil or enumName == dottedEnum/);
  assert.match(enumFn, /error\("Enum\." \.\. enumName \.\. "\." \.\. itemName \.\. " is not a valid EnumItem", 0\)/);
  // Unknown tags + per-arg error index in remote_fire.
  assert.match(deser, /unsupported serialized tag '/);
  const fire: string = section("HANDLERS.remote_fire = function", "-- Remote spy");
  assert.match(fire, /remote_fire: arg\[" \.\. tostring\(i\) \.\. "\]: " \.\. tostringSafe\(dv\)/);
});

// ---------------------------------------------------------------------------
// 4. Self-update one-shot flag + case-insensitive header lookup
// ---------------------------------------------------------------------------

test("bughunt 4: selfupdate flag is one-shot before fetch; protocol header lookup is case-insensitive", () => {
  const helper: string = section("local function headerGet(headers, name)", "local function httpPostJson");
  assert.match(helper, /local wanted = string\.lower\(name\)/);
  assert.match(helper, /if type\(hk\) == "string" and string\.lower\(hk\) == wanted then/);
  assert.match(helper, /if type\(found\) == "table" then found = found\[1\] end/, "array-wrapped header value handled");
  assert.match(helper, /found = trimString\(found\)/);

  const poll: string = section("local function pollLoop()", "-- Fetch + run the pure-Luau polyfill");
  assert.match(poll, /local srvProto = headerGet\(resp\.Headers, "X-Roblox-Mcp-Protocol"\)/);
  assert.doesNotMatch(poll, /resp\.Headers\["X-Roblox-Mcp-Protocol"\]/, "no exact-case-only lookup");
  assert.doesNotMatch(poll, /resp\.Headers\["x-roblox-mcp-protocol"\]/, "no two-casing-only lookup");

  // Per-version one-shot: attempted server version string blocks retries of
  // THAT version only; a newer bridge may still update (see loader-selfupdate-static).
  assert.match(poll, /attemptedSrv ~= srvProto/);
  assert.match(poll, /safeIndex\(GENv, SELFUPDATE_FLAG_KEY\)/);
  assert.match(poll, /safeIndex\(_G, SELFUPDATE_FLAG_KEY\)/);
  const branchIdx: number = poll.indexOf("if bridgeNewer and STATE.active and STATE.pollRunning");
  const setIdx: number = poll.indexOf("STATE.protocolUpdateAttempted = true", branchIdx);
  const envIdx: number = poll.indexOf("setGlobalValue(SELFUPDATE_FLAG_KEY, srvProto)", branchIdx);
  const spawnIdx: number = poll.indexOf("spawnThread(function()", branchIdx);
  const fetchIdx: number = poll.indexOf('httpRequest("GET", BRIDGE_BASE .. "/loader.lua"', branchIdx);
  assert.ok(branchIdx >= 0 && setIdx > branchIdx, "STATE flag set in branch");
  assert.ok(envIdx > setIdx && spawnIdx > envIdx && fetchIdx > spawnIdx,
    "attempted flags set BEFORE spawn/fetch (failed update never retries)");
  assert.match(poll, /loader self-update failed \(will not retry this session\)/);
});

// ---------------------------------------------------------------------------
// 5. CLIENT_KEY seed entropy + suffix consistency with bridge sanitize
// ---------------------------------------------------------------------------

test("bughunt 5: CLIENT_KEY rand4 seed mixes sub-ms clock + prior RNG; #NNNN matches bridge sanitize", () => {
  const block: string = section('local CLIENT_KEY = "unknown"', "local function urlEncode(s)");
  assert.match(block, /local seedOk, seed = pcall\(function\(\)\s*\n\s*return os\.time\(\) \+ math\.floor\(os\.clock\(\) \* 1000\)/,
    "coarse time+ms base seed kept");
  assert.match(block, /local okFine, fine = pcall\(function\(\)\s*\n\s*local c = os\.clock\(\)\s*\n\s*return \(c - math\.floor\(c\)\) \* 1000000/,
    "sub-millisecond clock fraction added");
  assert.match(block, /seed = seed \+ math\.floor\(fine\)/);
  assert.match(block, /local okMix, mix = pcall\(function\(\) return math\.random\(0, 999999\) end\)/,
    "pre-seed RNG state mixed in");
  assert.match(block, /seed = seed \+ math\.floor\(mix\)/);
  assert.match(block, /pcall\(function\(\) math\.randomseed\(seed\) end\)/);
  assert.match(block, /for _i = 1, 3 do pcall\(function\(\) math\.random\(\) end\) end/,
    "burn draws before the suffix draw");
  assert.match(block, /local okRand, n = pcall\(function\(\) return math\.random\(1000, 9999\) end\)/);
  assert.match(block, /string\.format\("%04d", math\.floor\(n\) % 10000\)/);
  assert.match(block, /CLIENT_KEY = CLIENT_KEY \.\. "#" \.\. suffix/);
  // Order: literal -> suffix once -> urlEncode -> poll URL.
  const litIdx: number = src.indexOf('local CLIENT_KEY = "unknown"');
  const suffixIdx: number = src.indexOf('CLIENT_KEY = CLIENT_KEY .. "#" .. suffix', litIdx);
  const encIdx: number = src.indexOf("local CLIENT_KEY_ENC = urlEncode(CLIENT_KEY)", suffixIdx);
  assert.ok(litIdx >= 0 && suffixIdx > litIdx && encIdx > suffixIdx);
  // Bridge sanitize is consistent with the '#' separator: '#' -> '_', base split on '#'.
  assert.match(bridgeSrc, /replace\(\/\[\^A-Za-z0-9\._-]\/g, "_"\)/, "'#' -> '_' sanitize");
  assert.match(bridgeSrc, /"Solara#1234" -> "Solara_1234"/, "documented mapping matches #NNNN");
  assert.match(bridgeSrc, /const base = key\.split\("#"\)\[0\] \|\| key/, "session base name splits on '#'");
});

// ---------------------------------------------------------------------------
// 6. Telemetry fallback order + honest nulls
// ---------------------------------------------------------------------------

test("bughunt 6: telemetry source order (fps, ping/LocalPlayer, memory) + honest unavailable", () => {
  const block: string = section("HANDLERS.telemetry = function", "-- Instance mutation:");
  assert.match(block, /fps = nil,\s*\n\s*pingMs = nil,\s*\n\s*memoryKb = nil,/);
  assert.match(block, /sources = \{ fps = "unavailable", pingMs = "unavailable", memoryKb = "unavailable" \}/);

  // FPS: getfps -> Stats.Render.FramesPerSecond -> AverageFrameTime -> Stats.Workspace -> physics FPS.
  const iGetFps: number = block.indexOf('resolveName("getfps")');
  const iRenderFps: number = block.indexOf('fpsSrc = "Stats.Render.FramesPerSecond"');
  const iAvg: number = block.indexOf('fpsSrc = "Stats.Render.AverageFrameTime"');
  const iWsFps: number = block.indexOf('fpsSrc = "Stats.Workspace.FramesPerSecond"');
  const iPhys: number = block.indexOf('fpsSrc = "Workspace:GetRealPhysicsFPS"');
  assert.ok(iGetFps >= 0 && iGetFps < iRenderFps && iRenderFps < iAvg && iAvg < iWsFps && iWsFps < iPhys,
    "fps fallbacks in order");
  assert.match(block, /fps = 1000 \/ ft/, "AverageFrameTime converted to fps");
  assert.match(block, /if okPhys and type\(pfps\) == "number" and pfps > 0 then/, "physics fps type/positivity gated");

  // Ping: getping -> LocalPlayer:GetNetworkPing() seconds * 1000.
  const iPing: number = block.indexOf('resolveName("getping")');
  const iLp: number = block.indexOf("players.LocalPlayer");
  const iNet: number = block.indexOf("lp:GetNetworkPing()");
  const iMs: number = block.indexOf("pingMs = p * 1000");
  assert.ok(iPing >= 0 && iPing < iLp && iLp < iNet && iNet < iMs, "ping fallback order + seconds->ms");
  assert.match(block, /if okPing and type\(v\) == "number" and v == v then/, "NaN-gated ping");

  // Memory: getmemoryusage -> Stats:GetTotalMemoryUsageMb (real process) -> gcinfo (Lua heap only, labeled).
  const iMem: number = block.indexOf('resolveName("getmemoryusage")');
  const iStatsMem: number = block.indexOf("stats:GetTotalMemoryUsageMb()");
  const iGc: number = block.indexOf("pcall(function() return gcinfo end)");
  assert.ok(iMem >= 0 && iMem < iStatsMem && iStatsMem < iGc,
    "process-wide memory sources precede Lua-heap-only gcinfo");
  assert.match(block, /memoryKb = mb \* 1024\s*\n\s*memSrc = "getmemoryusage"/);
  assert.match(block, /memoryKb = kb\s*\n\s*memSrc = "gcinfo"/, "gcinfo labeled as its own source, never process memory");
  assert.match(block, /out\.sources\.fps = fpsSrc/);
  assert.match(block, /out\.sources\.pingMs = pingSrc/);
  assert.match(block, /out\.sources\.memoryKb = memSrc/);
});

// ---------------------------------------------------------------------------
// 7. ReflectionService GetPropertiesOfClass shape variance
// ---------------------------------------------------------------------------

test("bughunt 7: ReflectionService property lists accept strings, descriptor tables, and map-keyed shapes", () => {
  const explorer: string = section("local function explorerPropNameFromEntry", "-- [explorer:instance_properties]");
  assert.match(explorer, /if type\(entry\) == "string" then/, "string entries accepted");
  assert.match(explorer, /local raw = entry\.Name/, "documented {Name=...} descriptor");
  assert.match(explorer, /if type\(raw\) ~= "string" then raw = entry\.name end/, "lowercase {name=...} variant");
  assert.match(explorer, /if n ~= "" then return n end/, "trimmed, empty rejected");

  const reflect: string = section("local function explorerReflectPropertyNames", "-- [explorer:instance_properties]");
  assert.match(reflect, /local okSvc, svc = pcall\(function\(\) return GAME:GetService\("ReflectionService"\) end\)/);
  assert.match(reflect, /local okProps, list = pcall\(function\(\) return svc:GetPropertiesOfClass\(className\) end\)/);
  assert.match(reflect, /for i = 1, #list do add\(explorerPropNameFromEntry\(list\[i\]\)\) end/, "array shape first");
  assert.match(reflect, /if #out == 0 then\s*\n\s*-- Map-keyed shape/, "falls back to map-keyed shape");
  assert.match(reflect, /for k in pairs\(list\) do\s*\n\s*if type\(k\) == "string" then table\.insert\(keys, k\) end/);
  assert.match(reflect, /table\.sort\(keys\)/);
  assert.match(reflect, /add\(descName ~= nil and descName or keys\[i\]\)/);
  assert.match(reflect, /if \#out == 0 then\s*\n\s*return nil, "GetPropertiesOfClass returned no properties for "/);

  const payloadFn: string = section("local function explorerPropertyNamesFromTable", "-- ReflectionService first");
  assert.match(payloadFn, /for i = 1, #list do\s*\n\s*if add\(list\[i\]\) then return names end/);
  assert.match(payloadFn, /if #names == 0 then\s*\n\s*local keys = \{\}/, "payload map shape supported");
  assert.match(payloadFn, /explorerPropNameFromEntry\(list\[keys\[i\]\]\)/);
});

// ---------------------------------------------------------------------------
// 8. Drawing props + instance_set_properties deserialize tagged values
// ---------------------------------------------------------------------------

test("bughunt 8: Drawing props and instance writes deserialize tagged values through deserializeValue", () => {
  const apply: string = section("local function drawingApplyProps", "HANDLERS.drawing_create = function");
  assert.match(apply, /local okConv, convOrErr = pcall\(deserializeValue, value, 0\)/,
    "tagged table values rebuilt via deserializeValue");
  assert.match(apply, /unsupported property value type: " \.\. typeofSafe\(rawValue\)/,
    "bad/non-scalar values remain per-prop structured errors");
  assert.doesNotMatch(apply, /scalars only/, "old scalars-only rejection removed");
  assert.match(apply, /applied\[propName\] = rawValue/, "canonical wire shape echoed back");
  assert.match(apply, /results\[propName\] = \{ ok = false, error = truncateString\(tostringSafe\(convErr\), 200\) \}/);
  const update: string = section("HANDLERS.drawing_update = function", "HANDLERS.drawing_remove = function");
  assert.match(update, /local applied = drawingApplyProps\(rec\.obj, rawProps, results\)/);

  // Instance property decode: narrow Cell C subset, delegated to deserializeValue.
  const decode: string = section("local INSTANCE_PROPERTY_TAGS = {", "HANDLERS.instance_set_properties = function");
  assert.match(decode, /Vector3 = true, Vector2 = true, Color3 = true, UDim2 = true, UDim = true/);
  assert.match(decode, /if type\(tag\) ~= "string" or not INSTANCE_PROPERTY_TAGS\[tag\] then return v end/);
  assert.match(decode, /local ok, out = pcall\(deserializeValue, v, 0\)/);
  const setProps: string = section("HANDLERS.instance_set_properties = function", "HANDLERS.instance_create = function");
  assert.match(setProps, /local value = decodePropertyValue\(rawValue\)/);
  assert.match(setProps, /pcall\(function\(\) inst\[propName\] = value end\)/);

  // Tools <-> loader contract parity: tag lists match.
  const tlMatch: RegExpExecArray | null = /export const LOADER_DESERIALIZE_TAGS: string\[\] = \[([^\]]+)\]/.exec(toolsSrc);
  assert.ok(tlMatch, "tools LOADER_DESERIALIZE_TAGS present");
  const toolDeserTags: string[] = [...tlMatch![1].matchAll(/"([^"]+)"/g)].map((m: RegExpMatchArray) => m[1] as string);
  assert.deepEqual(loaderDeserializeTags(), toolDeserTags, "loader/tools deserialize tag lists agree");
  const tpMatch: RegExpExecArray | null = /export const LOADER_PROPERTY_TAGS: string\[\] = \[([^\]]+)\]/.exec(toolsSrc);
  assert.ok(tpMatch, "tools LOADER_PROPERTY_TAGS present");
  const toolPropTags: string[] = [...tpMatch![1].matchAll(/"([^"]+)"/g)].map((m: RegExpMatchArray) => m[1] as string);
  assert.deepEqual(toolPropTags, ["Vector3", "Vector2", "Color3", "UDim2", "UDim"]);
  assert.match(toolsSrc, /const t = normalizeTaggedValue\(v, DRAWING_TAGS\)/, "tools sends tagged drawing props");
});
