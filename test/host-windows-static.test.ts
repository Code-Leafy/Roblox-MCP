// Static / mocked-exec tests for src/host/windows.ts + src/host/screenshot.ts.
// Run: npm run build && node --experimental-strip-types --test test/host-windows-static.test.ts
// The exec runner is ALWAYS mocked here: no PowerShell is spawned, Roblox is
// never required, launched, focused, clicked or restarted.
// Erasable TS only (type annotations / interfaces / `as`) for strip-types.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as win from "../dist/host/windows.js";
import * as shot from "../dist/host/screenshot.js";

interface MockCall { file: string; args: string[]; timeoutMs: number }
interface ExecOut { stdout: string; stderr: string; exitCode: number | null }
type MockReply = { stdout?: string; stderr?: string; exitCode?: number | null } | { throwError: unknown };

function makeExec(replies: Array<MockReply | ((script: string) => MockReply)>): {
  exec: (file: string, args: string[], options: { timeoutMs: number; maxBuffer?: number }) => Promise<ExecOut>;
  calls: MockCall[];
  scriptAt: (i: number) => string;
} {
  const calls: MockCall[] = [];
  const scripts: string[] = [];
  let index: number = 0;
  const exec = async (file: string, args: string[], options: { timeoutMs: number; maxBuffer?: number }): Promise<ExecOut> => {
    const callIndex: number = index++;
    calls.push({ file, args: [...args], timeoutMs: options.timeoutMs });
    const encIndex: number = args.indexOf("-EncodedCommand");
    const script: string = encIndex >= 0 && args[encIndex + 1]
      ? Buffer.from(args[encIndex + 1], "base64").toString("utf16le")
      : "";
    scripts.push(script);
    const raw: MockReply | ((script: string) => MockReply) = replies[Math.min(callIndex, replies.length - 1)];
    const reply: MockReply = typeof raw === "function" ? raw(script) : raw;
    if (reply && typeof reply === "object" && "throwError" in reply) throw reply.throwError;
    const r = reply as { stdout?: string; stderr?: string; exitCode?: number | null };
    return {
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
      exitCode: r.exitCode === undefined ? 0 : r.exitCode,
    };
  };
  return { exec, calls, scriptAt: (i: number) => scripts[i] };
}

function jsonReply(obj: unknown): MockReply {
  return { stdout: JSON.stringify(obj), stderr: "", exitCode: 0 };
}

function opts(exec: unknown): { exec: never } {
  return { exec: exec as never };
}

function countOf(haystack: string, needle: string): number {
  let n: number = 0;
  let from: number = 0;
  for (;;) {
    const at: number = haystack.indexOf(needle, from);
    if (at < 0) break;
    n += 1;
    from = at + needle.length;
  }
  return n;
}

async function rejectsWithCode(promise: Promise<unknown>, code: string, message?: string): Promise<win.HostError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof win.HostError, `expected HostError, got ${String(err)}`);
    assert.equal(err.code, code, message ?? `expected code ${code}, got ${err.code}: ${err.message}`);
    return err;
  }
  assert.fail(`expected rejection with code ${code}, but promise resolved`);
}

const LIST_FIXTURE: Record<string, unknown> = {
  ok: true,
  processes: [
    {
      pid: 29620,
      processName: "RobloxPlayerBeta",
      exePath: "C:\\Users\\Example\\AppData\\Local\\Roblox\\Versions\\version-dd5930ab197f4590\\RobloxPlayerBeta.exe",
      mainWindowHandle: 1377726,
      mainWindowTitle: "Roblox",
      responding: true,
    },
    {
      pid: 41000,
      processName: "RobloxPlayerBeta",
      exePath: null,
      mainWindowHandle: 0,
      mainWindowTitle: "",
      responding: true,
    },
  ],
  windows: [
    { hwnd: 1377726, pid: 29620, title: "Roblox", className: "WINDOWSCLIENT", visible: true, left: 0, top: 0, width: 1920, height: 1080 },
    { hwnd: 1377730, pid: 29620, title: "", className: "SystrayIcon", visible: false, left: 0, top: 0, width: 0, height: 0 },
    { hwnd: 1377732, pid: 29620, title: "Default IME", className: "IME", visible: true, left: 0, top: 0, width: 5, height: 5 },
    { hwnd: 3671752, pid: 34684, title: "", className: "crashpad_SessionEndWatcher", visible: false, left: 0, top: 0, width: 0, height: 0 },
  ],
  foregroundHwnd: 1377726,
};

const PNG_B64: string = "iVBORw0KGgoAAAANSUhEUg==";

// ---------------------------------------------------------------------------
// Quoting + encoded transport
// ---------------------------------------------------------------------------

test("psQuote: single-quoted PS literal with '' escaping only; injection stays literal", () => {
  assert.equal(win.psQuote("plain"), "'plain'");
  assert.equal(win.psQuote("it's"), "'it''s'");
  assert.equal(win.psQuote("''"), "''''''");
  const injection: string = "x'; Remove-Item -Recurse C:\\ ; $(calc.exe) \"q\" `n";
  const quoted: string = win.psQuote(injection);
  assert.ok(quoted.startsWith("'") && quoted.endsWith("'"), "wrapped in single quotes");
  assert.ok(quoted.includes("x''; Remove-Item"), "only quote escaping applied");
  assert.ok(quoted.includes("$(calc.exe)") && quoted.includes('"q"'), "payload preserved verbatim inside literal");
  // The only single quote that could terminate the literal is the closing one.
  const inner: string = quoted.slice(1, -1);
  assert.equal(inner.replace(/''/g, "").includes("'"), false, "no unescaped single quote remains inside literal");
});

test("encode/decode round-trip + powershell args use -EncodedCommand", () => {
  const script: string = "$x = 'héllo'\n[pscustomobject]@{ ok = $true } | ConvertTo-Json -Compress";
  const encoded: string = win.encodePowerShellCommand(script);
  assert.equal(win.decodePowerShellCommand(encoded), script);
  assert.equal(Buffer.from(encoded, "base64").toString("utf16le"), script, "UTF-16LE base64");
  const args: string[] = win.powerShellArgs(script);
  assert.deepEqual(args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
  assert.equal(win.decodePowerShellCommand(args[5]), win.wrapHostScript(script));
  assert.ok(win.decodePowerShellCommand(args[5]).includes("$ErrorActionPreference = 'Stop'"));
  assert.ok(win.decodePowerShellCommand(args[5]).includes("exit 1"), "wrapper turns terminating errors into exit 1");
});

// ---------------------------------------------------------------------------
// listRoblox
// ---------------------------------------------------------------------------

test("listRoblox: command construction + fixture parsing (fg, helper-window filtering, null exePath)", async () => {
  const mock = makeExec([jsonReply(LIST_FIXTURE)]);
  const list: win.RobloxClient[] = await win.listRoblox(opts(mock.exec));
  assert.equal(mock.calls.length, 1);
  assert.equal(mock.calls[0].file, "powershell.exe");
  assert.deepEqual(mock.calls[0].args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
  assert.equal(mock.calls[0].timeoutMs, win.DEFAULT_TIMEOUT_MS);
  const script: string = mock.scriptAt(0);
  assert.ok(script.includes("Get-Process -Name 'RobloxPlayerBeta*'"), "Get-Process wildcard pinned");
  assert.ok(script.includes("EnumWindows") && script.includes("GetWindowThreadProcessId"), "EnumWindows mapping present");
  assert.ok(script.includes("GetForegroundWindow") && script.includes("IsWindowVisible"), "foreground + visibility probed");
  assert.ok(script.includes("ConvertTo-Json"), "JSON output");
  assert.equal(list.length, 2);
  assert.equal(list[0].pid, 29620);
  assert.equal(list[0].hwnd, 1377726);
  assert.equal(list[0].title, "Roblox");
  assert.equal(list[0].isForeground, true);
  assert.ok(list[0].exePath !== null && list[0].exePath.endsWith("RobloxPlayerBeta.exe"));
  assert.equal(list[1].pid, 41000);
  assert.equal(list[1].hwnd, 0, "process without a window has hwnd 0");
  assert.equal(list[1].isForeground, false);
  assert.equal(list[1].exePath, null);
});

test("parseRobloxListing: tolerates single-object ConvertTo-Json shapes, picks titled/game window, filters helpers", () => {
  // PS ConvertTo-Json emits a bare object when the array has 1 element and the
  // whole doc as a JSON string also works (parser accepts raw stdout).
  const single: Record<string, unknown> = {
    ok: true,
    processes: { pid: 7, exePath: "C:\\x\\RobloxPlayerBeta.exe", mainWindowHandle: 555, mainWindowTitle: "Roblox", responding: true },
    windows: [
      { hwnd: 556, pid: 7, title: "Roblox", className: "WINDOWSCLIENT", visible: true, width: 1280, height: 720 },
      { hwnd: 555, pid: 7, title: "", className: "SystrayIcon", visible: false, width: 0, height: 0 },
    ],
    foregroundHwnd: 999,
  };
  const parsed: win.RobloxClient[] = win.parseRobloxListing(JSON.stringify(single));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].hwnd, 556, "visible sized window chosen over hidden mainWindowHandle");
  assert.equal(parsed[0].isForeground, false, "foreground hwnd 999 is not this window");

  // No visible candidates -> falls back to the process MainWindowHandle.
  const noWins: Record<string, unknown> = {
    ok: true,
    processes: [{ pid: 9, exePath: null, mainWindowHandle: 4242, mainWindowTitle: "Early", responding: true }],
    windows: [],
    foregroundHwnd: 4242,
  };
  const parsed2: win.RobloxClient[] = win.parseRobloxListing(noWins);
  assert.equal(parsed2[0].hwnd, 4242);
  assert.equal(parsed2[0].isForeground, true);
  assert.equal(parsed2[0].exePath, null);
});

// ---------------------------------------------------------------------------
// launchUri
// ---------------------------------------------------------------------------

test("launchUri: rejects non-Roblox schemes and control chars WITHOUT spawning anything", async () => {
  const mock = makeExec([jsonReply({ ok: true, launched: true })]);
  const bad: string[] = [
    "http://evil.example/",
    "https://evil.example/",
    "file:///C:/Windows/System32/calc.exe",
    "cmd.exe /c calc",
    "roblox:",
    "roblox://",
    "roblox-player:",
    " javascript:alert(1)",
    "roblox://placeId=1\ncalc.exe",
    "roblox://placeId=1\u0000",
    "",
  ];
  for (const uri of bad) {
    await rejectsWithCode(win.launchUri(uri, opts(mock.exec)), "UNSUPPORTED_URI", `should reject ${JSON.stringify(uri)}`);
  }
  await rejectsWithCode(win.launchUri(123 as unknown as string, opts(mock.exec)), "UNSUPPORTED_URI");
  assert.equal(mock.calls.length, 0, "no PowerShell spawn on rejected URIs");
});

test("launchUri: accepts opaque roblox:// and roblox-player: URIs, quoting injections safely", async () => {
  const mock = makeExec([jsonReply({ ok: true, launched: true, uri: "x" })]);
  const ok: win.LaunchResult = await win.launchUri("roblox://placeId=123456789&gameInstanceId=abc", opts(mock.exec));
  assert.equal(ok.launched, true);
  assert.equal(ok.uri, "roblox://placeId=123456789&gameInstanceId=abc");
  const script: string = mock.scriptAt(0);
  assert.ok(script.includes("Start-Process -FilePath $uri"), "Start-Process via shell handler");
  assert.ok(script.includes(`$uri = ${win.psQuote("roblox://placeId=123456789&gameInstanceId=abc")}`));

  const playerUri: string = "roblox-player:1+launchmode:play+gameinfo:abc+placelauncherurl:https://x/y";
  await win.launchUri(playerUri, opts(mock.exec));
  assert.ok(mock.scriptAt(1).includes(win.psQuote(playerUri)));

  // Injection-shaped URI: still roblox:// scheme, so it is ACCEPTED as opaque
  // data, and the generated script must carry it as one single-quoted literal.
  const injectionUri: string = "roblox://placeId=1'; Remove-Item -Recurse C:\\ ; $(calc.exe) \"q\"";
  await win.launchUri(injectionUri, opts(mock.exec));
  const injScript: string = mock.scriptAt(2);
  assert.ok(injScript.includes(`$uri = ${win.psQuote(injectionUri)}`), "literal-quoted via '' escaping");
  assert.ok(injScript.includes("placeId=1''; Remove-Item"), "quote doubled, no literal break");
  assert.ok(!injScript.includes("$uri = 'roblox://placeId=1';"), "raw quote must not close the literal early");
  assert.equal(countOf(injScript, "Start-Process"), 1, "single launch statement, payload not injected as commands");
});

// ---------------------------------------------------------------------------
// focus
// ---------------------------------------------------------------------------

test("focus: AttachThreadInput script, foreground verification, FOCUS_FAILED mapping", async () => {
  const focusedReply: MockReply = jsonReply({ ok: true, hwnd: 1377726, foregroundHwnd: 1377726, focused: true, setForegroundReturned: true });
  const mock = makeExec([focusedReply]);
  const res: win.FocusResult = await win.focus(29620, opts(mock.exec));
  assert.equal(res.focused, true);
  assert.equal(res.hwnd, 1377726);
  const script: string = mock.scriptAt(0);
  assert.ok(script.includes("$targetPid = 29620"));
  assert.ok(script.includes("AttachThreadInput"), "AttachThreadInput trick present");
  assert.ok(script.includes("SetForegroundWindow") && script.includes("BringWindowToTop") && script.includes("SetFocus"));
  assert.ok(script.includes("ShowWindow($hwnd, 9)"), "SW_RESTORE for iconic windows");
  assert.ok(script.includes("GetForegroundWindow()"), "verifies foreground afterwards");
  assert.ok(script.includes("$focused = ($fg -eq $hwnd.ToInt64())"));
  assert.ok(script.includes("PROCESS_NOT_FOUND"), "structured soft-fail for missing process");

  // Explicit hwnd target.
  await win.focus({ hwnd: 1377726 }, opts(mock.exec));
  const hwndScript: string = mock.scriptAt(1);
  assert.ok(hwndScript.includes("$hwnd = [IntPtr](1377726)"));
  assert.ok(!hwndScript.includes("$targetPid"), "hwnd target does not resolve via pid");

  // Foreground not verified -> FOCUS_FAILED (never assume success).
  const unverified = makeExec([jsonReply({ ok: true, hwnd: 1377726, foregroundHwnd: 2557628, focused: false, setForegroundReturned: false })]);
  await rejectsWithCode(win.focus({ pid: 29620 }, opts(unverified.exec)), "FOCUS_FAILED");

  // Soft failure from script.
  const notFound = makeExec([jsonReply({ ok: false, code: "PROCESS_NOT_FOUND", message: "Roblox process not found or it has no main window yet" })]);
  await rejectsWithCode(win.focus(29620, opts(notFound.exec)), "PROCESS_NOT_FOUND");

  // Argument validation before any exec.
  const noExec = makeExec([focusedReply]);
  await rejectsWithCode(win.focus(0, opts(noExec.exec)), "INVALID_ARGUMENT");
  await rejectsWithCode(win.focus(1.5, opts(noExec.exec)), "INVALID_ARGUMENT");
  await rejectsWithCode(win.focus({} as unknown as win.FocusTarget, opts(noExec.exec)), "INVALID_ARGUMENT");
  assert.equal(noExec.calls.length, 0);
});

// ---------------------------------------------------------------------------
// restart
// ---------------------------------------------------------------------------

test("restart: graceful CloseMainWindow + bounded WaitForExit + relaunch same exePath; refuses unknown exePath", async () => {
  const okReply: MockReply = jsonReply({
    ok: true,
    pid: 29620,
    exePath: "C:\\Users\\Example\\AppData\\Local\\Roblox\\Versions\\version-x\\RobloxPlayerBeta.exe",
    closedMainWindow: true,
    exited: true,
    forceRequested: false,
    relaunched: true,
  });
  const mock = makeExec([okReply]);
  const res: win.RestartResult = await win.restart(29620, {}, opts(mock.exec));
  assert.equal(res.relaunched, true);
  assert.equal(res.pid, 29620);
  assert.ok(res.exePath.endsWith("RobloxPlayerBeta.exe"));
  const script: string = mock.scriptAt(0);
  assert.ok(script.includes("$targetPid = 29620"));
  assert.ok(script.includes("$waitMs = 8000"));
  assert.ok(script.includes("$force = $false"));
  assert.ok(script.includes("$p.CloseMainWindow()"), "graceful close first");
  assert.ok(script.includes("$p.WaitForExit($waitMs)"), "bounded wait");
  assert.ok(script.includes("Test-Path -LiteralPath $exePath"), "exePath verified on disk");
  assert.ok(script.includes("Start-Process -FilePath $exePath"), "relaunch same discovered exePath");
  assert.ok(script.includes("EXE_PATH_UNKNOWN"), "refusal path present");
  assert.ok(!script.includes("Versions\\"), "never hardcodes a version directory");

  // waitMs + force escalate.
  await win.restart(29620, { waitMs: 5000, force: true }, opts(mock.exec));
  const forceScript: string = mock.scriptAt(1);
  assert.ok(forceScript.includes("$waitMs = 5000"));
  assert.ok(forceScript.includes("$force = $true"));
  assert.ok(forceScript.includes("Stop-Process -Id $targetPid -Force"), "force only inside the $force branch");
  assert.ok(forceScript.indexOf("Stop-Process -Id $targetPid -Force") > forceScript.indexOf("if ($force) {"));

  // Refusals from the script.
  const unknown = makeExec([jsonReply({ ok: false, code: "EXE_PATH_UNKNOWN", message: "Process executable path is unknown; refusing to restart" })]);
  await rejectsWithCode(win.restart(29620, {}, opts(unknown.exec)), "EXE_PATH_UNKNOWN");
  const stubborn = makeExec([jsonReply({ ok: false, code: "RESTART_FAILED", message: "did not exit" })]);
  await rejectsWithCode(win.restart(29620, {}, opts(stubborn.exec)), "RESTART_FAILED");
  const noPid = makeExec([okReply]);
  await rejectsWithCode(win.restart(0, {}, opts(noPid.exec)), "INVALID_ARGUMENT");
  await rejectsWithCode(win.restart(29620, { waitMs: 5 }, opts(noPid.exec)), "INVALID_ARGUMENT");
  assert.equal(noPid.calls.length, 0);
});

// ---------------------------------------------------------------------------
// SendInput: single human-paced action per call
// ---------------------------------------------------------------------------

test("sendClick: SendInput C# builders, absolute+virtualdesk mapping, one call, no loops", async () => {
  const mock = makeExec([jsonReply({ ok: true, code: "", sent: 3, expected: 3, nx: 18209, ny: 32798, lastError: 0, settleMs: win.INPUT_SETTLE_MS })]);
  const res: win.ClickResult = await win.sendClick({ x: 960, y: 540 }, opts(mock.exec));
  assert.equal(res.button, "left");
  assert.equal(res.sent, 3);
  assert.equal(res.expected, 3);
  assert.equal(res.nx, 18209);
  assert.equal(res.settleMs, win.INPUT_SETTLE_MS);
  const script: string = mock.scriptAt(0);
  assert.ok(script.includes("BuildMouseAbsClick($nx, $ny, 0)"), "left button -> index 0");
  assert.equal(countOf(script, "::SendInput("), 1, "exactly ONE SendInput dispatch per call");
  assert.ok(script.includes("SizeOf([type][HostInput+INPUT])"), "cbSize from Marshal.SizeOf");
  assert.ok(script.includes("GetSystemMetrics(76)") && script.includes("GetSystemMetrics(78)"), "virtual-screen metrics");
  assert.ok(script.includes("0xC001"), "ABSOLUTE|VIRTUALDESK|MOVE flags for multi-monitor mapping");
  assert.ok(script.includes("Start-Sleep -Milliseconds " + win.INPUT_SETTLE_MS), "built-in settle delay");
  assert.ok(!/\bforeach\b/i.test(script) && !/\bwhile\b/.test(script), "no loops in the click script");
  assert.ok(script.includes("BuildUnicode"), "shared C# helper type present");

  await win.sendClick({ x: 10, y: 20, button: "right" }, opts(mock.exec));
  assert.ok(mock.scriptAt(1).includes("BuildMouseAbsClick($nx, $ny, 1)"), "right button -> index 1");
  await win.sendClick({ x: 10, y: 20, button: "middle" }, opts(mock.exec));
  assert.ok(mock.scriptAt(2).includes("BuildMouseAbsClick($nx, $ny, 2)"), "middle button -> index 2");

  // Partial insertion -> INPUT_BLOCKED (UIPI / not focused).
  const partial = makeExec([jsonReply({ ok: false, code: "INPUT_BLOCKED", sent: 2, expected: 3, nx: 1, ny: 1, lastError: 5, settleMs: 60 })]);
  await rejectsWithCode(win.sendClick({ x: 1, y: 1 }, opts(partial.exec)), "INPUT_BLOCKED");

  // Out of virtual screen.
  const oob = makeExec([jsonReply({ ok: false, code: "INPUT_OUT_OF_BOUNDS", message: "outside" })]);
  await rejectsWithCode(win.sendClick({ x: 99999, y: 1 }, opts(oob.exec)), "INPUT_OUT_OF_BOUNDS");

  // Validation before exec.
  const noExec = makeExec([jsonReply({ ok: true })]);
  await rejectsWithCode(win.sendClick({ x: 1.5, y: 2 }, opts(noExec.exec)), "INVALID_ARGUMENT");
  await rejectsWithCode(win.sendClick({ x: 1, y: 2, button: "side" as unknown as "left" }, opts(noExec.exec)), "INVALID_ARGUMENT");
  assert.equal(noExec.calls.length, 0);
});

test("keyToVk: letters, digits, named keys, F-keys, raw VK; invalid rejected", () => {
  assert.equal(win.keyToVk("E"), 0x45);
  assert.equal(win.keyToVk("e"), 0x45);
  assert.equal(win.keyToVk("5"), 0x35);
  assert.equal(win.keyToVk("Enter"), 0x0d);
  assert.equal(win.keyToVk("space"), 0x20);
  assert.equal(win.keyToVk("Tab"), 0x09);
  assert.equal(win.keyToVk("Escape"), 0x1b);
  assert.equal(win.keyToVk("shift"), 0x10);
  assert.equal(win.keyToVk("ArrowLeft"), 0x25);
  assert.equal(win.keyToVk("F1"), 0x70);
  assert.equal(win.keyToVk("f5"), 0x74);
  assert.equal(win.keyToVk("F12"), 0x7b);
  // B3 (Tier-B/C live): F13..F24 are real VK codes (VK_F13=0x7C .. VK_F24=0x87);
  // the host key-name map previously stopped at F12 and rejected F13.
  assert.equal(win.keyToVk("F13"), 0x7c);
  assert.equal(win.keyToVk("f20"), 0x83);
  assert.equal(win.keyToVk("F24"), 0x87);
  assert.throws(() => win.keyToVk("F25"), (e: unknown) => e instanceof win.HostError && e.code === "INVALID_ARGUMENT");
  assert.throws(() => win.keyToVk("F0"), (e: unknown) => e instanceof win.HostError && e.code === "INVALID_ARGUMENT");
  assert.equal(win.keyToVk(0x1b), 0x1b);
  assert.throws(() => win.keyToVk("NotAKey"), (e: unknown) => e instanceof win.HostError && e.code === "INVALID_ARGUMENT");
  assert.throws(() => win.keyToVk(0), (e: unknown) => e instanceof win.HostError && e.code === "INVALID_ARGUMENT");
  assert.throws(() => win.keyToVk(300), (e: unknown) => e instanceof win.HostError && e.code === "INVALID_ARGUMENT");
  assert.throws(() => win.keyToVk(""), (e: unknown) => e instanceof win.HostError && e.code === "INVALID_ARGUMENT");
});

test("sendKey + sendType: single SendInput batch, injected text stays quoted", async () => {
  const mock = makeExec([jsonReply({ ok: true, code: "", sent: 2, expected: 2, vk: 69, lastError: 0, settleMs: win.INPUT_SETTLE_MS })]);
  const key: win.KeyResult = await win.sendKey({ key: "e" }, opts(mock.exec));
  assert.equal(key.vk, 0x45);
  assert.equal(key.sent, 2);
  assert.equal(key.expected, 2);
  const keyScript: string = mock.scriptAt(0);
  assert.ok(keyScript.includes("$vk = 69"));
  assert.ok(keyScript.includes("BuildKeyTap([uint16]$vk)"));
  assert.ok(keyScript.includes("KEYEVENTF") === false && keyScript.includes("dwFlags = 2"), "KEYEVENTF_KEYUP=2 on release");
  assert.equal(countOf(keyScript, "::SendInput("), 1, "single SendInput call");

  await win.sendKey({ vk: 0x1b }, opts(mock.exec));
  assert.ok(mock.scriptAt(1).includes("$vk = 27"));

  const text: string = "Hi! ' ; $() \"q\"  \u00e9";
  const typeMock = makeExec([jsonReply({ ok: true, code: "", sent: text.length, expected: text.length, length: text.length, lastError: 0, settleMs: win.INPUT_SETTLE_MS })]);
  const typed: win.TypeResult = await win.sendType({ text }, opts(typeMock.exec));
  assert.equal(typed.sent, text.length);
  const typeScript: string = typeMock.scriptAt(0);
  assert.ok(typeScript.includes(`$text = ${win.psQuote(text)}`), "text is a single-quoted literal with '' escaping");
  assert.ok(typeScript.includes("BuildUnicode($text)"));
  assert.ok(typeScript.includes("dwFlags = 4"), "KEYEVENTF_UNICODE=4");
  assert.equal(countOf(typeScript, "::SendInput("), 1, "single SendInput batch for the whole text");

  // Blocked / invalid.
  const blocked = makeExec([jsonReply({ ok: false, code: "INPUT_BLOCKED", sent: 1, expected: 2, lastError: 5 })]);
  await rejectsWithCode(win.sendKey({ key: "a" }, opts(blocked.exec)), "INPUT_BLOCKED");
  await rejectsWithCode(win.sendType({ text: "ab" }, opts(blocked.exec)), "INPUT_BLOCKED");
  const noExec = makeExec([jsonReply({ ok: true })]);
  await rejectsWithCode(win.sendType({ text: "" }, opts(noExec.exec)), "INVALID_ARGUMENT");
  await rejectsWithCode(win.sendType({ text: "x".repeat(win.MAX_TYPE_LENGTH + 1) }, opts(noExec.exec)), "INVALID_ARGUMENT");
  await rejectsWithCode(win.sendKey({}, opts(noExec.exec)), "INVALID_ARGUMENT");
  await rejectsWithCode(win.sendKey({ key: "a", vk: 65 }, opts(noExec.exec)), "INVALID_ARGUMENT");
  assert.equal(noExec.calls.length, 0);
});

// ---------------------------------------------------------------------------
// screenshot
// ---------------------------------------------------------------------------

test("captureWindow: PrintWindow flag 2 ONLY, BitBlt fallback gated on false return, parser round-trip", async () => {
  const reply: MockReply = jsonReply({
    ok: true,
    captureMethod: "printwindow",
    width: 1920,
    height: 1080,
    blankSuspected: false,
    uniqueSamples: 214,
    pngBytes: 11,
    pngBase64: PNG_B64,
  });
  const mock = makeExec([reply]);
  const res: shot.ScreenshotResult = await shot.captureWindow(1377726, opts(mock.exec));
  assert.equal(res.mimeType, "image/png");
  assert.equal(res.dataBase64, PNG_B64);
  assert.equal(res.width, 1920);
  assert.equal(res.height, 1080);
  assert.equal(res.captureMethod, "printwindow");
  assert.equal(res.blankSuspected, false);

  const script: string = mock.scriptAt(0);
  assert.ok(script.includes("# PW_RENDERFULLCONTENT"), "flag-2 comment marker present");
  assert.ok(script.includes("[HostCapWin32]::PrintWindow($hwnd, $hdc, [uint32]2)"), "PrintWindow uses flag 2");
  assert.ok(!/PrintWindow\(\$hwnd,\s*\$hdc,\s*(?:\[uint32\])?[01]\)/.test(script), "flags 0/1 never used (blank false-success)");
  assert.equal(countOf(script, "::PrintWindow("), 1, "single PrintWindow call");
  assert.ok(script.includes("Add-Type -AssemblyName System.Drawing"));
  assert.ok(script.includes("System.Drawing.Imaging.ImageFormat]::Png"), "PNG encoding");
  assert.ok(script.includes("$hwnd = [IntPtr](1377726)"));
  assert.ok(script.includes("ShowWindow($hwnd, 9)"), "iconic windows restored first");
  // BitBlt only inside the `if (-not $ok) {` fallback branch, after PrintWindow.
  const bitbltAt: number = script.indexOf("::BitBlt(");
  const ifNotOkAt: number = script.indexOf("if (-not $ok) {");
  const methodAt: number = script.indexOf("$method = 'bitblt'");
  assert.ok(ifNotOkAt > 0 && bitbltAt > ifNotOkAt, "BitBlt appears only in the PrintWindow-false fallback");
  assert.ok(methodAt > bitbltAt, "fallback marks captureMethod bitblt");
  assert.equal(countOf(script, "::BitBlt("), 1);
  assert.ok(script.includes("ConvertTo-Json"), "JSON stdout");
  assert.ok(script.includes("blankSuspected"), "blank-frame guard included");

  // blankSuspected passthrough + bitblt method accepted.
  const fallback = makeExec([jsonReply({ ok: true, captureMethod: "bitblt", width: 10, height: 10, blankSuspected: true, pngBase64: PNG_B64 })]);
  const res2: shot.ScreenshotResult = await shot.captureWindow(4242, opts(fallback.exec));
  assert.equal(res2.captureMethod, "bitblt");
  assert.equal(res2.blankSuspected, true);
  assert.ok(fallback.scriptAt(0).includes("$hwnd = [IntPtr](4242)"));

  // Soft failure + validation.
  const invalid = makeExec([jsonReply({ ok: false, code: "CAPTURE_FAILED", message: "Target window handle is not a valid window" })]);
  await rejectsWithCode(shot.captureWindow(1, opts(invalid.exec)), "CAPTURE_FAILED");
  const noExec = makeExec([reply]);
  await rejectsWithCode(shot.captureWindow(0, opts(noExec.exec)), "INVALID_ARGUMENT");
  await rejectsWithCode(shot.captureWindow(1377726, { ...opts(noExec.exec), maxWidth: 8 }), "INVALID_ARGUMENT");
  assert.equal(noExec.calls.length, 0);
});

test("parseScreenshotResult: rejects invalid base64, unknown method, zero size", () => {
  const good: Record<string, unknown> = { ok: true, captureMethod: "printwindow", width: 8, height: 6, blankSuspected: false, pngBase64: PNG_B64 };
  const parsed: shot.ScreenshotResult = shot.parseScreenshotResult(good);
  assert.equal(parsed.mimeType, "image/png");
  for (const bad of [
    { ...good, pngBase64: "" },
    { ...good, pngBase64: "not base64 !!!" },
    { ...good, width: 0 },
    { ...good, height: -1 },
    { ...good, captureMethod: "dwm" },
    { ...good, ok: false, code: "CAPTURE_FAILED", message: "nope" },
  ] as Array<Record<string, unknown>>) {
    assert.throws(
      () => shot.parseScreenshotResult(bad),
      (e: unknown) => e instanceof win.HostError && (e.code === "PS_BAD_OUTPUT" || e.code === "CAPTURE_FAILED"),
      `should reject ${JSON.stringify(bad).slice(0, 80)}`,
    );
  }
});

test("captureDesktop: CopyFromScreen of virtual screen, no PrintWindow; maxWidth passed into script", async () => {
  const mock = makeExec([jsonReply({ ok: true, captureMethod: "copyfromscreen", width: 3456, height: 1080, blankSuspected: false, pngBase64: PNG_B64 })]);
  const res: shot.ScreenshotResult = await shot.captureDesktop({ ...opts(mock.exec), maxWidth: 1280 });
  assert.equal(res.captureMethod, "copyfromscreen");
  assert.equal(res.width, 3456);
  const script: string = mock.scriptAt(0);
  assert.ok(script.includes("CopyFromScreen($vx, $vy, 0, 0, $bmp.Size)"));
  assert.ok(script.includes("GetSystemMetrics(76)") && script.includes("GetSystemMetrics(78)"));
  assert.ok(script.includes("$maxWidth = 1280"), "maxWidth threaded into resize guard");
  assert.ok(!script.includes("::PrintWindow("), "desktop capture has no PrintWindow call path");
});

test("captureAllRoblox: lists clients then captures each window handle", async () => {
  const oneClient: Record<string, unknown> = {
    ok: true,
    processes: [{ pid: 29620, exePath: "C:\\r\\RobloxPlayerBeta.exe", mainWindowHandle: 1377726, mainWindowTitle: "Roblox", responding: true }],
    windows: [{ hwnd: 1377726, pid: 29620, title: "Roblox", className: "WINDOWSCLIENT", visible: true, width: 1920, height: 1080 }],
    foregroundHwnd: 0,
  };
  const captureReply: MockReply = jsonReply({ ok: true, captureMethod: "printwindow", width: 1920, height: 1080, blankSuspected: false, pngBase64: PNG_B64 });
  const mock = makeExec([jsonReply(oneClient), captureReply]);
  const shots: shot.RobloxCapture[] = await shot.captureAllRoblox(opts(mock.exec));
  assert.equal(mock.calls.length, 2, "one list call + one capture call per window");
  assert.equal(shots.length, 1);
  assert.equal(shots[0].pid, 29620);
  assert.equal(shots[0].hwnd, 1377726);
  assert.equal(shots[0].dataBase64, PNG_B64);
  assert.ok(mock.scriptAt(0).includes("EnumWindows"), "first call enumerates");
  assert.ok(mock.scriptAt(1).includes("[HostCapWin32]::PrintWindow($hwnd, $hdc, [uint32]2)"), "second call captures flag 2");
});

// ---------------------------------------------------------------------------
// Error mapping + boundaries
// ---------------------------------------------------------------------------

test("error mapping: timeout, exit 124, nonzero exit, garbage stdout, spawn failure, custom powershellPath", async () => {
  // Runner timeout rejection passes through as PS_TIMEOUT.
  const timeout = makeExec([{ throwError: new win.HostError("PS_TIMEOUT", "PowerShell timed out after 15000ms") }]);
  await rejectsWithCode(win.listRoblox(opts(timeout.exec)), "PS_TIMEOUT");

  // Exit 124 convention -> PS_TIMEOUT.
  const exit124 = makeExec([{ stdout: "", stderr: "timeout", exitCode: 124 }]);
  await rejectsWithCode(win.listRoblox(opts(exit124.exec)), "PS_TIMEOUT");

  // Nonzero exit -> PS_NONZERO_EXIT carrying stderr.
  const failed = makeExec([{ stdout: "", stderr: "boom happened at line 3", exitCode: 1 }]);
  const err: win.HostError = await rejectsWithCode(win.listRoblox(opts(failed.exec)), "PS_NONZERO_EXIT");
  assert.ok(err.message.includes("boom happened at line 3"), "stderr surfaced in message");
  assert.ok(err.message.includes("code 1"));

  // Garbage / empty stdout -> PS_BAD_OUTPUT.
  const garbage = makeExec([{ stdout: "not json {", stderr: "", exitCode: 0 }]);
  await rejectsWithCode(win.listRoblox(opts(garbage.exec)), "PS_BAD_OUTPUT");
  const empty = makeExec([{ stdout: "   ", stderr: "", exitCode: 0 }]);
  await rejectsWithCode(win.listRoblox(opts(empty.exec)), "PS_BAD_OUTPUT");
  const arrayOut = makeExec([{ stdout: "[1,2,3]", stderr: "", exitCode: 0 }]);
  await rejectsWithCode(win.listRoblox(opts(arrayOut.exec)), "PS_BAD_OUTPUT");

  // Non-HostError thrown by a runner -> PS_UNAVAILABLE.
  const crash = makeExec([{ throwError: new Error("spawn ENOENT") }]);
  await rejectsWithCode(win.listRoblox(opts(crash.exec)), "PS_UNAVAILABLE");

  // Custom powershellPath + timeout reach the runner untouched.
  const custom = makeExec([jsonReply(LIST_FIXTURE)]);
  await win.listRoblox({ exec: custom.exec as never, powershellPath: "pwsh.exe", timeoutMs: 4321 });
  assert.equal(custom.calls[0].file, "pwsh.exe");
  assert.equal(custom.calls[0].timeoutMs, 4321);

  // Default runner is a real function (never invoked by these tests).
  assert.equal(typeof win.defaultExecRunner, "function");
});

test("boundary: exports are single-action only — no bulk/macro/loop APIs", () => {
  const winExports: string[] = Object.keys(win);
  for (const name of ["listRoblox", "focus", "restart", "launchUri", "sendClick", "sendKey", "sendType"]) {
    assert.ok(winExports.includes(name), `windows.ts exports ${name}`);
  }
  const shotExports: string[] = Object.keys(shot);
  for (const name of ["captureWindow", "captureAllRoblox", "captureDesktop"]) {
    assert.ok(shotExports.includes(name), `screenshot.ts exports ${name}`);
  }
  const forbidden: RegExp = /bulk|macro|sequence|loop|repeat|spam|autoclick|batch/i;
  const sendLike: string[] = [...winExports, ...shotExports].filter((n: string) => /^(send|click|type)/i.test(n));
  assert.deepEqual(sendLike.sort(), ["sendClick", "sendKey", "sendType"], "exactly three single-action input exports");
  for (const name of [...winExports, ...shotExports]) {
    assert.equal(forbidden.test(name), false, `export ${name} must not be a bulk/loop API`);
  }
  assert.equal(win.INPUT_SETTLE_MS, 60, "built-in settle delay documented as 60ms");
});

// ---------------------------------------------------------------------------
// host_close_roblox (graceful only — never force-kills)
// ---------------------------------------------------------------------------

test("host_close_roblox: CloseMainWindow + bounded 5s wait, no Stop-Process/-Force in close path", async () => {
  const okReply: MockReply = jsonReply({ ok: true, pid: 29620, closedMainWindow: true, exited: true, waitMs: 5000 });
  const mock = makeExec([okReply]);
  const res: win.HostCloseResult = await win.host_close_roblox(29620, {}, opts(mock.exec));
  assert.equal(res.pid, 29620);
  assert.equal(res.exited, true);
  assert.equal(res.closedMainWindow, true);
  assert.equal(res.waitMs, 5000, "default bounded wait is 5s");
  const script: string = mock.scriptAt(0);
  assert.ok(script.includes("$targetPid = 29620"));
  assert.ok(script.includes("$waitMs = 5000"));
  assert.ok(script.includes("$p.CloseMainWindow()"), "graceful WM_CLOSE first");
  assert.ok(script.includes("$p.WaitForExit($waitMs)"), "bounded wait via shared helper");
  assert.equal(countOf(script, "CloseMainWindow()"), 1, "shared helper used once");
  assert.ok(!script.includes("Stop-Process"), "close path NEVER force-kills");
  assert.ok(!script.includes("-Force"), "no -Force anywhere in close script");
  assert.ok(script.includes("CLOSE_FAILED"), "still-alive structured failure present");
  assert.ok(script.includes("PROCESS_NOT_FOUND"), "unknown-pid structured failure present");

  // Same helper lines are shared with the restart script builder.
  const restartScript: string = win.buildRestartScript(29620, {});
  for (const line of win.gracefulCloseLines()) {
    assert.ok(restartScript.includes(line), `restart reuses graceful-close line: ${line}`);
    assert.ok(script.includes(line), `close script reuses graceful-close line: ${line}`);
  }

  // Custom waitMs via builder + (pid, hostOptions) overload form.
  await win.host_close_roblox(29620, { waitMs: 2500 }, opts(mock.exec));
  assert.ok(mock.scriptAt(1).includes("$waitMs = 2500"));
  await win.host_close_roblox(29620, opts(mock.exec));
  assert.ok(mock.scriptAt(2).includes("$waitMs = 5000"), "two-arg form defaults to 5s");

  // Unknown pid / stubborn process refusals from the script.
  const notFound = makeExec([jsonReply({ ok: false, code: "PROCESS_NOT_FOUND", message: "Roblox process not found" })]);
  await rejectsWithCode(win.host_close_roblox(999999, {}, opts(notFound.exec)), "PROCESS_NOT_FOUND");
  const stubborn = makeExec([jsonReply({ ok: false, code: "CLOSE_FAILED", message: "did not exit" })]);
  const err: win.HostError = await rejectsWithCode(win.host_close_roblox(29620, {}, opts(stubborn.exec)), "CLOSE_FAILED");
  assert.ok(err.code === "CLOSE_FAILED");
  // Validation before exec; camelCase alias is the same function.
  const noExec = makeExec([okReply]);
  await rejectsWithCode(win.host_close_roblox(0, {}, opts(noExec.exec)), "INVALID_ARGUMENT");
  await rejectsWithCode(win.host_close_roblox(29620, { waitMs: 5 }, opts(noExec.exec)), "INVALID_ARGUMENT");
  assert.equal(noExec.calls.length, 0);
  assert.equal(win.closeRoblox, win.host_close_roblox);
});

// ---------------------------------------------------------------------------
// DWM skip + minimized restore-retry capture
// ---------------------------------------------------------------------------

test("DWM skip verdict: CAPTURE_METHOD pins printwindow; no DWM capture path in script", () => {
  assert.equal(shot.CAPTURE_METHOD, "printwindow");
  const script: string = shot.buildCaptureWindowScript(4242);
  assert.ok(!/DwmRegisterThumbnail|DwmUpdateThumbnail|DWM_THUMBNAIL/i.test(script), "no DWM thumbnail capture path");
  assert.ok(script.includes("[HostCapWin32]::PrintWindow($hwnd, $hdc, [uint32]2)"), "PrintWindow(2) stays primary");
});

test("captureWindow minimized: iconic tracked, restore gated on IsIconic, blank+iconic retries once via focus", async () => {
  const blankIconic: MockReply = jsonReply({
    ok: true, captureMethod: "printwindow", width: 1920, height: 1080,
    blankSuspected: true, iconic: true, pngBase64: PNG_B64,
  });
  const focusOk: MockReply = jsonReply({ ok: true, hwnd: 4242, foregroundHwnd: 4242, focused: true, setForegroundReturned: true });
  const goodRetry: MockReply = jsonReply({
    ok: true, captureMethod: "printwindow", width: 1920, height: 1080,
    blankSuspected: false, iconic: true, pngBase64: PNG_B64,
  });
  const mock = makeExec([blankIconic, focusOk, goodRetry]);
  const res: shot.ScreenshotResult = await shot.captureWindow(4242, opts(mock.exec));
  assert.equal(res.blankSuspected, false, "retry result is returned");
  assert.equal(mock.calls.length, 3, "capture + restore-focus + one retry capture (bounded)");
  const capScript: string = mock.scriptAt(0);
  assert.ok(capScript.includes("$wasIconic = [bool][HostCapWin32]::IsIconic($hwnd)"), "iconic tracked");
  assert.ok(capScript.includes("if ($wasIconic) { [void][HostCapWin32]::ShowWindow($hwnd, 9)"), "SW_RESTORE only inside iconic check");
  assert.ok(capScript.includes("iconic = $wasIconic"), "iconic state reported in JSON");
  const focusScript: string = mock.scriptAt(1);
  assert.ok(focusScript.includes("IsIconic($hwnd)") && focusScript.includes("ShowWindow($hwnd, 9)"), "retry restore goes through focus helper");
  assert.equal(mock.scriptAt(2), capScript, "retry re-runs the same bounded capture script once");

  // Blank but NOT iconic: no retry, blank frame is returned flagged (loading screen legit case).
  const blankOnly = makeExec([jsonReply({
    ok: true, captureMethod: "printwindow", width: 10, height: 10,
    blankSuspected: true, iconic: false, pngBase64: PNG_B64,
  })]);
  const res2: shot.ScreenshotResult = await shot.captureWindow(4242, opts(blankOnly.exec));
  assert.equal(res2.blankSuspected, true);
  assert.equal(res2.iconic, false);
  assert.equal(blankOnly.calls.length, 1, "no retry when window was not iconic");
});

// ---------------------------------------------------------------------------
// Win32-only: non-win32 platforms raise unsupported_platform, never exec
// ---------------------------------------------------------------------------

function plainOpts(exec: unknown, platform: string): { exec: never; platform: string } {
  return { exec: exec as never, platform };
}

test("non-win32 platform: unsupported_platform from every host entry point, zero exec calls", async () => {
  for (const platform of ["darwin", "linux", "freebsd"]) {
    const mock = makeExec([{ stdout: "", stderr: "", exitCode: 0 }]);
    const o = plainOpts(mock.exec, platform);
    const err: win.HostError = await rejectsWithCode(win.listRoblox(o), "unsupported_platform");
    assert.equal(err.code, "unsupported_platform");
    assert.ok(err.message.includes("win32-only"), "message states the host is win32-only");
    assert.deepEqual((err.details as { platform: string }).platform, platform, "details carry the platform");
    await rejectsWithCode(win.focus(123, o), "unsupported_platform");
    await rejectsWithCode(win.host_close_roblox(123, {}, o), "unsupported_platform");
    await rejectsWithCode(win.restart(123, {}, o), "unsupported_platform");
    await rejectsWithCode(win.launchUri("roblox://placeId=1", o), "unsupported_platform");
    await rejectsWithCode(win.sendClick({ x: 1, y: 2 }, o), "unsupported_platform");
    await rejectsWithCode(win.sendKey({ key: "a" }, o), "unsupported_platform");
    await rejectsWithCode(win.sendType({ text: "hi" }, o), "unsupported_platform");
    await rejectsWithCode(shot.captureWindow(1, o), "unsupported_platform");
    await rejectsWithCode(shot.captureDesktop(o), "unsupported_platform");
    await rejectsWithCode(shot.captureAllRoblox(o), "unsupported_platform");
    assert.equal(mock.calls.length, 0, `no exec on ${platform}`);
  }
});

test("mac/linux tooling is gone: no osascript/xdotool/screencapture builders exported", () => {
  for (const name of ["buildMacListCommand", "parseMacProcessListing", "buildMacFocusCommand", "buildMacFrontmostCommand",
    "buildLinuxListCommand", "buildLinuxWmctrlListCommand", "parseLinuxWindowIds", "parseLinuxWmctrlListing"]) {
    assert.equal(Object.keys(win).includes(name), false, `windows.ts must not export ${name}`);
  }
  for (const name of ["buildMacCaptureCommand", "buildMacDesktopCaptureCommand", "buildLinuxImportCaptureCommand",
    "buildLinuxImportDesktopCommand", "buildLinuxGrimDesktopCommand"]) {
    assert.equal(Object.keys(shot).includes(name), false, `screenshot.ts must not export ${name}`);
  }
  assert.equal(shot.CAPTURE_METHOD, "printwindow", "win32 PrintWindow(2) stays the only primary capture method");
  assert.equal(typeof win.assertWin32Platform, "function", "win32 guard exported");
  assert.equal(win.assertWin32Platform({ platform: "win32" }), "win32");
  assert.throws(
    () => win.assertWin32Platform({ platform: "darwin" }),
    (e: unknown) => e instanceof win.HostError && e.code === "unsupported_platform",
  );
});

test("resolveHostPlatform: opts.platform override wins, default is process.platform", () => {
  assert.equal(win.resolveHostPlatform({ platform: "darwin" }), "darwin");
  assert.equal(win.resolveHostPlatform({}), process.platform);
  assert.equal(win.resolveHostPlatform(), process.platform);
});

// ---------------------------------------------------------------------------
// captureVideo (bounded PrintWindow frame loop, NDJSON, capped)
// ---------------------------------------------------------------------------

function ndjsonReply(lines: Array<Record<string, unknown>>): MockReply {
  return { stdout: lines.map((l: Record<string, unknown>) => JSON.stringify(l)).join("\n") + "\n", stderr: "", exitCode: 0 };
}

function videoFrame(b64: string, atMs: number): Record<string, unknown> {
  return { type: "frame", capturedAtMs: atMs, width: 1280, height: 720, pngBase64: b64 };
}

function videoMeta(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "meta", ok: true, frameCount: 2, fps: 5, durationMs: 2000, truncated: false, method: "printwindow", ...overrides };
}

test("captureVideo: single encoded PS invocation, PrintWindow flag 2 + bounded loop, caps clamped, NDJSON parsed", async () => {
  assert.ok(Object.keys(shot).includes("captureVideo"), "captureVideo exported");
  const mock = makeExec([
    ndjsonReply([videoFrame(PNG_B64, 1000), videoFrame(PNG_B64, 1200), videoMeta({ fps: 10, durationMs: 10000 })]),
  ]);
  const res: shot.VideoCaptureResult = await shot.captureVideo(
    { hwnd: 1377726, durationMs: 99999, fps: 99, maxFrames: 999 },
    { execRunner: mock.exec as never },
  );
  assert.equal(mock.calls.length, 1, "one PowerShell invocation");
  assert.equal(mock.calls[0].file, "powershell.exe");
  assert.deepEqual(mock.calls[0].args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
  assert.equal(mock.calls[0].timeoutMs, 15000, "timeout = clamped duration (10000) + 5s");
  const script: string = mock.scriptAt(0);
  assert.ok(script.includes("[HostCapWin32]::PrintWindow($hwnd, $hdc, [uint32]2)"), "PrintWindow flag 2 in loop body");
  assert.ok(!/PrintWindow\(\$hwnd,\s*\$hdc,\s*(?:\[uint32\])?[01]\)/.test(script), "flags 0/1 never used");
  assert.ok(script.includes("for ($i = 0; $i -lt $maxFrames; $i++)"), "bounded frame loop");
  assert.ok(script.includes("Start-Sleep -Milliseconds $intervalMs"), "frame interval sleep");
  assert.ok(script.includes("$intervalMs = 100"), "fps clamped to 10 -> 100ms interval");
  assert.ok(script.includes("$maxFrames = 50"), "maxFrames clamped to 50");
  assert.ok(script.includes("$durationMs = 10000"), "duration clamped to 10000");
  assert.ok(script.includes("$maxTotalBytes = 20971520"), "20MB total-byte cap");
  assert.equal(countOf(script, "::PrintWindow("), 1, "one PrintWindow call inside the loop body");
  assert.ok(script.includes("[Console]::Out.WriteLine($line)") && script.includes("[Console]::Out.WriteLine($meta)"), "NDJSON frame + meta lines");
  assert.ok(script.includes("Add-Type -AssemblyName System.Drawing") && script.includes("ImageFormat]::Png"), "PNG encoding reused");
  assert.ok(!/DwmRegisterThumbnail|DwmUpdateThumbnail/i.test(script), "no DWM capture path");

  assert.equal(res.frameCount, 2);
  assert.equal(res.frames.length, 2);
  assert.equal(res.fps, 10);
  assert.equal(res.durationMs, 10000);
  assert.equal(res.truncated, false);
  assert.equal(res.method, "printwindow");
  assert.deepEqual(res.frames[0], { dataBase64: PNG_B64, mimeType: "image/png", width: 1280, height: 720, capturedAtMs: 1000 });
  assert.equal(res.frames[1].capturedAtMs, 1200);
});

test("captureVideo: truncated on frame/byte cap; string hwnd and pid targets supported", async () => {
  const mock = makeExec([ndjsonReply([videoFrame(PNG_B64, 5), videoMeta({ frameCount: 1, truncated: true })])]);
  const res: shot.VideoCaptureResult = await shot.captureVideo(
    { hwnd: "1377726", maxFrames: 1 },
    { execRunner: mock.exec as never },
  );
  assert.equal(res.truncated, true, "meta truncated flag passes through");
  assert.equal(res.frameCount, 1);
  const script: string = mock.scriptAt(0);
  assert.ok(script.includes("$maxFrames = 1"), "explicit maxFrames honored");
  assert.ok(script.includes("if ($emitted -ge $maxFrames -and (Get-Date) -lt $stopAt) { $truncated = $true }"), "frame cap sets truncated");
  assert.ok(script.includes("if ($totalBytes -ge $maxTotalBytes) { $truncated = $true; break }"), "byte cap sets truncated");
  assert.ok(script.includes("$hwnd = [IntPtr](1377726)"), "decimal-string hwnd parsed to int");

  // pid target resolves MainWindowHandle inside the same single invocation.
  const pidMock = makeExec([ndjsonReply([videoFrame(PNG_B64, 1), videoMeta({ frameCount: 1 })])]);
  await shot.captureVideo({ pid: 29620 }, { execRunner: pidMock.exec as never });
  const pidScript: string = pidMock.scriptAt(0);
  assert.ok(pidScript.includes("$targetPid = 29620"));
  assert.ok(pidScript.includes("Get-Process -Id $targetPid"));
  assert.ok(pidScript.includes("$hwnd = [IntPtr]($proc.MainWindowHandle)"));
  assert.equal(pidMock.calls.length, 1);

  // Defaults: 2000ms / fps 5 -> 200ms interval, 20 frames, timeout 7000ms.
  const defMock = makeExec([ndjsonReply([videoMeta()])]);
  await shot.captureVideo({ hwnd: 4242 }, { execRunner: defMock.exec as never });
  assert.equal(defMock.calls[0].timeoutMs, 7000);
  assert.ok(defMock.scriptAt(0).includes("$intervalMs = 200"));
  assert.ok(defMock.scriptAt(0).includes("$maxFrames = 20"));
});

test("captureVideo: non-win32 raises unsupported_platform with zero exec; invalid args reject before exec", async () => {
  for (const platform of ["darwin", "linux", "freebsd"]) {
    const mock = makeExec([ndjsonReply([])]);
    const err: win.HostError = await rejectsWithCode(
      shot.captureVideo({ hwnd: 1, platform }, { execRunner: mock.exec as never }),
      "unsupported_platform",
    );
    assert.ok(err.message.includes("win32-only"));
    assert.deepEqual((err.details as { platform: string }).platform, platform);
    assert.equal(mock.calls.length, 0, `no exec on ${platform}`);
  }
  const noExec = makeExec([ndjsonReply([])]);
  await rejectsWithCode(shot.captureVideo({}, { execRunner: noExec.exec as never }), "INVALID_ARGUMENT");
  await rejectsWithCode(shot.captureVideo({ hwnd: 0 }, { execRunner: noExec.exec as never }), "INVALID_ARGUMENT");
  await rejectsWithCode(shot.captureVideo({ hwnd: "abc" }, { execRunner: noExec.exec as never }), "INVALID_ARGUMENT");
  await rejectsWithCode(shot.captureVideo({ hwnd: 1, maxWidth: 8 }, { execRunner: noExec.exec as never }), "INVALID_ARGUMENT");
  assert.equal(noExec.calls.length, 0);
});

test("captureVideo: structured soft-fail, exit 124/timeout, malformed NDJSON map to HostError", async () => {
  const soft = makeExec([jsonReply({ ok: false, code: "CAPTURE_FAILED", message: "Target window handle is not a valid window" })]);
  await rejectsWithCode(shot.captureVideo({ hwnd: 1 }, { execRunner: soft.exec as never }), "CAPTURE_FAILED");
  const notFound = makeExec([jsonReply({ ok: false, code: "PROCESS_NOT_FOUND", message: "no main window" })]);
  await rejectsWithCode(shot.captureVideo({ pid: 999 }, { execRunner: notFound.exec as never }), "PROCESS_NOT_FOUND");
  const timedOut = makeExec([{ stdout: "", stderr: "timeout", exitCode: 124 }]);
  await rejectsWithCode(shot.captureVideo({ hwnd: 1 }, { execRunner: timedOut.exec as never }), "PS_TIMEOUT");
  const garbage = makeExec([{ stdout: "not json\n", stderr: "", exitCode: 0 }]);
  await rejectsWithCode(shot.captureVideo({ hwnd: 1 }, { execRunner: garbage.exec as never }), "PS_BAD_OUTPUT");
  const noMeta = makeExec([ndjsonReply([videoFrame(PNG_B64, 1)])]);
  await rejectsWithCode(shot.captureVideo({ hwnd: 1 }, { execRunner: noMeta.exec as never }), "PS_BAD_OUTPUT");
  const badFrame = makeExec([ndjsonReply([
    { type: "frame", pngBase64: "not base64 !!!", width: 10, height: 10, capturedAtMs: 1 },
    videoMeta({ frameCount: 1 }),
  ])]);
  await rejectsWithCode(shot.captureVideo({ hwnd: 1 }, { execRunner: badFrame.exec as never }), "PS_BAD_OUTPUT");
});

test("captureVideo: existing captureWindow blank-frame guard and BitBlt fallback are preserved", () => {
  const capScript: string = shot.buildCaptureWindowScript(4242);
  assert.ok(capScript.includes("$blank = ($unique -le 1)"), "blank-frame sampling unchanged");
  assert.ok(capScript.includes("blankSuspected = $blank"), "blank flag still emitted");
  assert.ok(capScript.includes("if (-not $ok) {") && capScript.includes("::BitBlt("), "PrintWindow-false BitBlt fallback intact");
  const videoScript: string = shot.buildCaptureVideoScript({ hwnd: 4242 });
  assert.ok(videoScript.includes("PrintWindow($hwnd, $hdc, [uint32]2)"), "video loop uses flag 2 too");
  assert.equal(countOf(videoScript, "::BitBlt("), 0, "video loop drops the BitBlt fallback (bounded PrintWindow only)");
  assert.equal(shot.CAPTURE_METHOD, "printwindow");
});

// ---------------------------------------------------------------------------
// MB-44: screenshot geometry (windowRect/clientRect/virtualScreen/viewportOffset)
// ---------------------------------------------------------------------------

test("MB-44: parseScreenshotResult derives viewportOffset insets + source/virtual geometry; clientRectOk=false withholds rects", async () => {
  const geometry: Record<string, unknown> = {
    ok: true,
    captureMethod: "printwindow",
    width: 1904,
    height: 1009,
    blankSuspected: false,
    pngBase64: PNG_B64,
    icon: false,
    iconic: false,
    sourceWidth: 1920,
    sourceHeight: 1080,
    clientRectOk: true,
    windowRect: { left: 100, top: 200, width: 1920, height: 1080 },
    clientRect: { left: 108, top: 231, width: 1904, height: 1009 },
    virtualScreen: { x: -1920, y: 0, width: 3840, height: 1080 },
  };
  const r: shot.ScreenshotResult = shot.parseScreenshotResult(geometry);
  assert.deepEqual(r.windowRect, { left: 100, top: 200, width: 1920, height: 1080 });
  assert.deepEqual(r.clientRect, { left: 108, top: 231, width: 1904, height: 1009 });
  assert.deepEqual(r.virtualScreen, { x: -1920, y: 0, width: 3840, height: 1080 });
  assert.equal(r.sourceWidth, 1920);
  assert.equal(r.sourceHeight, 1080);
  assert.deepEqual(r.viewportOffset, {
    x: 8, y: 31, width: 1904, height: 1009,
    insetTop: 31, insetLeft: 8, insetRight: 8, insetBottom: 40,
  });

  // captureWindow round-trips the geometry and its script emits the geometry fields.
  const mock = makeExec([jsonReply(geometry)]);
  const captured: shot.ScreenshotResult = await shot.captureWindow(1377726, opts(mock.exec));
  assert.deepEqual(captured.viewportOffset, r.viewportOffset);
  assert.deepEqual(captured.windowRect, r.windowRect);
  const script: string = mock.scriptAt(0);
  assert.ok(script.includes("clientRectOk = $hasClient"), "script emits clientRectOk");
  assert.ok(script.includes("windowRect = @{ left = $r.Left; top = $r.Top; width = $srcW; height = $srcH }"), "script emits windowRect");
  assert.ok(script.includes("virtualScreen = @{ x = $vsX; y = $vsY; width = $vsW; height = $vsH }"), "script emits virtualScreen");
  assert.ok(script.includes("sourceWidth = $srcW; sourceHeight = $srcH"), "script emits source dimensions");

  // clientRectOk=false: rects + viewportOffset withheld rather than reported as stale/zeroed geometry.
  const withheld: shot.ScreenshotResult = shot.parseScreenshotResult({ ...geometry, clientRectOk: false });
  assert.equal(withheld.windowRect, undefined);
  assert.equal(withheld.clientRect, undefined);
  assert.equal(withheld.viewportOffset, undefined);
  assert.deepEqual(withheld.virtualScreen, { x: -1920, y: 0, width: 3840, height: 1080 }, "virtual screen still reported");
  assert.equal(withheld.sourceWidth, 1920);

  // Bare reply (older script): no fabricated zero geometry.
  const bare: shot.ScreenshotResult = shot.parseScreenshotResult({ ok: true, captureMethod: "bitblt", width: 8, height: 6, pngBase64: PNG_B64 });
  assert.equal(bare.windowRect, undefined);
  assert.equal(bare.clientRect, undefined);
  assert.equal(bare.virtualScreen, undefined);
  assert.equal(bare.viewportOffset, undefined);
  assert.equal(bare.sourceWidth, undefined);
});

// ---------------------------------------------------------------------------
// MB-46: host key/type share the foreground gate; deliveryVerified is never true
// ---------------------------------------------------------------------------

test("MB-46: sendKey/sendType refuse NOT_FOREGROUND pre-SendInput and never claim verified delivery", async () => {
  const notForeground: Record<string, unknown> = {
    ok: false,
    code: "NOT_FOREGROUND",
    message: "refusing host input: foreground window is 'notepad.exe' (pid 1, title 'notepad'), not the attached Roblox client; focus Roblox first (host_focus_roblox)",
    foreground: false,
    foregroundProcess: "notepad.exe",
    foregroundPid: 1,
    foregroundTitle: "notepad",
    windowRect: { left: 0, top: 0, width: 800, height: 600 },
    virtualScreen: { x: 0, y: 0, width: 1920, height: 1080 },
    sent: 0,
    expected: 0,
  };

  // sendKey with pid scope: gate runs BEFORE SendInput and refuses typed.
  const keyNf = makeExec([jsonReply(notForeground)]);
  const keyErr: win.HostError = await rejectsWithCode(win.sendKey({ key: "e", pid: 5 }, opts(keyNf.exec)), "NOT_FOREGROUND");
  assert.equal(keyErr.code, "NOT_FOREGROUND");
  const keyScript: string = keyNf.scriptAt(0);
  assert.ok(keyScript.includes("$wantedPid = 5"), "pid scope threaded into the key gate");
  assert.ok(keyScript.includes("GetForegroundWindow()"), "key script reads the foreground window");
  assert.ok(keyScript.indexOf("NOT_FOREGROUND") > keyScript.indexOf("GetForegroundWindow()"));
  assert.ok(keyScript.indexOf("NOT_FOREGROUND") < keyScript.indexOf("::SendInput("), "gate refuses before any SendInput call");
  assert.ok(keyScript.includes("deliveryVerified = $false"), "key script never claims delivery");

  // sendType with hwnd scope: same gate.
  const typeNf = makeExec([jsonReply(notForeground)]);
  await rejectsWithCode(win.sendType({ text: "hi", hwnd: 777 }, opts(typeNf.exec)), "NOT_FOREGROUND");
  const typeScript: string = typeNf.scriptAt(0);
  assert.ok(typeScript.includes("[long]$wantedHwnd = 777"), "hwnd scope threaded into the type gate");
  assert.ok(typeScript.indexOf("NOT_FOREGROUND") < typeScript.indexOf("::SendInput("), "type gate refuses before any SendInput call");
  assert.ok(typeScript.includes("deliveryVerified = $false"), "type script never claims delivery");

  // Success reply WITHOUT echo fields: honest defaults (foreground false, null rects), deliveryVerified stays false.
  const bareMock = makeExec([jsonReply({ ok: true, code: "", sent: 2, expected: 2, vk: 69, lastError: 0, settleMs: win.INPUT_SETTLE_MS })]);
  const k1: win.KeyResult = await win.sendKey({ key: "e" }, opts(bareMock.exec));
  assert.equal(k1.deliveryVerified, false);
  assert.match(k1.deliveryNote, /SendInput only proves/);
  assert.equal(k1.foreground, false, "missing echo is not upgraded to foreground:true");
  assert.equal(k1.windowRect, null);
  assert.equal(k1.virtualScreen, null);

  // Success reply WITH echo: foreground identity parsed; deliveryVerified forced false even if a reply claims true.
  const echoed: Record<string, unknown> = {
    ok: true, code: "", sent: 2, expected: 2, vk: 69, lastError: 0, settleMs: win.INPUT_SETTLE_MS,
    foreground: true, foregroundProcess: "RobloxPlayerBeta", foregroundPid: 29620, foregroundTitle: "Roblox",
    windowRect: { left: 0, top: 0, width: 1920, height: 1080 },
    virtualScreen: { x: 0, y: 0, width: 1920, height: 1080 },
    deliveryVerified: true, deliveryNote: "claimed",
  };
  const echoMock = makeExec([jsonReply(echoed), jsonReply({ ...echoed, vk: undefined, length: 2 })]);
  const k2: win.KeyResult = await win.sendKey({ key: "e" }, opts(echoMock.exec));
  assert.equal(k2.foreground, true);
  assert.equal(k2.foregroundProcess, "RobloxPlayerBeta");
  assert.equal(k2.foregroundPid, 29620);
  assert.equal(k2.foregroundTitle, "Roblox");
  assert.deepEqual(k2.windowRect, { left: 0, top: 0, width: 1920, height: 1080 });
  assert.deepEqual(k2.virtualScreen, { x: 0, y: 0, width: 1920, height: 1080 });
  assert.equal(k2.deliveryVerified, false, "a reply claiming deliveryVerified:true is not trusted");
  const t2: win.TypeResult = await win.sendType({ text: "hi" }, opts(echoMock.exec));
  assert.equal(t2.foreground, true);
  assert.equal(t2.deliveryVerified, false);
  assert.equal(t2.length, 2);
  assert.equal(t2.sent, 2);
});
