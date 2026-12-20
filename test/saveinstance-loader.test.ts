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
  const stripped: string = src.replace(/^\(function\(\)\r?\n[\s\S]*?^end\)\(\)\r?\n/gm, "");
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
  has(serializerBlock, "SI_HARD_TIME_BUDGET_MS = 1800000");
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
  has(serializerBlock, "ctx.scriptDedupe[dedupeKey] = srcOut", "dedupe stores by hash key, not per instance");
  has(serializerBlock, "local capBytes = 8388608", "dedupe cache byte cap (never retains all sources)");
  has(serializerBlock, "ctx.scriptDedupeHead", "dedupe eviction head pointer (no clear-all thrash)");
  has(serializerBlock, "dedupHits", "dedup hit counter");
  has(serializerBlock, "budgetTimeoutMs", "per-script budget-allocated timeout");
  has(serializerBlock, "remainingScripts", "remaining-script budget allocation");
  has(serializerBlock, "math.max(200, allocMs)", "viable 200ms budget floor (not 25ms starvation)");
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
  has(serializerBlock, '"decompile_timeout"', "decompile_timeout reason");
  has(serializerBlock, '"decompile_failed"', "decompile_failed reason");
  has(serializerBlock, '"noscripts"', "noscripts reason");
  has(serializerBlock, "scripts.serverAbsent", "serverAbsent count");
  has(serializerBlock, "scripts.bytecodeStored", "bytecodeStored count");
  has(serializerBlock, "scriptsOpt.saveBytecodeIfNoDecompile == true", "bytecode strictly opt-in");
  has(serializerBlock, "ctx.bytecodeMode = ctx.saveBytecode", "bytecode mode requires explicit opt-in");
});

test("decompiler header swap: strip attribution comments, prepend Roblox-MCP header", () => {
  has(serializerBlock, "-- Decompiled by Roblox-MCP (github.com/Code-Leafy/Roblox-MCP, MIT)", "our header line 1");
  has(serializerBlock, "-- Captured from your own client session; original game scripts belong to their creators.", "our header line 2");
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
test("stall fix: raced dedupe key, orphan cap, budget floor, heartbeat column", () => {
  has(serializerBlock, "local function raceSpawn(fn, timeoutMs)", "shared bounded race helper");
  has(serializerBlock, "local function pruneOrphans()", "orphan pruning");
  has(serializerBlock, "pruneOrphans() >= 4", "orphan cap gates new decompiles");
  has(serializerBlock, "ctx.scriptOrphans[#ctx.scriptOrphans + 1] = state", "timed-out threads registered as orphans");
  has(serializerBlock, "math.max(200, allocMs)", "200ms viable per-script floor");
  has(serializerBlock, "if remainingMs <= 0 then", "exhausted hard budget -> counted placeholder, no spawn");
  has(serializerBlock, "ctx.currentColumn = cn .. \".\" .. serial", "progress heartbeat names current column");
  has(serializerBlock, "msg.column = ctx.currentColumn", "progress message carries column");
  has(serializerBlock, "msg.scriptsDone", "progress message carries decompiled/dedup count");
  assert.ok(!serializerBlock.includes("math.max(25, allocMs)"), "old 25ms starvation floor removed");
});

test("B1 dedupe/budget: hash key, bounded cache, streamed emission preserved", () => {
  has(serializerBlock, 'resolveName("getscripthash")', "getscripthash scan-gated");
  has(serializerBlock, '"h:" .. tostring(h)', "getscripthash key form");
  has(serializerBlock, '"b:" .. h2', "bytecode-hash fallback key form");
  has(serializerBlock, 'pcall(ctx.cryptHashFn, bc0, "md5")', "bytecode md5 fallback");
  has(serializerBlock, "ctx.scriptDedupeOrder", "dedupe insertion order for oldest-first eviction");
  has(serializerBlock, "ctx.scriptOrphans", "timed-out decompile/key orphan registry");
  has(serializerBlock, "local budgetTimeoutMs", "budget-allocated per-script timeout");
  has(serializerBlock, "siEmitChunkHeader(ctx, \"PROP\", totalLen)", "streamed string-column emission preserved");
  has(serializerBlock, "siSinkEmit(ctx, siStrBytes(tostringSafe(values[vi])))", "per-value streamed spool (no retaining all sources)");
});
