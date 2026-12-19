// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Standalone HTTP proxy handler core for tier-B `request` / `http_request`
 * (and its `syn.request` alias) polyfills.
 *
 * Research basis:
 *   - research/unc-proof.json tier B `request`/`syn.request`: Roblox
 *     HttpService is server-only and domain/method restricted, so a
 *     client-side polyfill cannot issue arbitrary requests; the host bridge
 *     proxies HTTP instead.
 *   - research/executor-api.json `request`: sUNC shape
 *     `request({Url,Method,Headers,Body}) ->
 *      {Success,Body,StatusCode,StatusMessage,Headers}`, yielding until
 *     complete. Its note says Success semantics vary across executors
 *     (transport-completion vs 2xx) and callers should branch on StatusCode.
 *
 * Error model (chosen deliberately):
 *   - Validation failures BEFORE any fetch throw a typed {@link ProxyError}
 *     carrying a stable `code`. Callers (the future bridge route) can map
 *     those to an HTTP 400-style response without string matching.
 *   - A fetch that completes — including HTTP error statuses such as 404 or
 *     500 — returns a {@link ProxyResponse}; it never throws for HTTP status.
 *   - Transport failures (fetch throws, timeout abort, oversized response)
 *     also return a ProxyResponse with `StatusCode: 0`, `Success: false`,
 *     empty Body/Headers, and an additive `error` string. Nothing is thrown
 *     across the fetch boundary.
 *
 * Success semantics (chosen): `Success = res.ok`, i.e. HTTP 200-299 only.
 * A completed 404 therefore has `Success: false` but a real Body/StatusCode.
 * This is the fetch-native reading; executors that treat Success as
 * "transport completed" differ, so Lua callers should branch on StatusCode
 * when it matters (per executor-api.json).
 *
 * Credential policy: this proxy exists for PUBLIC game APIs. `Cookie`,
 * `Set-Cookie`, `.ROBLOSECURITY`, `Authorization`, and
 * `Proxy-Authorization` headers are rejected outright (case-insensitive) so
 * a compromised/odd client script can never make the host leak Roblox or
 * other credentials through the bridge.
 *
 * SSRF guard (v1, literal only): literal localhost names (`localhost`,
 * `*.localhost`, `*.local`, `broadcasthost`), trailing-dot forms, and literal
 * private/loopback/link-local/reserved/benchmark/documentation/multicast IPs
 * (IPv4 and IPv6, including IPv4-mapped IPv6) are rejected unless
 * `allowPrivateHosts` is set. NOTE: this is a LITERAL check only — a public
 * hostname that resolves (via DNS) to a private address, or DNS rebinding
 * between check and connect, is NOT stopped in v1. The `allowedHosts`
 * allowlist is the stronger control when the caller knows its endpoints;
 * both checks must pass (an allowlist entry for a private host still needs
 * `allowPrivateHosts`). Redirects are NOT followed (`redirect: "manual"`):
 * a 302 to a private host would otherwise bypass the literal guard; the
 * 3xx + Location is returned to the caller instead.
 *
 * This module is pure/standalone: no bridge wiring, no network at import.
 * The future bridge route calls {@link handleProxyRequest} with the real
 * `fetch` (or an injected one in tests; tests use zero network).
 */

export interface ProxyRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface ProxyResponse {
  StatusCode: number;
  /** Same value as StatusCode (numeric status); kept for sUNC-shape parity. */
  Status: number;
  Body: string;
  Headers: Record<string, string>;
  /** `res.ok` semantics: true only for HTTP 200-299. See module doc. */
  Success: boolean;
  /** Additive, present only on transport/timeout/oversize failures. */
  error?: string;
}

export interface ProxyOptions {
  fetchFn?: typeof fetch;
  /** Default 15000. Must be a finite number > 0. */
  timeoutMs?: number;
  /** Request-body byte cap (pre-flight). Default 1_000_000. */
  maxBodyBytes?: number;
  /** Response-body byte cap (content-length + streaming). Default 2_000_000. */
  maxResponseBytes?: number;
  /** null (default) = any public host. Otherwise hosts must match an entry:
   *  exact hostname ("api.example.com"), wildcard ("*.example.com",
   *  subdomains only, not the apex), or "*" (any host). Case/trailing-dot
   *  insensitive; entries may be bare hostnames (scheme/port tolerated). */
  allowedHosts?: string[] | null;
  /** Default false: reject private/loopback/link-local literal hosts. */
  allowPrivateHosts?: boolean;
}

/** Typed validation failure thrown BEFORE fetch. `code` is stable/machine-readable. */
export class ProxyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ProxyError";
    this.code = code;
  }
}

const ALLOWED_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
]);

const FORBIDDEN_HEADERS: ReadonlySet<string> = new Set([
  "cookie",
  "set-cookie",
  ".roblosecurity",
  "authorization",
  "proxy-authorization",
]);

const MAX_HEADERS = 32;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BODY_BYTES = 1_000_000;
const DEFAULT_MAX_RESPONSE_BYTES = 2_000_000;

function fail(code: string, message: string): never {
  throw new ProxyError(code, message);
}

function isFinitePositive(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

/** Strip brackets (URL hostname may keep them for IPv6) and trailing dot; lowercase. */
function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

/** Parse an IPv4 dotted quad (post-URL-normalization). Returns octets or null. */
function parseIpv4(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function isPrivateIpv4(o: number[]): boolean {
  const [a, b] = o;
  if (a === 0) return true; // 0.0.0.0/8 "this host"
  if (a === 10) return true; // private
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 192 && b === 0 && o[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && o[2] === 2) return true; // TEST-NET-1
  if (a === 198 && b === 51 && o[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && o[2] === 113) return true; // TEST-NET-3
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking 198.18/15
  if (a >= 224) return true; // multicast + reserved incl. 255.255.255.255
  return false;
}

/**
 * Expand an IPv6 literal to 8 16-bit groups, or null if not IPv6.
 * Handles `::` compression and a trailing embedded IPv4 (`::ffff:127.0.0.1`).
 */
function parseIpv6(host: string): number[] | null {
  if (!host.includes(":")) return null;
  let h = host;
  // Embedded IPv4 tail -> two groups.
  const v4tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(h);
  let v4groups: number[] = [];
  if (v4tail) {
    const v4 = parseIpv4(v4tail[1]);
    if (!v4) return null;
    v4groups = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    h = h.slice(0, h.length - v4tail[1].length);
    // Drop the single separator colon before the v4 tail, then append the
    // two hex groups: "::ffff:127.0.0.1" -> "::ffff:7f00:1",
    // "::127.0.0.1" -> "::7f00:1" (only one colon stripped, "::" survives).
    if (h.endsWith(":")) h = h.slice(0, -1);
    h = h + ":" + v4groups.map((g) => g.toString(16)).join(":");
  }
  const halves = h.split("::");
  if (halves.length > 2) return null;
  const parseSide = (s: string): number[] | null => {
    if (s === "") return [];
    const out: number[] = [];
    for (const p of s.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
      out.push(parseInt(p, 16));
    }
    return out;
  };
  const left = parseSide(halves[0]);
  if (left === null) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseSide(halves[1]);
  if (right === null) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null; // "::" must compress at least one group
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateIpv6(g: number[]): boolean {
  if (g.every((x) => x === 0)) return true; // :: unspecified
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1 loopback
  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
  const mapped =
    (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) ||
    (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0);
  if (mapped) {
    return isPrivateIpv4([(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff]);
  }
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  return false;
}

function isPrivateHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  if (host === "") return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.endsWith(".local")) return true;
  if (host === "broadcasthost") return true;
  const v4 = parseIpv4(host);
  if (v4) return isPrivateIpv4(v4);
  const v6 = parseIpv6(host);
  if (v6) return isPrivateIpv6(v6);
  return false;
}

function normalizeAllowedEntry(entry: string): string {
  let e = entry.trim().toLowerCase();
  if (e.includes("://")) {
    try {
      e = new URL(e).hostname.toLowerCase();
    } catch {
      fail("invalid_allowed_host", `invalid allowedHosts entry: ${entry}`);
    }
  } else if (!e.includes(":") && e.includes("/")) {
    e = e.split("/")[0] ?? e;
  }
  // Strip a port from "host:port" (but not IPv6 literals / ":*" wildcards).
  if (!e.startsWith("[") && !e.includes("::")) {
    const idx = e.lastIndexOf(":");
    if (idx > 0) e = e.slice(0, idx);
  }
  return normalizeHost(e);
}

function hostAllowed(hostname: string, allowedHosts: string[]): boolean {
  const host = normalizeHost(hostname);
  for (const raw of allowedHosts) {
    const entry = normalizeAllowedEntry(raw);
    if (entry === "*") return true;
    if (entry.startsWith("*.")) {
      const suffix = entry.slice(1); // ".example.com"
      if (host.length > suffix.length && host.endsWith(suffix)) return true;
    } else if (entry === host) {
      return true;
    }
  }
  return false;
}

function validateHeaders(headers: Record<string, string> | undefined): void {
  if (headers === undefined) return;
  if (headers === null || typeof headers !== "object" || Array.isArray(headers)) {
    fail("invalid_headers", "headers must be a string->string object");
  }
  const names = Object.keys(headers);
  if (names.length > MAX_HEADERS) {
    fail("too_many_headers", `at most ${MAX_HEADERS} headers allowed, got ${names.length}`);
  }
  for (const name of names) {
    if (!HEADER_NAME_RE.test(name)) {
      fail("invalid_header_name", `invalid header name: ${JSON.stringify(name)}`);
    }
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
      fail("forbidden_header", `header ${name} is not forwarded by the proxy (no credential forwarding)`);
    }
    const value: unknown = headers[name];
    if (typeof value !== "string") {
      fail("invalid_header_value", `header ${name} value must be a string`);
    }
    if (/[\r\n\0]/.test(value)) {
      fail("invalid_header_value", `header ${name} value contains CR/LF/NUL`);
    }
  }
}

function flattenHeaders(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (k: string, v: string): void => {
    const key = k.toLowerCase();
    out[key] = out[key] === undefined ? v : `${out[key]}, ${v}`;
  };
  if (!headers || typeof headers !== "object") return out;
  const h = headers as {
    entries?: () => Iterable<[string, string]>;
    forEach?: (cb: (value: string, key: string) => void) => void;
  };
  if (typeof h.entries === "function") {
    try {
      for (const [k, v] of h.entries()) add(String(k), String(v));
      return out;
    } catch {
      /* fall through to plain-object handling */
    }
  }
  if (typeof h.forEach === "function") {
    h.forEach((v, k) => add(String(k), String(v)));
    return out;
  }
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (Array.isArray(v)) {
      for (const item of v) add(k, String(item));
    } else if (typeof v === "string" || typeof v === "number") {
      add(k, String(v));
    }
  }
  return out;
}

function headerValue(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== "object") return null;
  const h = headers as { get?: (n: string) => string | null };
  if (typeof h.get === "function") {
    try {
      return h.get(name);
    } catch {
      return null;
    }
  }
  const flat = flattenHeaders(headers);
  return flat[name.toLowerCase()] ?? null;
}

function transportFailure(error: string): ProxyResponse {
  return { StatusCode: 0, Status: 0, Body: "", Headers: {}, Success: false, error };
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

function isAbortError(err: unknown): boolean {
  if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) return true;
  return /aborted|timeout/i.test(describeError(err));
}

interface SignalBundle {
  signal: AbortSignal;
  abort: () => void;
  dispose: () => void;
}

/** Timeout via AbortSignal.timeout (per spec), combinable with a manual abort
 *  used for the response-cap path. Falls back to AbortController+timer. */
function makeSignal(timeoutMs: number): SignalBundle {
  const controller = new AbortController();
  const timeoutSignal: AbortSignal | undefined =
    typeof AbortSignal !== "undefined" && typeof (AbortSignal as { timeout?: unknown }).timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  const anyFn = (AbortSignal as { any?: unknown }).any;
  let signal: AbortSignal;
  if (timeoutSignal && typeof anyFn === "function") {
    signal = (anyFn as (s: AbortSignal[]) => AbortSignal)([timeoutSignal, controller.signal]);
  } else {
    // No AbortSignal.any: controller+timer (below) so bundle.abort() works.
    // (Using the bare timeout signal here would make manual abort a no-op.)
    signal = controller.signal;
  }
  // Always arm a ref'd abort timer (cleared in dispose): AbortSignal.timeout
  // timers are unref'd in Node, so without this an awaited request whose only
  // pending handle is the timeout would let the event loop drain early.
  // Double-abort with timeoutSignal is harmless (abort is idempotent).
  const timer: ReturnType<typeof setTimeout> = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal,
    abort: () => controller.abort(),
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Read a response body under the byte cap. Returns the decoded text, or null
 * when the cap was exceeded. Prefers the streaming reader (so a lying/absent
 * content-length cannot smuggle an unbounded body); falls back to text()
 * for minimal fetch doubles without a readable stream.
 */
async function readBodyCapped(
  res: Response,
  maxResponseBytes: number,
  bundle: SignalBundle,
): Promise<string | null> {
  const body: unknown = (res as { body?: unknown }).body;
  const readerFactory =
    body && typeof body === "object"
      ? (body as { getReader?: unknown }).getReader
      : undefined;
  if (typeof readerFactory === "function") {
    const reader = (readerFactory as (this: unknown) => {
      read: () => Promise<{ done: boolean; value?: Uint8Array }>;
      cancel: (reason?: unknown) => Promise<void>;
    }).call(body);
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      if (bundle.signal.aborted) {
        await reader.cancel().catch(() => undefined);
        throw new Error("timeout: aborted while reading response body");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.length > 0) {
        total += value.length;
        if (total > maxResponseBytes) {
          bundle.abort();
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(value);
      }
    }
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      merged.set(c, off);
      off += c.length;
    }
    return decoder.decode(merged);
  }
  if (typeof (res as { text?: unknown }).text === "function") {
    const text = await res.text();
    if (typeof text === "string") {
      if (encoder.encode(text).length > maxResponseBytes) return null;
      return text;
    }
    return "";
  }
  if (typeof body === "string") {
    if (encoder.encode(body).length > maxResponseBytes) return null;
    return body;
  }
  return "";
}

/**
 * Validate `req`, proxy it via `opts.fetchFn` (default global fetch), and
 * normalize the result to the sUNC-shaped {@link ProxyResponse}.
 * See module doc for the throw-vs-return error model.
 */
export async function handleProxyRequest(
  req: ProxyRequest,
  opts?: ProxyOptions,
): Promise<ProxyResponse> {
  const fetchFn: typeof fetch = opts?.fetchFn ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBodyBytes = opts?.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxResponseBytes = opts?.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const allowedHosts = opts?.allowedHosts ?? null;
  const allowPrivateHosts = opts?.allowPrivateHosts ?? false;

  // --- option validation ---
  if (!isFinitePositive(timeoutMs)) fail("invalid_timeout", "timeoutMs must be a finite number > 0");
  if (!isFinitePositive(maxBodyBytes)) fail("invalid_cap", "maxBodyBytes must be a finite number > 0");
  if (!isFinitePositive(maxResponseBytes)) fail("invalid_cap", "maxResponseBytes must be a finite number > 0");
  if (allowedHosts !== null && !Array.isArray(allowedHosts)) {
    fail("invalid_allowed_host", "allowedHosts must be an array or null");
  }

  // --- request validation (throws ProxyError, before any fetch) ---
  if (!req || typeof req !== "object") fail("invalid_request", "request must be an object");
  if (typeof req.method !== "string" || req.method.trim() === "") {
    fail("invalid_method", "method must be a non-empty string");
  }
  const method = req.method.trim().toUpperCase();
  if (!ALLOWED_METHODS.has(method)) {
    fail("invalid_method", `method not allowed: ${JSON.stringify(req.method)} (allowed: GET POST PUT PATCH DELETE HEAD)`);
  }
  if (typeof req.url !== "string" || req.url.trim() === "") {
    fail("invalid_url", "url must be a non-empty string");
  }
  let parsed: URL;
  try {
    parsed = new URL(req.url);
  } catch {
    fail("invalid_url", `unparseable url: ${JSON.stringify(req.url)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail("invalid_url_scheme", `only http/https URLs are allowed, got ${parsed.protocol}`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    fail("url_credentials", "URLs with embedded credentials (user:pass@) are rejected");
  }
  const hostname = normalizeHost(parsed.hostname);
  if (hostname === "") fail("invalid_url", "url has no hostname");
  if (allowedHosts !== null && !hostAllowed(parsed.hostname, allowedHosts)) {
    fail("host_not_allowed", `host not in allowedHosts: ${hostname}`);
  }
  if (!allowPrivateHosts && isPrivateHost(parsed.hostname)) {
    fail("private_host", `private/loopback/link-local hosts are rejected: ${hostname} (set allowPrivateHosts to override)`);
  }
  validateHeaders(req.headers);
  if (req.body !== undefined && typeof req.body !== "string") {
    fail("invalid_body", "body must be a string");
  }
  const bodyBytes = req.body === undefined ? 0 : encoder.encode(req.body).length;
  if (bodyBytes > maxBodyBytes) {
    fail("body_too_large", `request body is ${bodyBytes} bytes, cap is ${maxBodyBytes}`);
  }
  if ((method === "GET" || method === "HEAD") && bodyBytes > 0) {
    fail("invalid_body_for_method", `${method} requests must not carry a body`);
  }

  // --- fetch (transport failures return a structured ProxyResponse) ---
  // Fragments are never sent by real fetch; strip explicitly so injected
  // fetch implementations cannot observe/leak them either.
  parsed.hash = "";
  const bundle = makeSignal(timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetchFn(parsed.toString(), {
        method,
        headers: req.headers ?? {},
        ...(bodyBytes > 0 ? { body: req.body as string } : {}),
        signal: bundle.signal,
        // Never auto-follow: a public URL could 302 to 127.0.0.1 / link-local
        // metadata endpoints, bypassing the literal private-host guard above.
        // Callers receive the 3xx + Location header and may re-request.
        redirect: "manual",
      });
    } catch (err) {
      const timedOut = bundle.signal.aborted || isAbortError(err);
      return transportFailure(timedOut ? `timeout after ${timeoutMs}ms: ${describeError(err)}` : describeError(err));
    }
    if (!res || typeof res !== "object" || typeof res.status !== "number") {
      return transportFailure("fetch returned an invalid response (no numeric status)");
    }

    const headers = flattenHeaders(res.headers);
    const contentLength = headerValue(res.headers, "content-length");
    if (contentLength !== null && /^\d+$/.test(contentLength.trim())) {
      if (Number(contentLength) > maxResponseBytes) {
        bundle.abort();
        // Best effort: release the underlying body instead of draining it.
        const b = (res as { body?: { cancel?: unknown } }).body;
        if (b && typeof b.cancel === "function") {
          await (b.cancel as (r?: unknown) => Promise<void>)().catch(() => undefined);
        }
        return transportFailure(
          `response_too_large: content-length ${contentLength} exceeds cap ${maxResponseBytes}`,
        );
      }
    }

    let text: string | null;
    try {
      text = await readBodyCapped(res, maxResponseBytes, bundle);
    } catch (err) {
      const timedOut = bundle.signal.aborted || isAbortError(err);
      return transportFailure(timedOut ? `timeout after ${timeoutMs}ms: ${describeError(err)}` : describeError(err));
    }
    if (text === null) {
      return transportFailure(`response_too_large: response body exceeds cap ${maxResponseBytes} bytes`);
    }

    const status = res.status;
    const ok = typeof res.ok === "boolean" ? res.ok : status >= 200 && status < 300;
    return { StatusCode: status, Status: status, Body: text, Headers: headers, Success: ok };
  } finally {
    bundle.dispose();
  }
}
