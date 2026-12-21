// Static checks over roblox/loader.lua + roblox/polyfills.lua for the Epic2
// loader-gaps contract: screenshot scan+dispatch, bridge-backed fs/request
// polyfills, http_request, the fire family, teleport-queue/clipboard/
// crypt/list/compare/identify handlers, and the Audit-B loader items.
// The loader is Luau and is never compiled by tsc, so these assertions pin
// the contract text only (no Luau runtime in this environment).
// Run: node --experimental-strip-types --test test/epic2-loader-gaps-static.test.ts
// Erasable TS only (type annotations / `as`) so Node's strip-types runs it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root: string = resolve(import.meta.dirname, "..");
const src: string = readFileSync(resolve(root, "roblox", "loader.lua"), "utf8");
const polySrc: string = readFileSync(resolve(root, "roblox", "polyfills.lua"), "utf8");

function mustIdx(hay: string, marker: string, from: number = 0): number {
  const i: number = hay.indexOf(marker, from);
  assert.ok(i >= 0, `expected text to contain: ${marker}`);
  return i;
}

function sliceBetween(hay: string, fromMarker: string, toMarker: string): string {
  const start: number = mustIdx(hay, fromMarker);
  const end: number = mustIdx(hay, toMarker, start + fromMarker.length);
  assert.ok(end > start, `${fromMarker} precedes ${toMarker}`);
  return hay.slice(start, end);
}

function quotedNames(block: string): string[] {
  return [...block.matchAll(/"([^"]+)"/g)].map((m: RegExpMatchArray) => m[1] as string);
}

// ---------------------------------------------------------------------------
// G1: LEGACY_CATALOG screenshot names + real HANDLERS.screenshot dispatch
// ---------------------------------------------------------------------------

test("epic2 G1: LEGACY_CATALOG gains the 3 screenshot names (23 -> 26), CATALOG stays 121", () => {
  const legacyBlock: string = sliceBetween(src, "local LEGACY_CATALOG = {", "\n}\n");
  const legacy: string[] = quotedNames(legacyBlock);
  for (const name of ["screenshot", "takescreenshot", "takesscreenshot"]) {
    assert.ok(legacy.includes(name), `LEGACY_CATALOG contains ${name}`);
  }
  assert.equal(legacy.length, 26, "legacyCount 23 -> 26 with the screenshot trio");
  assert.equal(new Set(legacy).size, 26, "no duplicate legacy names");

  const catalogBlock: string = sliceBetween(src, "local CATALOG = {", "\n}\n");
  assert.equal(quotedNames(catalogBlock).length, 121, "scanCount stays the 121 parity count");
  // scanCapabilities keeps the three counters wired to the tables.
  const scan: string = sliceBetween(src, "local function scanCapabilities()", "local function scanAndPost()");
  assert.match(scan, /scanCount = #CATALOG/);
  assert.match(scan, /legacyCount = #LEGACY_CATALOG/);
  assert.match(scan, /totalProbed = #allNames/);
});

test("epic2 G1: HANDLERS.screenshot resolves in probe order, pcalls, and normalizes (no unconditional unsupported)", () => {
  const shot: string = sliceBetween(src, "HANDLERS.screenshot = function", "-- Input ---");
  const takeIdx: number = shot.indexOf('"takescreenshot"');
  const takesIdx: number = shot.indexOf('"takesscreenshot"');
  const shotIdx: number = shot.indexOf('"screenshot"');
  assert.ok(takeIdx >= 0 && takeIdx < takesIdx && takesIdx < shotIdx,
    "resolve order takescreenshot -> takesscreenshot -> screenshot (probe.screenshot_capture)");
  assert.match(shot, /resolveName\(candidates\[i\]\)/, "capture fn resolved via resolveName");
  assert.match(shot, /pcall\(fn\)/, "zero-arg pcall per probe.screenshot_capture");
  assert.match(shot, /dataBase64 = encoded/, "normalized dataBase64 field");
  assert.match(shot, /base64 = encoded/, "normalized base64 field");
  assert.match(shot, /mimeType = mimeType/, "normalized mimeType field");
  assert.match(shot, /out\.width = w/, "optional width carried through");
  assert.match(shot, /out\.height = h/, "optional height carried through");
  assert.match(shot, /ok = false, error =/, "{ok=false,error} failure normalization");
  assert.doesNotMatch(shot, /error\("unsupported/, "no unconditional unsupported error remains");
  assert.doesNotMatch(src, /unsupported: screenshot \(missing capability/, "old unconditional screenshot error text gone");
});

// ---------------------------------------------------------------------------
// G2: polyfills bridge-backed fs + request
// ---------------------------------------------------------------------------

test("epic2 G2: polyfills install bridge /fs/* functions and request via /proxy/http", () => {
  for (const route of ["/fs/read", "/fs/write", "/fs/append", "/fs/list", "/fs/stat", "/fs/mkdir", "/fs/remove"]) {
    assert.ok(polySrc.includes(`"${route}"`), `polyfills POST ${route}`);
  }
  assert.ok(polySrc.includes('"/proxy/http"'), "request polyfill POSTs /proxy/http");
  for (const name of ["readfile", "writefile", "appendfile", "listfiles", "isfile",
    "isfolder", "makefolder", "delfile", "delfolder", "request"]) {
    assert.match(polySrc, new RegExp(`assignGlobal\\(\\s*"${name}"`), `${name} installer present`);
  }
  // Bridge transport reuse + recursion guard: clipboard resolver skips the
  // polyfill's own request impl, and the proxy call goes through it.
  assert.match(polySrc, /fn ~= bridgeRequestImpl/, "bridge resolver excludes its own request polyfill");
  assert.match(polySrc, /clipboardHttpRequest\("POST", "\/proxy\/http"/, "request impl reuses the clipboard bridge transport");
  assert.match(polySrc, /clipboardHttpRequest\("POST", route, reqBody\)/, "fs impls reuse the clipboard bridge transport");
  // syn.request alias only after a global request exists (existing pattern,
  // now satisfied by the bridge-backed request just installed).
  assert.match(polySrc, /assignGlobal\("request", bridgeRequestImpl\)/);
  const requestInstallIdx: number = polySrc.indexOf('assignGlobal("request", bridgeRequestImpl)');
  const synAliasIdx: number = polySrc.indexOf('assignPath("syn.request", requestFn)', requestInstallIdx);
  assert.ok(synAliasIdx > requestInstallIdx, "syn.request aliases the (possibly bridge-backed) global request only after it exists");
});

test("epic2 G2: stale BRIDGE_TIER_SKIPPED fs/request reasons corrected", () => {
  const bList: string = sliceBetween(polySrc, "local BRIDGE_TIER_SKIPPED = {", "for i = 1, #BRIDGE_TIER_SKIPPED do");
  for (const name of ["readfile", "writefile", "appendfile", "listfiles", "isfile",
    "isfolder", "makefolder", "delfile", "delfolder", "request"]) {
    assert.ok(!bList.includes(`"${name}"`), `${name} no longer recorded as skipped (bridge-backed)`);
  }
  assert.doesNotMatch(polySrc, /needs host virtual filesystem endpoint/, "stale virtual-fs skip reasons gone");
  assert.doesNotMatch(polySrc, /needs host HTTP proxy/, "stale HTTP-proxy skip reason gone");
  // Still genuinely unsupported tier-B items stay recorded.
  for (const name of ["getcustomasset", "messagebox", "queue_on_teleport", "WebSocket.connect"]) {
    assert.ok(bList.includes(`"${name}"`), `${name} still recorded in BRIDGE_TIER_SKIPPED`);
  }
});

// ---------------------------------------------------------------------------
// G3 + F1 + P2: new HANDLERS registered before dispatchJob
// ---------------------------------------------------------------------------

const EPIC2_KINDS: string[] = [
  "http_request",
  "firesignal", "fireclickdetector", "fireproximityprompt", "firetouchinterest", "replicatesignal",
  "teleport_queue_write", "clipboard_read", "clipboard_write", "crypt_op",
  "getinstances", "getloadedmodules", "getrunnablescripts",
  "compareinstances", "identifyexecutor",
];

test("epic2: all new HANDLERS registered as functions before dispatchJob", () => {
  const dispatchIdx: number = mustIdx(src, "local function dispatchJob(");
  for (const kind of EPIC2_KINDS) {
    const re = new RegExp("HANDLERS\\." + kind + "\\s*=\\s*function\\s*\\(");
    assert.match(src, re, `HANDLERS.${kind} registered as a function`);
    const idx: number = src.indexOf(`HANDLERS.${kind} = function`);
    assert.ok(idx >= 0 && idx < dispatchIdx, `${kind} precedes dispatchJob`);
  }
});

test("epic2 G3: http_request goes through resolveHttpFn without leaking bridge headers", () => {
  const block: string = sliceBetween(src, "HANDLERS.http_request = function", "HANDLERS.firesignal = function");
  assert.match(block, /resolveHttpFn\(\)/, "resolves via the shared HTTP_CANDIDATES resolver");
  assert.match(block, /missing capability: request\/http_request\/syn\.request\/syn\.http_request/, "typed missing-capability error when no http fn");
  assert.match(block, /pcall\(fn, opts\)/, "documented {Url,Method,Headers?,Body?} call under pcall");
  assert.doesNotMatch(block, /x-roblox-mcp-token/, "bridge token header never sent to caller URLs");
  assert.match(block, /status = status, body = respBody/, "normalized {ok,status,body,headers} result");
});

test("epic2 F1: fire family resolves instance + signal, gates the fn, pcalls documented shapes", () => {
  const helper: string = sliceBetween(src, "local function epic2ResolvePath(", "local function epic2PathField(");
  assert.match(helper, /pcall\(resolveInstancePath, pathStr\)/, "instances resolved via resolveInstancePath");
  const requireHelper: string = sliceBetween(src, "local function epic2RequireFn(", "local function epic2ResolvePath(");
  assert.match(requireHelper, /missing capability: /, "typed missing-capability error for absent fire fns");

  const fireSignal: string = sliceBetween(src, "HANDLERS.firesignal = function", "HANDLERS.replicatesignal = function");
  assert.match(fireSignal, /epic2RequireFn\("firesignal"\)/);
  assert.match(fireSignal, /inst\[signalName\]/, "signal resolved with the signal_extras pattern");
  assert.match(fireSignal, /unpackArgs\(p\.args/, "payload.args unpacked for firesignal(signal, ...)");
  assert.match(fireSignal, /fired = "firesignal"/, "result names the fired fn");

  const replicate: string = sliceBetween(src, "HANDLERS.replicatesignal = function", "HANDLERS.fireclickdetector = function");
  assert.match(replicate, /epic2RequireFn\("replicatesignal"\)/);
  assert.match(replicate, /fired = "replicatesignal"/);

  const click: string = sliceBetween(src, "HANDLERS.fireclickdetector = function", "HANDLERS.fireproximityprompt = function");
  assert.match(click, /epic2RequireFn\("fireclickdetector"\)/);
  assert.match(click, /pcall\(fn, inst, tonumber\(p\.distance\), p\.event\)/, "catalog (detector, distance?, event?) shape tried");
  assert.match(click, /fired = "fireclickdetector"/);

  const prompt: string = sliceBetween(src, "HANDLERS.fireproximityprompt = function", "HANDLERS.firetouchinterest = function");
  assert.match(prompt, /epic2RequireFn\("fireproximityprompt"\)/);
  assert.match(prompt, /pcall\(fn, inst\)/, "catalog (prompt) shape");
  assert.match(prompt, /fired = "fireproximityprompt"/);

  const touch: string = sliceBetween(src, "HANDLERS.firetouchinterest = function", "-- teleport_queue_write");
  assert.match(touch, /epic2RequireFn\("firetouchinterest"\)/);
  assert.match(touch, /payload\.partPath/, "partPath addressing");
  assert.match(touch, /payload\.targetPath/, "targetPath addressing");
  assert.match(touch, /pcall\(fn, part, target,/, "catalog (part, target, toggle) shape");
  assert.match(touch, /fired = "firetouchinterest"/);
});

test("epic2 P2: teleport_queue_write / clipboard / crypt_op dispatch real globals with typed failures", () => {
  const tp: string = sliceBetween(src, "HANDLERS.teleport_queue_write = function", "-- clipboard_read");
  assert.match(tp, /"queue_on_teleport", "queueonteleport", "syn\.queue_on_teleport"/, "catalogued queue spellings in order");
  assert.match(tp, /pcall\(fn, code\)/);
  assert.match(tp, /missing capability: queue_on_teleport/, "typed missing-capability error");

  const clipRead: string = sliceBetween(src, "HANDLERS.clipboard_read = function", "HANDLERS.clipboard_write = function");
  assert.match(clipRead, /epic2Fn\("getclipboard"\)/);
  assert.match(clipRead, /missing capability: getclipboard/);
  const clipWrite: string = sliceBetween(src, "HANDLERS.clipboard_write = function", "-- crypt_op");
  assert.match(clipWrite, /epic2Fn\("setclipboard"\)/);
  assert.match(clipWrite, /missing capability: setclipboard/);

  const crypt: string = sliceBetween(src, "HANDLERS.crypt_op = function", "-- Executor instance lists.");
  for (const op of ["encrypt", "decrypt", "hash", "hmac", "generatekey", "generatebytes",
    "random", "base64encode", "base64decode", "lz4compress", "lz4decompress"]) {
    assert.ok(crypt.includes(`op == "${op}"`), `crypt_op dispatches ${op}`);
  }
  assert.match(crypt, /"crypt\.encrypt"/);
  assert.match(crypt, /"crypt\.base64encode", "base64encode", "base64\.encode"/, "catalog base64 fallback chain");
  assert.match(crypt, /"lz4compress", "crypt\.lz4compress"/, "catalog lz4 fallback chain");
  assert.match(crypt, /inline-pure-luau/, "inline base64 encoder is the documented last resort");
  assert.match(crypt, /crypt_op: unknown op/, "typed unknown-op error");
});

test("epic2 P2: instance lists are capped with source honesty; compareinstances documents its fallback; identifyexecutor resolves runtime strings", () => {
  const lists: string = sliceBetween(src, "local function epic2InstanceList(", "HANDLERS.getinstances = function");
  assert.match(lists, /executor:/, "executor-global source named");
  assert.match(lists, /loader-descendants/, "descendants fallback source named");
  assert.match(lists, /EPIC2_LIST_CAP/, "hard list cap");
  assert.match(lists, /truncated = pageEnd < total/, "truncated honesty");
  assert.match(lists, /path = instancePath\(inst\)/, "instance path serialization");

  const compare: string = sliceBetween(src, "HANDLERS.compareinstances = function", "-- identifyexecutor:");
  assert.match(compare, /epic2Fn\("compareinstances"\)/);
  assert.match(compare, /cloneref-identity/, "cloneref identity fallback documented in source field");
  assert.match(compare, /source = "identity"/, "plain identity last resort named");

  const identify: string = sliceBetween(src, "HANDLERS.identifyexecutor = function", "\nend)()\n");
  assert.match(identify, /epic2Fn\("identifyexecutor"\)/);
  assert.match(identify, /epic2Fn\("getexecutorname"\)/);
  assert.match(identify, /identifyexecutor = name, getexecutorname = execName/, "runtime-resolved strings, no literals");
});

// ---------------------------------------------------------------------------
// Audit B loader items
// ---------------------------------------------------------------------------

test("epic2 Audit B(i): console_read adds firstSeq/droppedCount only when ring seqs were dropped", () => {
  const block: string = sliceBetween(src, "HANDLERS.console_read = function", "HANDLERS.console_clear = function");
  assert.match(block, /result\.droppedCount = droppedCount/);
  assert.match(block, /result\.firstSeq = tonumber\(buf\[1\]\.seq\)/);
  assert.match(block, /if droppedCount > 0 then/, "additive fields gated on actual drops");
  // Prior contract preserved verbatim.
  assert.match(block, /totalSeq = STATE\.consoleSeq/);
  assert.match(block, /nextSeq = nextSeq/);
});

test("epic2 Audit B(ii): dispatchJob unknown-kind result carries the additive unsupported_job_kind code", () => {
  const block: string = sliceBetween(src, "local function dispatchJob(ticket)", "local function pollLoop()");
  assert.match(block, /errCode = "unsupported_job_kind"/);
  assert.match(block, /result\.code = errCode/, "code field added additively on the error result");
  assert.match(block, /unsupported job kind: /, "prior error text preserved");
});

test("epic2 Audit B(iii): upvalues honours offset/limit additively with totalCount intact", () => {
  const block: string = sliceBetween(src, "HANDLERS.upvalues = function", "HANDLERS.get_upvalues = HANDLERS.upvalues");
  assert.match(block, /pagingOffset\(payload\)/, "offset via the shared typed paging helper");
  assert.match(block, /offset = pagingOffsetVal, limit = pageLimit/, "effective offset/limit echoed");
  assert.match(block, /totalCount = #list/, "totalCount still the full count");
  assert.match(block, /pageCount = #page/, "page size reported additively");
});

test("epic2 Audit B(iv): SERIALIZE_STRING_LIMIT stays 20000000; stale consumer comments corrected", () => {
  assert.match(src, /local SERIALIZE_STRING_LIMIT = 20000000/, "cap kept (execute/console/ws consumers rely on it)");
  assert.match(src, /strings cut at SERIALIZE_STRING_LIMIT/, "serializer header comment corrected");
  assert.match(src, /SERIALIZE_STRING_LIMIT \(20000000\)/, "decompile comment corrected");
  assert.doesNotMatch(src, /strings cut at 2000 chars/, "stale 2000-char comment gone");
  assert.doesNotMatch(src, /SERIALIZE_STRING_LIMIT \(200000\)/, "stale 200000 comment gone");
  // Consumer audit surface: every live use of the constant is present.
  const uses: number = [...src.matchAll(/SERIALIZE_STRING_LIMIT/g)].length;
  assert.ok(uses >= 8, `constant still referenced by its consumers (found ${uses})`);
});

// ---------------------------------------------------------------------------
// Whole-file Lua block balance (loader + polyfills) and register budget
// ---------------------------------------------------------------------------

type LuaBlockKind = "function" | "if" | "do" | "for" | "while" | "repeat" | "pending:for" | "pending:while";
interface LuaOpenBlock { kind: LuaBlockKind; index: number }

function stripLuaCommentsAndStrings(source: string): string {
  const out: string[] = source.split("");
  const blank = (from: number, to: number): void => {
    for (let j = from; j < to && j < out.length; j++) {
      if (out[j] !== "\n" && out[j] !== "\r") out[j] = " ";
    }
  };
  const longLevel = (at: number): number => {
    if (source[at] !== "[") return -1;
    let j: number = at + 1;
    while (source[j] === "=") j++;
    return source[j] === "[" ? j - at - 1 : -1;
  };
  let i: number = 0;
  while (i < source.length) {
    const ch: string = source[i]!;
    if (ch === "-" && source[i + 1] === "-") {
      const lvl: number = longLevel(i + 2);
      if (lvl >= 0) {
        const close: string = "]" + "=".repeat(lvl) + "]";
        const endIdx: number = source.indexOf(close, i + 2 + lvl + 2);
        const to: number = endIdx < 0 ? source.length : endIdx + close.length;
        blank(i, to);
        i = to;
      } else {
        let j: number = i;
        while (j < source.length && source[j] !== "\n") j++;
        blank(i, j);
        i = j;
      }
      continue;
    }
    const strLvl: number = longLevel(i);
    if (strLvl >= 0) {
      const close: string = "]" + "=".repeat(strLvl) + "]";
      const endIdx: number = source.indexOf(close, i + strLvl + 2);
      const to: number = endIdx < 0 ? source.length : endIdx + close.length;
      blank(i, to);
      i = to;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      let j: number = i + 1;
      while (j < source.length) {
        const c: string = source[j]!;
        if (c === "\\") { j += 2; continue; }
        if (c === ch) { j++; break; }
        j++;
      }
      blank(i, Math.min(j, source.length));
      i = j;
      continue;
    }
    i++;
  }
  return out.join("");
}

function luaBlockBalanceError(source: string, stripped: string): string | null {
  const lineOf = (idx: number): number => source.slice(0, idx).split("\n").length;
  const stack: LuaOpenBlock[] = [];
  const tokenRe: RegExp = /[A-Za-z_][A-Za-z0-9_]*/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(stripped)) !== null) {
    const word: string = m[0];
    const idx: number = m.index;
    const prev: string = idx > 0 ? source[idx - 1]! : "";
    const prev2: string = idx > 1 ? source[idx - 2]! : "";
    if ((prev === "." && prev2 !== ".") || (prev === ":" && prev2 !== ":")) continue;
    if (word === "function" || word === "if" || word === "repeat") {
      stack.push({ kind: word, index: idx });
    } else if (word === "for" || word === "while") {
      stack.push({ kind: word === "for" ? "pending:for" : "pending:while", index: idx });
    } else if (word === "do") {
      const top: LuaOpenBlock | undefined = stack[stack.length - 1];
      if (top !== undefined && (top.kind === "pending:for" || top.kind === "pending:while")) {
        top.kind = top.kind.slice(8) as LuaBlockKind;
      } else {
        stack.push({ kind: "do", index: idx });
      }
    } else if (word === "end") {
      const top: LuaOpenBlock | undefined = stack.pop();
      if (top === undefined) return `surplus end at line ${lineOf(idx)}`;
      if (top.kind === "repeat") return `end at line ${lineOf(idx)} closes repeat from line ${lineOf(top.index)}`;
      if (top.kind.startsWith("pending:")) return `end at line ${lineOf(idx)} closes ${top.kind} from line ${lineOf(top.index)} before its do`;
    } else if (word === "until") {
      const top: LuaOpenBlock | undefined = stack.pop();
      if (top === undefined) return `surplus until at line ${lineOf(idx)}`;
      if (top.kind !== "repeat") return `until at line ${lineOf(idx)} closes ${top.kind} from line ${lineOf(top.index)}`;
    }
  }
  if (stack.length > 0) {
    const top: LuaOpenBlock = stack[stack.length - 1]!;
    return `unclosed ${top.kind} from line ${lineOf(top.index)}: final depth ${stack.length}`;
  }
  return null;
}

test("epic2 balance: loader.lua and polyfills.lua both end at block depth 0, never negative", () => {
  for (const [name, source] of [["loader.lua", src], ["polyfills.lua", polySrc]] as const) {
    const stripped: string = stripLuaCommentsAndStrings(source);
    assert.equal(stripped.length, source.length, `${name}: strip preserves length`);
    const err: string | null = luaBlockBalanceError(source, stripped);
    assert.ok(err === null, `${name}: ${err ?? "block balance failed"}`);
  }
});

test("epic2 register budget: main-chunk top-level locals stay under the Luau 200 cap (epic2 closure-wrapped)", () => {
  const stripped = src.replace(/^;?\(function\(\)\r?\n[\s\S]*?^end\)\(\)\r?\n/gm, "");
  const topLevelLocals = stripped.split(/\r?\n/).filter((line: string) => /^local\s/.test(line));
  assert.ok(
    topLevelLocals.length <= 195,
    `main-chunk top-level locals = ${topLevelLocals.length} (must stay <= 195)`,
  );
});

test("epic2 preservation: protocol version untouched", () => {
  assert.match(src, /local PROTOCOL_VERSION = "14"/);
});
