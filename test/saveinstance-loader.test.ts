// Static regression checks over the built-in pure-Luau saveinstance
// serializer in roblox/loader.lua (frozen design
// docs/research/saveinstance/serializer-design.md D1-D12, cell
// roblox-mcp-8bybl8-mxvmubifda1). The loader is Luau and is never compiled
// by tsc, and no Luau runtime is available in this environment, so these
// assertions pin the contract text: binary chunk writers, PROP invariant,
// referent delta/interleave encoding, caps, fallback chain, script policy,
// transport, and the no-egress rule. Parser round-trip behaviour against
// generated fixtures is owned by the tools subtask's test file.
// Run: node --experimental-strip-types --test test/saveinstance-loader.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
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

function has(block: string, snippet: string, label?: string): void {
  assert.ok(block.includes(snippet), label ?? `expected snippet: ${snippet}`);
}

// ---------------------------------------------------------------------------
// Regions
// ---------------------------------------------------------------------------
const serializerBlock: string = sliceBetween("local siBuffer = nil", "-- telemetry:");
const dbBlock: string = sliceBetween("-- GENERATED from rojo-rbx/rbx-dom@", "local siMergedCache");
const handlerBlock: string = sliceBetween("HANDLERS.saveinstance_export = function(payload)", "HANDLERS.saveinstance_export_chunk = function(payload)");
const chunkBlock: string = sliceBetween("HANDLERS.saveinstance_export_chunk = function(payload)", "-- telemetry:");

// ---------------------------------------------------------------------------
// Closure wrap + register budget (mirrors the livebug-loader guard)
// ---------------------------------------------------------------------------
test("serializer is closure-wrapped; main-chunk locals stay under the 200 cap", () => {
  const wrapIdx: number = mustIdx("\n(function()\nlocal siBuffer = nil");
  assert.ok(wrapIdx > 0);
  has(serializerBlock, "end)()", "serializer closure terminates with end)()");
  const stripped: string = src.replace(/^;?\(function\(\)\r?\n[\s\S]*?^end\)\(\)\r?\n/gm, "");
  const topLevelLocals: string[] = stripped.split(/\r?\n/).filter((line) => /^local\s/.test(line));
  assert.ok(
    topLevelLocals.length <= 195,
    `main-chunk top-level locals = ${topLevelLocals.length} (must stay <= 195; Luau hard-caps at 200)`,
  );
});

// ---------------------------------------------------------------------------
// No protocol bump (D10)
// ---------------------------------------------------------------------------
test("protocol stays 14 (no wire bump)", () => {
  assert.match(src, /local PROTOCOL_VERSION = "14"/);
  assert.ok(!src.includes('PROTOCOL_VERSION = "15"'));
});

// ---------------------------------------------------------------------------
// Generated property DB (D2): provenance, size gate, alias patches
// ---------------------------------------------------------------------------
test("generated DB chunk carries provenance and fits the 80 KiB gate", () => {
  has(dbBlock, "GENERATED from rojo-rbx/rbx-dom@9b2a1d286a23f997e2f106b66132842b02408275");
  has(dbBlock, "database.json + patches/*.yml (MIT, The Rojo Developers)");
  has(dbBlock, "See attribution.md");
  const bytes: number = Buffer.byteLength(dbBlock, "utf8");
  assert.ok(bytes <= 80 * 1024, `generated DB chunk is ${bytes} bytes (gate: <= 81920)`);
  assert.ok(bytes > 1024, "generated DB chunk is non-trivial");
});

test("ModuleScript Source present in DB + merge-layer script guarantee", () => {
  // ModuleScript branches from LuaSourceContainer in rbx-dom DB (not from
  // Script/BaseScript); the old BaseScript-rooted subset omitted it entirely.
  has(dbBlock, '["ModuleScript"]={0,"LuaSourceContainer",{{"LinkedSource","01"},{"Source","01"}}}', "ModuleScript row with Source 01");
  has(serializerBlock, "Script-class Source guarantee", "merge-layer guarantee comment");
  has(serializerBlock, 'result.props[#result.props + 1] = { "Source", "01" }', "Source appended when chain lacks it");
  has(serializerBlock, "if isScriptClass(className) then", "guarantee gated on script classes");
  // Newly included Tier0/1 branches from the completeness audit.
  for (const cls of ["UIStroke", "UICorner", "SpotLight", "SurfaceLight", "WeldConstraint", "RigidConstraint", "Animation", "Animator"]) {
    has(dbBlock, `["${cls}"]`, `DB contains audited class ${cls}`);
  }
});

test("DB tier spot checks + frozen alias patches", () => {
  // Tier 0 entry points present as classes.
  for (const cls of ["BasePart", "Part", "Folder", "Humanoid", "ScreenGui", "TextLabel", "Lighting", "Sound", "Team", "Workspace"]) {
    has(dbBlock, `["${cls}"]`, `DB contains class ${cls}`);
  }
  // Frozen patch: BasePart Color3uint8 read -> PROP "Color" type 0x1a.
  has(dbBlock, '{"Color","1a","Color3uint8",1}', "Color3uint8->Color 0x1a alias row");
  // Instance archivable serial name with Archivable read name.
  has(dbBlock, '{"archivable","02","Archivable"}', "archivable serial/read alias");
  // Humanoid family: only Health_XML serializes (Health is DoesNotSerialize).
  has(dbBlock, '"Health_XML"', "Health_XML row present");
  assert.ok(!dbBlock.includes('{"Health","04"'), "no bare Health Float32 serial row");
  // Script Source serializes (DB Script.Source).
  has(dbBlock, '{"Source","01"}', "Script Source row");
});

// ---------------------------------------------------------------------------
// Binary writer (D1): header, chunks, SSTR deviation, INST/PROP/PRNT/END
// ---------------------------------------------------------------------------
// Urgent live-fix: END name padding (3-char "END" made a 15-byte header,
// shifting both length fields: Studio read compressed size 0x09000000).
test("END chunk framing: 4-byte zero-padded name, comp=0, uncomp=9, </roblox> payload", () => {
  has(serializerBlock, 'string.sub(name .. "\\0\\0\\0\\0", 1, 4)', "chunk names zero-padded to 4 bytes");
  has(serializerBlock, 'siEmitChunk(ctx, "END", "</roblox>")', "END emitted with </roblox> payload");
  has(serializerBlock, "siU32LE(0) .. siU32LE(#data)", "compLen=0 then uncompLen=#data (LE)");
});

test("Color binary type: every 0x1a merged prop retyped to Color3 0x0c (Part+Terrain)", () => {
  // Studio reflection expects format 12 (Color3) for Color on ALL BasePart
  // subclasses (live errors at Terrain chunk#1452 and Part chunk#1573).
  has(serializerBlock, 'if prop[2] == "1a" then', "merge-layer 0x1a retype present");
  has(serializerBlock, 'props[i] = { prop[1], "0c", prop[3], prop[4] }', "0x1a props rewritten as 0x0c preserving read/hidden");
  assert.ok(!serializerBlock.includes('className == "Terrain"'), "no per-class Terrain patch remains");
  // Generated DB row still carries the legacy alias; merge layer fixes it.
  has(dbBlock, '{"Color","1a","Color3uint8",1}', "generated DB BasePart Color alias row");
});

test("binary header and uncompressed chunk framing", () => {
  has(serializerBlock, '"<roblox!"', "file magic");
  has(serializerBlock, "0x89, 0xff, 0x0d, 0x0a, 0x1a, 0x0a", "signature bytes");
  has(serializerBlock, 'siEmitChunk(ctx, "SSTR"', "SSTR chunk emitted");
  has(serializerBlock, 'siEmitChunk(ctx, "INST"', "INST chunk emitted");
  has(serializerBlock, 'siEmitChunk(ctx, "PROP"', "PROP chunk emitted");
  has(serializerBlock, 'siEmitChunk(ctx, "PRNT"', "PRNT chunk emitted");
  has(serializerBlock, 'siEmitChunk(ctx, "END", "</roblox>")', "END chunk with magic");
  // Uncompressed framing: compressed length 0, then uncompressed length.
  has(serializerBlock, "siU32LE(0) .. siU32LE(#data)", "compressed length is zero (uncompressed v1)");
  // Deviation recorded for optional host-side post-processing detection:
  // the loader never emits LZ4/ZSTD, so a host rewriter can key off this.
  has(serializerBlock, 'compression = (ctx.format ~= "xml") and "none" or nil', "compression none deviation recorded");
  // META omitted in v1 (0-1 chunks, spec-legal omission).
  assert.ok(!serializerBlock.includes('siEmitChunk(ctx, "META"'), "no META chunk in v1");
});

test("SSTR dedupe with zero-hash deviation recorded unless crypt.hash proven", () => {
  has(serializerBlock, "sstrRegister", "SSTR dedupe register");
  has(serializerBlock, 'ctx.sstrHash = "zero"', "zero-hash default recorded");
  has(serializerBlock, 'ctx.sstrHash = "md5"', "md5 path recorded when hash proven");
  has(serializerBlock, 'resolveName("crypt.hash")', "crypt.hash is scan-gated");
  has(serializerBlock, 'string.rep("\\0", 16)', "16-byte zero hash field fallback");
});

test("referent delta accumulation + byte interleaving per spec", () => {
  has(serializerBlock, "local function siEncodeReferents(refs)", "referent encoder exists");
  has(serializerBlock, "local prev = 0", "accumulation starts at 0");
  has(serializerBlock, "r - prev", "delta encoding");
  has(serializerBlock, "siTransform32", "integer transform");
  has(serializerBlock, "local function siInterleave(list, width)", "byte interleaving helper");
  has(serializerBlock, "siBuffer.writeu8", "fast buffer interleave path");
  has(serializerBlock, "siRobloxF32BE", "Roblox float format encoder");
});

test("PRNT is depth-first post-order; INST service markers", () => {
  has(serializerBlock, "depth-first post-order", "PRNT post-order note");
  has(serializerBlock, "postOrder", "postOrder build");
  has(serializerBlock, 'siU8(info.service and 1 or 0)', "INST object-format byte");
  has(serializerBlock, 'string.rep("\\1", #info.refs)', "service markers per instance");
});

// Studio ground truth (miners-haven.rbxl fixture): place files contain NO
// DataModel INST; services are PRNT roots with parent -1. Including
// DataModel made Studio fail assembly (Workspace parent locked/NULL).
test("place roots exclude DataModel; services are PRNT roots (parent -1)", () => {
  has(serializerBlock, "if ctx.isPlace then", "place-root virtual seed branch");
  has(serializerBlock, "ref = -1, className = rootClass", "virtual DataModel root record (never written)");
  has(serializerBlock, "records[ri].parentRef == -1", "PRNT/XML seeded from every parentRef -1 root");
});

test("PROP invariant: pcall reads, class-default/type-zero substitution, count assert", () => {
  has(serializerBlock, "prop_count_mismatch", "count-mismatch failure reason");
  has(serializerBlock, "#values ~= #info.refs", "value count asserted against INST count before flush");
  has(serializerBlock, "captured", "class default captured from first successful read");
  has(serializerBlock, "siZeroForType", "type-zero substitution");
  has(serializerBlock, "skipped.propReadFailed", "propReadFailed counter");
  has(serializerBlock, "skipped.hiddenReadFailed", "hiddenReadFailed counter");
  has(serializerBlock, "skipped.typeMismatch", "typeMismatch counter");
  has(serializerBlock, 'round2OptionalFn("gethiddenproperty")', "hidden reads scan-gated via gethiddenproperty");
});

// ---------------------------------------------------------------------------
// Caps + typed taxonomy (D8, section 5.7)
// ---------------------------------------------------------------------------
test("caps defaults and hard clamps are the frozen values", () => {
  has(serializerBlock, "SI_DEFAULT_MAX_INSTANCES = 200000");
  has(serializerBlock, "SI_DEFAULT_MAX_BYTES = 268435456");
  has(serializerBlock, "SI_DEFAULT_TIME_BUDGET_MS = 600000");
  has(serializerBlock, "SI_HARD_MAX_INSTANCES = 1000000");
  has(serializerBlock, "SI_HARD_MAX_BYTES = 1073741824");
  has(serializerBlock, "SI_HARD_TIME_BUDGET_MS = 3600000");
});

// Live-fix (live-verification.md): nil-hole root cause + diagnostic detail.
test("accepted-nil values normalized (no holes in PROP columns) + mismatch detail", () => {
  has(serializerBlock, "SI_ABSENT", "absent sentinel for nil reads");
  has(serializerBlock, 'if typeId == "13" then return -1, true, typeId, true end', "unset Ref normalized to -1");
  has(serializerBlock, 'if typeId == "19" then return false, true, typeId, true end', "unset PhysicalProperties normalized to false");
  has(serializerBlock, "values[nValues] = v", "explicit column count appends");
  has(serializerBlock, "ctx.mismatch = {", "mismatch detail captured on ctx");
  has(serializerBlock, "expectedCount = #info.refs", "detail expectedCount");
  has(serializerBlock, "actualCount = nValues", "detail actualCount");
  has(serializerBlock, "className = cn", "detail className");
  has(serializerBlock, "out.detail = ctx.mismatch", "failure result carries structured detail");
  has(serializerBlock, "out.mismatch = ctx.mismatch", "failure result carries mismatch alias");
});

test("phantom partial guard: artifactPath only after first successful flush", () => {
  has(serializerBlock, "ctx.firstWrite == false", "partial requires a flushed slice");
  has(serializerBlock, 'resolveName("isfile")', "partial existence isfile-verified");
  has(serializerBlock, "exists = exists", "partial reports exists honestly");
  has(serializerBlock, "pcall(delfileFn, ctx.artifactPath)", "truncated final file deleted on failure");
});

test("success prints saved path to console and returns bytesWritten top-level", () => {
  has(serializerBlock, "[roblox-mcp] saveinstance saved: ", "console saved line");
  has(serializerBlock, 'appendConsole("info", savedMsg)', "saved line via appendConsole");
  has(serializerBlock, "pcall(_origPrint, savedMsg)", "saved line to real console via pcall(_origPrint)");
  has(serializerBlock, "bytesWritten = ctx.bytesFlushed or ctx.bytesEmitted", "bytesWritten top-level in success result");
  has(serializerBlock, "artifactPath = ctx.artifactPath", "final artifactPath in success result");
});

test("legacy nested options payload merged under design fields", () => {
  has(serializerBlock, "siEffectivePayload", "effective payload helper");
  has(serializerBlock, "payload.options", "nested options read");
  has(handlerBlock, "siEffectivePayload(payload)", "export handler merges legacy options");
});

test("five-code typed taxonomy present on the export paths", () => {
  for (const code of ['"too_large"', '"timeout"', '"invalid_argument"', '"not_found"', '"io"']) {
    has(serializerBlock, code, `taxonomy code ${code} appears`);
  }
  has(serializerBlock, '"max_instances"', "too_large/max_instances");
  has(serializerBlock, '"max_bytes"', "too_large/max_bytes");
  has(serializerBlock, '"time_budget"', "timeout/time_budget");
  has(serializerBlock, '"fs_write_failed"', "io/fs_write_failed");
  has(serializerBlock, '"serializer_unavailable"', "io/serializer_unavailable");
  has(serializerBlock, '"executor_failed"', "io/executor_failed");
  has(serializerBlock, '"export_in_progress"', "concurrency guard reason");
});

// ---------------------------------------------------------------------------
// Fallback chain (D4): builtin -> scan-gated arg-free executor -> typed fail
// ---------------------------------------------------------------------------
test("executor fallback is scan-gated, arg-free, and caps never fall through", () => {
  has(serializerBlock, 'resolveName("saveinstance")', "executor detection via resolveName");
  has(serializerBlock, "pcall(saveFn)", "executor called arg-free");
  assert.ok(!/pcall\(saveFn\s*,/.test(serializerBlock), "executor options are never forwarded");
  has(handlerBlock, '"unavailable"', "attempts record unavailable");
  has(handlerBlock, '"failed"', "attempts record failed");
  // Caps/timeout failures return typed results directly (no executor retry):
  // the only fallthrough to the executor is the serializer_unavailable branch.
  const fallthroughs: number = (handlerBlock.match(/siRunExecutor\(ctx, attempts\)/g) ?? []).length;
  assert.ok(fallthroughs >= 1, "executor fallback exists");
  const unavailableBranch: number = handlerBlock.indexOf('reason == "serializer_unavailable"');
  assert.ok(unavailableBranch >= 0, "fallthrough guarded by serializer_unavailable");
});

// ---------------------------------------------------------------------------
// Scripts (D5): scan-proven decompile only, honest placeholders, no egress
// ---------------------------------------------------------------------------
test("script policy: decompile race + cache, placeholders, bytecode opt-in off by default", () => {
  has(serializerBlock, 'resolveName("decompile")', "decompile scan-gated");
  has(serializerBlock, "perScriptTimeoutMs", "per-script timeout");
  has(serializerBlock, "siCaptureScript", "capture helper");
  assert.ok(!serializerBlock.includes("ctx.scriptCache[inst] ="), "no per-instance decompile cache retention (OOM fix)");
  // B1 fidelity: bounded hash-keyed dedupe (decompile once per unique source).
  has(serializerBlock, 'resolveName("getscripthash")', "getscripthash scan-gated dedupe key");
  has(serializerBlock, "dedupeKey", "hash dedupe key");
  has(serializerBlock, "siStoreCache(dedupeKey)", "dedupe stores by hash key via shared bounded store");
  has(serializerBlock, "local capBytes = 33554432", "dedupe cache byte cap sized to unique working set (32MiB)");
  has(serializerBlock, "ctx.scriptDedupeHead", "dedupe eviction head pointer (no clear-all thrash)");
  has(serializerBlock, "dedupHits", "dedup hit counter");
  has(serializerBlock, "local cap1 = callerCap", "rung-1 cap from caller cap (A3 §1.6)");
  has(serializerBlock, "remainingScripts", "remaining-script budget allocation");
  has(serializerBlock, "local floor1 = math.min(1000, callerCap)", "1000ms rung-1 floor, caller-smaller always wins");
  assert.ok(!serializerBlock.includes("math.max(200, allocMs)"), "old 200ms floor override deleted (A3 §1.6)");
  has(serializerBlock, "if remainingMs <= 0 then", "hard budget cutoff -> counted placeholder degradation");
  assert.ok(!serializerBlock.includes("if allocMs < 20 then"), "no fair-share early skip (would skip all modules before dedupe)");
  // Streamed string columns + bounded sink slices (giant Source column fix).
  has(serializerBlock, "siEmitChunkHeader(ctx, \"PROP\", totalLen)", "streamed PROP header with precomputed length");
  has(serializerBlock, 'encodeType == "01" or encodeType == "1d"', "string columns streamed");
  has(serializerBlock, "res ~= false", "executor write false-return treated as failure");
  has(serializerBlock, "local function siWriteSlice", "single checked write path");
  // Live fix: FS yieldSlice must truly yield (waitSeconds(0) is a no-op
  // busy-spin that starved the decompile race child threads).
  has(serializerBlock, "pcall(function() TASK.wait() end)", "yieldSlice performs a real TASK.wait()");
  assert.ok(!serializerBlock.includes("return function() waitSeconds(0) end"), "no no-op yieldSlice");
  has(serializerBlock, 'saveinstance: source unavailable (reason=', "frozen placeholder shape");
  has(serializerBlock, '"server_only"', "server_only placeholder reason");
  has(serializerBlock, '"decompile_unavailable"', "decompile_unavailable reason");
  for (const reason of ['"decompile_timeout_budget_exhausted"', '"decompile_timeout_alloc_exceeded"', '"decompile_timeout_orphan_gate"', '"decompile_timeout_race"']) {
    has(serializerBlock, reason, `split timeout reason ${reason}`);
  }
  assert.ok(!serializerBlock.includes('placeholder("decompile_timeout")'), "no bare decompile_timeout placeholder (A3 §1.5)");
  has(serializerBlock, '"decompile_failed"', "decompile_failed reason");
  has(serializerBlock, '"noscripts"', "noscripts reason");
  has(serializerBlock, "scripts.serverAbsent", "serverAbsent count");
  has(serializerBlock, "scripts.bytecodeStored", "bytecodeStored count");
  has(serializerBlock, "scriptsOpt.saveBytecodeIfNoDecompile == true", "bytecode strictly opt-in");
  has(serializerBlock, "ctx.bytecodeMode = ctx.saveBytecode", "bytecode mode requires explicit opt-in");
});

test("decompiler header swap: strip attribution comments, prepend Roblox-MCP header", () => {
  has(serializerBlock, "-- Decompiled by Roblox-MCP (github.com/Code-Leafy/Roblox-MCP, MIT)", "our header");
  has(serializerBlock, "siSwapDecompilerHeader", "swap helper present");
  has(serializerBlock, "local srcOut = siSwapDecompilerHeader(packed[2])", "applied only on decompile success");
  has(serializerBlock, 'return srcOut, "decompiled"', "header-swapped source returned (and dedupe-stored)");
  // Strip patterns: decompiled / executor names / timing; max 3 comment lines.
  for (const pat of ['"decompiled"', '"frost"', '"synapse"', '"krnl"', '"fluxus"', '"delta"', '"solara"', '"wave"', '"codex"', '"instrumentality"']) {
    has(serializerBlock, pat, `strip pattern ${pat}`);
  }
  has(serializerBlock, 'for _ = 1, 3 do', "at most 3 leading lines inspected");
  has(serializerBlock, 'if string.sub(trimmed, 1, 2) ~= "--" then break end', "non-comment first lines never stripped");
});

test("no remote decompiler egress anywhere in the serializer section", () => {
  assert.ok(!serializerBlock.includes("lua.expert"), "no lua.expert endpoint");
  assert.ok(!serializerBlock.includes('resolveName("request")'), "no request() decompiler path");
  assert.ok(!serializerBlock.includes('resolveName("http_request")'), "no http_request decompiler path");
  assert.ok(!serializerBlock.includes("HttpPost"), "no HttpPost egress");
});

// ---------------------------------------------------------------------------
// Transport (D6/D7, section 5): FS slices primary, chunk fallback, /log
// ---------------------------------------------------------------------------
test("FS-slice transport writes DIRECTLY to final .rbxl/.rbxm path (user fix)", () => {
  has(serializerBlock, 'resolveName("writefile")', "writefile scan-gated");
  has(serializerBlock, 'resolveName("appendfile")', "appendfile scan-gated");
  has(serializerBlock, 'resolveName("makefolder")', "makefolder scan-gated");
  has(serializerBlock, "ctx.artifactPath = hint .. ext", "final path is hint..ext (.rbxl/.rbxm)");
  assert.ok(!serializerBlock.includes('".partial"'), "no .partial suffix anywhere in serializer");
  has(serializerBlock, 'resolveName("delfile")', "failure cleanup scan-gated delfile");
  has(serializerBlock, "if exists then", "partial path reported only when file exists");
  has(serializerBlock, "SI_JOB_CHUNK_MAX = 2097152", "2 MiB raw chunk cap");
  has(chunkBlock, "dataB64", "chunk result carries dataB64");
  has(chunkBlock, "chunkCursor", "chunk cursor returned");
  has(serializerBlock, "siB64Encode", "pure-Luau base64 for chunk transport");
});

test("progress rides existing /log as structured saveinstance_progress", () => {
  has(serializerBlock, '"saveinstance_progress"', "progress kind");
  has(serializerBlock, 'httpPostJson, "/log"', "progress posted to existing /log endpoint");
  has(serializerBlock, "instancesDone", "progress instancesDone");
  has(serializerBlock, "bytesWritten", "progress bytesWritten");
});

// ---------------------------------------------------------------------------
// XML diagnostic mode (section 1.2)
// ---------------------------------------------------------------------------
test("XML mode emits roblox/Item shape with RBX referents", () => {
  has(serializerBlock, '<roblox version="4">', "xml root");
  has(serializerBlock, 'referent="RBX', "xml Item referent scheme");
  has(serializerBlock, "<SharedStrings>", "xml shared strings block");
  has(serializerBlock, '"xml"', "xml format branch");
});

// ---------------------------------------------------------------------------
// B1 fidelity wave (A1 Content 0x22, A2 AttributesSerialize, A3 Terrain)
// ---------------------------------------------------------------------------
// Reference encoders below mirror the Lua encoders operation-for-operation
// and are asserted against the PUBLISHED hex vectors in the A-docs, so a
// wrong vector (or a wrong mental model of the layout) fails here. The Lua
// side itself is pinned by substring asserts (no Luau runtime in CI).

function u32le(n: number): Buffer {
  const b: Buffer = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
}
function strBytes(s: string): Buffer {
  return Buffer.concat([u32le(Buffer.byteLength(s, "utf8")), Buffer.from(s, "utf8")]);
}
function contentColumnHex(values: string[]): string {
  // A1 §2.1: SourceTypes zigzag (0->0, 1->2) as BE u32 lane-interleaved by
  // byte lane, then UriCount + per-Uri strings, ObjectCount=0, External=0.
  const be: number[][] = values.map((v: string): number[] => {
    const t: number = v === "" ? 0 : 2;
    return [(t >>> 24) & 255, (t >>> 16) & 255, (t >>> 8) & 255, t & 255];
  });
  const parts: Buffer[] = [];
  const lanes: number[] = [];
  for (let b = 0; b < 4; b++) for (let i = 0; i < be.length; i++) lanes.push(be[i][b]);
  parts.push(Buffer.from(lanes));
  const uris: string[] = values.filter((v: string): boolean => v !== "");
  parts.push(u32le(uris.length));
  for (const u of uris) parts.push(strBytes(u));
  parts.push(u32le(0), u32le(0));
  return Buffer.concat(parts).toString("hex");
}

test("A1 Content 0x22 vectors V1-V10 reproduce the published hex", () => {
  const spawn = "rbxasset://textures/SpawnLocation.png";
  const gui = "rbxasset://textures/ui/GuiImagePlaceholder.png";
  const vectors: Array<[string, string[]]> = [
    ["00000000000000000000000000000000", [""]],
    ["00000002010000002500000072627861737365743a2f2f74657874757265732f537061776e4c6f636174696f6e2e706e670000000000000000", [spawn]],
    ["000000020100000010000000726278617373657469643a2f2f3132330000000000000000", ["rbxassetid://123"]],
    ["00000002010000001900000068747470733a2f2f6578616d706c652e636f6d2f612e706e670000000000000000", ["https://example.com/a.png"]],
    ["0000000000000002010000002500000072627861737365743a2f2f74657874757265732f537061776e4c6f636174696f6e2e706e670000000000000000", ["", spawn]],
    ["000000000000000000020200020000002e00000072627861737365743a2f2f74657874757265732f75692f477569496d616765506c616365686f6c6465722e706e672500000072627861737365743a2f2f74657874757265732f537061776e4c6f636174696f6e2e706e670000000000000000", [gui, spawn, ""]],
    ["0000000000000202020000000c00000072627861737365743a2f2f610e000000726278617373657469643a2f2f390000000000000000", ["rbxasset://a", "rbxassetid://9"]],
    // V8: middle value Object-degraded to None (source 0, no middle URI).
    ["000000000000000000020002020000000c00000072627861737365743a2f2f610e000000726278617373657469643a2f2f390000000000000000", ["rbxasset://a", "", "rbxassetid://9"]],
    ["000000020100000011000000726278617373657469643a2f2f313333370000000000000000", ["rbxassetid://1337"]],
    ["000000000000000000000000000000000000000000000000", ["", "", ""]],
    // Sky single-face spot checks (A1 §5): moon + sun defaults.
    ["00000002010000001700000072627861737365743a2f2f736b792f6d6f6f6e2e6a70670000000000000000", ["rbxasset://sky/moon.jpg"]],
    ["00000002010000001600000072627861737365743a2f2f736b792f73756e2e6a70670000000000000000", ["rbxasset://sky/sun.jpg"]],
  ];
  for (const [hex, values] of vectors) {
    assert.equal(contentColumnHex(values), hex, `Content vector for ${JSON.stringify(values)}`);
  }
  // Framed PROP example (A1 §5): Decal TextureContent, V5 values, classId 0.
  const framed: string =
    "50524f50" + "00000000" + "54000000" + "00000000" + "00000000" +
    "0e000000" + Buffer.from("TextureContent", "utf8").toString("hex") + "22" +
    contentColumnHex(["", spawn]);
  assert.equal(
    framed,
    "50524f50000000005400000000000000000000000e00000054657874757265436f6e74656e74220000000000000002010000002500000072627861737365743a2f2f74657874757265732f537061776e4c6f636174696f6e2e706e670000000000000000",
    "framed PROP chunk example",
  );
});

test("A1 Content loader wiring: normalizer, column branch, no whole-prop skip", () => {
  has(serializerBlock, "local function siContentNormalize(v, ctx)", "single Content normalizer");
  has(serializerBlock, 'typeofSafe(v) == "Content"', "typeof==Content gate before field reads");
  has(serializerBlock, "return v.SourceType", "pcall SourceType read");
  has(serializerBlock, "return v.Uri", "pcall Uri read");
  has(serializerBlock, 'stName == "Object" or stName == "External"', "Object/external degrade branch");
  has(serializerBlock, "tier2Deferred.content = (ctx.skipped.tier2Deferred.content or 0) + 1", "per-value Object counter");
  has(serializerBlock, '"rbxassetid://" .. tostring(math.floor(v))', "Int64 legacy -> rbxassetid URI");
  has(serializerBlock, 'elseif typeId == "22" then', "siEncodeColumn 22 branch");
  has(serializerBlock, "siInterleave(trans, 4)", "lane-interleaved SourceTypes");
  has(serializerBlock, "siU32LE(#uris)", "UriCount field");
  // Removed behaviour (A1 §4): whole-prop Tier-2 skips must be gone.
  assert.ok(!serializerBlock.includes("tier2Deferred.content = (ctx.skipped.tier2Deferred.content or 0) + #info.refs"), "binary whole-prop skip deleted");
  assert.ok(!serializerBlock.includes('"<ContentId" .. nameAttr .. "><url>"'), "XML legacy ContentId element deleted for 0x22");
  has(serializerBlock, '"<Content" .. nameAttr .. "><uri>"', "XML Content uri form");
  has(serializerBlock, '"<Content" .. nameAttr .. "><null></null></Content>"', "XML Content null form");
  has(serializerBlock, "siContentNormalize(v, ctx)", "normalize-before-compare in readColumnValue");
  has(serializerBlock, 'typeId == "01" or typeId == "1c" or typeId == "1d" or typeId == "1f" or typeId == "22"', "siZeroForType explicit 22 branch");
});

test("A1 DB: 23+ Content classes added, Sky x8, PackageLink alias, Decal guard", () => {
  const added = [
    "AnimationPlayer", "AudioPlayer", "BackpackItem", "BaseWrap", "CharacterMesh",
    "ClickDetector", "DragDetector", "FileMesh", "SpecialMesh", "ImageHandleAdornment",
    "InputBinding", "MaterialVariant", "Mouse", "PackageLink", "Pants",
    "ParticleEmitter2D", "ScreenshotHud", "Shirt", "ShirtGraphic", "SurfaceAppearance",
    "TerrainDetail", "TextDocument", "VideoPlayer", "WrapLayer", "WrapTextureTransfer",
  ];
  for (const cls of added) has(dbBlock, `["${cls}"]`, `DB contains added Content class ${cls}`);
  // Superclass-chain ancestors needed for merged props to reach Instance.
  for (const cls of ["CharacterAppearance", "Clothing", "DataModelMesh", "HandleAdornment", "PVAdornment", "GuiBase3d"]) {
    has(dbBlock, `["${cls}"]`, `DB contains chain ancestor ${cls}`);
  }
  for (const face of ["MoonTextureContent", "SkyboxBackContent", "SkyboxDownContent", "SkyboxFrontContent", "SkyboxLeftContent", "SkyboxRightContent", "SkyboxUpContent", "SunTextureContent"]) {
    has(dbBlock, `{"${face}","22"}`, `Sky face ${face}`);
  }
  for (const prop of ["ColorMapContent", "EmissiveMaskContent", "MetalnessMapContent", "NormalMapContent", "RoughnessMapContent", "TexturePackContent"]) {
    has(dbBlock, `{"${prop}","22"}`, `SurfaceAppearance map ${prop}`);
  }
  has(dbBlock, '["FileMesh"]={0,"DataModelMesh",{{"MeshContent","22"},{"TextureContent","22"}}}', "FileMesh row");
  has(dbBlock, '["SpecialMesh"]={0,"FileMesh",{{"MeshType","12"}}}', "SpecialMesh merges FileMesh Content");
  has(dbBlock, '{"PackageContentSerialize","22","PackageContent",1}', "PackageLink SerializesAs alias row");
  // Decal double-emit verdict: patches/decal.yml has no TexturePack entry,
  // so the 0x01 string row is suppressed; only TexturePackContent remains.
  assert.ok(!dbBlock.includes('{"TexturePack","01"}'), "Decal.TexturePack 0x01 suppressed (no double-emit)");
  has(dbBlock, '{"TexturePackContent","22"}', "Decal TexturePackContent retained");
  has(dbBlock, "patches/decal.yml", "Decal verdict evidence recorded in DB comment");
  has(serializerBlock, "Decal.TexturePack double-emit guard", "merge-layer TexturePack guard");
  has(serializerBlock, "hasPackContent", "merge guard detects TexturePackContent");
  // Legacy migration sources never emit twice (A1 §1.3): spot-check rows.
  const decalLine: string = dbBlock.split("\n").find((l: string): boolean => l.startsWith('["Decal"]')) ?? "";
  assert.ok(!decalLine.includes('{"Texture","01"}'), "Decal.Texture migration source absent");
  const soundLine: string = dbBlock.split("\n").find((l: string): boolean => l.startsWith('["Sound"]')) ?? "";
  assert.ok(!soundLine.includes('{"SoundId"'), "Sound.SoundId migration source absent");
  // 89 wire Content rows total (A1 §1.1 inventory), DB still under gate.
  assert.equal((dbBlock.match(/"22"/g) ?? []).length, 89, "89 serialized Content rows");
});

function f32le(v: number): Buffer {
  const b: Buffer = Buffer.alloc(4);
  b.writeFloatLE(v, 0);
  return b;
}
function f64le(v: number): Buffer {
  const b: Buffer = Buffer.alloc(8);
  b.writeDoubleLE(v, 0);
  return b;
}
function attrEntry(name: string, id: number, payload: Buffer): Buffer {
  return Buffer.concat([strBytes(name), Buffer.from([id]), payload]);
}
function attrBlob(entries: Buffer[]): Buffer {
  return Buffer.concat([u32le(entries.length), ...entries]);
}

test("A2 AttributesSerialize vectors reproduce the published blob hex", () => {
  // Empty: zero bytes blob (propval = u32le(0)).
  assert.equal(attrBlob([]).subarray(4).toString("hex"), "", "no entries -> empty blob form");
  assert.equal(strBytes("").toString("hex"), "00000000", "empty propval");
  const cases: Array<[string, Buffer]> = [
    ["0100000004000000466c61670301", attrBlob([attrEntry("Flag", 0x03, Buffer.from([1]))])],
    ["01000000080000004772656574696e67020500000048656c6c6f", attrBlob([attrEntry("Greeting", 0x02, strBytes("Hello"))])],
    ["01000000060000004e756d62657206000000000000f83f", attrBlob([attrEntry("Number", 0x06, f64le(1.5))])],
    ["010000000400000054696e740f00000000cdcccc3e0000803f", attrBlob([attrEntry("Tint", 0x0F, Buffer.concat([f32le(0), f32le(102 / 255), f32le(1)]))])],
    ["010000000400000053697a65090000f642c8010000", attrBlob([attrEntry("Size", 0x09, Buffer.concat([f32le(123), u32le(456)]))])],
    ["0100000003000000506f730a0000803f020000000000404004000000", attrBlob([attrEntry("Pos", 0x0A, Buffer.concat([f32le(1), u32le(2), f32le(3), u32le(4)]))])],
    ["0100000006000000426f756e64731c000020410000a0410000f04100002042", attrBlob([attrEntry("Bounds", 0x1C, Buffer.concat([f32le(10), f32le(20), f32le(30), f32le(40)]))])],
    ["01000000060000004f666673657411000020410000a0410000f041", attrBlob([attrEntry("Offset", 0x11, Buffer.concat([f32le(10), f32le(20), f32le(30)]))])],
    ["010000000500000044656c746110000020410000a041", attrBlob([attrEntry("Delta", 0x10, Buffer.concat([f32le(10), f32le(20)]))])],
    ["010000000500000053686164650eec030000", attrBlob([attrEntry("Shade", 0x0E, u32le(1004))])],
    ["010000000500000052616e67651b000020410000a041", attrBlob([attrEntry("Range", 0x1B, Buffer.concat([f32le(10), f32le(20)]))])],
    ["01000000030000004d617415080000004d6174657269616c02000000", attrBlob([attrEntry("Mat", 0x15, Buffer.concat([strBytes("Material"), u32le(2)]))])],
    // CFrame B1 v1 emitted form: position f32s, rotation id 0x00, identity 3x3.
    ["01000000090000005472616e73666f726d140000803f0000004000004040000000803f0000000000000000000000000000803f0000000000000000000000000000803f",
      attrBlob([attrEntry("Transform", 0x14, Buffer.concat([
        f32le(1), f32le(2), f32le(3), Buffer.from([0]),
        f32le(1), f32le(0), f32le(0), f32le(0), f32le(1), f32le(0), f32le(0), f32le(0), f32le(1),
      ]))])],
    // NumberSequence inner order: Envelope, Time, Value per keypoint.
    ["01000000030000005365711703000000000000000000000000000000000000000000003f0000803f0000003f0000803f0000803f",
      attrBlob([attrEntry("Seq", 0x17, Buffer.concat([
        u32le(3),
        f32le(0), f32le(0), f32le(0),
        f32le(0), f32le(0.5), f32le(1),
        f32le(0.5), f32le(1), f32le(1),
      ]))])],
    // ColorSequence: Envelope written 0, then Time, then Color3.
    ["010000000400000043536571190100000000000000000000000000803f0000000000000000",
      attrBlob([attrEntry("CSeq", 0x19, Buffer.concat([
        u32le(1), f32le(0), f32le(0), f32le(1), f32le(0), f32le(0),
      ]))])],
    // Multi sorted: Alpha (Float64) before Zebra (Bool) regardless of insert order.
    ["0200000005000000416c70686106000000000000f83f050000005a656272610301",
      attrBlob([
        attrEntry("Alpha", 0x06, f64le(1.5)),
        attrEntry("Zebra", 0x03, Buffer.from([1])),
      ])],
  ];
  for (const [hex, blob] of cases) {
    assert.equal(blob.toString("hex"), hex, `Attributes vector ${hex.slice(0, 24)}...`);
  }
});

test("A2 AttributesSerialize loader wiring: gate, injection, counters, no enumeration count", () => {
  has(serializerBlock, "local function siEncodeAttributes(inst, ctx)", "attributes encoder");
  has(serializerBlock, 'type(safeIndex(inst, "GetAttributes")) == "function"', "GetAttributes typeof gate");
  has(serializerBlock, "ctx.attrApi", "gate cached once per export");
  has(serializerBlock, "siBuffer ~= nil", "buffer gate for f32/f64 LE");
  has(serializerBlock, 'if next(dict) == nil then return "" end', "zero-attribute fast path");
  has(serializerBlock, "table.sort(keys)", "sorted-name deterministic encoding");
  has(serializerBlock, "local function snum(x)", "strict numeric reads (never zero-fill)");
  for (const id of ["0x02", "0x03", "0x06", "0x09", "0x0A", "0x0E", "0x0F", "0x10", "0x11", "0x14", "0x15", "0x17", "0x19", "0x1B", "0x1C", "0x21"]) {
    has(serializerBlock, `string.char(${id})`, `inner type ${id}`);
  }
  has(serializerBlock, "bumpUnsupported(tv)", "unsupported values counted by typeof, never cast");
  has(serializerBlock, "detail.capped.count", "512-attribute cap counter");
  has(serializerBlock, "detail.capped.stringBytes", "1 MiB string cap counter");
  has(serializerBlock, "detail.capped.keypoints", "4096-keypoint cap counter");
  has(serializerBlock, "> 512", "attribute count cap");
  has(serializerBlock, "> 1048576", "string-ish value cap");
  has(serializerBlock, "> 4096", "keypoint cap");
  has(serializerBlock, "attrsEncoded", "attrsEncoded counter");
  // Merge-layer injection + readColumnValue integration (A2 §5.1/5.2).
  has(serializerBlock, 'result.props[#result.props + 1] = { "AttributesSerialize", "01" }', "merge-layer AttributesSerialize injection");
  has(serializerBlock, 'if serial == "AttributesSerialize" then', "readColumnValue special case");
  has(serializerBlock, "pcall(siEncodeAttributes, inst, ctx)", "encoder pcall-wrapped at call site");
  has(serializerBlock, 'return blob, true, "1d"', "XML eff-type BinaryString");
  has(serializerBlock, 'return blob, true, "01"', "binary eff-type String");
  // Enumeration-time counting deleted (A2 §5.4): no per-child GetAttributes.
  assert.ok(!serializerBlock.includes("kid:GetAttributes()"), "enumeration GetAttributes counting removed");
  assert.ok(!serializerBlock.includes("if hasAny then ctx.skipped.attributes"), "old enumeration semantics removed");
});

test("A3 Terrain: classic grids passthrough pinned, expanded/materialColors honestly counted", () => {
  const terrainLine: string = dbBlock.split("\n").find((l: string): boolean => l.startsWith('["Terrain"]')) ?? "";
  has(terrainLine, '{"SmoothGrid","01",1}', "SmoothGrid classic passthrough");
  has(terrainLine, '{"PhysicsGrid","01",1}', "PhysicsGrid classic passthrough");
  has(terrainLine, '{"Materials","1c",1}', "Materials passthrough");
  assert.ok(!terrainLine.includes("VoxelGridAssetContentMap"), "expanded 0x23 never emitted");
  assert.ok(!terrainLine.includes("MaterialColors"), "MaterialColors never emitted");
  assert.ok(!serializerBlock.includes('typeId == "23"'), "no faked 0x23 encoder");
  has(serializerBlock, "tier2Deferred.materialColors", "MaterialColors skipped counter (unverified type id)");
  has(serializerBlock, "tier2Deferred.terrainExpanded", "expanded terrain skipped counter (opaque 0x23)");
  has(serializerBlock, 'pcall(ctx.hiddenFn, kid, "VoxelGridAssetContentMap")', "expanded presence hidden probe");
  has(serializerBlock, "terrainExpanded or 0) > 0", "expanded loss marks export incomplete");
  has(serializerBlock, "materialColors or 0) > 0", "MaterialColors loss marks export incomplete");
});

// Stall fix (B3 live stall at ModuleScript column): raced dedupe key,
// viable budget floor with placeholder degradation, orphan cap, and
// oldest-half cache eviction so clone-heavy collections finish.
// Placeholder fix: cheap template key (relative path under Player/root)
// engages dedupe on per-player clones without per-instance bytecode+hash
// keying on the hot path; verify-on-hit via raced bytecode identity.
test("template dedupe: cheap relative-path key, verified reuse, unsafe marking", () => {
  has(serializerBlock, "local function siTemplateKeyFor()", "template key builder");
  has(serializerBlock, 'instanceClass(parent) == "Player"', "key stops at Player ancestor (clones share relative path)");
  has(serializerBlock, 'return className .. "|" .. table.concat(parts, "/")', "key is class + relative path");
  has(serializerBlock, "local function siFetchBcIdentity()", "raced bytecode identity fetch");
  has(serializerBlock, "ctx.scripts.templateHits", "template hit counter");
  has(serializerBlock, "ctx.scriptTemplateUnsafe[templateKey] = true", "verify mismatch marks template unsafe");
  has(serializerBlock, "siStoreCache(templateCacheKey)", "template entries share bounded cache");
  has(serializerBlock, "ctx.scriptTemplateMeta[templateKey] = { bcLen = storeBcLen, bcHash = storeBcHash }", "template verify metadata stored");
  has(serializerBlock, "local remainingUniques = math.max(1, math.floor(remainingScripts * ratio))", "budget allocated by unique estimate");
  has(serializerBlock, "ctx.cryptHashWorks", "crypt.hash usability probed for verify hashes");
  assert.ok(!serializerBlock.includes("ctx.scriptDedupe = {}\n            ctx.scriptDedupeBytes = 0"), "no wholesale cache clear on clone path");
});

test("stall fix: raced dedupe key, orphan cap, budget floor, heartbeat column", () => {
  has(serializerBlock, "local function raceSpawn(fn, timeoutMs, pool)", "pooled bounded race helper (A3 §1.2)");
  has(serializerBlock, "local function pruneOrphans(pool)", "per-pool orphan pruning");
  has(serializerBlock, "ctx.scriptOrphansKey", "key/fetch orphan pool");
  has(serializerBlock, "ctx.scriptOrphansDecompile", "decompile orphan pool");
  has(serializerBlock, "orphans[#orphans + 1] = state", "timed-out threads registered in their pool");
  has(serializerBlock, "local function drainWait(pool)", "bounded drain-wait replaces placeholder-skip (A3 §1.1)");
  assert.ok(!serializerBlock.includes("pruneOrphans() >= 4"), "old shared-pool instant gate deleted");
  has(serializerBlock, "if remainingMs <= 0 then", "exhausted hard budget -> counted placeholder, no spawn");
  has(serializerBlock, "ctx.currentColumn = cn .. \".\" .. serial", "progress heartbeat names current column");
  has(serializerBlock, "msg.column = ctx.currentColumn", "progress message carries column");
  has(serializerBlock, "msg.scriptsDone", "progress message carries decompiled/dedup count");
  assert.ok(!serializerBlock.includes("math.max(25, allocMs)"), "old 25ms starvation floor removed");
});

// ---------------------------------------------------------------------------
// Fidelity2 B1 (A3 frozen design): UniqueId omission, SSTR real MD5,
// Terrain regression pin, readability (no beautify on stored artifact)
//
// UniqueId fixture: JS reference model of the Lua emit-time filter --
// a 0x1f PROP is omitted only when EVERY value is provably zero (""
// is the siZeroForType zero form; hex-stripped all-'0' is zero; anything
// else, incl. unparseable non-empty, is non-zero -> emits). The Lua
// formula is substring-pinned below, so model counts tie to the loader.
// ---------------------------------------------------------------------------
function refUniqueIdIsZero(v: string): boolean {
  if (v === "") return true;
  const hex: string = v.replace(/[^0-9a-fA-F]/g, "").toLowerCase();
  if (hex === "") return false;
  return [...hex].every((c: string): boolean => c === "0");
}

test("B1 UniqueId omission: fixture counts (mixed zero/non-zero), bytesSaved formula", () => {
  const classes: Array<{ refs: number; props: Array<[string, string[]]> }> = [
    { refs: 3, props: [["UniqueId", ["", "", ""]], ["HistoryId", ["00000000000000000000000000000000", "", ""]]] },
    { refs: 2, props: [["UniqueId", ["", ""]], ["HistoryId", ["", "9e107d9d372bb6826bd81d3542a419d6"]]] },
  ];
  let propsOmitted = 0;
  let valuesOmitted = 0;
  let bytesSaved = 0;
  for (const cls of classes) {
    for (const [serial, values] of cls.props) {
      if (values.every(refUniqueIdIsZero)) {
        propsOmitted += 1;
        valuesOmitted += values.length;
        bytesSaved += 16 + 4 + 4 + serial.length + 1 + 16 * values.length;
      }
    }
  }
  assert.equal(propsOmitted, 3, "Folder UniqueId+HistoryId and Part UniqueId omitted; Part HistoryId kept (non-zero)");
  assert.equal(valuesOmitted, 8, "3+3+2 values omitted");
  assert.equal(bytesSaved, 81 + 82 + 65, "16B hdr + 4+4+#serial+1 + 16 bytes/value per A3 §1.6 (UniqueId=8ch, HistoryId=9ch)");
  // Loader formula + counters pinned textually (same arithmetic).
  has(serializerBlock, "16 + 4 + 4 + #serial + 1 + 16 * #values", "bytesSaved on-disk formula");
  has(serializerBlock, "om.propsOmitted = om.propsOmitted + 1", "propsOmitted counter");
  has(serializerBlock, "om.valuesOmitted = om.valuesOmitted + #values", "valuesOmitted counter");
  has(serializerBlock, "om.chunksOmitted = om.chunksOmitted + 1", "chunksOmitted counter (A3 vocab)");
  has(serializerBlock, "om.instancesAffected = om.instancesAffected + #values", "instancesAffected counter (A3 vocab)");
  has(serializerBlock, "om.bytesSaved = om.bytesSaved +", "bytesSaved counter");
  has(serializerBlock, "local function siUniqueIdIsZero(v)", "provably-zero gate");
  has(serializerBlock, 'if s == "<unprintable>" then return false end', "unprintable is conservatively non-zero (never omitted)");
});

test("B1 UniqueId omission: default OFF, emit-time only (no siMergedProps poisoning), binary-only", () => {
  has(serializerBlock, "ctx.omitZeroUniqueIds = p.omitZeroUniqueIds == true", "export option omitZeroUniqueIds, default OFF (zero-write)");
  has(serializerBlock, '"omitZeroUniqueIds"', "nested options payload key propagates the flag");
  has(serializerBlock, 'if ctx.omitZeroUniqueIds and typeId == "1f"', "emit-time filter guard on 0x1f columns");
  has(serializerBlock, "if not siUniqueIdIsZero(values[vi]) then omitThisProp = false break end", "any non-zero value keeps the PROP");
  has(serializerBlock, "uniqueIdOmission = ctx.uniqueIdOmission", "result envelope carries uniqueIdOmission always");
  // No cache poisoning: the merge layer must never see the flag (its
  // per-class cache is shared across exports with different flags).
  const mergedBlock: string = sliceBetween("local function siMergedProps(className)", "local function siReadPropValue");
  assert.ok(!mergedBlock.includes("omitZeroUniqueIds"), "siMergedProps untouched by the flag");
  assert.ok(!mergedBlock.includes("uniqueIdOmission"), "no omission state in merge layer");
  // Filter sits at emission: after INST chunks, inside the PROP loop.
  const guardIdx: number = serializerBlock.indexOf('ctx.omitZeroUniqueIds and typeId == "1f"');
  const instIdx: number = serializerBlock.indexOf('siEmitChunk(ctx, "INST"');
  assert.ok(guardIdx > instIdx && instIdx > 0, "filter runs in the binary PROP emission loop");
  // Binary-only: XML records xmlIgnored once and keeps <UniqueId> elements.
  has(serializerBlock, "ctx.uniqueIdOmission.xmlIgnored = 1", "XML path records the flag as ignored");
  assert.ok(!serializerBlock.includes('serial == "UniqueId" and ctx.omitZeroUniqueIds'), "no XML-side omission branch");
});

test("B1 SSTR real MD5: vectors reproduce, probe-once shapes, counters, zero fallback", () => {
  // Published vectors (A3 §2.5) verified against node:crypto.
  assert.equal(createHash("md5").update("").digest("hex"), "d41d8cd98f00b204e9800998ecf8427e", "MD5 empty vector");
  assert.equal(createHash("md5").update("abc").digest("hex"), "900150983cd24fb0d6963f7d28e17f72", "MD5 abc vector");
  has(serializerBlock, '"d41d8cd98f00b204e9800998ecf8427e"', "loader carries empty-string vector");
  has(serializerBlock, '"900150983cd24fb0d6963f7d28e17f72"', "loader carries abc vector");
  // Probe-once, scan-gated, three call shapes (md5 / no-algo default / MD5).
  has(serializerBlock, "local function siSstrProbe()", "single probe function");
  has(serializerBlock, 'resolveName("crypt.hash")', "crypt.hash scan-gated (presence tier)");
  has(serializerBlock, '{ algo = "md5", modeRaw = "md5-raw", modeHex = "md5-hex" }', "md5 shape");
  has(serializerBlock, '{ algo = nil, modeRaw = "md5-default-raw", modeHex = "md5-default-hex" }', "no-algo default shape");
  has(serializerBlock, '{ algo = "MD5"', "uppercase-algo shape");
  has(serializerBlock, 'ctx.sstrHashReason = "probe-mismatch"', "probe-mismatch deviation reason");
  has(serializerBlock, 'ctx.sstrHashReason = "no-fn"', "no-fn deviation reason");
  has(serializerBlock, 'ctx.sstrHashReason = "ok"', "ok reason on probe success");
  // Both-vector byte equality is the acceptance rule (kills sha256 default).
  has(serializerBlock, "if raw == nil or raw ~= expected then shapeOk = false break end", "vector byte-equality gate");
  // Gate change: old #sstrList>1 unreachable gate deleted; no fabricated entries.
  assert.ok(!serializerBlock.includes("#ctx.sstrList > 1"), "old >1 gate removed (probe decides, A3 §2.3)");
  has(serializerBlock, 'sstrRegister("")', "seed empty entry only -- nothing fabricated");
  // Hash once per unique string at emit, probed shape, failure-counted.
  has(serializerBlock, "local function siSstrHash(s)", "single-shape emit hasher");
  has(serializerBlock, "siSstrHash(ctx.sstrList[i])", "hash once per deduped SSTR entry");
  assert.ok(!serializerBlock.includes("siMd5Bytes"), "old per-string re-probing helper deleted");
  has(serializerBlock, "ctx.sstrHashFailures = (ctx.sstrHashFailures or 0) + 1", "per-string failure counter");
  // Counters + envelope (additive; sstrHash vocabulary unchanged).
  for (const field of ["sstrHashMode = ctx.sstrHashMode", "sstrHashReason = ctx.sstrHashReason", "sstrHashFailures = ctx.sstrHashFailures", "sstrHashMs = ctx.sstrHashMs", "cryptHashResolved = ctx.cryptHashFn ~= nil"]) {
    has(serializerBlock, field, `envelope field ${field}`);
  }
  has(serializerBlock, 'ctx.sstrHashMode = "none"', "none mode retained on probe failure");
  has(serializerBlock, 'string.rep("\\0", 16)', "zero-hash fallback retained");
});

test("B1 readability/Terrain pins: no beautify on stored artifact, SI header exemption intact, no fake 0x23", () => {
  // A4 verdict (c): never beautify the stored .rbxl artifact in-loader.
  assert.ok(!serializerBlock.includes("beautify"), "loader serializer never beautifies stored bytes");
  // cleanupDecompiled exemption (landed in src/analyze/beautify.ts, prior
  // wave): the loader-side half of that contract is the exact header
  // the exemption regex protects -- pin it here so a header edit
  // cannot silently void the exemption.
  has(serializerBlock, 'local SI_SOURCE_HEADER = "-- Decompiled by Roblox-MCP (github.com/Code-Leafy/Roblox-MCP, MIT)', "SI header (cleanup-exempt)");
  // Terrain: classic passthrough rows stay; expanded/materialColors stay
  // honest tier2Deferred counters (full Terrain test above); no 0x23 row.
  const terrainLine: string = dbBlock.split("\n").find((l: string): boolean => l.startsWith('["Terrain"]')) ?? "";
  assert.ok(!terrainLine.includes('"23"'), "no 0x23 type row on Terrain");
  assert.ok(!terrainLine.includes("VoxelGridAssetContentMap"), "expanded grid never a DB row");
});

test("B1 dedupe/budget: hash key, bounded cache, streamed emission preserved", () => {
  has(serializerBlock, 'resolveName("getscripthash")', "getscripthash scan-gated");
  has(serializerBlock, '"h:" .. tostring(h)', "getscripthash key form");
  has(serializerBlock, '"b:" .. h2', "bytecode-hash fallback key form");
  has(serializerBlock, 'pcall(ctx.cryptHashFn, bc0, "md5")', "bytecode md5 fallback");
  has(serializerBlock, "ctx.scriptDedupeOrder", "dedupe insertion order for oldest-first eviction");
  has(serializerBlock, "ctx.scriptOrphans", "timed-out decompile/key orphan registry");
  has(serializerBlock, "local cap1 = callerCap", "rung-1 budget cap (A3 §1.6)");
  has(serializerBlock, "siEmitChunkHeader(ctx, \"PROP\", totalLen)", "streamed string-column emission preserved");
  has(serializerBlock, "siSinkEmit(ctx, siStrBytes(tostringSafe(values[vi])))", "per-value streamed spool (no retaining all sources)");
});

// ---------------------------------------------------------------------------
// Bytecode recovery B1 (A1 §6 knobs, A2 embed contract, A3 §§1-2 frozen):
// drain-wait orphan gate with separate pools + cache-before-gate pipeline,
// split timeout reasons + envelope counters + duration histogram, negative
// cache, attempt estimator, post-enumeration rescale, retry ladder with
// bytecode-overload breaker, and roblox-mcp-bc-b64/v1 embed-on-failure.
// ---------------------------------------------------------------------------
const captureBlock: string = sliceBetween("local function siCaptureScript(inst, className, ctx)", "-- GENERATED from rojo-rbx/rbx-dom@");

test("B1 pipeline order: key -> dedupe -> negative -> template -> budget -> drain -> estimator -> ladder", () => {
  const order: Array<[string, string]> = [
    ["key stage", 'ctx.scripts.keySkippedOrphanGate'],
    ["negative hit", 'ctx.scriptNegative[dedupeKey]'],
    ["template stage", 'ctx.scriptTemplateSeen[templateKey] ='],
    ["budget stage", 'return emitFailurePlaceholder("decompile_timeout_budget_exhausted")'],
    ["drain gate", 'if not drainWait("decompile") then'],
    ["estimator increment", 'ctx.scriptAttemptedKeys[dedupeKey] = true'],
    ["ladder", 'local rungCaps = { cap1, cap2, cap3 }'],
  ];
  let prev = -1;
  for (const [label, marker] of order) {
    const idx: number = captureBlock.indexOf(marker);
    assert.ok(idx > prev, `${label} (${marker}) must follow the previous stage in siCaptureScript`);
    prev = idx;
  }
  // Cache-servable clones can never placeholder for orphan reasons: the
  // dedupe and negative hits both precede the drain gate.
  const dedupeIdx: number = captureBlock.indexOf("ctx.scriptDedupe[dedupeKey]");
  assert.ok(dedupeIdx > 0 && dedupeIdx < prev, "hash dedupe hit precedes the gate");
});

test("B1 drain-wait bounds + separate pools (500ms / 5s episode / <=120s export, cap 4)", () => {
  has(serializerBlock, "now0 + 500", "per-capture drain bound 500ms");
  has(serializerBlock, "episodeSince + 5000", "per-episode drain bound 5000ms");
  has(serializerBlock, "math.min(120000, math.floor(0.2 * ctx.timeBudgetMs))", "export drain budget <=120000 and 20% of effective budget");
  has(serializerBlock, "(ctx.timeBudgetMs or 0) - 250", "250ms hard-budget reserve in drain deadline");
  has(serializerBlock, "waitedMs = osClockMs() - waitStartMs", "drain wait charged from clock");
  has(serializerBlock, "ctx.scripts.drainWaits", "drainWaits counter");
  has(serializerBlock, "ctx.scripts.drainWaitMsTotal", "drainWaitMsTotal counter");
  has(serializerBlock, "ctx.scripts.drainWaitMsMax", "drainWaitMsMax counter");
  has(serializerBlock, "ctx.scripts.drainBudgetExhaustedEpisodes", "drainBudgetExhaustedEpisodes counter (once per episode)");
  has(serializerBlock, "ctx.scripts.orphanGateEpisodes", "orphanGateEpisodes counter");
  has(serializerBlock, "ctx.scripts.orphanPeakKey", "orphanPeakKey counter");
  has(serializerBlock, "ctx.scripts.orphanPeakDecompile", "orphanPeakDecompile counter");
  has(serializerBlock, 'raceSpawn(function()', "raced spawns");
  has(serializerBlock, '"key")', "key-pool races");
  has(serializerBlock, '"decompile")', "decompile-pool races");
  // Gate exhaustion emits the distinct reason, stores no negative entry.
  has(captureBlock, 'return emitFailurePlaceholder("decompile_timeout_orphan_gate")', "drain exhaustion reason at the pre-ladder gate (capture-before-placeholder)");
});

test("B1 split reasons + envelope counters (attempted, timeoutsByReason, mirrors, histogram)", () => {
  for (const field of [
    "attempted = 0", "attemptsTotal = 0", "attemptsByRung = { 0, 0, 0 }", "successesByRung = { 0, 0, 0 }",
    "timeoutsByReason = { alloc_exceeded = 0, budget_exhausted = 0, race = 0, orphan_gate = 0 }",
    "orphanSkipped = 0", "budgetSkipped = 0",
    "keyRaceTimeouts = 0", "keySkippedOrphanGate = 0", "templateSkippedDemoted = 0", "templateSkippedOrphanGate = 0",
    "negativeHits = 0", "negativeStores = 0", "negativeSkippedNoKey = 0",
    "bytecodeRetryAttempts = 0", "bytecodeRetrySuccess = 0", "bytecodeRetryUnsupported = 0",
    "bytecodeCaptured = 0", "bytecodeBytes = 0", "bytecodeInstances = 0", "bytecodeDedupeHits = 0", "bytecodeEncodeMs = 0",
    "bytecodeFetchTimeouts = 0", "bytecodeEncodeFailures = 0", "bytecodeSkippedOrphanGate = 0",
    "bytecodeCaptureUnavailable = 0", "bytecodeSkippedBudget = 0",
    "budgetRescaled = false",
  ]) {
    has(serializerBlock, field, `scripts envelope field ${field}`);
  }
  // Mirrors computed at envelope build from timeoutsByReason (no drift).
  has(serializerBlock, "ctx.scripts.orphanSkipped = tbr.orphan_gate or 0", "orphanSkipped mirror");
  has(serializerBlock, "ctx.scripts.budgetSkipped = (tbr.alloc_exceeded or 0) + (tbr.budget_exhausted or 0)", "budgetSkipped mirror");
  // Duration histogram: buckets + nearest-rank percentiles + censored count.
  for (const field of ["le25", "le100", "le250", "le500", "le1000", "le3000", "gt3000", "censoredTimeouts", "p50Ms", "p95Ms", "p99Ms"]) {
    has(serializerBlock, field, `histogram field ${field}`);
  }
  has(serializerBlock, "ctx.scripts.decompileDurationHistogram = hist", "histogram folded into scripts envelope");
  has(serializerBlock, "sampleDecompileDuration(raceDurMs)", "finished races sampled");
  has(serializerBlock, "ctx.decompileCensoredTimeouts = (ctx.decompileCensoredTimeouts or 0) + 1", "timed-out races censored, excluded from percentiles");
  // Reason mapping lives in the single placeholder() counting point.
  has(captureBlock, "ctx.scripts.timeoutsByReason.budget_exhausted", "budget_exhausted counted in placeholder()");
  has(captureBlock, "ctx.scripts.timeoutsByReason.alloc_exceeded", "alloc_exceeded counted in placeholder()");
  has(captureBlock, "ctx.scripts.timeoutsByReason.orphan_gate", "orphan_gate counted in placeholder()");
  has(captureBlock, "ctx.scripts.timeoutsByReason.race", "race counted in placeholder()");
});

test("B1 negative cache: bounded metadata-only, keyed store, hit spawns no ladder", () => {
  has(serializerBlock, "ctx.scriptNegative = {}", "negative table init");
  has(serializerBlock, "ctx.scriptNegativeOrder", "negative eviction order");
  has(serializerBlock, "ctx.scriptNegativeHead", "negative eviction head");
  has(serializerBlock, "cachedCount >= 8192", "8192-entry cap with oldest-half eviction");
  has(captureBlock, "negativeStore(dedupeKey, { reason = finalReason", "final failure stores by dedupeKey (keyed only)");
  has(captureBlock, "negativeSkippedNoKey", "keyless failures counted, not stored");
  has(serializerBlock, "ctx.scripts.negativeHits = (ctx.scripts.negativeHits or 0) + 1", "negativeHits counter");
});

test("B1 estimator + floor: attempt-based ratio, 1000ms floor, large-class 2000ms, caller cap wins", () => {
  has(captureBlock, "ratio = (ctx.scripts.attempted or 0) / captures", "attempt-based ratio numerator (not successes)");
  has(captureBlock, "ctx.scripts.attempted = (ctx.scripts.attempted or 0) + 1", "attempted increment (before rung 1)");
  has(serializerBlock, "ctx.scripts.uniquesSeen = (ctx.scripts.uniquesSeen or 0) + 1", "uniquesSeen kept for back-compat reporting");
  has(serializerBlock, "local floor1 = math.min(1000, callerCap)", "floor1 = min(1000, callerCap)");
  has(serializerBlock, "if allocMs < floor1 then cap1 = floor1 else cap1 = math.min(allocMs, callerCap) end", "cap1 formula (never raises a smaller caller cap)");
  has(serializerBlock, "capturedBcLen > 65536", "size class L gate");
  has(serializerBlock, "cap1 = math.min(math.max(cap1, 2000), callerCap)", "2000ms floor for known-large, bounded by caller cap");
  has(captureBlock, 'return emitFailurePlaceholder("decompile_timeout_alloc_exceeded")', "alloc_exceeded when remainingMs < cap1 (capture-before-placeholder)");
});

test("B1 retry ladder: 1s -> 3s -> min(callerCap,10s), capture-once, overload breaker, error is final", () => {
  has(captureBlock, "if callerCap > 1000 then cap2 = math.min(3000, callerCap) end", "cap2 = min(3000, callerCap) when callerCap > 1000");
  has(captureBlock, "if callerCap > 3000 then cap3 = math.min(callerCap, 10000) end", "cap3 = min(callerCap, 10000) when callerCap > 3000");
  has(captureBlock, "if rung == 1 then captureBcOnce() end", "bytecode captured once, at rung-1 timeout");
  has(captureBlock, "if rung > 1 and capturedBc ~= nil and not ctx.bcRetryUnsupported then", "rung 2/3 decompile(bytecode) unless breaker tripped");
  has(captureBlock, "if useBc and raceDurMs < 50 then", "immediate-error breaker window <50ms");
  has(captureBlock, "ctx.scripts.bytecodeRetryUnsupported >= 3", "breaker trips at 3 unsupported finishes");
  has(captureBlock, "ctx.bcRetryUnsupported = true", "breaker flips export to decompile(inst)");
  has(captureBlock, "ctx.scripts.bytecodeRetrySuccess", "bytecode-mode success counted");
  has(captureBlock, 'finalReason = "decompile_failed"', "finished-with-error is final (no further rungs)");
  has(captureBlock, "ctx.scripts.attemptsByRung[rung]", "per-rung attempts counted");
  has(captureBlock, "ctx.scripts.successesByRung[rung]", "per-rung successes counted");
});

test("B1 rescale: 600000 auto-sentinel, 0.68 estimate x 250ms, 3600000 hard cap, requested reported", () => {
  has(serializerBlock, "ctx.budgetAuto = (p.timeBudgetMs == nil) or (math.floor(tonumber(p.timeBudgetMs) or 0) == SI_DEFAULT_TIME_BUDGET_MS)", "auto sentinel: omitted or exactly-default budget");
  has(serializerBlock, "local estUniques = math.ceil(ctx.expectedScripts * 0.68)", "post-enumeration unique estimate");
  has(serializerBlock, "local scaledMs = estUniques * 250", "250ms/unique rescale target");
  has(serializerBlock, "ctx.scripts.budgetRescaled = true", "budgetRescaled flag");
  has(serializerBlock, "timeBudgetRequestedMs = ctx.timeBudgetRequestedMs or ctx.timeBudgetMs", "capsEffective reports requested budget");
  has(serializerBlock, "ctx.drainBudgetRemainingMs = math.min(120000, math.floor(0.2 * ctx.timeBudgetMs))", "drain budget from effective budget at rescale");
});

test("B1 template demotion: place singletons skip, mandatory-hash verify, hash-proven store only", () => {
  has(captureBlock, "if ctx.isPlace and templateSeenCount < 2 then", "place-root singleton demotion");
  has(captureBlock, "ctx.scripts.templateSkippedDemoted", "templateSkippedDemoted counter");
  has(captureBlock, "meta.bcHash ~= nil and candBcHash ~= nil and candBcHash == meta.bcHash", "mandatory-hash hit condition");
  assert.ok(!serializerBlock.includes("(meta.bcHash == nil or candBcHash == nil or candBcHash == meta.bcHash)"), "length-only verify pass abolished");
  has(captureBlock, "storeBcLen > 0 and storeBcHash ~= nil", "template meta stored only when hash proven");
});

test("B1 embed contract roblox-mcp-bc-b64/v1: markers, 76-char wrap, sanitize, encoder probe-once", () => {
  has(serializerBlock, "bytecode-format: roblox-mcp-bc-b64/v1", "format marker v1");
  has(serializerBlock, "bytecode-hash-alg: md5", "hash alg md5");
  has(serializerBlock, "bytecode-hash: b:", "hash field b:<hex>");
  has(serializerBlock, "bytecode-len: ", "length field");
  has(serializerBlock, "bytecode-data:", "data marker");
  has(serializerBlock, "string.sub(b64, bi, bi + 75)", "76-char body wrap");
  has(serializerBlock, 'string.gsub(s, "%]%]", "] ]")', "header ]] sanitize (A2 §2.3)");
  has(serializerBlock, 'resolveName("crypt.base64encode")', "native encoder scan-gated (crypt.base64encode)");
  has(serializerBlock, 'resolveName("base64encode")', "native encoder scan-gated (base64encode)");
  has(serializerBlock, 'bcB64ProbeOk("hi", "aGk=")', "probe vector hi->aGk=");
  has(serializerBlock, 'bcB64ProbeOk("f", "Zg==")', "probe vector f->Zg== (padding)");
  has(serializerBlock, "ctx.bcB64Fn", "encoder stored on ctx (no new top-level local)");
  has(serializerBlock, "ctx.bcB64Works", "encoder probe-once result on ctx");
  has(serializerBlock, "siB64Encode(string.sub(data, bi, chunkEnd))", "pure-Luau fallback chunk encoder");
  has(serializerBlock, "osClockMs() + 5000", "pure encoder deadline abort bound");
  // Embed fires on failure WITH a decompiler present (the :10941 inert
  // bug fix): saveBytecode gate + capture + embed at final failure.
  has(captureBlock, "if capturedBc == nil then captureBcOnce() end", "embed fetch captured once at final failure");
  has(captureBlock, "local embText = siEmbedBcPlaceholder(reason)", "embed attempted inside emitFailurePlaceholder (every failure exit)");
  has(captureBlock, "local finalText, finalKind = emitFailurePlaceholder(finalReason)", "ladder-exhausted final failure routed through the capture helper");
  has(serializerBlock, "scriptsOpt.saveBytecodeIfNoDecompile == true", "embed default OFF (explicit true only)");
  has(serializerBlock, "ctx.bytecodeMode = ctx.saveBytecode and ctx.decompileFn == nil and ctx.bytecodeFn ~= nil", "bytecodeMode raw path unchanged (A3 D9)");
  // bytecodeStored stays truthful: only the raw bytecodeMode path counts.
  assert.equal((serializerBlock.match(/scripts\.bytecodeStored = ctx\.scripts\.bytecodeStored \+ 1\)|scripts\.bytecodeStored = \(ctx\.scripts\.bytecodeStored or 0\) \+ 1/g) ?? []).length, 0, "no alternate bytecodeStored increment form");
  assert.equal((serializerBlock.match(/bytecodeStored = ctx\.scripts\.bytecodeStored \+ 1/g) ?? []).length + (serializerBlock.match(/bytecodeStored = \(ctx\.scripts\.bytecodeStored or 0\) \+ 1/g) ?? []).length, 1, "bytecodeStored incremented exactly once (bytecodeMode only)");
});

test("B1 embed vectors: base64 + MD5 reference checks against node:crypto/Buffer", () => {
  // Independent TS reference encoder (Buffer) -- never the Luau encoder.
  assert.equal(Buffer.from("hi", "utf8").toString("base64"), "aGk=", "b64 hi vector (loader probe)");
  assert.equal(Buffer.from("f", "utf8").toString("base64"), "Zg==", "b64 f vector (loader probe)");
  assert.equal(Buffer.from("", "utf8").toString("base64"), "", "b64 empty vector");
  const edge: Buffer = Buffer.from([0, 1, 2, 253, 254, 255]);
  assert.equal(edge.toString("base64"), "AAEC/f7/", "b64 all-byte-range edge vector");
  // MD5 of the same edge bytes: header bytecode-hash must be this hex.
  const edgeMd5: string = createHash("md5").update(edge).digest("hex");
  assert.match(edgeMd5, /^[0-9a-f]{32}$/, "md5 hex shape");
  // 76-char wrap round-trip: unwrapping must restore the encoded stream.
  const long: string = Buffer.from("x".repeat(5000), "utf8").toString("base64");
  const wrapped: string[] = [];
  for (let i = 0; i < long.length; i += 76) wrapped.push(long.slice(i, i + 76));
  assert.ok(wrapped.slice(0, -1).every((l: string): boolean => l.length === 76), "all but last line exactly 76 chars");
  assert.equal(wrapped.join(""), long, "wrap is lossless");
  // Loader carries the probed MD5 empty/abc vectors (SSTR probe, prior fix).
  has(serializerBlock, '"d41d8cd98f00b204e9800998ecf8427e"', "loader MD5 empty vector");
  has(serializerBlock, '"900150983cd24fb0d6963f7d28e17f72"', "loader MD5 abc vector");
});

test("B1 getscriptbytecode probe-once: pcall + string + length<=0 rejected, Works proven on success", () => {
  has(serializerBlock, "ctx.bytecodeFnWorks = false", "bytecodeFnWorks init false (presence != callable)");
  has(serializerBlock, "ctx.bytecodeFnWorks = true", "proven true on raced fetch success");
  has(captureBlock, 'if not okBc or type(bc) ~= "string" or #bc == 0 then return nil end', "capture: pcall + string + length check");
  has(serializerBlock, 'resolveName("getscriptbytecode")', "getscriptbytecode scan-gated");
});

test("B1 no-poisoning: negative/b64/drain state stays off the merge layer and out of siMergedProps", () => {
  const mergedBlock: string = sliceBetween("local function siMergedProps(className)", "local function siReadPropValue");
  for (const token of ["scriptNegative", "bcB64Cache", "drainBudget", "scriptAttemptedKeys", "bcRetryUnsupported"]) {
    assert.ok(!mergedBlock.includes(token), `siMergedProps untouched by ${token}`);
  }
  // Negative metadata never stores bytecode bytes.
  has(captureBlock, "negativeStore(dedupeKey, { reason = finalReason, bcHash = computeBcMd5(capturedBc), bcLen = capturedBcLen, bc = retainBc })", "negative entry carries bounded retained bytecode");
  has(captureBlock, "if ctx.saveBytecode then retainBc = capturedBc end", "bytecode retained only when embed armed");
  assert.ok(!serializerBlock.includes("scriptNegative[key] = capturedBc"), "retention goes through bounded negativeStore, never a direct unbounded write");
});

// Live fix (si-18063175-852635): orphan_gate exits preceded bytecode
// capture, so on getscripthash executors (no retained bc0) gate-exit
// placeholders could never embed (1/1,122 covered vs 15/15 ladder-exhausted).
// Every failure exit now captures-before-placeholder via the shared helper.
test("live-fix: capture-before-placeholder at every failure exit (orphan_gate first)", () => {
  // Helper defined once, before all exits; inside it the order is
  // count (placeholder) -> capture (captureBcOnce) -> embed.
  const helperIdx: number = captureBlock.indexOf("local function emitFailurePlaceholder(reason)");
  assert.ok(helperIdx > 0, "emitFailurePlaceholder helper exists");
  const helperBlock: string = captureBlock.slice(helperIdx, captureBlock.indexOf("local dedupeKey", helperIdx));
  const countIdx: number = helperBlock.indexOf("local text, kind = placeholder(reason)");
  const captureIdx: number = helperBlock.indexOf("if capturedBc == nil then captureBcOnce() end");
  const embedIdx: number = helperBlock.indexOf("local embText = siEmbedBcPlaceholder(reason)");
  assert.ok(countIdx >= 0 && captureIdx > countIdx && embedIdx > captureIdx, "helper counts, captures once, then embeds");
  // Every failure exit routes through the helper -- no bare timeout returns.
  for (const reason of ["decompile_timeout_budget_exhausted", "decompile_timeout_alloc_exceeded", "decompile_timeout_orphan_gate", "decompile_unavailable", "decompile_failed"]) {
    has(captureBlock, `emitFailurePlaceholder("${reason}")`, `${reason} routed through capture helper`);
    assert.ok(!captureBlock.includes(`return placeholder("${reason}")`), `no bare placeholder return for ${reason}`);
  }
  has(captureBlock, "local finalText, finalKind = emitFailurePlaceholder(finalReason)", "ladder-exhausted race/failed routed through helper");
  // Ordering at the orphan gate itself: drain exhausts, THEN capture+embed.
  const drainIdx: number = captureBlock.indexOf('if not drainWait("decompile") then');
  const gateExitIdx: number = captureBlock.indexOf('return emitFailurePlaceholder("decompile_timeout_orphan_gate")');
  assert.ok(drainIdx >= 0 && gateExitIdx > drainIdx, "orphan_gate exit follows drain-wait and captures before plain");
  assert.ok(helperIdx < gateExitIdx, "helper defined before the gate exit");
  // bc0 retention on the bytecode+hash key path feeds the same capture.
  has(captureBlock, 'return "b:" .. h2, bc0', "key race retains bc0 for downstream capture");
  // Capture races on the independent KEY pool (never the exhausted
  // decompile pool), so a closed decompile gate cannot block it.
  has(captureBlock, 'end, 250, "key")', "captureBcOnce races on key pool at 250ms");
});

test("live-fix: distinct capture-skip counters (budget vs unavailable), never silently plain", () => {
  has(serializerBlock, "bytecodeCaptureUnavailable = 0, bytecodeSkippedBudget = 0", "new distinct skip counters initialized");
  const unavailableIncrements: number = (serializerBlock.match(/bytecodeCaptureUnavailable = \(ctx\.scripts\.bytecodeCaptureUnavailable or 0\) \+ 1/g) ?? []).length;
  assert.ok(unavailableIncrements >= 3, `capture-unavailable counted at no-fn, bad-result, and no-md5 sites (got ${unavailableIncrements})`);
  const budgetIncrements: number = (serializerBlock.match(/bytecodeSkippedBudget = \(ctx\.scripts\.bytecodeSkippedBudget or 0\) \+ 1/g) ?? []).length;
  assert.ok(budgetIncrements >= 2, `budget-skip counted at helper gate and embed gate (got ${budgetIncrements})`);
  has(captureBlock, "if remainingNow <= 0 then", "helper budget gate before capture");
  // Existing distinct counters stay truthful on the new paths.
  has(captureBlock, "ctx.scripts.bytecodeFetchTimeouts = (ctx.scripts.bytecodeFetchTimeouts or 0) + 1", "capture race timeout counted");
  has(captureBlock, "ctx.scripts.bytecodeSkippedOrphanGate = (ctx.scripts.bytecodeSkippedOrphanGate or 0) + 1", "key-pool gate skip counted");
  has(captureBlock, "ctx.scripts.bytecodeCaptured = (ctx.scripts.bytecodeCaptured or 0) + 1", "orphan-path first captures count bytecodeCaptured");
  has(captureBlock, "ctx.scripts.bytecodeDedupeHits = (ctx.scripts.bytecodeDedupeHits or 0) + 1", "clone captures hit b64 cache count dedupe hits");
});

test("live-fix: negative-cache bytecode retention bounds (256KiB/entry, 32MiB total, oldest-first)", () => {
  has(serializerBlock, "ctx.scriptNegativeBcBytes = 0", "retained-bytes total initialized on ctx");
  has(serializerBlock, "#entry.bc <= 262144", "per-entry retention cap 262144 B");
  has(serializerBlock, "(ctx.scriptNegativeBcBytes or 0) + #entry.bc > 33554432", "total retention cap 33554432 B");
  has(serializerBlock, "ctx.scriptNegativeBcBytes = math.max(0, (ctx.scriptNegativeBcBytes or 0) - #victimEntry.bc)", "eviction releases retained bytes");
  has(serializerBlock, "ctx.scriptNegativeBcBytes = math.max(0, (ctx.scriptNegativeBcBytes or 0) - #oldEntry.bc)", "overwrite releases prior retained bytes");
  has(serializerBlock, "entry.bc = nil", "over-bound entries degrade to metadata-only");
  // Negative-hit clones reuse retained bytes (hash-verified) before refetch.
  has(captureBlock, "capturedBc = negEntry.bc", "negative hit reuses retained bytecode");
  has(captureBlock, "local retainedMd5 = computeBcMd5(negEntry.bc)", "retained bytecode hash-verified before reuse");
  has(captureBlock, "if capturedBc == nil then captureBcOnce() end", "refetch only when no retained bytes");
});
