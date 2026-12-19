// Clipboard bridge route tests: fake exec (win32 round-trip), non-win32 503, cap, auth, polyfill static asserts.
// Run: npm run build && node --experimental-strip-types --test test/clipboard-route.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { readFileSync } from "node:fs";
import { createBridge } from "../dist/bridge.js";
import { polyfillFor } from "../src/host/polyfillCatalog.ts";

delete process.env.ROBLOX_MCP_TOKEN;

interface ExecCall { file: string; args: string[]; input?: string }
interface ExecRes { stdout: string; stderr: string; exitCode: number | null }

function freePort(): Promise<number> {
  return new Promise<number>((res, rej) => {
    const srv = createServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => res(port));
    });
  });
}

function decodePs(args: string[]): string {
  const i = args.indexOf("-EncodedCommand");
  return Buffer.from(args[i + 1] ?? "", "base64").toString("utf16le");
}

function makeFakeExec(opts: { store?: { text: string }; which?: Record<string, boolean> }) {
  const calls: ExecCall[] = [];
  const store = opts.store ?? { text: "" };
  const exec = async (file: string, args: string[], options: { input?: string }): Promise<ExecRes> => {
    calls.push({ file, args, ...(options.input !== undefined ? { input: options.input } : {}) });
    const ok = (stdout = ""): ExecRes => ({ stdout, stderr: "", exitCode: 0 });
    if (file === "which") {
      const tool = args[0] ?? "";
      return (opts.which?.[tool] ?? false) ? ok(`/usr/bin/${tool}\n`) : { stdout: "", stderr: "", exitCode: 1 };
    }
    if (file === "powershell.exe") {
      const script = decodePs(args);
      const setM = /Set-Clipboard -Value '((?:[^']|'')*)'/.exec(script);
      if (setM) { store.text = (setM[1] ?? "").replace(/''/g, "'"); return ok('{"ok":true}\n'); }
      if (script.includes("Get-Clipboard")) return ok(JSON.stringify({ ok: true, text: store.text }) + "\n");
      return { stdout: "", stderr: "unknown script", exitCode: 1 };
    }
    return { stdout: "", stderr: `unexpected ${file}`, exitCode: 1 };
  };
  return { calls, store, exec };
}

async function start(platform: string, execFn: unknown, token?: string) {
  // Bridge now always requires a token: default to a deterministic test token
  // (returned so call sites can present it); an explicit token arg overrides.
  const effToken = token ?? "clipboard-test-token";
  process.env.ROBLOX_MCP_TOKEN = effToken;
  const port = await freePort();
  const bridge = createBridge(port, { platform, clipboardExecFn: execFn } as never);
  await bridge.start();
  return { bridge, base: `http://127.0.0.1:${port}`, token: effToken };
}

test("win32 POST/GET /clipboard roundtrip via mocked PowerShell EncodedCommand", async () => {
  const fake = makeFakeExec({});
  const { bridge, base, token } = await start("win32", fake.exec);
  const auth = { "x-roblox-mcp-token": token };
  try {
    const text = "hello 'clip' $x; $(evil)";
    const post = await fetch(`${base}/clipboard`, { method: "POST", headers: { "content-type": "application/json", ...auth }, body: JSON.stringify({ text }) });
    assert.equal(post.status, 200);
    assert.deepEqual(await post.json(), { ok: true });
    const psCall = fake.calls.find((c) => c.file === "powershell.exe");
    assert.ok(psCall);
    assert.ok(psCall.args.includes("-EncodedCommand"));
    assert.ok(decodePs(psCall.args).includes("Set-Clipboard -Value 'hello ''clip'' $x; $(evil)'"));
    const get = await fetch(`${base}/clipboard`, { headers: auth });
    assert.equal(get.status, 200);
    assert.deepEqual(await get.json(), { ok: true, text });
  } finally { await bridge.stop(); }
});

test("non-win32 platforms: 503 unsupported_platform for GET and POST, no exec at all", async () => {
  for (const platform of ["darwin", "linux", "freebsd"]) {
    const fake = makeFakeExec({});
    const s = await start(platform, fake.exec);
    try {
      const post = await fetch(`${s.base}/clipboard`, { method: "POST", headers: { "x-roblox-mcp-token": s.token }, body: JSON.stringify({ text: "nope" }) });
      assert.equal(post.status, 503, `POST ${platform}`);
      const body = await post.json() as { ok: boolean; code: string; message: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, "unsupported_platform");
      assert.ok(body.message.includes("win32-only"), "message states win32-only");
      const get = await fetch(`${s.base}/clipboard`, { headers: { "x-roblox-mcp-token": s.token } });
      assert.equal(get.status, 503, `GET ${platform}`);
      assert.equal(((await get.json()) as { code: string }).code, "unsupported_platform");
      assert.equal(fake.calls.length, 0, `no clipboard exec on ${platform}`);
    } finally { await s.bridge.stop(); }
  }
});

test("oversize text rejected and auth enforced when token set", async () => {
  const fake = makeFakeExec({});
  const { bridge, base, token } = await start("win32", fake.exec);
  try {
    const big = "x".repeat(256 * 1024 + 1);
    const r = await fetch(`${base}/clipboard`, { method: "POST", headers: { "x-roblox-mcp-token": token }, body: JSON.stringify({ text: big }) });
    assert.equal(r.status, 413);
    assert.equal(((await r.json()) as { code: string }).code, "too_large");
  } finally { await bridge.stop(); }

  const authed = makeFakeExec({});
  const s2 = await start("win32", authed.exec, "sekrit");
  try {
    const noTok = await fetch(`${s2.base}/clipboard`, { method: "POST", body: JSON.stringify({ text: "x" }) });
    assert.equal(noTok.status, 401);
    const withTok = await fetch(`${s2.base}/clipboard`, { method: "POST", headers: { "x-roblox-mcp-token": "sekrit" }, body: JSON.stringify({ text: "x" }) });
    assert.equal(withTok.status, 200);
  } finally { delete process.env.ROBLOX_MCP_TOKEN; await s2.bridge.stop(); }
});

test("polyfillCatalog: clipboard entries available via bridge-clipboard", () => {
  for (const name of ["setclipboard", "getclipboard", "setrbxclipboard"]) {
    const e = polyfillFor(name);
    assert.equal(e?.status, "available", name);
    assert.equal(e?.via, "bridge-clipboard", name);
    assert.equal(e?.route, "/clipboard", name);
  }
});

test("polyfills.lua static: clipboard guards, call-time resolve, Headers omitted when empty", () => {
  const src = readFileSync("roblox/polyfills.lua", "utf8");
  const startIdx = src.indexOf("local function clipboardBridgeUrl");
  const endIdx = src.indexOf('tryInstall("setclipboard"');
  assert.ok(startIdx >= 0 && endIdx > startIdx, "clipboard impl block exists before installs");
  const block = src.slice(startIdx, endIdx);
  assert.match(block, /if next\(headers\) ~= nil then opts\.Headers = headers end/);
  assert.doesNotMatch(block, /Headers\s*=\s*\{\}/);
  assert.match(block, /__ROBLOX_MCP_BRIDGE_URL__/);
  assert.match(block, /__ROBLOX_MCP_BRIDGE_TOKEN__/);
  assert.match(block, /resolveClipboardHttpFn\(\)/);
  for (const name of ["setclipboard", "getclipboard", "setrbxclipboard", "toclipboard", "syn\\.write_clipboard"]) {
    assert.match(src, new RegExp(`tryInstall\\("${name}"`), name);
    assert.match(src, new RegExp(`if type\\(getValue\\("${name}"\\)\\) == "nil"`), name);
  }
  // Call-time resolution: http candidates are looked up inside the impl helpers, not captured at install.
  assert.ok(block.indexOf("getValue(CLIPBOARD_HTTP_CANDIDATES[i])") >= 0);
  // No stale skipped entries for flipped names.
  const skipped = src.slice(src.indexOf("local BRIDGE_TIER_SKIPPED = {"), src.indexOf("for i = 1, #BRIDGE_TIER_SKIPPED do"));
  assert.ok(!skipped.includes('"setclipboard"'));
  assert.ok(!skipped.includes('"setrbxclipboard"'));
});
