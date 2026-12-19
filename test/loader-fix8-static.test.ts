// Static checks over roblox/loader.lua for the fix8 additions:
//   * HANDLERS.remote_fire (FireServer / InvokeServer with bridge-arg
//     deserialization, IsA gating, caps, soft invoke timeout)
//   * instance_set_properties before-values (read-before-write ordering,
//     additive result shape for the host UndoLedger)
// The loader is Luau and never compiled by tsc, so these assertions pin the
// contract text only. Erasable TS only (type annotations / `as`) so
// `node --experimental-strip-types --test` runs it.
// Run: node --experimental-strip-types --test test/loader-fix8-static.test.ts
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

function slice(fromMarker: string, toMarker: string): string {
  const start: number = mustIdx(fromMarker);
  const end: number = mustIdx(toMarker, start + fromMarker.length);
  assert.ok(end > start, `${fromMarker} precedes ${toMarker}`);
  return src.slice(start, end);
}

// ---------------------------------------------------------------------------
// Regions under test
// ---------------------------------------------------------------------------

// remote_fire section: constants + deserializeValue + handler, ending where
// the pre-existing remote spy section begins.
const remoteSection: string = slice("-- remote_fire: fire a RemoteEvent", "-- Remote spy ---");
const fireBlock: string = slice("HANDLERS.remote_fire = function", "-- Remote spy ---");
const deserBlock: string = slice("local deserializeValue", "local unpackArgs =");
const setPropsBlock: string = slice("HANDLERS.instance_set_properties = function", "HANDLERS.instance_create = function");

// ---------------------------------------------------------------------------
// Registration + placement (additive only)
// ---------------------------------------------------------------------------

test("fix8 static: HANDLERS.remote_fire registered as a function handler before dispatchJob", () => {
  assert.match(src, /HANDLERS\.remote_fire\s*=\s*function\s*\(/, "HANDLERS.remote_fire is a function handler");
  const fireIdx: number = mustIdx("HANDLERS.remote_fire = function");
  const listIdx: number = mustIdx("HANDLERS.remote_list = function");
  const spyIdx: number = mustIdx("HANDLERS.remote_spy_start = function");
  const dispatchIdx: number = mustIdx("local function dispatchJob(");
  assert.ok(listIdx < fireIdx && fireIdx < spyIdx, "remote_fire sits between remote_list and the remote spy section");
  assert.ok(fireIdx < dispatchIdx, "remote_fire precedes dispatchJob");
  assert.match(src, /local handler = HANDLERS\[kind\]/, "dispatch still resolves via HANDLERS");
});

test("fix8 static: prior remote/instance handlers stay intact (additive change only)", () => {
  for (const kind of [
    "remote_list", "remote_spy_start", "remote_spy_stop", "remote_events",
    "instance_set_properties", "instance_create", "instance_destroy",
  ]) {
    assert.match(src, new RegExp("HANDLERS\\." + kind + "\\s*=\\s*function"), `HANDLERS.${kind} still registered`);
  }
  const listBlock: string = slice("HANDLERS.remote_list = function", "-- remote_fire: fire a RemoteEvent");
  assert.match(listBlock, /cl == "RemoteEvent" or cl == "UnreliableRemoteEvent" or cl == "RemoteFunction"/,
    "remote_list keeps UnreliableRemoteEvent (prior PRESENT fix preserved)");
  assert.match(src, /local MAX_INFLIGHT = 4/, "thread-per-job MAX_INFLIGHT=4 untouched");
});

// ---------------------------------------------------------------------------
// remote_fire: payload validation + IsA gating
// ---------------------------------------------------------------------------

test("fix8 static: remote_fire validates path and gates IsA RemoteEvent / RemoteFunction", () => {
  assert.match(fireBlock, /payload = payloadTable\(payload\)/);
  assert.match(fireBlock, /if GAME == nil then\s*\n\s*error\("missing capability: game/);
  assert.match(fireBlock, /missing payload field: path \(non-empty string expected\)/);
  assert.match(fireBlock, /local okRes, inst = pcall\(resolveInstancePath, pathStr\)/, "resolves through existing resolver");
  assert.match(fireBlock, /if not isInstanceValue\(inst\) then/, "rejects non-instance resolution");
  // IsA gating: helper is the inst:IsA wrapper, called with the exact classes.
  const helperBlock: string = slice("local function explorerClassMatches", "local function explorerPropertyNamesFromTable");
  assert.match(helperBlock, /inst:IsA\(className\)/, "explorerClassMatches gates on Instance:IsA");
  assert.match(fireBlock, /if not explorerClassMatches\(inst, "RemoteFunction"\) then/, "invoke=true requires IsA RemoteFunction");
  assert.match(fireBlock, /if not explorerClassMatches\(inst, "RemoteEvent"\) and cls ~= "UnreliableRemoteEvent" then/,
    "invoke falsy requires IsA RemoteEvent (UnreliableRemoteEvent allowed)");
  assert.match(fireBlock, /invoke=true requires a RemoteFunction/);
  assert.match(fireBlock, /invoke falsy requires a RemoteEvent/);
  assert.match(fireBlock, /local invoke = payload\.invoke == true/, "invoke is strict boolean true");
  assert.match(fireBlock, /local methodName = invoke and "InvokeServer" or "FireServer"/);
});

test("fix8 static: remote_fire gates BEFORE any Fire/Invoke call and checks method capability", () => {
  const gateFn: number = mustIdx('explorerClassMatches(inst, "RemoteFunction")', mustIdx("HANDLERS.remote_fire = function"));
  const gateEv: number = mustIdx('explorerClassMatches(inst, "RemoteEvent")', mustIdx("HANDLERS.remote_fire = function"));
  const fireCall: number = mustIdx("inst:FireServer(unpackArgs(args, 1, argCount))");
  const invokeCall: number = mustIdx("inst:InvokeServer(unpackArgs(args, 1, argCount))");
  assert.ok(gateFn < invokeCall, "RemoteFunction gate precedes InvokeServer");
  assert.ok(gateEv < fireCall, "RemoteEvent gate precedes FireServer");
  assert.match(fireBlock, /if okM and isFunctionValue\(mf\) then methodFn = mf end/, "method existence typeof-gated");
  assert.match(fireBlock, /missing capability: " \.\. tostringSafe\(cls\) \.\. ":" \.\. methodName/, "structured missing-capability error");
});

// ---------------------------------------------------------------------------
// remote_fire: pcall Fire/Invoke + result shape
// ---------------------------------------------------------------------------

test("fix8 static: remote_fire runs FireServer/InvokeServer under pcall and returns {fired:true, result?}", () => {
  assert.match(fireBlock, /packResults\(pcall\(function\(\) return inst:FireServer\(unpackArgs\(args, 1, argCount\)\) end\)\)/,
    "FireServer invoked under pcall with unpacked args");
  assert.match(fireBlock, /packResults\(pcall\(function\(\) return inst:InvokeServer\(unpackArgs\(args, 1, argCount\)\) end\)\)/,
    "InvokeServer invoked under pcall with unpacked args");
  assert.match(fireBlock, /remote_fire: FireServer failed: /, "Fire errors surface structured");
  assert.match(fireBlock, /remote_fire: InvokeServer failed: /, "Invoke errors surface structured");
  assert.match(remoteSection, /local unpackArgs = \(table\.unpack ~= nil\) and table\.unpack or unpack/, "unpack chosen without assuming Luau-only table.unpack");
  // Return shape.
  assert.match(fireBlock, /fired = true,/);
  assert.match(fireBlock, /invoke = invoke,/);
  assert.match(fireBlock, /method = methodName,/);
  assert.match(fireBlock, /argsCount = argCount,/);
  assert.match(fireBlock, /base\.result = ser/, "InvokeServer result serialized via serializer");
  assert.match(fireBlock, /local okSer, ser = pcall\(serializeValue, rawResult, 1, \{\}\)/, "result serialization pcall-guarded");
  assert.match(fireBlock, /base\.resultError = /, "serialize failure recorded, not thrown");
  assert.match(fireBlock, /if not invoke then/, "FireServer returns the base shape without result");
});

// ---------------------------------------------------------------------------
// remote_fire: caps + timeout
// ---------------------------------------------------------------------------

test("fix8 static: remote_fire caps args count (32) and serialized size estimate", () => {
  assert.match(remoteSection, /local REMOTE_FIRE_MAX_ARGS = 32/, "args cap = 32");
  assert.match(remoteSection, /local REMOTE_FIRE_MAX_BYTES = 65536/);
  assert.match(fireBlock, /if argCount > REMOTE_FIRE_MAX_ARGS then/);
  assert.match(fireBlock, /remote_fire: too many args/);
  assert.match(fireBlock, /remote_fire: args must be an array \(table expected\)/);
  assert.match(fireBlock, /remote_fire: args must be a dense array \(bad key/, "non-array keys refused");
  assert.match(fireBlock, /remote_fire: args must be a dense array \(sparse keys\)/, "sparse arrays refused");
  assert.match(fireBlock, /local sizeEstimate = estimateSerializedBytes\(argsIn, REMOTE_FIRE_MAX_BYTES \+ 1\)/);
  assert.match(fireBlock, /if sizeEstimate > REMOTE_FIRE_MAX_BYTES then/);
  assert.match(fireBlock, /remote_fire: serialized args too large/);
  assert.match(remoteSection, /local function estimateSerializedBytes\(v, budget\)/, "size estimator present");
  assert.match(remoteSection, /if total > budget then return end/, "estimator stops walking past budget");
  // caps enforced before the call is made
  const capIdx: number = mustIdx("if argCount > REMOTE_FIRE_MAX_ARGS then", mustIdx("HANDLERS.remote_fire = function"));
  const sizeIdx: number = mustIdx("if sizeEstimate > REMOTE_FIRE_MAX_BYTES then", mustIdx("HANDLERS.remote_fire = function"));
  const fireIdx: number = mustIdx("inst:FireServer(unpackArgs(args, 1, argCount))");
  assert.ok(capIdx < fireIdx && sizeIdx < fireIdx, "caps precede FireServer");
});

test("fix8 static: remote_fire InvokeServer soft timeout on its own thread (cancellation documented)", () => {
  assert.match(remoteSection, /local REMOTE_FIRE_DEFAULT_TIMEOUT_MS = 5000/);
  assert.match(remoteSection, /local REMOTE_FIRE_MAX_TIMEOUT_MS = 30000/);
  assert.match(fireBlock, /local timeoutMs = numField\(payload, "timeoutMs", REMOTE_FIRE_DEFAULT_TIMEOUT_MS\)/);
  assert.match(fireBlock, /if timeoutMs > REMOTE_FIRE_MAX_TIMEOUT_MS then timeoutMs = REMOTE_FIRE_MAX_TIMEOUT_MS end/, "timeout clamped");
  assert.match(fireBlock, /local started = spawnThread\(function\(\)/, "invoke runs on its own thread via existing spawnThread");
  assert.match(fireBlock, /while not invokeDone and osClockMs\(\) < deadline do\s*\n\s*waitSeconds\(0\.01\)/, "bounded wait loop yields via waitSeconds");
  assert.match(fireBlock, /base\.timedOut = true/);
  assert.match(fireBlock, /base\.pending = true/);
  assert.match(fireBlock, /Luau cannot cancel the invoke thread/, "timeout semantics documented honestly");
  assert.match(fireBlock, /remote_fire: could not spawn invoke thread/);
});

// ---------------------------------------------------------------------------
// remote_fire: deserializeValue (inverse of serializer tags)
// ---------------------------------------------------------------------------

test("fix8 static: deserializeValue declares the supported tag list and refuses unknown tags", () => {
  const listMatch = /local REMOTE_DESERIALIZE_TAGS = \{([^}]+)\}/.exec(remoteSection);
  assert.ok(listMatch, "REMOTE_DESERIALIZE_TAGS table present");
  const listed: string[] = [...listMatch![1].matchAll(/"([^"]+)"/g)].map((m: RegExpMatchArray) => m[1] as string);
  for (const tag of ["Vector3", "Vector2", "CFrame", "Color3", "UDim2", "UDim", "Rect", "Enum", "EnumItem", "BrickColor", "Instance"]) {
    assert.ok(listed.includes(tag), `REMOTE_DESERIALIZE_TAGS lists ${tag}`);
  }
  assert.match(remoteSection, /REMOTE_DESERIALIZE_TAG_SET\[REMOTE_DESERIALIZE_TAGS\[_i\]\] = true/, "tag set built from the list");
  assert.match(deserBlock, /not REMOTE_DESERIALIZE_TAG_SET\[tag\]/, "unknown tags gated by the set");
  assert.match(deserBlock, /unsupported serialized tag '/, "unknown tag -> structured error");
  assert.match(remoteSection, /local DESERIALIZE_MAX_DEPTH = 8/, "depth cap");
  assert.match(deserBlock, /if depth > DESERIALIZE_MAX_DEPTH then/);
});

test("fix8 static: deserializeValue rebuilds every tag the serializer emits (round-trip parity)", () => {
  const serBlock: string = slice("local serializeValue", "-- Client identity.");
  const emitted: string[] = [...serBlock.matchAll(/__type\s*=\s*"([^"]+)"/g)].map((m: RegExpMatchArray) => m[1] as string);
  assert.ok(emitted.length >= 9, "serializer literal tags discovered");
  const listMatch = /local REMOTE_DESERIALIZE_TAGS = \{([^}]+)\}/.exec(remoteSection);
  const listed: string[] = [...listMatch![1].matchAll(/"([^"]+)"/g)].map((m: RegExpMatchArray) => m[1] as string);
  for (const tag of new Set(emitted)) {
    if (tag === "table") continue; // truncation/cycle marker only, not a round-trippable value
    assert.ok(listed.includes(tag), `serializer tag ${tag} is deserializable`);
  }
  // "table" stays out of the tag list on purpose (truncated/cycle markers error).
  assert.ok(!listed.includes("table"), "table marker is not accepted as a deserializable tag");
  assert.match(serBlock, /__type = "table", truncated = true/, "serializer truncation marker still present");
  // Instance serialization uses __instance (no __type); deserializeValue maps it to the Instance tag.
  assert.match(serBlock, /__instance = instanceName\(v\)/);
  assert.match(deserBlock, /if tag == nil and v\.__instance ~= nil then tag = "Instance" end/);
});

test("fix8 static: deserializeValue dispatch covers each listed tag and passes primitives through", () => {
  for (const tag of ["Vector3", "Vector2", "CFrame", "Color3", "UDim2", "UDim", "Rect", "Enum", "EnumItem", "BrickColor", "Instance"]) {
    const re: RegExp = tag === "Vector3"
      ? /if tag == "Vector3" then/
      : tag === "Enum" || tag === "EnumItem"
        ? /elseif tag == "Enum" or tag == "EnumItem" then/
        : new RegExp(`elseif tag == "${tag}" then`);
    assert.match(deserBlock, re, `deserializeValue handles ${tag}`);
  }
  assert.match(deserBlock, /if v == nil or tv == "boolean" or tv == "number" or tv == "string" then\s*\n\s*return v/,
    "string/number/bool/nil pass through");
  assert.match(deserBlock, /return ctor\.new\(tonumber\(v\.x\) or 0, tonumber\(v\.y\) or 0, tonumber\(v\.z\) or 0\)/, "Vector3 rebuilt");
  assert.match(deserBlock, /if type\(comps\) == "table" and #comps >= 12 then/, "CFrame components path");
  assert.match(deserBlock, /if \(r > 1 or g > 1 or b > 1\) and isFunctionValue\(safeIndex\(ctor, "fromRGB"\)\) then/, "Color3 0-255 -> fromRGB");
  assert.match(deserBlock, /return deserEnumItem\(v, tag\)/, "Enum/EnumItem via deserEnumItem");
  assert.match(remoteSection, /local function deserEnumItem\(spec, tag\)/, "deserEnumItem defined");
  assert.match(remoteSection, /spec\.name, 1, 5\) == "Enum\."/, "enum full-name form parsed");
  assert.match(deserBlock, /then return ctor\.new\(tonumber\(v\.number\) or 0\) end/, "BrickColor number path");
  assert.match(deserBlock, /if type\(v\.color\) == "table" then return ctor\.new\(deserializeValue\(v\.color, depth \+ 1\)\) end/, "BrickColor color path");
  assert.match(deserBlock, /local okPath, inst = pcall\(resolveInstancePath, trimString\(p\)\)/, "Instance tag resolves via resolveInstancePath");
  // Plain tables rebuilt recursively with recursion depth guard and key type check.
  assert.match(deserBlock, /local out = \{\}\s*\n\s*for k, val in pairs\(v\) do/);
  assert.match(deserBlock, /out\[k\] = deserializeValue\(val, depth \+ 1\)/);
  assert.match(deserBlock, /table key type '/);
});

test("fix8 static: remote_fire deserializes args per index and names the failing arg", () => {
  assert.match(fireBlock, /local okD, dv = pcall\(deserializeValue, argsIn\[i\], 0\)/);
  assert.match(fireBlock, /remote_fire: arg\[" \.\. tostring\(i\) \.\. "\]: " \.\. tostringSafe\(dv\)/,
    "unsupported tag/round-trip failure reports arg index");
  const deserIdx: number = mustIdx("pcall(deserializeValue, argsIn[i], 0)", mustIdx("HANDLERS.remote_fire = function"));
  const invokeIdx: number = mustIdx("inst:InvokeServer(unpackArgs(args, 1, argCount))");
  assert.ok(deserIdx < invokeIdx, "args deserialized before the invoke closure is built");
});

// ---------------------------------------------------------------------------
// instance_set_properties: before-values (read before write)
// ---------------------------------------------------------------------------

test("fix8 static: set_properties reads + serializes the BEFORE value before writing", () => {
  const readIdx: number = setPropsBlock.indexOf("local okRead, cur = pcall(function() return inst[propName] end)");
  const serIdx: number = setPropsBlock.indexOf("local okSer, ser = pcall(serializeValue, cur, 1, {})");
  const beforeIdx: number = setPropsBlock.indexOf("if beforeValue ~= nil then before[propName] = beforeValue end");
  const writeIdx: number = setPropsBlock.indexOf("pcall(function() inst[propName] = value end)");
  assert.ok(readIdx >= 0, "before-read pcall present");
  assert.ok(serIdx >= 0, "before-value serialized via existing serializer");
  assert.ok(beforeIdx >= 0, "before map populated");
  assert.ok(writeIdx >= 0, "write pcall present");
  assert.ok(readIdx < writeIdx, "read index < write index (before-value read happens first)");
  assert.ok(serIdx < writeIdx, "serialize index < write index");
  assert.ok(beforeIdx < writeIdx, "before map recorded before the write");
  assert.ok(readIdx < serIdx, "raw read precedes serialization");
});

test("fix8 static: set_properties result shape is additive ({value, before, error?} per key + top-level before)", () => {
  // Existing fields preserved.
  assert.match(setPropsBlock, /results\[propName\] = \{ ok = true \}/, "legacy results ok entry kept");
  assert.match(setPropsBlock, /results\[propName\] = \{ ok = false, error = truncateString\(tostringSafe\(setErr\), 200\) \}/, "legacy results error entry kept");
  assert.match(setPropsBlock, /results = results,/, "results field kept in return");
  assert.match(setPropsBlock, /written = written,/, "written field kept");
  assert.match(setPropsBlock, /failed = failed,/, "failed field kept");
  assert.match(setPropsBlock, /processed = processed,/, "processed field kept");
  assert.match(setPropsBlock, /totalProperties = totalProps,/, "totalProperties kept");
  assert.match(setPropsBlock, /truncated = truncated,/, "truncated kept");
  assert.match(setPropsBlock, /maxProperties = MUTATION_MAX_PROPERTIES,/, "maxProperties kept");
  assert.match(setPropsBlock, /path = instancePath\(inst\),/, "path kept");
  // Additive fields.
  assert.match(setPropsBlock, /local properties = \{\}/);
  assert.match(setPropsBlock, /local before = \{\}/);
  assert.match(setPropsBlock, /properties\[propName\] = \{ ok = true, value = afterValue, before = beforeValue \}/,
    "properties[k] = {value: after, before: before} on success");
  assert.match(setPropsBlock, /properties\[propName\] = \{\s*\n\s*ok = false,\s*\n\s*error = truncateString\(tostringSafe\(setErr\), 200\),\s*\n\s*value = afterValue,\s*\n\s*before = beforeValue,\s*\n\s*\}/,
    "properties[k] carries error alongside value/before on failure");
  assert.match(setPropsBlock, /properties = properties,/);
  assert.match(setPropsBlock, /before = before,/, "top-level before map (consumed by tools.ts UndoLedger via rec.before)");
  assert.match(setPropsBlock, /undo = "before-values captured here/, "undo note mentions before-values");
  assert.match(setPropsBlock, /undo ledger/, "undo ledger reference kept (fix18 static contract)");
});

test("fix8 static: set_properties after-value re-read is pcall-guarded and fix18 invariants hold", () => {
  // after read is post-write, pcall guarded, never throws.
  const writeIdx: number = setPropsBlock.indexOf("pcall(function() inst[propName] = value end)");
  const afterIdx: number = setPropsBlock.indexOf("local okAfter, curAfter = pcall(function() return inst[propName] end)");
  assert.ok(writeIdx >= 0 && afterIdx > writeIdx, "after-value read happens after the write");
  assert.match(setPropsBlock, /local okSerAfter, serAfter = pcall\(serializeValue, curAfter, 1, \{\}\)/);
  assert.match(setPropsBlock, /if beforeValue ~= nil then before\[propName\] = beforeValue end/, "nil before (unreadable property) omitted, not fabricated");
  // fix18 invariants preserved.
  assert.match(setPropsBlock, /payload = payloadTable\(payload\)/);
  assert.match(setPropsBlock, /if GAME == nil then\s*\n\s*error\("missing capability: game/);
  assert.match(setPropsBlock, /refusing to mutate the DataModel root/);
  assert.match(setPropsBlock, /processed >= MUTATION_MAX_PROPERTIES/, "property cap still enforced");
  assert.match(setPropsBlock, /decodePropertyValue\(rawValue\)/, "typed values decoded before write");
});

test("fix8 static: fix18 mutation slices unaffected (instance_create/destroy untouched, ordering kept)", () => {
  const createBlock: string = slice("HANDLERS.instance_create = function", "HANDLERS.instance_destroy = function");
  assert.match(createBlock, /missing payload field: className/);
  assert.match(createBlock, /inst\.Parent = parent/, "parented last");
  assert.doesNotMatch(createBlock, /before = /, "instance_create untouched by before-values change");
  const destroyBlock: string = slice("HANDLERS.instance_destroy = function", "-- Poll loop: GET /poll");
  assert.match(destroyBlock, /pcall\(function\(\) return inst:Destroy\(\) end\)/);
  assert.match(src, /local MUTATION_MAX_PROPERTIES = 100/, "cap constant in shared fix18 constants block");
  assert.ok(mustIdx("HANDLERS.instance_destroy = function") < mustIdx("-- Poll loop: GET /poll"),
    "mutation handlers precede poll loop");
});
