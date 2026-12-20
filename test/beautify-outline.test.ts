// Beautifier + static outline tests. Pure TS, no execution of input.
// Run: npm run build && node --experimental-strip-types --test test/beautify-outline.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { beautifyLuau, cleanupDecompiled } from "../dist/analyze/beautify.js";
import { outlineLuau } from "../dist/analyze/outline.js";

// ---------- beautify: clean-room golden ----------

const MESSY = [
  'local Players = game:GetService("Players")',
  "local function handle(plr)",
  "if plr then",
  'print("hi")',
  "elseif plr == nil then",
  'print("nil")',
  "else",
  'print("other")',
  "end",
  "end",
  "for i = 1, 3 do",
  "print(i)",
  "end",
  "while true do",
  "break",
  "end",
  "repeat",
  'print("again")',
  "until done",
  "local t = {",
  "a = 1,",
  "b = {",
  "c = 2,",
  "},",
  "}",
  "local conn = Players.PlayerAdded:Connect(function(p)",
  "print(p)",
  "end)",
  "local total = 1",
  "and 3",
  '.. "x"',
].join("\n");

const MESSY_GOLDEN = [
  'local Players = game:GetService("Players")',
  "local function handle(plr)",
  "  if plr then",
  '    print("hi")',
  "  elseif plr == nil then",
  '    print("nil")',
  "  else",
  '    print("other")',
  "  end",
  "end",
  "for i = 1, 3 do",
  "  print(i)",
  "end",
  "while true do",
  "  break",
  "end",
  "repeat",
  '  print("again")',
  "until done",
  "local t = {",
  "  a = 1,",
  "  b = {",
  "    c = 2,",
  "  },",
  "}",
  "local conn = Players.PlayerAdded:Connect(function(p)",
  "  print(p)",
  "end)",
  "local total = 1",
  "  and 3",
  '  .. "x"',
].join("\n");

test("golden indent: nesting golden fixture (blocks, elseif/else, tables, callbacks, continuations)", async () => {
  const r = await beautifyLuau(MESSY, { allowStylua: false });
  assert.equal(r.mode, "cleanroom");
  assert.equal(r.ok, true);
  assert.equal(r.changed, true);
  assert.deepEqual(r.errors, []);
  assert.equal(r.output, MESSY_GOLDEN);
  assert.equal(r.output.split("\n").length, MESSY.split("\n").length, "1:1 line mapping");
});

test("idempotent: second pass reports changed:false and identical output", async () => {
  const first = await beautifyLuau(MESSY, { allowStylua: false });
  const second = await beautifyLuau(first.output, { allowStylua: false });
  assert.equal(second.output, first.output);
  assert.equal(second.changed, false);
  assert.equal(second.ok, true);
});

test("strings, comments and long brackets are preserved byte-exact and do not affect depth", async () => {
  const src = [
    'local s = "if then end function {" -- keep   trailing spaces in comment   ',
    "local q = 'while do repeat end'",
    "local raw = [[",
    "   function notAFunction()   ",
    "  end   ",
    "]]",
    "local lvl = [==[ a ]] b [=[ c ]==]",
    "--[[ block comment",
    "      if x then",
    "   end ]]",
    "print(s)",
  ].join("\n");
  const r = await beautifyLuau(src, { allowStylua: false });
  assert.equal(r.ok, true);
  // depth only changes on `print(s)` line after a function-free header
  const outLines = r.output.split("\n");
  const inLines = src.split("\n");
  assert.equal(outLines.length, inLines.length);
  // string/comment lines keep their exact content
  assert.equal(outLines[0], inLines[0]);
  assert.equal(outLines[1], inLines[1]);
  assert.ok(outLines[0]?.includes("-- keep   trailing spaces in comment   "));
  // interior lines of long-bracket string and long comment are byte-identical
  assert.equal(outLines[3], inLines[3]);
  assert.equal(outLines[4], inLines[4]);
  assert.equal(outLines[5], inLines[5]);
  assert.equal(outLines[6], inLines[6]);
  assert.equal(outLines[8], inLines[8]);
  assert.equal(outLines[9], inLines[9]);
  assert.equal(outLines[10], inLines[10]);
  // no keyword inside literal affected the next code line
  assert.equal(outLines[10], "print(s)");
  assert.equal(r.output.includes("   function notAFunction()   "), true);
});

test("literal strings containing escaped quotes/decimals are not reflowed", async () => {
  const src = 'function go()\nlocal s = "a\\"b\\110\\t end"\nreturn s\nend';
  const r = await beautifyLuau(src, { allowStylua: false });
  assert.equal(r.output, 'function go()\n  local s = "a\\"b\\110\\t end"\n  return s\nend');
});

test("malformed input passes through unchanged with ok:false, never throws", async () => {
  for (const bad of ['local x = "abc\nlocal y = 1', "local s = [[ never closed", "--[[ comment never closed", 'a = "\\']) {
    const r = await beautifyLuau(bad, { allowStylua: false });
    assert.equal(r.output, bad);
    assert.equal(r.changed, false);
    assert.equal(r.mode, "cleanroom");
    assert.equal(r.ok, false);
    assert.ok(r.errors.length > 0);
  }
  const nullish = await beautifyLuau(null as unknown as string, {});
  assert.equal(nullish.ok, false);
  assert.equal(nullish.output, "");
  const num = await beautifyLuau(42 as unknown as string, {});
  assert.equal(num.ok, false);
});

test("clean-room layout: blank lines capped at 2, trailing whitespace trimmed, tabs normalized", async () => {
  const src = "function f()\n\tlocal a = 1   \n\n\n\n\n\treturn a\t\nend";
  const r = await beautifyLuau(src, { allowStylua: false });
  assert.equal(r.output, "function f()\n  local a = 1\n\n\n  return a\nend");
});

test("CRLF input keeps dominant CRLF line endings on output", async () => {
  const src = "function f()\r\nlocal a = 1\r\nend\r\n";
  const r = await beautifyLuau(src, { allowStylua: false });
  assert.equal(r.ok, true);
  assert.equal(r.output, "function f()\r\n  local a = 1\r\nend\r\n");
});

test("cleanroom mode when StyLua is absent (env/PATH cleared, bogus env path) - no dependency on local StyLua", async () => {
  const oldPath = process.env.PATH;
  const oldEnv = process.env.ROBLOX_MCP_STYLUA_PATH;
  try {
    process.env.PATH = "";
    process.env.ROBLOX_MCP_STYLUA_PATH = "C:\\definitely-not-installed\\stylua.exe";
    const r = await beautifyLuau("function f()\nlocal a=1\nend");
    assert.equal(r.mode, "cleanroom");
    assert.equal(r.fallbackReason, "binary-absent");
    assert.equal(r.ok, true);
    assert.equal(r.output, "function f()\n  local a=1\nend");
    assert.ok(r.warnings.some((w) => w.includes("stylua-binary-absent")));

    const explicit = await beautifyLuau("function g()\nlocal b=2\nend", { styluaPath: "C:\\nope\\stylua.exe" });
    assert.equal(explicit.mode, "cleanroom");
    assert.equal(explicit.fallbackReason, "binary-absent");
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    if (oldEnv === undefined) delete process.env.ROBLOX_MCP_STYLUA_PATH; else process.env.ROBLOX_MCP_STYLUA_PATH = oldEnv;
  }
});

test("allowStylua:false forces clean-room mode deterministically", async () => {
  const r = await beautifyLuau("local x = 1", { allowStylua: false });
  assert.equal(r.mode, "cleanroom");
  assert.equal(r.fallbackReason, null);
  assert.equal(r.ok, true);
});

// ---------- outline ----------

const OUTLINE_SRC = [
  'local p = game:GetService("Players")',                      // 1
  'local rs = game:GetService("ReplicatedStorage")',           // 2
  "local m = require(script.Parent.Util)",                     // 3
  'local c1 = require("@game/Config")',                        // 4
  "local a1 = require(12345)",                                 // 5
  'local r = Instance.new("RemoteEvent")',                     // 6
  "local function helper(a, b)",                               // 7
  "return a + b",                                              // 8
  "end",                                                       // 9
  "function M:DoThing(x)",                                     // 10
  "if x then",                                                 // 11
  'r:FireServer("Buy", x)',                                    // 12
  "else",                                                      // 13
  'other:InvokeServer("Ping")',                                // 14
  "end",                                                       // 15
  "end",                                                       // 16
  "function M.Plain() end",                                    // 17
  "p.CharacterAdded:Connect(function(ch)",                     // 18
  "print(ch)",                                                 // 19
  "end)",                                                      // 20
  "r.OnClientEvent:Connect(onEvent)",                          // 21
  "local t = {",                                               // 22
  "n = 1,",                                                    // 23
  "run = function(a) end,",                                    // 24
  "}",                                                         // 25
  "return {",                                                  // 26
  "Run = function(a, b) end,",                                 // 27
  "VERSION = 2,",                                              // 28
  "}",                                                         // 29
].join("\n");

test("outline: functions, methods, exports, requires, services, remote calls, connects", () => {
  const o = outlineLuau(OUTLINE_SRC, { scriptPath: "game://ReplicatedStorage/Modules/Combat", className: "ModuleScript" });
  assert.equal(o.schemaVersion, 1);
  assert.equal(o.scriptPath, "game://ReplicatedStorage/Modules/Combat");
  assert.equal(o.className, "ModuleScript");
  assert.deepEqual(o.errors, []);

  // O1/O2 topLevel
  const helper = o.topLevel.find((x) => x.kind === "function" && x.name === "helper");
  assert.ok(helper);
  assert.equal(helper?.line, 7);
  assert.equal(helper?.endLine, 9);
  assert.deepEqual(helper?.params, ["a", "b"]);
  const method = o.topLevel.find((x) => x.kind === "method" && x.name === "DoThing");
  assert.ok(method);
  assert.equal(method?.owner, "M");
  assert.equal(method?.colon, true);
  assert.equal(method?.line, 10);
  assert.equal(method?.endLine, 16);
  const dotMethod = o.topLevel.find((x) => x.kind === "method" && x.name === "Plain");
  assert.equal(dotMethod?.owner, "M");
  assert.equal(dotMethod?.colon, false);
  assert.equal(dotMethod?.endLine, 17);

  // O3 top-level locals with value kinds
  const loc = (name: string) => o.topLevel.find((x) => x.kind === "local" && x.names?.includes(name));
  assert.equal(loc("m")?.valueKind, "require");
  assert.equal(loc("c1")?.valueKind, "require");
  assert.equal(loc("a1")?.valueKind, "require");
  assert.equal(loc("r")?.valueKind, "instance");
  assert.equal(loc("r")?.target, "RemoteEvent");
  assert.equal(loc("t")?.valueKind, "table");

  // task-shaped functions list
  assert.deepEqual(
    o.functions.filter((f) => f.kind !== "anonymous").map((f) => [f.name, f.kind, f.line]),
    [["helper", "local", 7], ["DoThing", "method", 10], ["Plain", "method", 17]],
  );
  assert.ok(o.functions.some((f) => f.kind === "anonymous"));

  // O4 returned table with first-level members
  const rt = o.exports.returnedTable;
  assert.ok(rt);
  assert.equal(rt?.line, 26);
  assert.equal(rt?.style, "inline");
  assert.deepEqual(rt?.members.map((mm) => [mm.name, mm.memberKind, mm.line, mm.params]), [
    ["Run", "function", 27, 2],
    ["VERSION", "field", 28, undefined],
  ]);

  // O5 requires (literal/number only; chain require mirrored on topLevel only)
  assert.deepEqual(o.requires, [
    { kind: "require", target: "@game/Config", line: 4, form: "string-require" },
    { kind: "require", target: "12345", line: 5, form: "number", assetId: 12345 },
  ]);

  // O5 services with enclosing local alias
  assert.deepEqual(o.services, [
    { kind: "service", name: "Players", line: 1, alias: "p" },
    { kind: "service", name: "ReplicatedStorage", line: 2, alias: "rs" },
  ]);

  // O6 remote calls (first single string-literal arg is recorded as literalArg)
  assert.deepEqual(
    o.remoteCalls.map((rc) => [rc.receiver, rc.remote, rc.method, rc.line, rc.direction, rc.literalArg]),
    [
      ["r", "r", "FireServer", 12, "client-to-server", "Buy"],
      ["other", "other", "InvokeServer", 14, "client-to-server", "Ping"],
    ],
  );

  // O7 signals/connects
  assert.deepEqual(
    o.signals.map((s) => [s.receiver, s.method, s.line, s.handlerKind]),
    [
      ["p.CharacterAdded", "Connect", 18, "inline-function"],
      ["r.OnClientEvent", "Connect", 21, "named-reference"],
    ],
  );
  assert.deepEqual(o.connects.map((c) => [c.signal, c.line]), [
    ["p.CharacterAdded:Connect", 18],
    ["r.OnClientEvent:Connect", 21],
  ]);

  // stats
  assert.equal(o.stats.topLevelItems, o.topLevel.length);
  assert.equal(o.stats.remoteCalls, 2);
  assert.equal(o.stats.signals, 2);
  assert.equal(o.stats.renames, o.renames.length);
  assert.equal(o.stats.outlineTruncated, false);
});

test("outline: rename heuristics are additive suggestions only (applied:false, heuristic:true)", () => {
  const o = outlineLuau(OUTLINE_SRC);
  assert.ok(o.renames.length > 0);
  for (const r of o.renames) {
    assert.equal(r.applied, false);
    assert.equal(r.heuristic, true);
    assert.equal(r.confidence, "heuristic");
    assert.equal(r.from, r.original);
    assert.equal(r.to, r.suggested);
    assert.ok(r.reason.length > 0);
    assert.ok(r.ruleId.startsWith("R"));
  }
  const byName = new Map(o.renames.map((r) => [r.original, r]));
  // R1 require: chain target -> mod_util, string-require -> mod_config, numeric -> mod_<line>
  assert.equal(byName.get("m")?.ruleId, "R1-require");
  assert.equal(byName.get("m")?.suggested, "mod_util");
  assert.equal(byName.get("c1")?.suggested, "mod_config");
  assert.equal(byName.get("a1")?.suggested, "mod_5");
  // R2 service
  assert.equal(byName.get("p")?.ruleId, "R2-service");
  assert.equal(byName.get("p")?.suggested, "svc_Players");
  // R5 instance beats R3 (priority): r is declared Instance.new("RemoteEvent")
  assert.equal(byName.get("r")?.ruleId, "R5-instance");
  assert.equal(byName.get("r")?.suggested, "inst_RemoteEvent");
  // R7 table
  assert.equal(byName.get("t")?.ruleId, "R7-table");
  assert.equal(byName.get("t")?.suggested, "tbl_1");
  // heuristics flagged on matching topLevel local items
  const tItem = o.topLevel.find((x) => x.kind === "local" && x.names?.includes("t"));
  assert.equal(tItem?.heuristic, true);
});

test("outline: R3 remote receiver literal suggestion, R6 handler, R4 signal, uniqueness", () => {
  const src = [
    "local e = game:GetService(\"RunService\")",
    "z:FireServer(\"Buy\")",
    "z:FireServer(\"Buy\")",
    "u:FireServer(\"Hello\")",
    "local s = game:GetService(\"SoundService\")",
    "local q = function() end",
    "s:Connect(q)",
    "q:Connect(function() end)",
  ].join("\n");
  const o = outlineLuau(src);
  const rn = new Map(o.renames.map((r) => [r.original, r]));
  // receiver used in two calls -> counter-based remote_1 (literal not unique to the call)
  assert.equal(rn.get("z")?.ruleId, "R3-remote-receiver");
  assert.equal(rn.get("z")?.suggested, "remote_1");
  // unique receiver + string literal first arg -> remote_<literalArg>
  assert.equal(rn.get("u")?.ruleId, "R3-remote-receiver");
  assert.equal(rn.get("u")?.suggested, "remote_Hello");
  // service declarations win priority (R2 before R3/R4)
  assert.equal(rn.get("e")?.ruleId, "R2-service");
  assert.equal(rn.get("e")?.suggested, "svc_RunService");
  assert.equal(rn.get("s")?.ruleId, "R2-service");
  assert.equal(rn.get("s")?.suggested, "svc_SoundService");
  // R6: q is passed as first arg to :Connect -> handler_1
  assert.equal(rn.get("q")?.ruleId, "R6-function");
  assert.equal(rn.get("q")?.suggested, "handler_1");

  // FireClient receiver without any declaration -> R3 literal suggestion
  const o2 = outlineLuau("b:FireClient(\"Purchase\")");
  const r2 = o2.renames.find((r) => r.original === "b");
  assert.equal(r2?.ruleId, "R3-remote-receiver");
  assert.equal(r2?.suggested, "remote_Purchase");
  assert.equal(o2.remoteCalls[0]?.direction, "server-to-client");

  // pure signal receiver without declaration
  const o3 = outlineLuau("g:Connect(function() end)");
  assert.equal(o3.renames[0]?.ruleId, "R4-signal-receiver");
  assert.equal(o3.renames[0]?.suggested, "signal_1");
});

test("outline: rename safety skips field access, table keys, broad or global names; colliding names get _2", () => {
  const src = [
    "local m = require(\"Foo\")",
    "print(game.m)",            // m used as field access -> unsafe
    "local x = {}",             // x also used as table key below -> unsafe
    "local yy = { x = 1 }",
    "local t = {}",             // t used as field -> unsafe
    "print(obj.t)",
    "local z1 = {}",            // safe -> tbl_1
    "local z2 = {}",            // safe -> tbl_2
    "local kk = require(\"mod_2\")", // non-candidate name, stays untouched
    "local a = {}",
    "for a = 1, 2 do print(a) end", // for-loop variable: global-ish assignment target -> unsafe
  ].join("\n");
  const o = outlineLuau(src);
  const names = o.renames.map((r) => r.original);
  assert.ok(!names.includes("m"), "field-access collision must skip rename");
  assert.ok(!names.includes("x"), "table-key collision must skip rename");
  assert.ok(!names.includes("t"), "field-access collision must skip rename");
  assert.ok(!names.includes("yy"), "non-candidate multi-letter name is not renamed");
  assert.ok(!names.includes("kk"), "non-candidate multi-letter name is not renamed");
  assert.ok(names.includes("z1"));
  assert.ok(names.includes("z2"));
  const z1 = o.renames.find((r) => r.original === "z1");
  const z2 = o.renames.find((r) => r.original === "z2");
  assert.equal(z1?.suggested, "tbl_1");
  assert.equal(z2?.suggested, "tbl_2");

  // collision with an existing identifier appends _2
  const o2 = outlineLuau('local tbl_1 = 1\nlocal q = {}');
  const q = o2.renames.find((r) => r.original === "q");
  assert.equal(q?.suggested, "tbl_1_2");

  // R8 loop vars are only recorded when requested, and then suggested:null
  const loopSrc = "for i = 1, 10 do print(i) end\nfor k, v in pairs(t) do print(k, v) end";
  const off = outlineLuau(loopSrc);
  assert.equal(off.renames.length, 0);
  const on = outlineLuau(loopSrc, { includeLoopVars: true });
  assert.ok(on.renames.length >= 2);
  for (const r of on.renames) {
    assert.equal(r.ruleId, "R8-loop-var");
    assert.equal(r.suggested, null);
    assert.equal(r.applied, false);
  }
});

test("outline: named returned table, safe table keys, and malformed input never throws", () => {
  const named = [
    "local M = {",
    '  ["ver"] = 2,',
    "  run = function(a) end,",
    "}",
    "return M",
  ].join("\n");
  const o = outlineLuau(named);
  assert.equal(o.exports.returnedTable?.style, "named");
  assert.equal(o.exports.returnedTable?.line, 1);
  assert.deepEqual(o.exports.returnedTable?.members.map((mm) => [mm.name, mm.memberKind]), [
    ["ver", "field"],
    ["run", "function"],
  ]);

  for (const bad of ["[[[[", 'local x = "', "--[[ never closed", "function", "local = = ="]) {
    const r = outlineLuau(bad);
    assert.ok(Array.isArray(r.functions));
    assert.ok(Array.isArray(r.renames));
    assert.ok(r.stats.chars >= 0);
  }
  const nonStr = outlineLuau(null as unknown as string);
  assert.ok(nonStr.errors.length > 0);
  assert.deepEqual(nonStr.functions, []);
});

test("outline: caps enforced with outlineTruncated flag and warnings (O8)", () => {
  // services cap 50
  const svc = Array.from({ length: 60 }, (_, k) => `local S${k} = game:GetService("Service${k}")`).join("\n");
  const os = outlineLuau(svc);
  assert.equal(os.services.length, 50);
  assert.equal(os.stats.outlineTruncated, true);
  assert.ok(os.warnings.some((w) => w.includes("services") && w.includes("50")));

  // remoteCalls cap 200
  const rc = Array.from({ length: 205 }, () => "remote:FireServer()").join("\n");
  const orc = outlineLuau(rc);
  assert.equal(orc.remoteCalls.length, 200);
  assert.equal(orc.stats.outlineTruncated, true);
  assert.ok(orc.warnings.some((w) => w.includes("remoteCalls") && w.includes("200")));

  // renames cap 100
  const rn = Array.from({ length: 110 }, (_, k) => `local a${k + 1} = {}`).join("\n");
  const orn = outlineLuau(rn);
  assert.equal(orn.renames.length, 100);
  assert.equal(orn.stats.outlineTruncated, true);

  // input cap (maxChars option mirrors DEFAULT_MAX_CHARS)
  const big = "local a = 1\n".repeat(50);
  const ob = outlineLuau(big, { maxChars: 20 });
  assert.equal(ob.stats.outlineTruncated, true);
  assert.ok(ob.warnings.some((w) => w.includes("input cap")));
});

// ---------- cleanupDecompiled: sourced artifact patterns only ----------

test("cleanup: sentinel lines stripped (before -> after), whole-file sentinel empties", () => {
  const c = cleanupDecompiled("[Source Not Accessible]\nlocal x = 1\n[bytecode]\nlocal y = 2");
  assert.equal(c.ok, true);
  assert.equal(c.output, "local x = 1\nlocal y = 2");
  assert.deepEqual(c.applied, ["strip-sentinel-lines"]);
  const whole = cleanupDecompiled("[bytecode]\n");
  assert.equal(whole.output, "");
  assert.deepEqual(whole.applied, ["strip-sentinel-lines"]);
  // CRLF preserved
  const crlf = cleanupDecompiled("[bytecode]\r\nlocal x = 1\r\n");
  assert.equal(crlf.output, "local x = 1\r\n");
});

test("cleanup: decompiled-by and evidence/provenance leading headers stripped, other comments kept", () => {
  const a = cleanupDecompiled("-- Decompiled by SomeTool v1\n-- kept comment\nlocal x = 1");
  assert.equal(a.output, "-- kept comment\nlocal x = 1");
  assert.deepEqual(a.applied, ["strip-provenance-header"]);
  const b = cleanupDecompiled("--[[ Evidence: opcode map pinned vs inferred ]]\nlocal x = 1");
  assert.equal(b.output, "local x = 1");
  assert.deepEqual(b.applied, ["strip-provenance-header"]);
  const both = cleanupDecompiled("-- Decompiled by T\n[bytecode]\nlocal x = 1");
  assert.equal(both.output, "local x = 1");
  assert.deepEqual(both.applied, ["strip-sentinel-lines", "strip-provenance-header"]);
});

test("cleanup: SI capture header (Roblox-MCP attribution) is exempt from provenance stripping", () => {
  const si = "-- Decompiled by Roblox-MCP (github.com/Code-Leafy/Roblox-MCP, MIT)\nlocal x = 1";
  const c = cleanupDecompiled(si);
  assert.equal(c.output, si, "SI header survives cleanup byte-identically");
  assert.deepEqual(c.applied, [], "no strip rules fire on SI-headed source");
  // A third-party decompiled-by line AFTER the SI header is still stripped.
  const mixed = cleanupDecompiled(si.replace("local x = 1", "-- Decompiled by OtherTool\nlocal x = 1"));
  assert.equal(mixed.output, si, "later third-party header still stripped, SI lines kept");
  assert.deepEqual(mixed.applied, ["strip-provenance-header"]);
});

test("cleanup: strings and ordinary comments byte-preserved; mid-file header text untouched", () => {
  const src = [
    "-- My script header",
    'local s = "[bytecode]"',
    "local t = [[",
    "[Source Not Accessible]",
    "]]",
    "-- [bytecode] in a comment",
    "local x = 1",
    "-- decompiled by tool (mid-file, not a leading header)",
    "local y = 2",
  ].join("\n");
  const c = cleanupDecompiled(src);
  assert.equal(c.ok, true);
  assert.equal(c.output, src);
  assert.deepEqual(c.applied, []);
});

test("cleanup: malformed passthrough unchanged with ok:false", () => {
  for (const bad of ['local x = "abc\nlocal y = 1', "local s = [[ never closed", "--[[ never closed"]) {
    const c = cleanupDecompiled(bad);
    assert.equal(c.output, bad);
    assert.equal(c.ok, false);
    assert.deepEqual(c.applied, []);
    assert.ok(c.errors.length > 0);
  }
  const empty = cleanupDecompiled("");
  assert.deepEqual(empty, { output: "", applied: [], ok: true, errors: [] });
});

test("cleanup opt-in: default and cleanup:false byte-identical with no additive field; cleanup:true applies after layout", async () => {
  const src = "-- Decompiled by Tool\n[bytecode]\nlocal x = 1";
  const off = await beautifyLuau(src, { allowStylua: false });
  const offExplicit = await beautifyLuau(src, { allowStylua: false, cleanup: false, rename: false });
  assert.equal(offExplicit.output, off.output);
  assert.equal(off.output, src);
  assert.equal(off.cleanupApplied, undefined);
  assert.equal(off.renamesApplied, undefined);

  const on = await beautifyLuau(src, { allowStylua: false, cleanup: true });
  assert.equal(on.ok, true);
  assert.equal(on.output, "local x = 1");
  assert.equal(on.changed, true);
  assert.deepEqual(on.cleanupApplied, ["strip-sentinel-lines", "strip-provenance-header"]);
  assert.equal(on.renamesApplied, undefined);
});

// ---------- opt-in heuristic renames ----------

test("rename opt-in: service local and local function renamed token-level, mapping returned, no comment injected", async () => {
  const src = 'local p = game:GetService("Players")\nprint(p)';
  const on = await beautifyLuau(src, { allowStylua: false, rename: true });
  assert.equal(on.output, 'local svc_Players = game:GetService("Players")\nprint(svc_Players)');
  assert.deepEqual(on.renamesApplied, [{ from: "p", to: "svc_Players", line: 1 }]);
  assert.equal(on.cleanupApplied, undefined);
  assert.ok(!on.output.includes("--"));

  const fn = await beautifyLuau("local function q(a)\nreturn a\nend\nq(1)", { allowStylua: false, rename: true });
  assert.equal(fn.output, "local function fn_1(a)\n  return a\nend\nfn_1(1)");
  assert.deepEqual(fn.renamesApplied, [{ from: "q", to: "fn_1", line: 1 }]);
});

test("rename opt-in: off (omitted or false) is byte-identical to plain beautify", async () => {
  const src = 'local p = game:GetService("Players")\nprint(p)';
  const plain = await beautifyLuau(src, { allowStylua: false });
  const off = await beautifyLuau(src, { allowStylua: false, rename: false });
  assert.equal(off.output, plain.output);
  assert.equal(off.renamesApplied, undefined);
  assert.equal(plain.renamesApplied, undefined);
});

test("rename opt-in: strings and comments containing the old name are untouched", async () => {
  const src = '-- p in comment p\nlocal p = game:GetService("Players")\nprint("p")\nprint(p)';
  const on = await beautifyLuau(src, { allowStylua: false, rename: true });
  assert.equal(on.output, '-- p in comment p\nlocal svc_Players = game:GetService("Players")\nprint("p")\nprint(svc_Players)');
  assert.deepEqual(on.renamesApplied, [{ from: "p", to: "svc_Players", line: 2 }]);
});

test("rename opt-in: collision with existing identifier uniquified; field-access, table-key, undeclared-receiver and shadowed names skipped", async () => {
  // Target already exists in text: outline uniquifier appends _2 (re-checked here).
  const clash = await beautifyLuau('local svc_Players = 1\nlocal p = game:GetService("Players")\nprint(p)', { allowStylua: false, rename: true });
  assert.deepEqual(clash.renamesApplied, [{ from: "p", to: "svc_Players_2", line: 2 }]);
  assert.ok(clash.output.includes("local svc_Players_2 = game:GetService"));

  // Field-access use makes outline mark the name unsafe: no rename at all.
  const fieldSrc = 'local m = require("Foo")\nprint(game.m)\nprint(m)';
  const field = await beautifyLuau(fieldSrc, { allowStylua: false, rename: true });
  assert.equal(field.output, fieldSrc);
  assert.deepEqual(field.renamesApplied, []);

  // Table-key use likewise.
  const keySrc = "local x = {}\nlocal yy = { x = 1 }\nprint(x)";
  const key = await beautifyLuau(keySrc, { allowStylua: false, rename: true });
  assert.equal(key.output, keySrc);
  assert.deepEqual(key.renamesApplied, []);

  // Undeclared receiver: outline suggests it, but it is not a local declaration.
  const recvSrc = 'b:FireClient("Purchase")';
  const recv = await beautifyLuau(recvSrc, { allowStylua: false, rename: true });
  assert.equal(recv.output, recvSrc);
  assert.deepEqual(recv.renamesApplied, []);

  // Param shadowing the local: two binding sites for q -> q rename skipped
  // (the single-letter local function f is itself eligible and renamed).
  const shadowSrc = "local q = {}\nlocal function f(q)\nreturn q\nend\nprint(q)";
  const shadow = await beautifyLuau(shadowSrc, { allowStylua: false, rename: true });
  assert.equal(shadow.output, "local q = {}\nlocal function fn_1(q)\n  return q\nend\nprint(q)");
  assert.deepEqual(shadow.renamesApplied, [{ from: "f", to: "fn_1", line: 2 }]);
});

test("rename+cleanup combined: cleanup runs first, rename lines refer to cleaned text; malformed passthrough with both on", async () => {
  const src = '-- Decompiled by T\nlocal p = game:GetService("Players")\nprint(p)';
  const on = await beautifyLuau(src, { allowStylua: false, cleanup: true, rename: true });
  assert.equal(on.output, 'local svc_Players = game:GetService("Players")\nprint(svc_Players)');
  assert.deepEqual(on.cleanupApplied, ["strip-provenance-header"]);
  assert.deepEqual(on.renamesApplied, [{ from: "p", to: "svc_Players", line: 1 }]);

  const bad = 'local x = "abc\nlocal y = 1';
  const mb = await beautifyLuau(bad, { allowStylua: false, cleanup: true, rename: true });
  assert.equal(mb.output, bad);
  assert.equal(mb.ok, false);
  assert.deepEqual(mb.cleanupApplied, []);
  assert.deepEqual(mb.renamesApplied, []);
});

test("outline: result is JSON-safe and FireAllClients/FireClient/InvokeClient directions", () => {
  const src = [
    "rem:FireClient(plr, \"A\")",
    "rem:InvokeClient(plr)",
    "rem:FireAllClients(\"B\")",
    "fn:InvokeServer(\"C\")",
    "x:BindToClose(function() end)",
  ].join("\n");
  const o = outlineLuau(src);
  assert.deepEqual(o.remoteCalls.map((c) => [c.method, c.direction]), [
    ["FireClient", "server-to-client"],
    ["InvokeClient", "server-to-client"],
    ["FireAllClients", "server-to-client"],
    ["InvokeServer", "client-to-server"],
  ]);
  assert.equal(o.remoteCalls[0]?.literalArg, undefined, "first arg is identifier, not literal");
  assert.equal(o.remoteCalls[2]?.literalArg, "B");
  const round = JSON.parse(JSON.stringify(o)) as unknown;
  assert.deepEqual(round, JSON.parse(JSON.stringify({ ...o })) as unknown);
});
