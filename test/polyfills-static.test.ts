// Dependency-free static checks over roblox/polyfills.lua (pure Luau; never
// compiled by tsc). There is no Luau runtime in this repo's toolchain, so the
// pack's contract is pinned textually against research/unc-proof.json.
// Run: node --experimental-strip-types --test test/polyfills-static.test.ts
// Erasable TS only (type annotations / `as`) so Node's strip-types runs it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root: string = resolve(import.meta.dirname, "..");
const src: string = readFileSync(resolve(root, "roblox", "polyfills.lua"), "utf8");
const uncProof: any = JSON.parse(readFileSync(resolve(root, "test", "fixtures", "unc-proof.json"), "utf8"));

function stripLuaComments(text: string): string {
  // Remove long comments then line comments. No string literal in the pack
  // contains the two-hyphen sequence, so this is a faithful code-only view.
  return text.replace(/--\[\[[\s\S]*?\]\]/g, "").replace(/--[^\n]*/g, "");
}

const code: string = stripLuaComments(src);

function sliceBetween(startNeedle: string, endNeedle: string): string {
  const a: number = src.indexOf(startNeedle);
  assert.ok(a >= 0, `missing start needle: ${startNeedle}`);
  const b: number = src.indexOf(endNeedle, a + startNeedle.length);
  assert.ok(b > a, `missing end needle after ${startNeedle}: ${endNeedle}`);
  return src.slice(a, b);
}

function guardFor(name: string): string {
  return `if type(getValue("${name}")) == "nil" then`;
}

const tierA: string[] = uncProof.items.filter((i: any) => i.tier === "A").map((i: any) => i.name);
const tierC: string[] = uncProof.items.filter((i: any) => i.tier === "C").map((i: any) => i.name);

test("polyfills static: every tier A and tier C name from unc-proof.json has a guard", () => {
  assert.equal(tierA.length, 26, "unc-proof tier A count");
  assert.equal(tierC.length, 15, "unc-proof tier C count");
  for (const name of [...tierA, ...tierC]) {
    assert.ok(src.includes(guardFor(name)), `only-if-missing guard present for ${name}`);
    assert.ok(src.includes(`tryInstall("${name}"`), `tryInstall wrapper present for ${name}`);
  }
});

test("polyfills static: installers are pcall-isolated and every guard lives in tryInstall", () => {
  const installers: number = (code.match(/tryInstall\("/g) ?? []).length;
  const guards: number = (code.match(/type\(getValue\("/g) ?? []).length;
  assert.ok(installers >= tierA.length + tierC.length, "at least one tryInstall per tier A/C item");
  assert.equal(installers, guards, "every only-if-missing guard sits inside its own tryInstall");
  const helper: string = sliceBetween("local function tryInstall(name, fn)", "local function resolveOr(");
  assert.match(helper, /local ok, err = pcall\(fn\)/);
  assert.match(helper, /recordSkip\(name, "install error: " \.\. tostringSafe\(err\)\)/);
  // assignGlobal / assignPath record installed names, and record failures with reasons.
  const assignGlobalBody: string = sliceBetween("local function assignGlobal(name, value)", "local function assignPath(path, value)");
  assert.match(assignGlobalBody, /markInstalled\(name\)/);
  assert.match(assignGlobalBody, /recordSkip\(name, "install failed: no writable global slot"\)/);
  const assignPathBody: string = sliceBetween("local function assignPath(path, value)", "-- pcall-isolated installer");
  assert.match(assignPathBody, /markInstalled\(path\)/);
  assert.match(assignPathBody, /recordSkip\(path, "install failed: namespace not writable"\)/);
});

test("polyfills static: GENv resolution order and tracking tables", () => {
  const resolveEnv: string = sliceBetween("local function resolveEnvTable()", "local GENv = resolveEnvTable()");
  const idxGenv: number = resolveEnv.indexOf("getgenv()");
  const idxShared: number = resolveEnv.indexOf("return shared");
  const idxG: number = resolveEnv.indexOf("return _G");
  assert.ok(idxGenv >= 0 && idxShared > idxGenv && idxG > idxShared, "getgenv() -> shared -> _G order");
  assert.match(resolveEnv, /return \{\}/, "{} last-resort env");
  assert.match(src, /local GENv = resolveEnvTable\(\)/);
  // Tracking tables: prior record merged, exposed on GENv, final return.
  const tracking: string = sliceBetween("local INSTALLED = {}", "local function markInstalled(name)");
  assert.match(tracking, /local prev = safeIndex\(GENv, "__ROBLOX_MCP_POLYFILLS__"\)/);
  assert.match(tracking, /INSTALLED\[k\] = true/);
  assert.match(tracking, /local SKIPPED = \{\}/);
  assert.match(tracking, /SKIPPED\[name\] = tostringSafe\(reason\)/);
  const mark: string = sliceBetween("local function markInstalled(name)", "-- Unique env tables");
  assert.match(mark, /INSTALLED\[name\] = true/);
  assert.match(src, /pcall\(function\(\) GENv\.__ROBLOX_MCP_POLYFILLS__ = INSTALLED end\)/);
  assert.match(src, /pcall\(function\(\) GENv\.__ROBLOX_MCP_POLYFILLS_SKIPPED__ = SKIPPED end\)/);
  assert.ok(src.trimEnd().endsWith("return INSTALLED"), "chunk returns the installed table");
});

test("polyfills static: pure bit32 base64 (standard alphabet, padding, strict decode)", () => {
  assert.match(src, /local bit32 = bit32\nif type\(bit32\) ~= "table" then bit32 = nil end/);
  assert.match(src, /local BIT32_MISSING_REASON = "bit32 library unavailable; skipped pure bit32 implementation"/);
  assert.ok(src.includes('local B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"'));
  assert.match(src, /bit32\.rshift\(b1, 2\)/);
  assert.match(src, /bit32\.bor\(bit32\.lshift\(bit32\.band\(b1, 3\), 4\), bit32\.rshift\(b2 or 0, 4\)\)/);
  // "test" -> "dGVzdA==" is implied by the alphabet + 6-bit shifts; the pack
  // documents the vector next to the codec.
  assert.ok(src.includes("dGVzdA=="), "documented base64 vector");
  // Strict decode: invalid length/characters/padding error instead of guessing.
  assert.match(src, /base64decode: invalid input length/);
  assert.match(src, /base64decode: invalid character/);
  assert.match(src, /base64decode: invalid padding/);
  // Every bit32-dependent installer records the skip reason and returns.
  for (const name of ["base64encode", "base64decode", "crypt.base64encode", "crypt.base64decode", "crypt.hash", "crypt.generatebytes", "crypt.generatekey"]) {
    const re = new RegExp(`if bit32 == nil then\\s+recordSkip\\("${name.replace(".", "\\.")}", BIT32_MISSING_REASON\\)\\s+return\\s+end`);
    assert.match(src, re, `bit32-missing skip recorded for ${name}`);
  }
});

test("polyfills static: crypt.hash supports only fnv1a and djb2 (md5/sha not faked)", () => {
  assert.ok(src.includes("2166136261"), "FNV offset basis constant");
  assert.ok(src.includes("16777619"), "FNV prime constant");
  const fnvBody: string = sliceBetween("local function fnv1a32(data)", "local function djb2_32(data)");
  assert.match(fnvBody, /local h = 2166136261/);
  assert.match(fnvBody, /bit32\.bxor\(h, byte\)/);
  assert.match(fnvBody, /mul32\(h, 16777619\)/);
  const djbBody: string = sliceBetween("local function djb2_32(data)", "local HASH_ALGOS = {");
  assert.match(djbBody, /local h = 5381/);
  assert.match(djbBody, /h = \(h \* 33 \+ byte\) % 4294967296/);
  const algos: string = sliceBetween("local HASH_ALGOS = {", "}");
  assert.match(algos, /\bfnv1a = fnv1a32\b/);
  assert.match(algos, /\bdjb2 = djb2_32\b/);
  const keys: string[] = (algos.match(/^\s*(\w+) = /gm) ?? []).map((l: string) => l.trim().split(" ")[0]);
  assert.deepEqual(keys, ["fnv1a", "djb2"], "HASH_ALGOS has exactly fnv1a and djb2");
  assert.doesNotMatch(algos, /md5|sha/i, "no md5/sha entries in HASH_ALGOS");
  const hashImpl: string = sliceBetween("local function cryptHashImpl(arg1, arg2)", "local RNG = nil");
  assert.match(hashImpl, /md5\/sha are not faked/);
  assert.match(hashImpl, /HASH_ALGOS\[second\]/, "hash(data, algo) order accepted");
  assert.match(hashImpl, /HASH_ALGOS\[first\]/, "hash(algo, data) order accepted");
  // mul32 must stay in exact-double range without out-of-range bit32 arguments.
  const mul: string = sliceBetween("local function mul32(a, b)", "local function hex32(n)");
  assert.doesNotMatch(mul, /bit32\./, "mul32 uses plain arithmetic only");
  assert.match(mul, /% 4294967296/);
  assert.ok(mul.includes("65536"), "16-bit split");
  // Random helpers are documented as non-CSPRNG.
  const rng: string = sliceBetween("local RNG = nil", "local function cryptGenerateBytesImpl(size)");
  assert.match(rng, /Random\.new\(\)/);
  assert.match(rng, /RNG:NextInteger\(0, 255\)/);
  assert.match(rng, /math\.random\(0, 255\)/);
  const gen: string = sliceBetween("local function cryptGenerateBytesImpl(size)", "local CONSOLE = {");
  assert.match(gen, /randomByte\(\)/);
  assert.match(gen, /CRYPT_MAX_RANDOM_BYTES/);
  assert.match(src, /NOT a CSPRNG/);
});

test("polyfills static: tier D capabilities are neither implemented nor stubbed", () => {
  for (const forbidden of ["loadstring", "hookfunction", "hookmetamethod", "ModuleScript.Source"]) {
    assert.ok(!src.includes(forbidden), `${forbidden} absent from polyfills.lua`);
  }
  assert.doesNotMatch(
    code,
    /(?:assignGlobal|assignPath)\(\s*"(?:loadstring|hookfunction|hookmetamethod|cloneref|getnilinstances|getrawmetatable|setrawmetatable|newcclosure|setreadonly|clonefunction|restorefunction)"/,
    "no installer assigns tier D names"
  );
  const dList: string = sliceBetween("local TIER_D_SKIPPED = {", "for i = 1, #TIER_D_SKIPPED do");
  for (const name of ["cloneref", "getnilinstances", "getrawmetatable", "newcclosure", "fireclickdetector", "getgc"]) {
    assert.ok(dList.includes(`"${name}"`), `${name} recorded in TIER_D_SKIPPED`);
  }
  assert.match(src, /recordSkip\(name, "tier D: requires native VM\/engine internals; not stubbed in pure-Luau pack"\)/);
  assert.doesNotMatch(code, /getValue\("loadstring"\)/);
});

test("polyfills static: tier B bridge items flipped to installed fs/request; remainder skipped; syn.request alias only when request exists", () => {
  const bList: string = sliceBetween("local BRIDGE_TIER_SKIPPED = {", "for i = 1, #BRIDGE_TIER_SKIPPED do");
  for (const name of ["messagebox", "queue_on_teleport", "WebSocket.connect", "getcustomasset", "loadfile", "dofile"]) {
    assert.ok(bList.includes(`"${name}"`), `${name} recorded in BRIDGE_TIER_SKIPPED`);
    const escaped: string = name.replace(".", "\\.");
    assert.doesNotMatch(code, new RegExp(`(?:assignGlobal|assignPath)\\(\\s*"${escaped}"`), `no installer writes ${name}`);
  }
  // Epic2 G2 flipped: the fs family and request are bridge-backed via
  // /fs/* and /proxy/http (installed only when the native function is
  // missing), so they are NOT in BRIDGE_TIER_SKIPPED any more.
  for (const name of ["readfile", "writefile", "appendfile", "listfiles", "isfile", "isfolder", "makefolder", "delfile", "delfolder", "request"]) {
    assert.ok(!bList.includes(`"${name}"`), `${name} no longer in BRIDGE_TIER_SKIPPED`);
    assert.match(code, new RegExp(`assignGlobal\\(\\s*"${name}"`), `${name} bridge installer present`);
  }
  assert.match(code, /"\/fs\/read"/, "readfileImpl bridges /fs/read");
  assert.match(code, /"\/fs\/write"/, "writefileImpl bridges /fs/write");
  assert.match(code, /"POST", "\/proxy\/http"/, "bridgeRequestImpl POSTs /proxy/http");
  // Clipboard flipped: set/get/setrbx clipboard are bridge-backed via
  // /clipboard (installed only when the native function is missing), so they
  // are NOT in BRIDGE_TIER_SKIPPED any more.
  for (const name of ["setclipboard", "getclipboard", "setrbxclipboard", "toclipboard"]) {
    assert.ok(!bList.includes(`"${name}"`), `${name} no longer in BRIDGE_TIER_SKIPPED`);
    assert.match(code, new RegExp(`assignGlobal\\(\\s*"${name}"`), `${name} bridge installer present`);
  }
  assert.match(code, /"POST", "\/clipboard"/, "setclipboardImpl POSTs /clipboard");
  assert.match(code, /"GET", "\/clipboard"/, "getclipboardImpl GETs /clipboard");
  const syn: string = sliceBetween('tryInstall("syn.request"', "local BRIDGE_TIER_SKIPPED = {");
  assert.match(syn, /local requestFn = getValue\("request"\)/);
  assert.match(syn, /if type\(requestFn\) ~= "function" then\s+recordSkip\("syn\.request", "global request function missing; syn\.request alias not installed"\)\s+return\s+end/);
  assert.match(syn, /assignPath\("syn\.request", requestFn\)/);
  assert.ok(syn.indexOf('getValue("request")') < syn.indexOf('assignPath("syn.request"'), "alias only after request presence check");
  // WebSocket shell is an empty table only; connect lives in skipped list.
  assert.match(src, /assignGlobal\("WebSocket", \{\}\)/);
  assert.doesNotMatch(code, /assign(?:Global|Path)\(\s*"WebSocket\.connect"/);
});

test("polyfills static: standalone, no loader coupling, no /poll loop, no HTTP client", () => {
  for (const forbidden of ["/poll", "__ROBLOX_MCP_LOADER_LOADED__", "httpPostJson", "/job", "/result", "pollLoop", "dispatchJob", "requestAsync", "fetch("]) {
    assert.ok(!code.includes(forbidden), `code must not contain ${forbidden}`);
  }
  // The clipboard bridge helpers are the sole exception: BRIDGE_URL may only
  // appear as the GENv __ROBLOX_MCP_BRIDGE_URL__ clipboard URL resolution.
  const bridgeUrlHits = [...code.matchAll(/BRIDGE_URL/g)];
  assert.ok(bridgeUrlHits.length > 0, "clipboard helpers reference the bridge URL env key");
  assert.ok(
    bridgeUrlHits.every((m) => code.slice(Math.max(0, (m.index ?? 0) - 22), m.index).endsWith("__ROBLOX_MCP_")),
    "every BRIDGE_URL occurrence is the __ROBLOX_MCP_BRIDGE_URL__ clipboard key",
  );
  // HttpService may only be named in a skip reason string, never used as a client.
  assert.doesNotMatch(code, /GetService\(\s*"HttpService"\s*\)/, "no HttpService lookup");
  assert.doesNotMatch(code, /HttpService\s*[.:]/, "no HttpService method calls");
  assert.ok(!src.includes('"/poll"'), "no /poll string literal anywhere");
  // Only self-contained environment + Roblox globals; no module requires.
  assert.ok(!/\brequire\s*\(/.test(code), "no require() calls");
});

test("polyfills static: environment helpers, identifyexecutor and getexecutorname alias", () => {
  const identify: string = sliceBetween("local function identifyExecutorImpl()", "local GAME_ENV = nil");
  assert.match(identify, /safeIndex\(GENv, "__ROBLOX_MCP_EXECUTOR_NAME__"\)/);
  assert.match(identify, /name = "unknown"/);
  const getexec: string = sliceBetween('tryInstall("getexecutorname"', 'tryInstall("base64encode"');
  assert.match(getexec, /resolveOr\("identifyexecutor", identifyExecutorImpl\)/);
  // getrenv captures getfenv(0) best-effort and errors honestly if unavailable.
  const getrenv: string = sliceBetween('tryInstall("getrenv"', 'tryInstall("isreadonly"');
  assert.match(getrenv, /recordSkip\("getrenv", "getfenv unavailable; cannot capture game environment"\)/);
  const gameEnv: string = sliceBetween("local GAME_ENV = nil", "local MAX_SCRIPT_RESULTS");
  assert.match(gameEnv, /pcall\(getfenv, 0\)/);
  assert.match(gameEnv, /pcall\(function\(\) return getfenv\(print\) end\)/);
  // isreadonly uses table.isfrozen and skips honestly if absent.
  const ro: string = sliceBetween('tryInstall("isreadonly"', 'tryInstall("identifyexecutor"');
  assert.match(ro, /safeIndex\(TABLE_LIB, "isfrozen"\)/);
  assert.match(ro, /recordSkip\("isreadonly", "table\.isfrozen unavailable; cannot detect frozen tables"\)/);
  // Closure kind uses debug.info(f, "s") == "[C]".
  const closures: string = sliceBetween("local function closureSource(f)", "local function identifyExecutorImpl()");
  assert.match(closures, /pcall\(infoFn, f, "s"\)/);
  assert.match(closures, /return closureSource\(f\) == "\[C\]"/);
  assert.match(closures, /local src = closureSource\(f\)/);
  assert.match(closures, /return src ~= "\[C\]"/);
  const isl: string = sliceBetween('tryInstall("islclosure"', 'tryInstall("rconsoleclear"');
  assert.match(isl, /recordSkip\("islclosure", "debug\.info unavailable; cannot distinguish Lua\/C closures"\)/);
  assert.match(isl, /recordSkip\("iscclosure", "debug\.info unavailable; cannot distinguish Lua\/C closures"\)/);
});

test("polyfills static: rconsole family virtual console, Drawing shells, WebSocket shell", () => {
  assert.ok(src.includes("local DRAWING_FONTS = { UI = 0, System = 1, Plex = 2, Monospace = 3 }"));
  for (const name of [
    "rconsoleclear", "consoleclear", "rconsolecreate", "consolecreate", "rconsoledestroy", "consoledestroy",
    "rconsoleinput", "consoleinput", "rconsoleprint", "consoleprint", "rconsolesettitle", "rconsolename", "consolesettitle",
  ]) {
    assert.ok(src.includes(guardFor(name)), `rconsole installer/alias guarded: ${name}`);
  }
  assert.match(src, /local function rconsoleClearImpl\(\)[\s\S]*?CONSOLE\.buffer = \{\}/);
  assert.match(src, /local function rconsoleInputImpl\(\)[\s\S]*?return "" -- pure Luau cannot block on host stdin/);
  assert.match(src, /assignGlobal\("Drawing", \{\}\)/);
  assert.match(src, /assignPath\("Drawing\.Fonts", DRAWING_FONTS\)/);
  const draw: string = sliceBetween('tryInstall("Drawing.new"', 'tryInstall("WebSocket"');
  assert.match(draw, /local stub = drawingNewUnavailable/);
  assert.match(draw, /recordSkip\("Drawing\.new", "tier D native renderer unavailable; installed erroring stub only/);
  assert.doesNotMatch(draw, /assignGlobal|assignPath|markInstalled/, "Drawing.new is never tracked as installed");
  assert.match(src, /error\("Drawing\.new: native Drawing renderer unavailable in pure-Luau polyfill \(tier D; no fake renderer\)", 0\)/);
  // crypt.encrypt/decrypt are honestly skipped with a recorded reason.
  const enc: string = sliceBetween('tryInstall("crypt.encrypt"', 'tryInstall("Drawing"');
  assert.match(enc, /recordSkip\(\s*"crypt\.encrypt",\s*"tier A but not implemented: AES-256 \+ mode driver is heavy and unverified without a Luau runtime; use host bridge crypto endpoint \(research-recommended\)"/);
  assert.match(enc, /recordSkip\(\s*"crypt\.decrypt",\s*"tier A but not implemented: AES-256 \+ mode driver is heavy and unverified without a Luau runtime; use host bridge crypto endpoint \(research-recommended\)"/);
  assert.doesNotMatch(enc, /assignGlobal|assignPath/, "no fake encrypt/decrypt");
});

test("polyfills static: input wrappers are call-time pcall'd VirtualInputManager calls", () => {
  assert.match(code, /getServiceSafe\("VirtualInputManager"\)/);
  const call: string = sliceBetween("local function callVirtualInput(method, ...)", "local function currentMousePosition()");
  assert.match(call, /local fn = safeIndex\(vim, method\)/);
  assert.match(call, /pcall\(fn, vim, \.\.\.\)/);
  assert.match(call, /return false, "VirtualInputManager\." \.\. tostring\(method\) \.\. " blocked\/failed: " \.\. tostringSafe\(err\)/);
  assert.match(call, /return false, "VirtualInputManager unavailable \(RobloxScriptSecurity\?\): "/);
  assert.ok(code.includes("SendMouseButtonEvent"));
  assert.ok(code.includes("SendMouseMoveEvent"));
  assert.ok(code.includes("SendMouseMoveDeltaEvent"));
  assert.ok(code.includes("SendMouseWheelEvent"));
  assert.ok(code.includes("SendKeyEvent"));
  for (const name of [
    "mouse1click", "mouse1press", "mouse1release", "mouse2click", "mouse2press", "mouse2release",
    "mousemoveabs", "mousemoverel", "mousescroll", "keypress", "keyrelease", "keyclick",
  ]) {
    assert.ok(src.includes(guardFor(name)), `input wrapper installed only if missing: ${name}`);
  }
  assert.match(src, /callVirtualInput\("SendMouseButtonEvent", x, y, buttonNum, isDown, nil, 1\)/);
  assert.match(src, /callVirtualInput\("SendMouseWheelEvent", x, y, d > 0, nil\)/);
  assert.match(src, /callVirtualInput\("SendKeyEvent", isDown, kc, false, nil\)/);
});

test("polyfills static: DataModel enumerators and isrbxactive approximation", () => {
  const collect: string = sliceBetween("local function collectScriptsImpl(mode)", "local function getInstancesImpl()");
  assert.match(collect, /g:GetDescendants\(\)/);
  assert.match(collect, /isA\(d, "BaseScript"\)/);
  assert.match(collect, /isA\(d, "ModuleScript"\)/);
  assert.match(collect, /isA\(d, "LocalScript"\)/);
  assert.match(collect, /MAX_SCRIPT_RESULTS/);
  assert.match(collect, /isEnabledScript\(d\)/);
  const enabled: string = sliceBetween("local function isEnabledScript(inst)", "local function collectScriptsImpl(mode)");
  assert.match(enabled, /pcall\(function\(\) return inst\.Enabled end\)/);
  assert.match(enabled, /if ok and enabled == false then return false end/);
  const getInst: string = sliceBetween("local function getInstancesImpl()", "local RBX_ACTIVE");
  assert.match(getInst, /table\.insert\(out, g\)/);
  assert.match(getInst, /MAX_INSTANCE_RESULTS/);
  assert.match(src, /local MAX_SCRIPT_RESULTS = 10000/);
  assert.match(src, /local MAX_INSTANCE_RESULTS = 50000/);
  for (const [name, mode] of [
    ["getscripts", "all"], ["getrunningscripts", "running"], ["getloadedmodules", "loadedmodules"], ["getrunnablescripts", "runnables"],
  ] as Array<[string, string]>) {
    const block: string = sliceBetween(`tryInstall("${name}"`, "tryInstall(");
    assert.match(block, new RegExp(`collectScriptsImpl\\("${mode}"\\)`));
  }
  const active: string = sliceBetween("local RBX_ACTIVE =", "local VIM_CACHE = nil");
  assert.match(active, /getServiceSafe\("UserInputService"\)/);
  assert.match(active, /uis\.WindowFocused:Connect/);
  assert.match(active, /uis\.WindowFocusReleased:Connect/);
  assert.match(active, /local function isrbxactiveImpl\(\)\s+return RBX_ACTIVE\.focused == true\s+end/);
  const alias: string = sliceBetween('tryInstall("isgameactive"', 'tryInstall("mouse1click"');
  assert.match(alias, /resolveOr\("isrbxactive", isrbxactiveImpl\)/);
});

test("polyfills static: pure Luau LZ4 block codec with bounds checks", () => {
  assert.match(src, /local LZ4_MINMATCH = 4/);
  assert.match(src, /local LZ4_LASTLITERALS = 5/);
  assert.match(src, /local LZ4_MFLIMIT = 12/);
  assert.match(src, /local LZ4_MAX_OUTPUT = 32 \* 1024 \* 1024/);
  assert.ok(!src.includes("184D2204") && !src.includes("0x184D"), "no LZ4 frame magic; raw block format only");
  const dec: string = sliceBetween("local function lz4DecompressImpl(input, maxOutput)", "local HASH_HEX");
  for (const err of [
    "lz4decompress: truncated literal length",
    "lz4decompress: literal run past end of input",
    "lz4decompress: truncated match offset",
    "lz4decompress: zero match offset at input byte ",
    "lz4decompress: match offset ",
    "lz4decompress: truncated match length",
    "lz4decompress: output limit exceeded",
  ]) {
    assert.ok(dec.includes(err), `lz4decompress check present: ${err}`);
  }
  assert.match(dec, /if offset > outLen then/);
  assert.match(dec, /bytes\[outLen\] = bytes\[outLen - offset\]/, "overlapping match byte-by-byte copy");
  assert.match(dec, /if outLen \+ litLen > limit then/);
  assert.match(dec, /if outLen \+ matchLen > limit then/);
  const comp: string = sliceBetween("local function lz4CompressImpl(input)", "local function lz4DecompressImpl(input, maxOutput)");
  assert.match(comp, /local anchor = 0/);
  assert.match(comp, /pos <= maxMatchStart/);
  assert.match(comp, /pos \+ len < matchLimit/);
  assert.match(comp, /if n == 0 then return "\\0" end/, "empty input encodes as a zero literal token");
  assert.match(src, /assignGlobal\("lz4compress", lz4CompressImpl\)/);
  assert.match(src, /assignGlobal\("lz4decompress", lz4DecompressImpl\)/);
});

test("polyfills static: skipped names always carry a reason and are never marked installed", () => {
  const recordSkip: string = sliceBetween("local function recordSkip(name, reason)", "local function markInstalled(name)");
  assert.match(recordSkip, /if SKIPPED\[name\] == nil then/);
  assert.match(recordSkip, /SKIPPED\[name\] = tostringSafe\(reason\)/);
  assert.doesNotMatch(recordSkip, /INSTALLED/, "recordSkip never touches INSTALLED");
  // No table.* helper polyfills were assigned by unc-proof; the pack does not add any.
  assert.doesNotMatch(code, /assign(?:Global|Path)\(\s*"table\./, "no table.* polyfills");
  assert.doesNotMatch(src, /table\.find\s*=|table\.clear\s*=|table\.create\s*=/, "no table.* overrides");
});
