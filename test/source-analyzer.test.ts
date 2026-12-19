// Static Luau source analyzer tests. Pure TS, no execution of input.
// Run: npm run build && node --experimental-strip-types --test test/source-analyzer.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeSource } from "../dist/analyze/sourceAnalyzer.js";

test("empty input yields empty, non-truncated result", () => {
  const r = analyzeSource("");
  assert.deepEqual(r.stats, { chars: 0, lines: 0, truncated: false });
  assert.deepEqual(r.strings, []);
  assert.deepEqual(r.errors, []);
  assert.equal(r.decoded, undefined);
});

test("truncated mid-string: partial value, medium confidence, error recorded, no throw", () => {
  const r = analyzeSource('local s = "abc');
  assert.equal(r.strings.length, 1);
  assert.equal(r.strings[0]?.value, "abc");
  assert.equal(r.strings[0]?.confidence, "medium");
  assert.ok(r.errors.some((e) => e.includes("unterminated string")));
});

test("non-Luau binary-ish input does not throw and is flagged", () => {
  const bin = "\x00\x01\x02\x03\xff\xfe garbage \x07\x08".repeat(20);
  const r = analyzeSource(bin);
  assert.ok(r.stats.chars > 0);
  assert.ok(r.errors.some((e) => e.includes("binary")));
  assert.ok(Array.isArray(r.strings));
});

test("malformed inputs never throw", () => {
  for (const bad of ["[[[[", "local x = '", "--[[ never closed", '"\\999\\x"', "local \u{1F600} ="]) {
    const r = analyzeSource(bad);
    assert.ok(r.stats.chars >= 0);
    assert.ok(Array.isArray(r.errors));
  }
  // Runtime non-string guard
  const r = analyzeSource(null as unknown as string);
  assert.equal(r.stats.chars, 0);
  assert.ok(r.errors.length > 0);
});

test("huge input guard: maxChars truncates and flags", () => {
  const big = "local x = 1\n".repeat(1000);
  const r = analyzeSource(big, { maxChars: 100 });
  assert.equal(r.stats.truncated, true);
  assert.ok(r.stats.chars <= 100);
  const r2 = analyzeSource(big);
  assert.equal(r2.stats.truncated, false);
  assert.equal(r2.stats.chars, big.length);
});

test("unicode strings and line counting", () => {
  const src = 'local a = "héllo 😀"\nlocal b = "tab\\tsep"\nlocal c = "\\u{41}\\u{1F600}"';
  const r = analyzeSource(src);
  assert.equal(r.stats.lines, 3);
  assert.equal(r.strings[0]?.value, "héllo 😀");
  assert.equal(r.strings[2]?.value, "A😀");
});

test("escape decoding: \\n \\ddd \\\\ \\\" \\xHH", () => {
  const src = String.raw`local s = "a\n\104\105\\b\"c\x41"`;
  const r = analyzeSource(src);
  assert.equal(r.strings[0]?.value, "a\nhi\\b\"cA");
  assert.equal(r.strings[0]?.confidence, "high");
});

test("long-bracket strings and comments", () => {
  const src = "--[==[ block\ncomment ]==]\nlocal s = [[raw \\n text]]\nlocal t = [=[a ] b]=]";
  const r = analyzeSource(src);
  assert.equal(r.comments.length, 1);
  assert.ok(r.comments[0]?.text.includes("block"));
  assert.equal(r.strings[0]?.value, "raw \\n text");
  assert.equal(r.strings[1]?.value, "a ] b");
});

test("concatenation detection (literal parts only)", () => {
  const r = analyzeSource(`local s = "a" .. "b" .. 'c'\nlocal u = x .. "y"`);
  assert.equal(r.concatenations.length, 1);
  assert.deepEqual(r.concatenations[0]?.parts, ["a", "b", "c"]);
  assert.equal(r.concatenations[0]?.line, 1);
});

test("require and GetService extraction", () => {
  const src = [
    'local M = require("MyModule")',
    "local N = require(12345)",
    'local Players = game:GetService("Players")',
    "local dyn = require(someVar)",
  ].join("\n");
  const r = analyzeSource(src);
  assert.deepEqual(r.requires, [
    { target: "MyModule", line: 1 },
    { target: 12345, line: 2 },
    { target: "Players", line: 3 },
  ]);
});

test("remote-name heuristics: positives flagged, plain words not", () => {
  const src = [
    'ev:FireServer("BuyItem", 1)',
    'local e = Instance.new("RemoteEvent")',
    "local handler = MyRemoteEvent",
    'local plain = "hello world"',
    "local remote = 1",
    "local remoteThing = 2",
  ].join("\n");
  const r = analyzeSource(src);
  const values = r.remoteNames.map((x) => x.value);
  assert.ok(values.includes("BuyItem"));
  assert.ok(values.includes("RemoteEvent"));
  assert.ok(values.includes("MyRemoteEvent"));
  assert.ok(!values.includes("hello world"));
  assert.ok(!values.includes("remote"));
  assert.ok(!values.includes("remoteThing"));
  assert.ok(!values.includes("handler"));
});

test("numbers: dec / hex / sci / large", () => {
  const r = analyzeSource("local a = 42 local b = 0xFF local c = 1.5e3 local d = 99999999999999999999 local e = 0b101");
  const byRaw = new Map(r.numbers.map((x) => [x.raw, x]));
  assert.equal(byRaw.get("42")?.kind, "dec");
  assert.equal(byRaw.get("42")?.value, 42);
  assert.equal(byRaw.get("0xFF")?.kind, "hex");
  assert.equal(byRaw.get("0xFF")?.value, 255);
  assert.equal(byRaw.get("1.5e3")?.kind, "sci");
  assert.equal(byRaw.get("1.5e3")?.value, 1500);
  assert.equal(byRaw.get("99999999999999999999")?.kind, "large");
  assert.equal(byRaw.get("0b101")?.value, 5);
});

test("urls in strings and comments", () => {
  const src = '-- see https://example.com/docs\nlocal u = "http://x.test/path?q=1"';
  const r = analyzeSource(src);
  const values = r.urls.map((x) => x.value);
  assert.ok(values.includes("https://example.com/docs"));
  assert.ok(values.includes("http://x.test/path?q=1"));
});

test("comments and identifiers capped/top-N", () => {
  const src = "-- one\n-- two\n-- three\nfoo(foo, bar)\nfoo(bar)";
  const capped = analyzeSource(src, { maxResultsPerKind: 1 });
  assert.equal(capped.comments.length, 1);
  const r = analyzeSource(src);
  assert.equal(r.identifiers[0]?.name, "foo");
  assert.equal(r.identifiers[0]?.count, 3);
});

test("decode off by default: no decoded field even for encodable input", () => {
  const r = analyzeSource('local s = "\\104\\101\\108\\108\\111" local t = string.char(104,105)');
  assert.equal(r.decoded, undefined);
});

test("decode: decimal escapes and string.char byte lists", () => {
  const src = String.raw`local s = "\104\101\108\108\111" local t = string.char(104,105)`;
  const r = analyzeSource(src, { decode: true });
  assert.ok(r.decoded);
  const decEsc = r.decoded?.find((d) => d.pattern === "decimal-escapes");
  assert.equal(decEsc?.decoded, "hello");
  assert.equal(decEsc?.confidence, "high");
  const sc = r.decoded?.find((d) => d.pattern === "string-char");
  assert.equal(sc?.decoded, "hi");
  assert.equal(sc?.confidence, "high");
});

test("decode: string.char alias tracked at medium confidence", () => {
  const src = "local h = string.char\nlocal t = h(104,105,33)";
  const r = analyzeSource(src, { decode: true });
  const alias = r.decoded?.find((d) => d.pattern === "string-char-alias");
  assert.equal(alias?.decoded, "hi!");
  assert.equal(alias?.confidence, "medium");
});

test("decode: base64 and hex candidates emit only printable results", () => {
  const b64 = Buffer.from("hello world hello", "utf8").toString("base64");
  const hex = Buffer.from("hexdecoded!", "utf8").toString("hex");
  const src = `local a = "${b64}"\nlocal b = "${hex}"\nlocal c = "zzz-not-a-blob"`;
  const r = analyzeSource(src, { decode: true });
  const b = r.decoded?.find((d) => d.pattern === "base64");
  assert.equal(b?.decoded, "hello world hello");
  assert.equal(b?.confidence, "medium");
  const h = r.decoded?.find((d) => d.pattern === "hex");
  assert.equal(h?.decoded, "hexdecoded!");
});

test("decode: IronBrew XOR template is detect-only (no decoded text)", () => {
  const src = String.raw`local f = ((function(b) IB_INLINING_START(true) local function xor(b,c) return b end end)("\104\105"))`;
  const r = analyzeSource(src, { decode: true });
  const ib = r.decoded?.find((d) => d.pattern === "ironbrew-xor-table");
  assert.ok(ib);
  assert.equal(ib?.confidence, "low");
  assert.equal(ib?.decoded, undefined);
  const off = analyzeSource(src);
  assert.equal(off.decoded, undefined);
});

test("result is JSON-safe", () => {
  const r = analyzeSource('local s="\\104\\105" -- https://e.test\nx:FireServer("Go")', { decode: true });
  const round = JSON.parse(JSON.stringify(r)) as unknown;
  assert.deepEqual(round, JSON.parse(JSON.stringify({ ...r })) as unknown);
});
