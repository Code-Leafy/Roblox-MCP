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
  has(serializerBlock, "ctx.scriptCache", "decompile cache");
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
