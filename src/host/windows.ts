// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Host Windows control for the Roblox MCP server.
 *
 * Every operation is implemented by spawning Windows PowerShell 5.1 with a
 * fully generated, single-quoted-only script passed through `-EncodedCommand`
 * (UTF-16LE base64). No caller string is ever interpolated into the script
 * unquoted: string values go through psQuote() (single-quoted PS literal with
 * '' escaping ONLY), numbers are validated integers. The encoded transport
 * also removes cmd/argv quoting ambiguity for the spawned process.
 *
 * Mechanisms follow research/features-host.json (LIVE-verified on this host):
 *  - enumerate: Get-Process RobloxPlayerBeta* + EnumWindows/GetWindowThreadProcessId
 *  - focus: AttachThreadInput trick (plain SetForegroundWindow fails the
 *    foreground lock here), verified with GetForegroundWindow()
 *  - restart/host_close_roblox: CloseMainWindow + bounded WaitForExit (shared
 *    graceful-close helper); restart relaunches same exePath and refuses when
 *    exePath is unknown; close never force-kills
 *  - win32-only: non-win32 platforms (opts.platform override or
 *    process.platform !== "win32") raise HostError code "unsupported_platform"
 *    from every host function before any exec occurs.
 *  - launchUri: Start-Process (ShellExecute) on an OPAQUE roblox:// or
 *    roblox-player: URI - formats are owned by the web/deeplink module
 *  - input: SendInput with INPUT structs built in C# (sizeof(INPUT)=40 on x64;
 *    setting union fields from PowerShell silently zeroes events)
 *
 * Boundary: sendClick / sendKey / sendType perform ONE human-paced action per
 * call and then wait INPUT_SETTLE_MS before returning. There are deliberately
 * no loops, macros, sequences or bulk APIs here.
 *
 * Cost note: spawn-per-call PowerShell pays ~0.6s spawn + ~0.34s Add-Type
 * compile per call (measured); acceptable for this module's scope.
 */
import { execFile } from "node:child_process";

export type HostErrorCode =
  | "PS_TIMEOUT"
  | "PS_UNAVAILABLE"
  | "PS_NONZERO_EXIT"
  | "PS_BAD_OUTPUT"
  | "INVALID_ARGUMENT"
  | "UNSUPPORTED_URI"
  | "PROCESS_NOT_FOUND"
  | "EXE_PATH_UNKNOWN"
  | "FOCUS_FAILED"
  | "RESTART_FAILED"
  | "INPUT_BLOCKED"
  | "INPUT_OUT_OF_BOUNDS"
  | "NOT_FOREGROUND"
  | "CAPTURE_FAILED"
  | "CLOSE_FAILED"
  | "unsupported_platform";

/** Typed error with a stable machine-readable `code`. */
export class HostError extends Error {
  readonly code: HostErrorCode;
  readonly details?: unknown;
  constructor(code: HostErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "HostError";
    this.code = code;
    this.details = details;
  }
}

export function isHostError(err: unknown): err is HostError {
  return err instanceof HostError;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export interface ExecOptions {
  timeoutMs: number;
  maxBuffer?: number;
}

/**
 * Injectable exec seam. Default is real `execFile`. A runner resolves with
 * ExecResult for any exit code (including nonzero); it rejects with
 * HostError("PS_TIMEOUT") / HostError("PS_UNAVAILABLE") on spawn failure.
 */
export type ExecRunner = (
  file: string,
  args: string[],
  options: ExecOptions,
) => Promise<ExecResult>;

export interface HostOptions {
  /** Injectable runner (tests pass a mock; never runs PowerShell). */
  exec?: ExecRunner;
  /** PowerShell executable; default "powershell.exe" (Windows PowerShell 5.1). */
  powershellPath?: string;
  /** Per-call timeout for the PowerShell spawn (ms). */
  timeoutMs?: number;
  /**
   * Platform override seam (tests inject non-win32 platforms to assert the
   * win32-only guard). Default: process.platform. Any value other than
   * "win32" raises HostError code "unsupported_platform" from every host fn.
   */
  platform?: string;
}

/** Effective host platform: opts.platform override, else process.platform. */
export function resolveHostPlatform(options: HostOptions = {}): string {
  return typeof options.platform === "string" && options.platform.length > 0
    ? options.platform
    : process.platform;
}

function unsupportedPlatform(
  platform: string,
  feature: string,
  message: string,
  details?: unknown,
): HostError {
  return new HostError(
    "unsupported_platform",
    `unsupported_platform: ${feature} on platform "${platform}": ${message}`,
    details ?? { platform, feature },
  );
}

/** Win32-only guard: throws unsupported_platform unless platform is win32. */
export function assertWin32Platform(options: HostOptions = {}, feature = "host"): string {
  const platform = resolveHostPlatform(options);
  if (platform !== "win32") {
    throw unsupportedPlatform(platform, feature, "this host is win32-only (macOS/Linux support was removed)");
  }
  return platform;
}

export const DEFAULT_TIMEOUT_MS = 15000;
export const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;
/** Built-in settle delay after the single injected input action (ms). */
export const INPUT_SETTLE_MS = 60;
/** Longest accepted sendType text (single action boundary). */
export const MAX_TYPE_LENGTH = 1024;

// ---------------------------------------------------------------------------
// Quoting + transport
// ---------------------------------------------------------------------------

/**
 * Quote a value as a PowerShell single-quoted literal. Inside single quotes
 * PowerShell treats everything literally; the ONLY escape is '' for a quote.
 * Consequently `$()`, `;`, backticks, double quotes, etc. stay inert data.
 */
export function psQuote(value: string): string {
  if (typeof value !== "string") {
    throw new HostError("INVALID_ARGUMENT", "psQuote requires a string");
  }
  return "'" + value.replace(/'/g, "''") + "'";
}

/** UTF-16LE base64 encoding for powershell.exe -EncodedCommand. */
export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

/** Inverse of encodePowerShellCommand (used by tests to inspect scripts). */
export function decodePowerShellCommand(encoded: string): string {
  return Buffer.from(encoded, "base64").toString("utf16le");
}

/**
 * Wrap a script body so any terminating error writes its message to stderr
 * and exits 1 (PowerShell normally exits 0 on script errors).
 */
export function wrapHostScript(body: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }",
    "try {",
    body,
    "} catch {",
    "  [Console]::Error.WriteLine($_.Exception.Message)",
    "  exit 1",
    "}",
  ].join("\n");
}

/** Argument vector for powershell.exe running an encoded script. */
export function powerShellArgs(script: string): string[] {
  return [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-EncodedCommand",
    encodePowerShellCommand(wrapHostScript(script)),
  ];
}

/** Structured soft failure emitted by domain scripts (exit 0, JSON on stdout). */
function softFailLines(code: string, message: string): string {
  return [
    `[pscustomobject]@{ ok = $false; code = ${psQuote(code)}; message = ${psQuote(message)} } | ConvertTo-Json -Compress`,
    "exit 0",
  ].join("\n");
}

/** Default runner: real execFile against powershell.exe. */
export const defaultExecRunner: ExecRunner = (file, args, options) =>
  new Promise<ExecResult>((resolve, reject) => {
    execFile(
      file,
      args,
      {
        timeout: options.timeoutMs,
        maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
        windowsHide: true,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as NodeJS.ErrnoException & {
            killed?: boolean;
            signal?: string | null;
            code?: string | number | null;
          };
          if (e.code === "ETIMEDOUT" || e.killed === true) {
            reject(
              new HostError("PS_TIMEOUT", `PowerShell timed out after ${options.timeoutMs}ms`),
            );
            return;
          }
          if (typeof e.code === "string") {
            reject(
              new HostError("PS_UNAVAILABLE", `PowerShell spawn failed (${e.code}): ${e.message}`, e),
            );
            return;
          }
          resolve({
            stdout: typeof stdout === "string" ? stdout : "",
            stderr: typeof stderr === "string" ? stderr : "",
            exitCode: typeof e.code === "number" ? e.code : 1,
          });
          return;
        }
        resolve({ stdout, stderr, exitCode: 0 });
      },
    );
  });

/** Parse stdout as a single JSON document, mapping garbage to PS_BAD_OUTPUT. */
export function parseJsonOutput(stdout: string): unknown {
  const text = String(stdout ?? "").replace(/^\uFEFF/, "").trim();
  if (!text) throw new HostError("PS_BAD_OUTPUT", "PowerShell produced empty stdout (expected JSON)");
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new HostError(
      "PS_BAD_OUTPUT",
      `PowerShell stdout was not valid JSON: ${text.slice(0, 300)}`,
      String(err),
    );
  }
}

/**
 * Run a generated PowerShell script body and return its parsed JSON stdout.
 * Exit 124 is mapped to PS_TIMEOUT as well as runner timeouts.
 */
export async function runPowerShell(
  script: string,
  options: HostOptions = {},
): Promise<Record<string, unknown>> {
  assertWin32Platform(options, "runPowerShell");
  const exec = options.exec ?? defaultExecRunner;
  const ps = options.powershellPath ?? "powershell.exe";
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const args = powerShellArgs(script);
  let res: ExecResult;
  try {
    res = await exec(ps, args, { timeoutMs, maxBuffer: DEFAULT_MAX_BUFFER });
  } catch (err) {
    if (err instanceof HostError) throw err;
    throw new HostError("PS_UNAVAILABLE", `failed to run PowerShell: ${String(err)}`, err);
  }
  if (res.exitCode === 124) {
    throw new HostError("PS_TIMEOUT", `PowerShell timed out after ${timeoutMs}ms`, res);
  }
  if (res.exitCode !== 0 && res.exitCode !== null) {
    const detail = (res.stderr || res.stdout || "").trim().slice(0, 2000);
    throw new HostError(
      "PS_NONZERO_EXIT",
      `PowerShell exited with code ${res.exitCode}${detail ? `: ${detail}` : ""}`,
      res,
    );
  }
  const parsed = parseJsonOutput(res.stdout);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HostError("PS_BAD_OUTPUT", "PowerShell JSON output must be an object", parsed);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.ok === false) {
    const code = typeof obj.code === "string" ? (obj.code as HostErrorCode) : "PS_BAD_OUTPUT";
    const message = typeof obj.message === "string" ? obj.message : "host operation failed";
    throw new HostError(code, message, obj);
  }
  return obj;
}

/**
 * Run a plain (non-PowerShell) command through the same injectable exec seam
 * used on win32. argv is passed as an array (no shell), so no quoting layer
 * is needed. Resolves with ExecResult for any exit code; spawn failures
 * become PS_UNAVAILABLE (callers probing with `which` treat that as missing).
 */
export async function runPlainCommand(
  file: string,
  args: string[],
  options: HostOptions = {},
): Promise<ExecResult> {
  assertWin32Platform(options, "runPlainCommand");
  const exec = options.exec ?? defaultExecRunner;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    return await exec(file, args, { timeoutMs, maxBuffer: DEFAULT_MAX_BUFFER });
  } catch (err) {
    if (err instanceof HostError) throw err;
    throw new HostError("PS_UNAVAILABLE", `failed to run ${file}: ${String(err)}`, err);
  }
}

/** Probe a binary on PATH via `which` (win32 only helper; never installs). */
export async function commandExists(tool: string, options: HostOptions = {}): Promise<boolean> {
  assertWin32Platform(options, "commandExists");
  try {
    const res = await runPlainCommand("which", [tool], options);
    return res.exitCode === 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

function toInt(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return parseInt(value.trim(), 10);
  return fallback;
}

function toStringOr(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined) return [];
  return [value];
}

export interface RobloxClient {
  pid: number;
  /** Top-level game window handle, 0 when the process has no usable window yet. */
  hwnd: number;
  title: string;
  exePath: string | null;
  isForeground: boolean;
  mainWindowHandle: number;
  responding: boolean;
}

interface RawProcess {
  pid: number;
  exePath: string | null;
  mainWindowHandle: number;
  mainWindowTitle: string;
  responding: boolean;
}

interface RawWindow {
  hwnd: number;
  pid: number;
  title: string;
  className: string;
  visible: boolean;
  width: number;
  height: number;
}

/** Invisible helper windows owned by RobloxPlayerBeta (observed on this machine). */
const HELPER_WINDOW_CLASSES = new Set([
  "systrayicon",
  "ime",
  "msctfime ui",
  "default ime",
  "crashpad_sessionendwatcher",
]);

/**
 * Pure parser: ConvertTo-Json output of the enumerate script (or the already
 * parsed object) -> RobloxClient[]. Picks the game window per process:
 * visible + non-empty rect + not a helper class, preferring the process's
 * MainWindowHandle match, then a titled window, then the first candidate.
 */
export function parseRobloxListing(raw: unknown): RobloxClient[] {
  const data: unknown = typeof raw === "string" ? parseJsonOutput(raw) : raw;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new HostError("PS_BAD_OUTPUT", "listRoblox output must be an object");
  }
  const root = data as Record<string, unknown>;
  const foregroundHwnd = toInt(root.foregroundHwnd, 0);

  const processes: RawProcess[] = asArray(root.processes)
    .filter((p): p is Record<string, unknown> => !!p && typeof p === "object")
    .map((p) => ({
      pid: toInt(p.pid, 0),
      exePath: typeof p.exePath === "string" && p.exePath.trim() !== "" ? p.exePath : null,
      mainWindowHandle: toInt(p.mainWindowHandle, 0),
      mainWindowTitle: toStringOr(p.mainWindowTitle),
      responding: p.responding !== false,
    }))
    .filter((p) => p.pid > 0);

  const windows: RawWindow[] = asArray(root.windows)
    .filter((w): w is Record<string, unknown> => !!w && typeof w === "object")
    .map((w) => ({
      hwnd: toInt(w.hwnd, 0),
      pid: toInt(w.pid, 0),
      title: toStringOr(w.title),
      className: toStringOr(w.className),
      visible: w.visible === true,
      width: toInt(w.width, 0),
      height: toInt(w.height, 0),
    }))
    .filter((w) => w.hwnd > 0 && w.pid > 0);

  const out: RobloxClient[] = processes.map((proc) => {
    const candidates = windows.filter(
      (w) =>
        w.pid === proc.pid &&
        w.visible &&
        w.width > 0 &&
        w.height > 0 &&
        !HELPER_WINDOW_CLASSES.has(w.className.toLowerCase()),
    );
    const chosen =
      candidates.find((w) => w.hwnd === proc.mainWindowHandle) ??
      candidates.find((w) => w.title.length > 0) ??
      candidates[0];
    const hwnd = chosen ? chosen.hwnd : proc.mainWindowHandle > 0 ? proc.mainWindowHandle : 0;
    const title = chosen ? chosen.title : proc.mainWindowTitle;
    return {
      pid: proc.pid,
      hwnd,
      title,
      exePath: proc.exePath,
      isForeground: hwnd !== 0 && hwnd === foregroundHwnd,
      mainWindowHandle: proc.mainWindowHandle,
      responding: proc.responding,
    };
  });
  out.sort((a, b) => a.pid - b.pid);
  return out;
}

/** Validate an integer argument; throws INVALID_ARGUMENT. */
function requireInt(value: unknown, name: string, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new HostError("INVALID_ARGUMENT", `${name} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// listRoblox
// ---------------------------------------------------------------------------

const HOST_ENUM_CS = [
  "using System;",
  "using System.Collections.Generic;",
  "using System.Runtime.InteropServices;",
  "using System.Text;",
  "public static class HostEnumWin32 {",
  " public delegate bool EnumWindowsProc(IntPtr h, IntPtr l);",
  " [DllImport(\"user32.dll\")] public static extern bool EnumWindows(EnumWindowsProc f, IntPtr l);",
  " [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr h);",
  " [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);",
  " [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);",
  " [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);",
  " [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();",
  " [DllImport(\"user32.dll\")] public static extern bool GetWindowRect(IntPtr h, out RECT r);",
  " [DllImport(\"user32.dll\")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);",
  " [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }",
  " public static void MakeDpiAware() { try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { } }",
  " public static List<IntPtr> All() { var l = new List<IntPtr>(); EnumWindows(delegate(IntPtr h, IntPtr p) { l.Add(h); return true; }, IntPtr.Zero); return l; }",
  " public static string Text(IntPtr h) { var s = new StringBuilder(512); GetWindowText(h, s, 512); return s.ToString(); }",
  " public static string Cls(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }",
  "}",
].join("\n");

function addTypeBlock(cs: string): string {
  return ["Add-Type -TypeDefinition @'", cs, "'@"].join("\n");
}

/** Script body for enumerating RobloxPlayerBeta* processes and their windows. */
export function buildListRobloxScript(): string {
  return [
    addTypeBlock(HOST_ENUM_CS),
    "[HostEnumWin32]::MakeDpiAware()",
    "$procs = @(Get-Process -Name 'RobloxPlayerBeta*' -ErrorAction SilentlyContinue | ForEach-Object {",
    "  $pth = $null",
    "  try { $pth = $_.Path } catch { $pth = $null }",
    "  [pscustomobject]@{ pid = [int]$_.Id; processName = [string]$_.ProcessName; exePath = $pth; mainWindowHandle = [int64]$_.MainWindowHandle; mainWindowTitle = [string]$_.MainWindowTitle; responding = [bool]$_.Responding }",
    "})",
    "$pidSet = @{}",
    "foreach ($pr in $procs) { $pidSet[[int]$pr.pid] = $true }",
    "$fgH = [HostEnumWin32]::GetForegroundWindow()",
    "$fg = $fgH.ToInt64()",
    "$wins = New-Object System.Collections.ArrayList",
    "foreach ($h in [HostEnumWin32]::All()) {",
    "  [uint32]$wpid = 0",
    "  [void][HostEnumWin32]::GetWindowThreadProcessId($h, [ref]$wpid)",
    "  if (-not $pidSet.ContainsKey([int]$wpid)) { continue }",
    "  $r = New-Object HostEnumWin32+RECT",
    "  [void][HostEnumWin32]::GetWindowRect($h, [ref]$r)",
    "  [void]$wins.Add([pscustomobject]@{ hwnd = $h.ToInt64(); pid = [int]$wpid; title = [HostEnumWin32]::Text($h); className = [HostEnumWin32]::Cls($h); visible = [bool][HostEnumWin32]::IsWindowVisible($h); left = $r.Left; top = $r.Top; width = ($r.Right - $r.Left); height = ($r.Bottom - $r.Top) })",
    "}",
    "[pscustomobject]@{ ok = $true; processes = $procs; windows = @($wins); foregroundHwnd = $fg } | ConvertTo-Json -Depth 6 -Compress",
  ].join("\n");
}

/** List running RobloxPlayerBeta* processes and their game windows. */
export async function listRoblox(options: HostOptions = {}): Promise<RobloxClient[]> {
  assertWin32Platform(options, "listRoblox");
  const data = await runPowerShell(buildListRobloxScript(), options);
  return parseRobloxListing(data);
}

// ---------------------------------------------------------------------------
// focus
// ---------------------------------------------------------------------------

/** Plain SetForegroundWindow fails the foreground lock; AttachThreadInput works here. */
const HOST_FOCUS_CS = [
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class HostFocusWin32 {",
  " [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h);",
  " [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();",
  " [DllImport(\"user32.dll\")] public static extern bool BringWindowToTop(IntPtr h);",
  " [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h, int n);",
  " [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr h);",
  " [DllImport(\"user32.dll\")] public static extern bool IsWindow(IntPtr h);",
  " [DllImport(\"user32.dll\")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);",
  " [DllImport(\"kernel32.dll\")] public static extern uint GetCurrentThreadId();",
  " [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);",
  " [DllImport(\"user32.dll\")] public static extern bool AttachThreadInput(uint a, uint b, bool f);",
  " [DllImport(\"user32.dll\")] public static extern IntPtr SetFocus(IntPtr h);",
  " public static void MakeDpiAware() { try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { } }",
  " public static bool TryForceForeground(IntPtr target) {",
  "  IntPtr fg = GetForegroundWindow(); if (fg == target) return true;",
  "  uint tpid; uint fgThread = GetWindowThreadProcessId(fg, out tpid); uint myThread = GetCurrentThreadId();",
  "  bool att = false; if (fgThread != 0 && fgThread != myThread) att = AttachThreadInput(myThread, fgThread, true);",
  "  BringWindowToTop(target); bool ok = SetForegroundWindow(target); SetFocus(target);",
  "  if (att) AttachThreadInput(myThread, fgThread, false); return ok; }",
  "}",
].join("\n");

/**
 * A bare number is interpreted as a PID (consistent with restart(pid)); pass
 * { hwnd } or { pid } to be explicit.
 */
export type FocusTarget = number | { pid: number } | { hwnd: number };

export function resolveFocusTarget(target: FocusTarget): { pid?: number; hwnd?: number } {
  if (typeof target === "number") return { pid: requireInt(target, "target pid") };
  if (target && typeof target === "object") {
    const t = target as { pid?: unknown; hwnd?: unknown };
    if (t.hwnd !== undefined) return { hwnd: requireInt(t.hwnd, "target hwnd") };
    if (t.pid !== undefined) return { pid: requireInt(t.pid, "target pid") };
  }
  throw new HostError("INVALID_ARGUMENT", "focus target must be a pid number, { pid } or { hwnd }");
}

/** Script body: resolve hwnd, restore if iconic, force foreground, verify. */
export function buildFocusScript(target: { pid?: number; hwnd?: number }): string {
  const lines: string[] = [addTypeBlock(HOST_FOCUS_CS), "[HostFocusWin32]::MakeDpiAware()"];
  if (target.hwnd !== undefined) {
    const hwnd = requireInt(target.hwnd, "hwnd");
    lines.push(`$hwnd = [IntPtr](${hwnd})`);
  } else {
    const pid = requireInt(target.pid, "pid");
    lines.push(`$targetPid = ${pid}`);
    lines.push("$proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue");
    lines.push(
      "if ($null -eq $proc -or $proc.MainWindowHandle -eq 0) {",
      softFailLines("PROCESS_NOT_FOUND", "Roblox process not found or it has no main window yet"),
      "}",
      "$hwnd = [IntPtr]($proc.MainWindowHandle)",
    );
  }
  lines.push(
    "if (-not [HostFocusWin32]::IsWindow($hwnd)) {",
    softFailLines("FOCUS_FAILED", "Target window handle is not a valid window"),
    "}",
    "if ([HostFocusWin32]::IsIconic($hwnd)) { [void][HostFocusWin32]::ShowWindow($hwnd, 9); Start-Sleep -Milliseconds 150 }",
    "$ret = [HostFocusWin32]::TryForceForeground($hwnd)",
    "$fgH = [HostFocusWin32]::GetForegroundWindow()",
    "$fg = $fgH.ToInt64()",
    "$focused = ($fg -eq $hwnd.ToInt64())",
    "[pscustomobject]@{ ok = $true; hwnd = $hwnd.ToInt64(); foregroundHwnd = $fg; focused = $focused; setForegroundReturned = [bool]$ret } | ConvertTo-Json -Compress",
  );
  return lines.join("\n");
}

export interface FocusResult {
  hwnd: number;
  focused: boolean;
  foregroundHwnd: number;
  setForegroundReturned: boolean;
}

/** Bring a Roblox window to the foreground; throws FOCUS_FAILED if unverified. */
export async function focus(target: FocusTarget, options: HostOptions = {}): Promise<FocusResult> {
  assertWin32Platform(options, "focus");
  const resolved = resolveFocusTarget(target);
  const data = await runPowerShell(buildFocusScript(resolved), options);
  const hwnd = toInt(data.hwnd, 0);
  const foregroundHwnd = toInt(data.foregroundHwnd, 0);
  const focused = data.focused === true && hwnd > 0 && foregroundHwnd === hwnd;
  if (!focused) {
    throw new HostError(
      "FOCUS_FAILED",
      `Foreground verification failed (wanted hwnd ${hwnd}, foreground is ${foregroundHwnd}); the foreground lock or UIPI may have blocked focus`,
      data,
    );
  }
  return {
    hwnd,
    focused,
    foregroundHwnd,
    setForegroundReturned: data.setForegroundReturned === true,
  };
}

// ---------------------------------------------------------------------------
// Graceful close (shared by restart + host_close_roblox)
// ---------------------------------------------------------------------------

/**
 * Shared graceful-close script lines: CloseMainWindow (WM_CLOSE) on $p, then
 * bounded WaitForExit($waitMs) into $exited. NO force escalation here —
 * callers decide: restart may escalate behind its own $force gate,
 * host_close_roblox refuses (CLOSE_FAILED) instead of force-killing.
 */
export function gracefulCloseLines(): string[] {
  return [
    "$closed = $false",
    "try { $closed = [bool]$p.CloseMainWindow() } catch { $closed = $false }",
    "$exited = $false",
    "try { $exited = [bool]$p.WaitForExit($waitMs) } catch { $exited = $false }",
  ];
}

export interface HostCloseOptions {
  /** Bounded graceful wait after CloseMainWindow (ms). Default 5000. */
  waitMs?: number;
}

export interface HostCloseResult {
  pid: number;
  closedMainWindow: boolean;
  exited: boolean;
  waitMs: number;
}

/**
 * Script body for host_close_roblox (win32): graceful CloseMainWindow +
 * bounded wait (default 5s). Unknown pid -> PROCESS_NOT_FOUND; still alive
 * after the wait -> CLOSE_FAILED structured error. There is deliberately NO
 * Stop-Process/-Force anywhere in this script (close never force-kills;
 * restart(pid,{force:true}) keeps the separate force semantics).
 */
export function buildHostCloseRobloxScript(pid: number, opts: HostCloseOptions = {}): string {
  const targetPid = requireInt(pid, "pid");
  const waitMs = requireInt(opts.waitMs ?? 5000, "waitMs", 100, 120000);
  return [
    `$targetPid = ${targetPid}`,
    `$waitMs = ${waitMs}`,
    "$p = Get-Process -Id $targetPid -ErrorAction SilentlyContinue",
    "if ($null -eq $p) {",
    softFailLines("PROCESS_NOT_FOUND", "Roblox process not found"),
    "}",
    ...gracefulCloseLines(),
    "if (-not $exited) {",
    softFailLines("CLOSE_FAILED", "Process did not exit within the graceful wait window after CloseMainWindow; refusing to force-kill in the close path"),
    "}",
    "[pscustomobject]@{ ok = $true; pid = $targetPid; closedMainWindow = $closed; exited = $exited; waitMs = $waitMs } | ConvertTo-Json -Compress",
  ].join("\n");
}

/**
 * Gracefully close a Roblox client by pid: CloseMainWindow + bounded wait
 * (win32, default 5s). Still alive afterwards -> CLOSE_FAILED; NO force kill
 * in this path (restart() is the only force-capable path, behind {force:true}). Win32-only.
 * Accepts (pid, opts?, hostOptions?) or (pid, hostOptions).
 */
export async function host_close_roblox(
  pid: number,
  optsOrOptions: HostCloseOptions | HostOptions = {},
  maybeOptions?: HostOptions,
): Promise<HostCloseResult> {
  assertWin32Platform((maybeOptions ?? optsOrOptions) as HostOptions, "host_close_roblox");
  const targetPid = requireInt(pid, "pid");
  let closeOpts: HostCloseOptions = {};
  let options: HostOptions = maybeOptions ?? {};
  const o = optsOrOptions as HostCloseOptions & HostOptions;
  if ("exec" in o || "platform" in o || "powershellPath" in o || "timeoutMs" in o) {
    options = maybeOptions ?? (optsOrOptions as HostOptions);
  } else {
    closeOpts = optsOrOptions as HostCloseOptions;
  }
  const waitMs = requireInt(closeOpts.waitMs ?? 5000, "waitMs", 100, 120000);
  const data = await runPowerShell(buildHostCloseRobloxScript(targetPid, { waitMs }), options);
  if (data.exited !== true) {
    throw new HostError("CLOSE_FAILED", "close script did not report exit", data);
  }
  return {
    pid: toInt(data.pid, targetPid),
    closedMainWindow: data.closedMainWindow === true,
    exited: true,
    waitMs: toInt(data.waitMs, waitMs),
  };
}

/** CamelCase alias for host_close_roblox. */
export const closeRoblox = host_close_roblox;

// ---------------------------------------------------------------------------
// restart
// ---------------------------------------------------------------------------

export interface RestartOptions {
  /** Graceful wait for WM_CLOSE exit (ms). Default 8000. */
  waitMs?: number;
  /**
   * Escalate to Stop-Process -Force if graceful close is ignored (hung
   * client only; lossy, no save). Default false: refuse instead.
   */
  force?: boolean;
}

export interface RestartResult {
  pid: number;
  exePath: string;
  closedMainWindow: boolean;
  exited: boolean;
  forceRequested: boolean;
  relaunched: boolean;
}

/** Script body: graceful close, bounded wait, relaunch same discovered exePath. */
export function buildRestartScript(pid: number, opts: RestartOptions = {}): string {
  const targetPid = requireInt(pid, "pid");
  const waitMs = requireInt(opts.waitMs ?? 8000, "waitMs", 100, 120000);
  const force = opts.force === true ? "$true" : "$false";
  return [
    `$targetPid = ${targetPid}`,
    `$waitMs = ${waitMs}`,
    `$force = ${force}`,
    "$p = Get-Process -Id $targetPid -ErrorAction SilentlyContinue",
    "if ($null -eq $p) {",
    softFailLines("PROCESS_NOT_FOUND", "Roblox process not found"),
    "}",
    "$exePath = $null",
    "try { $exePath = $p.Path } catch { $exePath = $null }",
    "if ([string]::IsNullOrWhiteSpace($exePath)) {",
    softFailLines("EXE_PATH_UNKNOWN", "Process executable path is unknown; refusing to restart"),
    "}",
    "if (-not (Test-Path -LiteralPath $exePath -PathType Leaf)) {",
    softFailLines("EXE_PATH_UNKNOWN", "Process executable path does not exist on disk; refusing to restart"),
    "}",
    ...gracefulCloseLines(),
    "if (-not $exited) {",
    "  if ($force) {",
    "    try { Stop-Process -Id $targetPid -Force -ErrorAction Stop } catch { }",
    "    try { $exited = [bool]$p.WaitForExit(3000) } catch { $exited = $false }",
    "    Start-Sleep -Milliseconds 250",
    "  }",
    "  if (-not $exited) {",
    softFailLines("RESTART_FAILED", "Process did not exit within the graceful wait window (WM_CLOSE was ignored); retry with force enabled for a hung client"),
    "  }",
    "}",
    "Start-Process -FilePath $exePath",
    "[pscustomobject]@{ ok = $true; pid = $targetPid; exePath = $exePath; closedMainWindow = $closed; exited = $exited; forceRequested = [bool]$force; relaunched = $true } | ConvertTo-Json -Compress",
  ].join("\n");
}

/**
 * Gracefully close a Roblox client and relaunch the SAME exePath discovered
 * from the running process. Never guesses a version directory: refuses with
 * EXE_PATH_UNKNOWN when the process has no readable Path.
 */
export async function restart(
  pid: number,
  opts: RestartOptions = {},
  options: HostOptions = {},
): Promise<RestartResult> {
  assertWin32Platform(options, "restart");
  const data = await runPowerShell(buildRestartScript(pid, opts), options);
  if (data.relaunched !== true || typeof data.exePath !== "string") {
    throw new HostError("RESTART_FAILED", "Restart script did not report a relaunch", data);
  }
  return {
    pid: toInt(data.pid, pid),
    exePath: data.exePath,
    closedMainWindow: data.closedMainWindow === true,
    exited: data.exited === true,
    forceRequested: data.forceRequested === true,
    relaunched: true,
  };
}

// ---------------------------------------------------------------------------
// launchUri
// ---------------------------------------------------------------------------

export const ALLOWED_URI_SCHEMES = ["roblox://", "roblox-player:"] as const;

/**
 * Validate an opaque Roblox deep-link URI. Only the schemes roblox:// and
 * roblox-player: are accepted; everything else is rejected before any process
 * is spawned. Query format is NOT interpreted here (owned by the web module).
 */
export function validateLaunchUri(uri: unknown): string {
  if (typeof uri !== "string") {
    throw new HostError("UNSUPPORTED_URI", "launchUri requires a string URI");
  }
  if (uri.length === 0 || uri.length > 4096) {
    throw new HostError("UNSUPPORTED_URI", "launchUri URI length is out of range");
  }
  if (/[\u0000-\u001f\u007f]/.test(uri)) {
    throw new HostError("UNSUPPORTED_URI", "launchUri URI must not contain control characters");
  }
  const lower = uri.toLowerCase();
  const scheme = ALLOWED_URI_SCHEMES.find((s) => lower.startsWith(s));
  if (!scheme) {
    throw new HostError(
      "UNSUPPORTED_URI",
      `launchUri only accepts ${ALLOWED_URI_SCHEMES.join(" or ")} URIs; rejected scheme`,
    );
  }
  if (uri.length <= scheme.length) {
    throw new HostError("UNSUPPORTED_URI", "launchUri URI has no target after the scheme");
  }
  return uri;
}

/** Script body: shell-protocol launch via Start-Process (ShellExecute). */
export function buildLaunchUriScript(uri: string): string {
  const safe = validateLaunchUri(uri);
  return [
    `$uri = ${psQuote(safe)}`,
    "Start-Process -FilePath $uri",
    "[pscustomobject]@{ ok = $true; launched = $true; uri = $uri } | ConvertTo-Json -Compress",
  ].join("\n");
}

export interface LaunchResult {
  launched: boolean;
  uri: string;
}

/**
 * Launch a roblox:// or roblox-player: URI through the registered shell
 * handler. The shell returns no reliable child PID: poll listRoblox()
 * afterwards for the new MainWindowHandle.
 */
export async function launchUri(uri: string, options: HostOptions = {}): Promise<LaunchResult> {
  assertWin32Platform(options, "launchUri");
  const safe = validateLaunchUri(uri);
  const data = await runPowerShell(buildLaunchUriScript(safe), options);
  return { launched: data.launched === true, uri: safe };
}

// ---------------------------------------------------------------------------
// SendInput (single human-paced action per call)
// ---------------------------------------------------------------------------

/**
 * C# SendInput layer (C#5-safe for PowerShell 5.1 Add-Type). INPUT structs
 * must be built in C#: assigning union fields from PowerShell mutates a copy
 * and silently produces zeroed events (reproduced in research).
 * Mouse flags: 0xC001 = MOVE(0x0001)|ABSOLUTE(0x8000)|VIRTUALDESK(0x4000);
 * VIRTUALDESK maps normalized 0..65535 over the WHOLE virtual screen so
 * multi-monitor coordinates land correctly. Button flags: left 0x0002/0x0004,
 * right 0x0008/0x0010, middle 0x0020/0x0040.
 */
const HOST_INPUT_CS = [
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class HostInput {",
  " [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }",
  " [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }",
  " [StructLayout(LayoutKind.Sequential)] public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }",
  " [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public HARDWAREINPUT hi; }",
  " [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }",
  " [DllImport(\"user32.dll\", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] p, int cb);",
  " [DllImport(\"user32.dll\")] public static extern int GetSystemMetrics(int n);",
  " [DllImport(\"user32.dll\")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);",
  " [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }",
  " [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();",
  " [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);",
  " [DllImport(\"user32.dll\")] public static extern bool GetWindowRect(IntPtr h, out RECT r);",
  " public static uint PidOf(IntPtr h) { uint p = 0; GetWindowThreadProcessId(h, out p); return p; }",
  " public static int[] RectOf(IntPtr h) { RECT r; if (!GetWindowRect(h, out r)) return new int[0]; return new int[] { r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top }; }",
  " public static void MakeDpiAware() { try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { } }",
  " public static INPUT[] BuildKeyTap(ushort vk) { var a = new INPUT[2]; a[0].type = 1; a[0].u.ki.wVk = vk; a[0].u.ki.dwFlags = 0; a[1].type = 1; a[1].u.ki.wVk = vk; a[1].u.ki.dwFlags = 2; return a; }",
  " public static INPUT[] BuildUnicode(string s) { var a = new INPUT[s.Length]; for (int i = 0; i < s.Length; i++) { a[i].type = 1; a[i].u.ki.wVk = 0; a[i].u.ki.wScan = (ushort)s[i]; a[i].u.ki.dwFlags = 4; } return a; }",
  " public static INPUT[] BuildMouseAbsClick(int nx, int ny, int button) { uint down = 2; uint up = 4; if (button == 1) { down = 8; up = 16; } else if (button == 2) { down = 32; up = 64; } var a = new INPUT[3]; a[0].type = 0; a[0].u.mi.dx = nx; a[0].u.mi.dy = ny; a[0].u.mi.dwFlags = 0xC001; a[1].type = 0; a[1].u.mi.dwFlags = down; a[2].type = 0; a[2].u.mi.dwFlags = up; return a; }",
  "}",
].join("\n");

/** Named keys -> Windows virtual-key codes (games use VK events). */
const NAMED_VK: Record<string, number> = {
  backspace: 0x08,
  tab: 0x09,
  enter: 0x0d,
  return: 0x0d,
  shift: 0x10,
  ctrl: 0x11,
  control: 0x11,
  alt: 0x12,
  pause: 0x13,
  capslock: 0x14,
  esc: 0x1b,
  escape: 0x1b,
  space: 0x20,
  pageup: 0x21,
  pgup: 0x21,
  pagedown: 0x22,
  pgdn: 0x22,
  end: 0x23,
  home: 0x24,
  left: 0x25,
  arrowleft: 0x25,
  up: 0x26,
  arrowup: 0x26,
  right: 0x27,
  arrowright: 0x27,
  down: 0x28,
  arrowdown: 0x28,
  insert: 0x2d,
  ins: 0x2d,
  delete: 0x2e,
  del: 0x2e,
  semicolon: 0xba,
  equals: 0xbb,
  comma: 0xbc,
  minus: 0xbd,
  period: 0xbe,
  slash: 0xbf,
  backtick: 0xc0,
  bracketleft: 0xdb,
  backslash: 0xdc,
  bracketright: 0xdd,
  quote: 0xde,
};

/** Translate a key name or virtual-key number to a VK code. */
export function keyToVk(input: string | number): number {
  if (typeof input === "number") {
    if (!Number.isInteger(input) || input < 1 || input > 254) {
      throw new HostError("INVALID_ARGUMENT", "vk must be an integer in [1, 254]");
    }
    return input;
  }
  if (typeof input !== "string" || input.length === 0) {
    throw new HostError("INVALID_ARGUMENT", "key must be a non-empty string or use vk");
  }
  if (input.length === 1) {
    const ch = input.toUpperCase();
    const code = ch.charCodeAt(0);
    if (code >= 0x41 && code <= 0x5a) return code; // A-Z -> 0x41..0x5A
    if (code >= 0x30 && code <= 0x39) return code; // 0-9 -> 0x30..0x39
  }
  const lower = input.toLowerCase();
  if (NAMED_VK[lower] !== undefined) return NAMED_VK[lower];
  const fn = /^f([1-9]|1[0-2])$/.exec(lower);
  if (fn) return 0x6f + parseInt(fn[1], 10); // F1 -> 0x70
  throw new HostError("INVALID_ARGUMENT", `Unknown key name: ${JSON.stringify(input)}`);
}

/**
 * MB-04: shared PowerShell prelude for sendClick/sendKey/sendType. Resolves the
 * foreground window, its pid/process name and rect plus the virtual-screen
 * origin, then decides whether the foreground window is the intended Roblox
 * target: an explicit hwnd (exact match), an explicit pid (same pid), or - when
 * neither is given - any RobloxPlayerBeta* process. When it is not, the script
 * emits `{ok:false, code:'NOT_FOREGROUND', ...}` and NEVER calls SendInput, so
 * a blind desktop click/keypress can never report success. The diagnostics
 * (foregroundProcess/Pid/Title, windowRect, virtualScreen) are also included
 * in the success JSON so callers can translate screenshot pixels to screen
 * coordinates.
 */
function foregroundGateLines(args: { pid?: number; hwnd?: number }): string[] {
  const wantedPid = args.pid !== undefined ? requireInt(args.pid, "pid", 1) : 0;
  const wantedHwnd = args.hwnd !== undefined ? requireInt(args.hwnd, "hwnd", 1) : 0;
  return [
    "[IntPtr]$fgH = [HostInput]::GetForegroundWindow()",
    "[uint32]$fgPid = [HostInput]::PidOf($fgH)",
    "$fgProc = ''",
    "$fgTitle = ''",
    "$fgInfo = Get-Process -Id ([int]$fgPid) -ErrorAction SilentlyContinue",
    "if ($null -ne $fgInfo) { $fgProc = [string]$fgInfo.ProcessName; $fgTitle = [string]$fgInfo.MainWindowTitle }",
    `[int]$wantedPid = ${wantedPid}`,
    `[long]$wantedHwnd = ${wantedHwnd}`,
    "$targetOk = $false",
    "if ($wantedHwnd -gt 0) { $targetOk = ($fgH.ToInt64() -eq $wantedHwnd) } elseif ($wantedPid -gt 0) { $targetOk = ([int]$fgPid -eq $wantedPid) } else { $targetOk = ($fgProc -like 'RobloxPlayerBeta*') }",
    "$fgRect = [HostInput]::RectOf($fgH)",
    "$fgL = 0; $fgT = 0; $fgW = 0; $fgHt = 0",
    "if ($fgRect.Length -eq 4) { $fgL = $fgRect[0]; $fgT = $fgRect[1]; $fgW = $fgRect[2]; $fgHt = $fgRect[3] }",
    "if (-not $targetOk) {",
    `  [pscustomobject]@{ ok = $false; code = 'NOT_FOREGROUND'; message = "refusing host input: foreground window is '$fgProc' (pid $fgPid, title '$fgTitle'), not the attached Roblox client; focus Roblox first (host_focus_roblox)"; foreground = $false; foregroundProcess = $fgProc; foregroundPid = [int]$fgPid; foregroundTitle = $fgTitle; windowRect = @{ left = $fgL; top = $fgT; width = $fgW; height = $fgHt }; virtualScreen = @{ x = [HostInput]::GetSystemMetrics(76); y = [HostInput]::GetSystemMetrics(77); width = [HostInput]::GetSystemMetrics(78); height = [HostInput]::GetSystemMetrics(79) }; sent = 0; expected = 0 } | ConvertTo-Json -Compress -Depth 4`,
    "  exit 0",
    "}",
  ];
}

/** Shared success-diagnostics fields (foreground identity + rects + virtual screen). */
const FOREGROUND_ECHO_JSON =
  "foreground = $true; foregroundProcess = $fgProc; foregroundPid = [int]$fgPid; foregroundTitle = $fgTitle; " +
  "windowRect = @{ left = $fgL; top = $fgT; width = $fgW; height = $fgHt }; " +
  "virtualScreen = @{ x = $vx; y = $vy; width = $vw; height = $vh }; " +
  "deliveryVerified = $false; deliveryNote = 'SendInput only proves the OS queued the events; whether Roblox processed them is not observable from the host process (verify with an in-process InputBegan listener)'";

export interface SendClickArgs {
  /** Screen pixel X (physical pixels, virtual-screen coordinates). */
  x: number;
  y: number;
  button?: "left" | "right" | "middle";
  /** MB-04: scope the click to a specific Roblox pid (foreground must match). */
  pid?: number;
  /** MB-04: scope the click to an exact window handle (foreground must match). */
  hwnd?: number;
}

/** MB-04: additive screen-geometry diagnostics carried by host input results. */
export interface ForegroundEcho {
  foreground: boolean;
  foregroundProcess: string;
  foregroundPid: number;
  foregroundTitle: string;
  /** Foreground (== target when foreground is true) window rect in virtual-screen pixels. */
  windowRect: { left: number; top: number; width: number; height: number } | null;
  /** Virtual-screen origin and size (GetSystemMetrics 76..79): click (x,y) lives in these coords. */
  virtualScreen: { x: number; y: number; width: number; height: number } | null;
  /** Always false: the host process can queue input but cannot observe game-side delivery. */
  deliveryVerified: false;
  deliveryNote: string;
}

export interface ClickResult extends ForegroundEcho {
  x: number;
  y: number;
  button: "left" | "right" | "middle";
  nx: number;
  ny: number;
  sent: number;
  expected: number;
  settleMs: number;
}

const BUTTON_INDEX: Record<string, number> = { left: 0, right: 1, middle: 2 };

/** Script body: one absolute mouse move+click via SendInput, then settle delay.
 *  MB-04: refuses (NOT_FOREGROUND, zero SendInput calls) unless the foreground
 *  window is the scoped target (hwnd > pid > RobloxPlayerBeta* default). */
export function buildSendClickScript(args: SendClickArgs): string {
  const x = requireInt(args.x, "x", -100000, 100000);
  const y = requireInt(args.y, "y", -100000, 100000);
  const button = args.button ?? "left";
  if (!(button in BUTTON_INDEX)) {
    throw new HostError("INVALID_ARGUMENT", 'button must be "left", "right" or "middle"');
  }
  return [
    addTypeBlock(HOST_INPUT_CS),
    "[HostInput]::MakeDpiAware()",
    `[int]$x = ${x}`,
    `[int]$y = ${y}`,
    "[int]$vx = [HostInput]::GetSystemMetrics(76)",
    "[int]$vy = [HostInput]::GetSystemMetrics(77)",
    "[int]$vw = [HostInput]::GetSystemMetrics(78)",
    "[int]$vh = [HostInput]::GetSystemMetrics(79)",
    "if ($vw -le 1 -or $vh -le 1) {",
    softFailLines("INPUT_OUT_OF_BOUNDS", "Virtual screen metrics are unavailable"),
    "}",
    "[int]$nx = [int][math]::Round((($x - $vx) * 65535.0) / ($vw - 1))",
    "[int]$ny = [int][math]::Round((($y - $vy) * 65535.0) / ($vh - 1))",
    "if ($nx -lt 0 -or $nx -gt 65535 -or $ny -lt 0 -or $ny -gt 65535) {",
    softFailLines("INPUT_OUT_OF_BOUNDS", "Click point is outside the virtual screen"),
    "}",
    ...foregroundGateLines(args),
    `$events = [HostInput]::BuildMouseAbsClick($nx, $ny, ${BUTTON_INDEX[button]})`,
    "$cb = [System.Runtime.InteropServices.Marshal]::SizeOf([type][HostInput+INPUT])",
    "$expected = $events.Length",
    "$sent = [HostInput]::SendInput([uint32]$expected, $events, $cb)",
    "$err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()",
    `Start-Sleep -Milliseconds ${INPUT_SETTLE_MS}`,
    "$okFlag = ($sent -eq $expected)",
    "$code = ''",
    "if (-not $okFlag) { $code = 'INPUT_BLOCKED' }",
    `[pscustomobject]@{ ok = $okFlag; code = $code; sent = [int]$sent; expected = $expected; nx = $nx; ny = $ny; lastError = $err; settleMs = ${INPUT_SETTLE_MS}; x = $x; y = $y; ${FOREGROUND_ECHO_JSON} } | ConvertTo-Json -Compress -Depth 4`,
  ].join("\n");
}

/** Parse the additive MB-04 diagnostics from a host-input JSON reply. */
function parseForegroundEcho(data: Record<string, unknown>): ForegroundEcho {
  const rect = (v: unknown): { left: number; top: number; width: number; height: number } | null => {
    if (v === null || typeof v !== "object") return null;
    const r = v as Record<string, unknown>;
    return {
      left: toInt(r.left, 0),
      top: toInt(r.top, 0),
      width: toInt(r.width, 0),
      height: toInt(r.height, 0),
    };
  };
  const vs = (v: unknown): { x: number; y: number; width: number; height: number } | null => {
    if (v === null || typeof v !== "object") return null;
    const r = v as Record<string, unknown>;
    return { x: toInt(r.x, 0), y: toInt(r.y, 0), width: toInt(r.width, 0), height: toInt(r.height, 0) };
  };
  return {
    foreground: data.foreground === true,
    foregroundProcess: toStringOr(data.foregroundProcess, ""),
    foregroundPid: toInt(data.foregroundPid, 0),
    foregroundTitle: toStringOr(data.foregroundTitle, ""),
    windowRect: rect(data.windowRect),
    virtualScreen: vs(data.virtualScreen),
    deliveryVerified: false,
    deliveryNote:
      typeof data.deliveryNote === "string"
        ? data.deliveryNote
        : "SendInput only proves the OS queued the events; game-side delivery is not observable from the host process",
  };
}

/**
 * ONE left/right/middle click at absolute screen coordinates (x,y). Focus
 * the target window first (SendInput goes to the foreground window's input
 * queue). Waits INPUT_SETTLE_MS before returning. Not a bulk API.
 *
 * MB-04: refuses with NOT_FOREGROUND when the foreground window is not the
 * scoped target (args.hwnd > args.pid > any RobloxPlayerBeta* window), and
 * the result carries foreground/windowRect/virtualScreen echoes so callers can
 * map screenshot pixels onto virtual-screen coordinates. `deliveryVerified` is
 * always false: the host can only prove SendInput queued the events.
 */
export async function sendClick(args: SendClickArgs, options: HostOptions = {}): Promise<ClickResult> {
  assertWin32Platform(options, "sendClick");
  const button = args.button ?? "left";
  const data = await runPowerShell(buildSendClickScript(args), options);
  const sent = toInt(data.sent, 0);
  const expected = toInt(data.expected, 0);
  if (data.ok !== true || sent !== expected || expected <= 0) {
    throw new HostError(
      "INPUT_BLOCKED",
      `SendInput inserted ${sent}/${expected} events (lastError=${toInt(data.lastError, 0)}); the target may be elevated (UIPI) or not focused`,
      data,
    );
  }
  return {
    ...parseForegroundEcho(data),
    x: args.x,
    y: args.y,
    button,
    nx: toInt(data.nx, 0),
    ny: toInt(data.ny, 0),
    sent,
    expected,
    settleMs: toInt(data.settleMs, INPUT_SETTLE_MS),
  };
}

export interface SendKeyArgs {
  /** Named key: "E", "Enter", "Space", "F5", "Shift", ... */
  key?: string;
  /** Raw Windows virtual-key code (1..254); mutually exclusive with key. */
  vk?: number;
  /** MB-04: scope the keypress to a specific Roblox pid (foreground must match). */
  pid?: number;
  /** MB-04: scope the keypress to an exact window handle (foreground must match). */
  hwnd?: number;
}

export interface KeyResult extends ForegroundEcho {
  vk: number;
  sent: number;
  expected: number;
  settleMs: number;
}

/** Script body: one key down+up tap (VK events) via SendInput, then settle delay.
 *  MB-04: same foreground gate as sendClick (refuses with NOT_FOREGROUND). */
export function buildSendKeyScript(vk: number, scope?: { pid?: number; hwnd?: number }): string {
  const code = requireInt(vk, "vk", 1, 254);
  return [
    addTypeBlock(HOST_INPUT_CS),
    "[HostInput]::MakeDpiAware()",
    `$vk = ${code}`,
    "[int]$vx = [HostInput]::GetSystemMetrics(76)",
    "[int]$vy = [HostInput]::GetSystemMetrics(77)",
    "[int]$vw = [HostInput]::GetSystemMetrics(78)",
    "[int]$vh = [HostInput]::GetSystemMetrics(79)",
    ...foregroundGateLines(scope ?? {}),
    "$events = [HostInput]::BuildKeyTap([uint16]$vk)",
    "$cb = [System.Runtime.InteropServices.Marshal]::SizeOf([type][HostInput+INPUT])",
    "$expected = $events.Length",
    "$sent = [HostInput]::SendInput([uint32]$expected, $events, $cb)",
    "$err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()",
    `Start-Sleep -Milliseconds ${INPUT_SETTLE_MS}`,
    "$okFlag = ($sent -eq $expected)",
    "$code = ''",
    "if (-not $okFlag) { $code = 'INPUT_BLOCKED' }",
    `[pscustomobject]@{ ok = $okFlag; code = $code; sent = [int]$sent; expected = $expected; vk = $vk; lastError = $err; settleMs = ${INPUT_SETTLE_MS}; ${FOREGROUND_ECHO_JSON}} | ConvertTo-Json -Compress -Depth 4`,
  ].join("\n");
}

/** ONE key tap ({key} name or {vk} code). Focus the target window first.
 *  MB-04: refuses with NOT_FOREGROUND when Roblox (or args.pid/hwnd) is not
 *  the foreground window. MB-46: `deliveryVerified` is always false and
 *  `deliveryNote` explains that game-side delivery is not observable here. */
export async function sendKey(args: SendKeyArgs, options: HostOptions = {}): Promise<KeyResult> {
  assertWin32Platform(options, "sendKey");
  if (!args || typeof args !== "object") {
    throw new HostError("INVALID_ARGUMENT", "sendKey requires { key } or { vk }");
  }
  const hasKey = args.key !== undefined;
  const hasVk = args.vk !== undefined;
  if (hasKey === hasVk) {
    throw new HostError("INVALID_ARGUMENT", "sendKey requires exactly one of key or vk");
  }
  const vk = hasVk ? keyToVk(requireInt(args.vk, "vk", 1, 254)) : keyToVk(args.key as string);
  const data = await runPowerShell(buildSendKeyScript(vk, { pid: args.pid, hwnd: args.hwnd }), options);
  const sent = toInt(data.sent, 0);
  const expected = toInt(data.expected, 0);
  if (data.ok !== true || sent !== expected || expected <= 0) {
    throw new HostError(
      "INPUT_BLOCKED",
      `SendInput inserted ${sent}/${expected} key events for vk=0x${vk.toString(16)} (lastError=${toInt(data.lastError, 0)}); the target may be elevated (UIPI) or not focused`,
      data,
    );
  }
  return {
    ...parseForegroundEcho(data),
    vk,
    sent,
    expected,
    settleMs: toInt(data.settleMs, INPUT_SETTLE_MS),
  };
}

export interface SendTypeArgs {
  text: string;
  /** MB-04: scope typing to a specific Roblox pid (foreground must match). */
  pid?: number;
  /** MB-04: scope typing to an exact window handle (foreground must match). */
  hwnd?: number;
}

export interface TypeResult extends ForegroundEcho {
  length: number;
  sent: number;
  expected: number;
  settleMs: number;
}

/** Script body: unicode text as one SendInput batch (KEYEVENTF_UNICODE), then settle delay.
 *  MB-04: same foreground gate as sendClick (refuses with NOT_FOREGROUND). */
export function buildSendTypeScript(text: string, scope?: { pid?: number; hwnd?: number }): string {
  if (typeof text !== "string" || text.length === 0) {
    throw new HostError("INVALID_ARGUMENT", "sendType requires non-empty text");
  }
  if (text.length > MAX_TYPE_LENGTH) {
    throw new HostError("INVALID_ARGUMENT", `sendType text exceeds ${MAX_TYPE_LENGTH} characters`);
  }
  // Param-edge audit: control chars other than tab/CR/LF cannot be typed as
  // distinct unicode events (NUL etc. would ride the EncodedCommand verbatim).
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    throw new HostError("INVALID_ARGUMENT", "sendType text must not contain control characters other than tab, CR and LF");
  }
  return [
    addTypeBlock(HOST_INPUT_CS),
    "[HostInput]::MakeDpiAware()",
    `$text = ${psQuote(text)}`,
    "[int]$vx = [HostInput]::GetSystemMetrics(76)",
    "[int]$vy = [HostInput]::GetSystemMetrics(77)",
    "[int]$vw = [HostInput]::GetSystemMetrics(78)",
    "[int]$vh = [HostInput]::GetSystemMetrics(79)",
    ...foregroundGateLines(scope ?? {}),
    "$events = [HostInput]::BuildUnicode($text)",
    "$cb = [System.Runtime.InteropServices.Marshal]::SizeOf([type][HostInput+INPUT])",
    "$expected = $events.Length",
    "$sent = [HostInput]::SendInput([uint32]$expected, $events, $cb)",
    "$err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()",
    `Start-Sleep -Milliseconds ${INPUT_SETTLE_MS}`,
    "$okFlag = ($sent -eq $expected)",
    "$code = ''",
    "if (-not $okFlag) { $code = 'INPUT_BLOCKED' }",
    `[pscustomobject]@{ ok = $okFlag; code = $code; sent = [int]$sent; expected = $expected; length = $expected; lastError = $err; settleMs = ${INPUT_SETTLE_MS}; ${FOREGROUND_ECHO_JSON}} | ConvertTo-Json -Compress -Depth 4`,
  ].join("\n");
}

/**
 * Type text into the focused control as ONE action (unicode events; usable
 * for TextBox entry, not for gameplay keys). Focus the window first.
 */
export async function sendType(args: SendTypeArgs, options: HostOptions = {}): Promise<TypeResult> {
  assertWin32Platform(options, "sendType");
  if (!args || typeof args !== "object") {
    throw new HostError("INVALID_ARGUMENT", "sendType requires { text }");
  }
  const text = args.text;
  const data = await runPowerShell(buildSendTypeScript(text, { pid: args.pid, hwnd: args.hwnd }), options);
  const sent = toInt(data.sent, 0);
  const expected = toInt(data.expected, 0);
  if (data.ok !== true || sent !== expected || expected <= 0) {
    throw new HostError(
      "INPUT_BLOCKED",
      `SendInput inserted ${sent}/${expected} unicode events (lastError=${toInt(data.lastError, 0)}); the target may be elevated (UIPI) or not focused`,
      data,
    );
  }
  return {
    ...parseForegroundEcho(data),
    length: typeof text === "string" ? text.length : expected,
    sent,
    expected,
    settleMs: toInt(data.settleMs, INPUT_SETTLE_MS),
  };
}
