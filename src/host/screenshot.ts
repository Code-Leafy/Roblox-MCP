// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Host window capture: PrintWindow(PW_RENDERFULLCONTENT = 2) -> PNG base64.
 *
 * Flag 2 is MANDATORY for the DirectX-rendered Roblox window: flags 0 and 1
 * return True while producing a blank single-colour image (false success,
 * reproduced live in research/features-host.json). BitBlt from the window DC
 * is used ONLY as a fallback when PrintWindow itself returns false.
 * CopyFromScreen (captureDesktop) captures on-screen pixels including
 * occluders - diagnostic/desktop capture only.
 *
 * Every script is generated with single-quoted-only PowerShell literals and
 * runs through -EncodedCommand (see ./windows.ts). The exec seam is injectable
 * for tests (no PowerShell is spawned by the mocked tests).
 *
 * DWM thumbnail capture — SKIP verdict (research/fix18-research.json dwm{}):
 * DwmRegisterThumbnail needs a top-level destination window owned by the
 * calling process and offers NO pixel readback (thumbnails are a live
 * composited preview; pixels would still need PrintWindow/BitBlt of the
 * destination). Hidden-destination capture is not viable. So there is NO
 * DWM capture path here, not even as a fallback: PrintWindow flag 2 stays
 * primary (CAPTURE_METHOD below) and CopyFromScreen stays desktop-only.
 *
 * Win32-only: non-win32 platforms raise HostError code
 * "unsupported_platform" before any exec (mac/Linux capture was removed).
 */
import {
  HostError,
  INPUT_SETTLE_MS,
  assertWin32Platform,
  focus,
  psQuote,
  runPowerShell,
  listRoblox,
  powerShellArgs,
  defaultExecRunner,
  DEFAULT_MAX_BUFFER,
  type ExecRunner,
  type ExecResult,
  type HostOptions,
} from "./windows.js";

/**
 * Primary window-capture method on win32. Exported so callers/tests can pin
 * the DWM-skip verdict: PrintWindow(PW_RENDERFULLCONTENT=2) is the ONLY
 * primary window capture path (research fix18 dwm: SKIP — no DWM thumbnail
 * capture path is implemented, see module header).
 */
export const CAPTURE_METHOD = "printwindow" as const;

export interface ScreenshotResult {
  mimeType: "image/png";
  /** PNG bytes as base64 (1080p is ~5M chars; pass maxWidth to downscale). */
  dataBase64: string;
  width: number;
  height: number;
  captureMethod: "printwindow" | "bitblt" | "copyfromscreen";
  /** win32 only: window was iconic (minimized) at capture time. */
  iconic?: boolean;
  /**
   * True when the sampled pixel grid had <= 1 unique colour (blank frame).
   * With flag 2 this should be false for a rendered game; a solid-colour
   * loading screen can legitimately trigger it, so the image is still returned.
   */
  blankSuspected: boolean;
  /**
   * MB-44: coordinate-space diagnostics for window captures (win32 only).
   * The PNG covers the whole window rect (title bar included), while clicks and
   * in-game viewport coordinates refer to the client area. Mapping:
   *   screenX = windowRect.left + px * (sourceWidth / width)
   *   screenY = windowRect.top  + py * (sourceHeight / height)
   *   clientX = px - viewportOffset.x   (at original size)
   * windowRect/clientRect/virtualScreen are in physical pixels, virtual-screen
   * coordinates (the space sendClick/sendKey take).
   */
  windowRect?: { left: number; top: number; width: number; height: number };
  /** Client-area rect in screen coords (the Roblox viewport, title bar excluded). */
  clientRect?: { left: number; top: number; width: number; height: number };
  /** Virtual-screen origin/size (GetSystemMetrics 76..79). */
  virtualScreen?: { x: number; y: number; width: number; height: number };
  /** Offset of the client/viewport area inside the full-window screenshot. */
  viewportOffset?: {
    x: number;
    y: number;
    width: number;
    height: number;
    insetTop: number;
    insetRight: number;
    insetBottom: number;
    insetLeft: number;
  };
  /** Pre-downscale capture size (equals width/height when maxWidth did not shrink the image). */
  sourceWidth?: number;
  sourceHeight?: number;
}

export interface CaptureOptions extends HostOptions {
  /** Downscale to at most this width before PNG encoding (0/undefined = none). */
  maxWidth?: number;
}

export interface RobloxCapture extends ScreenshotResult {
  pid: number;
  hwnd: number;
}

const HOST_CAP_CS = [
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class HostCapWin32 {",
  " [DllImport(\"user32.dll\")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);",
  " [DllImport(\"user32.dll\")] public static extern bool GetWindowRect(IntPtr h, out RECT r);",
  " [DllImport(\"user32.dll\")] public static extern IntPtr GetWindowDC(IntPtr h);",
  " [DllImport(\"user32.dll\")] public static extern int ReleaseDC(IntPtr h, IntPtr dc);",
  " [DllImport(\"user32.dll\")] public static extern bool BitBlt(IntPtr dst, int x, int y, int w, int h, IntPtr src, int sx, int sy, uint rop);",
  " [DllImport(\"user32.dll\")] public static extern bool IsWindow(IntPtr h);",
  " [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr h);",
  " [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h, int n);",
  " [DllImport(\"user32.dll\")] public static extern int GetSystemMetrics(int n);",
  " [DllImport(\"user32.dll\")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);",
  " [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }",
  " [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }",
  " [DllImport(\"user32.dll\")] public static extern bool GetClientRect(IntPtr h, out RECT r);",
  " [DllImport(\"user32.dll\")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);",
  " public static void MakeDpiAware() { try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { } }",
  "}",
].join("\n");

function addTypeBlock(cs: string): string {
  return ["Add-Type -TypeDefinition @'", cs, "'@"].join("\n");
}

function softFailLines(code: string, message: string): string {
  return [
    `[pscustomobject]@{ ok = $false; code = ${psQuote(code)}; message = ${psQuote(message)} } | ConvertTo-Json -Compress`,
    "exit 0",
  ].join("\n");
}

function validateMaxWidth(maxWidth: number | undefined): number {
  if (maxWidth === undefined) return 0;
  // Param-edge audit: 0 is documented ("0/undefined = none") — allow it as-is.
  if (!Number.isInteger(maxWidth) || (maxWidth !== 0 && (maxWidth < 32 || maxWidth > 8192))) {
    throw new HostError("INVALID_ARGUMENT", "maxWidth must be 0 (none) or an integer in [32, 8192]");
  }
  return maxWidth;
}

/** Shared tail: blank-frame sampling, optional resize, PNG + base64, JSON output. */
function pngTailLines(methodLiteral: string, maxWidth: number, extraJsonFields = ""): string[] {
  return [
    "# Blank-frame guard: sample a 16x16 grid; PrintWindow=True alone proves nothing.",
    "$colors = @{}",
    "$stepX = [math]::Max(1, [int]($w / 16))",
    "$stepY = [math]::Max(1, [int]($h / 16))",
    "for ($sx = 0; $sx -lt $w; $sx += $stepX) {",
    "  for ($sy = 0; $sy -lt $h; $sy += $stepY) {",
    "    $colors[$bmp.GetPixel($sx, $sy).ToArgb()] = $true",
    "  }",
    "}",
    "$unique = $colors.Count",
    "$blank = ($unique -le 1)",
    `$maxWidth = ${maxWidth}`,
    "if ($maxWidth -gt 0 -and $w -gt $maxWidth) {",
    "  $nh = [int][math]::Round($h * ($maxWidth / [double]$w))",
    "  if ($nh -lt 1) { $nh = 1 }",
    "  $resized = New-Object System.Drawing.Bitmap($maxWidth, $nh)",
    "  $g2 = [System.Drawing.Graphics]::FromImage($resized)",
    "  $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic",
    "  $g2.DrawImage($bmp, 0, 0, $maxWidth, $nh)",
    "  $g2.Dispose()",
    "  $bmp.Dispose()",
    "  $bmp = $resized",
    "  $w = $maxWidth",
    "  $h = $nh",
    "}",
    "$ms = New-Object System.IO.MemoryStream",
    "$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)",
    "$bytes = $ms.ToArray()",
    "$ms.Dispose()",
    "$bmp.Dispose()",
    "$b64 = [Convert]::ToBase64String($bytes)",
    `[pscustomobject]@{ ok = $true; captureMethod = ${methodLiteral}; width = $w; height = $h; blankSuspected = $blank; uniqueSamples = $unique; pngBytes = $bytes.Length; ${extraJsonFields}pngBase64 = $b64 } | ConvertTo-Json -Compress -Depth 4`,
  ];
}

/**
 * Script body for capturing one window: PrintWindow with flag 2
 * (PW_RENDERFULLCONTENT); BitBlt fallback ONLY if PrintWindow returns false.
 */
export function buildCaptureWindowScript(hwnd: number, options: CaptureOptions = {}): string {
  if (!Number.isInteger(hwnd) || hwnd <= 0) {
    throw new HostError("INVALID_ARGUMENT", "hwnd must be a positive integer");
  }
  const maxWidth = validateMaxWidth(options.maxWidth);
  const lines: string[] = [
    "Add-Type -AssemblyName System.Drawing",
    addTypeBlock(HOST_CAP_CS),
    "[HostCapWin32]::MakeDpiAware()",
    `$hwnd = [IntPtr](${hwnd})`,
    "if (-not [HostCapWin32]::IsWindow($hwnd)) {",
    softFailLines("CAPTURE_FAILED", "Target window handle is not a valid window"),
    "}",
    "# Minimized-window handling: PrintWindow(2) renders occluded windows, but a",
    "# minimized window can still land as a black frame. Track iconic state; the",
    "# restore below (SW_RESTORE=9) runs ONLY when IsIconic is true, and",
    "# captureWindow() retries ONCE (restore+recapture) when the first frame is",
    "# blank AND the window was iconic. Bounded: no loop.",
    "$wasIconic = [bool][HostCapWin32]::IsIconic($hwnd)",
    "if ($wasIconic) { [void][HostCapWin32]::ShowWindow($hwnd, 9); Start-Sleep -Milliseconds 200 }",
    "$r = New-Object HostCapWin32+RECT",
    "if (-not [HostCapWin32]::GetWindowRect($hwnd, [ref]$r)) {",
    softFailLines("CAPTURE_FAILED", "GetWindowRect failed for target window"),
    "}",
    "$w = $r.Right - $r.Left",
    "$h = $r.Bottom - $r.Top",
    "if ($w -le 0 -or $h -le 0) {",
    softFailLines("CAPTURE_FAILED", "Target window has an empty rectangle"),
    "}",
    "# MB-44: the PNG is the whole window (title bar included); report the",
    "# client/viewport rect and virtual-screen origin so screenshot pixels can",
    "# be mapped onto click/world coordinates.",
    "$srcW = $w",
    "$srcH = $h",
    "$cr = New-Object HostCapWin32+RECT",
    "$cpt = New-Object HostCapWin32+POINT",
    "$cpt.X = 0; $cpt.Y = 0",
    "$clientOk = [HostCapWin32]::GetClientRect($hwnd, [ref]$cr)",
    "$originOk = [HostCapWin32]::ClientToScreen($hwnd, [ref]$cpt)",
    "$cw = 0; $ch = 0; $cx = 0; $cy = 0",
    "if ($clientOk -and $originOk) { $cw = $cr.Right - $cr.Left; $ch = $cr.Bottom - $cr.Top; $cx = $cpt.X; $cy = $cpt.Y }",
    "$hasClient = ($cw -gt 0 -and $ch -gt 0)",
    "$vsX = [HostCapWin32]::GetSystemMetrics(76)",
    "$vsY = [HostCapWin32]::GetSystemMetrics(77)",
    "$vsW = [HostCapWin32]::GetSystemMetrics(78)",
    "$vsH = [HostCapWin32]::GetSystemMetrics(79)",
    "$bmp = New-Object System.Drawing.Bitmap($w, $h)",
    "$g = [System.Drawing.Graphics]::FromImage($bmp)",
    "$hdc = $g.GetHdc()",
    "# PW_RENDERFULLCONTENT = 2 (mandatory for DirectX windows; flags 0/1 return blank false-success)",
    "$ok = [HostCapWin32]::PrintWindow($hwnd, $hdc, [uint32]2)",
    "$g.ReleaseHdc($hdc)",
    "$method = 'printwindow'",
    "if (-not $ok) {",
    "  # BitBlt fallback ONLY when PrintWindow returns false",
    "  $hdcSrc = [HostCapWin32]::GetWindowDC($hwnd)",
    "  if ($hdcSrc -eq [IntPtr]::Zero) { $g.Dispose(); $bmp.Dispose();",
    softFailLines("CAPTURE_FAILED", "PrintWindow returned false and GetWindowDC failed for the fallback"),
    "  }",
    "  $hdc2 = $g.GetHdc()",
    "  $ok2 = [HostCapWin32]::BitBlt($hdc2, 0, 0, $w, $h, $hdcSrc, 0, 0, 0x00CC0020)",
    "  $g.ReleaseHdc($hdc2)",
    "  [void][HostCapWin32]::ReleaseDC($hwnd, $hdcSrc)",
    "  if (-not $ok2) { $g.Dispose(); $bmp.Dispose();",
    softFailLines("CAPTURE_FAILED", "PrintWindow returned false and the BitBlt fallback also failed"),
    "  }",
    "  $method = 'bitblt'",
    "}",
    "$g.Dispose()",
    ...pngTailLines(
      "$method",
      maxWidth,
      "iconic = $wasIconic; sourceWidth = $srcW; sourceHeight = $srcH; " +
        "windowRect = @{ left = $r.Left; top = $r.Top; width = $srcW; height = $srcH }; " +
        "clientRect = @{ left = $cx; top = $cy; width = $cw; height = $ch }; clientRectOk = $hasClient; " +
        "virtualScreen = @{ x = $vsX; y = $vsY; width = $vsW; height = $vsH }; ",
    ),
  ];
  return lines.join("\n");
}

/** Script body for capturing the whole virtual desktop (CopyFromScreen). */
export function buildCaptureDesktopScript(options: CaptureOptions = {}): string {
  const maxWidth = validateMaxWidth(options.maxWidth);
  const lines: string[] = [
    "Add-Type -AssemblyName System.Drawing",
    addTypeBlock(HOST_CAP_CS),
    "[HostCapWin32]::MakeDpiAware()",
    "$vx = [HostCapWin32]::GetSystemMetrics(76)",
    "$vy = [HostCapWin32]::GetSystemMetrics(77)",
    "$w = [HostCapWin32]::GetSystemMetrics(78)",
    "$h = [HostCapWin32]::GetSystemMetrics(79)",
    "if ($w -le 0 -or $h -le 0) {",
    softFailLines("CAPTURE_FAILED", "Virtual screen metrics are unavailable"),
    "}",
    "$bmp = New-Object System.Drawing.Bitmap($w, $h)",
    "$g = [System.Drawing.Graphics]::FromImage($bmp)",
    "$g.CopyFromScreen($vx, $vy, 0, 0, $bmp.Size)",
    "$g.Dispose()",
    ...pngTailLines("'copyfromscreen'", maxWidth),
  ];
  return lines.join("\n");
}

/**
 * Pure parser for the capture script JSON output. Validates the PNG base64
 * payload (non-empty, base64 alphabet) and positive dimensions.
 */
export function parseScreenshotResult(data: Record<string, unknown>): ScreenshotResult {
  if (!data || typeof data !== "object") {
    throw new HostError("PS_BAD_OUTPUT", "screenshot result must be an object");
  }
  if (data.ok !== true) {
    const code = typeof data.code === "string" ? data.code : "CAPTURE_FAILED";
    throw new HostError(
      code === "CAPTURE_FAILED" ? "CAPTURE_FAILED" : "PS_BAD_OUTPUT",
      typeof data.message === "string" ? data.message : "capture failed",
      data,
    );
  }
  const b64 = typeof data.pngBase64 === "string" ? data.pngBase64 : "";
  if (b64.length === 0 || !/^[A-Za-z0-9+/]+=*$/.test(b64)) {
    throw new HostError("PS_BAD_OUTPUT", "screenshot result has missing or invalid pngBase64");
  }
  const width = typeof data.width === "number" ? Math.trunc(data.width) : 0;
  const height = typeof data.height === "number" ? Math.trunc(data.height) : 0;
  if (width <= 0 || height <= 0) {
    throw new HostError("PS_BAD_OUTPUT", "screenshot result has invalid width/height");
  }
  const method = data.captureMethod;
  if (method !== "printwindow" && method !== "bitblt" && method !== "copyfromscreen") {
    throw new HostError("PS_BAD_OUTPUT", `unknown captureMethod: ${String(method)}`);
  }
  const num = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null;
  const rectOf = (v: unknown): { left: number; top: number; width: number; height: number } | null => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
    const o = v as Record<string, unknown>;
    const left = num(o.left);
    const top = num(o.top);
    const width = num(o.width);
    const height = num(o.height);
    if (left === null || top === null || width === null || height === null) return null;
    if (width <= 0 || height <= 0) return null;
    return { left, top, width, height };
  };
  const vsOf = (v: unknown): { x: number; y: number; width: number; height: number } | null => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
    const o = v as Record<string, unknown>;
    const x = num(o.x);
    const y = num(o.y);
    const width = num(o.width);
    const height = num(o.height);
    if (x === null || y === null || width === null || height === null) return null;
    return { x, y, width, height };
  };
  const windowRect = data.clientRectOk === false ? null : rectOf(data.windowRect);
  const clientRect = data.clientRectOk === false ? null : rectOf(data.clientRect);
  const virtualScreen = vsOf(data.virtualScreen);
  const sourceWidth = num(data.sourceWidth);
  const sourceHeight = num(data.sourceHeight);
  let viewportOffset: ScreenshotResult["viewportOffset"];
  if (windowRect !== null && clientRect !== null) {
    const x = clientRect.left - windowRect.left;
    const y = clientRect.top - windowRect.top;
    viewportOffset = {
      x,
      y,
      width: clientRect.width,
      height: clientRect.height,
      insetTop: y,
      insetLeft: x,
      insetRight: Math.max(0, windowRect.width - x - clientRect.width),
      insetBottom: Math.max(0, windowRect.height - y - clientRect.height),
    };
  }
  return {
    mimeType: "image/png",
    dataBase64: b64,
    width,
    height,
    captureMethod: method,
    ...(typeof data.iconic === "boolean" ? { iconic: data.iconic } : {}),
    blankSuspected: data.blankSuspected === true,
    ...(windowRect !== null ? { windowRect } : {}),
    ...(clientRect !== null ? { clientRect } : {}),
    ...(virtualScreen !== null ? { virtualScreen } : {}),
    ...(viewportOffset !== undefined ? { viewportOffset } : {}),
    ...(sourceWidth !== null && sourceWidth > 0 ? { sourceWidth } : {}),
    ...(sourceHeight !== null && sourceHeight > 0 ? { sourceHeight } : {}),
  };
}

/**
 * Capture one window as PNG (win32: PrintWindow flag 2; BitBlt only if
 * PrintWindow returns false). Works while occluded. Iconic windows are
 * restored before capture; if the landed frame is still blank AND the window
 * was iconic, restore once more (focus path, SW_RESTORE) and retry ONCE. Win32-only.
 */
export async function captureWindow(hwnd: number, options: CaptureOptions = {}): Promise<ScreenshotResult> {
  assertWin32Platform(options, "captureWindow");
  const data = await runPowerShell(buildCaptureWindowScript(hwnd, options), options);
  const parsed = parseScreenshotResult(data);
  if (parsed.blankSuspected === true && data.iconic === true) {
    // Minimized black-frame landed despite the pre-capture restore: restore
    // via the focus helper (ShowWindow SW_RESTORE behind an IsIconic check)
    // and retry exactly once. Bounded — no loop.
    await focus({ hwnd }, options);
    const retryData = await runPowerShell(buildCaptureWindowScript(hwnd, options), options);
    return parseScreenshotResult(retryData);
  }
  return parsed;
}

/** Capture every RobloxPlayerBeta* window that has a game window. */
export async function captureAllRoblox(options: CaptureOptions = {}): Promise<RobloxCapture[]> {
  assertWin32Platform(options, "captureAllRoblox");
  const clients = await listRoblox(options);
  const out: RobloxCapture[] = [];
  for (const client of clients) {
    if (!client.hwnd) continue;
    const shot = await captureWindow(client.hwnd, options);
    out.push({ ...shot, pid: client.pid, hwnd: client.hwnd });
  }
  return out;
}

/**
 * Capture the whole virtual desktop (CopyFromScreen). Includes occluding
 * windows and is DPI/physical-pixel based - diagnostic use only.
 */
export async function captureDesktop(options: CaptureOptions = {}): Promise<ScreenshotResult> {
  assertWin32Platform(options, "captureDesktop");
  const data = await runPowerShell(buildCaptureDesktopScript(options), options);
  return parseScreenshotResult(data);
}

// Re-exported so callers of the screenshot module can reference the shared
// settle constant without a second import (documentation convenience only).
export { INPUT_SETTLE_MS };

// ---------------------------------------------------------------------------
// Capped video capture (bounded PrintWindow frame loop, win32 only)
// ---------------------------------------------------------------------------

/**
 * Hard limits for video capture. Every limit is a hard cap: the caller may
 * ask for more, but the generated PowerShell script is clamped here before it
 * is ever encoded, so the loop is bounded by frame count, elapsed time and a
 * total-byte budget (no unbounded streaming).
 */
export const VIDEO_DEFAULTS = {
  durationMs: 2000,
  maxDurationMs: 10000,
  minDurationMs: 100,
  fps: 5,
  maxFps: 10,
  maxFrames: 20,
  maxFramesCap: 50,
  maxTotalBytes: 20 * 1024 * 1024,
  timeoutSlackMs: 5000,
} as const;

export interface VideoCaptureResult {
  frames: {
    dataBase64: string;
    mimeType: "image/png";
    width: number;
    height: number;
    capturedAtMs: number;
  }[];
  frameCount: number;
  fps: number;
  durationMs: number;
  /** True when a frame-count or total-byte cap stopped capture early. */
  truncated: boolean;
  method: "printwindow";
}

export interface VideoCaptureOptions extends HostOptions {
  /** Target window handle (number or decimal string). Takes priority over pid. */
  hwnd?: number | string;
  /** Resolve the game window via Get-Process MainWindowHandle inside the script. */
  pid?: number;
  /** Requested capture length; default 2000, hard cap 10000. */
  durationMs?: number;
  /** Requested frame rate; default 5, hard cap 10. */
  fps?: number;
  /** Requested frame limit; default 20, hard cap 50. */
  maxFrames?: number;
  /** Optional downscale width (same validation as captureWindow). */
  maxWidth?: number;
}

export interface VideoCaptureDeps {
  /** Injectable exec seam (tests pass a mock; no PowerShell is spawned). */
  execRunner?: ExecRunner;
}

type VideoTarget = { kind: "hwnd"; value: number } | { kind: "pid"; value: number };

interface VideoParams {
  target: VideoTarget;
  intervalMs: number;
  maxFrames: number;
  durationMs: number;
  fps: number;
  maxWidth: number;
  maxTotalBytes: number;
  timeoutMs: number;
}

/** Clamp an integer to [min, max], falling back to default for invalid input. */
function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** Validate target + clamp every cap BEFORE the script is generated/encoded. */
function resolveVideoParams(opts: VideoCaptureOptions): VideoParams {
  let target: VideoTarget;
  const rawHwnd = opts.hwnd;
  if (rawHwnd !== undefined) {
    const hwnd = typeof rawHwnd === "string" ? Number(rawHwnd) : rawHwnd;
    if (!Number.isInteger(hwnd) || hwnd <= 0) {
      throw new HostError("INVALID_ARGUMENT", "hwnd must be a positive integer");
    }
    target = { kind: "hwnd", value: hwnd };
  } else if (opts.pid !== undefined) {
    const pid = opts.pid;
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new HostError("INVALID_ARGUMENT", "pid must be a positive integer");
    }
    target = { kind: "pid", value: pid };
  } else {
    throw new HostError("INVALID_ARGUMENT", "captureVideo requires hwnd or pid");
  }
  const durationMs = clampInt(
    opts.durationMs,
    VIDEO_DEFAULTS.durationMs,
    VIDEO_DEFAULTS.minDurationMs,
    VIDEO_DEFAULTS.maxDurationMs,
  );
  const fps = clampInt(opts.fps, VIDEO_DEFAULTS.fps, 1, VIDEO_DEFAULTS.maxFps);
  const maxFrames = clampInt(opts.maxFrames, VIDEO_DEFAULTS.maxFrames, 1, VIDEO_DEFAULTS.maxFramesCap);
  const maxWidth = validateMaxWidth(opts.maxWidth);
  return {
    target,
    intervalMs: Math.max(1, Math.round(1000 / fps)),
    maxFrames,
    durationMs,
    fps,
    maxWidth,
    maxTotalBytes: VIDEO_DEFAULTS.maxTotalBytes,
    timeoutMs: durationMs + VIDEO_DEFAULTS.timeoutSlackMs,
  };
}

/**
 * Script body for one bounded PrintWindow frame loop. Reuses the same C#
 * interop block, Add-Type wrapper and soft-fail shape as captureWindow. Each
 * frame is written as one NDJSON line and a final `meta` line carries the
 * bounded parameters + truncated flag; a byte cap stops the loop early.
 */
function buildCaptureVideoScriptFromParams(p: VideoParams): string {
  const lines: string[] = [
    "Add-Type -AssemblyName System.Drawing",
    addTypeBlock(HOST_CAP_CS),
    "[HostCapWin32]::MakeDpiAware()",
  ];
  if (p.target.kind === "hwnd") {
    lines.push(
      `$hwnd = [IntPtr](${p.target.value})`,
      "if (-not [HostCapWin32]::IsWindow($hwnd)) {",
      softFailLines("CAPTURE_FAILED", "Target window handle is not a valid window"),
      "}",
    );
  } else {
    lines.push(
      `$targetPid = ${p.target.value}`,
      "$proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue",
      "if ($null -eq $proc -or $proc.MainWindowHandle -eq 0) {",
      softFailLines("PROCESS_NOT_FOUND", "Roblox process not found or it has no main window yet"),
      "}",
      "$hwnd = [IntPtr]($proc.MainWindowHandle)",
    );
  }
  lines.push(
    "$r = New-Object HostCapWin32+RECT",
    "if (-not [HostCapWin32]::GetWindowRect($hwnd, [ref]$r)) {",
    softFailLines("CAPTURE_FAILED", "GetWindowRect failed for target window"),
    "}",
    "$w = $r.Right - $r.Left",
    "$h = $r.Bottom - $r.Top",
    "if ($w -le 0 -or $h -le 0) {",
    softFailLines("CAPTURE_FAILED", "Target window has an empty rectangle"),
    "}",
    `$intervalMs = ${p.intervalMs}`,
    `$maxFrames = ${p.maxFrames}`,
    `$durationMs = ${p.durationMs}`,
    `$fps = ${p.fps}`,
    `$maxWidth = ${p.maxWidth}`,
    `$maxTotalBytes = ${p.maxTotalBytes}`,
    "$stopAt = (Get-Date).AddMilliseconds($durationMs)",
    "$totalBytes = 0",
    "$truncated = $false",
    "$emitted = 0",
    "for ($i = 0; $i -lt $maxFrames; $i++) {",
    "  if ((Get-Date) -ge $stopAt) { break }",
    "  $bmp = New-Object System.Drawing.Bitmap($w, $h)",
    "  $g = [System.Drawing.Graphics]::FromImage($bmp)",
    "  $hdc = $g.GetHdc()",
    "  # PW_RENDERFULLCONTENT = 2 (mandatory for DirectX windows; flags 0/1 return blank false-success)",
    "  $ok = [HostCapWin32]::PrintWindow($hwnd, $hdc, [uint32]2)",
    "  $g.ReleaseHdc($hdc)",
    "  $g.Dispose()",
    "  if (-not $ok) { $bmp.Dispose(); continue }",
    "  if ($maxWidth -gt 0 -and $w -gt $maxWidth) {",
    "    $nh = [int][math]::Round($h * ($maxWidth / [double]$w))",
    "    if ($nh -lt 1) { $nh = 1 }",
    "    $resized = New-Object System.Drawing.Bitmap($maxWidth, $nh)",
    "    $g2 = [System.Drawing.Graphics]::FromImage($resized)",
    "    $g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic",
    "    $g2.DrawImage($bmp, 0, 0, $maxWidth, $nh)",
    "    $g2.Dispose()",
    "    $bmp.Dispose()",
    "    $bmp = $resized",
    "    $w = $maxWidth",
    "    $h = $nh",
    "  }",
    "  $ms = New-Object System.IO.MemoryStream",
    "  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)",
    "  $bytes = $ms.ToArray()",
    "  $ms.Dispose()",
    "  $bmp.Dispose()",
    "  $b64 = [Convert]::ToBase64String($bytes)",
    "  $totalBytes += $bytes.Length",
    "  $line = [pscustomobject]@{ type = 'frame'; capturedAtMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); width = $w; height = $h; pngBase64 = $b64 } | ConvertTo-Json -Compress",
    "  [Console]::Out.WriteLine($line)",
    "  $emitted++",
    "  if ($totalBytes -ge $maxTotalBytes) { $truncated = $true; break }",
    "  Start-Sleep -Milliseconds $intervalMs",
    "}",
    "if ($emitted -ge $maxFrames -and (Get-Date) -lt $stopAt) { $truncated = $true }",
    "$meta = [pscustomobject]@{ type = 'meta'; ok = $true; frameCount = $emitted; fps = $fps; durationMs = $durationMs; truncated = [bool]$truncated; method = 'printwindow' } | ConvertTo-Json -Compress",
    "[Console]::Out.WriteLine($meta)",
  );
  return lines.join("\n");
}

/** Export the builder for static tests (same clamps as captureVideo). */
export function buildCaptureVideoScript(opts: VideoCaptureOptions): string {
  return buildCaptureVideoScriptFromParams(resolveVideoParams(opts));
}

/**
 * Parse the NDJSON stdout of the video script: frame lines -> base64 frames,
 * the final meta line -> frameCount/fps/durationMs/truncated. Soft failures
 * (ok=false) and malformed lines map to HostError, never to silent data loss.
 */
export function parseVideoOutput(stdout: string, params: VideoParams): VideoCaptureResult {
  const text = String(stdout ?? "").replace(/^\uFEFF/, "");
  const lines = text
    .split(/\r?\n/)
    .map((line: string) => line.trim())
    .filter((line: string) => line.length > 0);
  if (lines.length === 0) {
    throw new HostError("PS_BAD_OUTPUT", "PowerShell produced no video output lines");
  }
  const frames: VideoCaptureResult["frames"] = [];
  let meta: Record<string, unknown> | null = null;
  for (const line of lines) {
    let obj: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("not an object");
      }
      obj = parsed as Record<string, unknown>;
    } catch {
      throw new HostError("PS_BAD_OUTPUT", `video output line was not valid JSON: ${line.slice(0, 200)}`);
    }
    if (obj.ok === false) {
      const code = typeof obj.code === "string" ? obj.code : "CAPTURE_FAILED";
      const stable = code === "CAPTURE_FAILED" || code === "PROCESS_NOT_FOUND" ? code : "PS_BAD_OUTPUT";
      throw new HostError(stable, typeof obj.message === "string" ? obj.message : "capture failed", obj);
    }
    if (obj.type === "frame") {
      const b64 = typeof obj.pngBase64 === "string" ? obj.pngBase64 : "";
      if (b64.length === 0 || !/^[A-Za-z0-9+/]+=*$/.test(b64)) {
        throw new HostError("PS_BAD_OUTPUT", "video frame has missing or invalid pngBase64");
      }
      const width = typeof obj.width === "number" ? Math.trunc(obj.width) : 0;
      const height = typeof obj.height === "number" ? Math.trunc(obj.height) : 0;
      if (width <= 0 || height <= 0) {
        throw new HostError("PS_BAD_OUTPUT", "video frame has invalid width/height");
      }
      const ts = typeof obj.capturedAtMs === "number" && Number.isFinite(obj.capturedAtMs)
        ? Math.trunc(obj.capturedAtMs)
        : 0;
      frames.push({ dataBase64: b64, mimeType: "image/png", width, height, capturedAtMs: ts });
    } else if (obj.type === "meta") {
      meta = obj;
    }
  }
  if (!meta) {
    throw new HostError("PS_BAD_OUTPUT", "video output missing meta line");
  }
  if (typeof meta.method === "string" && meta.method !== "printwindow") {
    throw new HostError("PS_BAD_OUTPUT", `unknown video capture method: ${meta.method}`);
  }
  return {
    frames,
    frameCount: typeof meta.frameCount === "number" ? Math.trunc(meta.frameCount) : frames.length,
    fps: typeof meta.fps === "number" ? Math.trunc(meta.fps) : params.fps,
    durationMs: typeof meta.durationMs === "number" ? Math.trunc(meta.durationMs) : params.durationMs,
    truncated: meta.truncated === true,
    method: "printwindow",
  };
}

/**
 * Capture a bounded series of PrintWindow frames as PNG base64 (win32 only).
 * One encoded PowerShell invocation loops PrintWindow(flag 2) with a
 * Start-Sleep interval, emitting one NDJSON line per frame plus a meta line.
 * duration/fps/maxFrames are clamped before encoding; the loop is also bounded
 * by elapsed time and a 20MB total-byte budget. The exec runner times out at
 * durationMs + 5s; no DWM or desktop-capture path is used.
 */
export async function captureVideo(
  opts: VideoCaptureOptions = {},
  deps: VideoCaptureDeps = {},
): Promise<VideoCaptureResult> {
  assertWin32Platform(opts, "captureVideo");
  const params = resolveVideoParams(opts);
  const script = buildCaptureVideoScriptFromParams(params);
  const exec = deps.execRunner ?? opts.exec ?? defaultExecRunner;
  const ps = opts.powershellPath ?? "powershell.exe";
  const args = powerShellArgs(script);
  let res: ExecResult;
  try {
    res = await exec(ps, args, { timeoutMs: params.timeoutMs, maxBuffer: DEFAULT_MAX_BUFFER });
  } catch (err) {
    if (err instanceof HostError) throw err;
    throw new HostError("PS_UNAVAILABLE", `failed to run PowerShell: ${String(err)}`, err);
  }
  if (res.exitCode === 124) {
    throw new HostError("PS_TIMEOUT", `PowerShell timed out after ${params.timeoutMs}ms`, res);
  }
  if (res.exitCode !== 0 && res.exitCode !== null) {
    const detail = (res.stderr || res.stdout || "").trim().slice(0, 2000);
    throw new HostError(
      "PS_NONZERO_EXIT",
      `PowerShell exited with code ${res.exitCode}${detail ? `: ${detail}` : ""}`,
      res,
    );
  }
  return parseVideoOutput(res.stdout, params);
}
