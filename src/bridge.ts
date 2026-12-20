// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Loopback bridge between the MCP server and the in-game Luau loader.
 * Binds 127.0.0.1 only. Every route requires the per-session token except
 * GET /loader.lua — the loopback bootstrap that substitutes token + port
 * into the served loader copy. Wire protocol v14 is versioned in lockstep
 * with roblox/loader.lua: bump both sides together. Contract and endpoint
 * table: docs/reference.md ("Bridge endpoints"). Entry point: src/server.ts.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { inspect } from "node:util";
import { psQuote, powerShellArgs } from "./host/windows.js";
import { handleProxyRequest, ProxyError } from "./host/proxy.js";
import { VirtualFS, VfsError } from "./host/vfs.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, MessageExtraInfo } from "@modelcontextprotocol/sdk/types.js";

/** Primary MCP server attachable to the bridge /mcp endpoint (see Bridge.setMcpServer). */
export type BridgeMcpServer = McpServer;

export interface BridgeJob {
  id: string;
  kind: string;
  payload: unknown;
  timeoutMs: number;
}

export interface JobResult {
  id?: string;
  ok: boolean;
  value?: unknown;
  error?: string;
  logs?: unknown;
}

/** Shape produced by the loader's `scan` job and by later capability modules. */
export interface CapabilityReport {
  executor?: string;
  scannedAt: string;
  /** canonical-or-actual name -> typeof (e.g. "function"). "nil" entries count as absent. */
  present: Record<string, string>;
  missing: string[];
  raw?: unknown;
}

export interface BridgeLog {
  level: string;
  message: string;
  at: string;
}

export type ClientErrorCode = "unknown_client" | "client_ambiguous" | "client_offline" | "alias_in_use" | "invalid_alias";

/** JSON-safe snapshot of the bridge's in-memory monotonic counters (see Bridge.metrics). */
export interface BridgeMetrics {
  startedAt: number;
  uptimeMs: number;
  jobs: { submitted: number; completed: number; failed: number; timedOut: number };
  polls: number;
  delivery: { viaPoll: number };
  bytes: { inApprox: number; outApprox: number };
  sessions: number;
}

/**
 * One client session entry, matching the pinned statusClients.entry contract
 *. Shared by clientStatus.clients and listClients.
 */
export interface ClientEntry {
  clientKey: string;
  baseClientKey: string;
  executor: string | null;
  executorVersion: string | null;
  pid: number | null;
  state: "connected" | "offline";
  ready: boolean;
  connected: boolean;
  active: boolean;
  selected: boolean;
  firstSeenAt: string;
  lastSeenAt: string;
  lastPollAt: string | null;
  pendingJobs: number;
  queuedJobs: number;
  capabilitiesScannedAt: string | null;
  // Attachment/heartbeat detail is additive-conditional (same pattern as
  // protocolVersion/alias): present only once the loader has polled /poll,
  // so the pinned statusClients.entry key set is unchanged for
  // log/capabilities-only sessions. The aggregate lives on ClientStatus.attachment.
  /** connected AND the loader has polled /poll at least once (the job channel is live). */
  attached?: boolean;
  /** Last inbound client activity of any kind (poll/log/capabilities/result) — the heartbeat. */
  heartbeatAt?: string;
  /** Milliseconds since heartbeatAt at snapshot time. */
  heartbeatAgeMs?: number;
  /** /poll requests seen from this session (monotonic per session). */
  pollCount?: number;
  /** Inbound activities of any kind seen from this session (monotonic per session). */
  heartbeatCount?: number;
  game: { placeId: string | null; jobId: string | null; name: string | null } | null;
  /** Last inbound X-Roblox-Mcp-Protocol value (present only when the client ever sent the header). */
  protocolVersion?: string;
  /** Present (true) only when the client reported a protocol version different from BRIDGE_PROTOCOL_VERSION. */
  protocolStale?: boolean;
  /** Human alias set via Bridge.setClientAlias; present only when set (in-memory only, not persisted). */
  alias?: string;
}

export interface ClientStatus {
  connected: boolean;
  /** Top-level mirror of attachment.attached — always boolean (false when no session), never absent. */
  attached: boolean;
  clientKey: string | null;
  lastSeenAt: string | null;
  pendingJobs: number;
  queuedJobs: number;
  logCount: number;
  capabilitiesScannedAt: string | null;
  executor: string | null;
  port: number;
  /** Bridge wire protocol version (BRIDGE_PROTOCOL_VERSION) — always present so session-start health is self-describing. */
  protocolVersion: string;
  /** Explicit attachment/heartbeat summary across all sessions (see BridgeAttachment). */
  attachment: BridgeAttachment;
  /** Per-client session registry snapshot (pinned statusClients.entry shape). */
  clients: ClientEntry[];
  /** Additive in-memory monotonic counters snapshot (Bridge.metrics). */
  metrics: BridgeMetrics;
}

/** Explicit attachment/heartbeat state, usable at session start (bridge health / executor_tools_status). */
export interface BridgeAttachment {
  /** True when at least one client is attached (connected and has polled /poll). */
  attached: boolean;
  protocolVersion: string;
  /** Sessions seen within offlineAfterMs. */
  connectedClients: number;
  /** Connected sessions whose loader has polled /poll at least once. */
  attachedClients: number;
  /** Most recent heartbeat across sessions, or null when no session was ever seen. */
  heartbeatAt: string | null;
  /** Milliseconds since the most recent heartbeat, or null when never seen. */
  heartbeatAgeMs: number | null;
}

export interface WaitForClientOptions {
  /** Max wait in ms (default 30_000; 0 = immediate snapshot check). */
  timeoutMs?: number;
  /** Only resolve for this client (exact key, alias, or unique raw executor name). */
  clientKey?: string;
  /** Require a completed capability scan (entry.ready) in addition to connected. */
  requireReady?: boolean;
  /** Require the loader to be actively polling /poll (entry.attached). */
  requireAttached?: boolean;
  /** Wake-up re-check interval in ms (default 100; attachment events wake waiters sooner). */
  pollIntervalMs?: number;
  /** AbortSignal: resolves promptly with aborted:true instead of rejecting. */
  signal?: AbortSignal;
}

export interface WaitForClientResult {
  connected: boolean;
  /** True when the deadline passed with no satisfying client. */
  timedOut: boolean;
  aborted: boolean;
  /** True when the bridge was stopped while waiting. */
  closed: boolean;
  waitedMs: number;
  /** The satisfying client entry, or null on timeout/abort/close. */
  client: ClientEntry | null;
  status: ClientStatus;
}

export interface SubmitJobOptions {
  /** Target a specific client session key (exact key, or raw executor name when it resolves to exactly one client). */
  clientKey?: string;
  timeoutMs?: number;
}

/**
 * Additive bridge lifecycle hook event (probe triggers / dynamic tools).
 * `client-connected` fires once per NEW session; `capabilities` fires on
 * every successful POST /capabilities ingest. `raw` (capabilities events
 * only) is the un-normalized request body, so fields dropped by
 * normalizeCapabilityReport (e.g. top-level `probes`) remain reachable.
 */
export interface BridgeClientEvent {
  type: "client-connected" | "capabilities";
  clientKey: string;
  executor?: string | null;
  scanVersion?: string;
  capabilities?: CapabilityReport | null;
  raw?: unknown;
}

export type BridgeClientEventHandler = (evt: BridgeClientEvent) => void;

export interface ClipboardExecResult { stdout: string; stderr: string; exitCode: number | null }
export interface ClipboardExecOptions { timeoutMs: number; maxBuffer?: number; input?: string }
/** Injectable clipboard exec seam (mirrors proxyFetchFn injection); receives stdin via options.input. */
export type ClipboardExecFn = (file: string, args: string[], options: ClipboardExecOptions) => Promise<ClipboardExecResult>;

export const CLIPBOARD_MAX_BYTES = 256 * 1024;

/**
 * Bridge wire-protocol version (string). Sent as X-Roblox-Mcp-Protocol on
 * /poll (200 job + 204) and /log responses; read back from the same request
 * header on /poll, /log and /capabilities. A present-but-different inbound
 * value only marks the session protocolStale (warn-once) - requests are
 * never rejected for a protocol mismatch.
 */
export const BRIDGE_PROTOCOL_VERSION = "14";
export const PROTOCOL_HEADER = "x-roblox-mcp-protocol";
export const LOADER_VERSION_HEADER = "X-Roblox-Mcp-Loader-Version";
export const SERVER_VERSION_HEADER = "X-Roblox-Mcp-Server-Version";

/** Anchor for the loader-release version line in roblox/loader.lua (single source; never duplicated here). */
export const LOADER_VERSION_ANCHOR_RE = /local LOADER_VERSION\s*=\s*"(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)"\s*--\s*ROBLOX_MCP_LOADER_VERSION/;

/** Parse the anchored loader version from loader.lua text; first match wins, absent/malformed -> null. */
export function parseLoaderVersion(text: string): string | null {
  if (typeof text !== "string") return null;
  const m = LOADER_VERSION_ANCHOR_RE.exec(text);
  return m ? m[1]! : null;
}

const SERVER_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const CLIENT_KEY_HEADER = "x-roblox-mcp-client-key";
/** Contract-frozen auth header name (never rename). */
export const TOKEN_HEADER = "x-roblox-mcp-token";
/** Placeholder in the on-disk roblox/loader.lua, substituted only in the copy served by GET /loader.lua. */
export const TOKEN_PLACEHOLDER = "__ROBLOX_MCP_BRIDGE_TOKEN__";

/** Additive handshake features (protocol stays "14"; see docs/protocol-changelog.md). */
export const BRIDGE_FEATURES: readonly string[] = [
  "per-session-token",
  "host-origin-validation",
  "loopback-loader-token-distribution",
  "takeover-identity-proof",
  "client-offline-rejection",
  "loader-reconnect-backoff",
  "additive-handshake",
  "loader-version-announce",
];

/** Additive handshake changelog (no protocol bump). */
export const PROTOCOL_CHANGELOG: readonly { version: string; changes: string[] }[] = [
  {
    version: "14",
    changes: [
      "per-session bridge token: ROBLOX_MCP_TOKEN env override, else a random token generated per bridge process and persisted to .roblox-mcp/bridge-token; timing-safe x-roblox-mcp-token check on every route (GET /loader.lua is the loopback non-browser bootstrap exception)",
      "Host/Origin validation before auth: Host must be 127.0.0.1:<port> or localhost:<port>, any Origin header or Sec-Fetch-Site cross-site/same-site is rejected with 403 browser_origin_rejected, non-loopback remote addresses are rejected",
      "GET /loader.lua substitutes __ROBLOX_MCP_BRIDGE_TOKEN__ in the served copy only; the raw file on disk keeps the placeholder and a pasted raw loader fails closed with a 401 re-fetch hint",
      "single-instance takeover proves lock-holder identity (pid + lockfile nonce / token hash) before terminating the holder; unauthenticated or web-originated duplicates exit cleanly",
      "pending jobs are rejected with client_offline when their session is TTL-pruned or offline; loader poll loop uses capped exponential backoff with jitter, re-POSTs /capabilities on reconnect, and logs a re-fetch-loader hint once on 401",
      "additive handshake: /health, /capabilities and protocol headers gain authMode, features[] and changelog[] (NO protocol bump; still \"14\")",
      "loader version announce: protocol headers gain X-Roblox-Mcp-Loader-Version (parsed from the roblox/loader.lua anchor at serve time) and X-Roblox-Mcp-Server-Version (package.json version read at runtime); additive only, protocol stays \"14\", missing/malformed sources omit the header",
    ],
  },
];

/** Timing-safe token comparison (hashes both sides so lengths never leak/throw). */
export function timingSafeTokenEqual(a: string, b: string): boolean {
  try {
    const da = createHash("sha256").update(String(a)).digest();
    const db = createHash("sha256").update(String(b)).digest();
    return timingSafeEqual(da, db);
  } catch {
    return false;
  }
}

/** sha256 hex of a token (safe to expose in lockfile/health for identity matching). */
export function tokenHashOf(token: string): string {
  return createHash("sha256").update(String(token)).digest("hex");
}

/** Random per-process bridge token (64 hex chars, safe inside a Luau string literal). */
export function generateBridgeToken(): string {
  return randomBytes(32).toString("hex");
}

const defaultClipboardExec: ClipboardExecFn = (file, args, options) => new Promise<ClipboardExecResult>((resolveP, rejectP) => {
  const child = spawn(file, args, { windowsHide: true });
  let stdout = ""; let stderr = ""; let settled = false;
  const maxBuffer = options.maxBuffer ?? 64 * 1024 * 1024;
  const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, options.timeoutMs);
  child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); if (stdout.length > maxBuffer) { try { child.kill(); } catch { /* ignore */ } } });
  child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
  child.on("error", (e: Error & { code?: string }) => { if (!settled) { settled = true; clearTimeout(timer); rejectP(e); } });
  child.on("close", (code) => { if (!settled) { settled = true; clearTimeout(timer); resolveP({ stdout, stderr, exitCode: code }); } });
  if (options.input !== undefined) child.stdin.write(options.input);
  child.stdin.end();
});

export interface BridgeOptions {
  /** Sessions idle longer than this are pruned lazily on poll/submit/status (default 120_000 ms). */
  sessionTtlMs?: number;
  /** A session counts as connected until this long after its last activity (default 60_000 ms). */
  offlineAfterMs?: number;
  /** Optional lifecycle hook; see BridgeClientEvent. Exceptions are swallowed. */
  onClientEvent?: BridgeClientEventHandler;
  /** Additive test injection for POST /proxy/http (defaults to global fetch). */
  proxyFetchFn?: typeof fetch;
  /** Additive test override for the /fs/* sandbox root (else ROBLOX_MCP_VFS_DIR, else <cwd>/.roblox-mcp/vfs). */
  vfsDir?: string;
  /** Additive test injection for /clipboard host exec (defaults to spawn-based execFile equivalent). */
  clipboardExecFn?: ClipboardExecFn;
  /** Additive platform override for /clipboard (else process.platform). */
  platform?: string;
  /** Additive explicit token override (wins over ROBLOX_MCP_TOKEN; else a per-process token is generated). */
  token?: string;
  /** Additive state dir for the persisted generated token file (else the anchored state dir). */
  tokenDir?: string;
  /** Alias for tokenDir. */
  stateDir?: string;
  /** Additive alias for Bridge.setMcpServer(server): attach the primary McpServer to POST /mcp. */
  mcpServer?: McpServer | null;
}

/** Per-client settled entry returned by submitJobMulti (one per connected client at fan-out time). */
export interface MultiJobResult {
  key: string;
  /** true when the job settled with result.ok === true; false on job error, timeout, or dispatch rejection. */
  ok: boolean;
  result?: JobResult;
  error?: string;
  code?: string;
}

/** True when an error is a listen EADDRINUSE (another process holds the port). */
export function isAddressInUse(err: unknown): boolean {
  return !!err && typeof err === "object" && (err as { code?: unknown }).code === "EADDRINUSE";
}

/**
 * Pure duplicate-instance decision: exit cleanly only when a /health probe
 * answered ok:true with the expected port (i.e. it really is a roblox-mcp
 * bridge, not some unrelated process that grabbed the port).
 */
export function shouldExitAsDuplicate(health: unknown, expectedPort: number): boolean {
  if (!health || typeof health !== "object" || Array.isArray(health)) return false;
  const rec = health as Record<string, unknown>;
  return rec["ok"] === true && rec["port"] === expectedPort;
}

/**
 * Probe http://127.0.0.1:<port>/health with a short timeout. Returns the
 * parsed JSON body, or null on any failure (non-OK status, timeout, bad JSON).
 * `fetchFn` is injectable for tests. Health probe is authoritative for
 * single-instance detection; the lockfile is only advisory.
 */
export async function probeExistingInstance(
  port: number,
  opts?: { timeoutMs?: number; fetchFn?: typeof fetch; token?: string; tokenDir?: string; headers?: Record<string, string> },
): Promise<unknown | null> {
  const timeoutMs = typeof opts?.timeoutMs === "number" && opts.timeoutMs > 0 ? opts.timeoutMs : 800;
  const fetchFn = opts?.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return null;
  const controller = new AbortController();
  const timer = setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, timeoutMs);
  if (typeof (timer as { unref?: unknown }).unref === "function") (timer as { unref: () => void }).unref();
  // Authenticate with the env token or the persisted per-session token file
  // (NOT a freshly generated, not-yet-persisted in-memory token of a duplicate
  // spawn, which the holder would rightly reject). This authenticated probe is
  // what lets a legitimate same-machine duplicate prove lock-holder identity
  // before any takeover kill; an unauthenticated probe simply returns null.
  const headers: Record<string, string> = { ...(opts?.headers ?? {}) };
  if (!headers[TOKEN_HEADER]) {
    const tok = opts?.token ?? process.env.ROBLOX_MCP_TOKEN ?? readBridgeTokenFile(opts?.tokenDir);
    if (tok) headers[TOKEN_HEADER] = tok;
  }
  try {
    const res = await fetchFn(`http://127.0.0.1:${port}/health`, { signal: controller.signal, headers });
    if (!res || (res as { ok?: unknown }).ok !== true) return null;
    return await (res as Response).json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export interface ServerLockInfo {
  pid: number;
  port: number;
  startedAt: string;
  /** Random per-holder nonce; takeover requires the probed health to echo it. */
  nonce?: string;
  /** sha256 of the holder's bridge token; takeover requires a health match. */
  tokenHash?: string;
}

/**
 * Install-anchored state dir (<project>/.roblox-mcp), independent of the
 * process cwd. Sessions spawned from other directories must find the same
 * lockfile/state as the holder — cwd-relative paths silently broke
 * cross-session takeover (lock unreadable -> duplicate clean-exit).
 */
export function anchoredStateDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", ".roblox-mcp");
}

export function serverLockPath(dir: string = anchoredStateDir()): string {
  return join(dir, "server.lock");
}

/** Persisted per-session token file (<state dir>/bridge-token). */
export function bridgeTokenPath(dir: string = anchoredStateDir()): string {
  return join(dir, "bridge-token");
}

/** Read the persisted per-session token (trimmed), or null. Never throws. */
export function readBridgeTokenFile(dir: string = anchoredStateDir()): string | null {
  try {
    const raw = readFileSync(bridgeTokenPath(dir), "utf8").trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}
export const readBridgeToken = readBridgeTokenFile;

/** Persist a generated token to <dir>/bridge-token. Returns the path or null. Never throws. */
export function writeBridgeTokenFile(token: string, dir: string = anchoredStateDir()): string | null {
  try {
    mkdirSync(dir, { recursive: true });
    const p = bridgeTokenPath(dir);
    writeFileSync(p, String(token) + "\n", "utf8");
    return p;
  } catch {
    return null;
  }
}

/** Best-effort lockfile write at startup (advisory only; health probe wins). Never throws. */
export function writeServerLock(port: number, dir: string = anchoredStateDir(), opts?: { nonce?: string; token?: string }): ServerLockInfo | null {
  const token = opts?.token ?? process.env.ROBLOX_MCP_TOKEN ?? readBridgeTokenFile(dir) ?? undefined;
  const info: ServerLockInfo = {
    pid: process.pid,
    port,
    startedAt: new Date().toISOString(),
    nonce: typeof opts?.nonce === "string" && opts.nonce.length > 0 ? opts.nonce : randomUUID(),
    ...(token ? { tokenHash: tokenHashOf(token) } : {}),
  };
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(serverLockPath(dir), JSON.stringify(info, null, 2) + "\n", "utf8");
    return info;
  } catch {
    return null;
  }
}

/** Best-effort lockfile removal on graceful exit of the OWNING instance. Never throws. */
export function removeServerLock(dir: string = anchoredStateDir()): void {
  try { unlinkSync(serverLockPath(dir)); } catch { /* already gone / best-effort */ }
}

/** Read the advisory lockfile (null when absent/corrupt). Never throws. */
export function readServerLock(dir: string = anchoredStateDir()): ServerLockInfo | null {
  try {
    const raw = readFileSync(serverLockPath(dir), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const pid = parsed["pid"];
    const port = parsed["port"];
    if (typeof pid !== "number" || !Number.isFinite(pid) || pid <= 0) return null;
    if (typeof port !== "number" || !Number.isFinite(port) || port <= 0) return null;
    const startedAt = typeof parsed["startedAt"] === "string" ? parsed["startedAt"] : "";
    const nonce = typeof parsed["nonce"] === "string" && parsed["nonce"].length > 0 ? parsed["nonce"] : undefined;
    const tokenHash = typeof parsed["tokenHash"] === "string" && parsed["tokenHash"].length > 0 ? parsed["tokenHash"] : undefined;
    return { pid, port, startedAt, ...(nonce ? { nonce } : {}), ...(tokenHash ? { tokenHash } : {}) };
  } catch {
    return null;
  }
}

/**
 * Duplicate-spawn takeover: MCP hosts spawn a fresh server per session and
 * expect THAT process to serve stdio requests — a clean duplicate exit makes
 * the host loop spawning. Instead, when the lockfile names a live holder
 * pid, terminate it and wait for the port to free (health probe goes null),
 * so the newest spawn ends up serving. Returns true when the port looks
 * free afterwards (caller retries listen once). Deps injectable for tests.
 */
/**
 * Lock-holder identity proof: the probed /health must corroborate the
 * lockfile (pid, plus nonce / tokenHash when the lock carries them). A health
 * body with no identity fields at all (legacy test double / pre-hardening
 * bridge) still passes ONLY when the lock itself carries no identity either;
 * when the lock has a nonce/tokenHash and health presents identity fields,
 * at least one positive nonce/tokenHash match is required. Mismatched pid,
 * nonce, or tokenHash always refuse.
 */
export function lockHolderIdentityMatches(lock: ServerLockInfo, health: unknown): boolean {
  if (!health || typeof health !== "object" || Array.isArray(health)) return false;
  const h = health as Record<string, unknown>;
  if (typeof h["pid"] === "number" && h["pid"] !== lock.pid) return false;
  const nonceMatch = typeof lock.nonce === "string" && typeof h["lockNonce"] === "string" && h["lockNonce"] === lock.nonce;
  if (lock.nonce && typeof h["lockNonce"] === "string" && !nonceMatch) return false;
  const tokenMatch = typeof lock.tokenHash === "string" && typeof h["tokenHash"] === "string" && h["tokenHash"] === lock.tokenHash;
  if (lock.tokenHash && typeof h["tokenHash"] === "string" && !tokenMatch) return false;
  const healthHasIdentity = typeof h["pid"] === "number" || typeof h["lockNonce"] === "string" || typeof h["tokenHash"] === "string";
  if ((lock.nonce || lock.tokenHash) && healthHasIdentity && !nonceMatch && !tokenMatch) return false;
  return true;
}

export async function takeoverFromLockHolder(
  port: number,
  deps?: {
    readLock?: () => ServerLockInfo | null;
    killPid?: (pid: number) => void;
    probe?: (port: number) => Promise<unknown | null>;
    sleep?: (ms: number) => Promise<void>;
    waitMs?: number;
    /** Token for the identity probe (default: env token, else the persisted token file). */
    token?: string;
    readToken?: () => string | null;
    tokenDir?: string;
  },
): Promise<boolean> {
  const readLock = deps?.readLock ?? (() => readServerLock());
  const killPid = deps?.killPid ?? ((pid: number) => { process.kill(pid, "SIGTERM"); });
  const resolveToken = (): string | undefined =>
    deps?.token ?? deps?.readToken?.() ?? process.env.ROBLOX_MCP_TOKEN ?? readBridgeTokenFile(deps?.tokenDir) ?? undefined;
  const probe = deps?.probe ?? ((p: number) => probeExistingInstance(p, { timeoutMs: 400, token: resolveToken() }));
  const sleep = deps?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const waitMs = typeof deps?.waitMs === "number" && deps.waitMs > 0 ? deps.waitMs : 9000;
  const lock = readLock();
  if (!lock || lock.port !== port || lock.pid === process.pid) return false;
  // Identity proof BEFORE any kill: an unauthenticated probe (401 -> null),
  // a web-originated probe (403 -> null), or a nonce/tokenHash/pid mismatch
  // must refuse takeover so the duplicate spawn exits cleanly (server.ts
  // code-0 path) instead of terminating the legitimate holder.
  const firstHealth = await probe(port).catch(() => null);
  if (!shouldExitAsDuplicate(firstHealth, port)) return false;
  if (firstHealth && !lockHolderIdentityMatches(lock, firstHealth)) return false;
  try { killPid(lock.pid); } catch { /* already gone: port may already be free */ }
  const deadline = Date.now() + waitMs;
  for (;;) {
    const health = await probe(port).catch(() => null);
    if (health === null) return true;
    if (Date.now() >= deadline) return false;
    await sleep(120);
  }
}

/** Routing rejection carrying the pinned error-code token in both `code` and `message`. */
export class ClientRouteError extends Error {
  readonly code: ClientErrorCode;
  constructor(code: ClientErrorCode, message: string) {
    super(message);
    this.name = "ClientRouteError";
    this.code = code;
  }
}

const MAX_LOGS = 10000;
const MAX_BODY = 64 * 1024 * 1024;
const POLL_MS = 10_000;
const DEBUG = !!process.env.ROBLOX_MCP_DEBUG;
function dbg(...args: unknown[]): void {
  // Flatten every arg through inspect() and strip CR/LF before logging, so
  // client-influenced values cannot forge extra log lines (log injection).
  if (!DEBUG) return;
  const line = args.map((a) => (typeof a === "string" ? a : inspect(a))).join(" ").replace(/[\r\n]+/g, " ");
  console.error(`[bridge-debug] ${line}`);
}
const DEFAULT_JOB_TIMEOUT_MS = 30_000;
const DEFAULT_OFFLINE_AFTER_MS = 60_000;
const DEFAULT_SESSION_TTL_MS = 120_000;

export function normalizeCapabilityReport(input: unknown): CapabilityReport {
  const obj = (input ?? {}) as Record<string, unknown>;
  const presentRaw = (obj.present ?? {}) as Record<string, unknown>;
  const present: Record<string, string> = {};
  if (presentRaw && typeof presentRaw === "object" && !Array.isArray(presentRaw)) {
    for (const [k, v] of Object.entries(presentRaw)) present[k] = typeof v === "string" ? v : typeof v;
  } else if (Array.isArray(presentRaw)) {
    for (const k of presentRaw as unknown[]) if (typeof k === "string") present[k] = "function";
  }
  const missing = Array.isArray(obj.missing) ? (obj.missing as unknown[]).filter((x): x is string => typeof x === "string") : [];
  return {
    executor: typeof obj.executor === "string" ? obj.executor : undefined,
    scannedAt: typeof obj.scannedAt === "string" ? obj.scannedAt : new Date().toISOString(),
    present,
    missing,
    raw: obj.raw ?? input,
  };
}

/**
 * Stable scanVersion for a capability report: first 16 hex chars of
 * sha256 over newline-joined lines `bridge-scan-v1`, `executor=<executor|">`,
 * `present=<sorted "key:value" entries, "nil"/"undefined"/"" values excluded>`,
 * `missing=<sorted de-duplicated missing keys>`. Identical content (any
 * key order / scannedAt) yields the same version; any change to executor,
 * present set/typeofs, or missing set changes it.
 */
export function computeScanVersion(report: CapabilityReport | unknown): string {
  const r: CapabilityReport = report && typeof report === "object" && "present" in (report as Record<string, unknown>) && "missing" in (report as Record<string, unknown>) && "scannedAt" in (report as Record<string, unknown>)
    ? (report as CapabilityReport)
    : normalizeCapabilityReport(report);
  const present = Object.entries(r.present ?? {})
    .filter(([, v]) => v !== "nil" && v !== "undefined" && v !== "")
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}:${v}`)
    .join(",");
  const missing = Array.from(new Set(r.missing ?? [])).sort().join(",");
  const material = ["bridge-scan-v1", `executor=${r.executor ?? ""}`, `present=${present}`, `missing=${missing}`].join("\n");
  return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

function extractExecutorVersion(report: CapabilityReport | null): string | null {
  const raw = report?.raw as Record<string, unknown> | undefined;
  if (raw && typeof raw.executorVersion === "string") return raw.executorVersion;
  return null;
}

interface Session {
  key: string;
  baseClientKey: string;
  firstSeenAt: number;
  lastSeenAt: number;
  lastPollAt: number | null;
  capabilities: CapabilityReport | null;
  executorVersion: string | null;
  pid: number | null;
  queue: BridgeJob[];
  waiter: ((job: BridgeJob | null) => void) | null;
  pollTimer: NodeJS.Timeout | null;
  pendingCount: number;
  /** /poll requests seen from this session. */
  pollCount: number;
  /** Inbound activities of any kind (the heartbeat counter). */
  heartbeatCount: number;
  /** Last inbound X-Roblox-Mcp-Protocol value (null = client never sent the header). */
  protocolVersion: string | null;
  /** Alias set via setClientAlias (in-memory only; freed when the session is pruned). */
  alias: string | null;
  /** Inbound protocol version present and different from BRIDGE_PROTOCOL_VERSION. */
  protocolStale: boolean;
  /** One-shot guard for the stale-protocol debug warning. */
  protocolWarned: boolean;
  /** MB-27: last game identity learned for this session (game_info results / capability extras). */
  game: { placeId: string | null; jobId: string | null; name: string | null } | null;
}

/**
 * best-effort game identity extracted from a session payload (a
 * game_info job result, a game_join/server_hop result, or extra fields in a
 * /capabilities report). Requires a positive placeId or a non-empty jobId so
 * arbitrary tool results carrying a `name` field are never misread as a game.
 * Returns null when nothing usable is present.
 */
export function extractGameIdentity(value: unknown): { placeId: string | null; jobId: string | null; name: string | null } | null {
  const root = value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  if (root === null) return null;
  // Some payloads nest the identity (e.g. { game: { placeId, jobId, name } }).
  const nested = root.game;
  const src: Record<string, unknown> =
    nested !== null && typeof nested === "object" && !Array.isArray(nested) ? (nested as Record<string, unknown>) : root;
  const pick = (keys: string[]): unknown => {
    for (const k of keys) {
      const v = src[k];
      if (v !== undefined && v !== null) return v;
    }
    return undefined;
  };
  let placeId: string | null = null;
  const rawPlace = pick(["placeId", "place_id", "rootPlaceId"]);
  if (typeof rawPlace === "number" && Number.isFinite(rawPlace) && rawPlace > 0) placeId = String(Math.floor(rawPlace));
  else if (typeof rawPlace === "string" && /^\d+$/.test(rawPlace.trim()) && rawPlace.trim() !== "0") placeId = rawPlace.trim();
  let jobId: string | null = null;
  const rawJob = pick(["jobId", "job_id", "serverJobId"]);
  if (typeof rawJob === "string" && rawJob.trim().length > 0) jobId = rawJob.trim();
  let name: string | null = null;
  const rawName = pick(["name", "gameName", "placeName"]);
  if (typeof rawName === "string" && rawName.trim().length > 0) name = rawName.trim();
  // Require a real game anchor; a bare `name` is not enough.
  if (placeId === null && jobId === null) return null;
  return { placeId, jobId, name };
}

/** Merge a partial game identity into an existing one (non-null fields win). */
function mergeGameIdentity(
  prev: { placeId: string | null; jobId: string | null; name: string | null } | null,
  next: { placeId: string | null; jobId: string | null; name: string | null },
): { placeId: string | null; jobId: string | null; name: string | null } {
  return {
    placeId: next.placeId ?? prev?.placeId ?? null,
    jobId: next.jobId ?? prev?.jobId ?? null,
    name: next.name ?? prev?.name ?? null,
  };
}

interface Pending {
  resolve: (r: JobResult) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  kind: string;
  timeoutMs: number;
  /** Session the job was delivered to (set on delivery; null while queued untargeted). */
  sessionKey: string | null;
  /** True once the job was handed to a client waiter/poll (counted in session.pendingCount). */
  delivered: boolean;
}

/**
 * Single SDK Transport connected to the primary McpServer when that server
 * has no transport yet. SDK 1.32.2 Protocol.connect() is once-only
 * ("Already connected to a transport"), so N per-session StreamableHTTP
 * transports cannot each connect(); instead they all dispatch into this
 * router and responses are routed back by JSON-RPC id (relatedRequestId
 * when the protocol supplies it). Request ids colliding across concurrent
 * HTTP sessions share a route entry (last writer wins) — sequential/raw
 * clients are unaffected. Server-initiated notifications (no id) are
 * broadcast to every live HTTP session transport.
 */
class McpHttpRouterTransport implements Transport {
  onclose?: (() => void) | undefined;
  onerror?: ((error: Error) => void) | undefined;
  onmessage?: (<T extends JSONRPCMessage>(message: T, extra?: MessageExtraInfo) => void) | undefined;
  sessionId?: string | undefined;
  private readonly transports = new Set<StreamableHTTPServerTransport>();
  private readonly routes = new Map<string, StreamableHTTPServerTransport>();
  private closed = false;

  addTransport(t: StreamableHTTPServerTransport): void { this.transports.add(t); }
  removeTransport(t: StreamableHTTPServerTransport): void {
    this.transports.delete(t);
    for (const [k, v] of this.routes) if (v === t) this.routes.delete(k);
  }
  dispatch(t: StreamableHTTPServerTransport, message: JSONRPCMessage, extra?: MessageExtraInfo): void {
    const id = (message as { id?: unknown }).id;
    if (id !== undefined && id !== null) this.routes.set(`${typeof id}:${String(id)}`, t);
    this.onmessage?.(message, extra);
  }
  async start(): Promise<void> { /* per-request HTTP: nothing to start */ }
  async send(message: JSONRPCMessage, options?: { relatedRequestId?: string | number }): Promise<void> {
    if (this.closed) return;
    const rawId = options?.relatedRequestId ?? (message as { id?: unknown }).id;
    const isResponse = "result" in message || "error" in message;
    const target = rawId !== undefined && rawId !== null ? this.routes.get(`${typeof rawId}:${String(rawId)}`) : undefined;
    if (target) {
      if (isResponse) this.routes.delete(`${typeof rawId}:${String(rawId)}`);
      await target.send(message);
      return;
    }
    if (!isResponse && rawId === undefined) {
      // Server-initiated notification: fan out to live HTTP sessions.
      for (const t of [...this.transports]) { try { await t.send(message); } catch { /* session gone */ } }
    }
    // Response with unknown id (session already closed): drop.
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const ts = [...this.transports];
    this.transports.clear();
    this.routes.clear();
    for (const t of ts) { try { await t.close(); } catch { /* already closed */ } }
    try { this.onclose?.(); } catch { /* ignore */ }
  }
}

export class Bridge {
  readonly port: number;
  private server: Server | null = null;
  private sessions = new Map<string, Session>();
  private legacyQueue: BridgeJob[] = [];
  private pending = new Map<string, Pending>();
  private selectedClientKey: string | null = null;
  private lastTouchedKey: string | null = null;
  private lastSeenAt: Date | null = null;
  private logs: BridgeLog[] = [];
  /** Latest saveinstance progress snapshot per exportId (design §5.4, captured from /log + /result logs). */
  private saveinstanceProgress = new Map<string, Record<string, unknown>>();
  private capabilities: CapabilityReport | null = null;
  private token: string | undefined;
  /** True when the token was generated by this process (persisted to the token file on start()). */
  private readonly tokenGenerated: boolean;
  private readonly tokenDir: string;
  /** Random per-instance lock nonce echoed in /health for takeover identity proof. */
  readonly lockNonce: string = randomUUID();
  /** Wire/auth header name (contract frozen). */
  static readonly TOKEN_HEADER = TOKEN_HEADER;
  private readonly sessionTtlMs: number;
  private readonly offlineAfterMs: number;
  private clientEventHandler: BridgeClientEventHandler | null = null;
  private readonly proxyFetchFn: typeof fetch | undefined;
  private readonly clipboardExecFn: ClipboardExecFn;
  private readonly clipboardPlatform: string;
  /** Legacy sandbox for /fs/* requests WITHOUT a client key (ROBLOX_MCP_VFS_DIR overrides the default root). */
  readonly vfs: VirtualFS;
  /** Base directory that per-client /fs namespaces are created under. */
  private readonly vfsRoot: string;
  /** Cache of per-client namespaced VirtualFS instances (key = full client key). */
  private readonly clientVfs = new Map<string, VirtualFS>();
  /** waitForClient wake-ups, fired on any session activity / prune / stop. */
  private readonly attachmentWaiters = new Set<() => void>();
  /** True between stop() and the next start(); waitForClient resolves promptly instead of hanging. */
  private closed = false;
  /** Monotonic in-memory counters (never reset/decayed; see metrics()). */
  private readonly startedAtMs: number = Date.now();
  private readonly counters = { jobsSubmitted: 0, jobsCompleted: 0, jobsFailed: 0, jobsTimedOut: 0, pollsReceived: 0, jobsDeliveredViaPoll: 0, bytesInApprox: 0, bytesOutApprox: 0 };
  /** Primary McpServer served at /mcp (see setMcpServer); null = /mcp unconfigured (404 after guards). */
  private mcpServer: McpServer | null = null;
  /** Live stateful StreamableHTTP transports by session id (onsessioninitialized). */
  private readonly mcpTransports = new Map<string, StreamableHTTPServerTransport>();
  /** Router transport used only when the attached server had no transport at first /mcp session. */
  private mcpRouter: McpHttpRouterTransport | null = null;
  private mcpRouterConnectPromise: Promise<void> | null = null;
  /** Cached loader/server versions for protocol headers; undefined = uncomputed, then frozen (incl. null = omit). */
  private cachedLoaderVersion: string | null | undefined = undefined;
  private cachedServerVersion: string | null | undefined = undefined;

  constructor(port?: number, opts?: BridgeOptions) {
    const envPort = Number(process.env.ROBLOX_MCP_PORT ?? "8787");
    this.port = port ?? (Number.isFinite(envPort) && envPort > 0 ? envPort : 8787);
    this.tokenDir = opts?.tokenDir ?? opts?.stateDir ?? anchoredStateDir();
    const explicit = (typeof opts?.token === "string" && opts.token.length > 0 ? opts.token : undefined) ?? (process.env.ROBLOX_MCP_TOKEN || undefined);
    if (explicit) {
      this.token = explicit;
      this.tokenGenerated = false;
    } else {
      // Per-session token: generated per bridge process, persisted to
      // <anchored state dir>/bridge-token on successful start() (not in the
      // constructor, so a duplicate spawn cannot clobber the holder's token
      // file before its identity probe).
      this.token = generateBridgeToken();
      this.tokenGenerated = true;
    }
    this.sessionTtlMs = typeof opts?.sessionTtlMs === "number" && opts.sessionTtlMs > 0 ? opts.sessionTtlMs : DEFAULT_SESSION_TTL_MS;
    this.offlineAfterMs = typeof opts?.offlineAfterMs === "number" && opts.offlineAfterMs > 0 ? opts.offlineAfterMs : DEFAULT_OFFLINE_AFTER_MS;
    this.clientEventHandler = typeof opts?.onClientEvent === "function" ? opts.onClientEvent : null;
    this.proxyFetchFn = typeof opts?.proxyFetchFn === "function" ? opts.proxyFetchFn : undefined;
    this.clipboardExecFn = typeof opts?.clipboardExecFn === "function" ? opts.clipboardExecFn : defaultClipboardExec;
    this.clipboardPlatform = typeof opts?.platform === "string" && opts.platform.length > 0 ? opts.platform : process.platform;
    if (opts?.mcpServer) this.mcpServer = opts.mcpServer;
    const vfsDir = opts?.vfsDir ?? (process.env.ROBLOX_MCP_VFS_DIR || join(anchoredStateDir(), "vfs"));
    this.vfsRoot = vfsDir;
    // Legacy (no client key) root lives in a subdir whose name ("#legacy")
    // sanitizeClientKey can never produce ('#' is replaced with '_'), so a
    // keyless request can never read/write a per-client namespace through
    // the parent root (previously: path "Solara_1234/x" via the legacy root
    // bled into that client's sandbox). Files previously written at the
    // vfsRoot itself are orphaned by this move (not deleted).
    this.vfs = new VirtualFS(resolve(vfsDir, "#legacy"));
  }

  /** Approximate JSON byte length for metrics (0 for unserializable values); never throws. */
  private static approxJsonBytes(value: unknown): number {
    try { const s = JSON.stringify(value); return typeof s === "string" ? s.length : 0; } catch { return 0; }
  }

  /** Active bridge token (env/option override if supplied, else this process's generated token). Local-process accessor. */
  getBridgeToken(): string | undefined { return this.token; }
  /** Alias for getBridgeToken(). */
  bridgeToken(): string | undefined { return this.token; }
  /** Additive handshake fields for /health and /capabilities (protocol stays "14"). */
  handshakeFields(): { authMode: string; features: string[]; changelog: typeof PROTOCOL_CHANGELOG } {
    return {
      authMode: this.token ? "token" : "none",
      features: [...BRIDGE_FEATURES],
      changelog: PROTOCOL_CHANGELOG,
    };
  }

  /**
   * JSON-safe snapshot of the monotonic in-memory counters. `completed`/`failed`
   * count /result settlements with ok true/false; `timedOut` counts job-timer
   * expiries (distinct from failed); routing rejections, session-expiry and
   * shutdown rejections count in neither completed/failed/timedOut.
   * `bytes.outApprox` sums JSON lengths of submitted payloads;
   * `bytes.inApprox` sums JSON lengths of /result bodies received.
   * `delivery.viaPoll` counts each job once, at its first delivery to a
   * poll/waiter. `sessions` is the current (post-prune) session count.
   */
  metrics(): BridgeMetrics {
    const now = Date.now();
    this.pruneSessions(now);
    const c = this.counters;
    return {
      startedAt: this.startedAtMs,
      uptimeMs: Math.max(0, now - this.startedAtMs),
      jobs: { submitted: c.jobsSubmitted, completed: c.jobsCompleted, failed: c.jobsFailed, timedOut: c.jobsTimedOut },
      polls: c.pollsReceived,
      delivery: { viaPoll: c.jobsDeliveredViaPoll },
      bytes: { inApprox: c.bytesInApprox, outApprox: c.bytesOutApprox },
      sessions: this.sessions.size,
    };
  }

  private notifyAttachmentWaiters(): void {
    if (this.attachmentWaiters.size === 0) return;
    const waiters = [...this.attachmentWaiters];
    this.attachmentWaiters.clear();
    for (const w of waiters) { try { w(); } catch { /* waiter already settled */ } }
  }

  /**
   * Explicit attachment/heartbeat snapshot: which loaders are actually
   * polling for jobs (attached), how many clients are merely seen recently
   * (connected), and the freshest heartbeat. Self-describing protocol
   * version so bridge health / executor_tools_status are usable cold.
   */
  attachmentState(): BridgeAttachment {
    const now = Date.now();
    this.pruneSessions(now);
    let connectedClients = 0;
    let attachedClients = 0;
    let latest: number | null = null;
    for (const s of this.sessions.values()) {
      if (latest === null || s.lastSeenAt > latest) latest = s.lastSeenAt;
      if (!this.isConnected(s, now)) continue;
      connectedClients += 1;
      if (s.pollCount > 0) attachedClients += 1;
    }
    return {
      attached: attachedClients > 0,
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      connectedClients,
      attachedClients,
      heartbeatAt: latest !== null ? new Date(latest).toISOString() : null,
      heartbeatAgeMs: latest !== null ? Math.max(0, now - latest) : null,
    };
  }

  /**
   * Wait until a client satisfies the attachment criteria, or the deadline
   * passes. Session-start surface: resolves (never rejects for timeout /
   * abort / stop) with {connected, timedOut, aborted, closed, waitedMs,
   * client, status}; `client` is the satisfying entry or null. Wakes early
   * on any client activity (poll/capabilities/result/log), not just on the
   * poll interval. `waitForClient(0)` is an immediate snapshot check.
   */
  async waitForClient(timeoutMs?: number): Promise<WaitForClientResult>;
  async waitForClient(opts?: WaitForClientOptions): Promise<WaitForClientResult>;
  async waitForClient(input?: number | WaitForClientOptions): Promise<WaitForClientResult> {
    const opts: WaitForClientOptions = typeof input === "number" ? { timeoutMs: input } : (input ?? {});
    const timeoutMs = opts.timeoutMs === undefined ? DEFAULT_JOB_TIMEOUT_MS : opts.timeoutMs;
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new RangeError(`waitForClient: timeoutMs must be a finite number >= 0 (got ${String(timeoutMs)})`);
    }
    const intervalRaw = opts.pollIntervalMs === undefined ? 100 : opts.pollIntervalMs;
    if (typeof intervalRaw !== "number" || !Number.isFinite(intervalRaw) || intervalRaw <= 0) {
      throw new RangeError(`waitForClient: pollIntervalMs must be a positive finite number (got ${String(intervalRaw)})`);
    }
    const pollIntervalMs = Math.max(5, Math.floor(intervalRaw));
    const requireReady = opts.requireReady === true;
    const requireAttached = opts.requireAttached === true;
    const wantKey = typeof opts.clientKey === "string" && opts.clientKey.length > 0 ? opts.clientKey : undefined;
    const signal = opts.signal;

    const started = Date.now();
    const deadline = started + timeoutMs;
    const finish = (client: ClientEntry | null, timedOut: boolean, aborted: boolean, closed: boolean): WaitForClientResult => ({
      connected: client !== null,
      timedOut,
      aborted,
      closed,
      waitedMs: Math.max(0, Date.now() - started),
      client,
      status: this.clientStatus(),
    });
    const satisfying = (): ClientEntry | null => {
      const now = Date.now();
      this.pruneSessions(now);
      const activeKey = this.activeSession(now)?.key ?? null;
      let candidates: Session[];
      if (wantKey !== undefined) {
        try { candidates = [this.resolveTargetSession(wantKey)]; } catch { return null; }
      } else {
        candidates = [...this.sessions.values()];
      }
      const ok = (s: Session): boolean =>
        this.isConnected(s, now) &&
        (!requireReady || s.capabilities !== null) &&
        (!requireAttached || s.pollCount > 0);
      const byPreference = candidates.filter(ok).sort((a, b) => {
        const aActive = a.key === activeKey ? 0 : 1;
        const bActive = b.key === activeKey ? 0 : 1;
        return aActive - bActive || b.lastSeenAt - a.lastSeenAt;
      });
      return byPreference.length > 0 ? this.toClientEntry(byPreference[0]!, now, activeKey) : null;
    };

    for (;;) {
      if (signal?.aborted) return finish(null, false, true, false);
      const hit = satisfying();
      if (hit) return finish(hit, false, false, false);
      if (this.closed) return finish(null, false, false, true);
      const remaining = deadline - Date.now();
      if (remaining <= 0) return finish(null, true, false, false);
      await new Promise<void>((resolveP) => {
        let settled = false;
        const done = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.attachmentWaiters.delete(done);
          try { signal?.removeEventListener("abort", done); } catch { /* already gone */ }
          resolveP();
        };
        const timer = setTimeout(done, Math.min(pollIntervalMs, remaining));
        this.attachmentWaiters.add(done);
        try { signal?.addEventListener("abort", done, { once: true }); } catch { /* nonstandard signal */ }
      });
    }
  }

  /**
   * Attach (or replace/clear with null) the primary McpServer served as MCP
   * Streamable HTTP at POST /mcp on this bridge's own HTTP server.
   *
   * SDK 1.32.2 notes: Protocol.connect() is once-only per server instance, so
   * the bridge cannot connect() a fresh StreamableHTTPServerTransport per
   * session. Mode is decided lazily at the first /mcp session:
   *  - server not yet connected to any transport -> bridge.connect()s one
   *    internal router transport and multiplexes every HTTP session through
   *    it (stateful transports, routes keyed by JSON-RPC id);
   *  - server already connected (the production case: stdio, connected by
   *    server.ts) -> each HTTP transport dispatches into the protocol's
   *    existing onmessage closure with the protocol's current transport
   *    temporarily swapped to the HTTP transport for the synchronous
   *    dispatch, so initialize/request responses are captured to the HTTP
   *    session (SDK _onrequest captures _transport at entry). Server-wide
   *    notifications emitted outside a request still go to the primary
   *    (stdio) transport.
   * Call before /mcp traffic; calling again closes live HTTP session
   * transports (and, only in router mode, disconnects the old server).
   * BridgeOptions.mcpServer is an additive alias for this method.
   */
  setMcpServer(server: McpServer | null | undefined): void {
    const prev = this.mcpServer;
    this.mcpServer = server ?? null;
    const live = [...this.mcpTransports.values()];
    this.mcpTransports.clear();
    for (const t of live) { try { void t.close().catch(() => undefined); } catch { /* ignore */ } }
    if (prev && prev !== this.mcpServer && this.mcpRouter) {
      // Router mode bound the router to `prev`; closing prev is the only way
      // to unbind it. In swap mode the router is unused and prev (e.g. stdio)
      // is never closed here.
      const router = this.mcpRouter;
      this.mcpRouter = null;
      this.mcpRouterConnectPromise = null;
      void router.close().catch(() => undefined);
      try { if (prev.isConnected()) void prev.close().catch(() => undefined); } catch { /* ignore */ }
    }
  }

  /** Underlying SDK Protocol (server.server) internals, or null. Runtime-only fields. */
  private mcpProtocol(): { _transport?: Transport } | null {
    try {
      const proto = (this.mcpServer as unknown as { server?: { _transport?: Transport } } | null)?.server;
      return proto ?? null;
    } catch { return null; }
  }

  /** Create + wire one stateful session transport for a new /mcp initialize. */
  private async newMcpSessionTransport(): Promise<StreamableHTTPServerTransport> {
    const server = this.mcpServer as McpServer;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      // Bridge Host/Origin guard runs in front of /mcp; SDK rebinding off.
      enableDnsRebindingProtection: false,
      // Stateful sessions (Mcp-Session-Id) with plain JSON responses instead
      // of an SSE stream per POST: simpler for raw clients, still SDK 1.32.2
      // Streamable HTTP. Clients send Accept: application/json (+ event-stream).
      enableJsonResponse: true,
      onsessioninitialized: (id: string) => { this.mcpTransports.set(id, transport); },
      onsessionclosed: (id: string) => { this.mcpTransports.delete(id); },
    });
    transport.onclose = () => {
      const id = transport.sessionId;
      if (id) this.mcpTransports.delete(id);
      this.mcpRouter?.removeTransport(transport);
    };
    const proto = this.mcpProtocol();
    const current = proto?._transport;
    if (!current) {
      // Router mode: connect the shared router transport exactly once.
      if (!this.mcpRouter) this.mcpRouter = new McpHttpRouterTransport();
      const router = this.mcpRouter;
      router.addTransport(transport);
      transport.onmessage = (message, extra) => router.dispatch(transport, message, extra);
      transport.onerror = (e) => { try { router.onerror?.(e); } catch { /* ignore */ } };
      if (!this.mcpRouterConnectPromise) {
        this.mcpRouterConnectPromise = server.connect(router).catch((e: unknown) => {
          this.mcpRouterConnectPromise = null;
          throw e;
        });
      }
      await this.mcpRouterConnectPromise;
    } else if (current === (this.mcpRouter as unknown as Transport)) {
      const router = this.mcpRouter as McpHttpRouterTransport;
      router.addTransport(transport);
      transport.onmessage = (message, extra) => router.dispatch(transport, message, extra);
      transport.onerror = (e) => { try { router.onerror?.(e); } catch { /* ignore */ } };
    } else {
      // Swap mode (server already owned by stdio/another transport): dispatch
      // through the protocol's installed onmessage closure with _transport
      // pointed at this HTTP transport for the synchronous capture.
      const capturedOnmessage = current.onmessage;
      if (typeof capturedOnmessage !== "function" || !proto) {
        throw new Error("mcp: attached server's transport has no onmessage handler");
      }
      transport.onmessage = (message, extra) => {
        const prevTransport = proto._transport;
        proto._transport = transport;
        try { capturedOnmessage(message, extra); } finally { proto._transport = prevTransport; }
      };
      transport.onerror = (e) => { try { current.onerror?.(e); } catch { /* ignore */ } };
    }
    return transport;
  }

  private static isInitializePayload(body: unknown): boolean {
    const one = (v: unknown): boolean => !!v && typeof v === "object" && (v as { method?: unknown }).method === "initialize";
    return Array.isArray(body) ? body.some(one) : one(body);
  }

  /**
   * /mcp route (after the shared Host/Origin + token guards in handle()).
   * Stateful sessions: initialize (no Mcp-Session-Id) creates a transport;
   * later requests carry the header. Unknown session -> 404 (SDK semantics).
   */
  private async handleMcpRoute(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.mcpServer) {
      this.sendJson(res, 404, { ok: false, code: "mcp_not_configured", error: "mcp_not_configured: no McpServer attached to this bridge (call bridge.setMcpServer(server))" });
      return;
    }
    const method = req.method ?? "GET";
    const rawSid = req.headers["mcp-session-id"];
    const sessionId = (Array.isArray(rawSid) ? rawSid[0] : rawSid)?.trim() || undefined;
    let parsedBody: unknown;
    let hasBody = false;
    if (method === "POST") {
      try { parsedBody = await this.readBody(req); hasBody = true; }
      catch (e) {
        this.sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: `Parse error: ${e instanceof Error ? e.message : String(e)}` }, id: null });
        return;
      }
    }
    let transport: StreamableHTTPServerTransport | undefined;
    if (sessionId) {
      transport = this.mcpTransports.get(sessionId);
      if (!transport) {
        this.sendJson(res, 404, { jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });
        return;
      }
    } else {
      if (method !== "POST" || !hasBody || !Bridge.isInitializePayload(parsedBody)) {
        this.sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32000, message: "Bad Request: Mcp-Session-Id header is required (send initialize first)" }, id: null });
        return;
      }
      transport = await this.newMcpSessionTransport();
    }
    try {
      await transport.handleRequest(req, res, hasBody ? parsedBody : undefined);
    } catch (e) {
      dbg("mcp transport handleRequest failed", e instanceof Error ? e.message : String(e));
      if (!res.headersSent) this.sendJson(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
      else if (!res.writableEnded) { try { res.end(); } catch { /* ignore */ } }
    }
  }

  /** Replace (or clear with null) the lifecycle hook; alternative to BridgeOptions.onClientEvent for server wiring. */
  setClientEventHandler(handler: BridgeClientEventHandler | null | undefined): void {
    this.clientEventHandler = typeof handler === "function" ? handler : null;
  }

  private emitClientEvent(evt: BridgeClientEvent): void {
    if (!this.clientEventHandler) return;
    try {
      this.clientEventHandler(evt);
    } catch (e) {
      dbg("onClientEvent handler threw", evt.type, evt.clientKey, e instanceof Error ? e.message : String(e));
    }
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.closed = false;
    const server = createServer((req, res) => { void this.handle(req, res); });
    this.server = server;
    await new Promise<void>((resolveP, rejectP) => {
      server.once("error", (err: Error) => {
        // Listen failed (e.g. EADDRINUSE): drop the half-created server so a
        // caller handling the error (single-instance duplicate exit in
        // server.ts) does not leak a listening/erroring handle.
        if (this.server === server) this.server = null;
        rejectP(err);
      });
      server.listen(this.port, "127.0.0.1", () => resolveP());
    });
    // Persist a generated per-session token only once we actually hold the
    // port, so a duplicate spawn that fails to bind never clobbers the
    // holder's token file (its identity probe reads the holder's token).
    if (this.tokenGenerated && this.token) writeBridgeTokenFile(this.token, this.tokenDir);
  }

  async stop(): Promise<void> {
    this.closed = true;
    this.notifyAttachmentWaiters();
    for (const s of this.sessions.values()) {
      if (s.pollTimer) { clearTimeout(s.pollTimer); s.pollTimer = null; }
      const w = s.waiter;
      s.waiter = null;
      if (w) w(null);
      s.queue = [];
      s.pendingCount = 0;
    }
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error("bridge stopped")); }
    this.pending.clear();
    this.legacyQueue = [];
    // Close /mcp session transports (idempotent; router close also closes
    // its sessions and, via protocol onclose, disconnects a router-mode
    // server). Swap-mode HTTP closes never touch the stdio-owned server.
    {
      const transports = [...this.mcpTransports.values()];
      this.mcpTransports.clear();
      const router = this.mcpRouter;
      this.mcpRouter = null;
      this.mcpRouterConnectPromise = null;
      const closables: { close(): Promise<void> }[] = [];
      if (router) closables.push(router);
      for (const t of transports) if ((t as unknown) !== (router as unknown)) closables.push(t);
      for (const c of closables) { try { await c.close(); } catch { /* double-close / already gone */ } }
    }
    // Remove our persisted generated token if it is still ours (a successor
    // holder's token file must never be deleted by a late stop()).
    if (this.tokenGenerated && this.token) {
      try {
        if (readBridgeTokenFile(this.tokenDir) === this.token) unlinkSync(bridgeTokenPath(this.tokenDir));
      } catch { /* best-effort */ }
    }
    const s = this.server;
    this.server = null;
    if (s) await new Promise<void>((r) => s.close(() => r()));
  }

  /**
   * Submit a job. Overloads (additive, existing callers unchanged):
   *   submitJob(kind, payload?, timeoutMs?: number)
   *   submitJob(kind, payload, { clientKey?, timeoutMs? })
   */
  submitJob(kind: string, payload?: unknown, timeoutMs?: number): Promise<JobResult>;
  submitJob(kind: string, payload: unknown, opts: SubmitJobOptions): Promise<JobResult>;
  submitJob(kind: string, payload: unknown = {}, third?: number | SubmitJobOptions): Promise<JobResult> {
    let timeoutMs = DEFAULT_JOB_TIMEOUT_MS;
    let explicitKey: string | undefined;
    if (typeof third === "number") {
      if (Number.isFinite(third) && third > 0) timeoutMs = third;
    } else if (third && typeof third === "object") {
      if (typeof third.timeoutMs === "number" && Number.isFinite(third.timeoutMs) && third.timeoutMs > 0) timeoutMs = third.timeoutMs;
      if (typeof third.clientKey === "string" && third.clientKey.length > 0) explicitKey = third.clientKey;
    }

    const now = Date.now();
    this.pruneSessions(now);
    let target: Session | null = null;
    try {
      if (explicitKey !== undefined) {
        const resolved = this.resolveTargetSession(explicitKey);
        if (!this.isConnected(resolved, now)) throw this.offlineError(resolved, now);
        target = resolved;
      } else {
        target = this.activeSession(now);
        if (!target && this.sessions.size > 0) {
          throw new ClientRouteError(
            "client_offline",
            `client_offline: no connected Roblox clients (${this.sessions.size} known session${this.sessions.size === 1 ? "" : "s"} offline; is the loader still polling /poll?)`,
          );
        }
      }
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      dbg("submitJob rejected", kind, err.message);
      return Promise.reject(err);
    }

    const job: BridgeJob = { id: randomUUID(), kind, payload, timeoutMs };
    this.counters.jobsSubmitted += 1;
    this.counters.bytesOutApprox += Bridge.approxJsonBytes(payload);
    return new Promise<JobResult>((resolveP, rejectP) => {
      const timer = setTimeout(() => {
        const p = this.pending.get(job.id);
        if (!p) return;
        this.pending.delete(job.id);
        this.releaseDelivered(p);
        if (p.sessionKey) {
          const s = this.sessions.get(p.sessionKey);
          if (s) s.queue = s.queue.filter((j) => j.id !== job.id);
        }
        this.legacyQueue = this.legacyQueue.filter((j) => j.id !== job.id);
        this.counters.jobsTimedOut += 1;
        rejectP(new Error(`job "${kind}" (${job.id}) timed out after ${timeoutMs}ms waiting for Roblox client result (is the loader running and polling /poll?)`));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      this.pending.set(job.id, {
        resolve: resolveP,
        reject: rejectP,
        timer,
        kind,
        timeoutMs,
        sessionKey: target ? target.key : null,
        delivered: false,
      });
      if (target) {
        if (target.waiter) {
          dbg("submitJob", job.kind, job.id.slice(0, 8), "-> waiter", target.key);
          const w = target.waiter;
          target.waiter = null;
          if (target.pollTimer) { clearTimeout(target.pollTimer); target.pollTimer = null; }
          this.markDelivered(job, target);
          w(job);
        } else {
          dbg("submitJob", job.kind, job.id.slice(0, 8), "-> queued", target.key);
          target.queue.push(job);
        }
      } else {
        // No known client sessions at all: legacy untargeted queue, delivered to the next poll.
        dbg("submitJob", job.kind, job.id.slice(0, 8), "-> legacy queue (no known clients)");
        this.legacyQueue.push(job);
      }
    });
  }

  /**
   * Fan a job out to every connected client session (broadcast support, e.g.
   * script_library_run `*`). Never rejects: each entry is settled individually.
   */
  async submitJobMulti(kind: string, payload: unknown = {}, opts?: { timeoutMs?: number }): Promise<MultiJobResult[]> {
    const now = Date.now();
    this.pruneSessions(now);
    const timeoutMs = typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_JOB_TIMEOUT_MS;
    const targets = Array.from(this.sessions.values())
      .filter((s) => this.isConnected(s, now))
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    dbg("submitJobMulti", kind, "targets=", targets.map((t) => t.key).join(",") || "none", "timeoutMs=", timeoutMs);
    return Promise.all(targets.map(async (s): Promise<MultiJobResult> => {
      try {
        const result = await this.submitJob(kind, payload, { clientKey: s.key, timeoutMs });
        return { key: s.key, ok: !!result.ok, result, ...(result.error !== undefined ? { error: result.error } : {}) };
      } catch (e) {
        const err = e as Error & { code?: string };
        const message = err instanceof Error ? err.message : String(e);
        return { key: s.key, ok: false, error: message, ...(typeof err?.code === "string" ? { code: err.code } : {}) };
      }
    }));
  }

  getCapabilities(): CapabilityReport | null { return this.capabilities; }
  setCapabilities(report: CapabilityReport | unknown): CapabilityReport {
    this.capabilities = normalizeCapabilityReport(report);
    return this.capabilities;
  }

  /**
   * Capture a saveinstance progress snapshot from a loader log message
   * (design §5.4: loader POSTs `/log` with a JSON-encoded message carrying
   * `kind:"saveinstance_progress"`). Unknown/malformed messages are ignored.
   */
  private captureSaveinstanceProgress(message: unknown): void {
    if (typeof message !== "string" || message.length === 0 || message.length > 64 * 1024) return;
    if (message.indexOf("saveinstance_progress") < 0) return;
    let parsed: unknown;
    try { parsed = JSON.parse(message); } catch { return; }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const rec = parsed as Record<string, unknown>;
    if (rec.kind !== "saveinstance_progress") return;
    const exportId = typeof rec.exportId === "string" && rec.exportId.length > 0 && rec.exportId.length <= 80 ? rec.exportId : null;
    if (exportId === null) return;
    const snapshot: Record<string, unknown> = { exportId };
    if (typeof rec.phase === "string") snapshot.phase = rec.phase;
    if (typeof rec.instancesDone === "number" && Number.isFinite(rec.instancesDone)) snapshot.instancesDone = rec.instancesDone;
    if (typeof rec.instancesTotal === "number" && Number.isFinite(rec.instancesTotal)) snapshot.instancesTotal = rec.instancesTotal;
    else if (rec.instancesTotal === null) snapshot.instancesTotal = null;
    if (typeof rec.bytesWritten === "number" && Number.isFinite(rec.bytesWritten)) snapshot.bytesWritten = rec.bytesWritten;
    if (typeof rec.elapsedMs === "number" && Number.isFinite(rec.elapsedMs)) snapshot.elapsedMs = rec.elapsedMs;
    this.saveinstanceProgress.delete(exportId);
    this.saveinstanceProgress.set(exportId, snapshot);
    // Bounded: keep at most 64 recent exports.
    while (this.saveinstanceProgress.size > 64) {
      const oldest = this.saveinstanceProgress.keys().next().value;
      if (typeof oldest !== "string") break;
      this.saveinstanceProgress.delete(oldest);
    }
  }

  /** Latest captured progress snapshot for an exportId (copy; undefined when none). */
  getSaveinstanceProgress(exportId: string): Record<string, unknown> | undefined {
    const snap = this.saveinstanceProgress.get(exportId);
    return snap ? { ...snap } : undefined;
  }

  /** Same entry shape for every client session, most-recently-seen first. Prunes idle sessions lazily. */
  listClients(): ClientEntry[] {
    const now = Date.now();
    this.pruneSessions(now);
    return this.buildClientEntries(now, this.activeSession(now)?.key ?? null);
  }

  /**
   * Sticky default target used by submitJob when no clientKey is given.
   * Resolves exact keys (or a raw executor name matching exactly one session);
   * throws ClientRouteError unknown_client / client_ambiguous otherwise.
   * Pass null to clear the selection.
   */
  selectClient(key: string | null): ClientEntry | null {
    if (key === null || key === undefined || key === "") {
      this.selectedClientKey = null;
      dbg("selectClient cleared");
      return null;
    }
    const now = Date.now();
    this.pruneSessions(now);
    const resolved = this.resolveTargetSession(key);
    this.selectedClientKey = resolved.key;
    dbg("selectClient", resolved.key);
    return this.toClientEntry(resolved, now, this.activeSession(now)?.key ?? null);
  }

  /**
   * Set (or clear with null) a human alias for a client session. In-memory
   * only: aliases live on the session, survive /capabilities ingest for the
   * same session, and are freed when the session is pruned. Alias must match
   * ^[A-Za-z0-9._-]{1,32}$ (no '#', so it can never be a full name#instance
   * key) and be unique across live sessions: setting an alias already held
   * by another session throws ClientRouteError "alias_in_use"; an invalid
   * alias throws "invalid_alias". `clientKey` is resolved like submitJob
   * targets (exact key, then alias, then unique raw executor name).
   * Returns the updated client entry.
   */
  setClientAlias(clientKey: string, alias: string | null): ClientEntry {
    const now = Date.now();
    this.pruneSessions(now);
    if (alias !== null && (typeof alias !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(alias))) {
      throw new ClientRouteError("invalid_alias", `invalid_alias: alias ${JSON.stringify(alias)} must match ^[A-Za-z0-9._-]{1,32}$ (no '#')`);
    }
    const resolved = this.resolveTargetSession(clientKey);
    if (alias !== null) {
      for (const s of this.sessions.values()) {
        if (s.key !== resolved.key && s.alias === alias) {
          throw new ClientRouteError("alias_in_use", `alias_in_use: alias "${alias}" is already in use by client "${s.key}"`);
        }
      }
    }
    resolved.alias = alias;
    dbg("setClientAlias", resolved.key, alias);
    return this.toClientEntry(resolved, now, this.activeSession(now)?.key ?? null);
  }

  clientStatus(): ClientStatus {
    const now = Date.now();
    this.pruneSessions(now);
    const active = this.activeSession(now);
    const activeKey = active ? active.key : null;
    const clients = this.buildClientEntries(now, activeKey);
    // Legacy single-client key: selected key, else most recently touched key, else newest session.
    let legacyKey: string | null = this.selectedClientKey;
    if (!legacyKey && this.lastTouchedKey && this.sessions.has(this.lastTouchedKey)) legacyKey = this.lastTouchedKey;
    if (!legacyKey) {
      let newest: Session | null = null;
      for (const s of this.sessions.values()) if (!newest || s.lastSeenAt > newest.lastSeenAt) newest = s;
      legacyKey = newest ? newest.key : null;
    }
    let queued = this.legacyQueue.length;
    for (const s of this.sessions.values()) queued += s.queue.length;
    const attachment = this.attachmentState();
    return {
      connected: this.lastSeenAt !== null && now - this.lastSeenAt.getTime() < this.offlineAfterMs,
      attached: attachment.attached,
      clientKey: legacyKey,
      lastSeenAt: this.lastSeenAt ? this.lastSeenAt.toISOString() : null,
      pendingJobs: this.pending.size,
      queuedJobs: queued,
      logCount: this.logs.length,
      capabilitiesScannedAt: this.capabilities?.scannedAt ?? null,
      executor: this.capabilities?.executor ?? null,
      port: this.port,
      protocolVersion: BRIDGE_PROTOCOL_VERSION,
      attachment,
      clients,
      metrics: this.metrics(),
    };
  }
  status(): ClientStatus { return this.clientStatus(); }
  getLogs(limit = 100): BridgeLog[] { return this.logs.slice(-limit); }
  addLog(level: string, message: string): void {
    this.logs.push({ level, message, at: new Date().toISOString() });
    if (this.logs.length > MAX_LOGS) this.logs = this.logs.slice(-MAX_LOGS);
  }

  /**
   * Snapshot the in-memory log ring (oldest -> newest, capped at `limit` and
   * at MAX_LOGS). Pure in-memory copy: no file I/O (durability is a separate
   * concern that consumes this seam).
   */
  exportLogs(limit?: number): BridgeLog[] {
    const n = typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : MAX_LOGS;
    return this.logs.slice(-Math.min(n, MAX_LOGS)).map((l) => ({ level: l.level, message: l.message, at: l.at }));
  }

  /**
   * Restore previously exported entries into the ring (append + cap at
   * MAX_LOGS). Malformed entries are skipped; returns the number restored.
   */
  restoreLogs(entries: unknown): number {
    if (!Array.isArray(entries)) return 0;
    let restored = 0;
    for (const raw of entries) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Record<string, unknown>;
      if (typeof rec.level !== "string" || typeof rec.message !== "string") continue;
      this.logs.push({
        level: rec.level,
        message: rec.message,
        at: typeof rec.at === "string" ? rec.at : new Date().toISOString(),
      });
      restored += 1;
    }
    if (this.logs.length > MAX_LOGS) this.logs = this.logs.slice(-MAX_LOGS);
    return restored;
  }

  /**
   * Record the inbound protocol header for a session: store the value and,
   * when it differs from BRIDGE_PROTOCOL_VERSION, flag the session stale and
   * log ONE debug warning per client key. Never affects the request outcome.
   */
  private noteProtocol(session: Session | null, inbound: string | null): void {
    if (!session || inbound === null) return;
    session.protocolVersion = inbound;
    if (inbound === BRIDGE_PROTOCOL_VERSION) {
      session.protocolStale = false;
      return;
    }
    session.protocolStale = true;
    if (!session.protocolWarned) {
      session.protocolWarned = true;
      dbg("protocol mismatch", session.key, "client=", inbound, "bridge=", BRIDGE_PROTOCOL_VERSION);
    }
  }

  /** Inbound protocol header value, or null when absent/empty. */
  private inboundProtocol(req: IncomingMessage): string | null {
    const raw = req.headers[PROTOCOL_HEADER];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
  }

  /**
   * Sanitize a client key into a single safe directory name: only
   * [A-Za-z0-9._-] survive, everything else becomes "_".
   * Mapping (documented): "Solara#1234" -> "Solara_1234". Dots are kept
   * except when the result would be "." or ".." (then "_"), and the result
   * is capped at 64 chars.
   */
  static sanitizeClientKey(clientKey: string): string {
    const cleaned = String(clientKey).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
    if (cleaned === "" || cleaned === "." || cleaned === "..") return "_";
    return cleaned;
  }

  /**
   * Directory name for a client namespace. sanitizeClientKey alone is LOSSY
   * ("Solara#1" and "Solara_1" both -> "Solara_1"; truncation at 64 chars and
   * Windows case/trailing-dot folding collide too), so keys whose sanitized
   * form does not round-trip get a hash suffix over the FULL original key:
   * `<sanitized[:47]>-<sha256(key)[:16]>`. Lossless keys keep their plain
   * sanitized name (back-compat; identity mapping cannot collide). The
   * public sanitizeClientKey() mapping itself is unchanged (pinned).
   */
  private clientDirName(clientKey: string): string {
    const sanitized = Bridge.sanitizeClientKey(clientKey);
    const stem = sanitized.replace(/\.+$/, "").toUpperCase();
    const reserved = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem);
    const lossless =
      sanitized === clientKey &&
      clientKey.length <= 64 &&
      !clientKey.endsWith(".") &&
      clientKey !== "." &&
      clientKey !== ".." &&
      !reserved;
    if (lossless) return sanitized;
    const hash = createHash("sha256").update(String(clientKey)).digest("hex").slice(0, 16);
    return `${sanitized.slice(0, 47)}-${hash}`;
  }

  /** VirtualFS for a client key: cached instance rooted at <vfsRoot>/<clientDirName>. */
  private vfsForClient(clientKey: string | null): VirtualFS {
    if (!clientKey) return this.vfs;
    const cached = this.clientVfs.get(clientKey);
    if (cached) return cached;
    const instance = new VirtualFS(resolve(this.vfsRoot, this.clientDirName(clientKey)));
    // Bound cache growth from arbitrary self-asserted keys; uncached misses
    // just construct a fresh (stateless-root) instance.
    if (this.clientVfs.size < 512) this.clientVfs.set(clientKey, instance);
    return instance;
  }

  // ---- session registry helpers -------------------------------------------------

  private isConnected(s: Session, now: number): boolean {
    return now - s.lastSeenAt < this.offlineAfterMs;
  }

  private offlineError(s: Session, now: number): ClientRouteError {
    const ageMs = Math.max(0, now - s.lastSeenAt);
    return new ClientRouteError(
      "client_offline",
      `client_offline: client "${s.key}" is offline (last seen ${Math.round(ageMs / 1000)}s ago, limit ${Math.round(this.offlineAfterMs / 1000)}s; is the loader still polling /poll?)`,
    );
  }

  private upsertSession(key: string, now: number, poll: boolean): Session {
    let s = this.sessions.get(key);
    if (!s) {
      const base = key.split("#")[0] || key;
      s = {
        key,
        baseClientKey: base,
        firstSeenAt: now,
        lastSeenAt: now,
        lastPollAt: poll ? now : null,
        capabilities: null,
        executorVersion: null,
        pid: null,
        queue: [],
        waiter: null,
        pollTimer: null,
        pendingCount: 0,
        pollCount: 0,
        heartbeatCount: 0,
        protocolVersion: null,
        alias: null,
        protocolStale: false,
        protocolWarned: false,
        game: null,
      };
      this.sessions.set(key, s);
      dbg("register client", key);
    }
    s.lastSeenAt = now;
    if (poll) { s.lastPollAt = now; s.pollCount += 1; }
    return s;
  }

  /** Record client activity: prunes expired sessions, updates legacy lastSeen, registers/touches the session. */
  private touch(clientKey: string | null, now: number = Date.now(), poll = false, meta?: { executor?: string | null; capabilities?: CapabilityReport | null }): Session | null {
    this.pruneSessions(now);
    this.lastSeenAt = new Date(now);
    if (!clientKey) return null;
    this.lastTouchedKey = clientKey;
    const isNew = !this.sessions.has(clientKey);
    const session = this.upsertSession(clientKey, now, poll);
    session.heartbeatCount += 1;
    this.notifyAttachmentWaiters();
    if (isNew) {
      const caps = meta?.capabilities ?? session.capabilities;
      this.emitClientEvent({
        type: "client-connected",
        clientKey,
        executor: meta?.executor ?? caps?.executor ?? null,
        ...(caps ? { scanVersion: computeScanVersion(caps), capabilities: caps } : {}),
      });
    }
    return session;
  }

  /**
   * The session used when submitJob is called without a clientKey:
   * sticky selected client when connected, else the most-recently-seen connected
   * session that has polled (max lastSeenAt). Sessions only seen via /log or
   * /capabilities never poll for jobs, so they are never auto-selected.
   */
  private activeSession(now: number = Date.now()): Session | null {
    this.pruneSessions(now);
    if (this.selectedClientKey) {
      const sel = this.sessions.get(this.selectedClientKey);
      if (sel && this.isConnected(sel, now)) return sel;
    }
    let best: Session | null = null;
    for (const s of this.sessions.values()) {
      if (s.lastPollAt === null || !this.isConnected(s, now)) continue;
      if (!best || s.lastSeenAt > best.lastSeenAt || (s.lastSeenAt === best.lastSeenAt && s.lastPollAt > (best.lastPollAt ?? 0))) best = s;
    }
    return best;
  }

  /**
   * Resolve a target string to a registered session: exact clientKey first, then
   * (when the target has no "#") a raw executor-name match. More than one
   * name#instance session for a raw name is client_ambiguous.
   */
  private resolveTargetSession(target: string): Session {
    const exact = this.sessions.get(target);
    if (exact) return exact;
    // Alias match (before raw executor-name matching): unique alias wins;
    // multiple holders (unreachable via setClientAlias uniqueness, kept
    // defensively) are client_ambiguous listing the keys.
    const aliasMatches: Session[] = [];
    for (const s of this.sessions.values()) if (s.alias !== null && s.alias === target) aliasMatches.push(s);
    if (aliasMatches.length === 1) return aliasMatches[0]!;
    if (aliasMatches.length > 1) {
      throw new ClientRouteError(
        "client_ambiguous",
        `client_ambiguous: alias "${target}" matches multiple clients: ${aliasMatches.map((c) => c.key).join(", ")}; pass the full clientKey (name#instance)`,
      );
    }
    if (!target.includes("#")) {
      const candidates: Session[] = [];
      for (const s of this.sessions.values()) if (s.baseClientKey === target) candidates.push(s);
      if (candidates.length === 1) return candidates[0]!;
      if (candidates.length > 1) {
        throw new ClientRouteError(
          "client_ambiguous",
          `client_ambiguous: "${target}" matches multiple clients: ${candidates.map((c) => c.key).join(", ")}; pass the full clientKey (name#instance)`,
        );
      }
    }
    const known = Array.from(this.sessions.keys());
    throw new ClientRouteError(
      "unknown_client",
      `unknown_client: no client session "${target}"${known.length > 0 ? ` (known: ${known.join(", ")})` : " (no clients seen yet)"}`,
    );
  }

  private markDelivered(job: BridgeJob, session: Session): void {
    const p = this.pending.get(job.id);
    if (!p) return;
    if (p.sessionKey === null) p.sessionKey = session.key;
    if (!p.delivered && p.sessionKey === session.key) {
      p.delivered = true;
      session.pendingCount += 1;
      this.counters.jobsDeliveredViaPoll += 1;
    }
  }

  private releaseDelivered(p: Pending): void {
    if (!p.delivered || !p.sessionKey) return;
    const s = this.sessions.get(p.sessionKey);
    if (s) s.pendingCount = Math.max(0, s.pendingCount - 1);
  }

  /** Lazy TTL sweep (no per-poll timer): sessions idle > sessionTtlMs are dropped. */
  private pruneSessions(now: number = Date.now()): void {
    if (this.sessions.size === 0) return;
    for (const [key, s] of Array.from(this.sessions.entries())) {
      // Offline (past offlineAfterMs but not yet TTL-pruned): reject this
      // session's pending jobs promptly with client_offline instead of
      // letting them hang until their job timeout. The session entry itself
      // survives until the TTL so a reconnect can resume routing.
      if (now - s.lastSeenAt > this.offlineAfterMs && now - s.lastSeenAt <= this.sessionTtlMs) {
        const doomedIds = new Set<string>();
        for (const j of s.queue) doomedIds.add(j.id);
        for (const [id, p] of Array.from(this.pending.entries())) {
          if (p.sessionKey !== key && !doomedIds.has(id)) continue;
          clearTimeout(p.timer);
          this.pending.delete(id);
          doomedIds.add(id);
          p.reject(new ClientRouteError("client_offline", `client_offline: session "${key}" is offline before job "${p.kind}" completed (is the loader still polling /poll?)`));
        }
        if (doomedIds.size > 0) s.queue = s.queue.filter((j) => !doomedIds.has(j.id));
      }
      if (now - s.lastSeenAt <= this.sessionTtlMs) continue;
      dbg("prune session", key, "idleMs=", now - s.lastSeenAt);
      if (s.pollTimer) { clearTimeout(s.pollTimer); s.pollTimer = null; }
      const w = s.waiter;
      s.waiter = null;
      if (w) { try { w(null); } catch { /* client already gone */ } }
      for (const j of s.queue) {
        const p = this.pending.get(j.id);
        if (!p) continue;
        clearTimeout(p.timer);
        this.pending.delete(j.id);
        p.reject(new ClientRouteError("client_offline", `client_offline: session "${key}" expired before job "${j.kind}" could be delivered`));
      }
      s.queue = [];
      // Delivered-but-unanswered jobs targeted at this session: reject now
      // instead of hanging until their (possibly much longer) job timeout.
      for (const [id, p] of Array.from(this.pending.entries())) {
        if (p.sessionKey !== key) continue;
        clearTimeout(p.timer);
        this.pending.delete(id);
        p.reject(new ClientRouteError("client_offline", `client_offline: session "${key}" expired before job "${p.kind}" completed`));
      }
      // Global capability report must not outlive its owning session.
      if (s.capabilities && this.capabilities === s.capabilities) this.capabilities = null;
      if (this.lastTouchedKey === key) this.lastTouchedKey = null;
      this.sessions.delete(key);
      if (this.selectedClientKey === key) this.selectedClientKey = null;
      this.notifyAttachmentWaiters();
    }
  }

  private toClientEntry(s: Session, now: number, activeKey: string | null): ClientEntry {
    const connected = this.isConnected(s, now);
    const caps = s.capabilities;
    return {
      clientKey: s.key,
      baseClientKey: s.baseClientKey,
      executor: caps?.executor ?? null,
      executorVersion: s.executorVersion,
      pid: s.pid,
      state: connected ? "connected" : "offline",
      ready: connected && caps !== null,
      connected,
      active: activeKey !== null && s.key === activeKey,
      selected: this.selectedClientKey === s.key,
      firstSeenAt: new Date(s.firstSeenAt).toISOString(),
      lastSeenAt: new Date(s.lastSeenAt).toISOString(),
      lastPollAt: s.lastPollAt !== null ? new Date(s.lastPollAt).toISOString() : null,
      pendingJobs: s.pendingCount,
      queuedJobs: s.queue.length,
      capabilitiesScannedAt: caps?.scannedAt ?? null,
      // Additive attachment detail only for sessions whose loader has polled
      // (keeps the pinned entry key set unchanged otherwise; see ClientEntry).
      ...(s.pollCount > 0
        ? {
            attached: connected,
            heartbeatAt: new Date(s.lastSeenAt).toISOString(),
            heartbeatAgeMs: Math.max(0, now - s.lastSeenAt),
            pollCount: s.pollCount,
            heartbeatCount: s.heartbeatCount,
          }
        : {}),
      game: s.game ?? null,
      // Additive protocol fields: omitted unless the client reported a header,
      // so the pinned statusClients entry key set stays unchanged otherwise.
      ...(s.protocolVersion !== null ? { protocolVersion: s.protocolVersion } : {}),
      ...(s.protocolStale ? { protocolStale: true } : {}),
      ...(s.alias !== null ? { alias: s.alias } : {}),
    };
  }

  private buildClientEntries(now: number, activeKey: string | null): ClientEntry[] {
    const entries: ClientEntry[] = [];
    for (const s of this.sessions.values()) entries.push(this.toClientEntry(s, now, activeKey));
    entries.sort((a, b) => (a.lastSeenAt < b.lastSeenAt ? 1 : a.lastSeenAt > b.lastSeenAt ? -1 : 0));
    return entries;
  }

  // Auth decision: a token is ALWAYS active now (ROBLOX_MCP_TOKEN env /
  // BridgeOptions.token override, else a random per-process token persisted
  // to <state dir>/bridge-token on start()). EVERY route requires it via a
  // timing-safe x-roblox-mcp-token compare, including /health (its client
  // list is not public). The single bootstrap exception is GET /loader.lua
  // for loopback non-browser requests, which is how the token reaches the
  // loader (see handle()); Host/Origin validation still runs first there.
  private authorized(req: IncomingMessage): boolean {
    if (!this.token) return true;
    const raw = req.headers[TOKEN_HEADER];
    const presented = Array.isArray(raw) ? raw[0] : raw;
    if (typeof presented !== "string" || presented.length === 0) return false;
    return timingSafeTokenEqual(presented, this.token);
  }

  /**
   * Host/Origin validation, BEFORE auth on every route. Roblox executor
   * request() sends no Origin, so any Origin header (or Sec-Fetch-Site
   * cross-site/same-site) is a browser and is rejected; Host must be exactly
   * 127.0.0.1:<port> or localhost:<port>; non-loopback remote addresses are
   * rejected. Returns null when valid, else {code, message}.
   */
  private hostOriginRejection(req: IncomingMessage): { code: string; message: string } | null {
    const remote = req.socket?.remoteAddress;
    if (typeof remote === "string" && remote.length > 0) {
      const loopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
      if (!loopback) return { code: "non_loopback_rejected", message: `non-loopback remote address rejected: ${remote}` };
    }
    const origin = req.headers["origin"];
    const originVal = Array.isArray(origin) ? origin[0] : origin;
    if (typeof originVal === "string" && originVal.trim().length > 0) {
      return { code: "browser_origin_rejected", message: "browser Origin header rejected (the loader sends no Origin)" };
    }
    const fetchSiteRaw = req.headers["sec-fetch-site"];
    const fetchSite = (Array.isArray(fetchSiteRaw) ? fetchSiteRaw[0] : fetchSiteRaw)?.trim().toLowerCase();
    if (fetchSite === "cross-site" || fetchSite === "same-site") {
      return { code: "browser_origin_rejected", message: `browser Sec-Fetch-Site: ${fetchSite} rejected (the loader sends no Sec-Fetch-Site)` };
    }
    const hostRaw = req.headers["host"];
    const host = (Array.isArray(hostRaw) ? hostRaw[0] : hostRaw)?.trim().toLowerCase();
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) {
      return { code: "browser_origin_rejected", message: `Host must be 127.0.0.1:${this.port} or localhost:${this.port} (got ${host ?? "(missing)"})` };
    }
    return null;
  }

  private sendJson(res: ServerResponse, code: number, body: unknown, extraHeaders?: Record<string, string>): void {
    const data = JSON.stringify(body);
    res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...(extraHeaders ?? {}) });
    res.end(data);
  }

  /**
   * Client key carried by a request: header X-Roblox-Mcp-Client-Key wins,
   * else ?client_key=. Empty/absent -> null (legacy behaviour).
   */
  private requestClientKey(req: IncomingMessage, url: URL): string | null {
    const rawHeader = req.headers[CLIENT_KEY_HEADER];
    const header = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (typeof header === "string" && header.trim().length > 0) return header.trim();
    const query = url.searchParams.get("client_key");
    return query && query.trim().length > 0 ? query.trim() : null;
  }

  /** Response headers advertising the bridge protocol version + additive handshake. */
  private protocolHeaders(): Record<string, string> {
    const hs = this.handshakeFields();
    const loaderVersion = this.readLoaderVersion();
    const serverVersion = this.readServerVersion();
    return {
      "X-Roblox-Mcp-Protocol": BRIDGE_PROTOCOL_VERSION,
      "X-Roblox-Mcp-Auth-Mode": hs.authMode,
      "X-Roblox-Mcp-Features": hs.features.join(","),
      "X-Roblox-Mcp-Changelog": PROTOCOL_CHANGELOG.map((c) => `${c.version}:${c.changes.length}changes`).join(";"),
      ...(loaderVersion ? { [LOADER_VERSION_HEADER]: loaderVersion } : {}),
      ...(serverVersion ? { [SERVER_VERSION_HEADER]: serverVersion } : {}),
    };
  }

  /** Loader version parsed from the on-disk loader anchor, cached frozen for process lifetime (null = omit). */
  private readLoaderVersion(): string | null {
    if (this.cachedLoaderVersion !== undefined) return this.cachedLoaderVersion;
    let v: string | null = null;
    try {
      const p = this.loaderPath();
      if (p) v = parseLoaderVersion(readFileSync(p, "utf8"));
    } catch { v = null; }
    this.cachedLoaderVersion = v;
    return v;
  }

  /** Server version from package.json at runtime (never a TS literal), cached frozen; malformed -> null (omit). */
  private readServerVersion(): string | null {
    if (this.cachedServerVersion !== undefined) return this.cachedServerVersion;
    let v: string | null = null;
    try {
      const here = dirname(fileURLToPath(import.meta.url)); // dist/ or src/
      const candidates = [
        resolve(here, "../../package.json"),
        resolve(here, "../package.json"),
        resolve(process.cwd(), "package.json"),
        resolve(process.cwd(), "../package.json"),
      ];
      for (const c of candidates) {
        if (!existsSync(c)) continue;
        const parsed = JSON.parse(readFileSync(c, "utf8")) as { version?: unknown };
        if (typeof parsed.version === "string" && SERVER_VERSION_RE.test(parsed.version)) v = parsed.version;
        break; // first existing wins; malformed -> omit
      }
    } catch { v = null; }
    this.cachedServerVersion = v;
    return v;
  }

  private async readBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      size += buf.length;
      if (size > MAX_BODY) throw new Error("request body too large");
      chunks.push(buf);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    if (!text.trim()) return {};
    return JSON.parse(text) as unknown;
  }

  private loaderPath(): string | null {
    return this.assetPath("loader.lua");
  }

  private polyfillsPath(): string | null {
    return this.assetPath("polyfills.lua");
  }

  /** Same resolution pattern as loaderPath, for any roblox/<file> asset. */
  private assetPath(file: string): string | null {
    const here = dirname(fileURLToPath(import.meta.url)); // dist/ or src/
    const candidates = [
      resolve(here, "../../roblox", file),
      resolve(here, "../roblox", file),
      resolve(process.cwd(), "roblox", file),
      resolve(process.cwd(), "../roblox", file),
    ];
    for (const c of candidates) if (existsSync(c)) return c;
    return null;
  }

  // VfsError -> HTTP mapping (documented): not_found -> 404; every other code
  // (invalid_path, traversal, too_large, is_dir, not_dir, io) -> 400.
  // Body shape is always { ok:false, code, message, error:message }.
  private sendVfsError(res: ServerResponse, e: unknown): void {
    if (e instanceof VfsError) {
      const status = e.code === "not_found" ? 404 : 400;
      this.sendJson(res, status, { ok: false, code: e.code, message: e.message, error: e.message });
      return;
    }
    const msg = e instanceof Error ? e.message : String(e);
    this.sendJson(res, 400, { ok: false, code: "io", message: msg, error: msg });
  }

  private async clipExec(file: string, args: string[], input?: string): Promise<ClipboardExecResult> {
    return this.clipboardExecFn(file, args, { timeoutMs: 15_000, maxBuffer: 64 * 1024 * 1024, ...(input !== undefined ? { input } : {}) });
  }

  private clipboardError(res: ServerResponse, status: number, code: string, message: string): void {
    this.sendJson(res, status, { ok: false, code, message, error: message });
  }

  private async handleClipboardRoute(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const platform = this.clipboardPlatform;
    if (platform !== "win32") {
      this.clipboardError(res, 503, "unsupported_platform", `clipboard is win32-only; platform "${platform}" is not supported`);
      return;
    }
    const isGet = (req.method ?? "GET") === "GET";
    let text = "";
    if (!isGet) {
      let body: unknown;
      try { body = await this.readBody(req); } catch (e) {
        this.clipboardError(res, 400, "invalid_argument", e instanceof Error ? e.message : String(e)); return;
      }
      const rec = (body ?? {}) as Record<string, unknown>;
      if (typeof rec.text !== "string") { this.clipboardError(res, 400, "invalid_argument", "clipboard text must be a string"); return; }
      text = rec.text;
      if (Buffer.byteLength(text, "utf8") > CLIPBOARD_MAX_BYTES) { this.clipboardError(res, 413, "too_large", `clipboard text exceeds ${CLIPBOARD_MAX_BYTES} bytes`); return; }
    }
    try {
      if (isGet) {
          const script = ["$clipText = Get-Clipboard -Raw", "if ($null -eq $clipText) { $clipText = '' }", "[pscustomobject]@{ ok = $true; text = [string]$clipText } | ConvertTo-Json -Compress"].join("\n");
          const r = await this.clipExec("powershell.exe", powerShellArgs(script));
          if (r.exitCode !== 0) { this.clipboardError(res, 502, "clipboard_failed", `Get-Clipboard failed (exit ${r.exitCode}): ${(r.stderr || r.stdout).trim().slice(0, 500)}`); return; }
          let parsed: Record<string, unknown> = {};
          try { parsed = JSON.parse(r.stdout.trim()) as Record<string, unknown>; } catch { this.clipboardError(res, 502, "clipboard_failed", "Get-Clipboard produced invalid JSON"); return; }
          this.sendJson(res, 200, { ok: true, text: typeof parsed.text === "string" ? parsed.text : "" }); return;
        }
        const script = [`Set-Clipboard -Value ${psQuote(text)}`, "[pscustomobject]@{ ok = $true } | ConvertTo-Json -Compress"].join("\n");
        const r = await this.clipExec("powershell.exe", powerShellArgs(script));
        if (r.exitCode !== 0) { this.clipboardError(res, 502, "clipboard_failed", `Set-Clipboard failed (exit ${r.exitCode}): ${(r.stderr || r.stdout).trim().slice(0, 500)}`); return; }
      this.sendJson(res, 200, { ok: true }); return;
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err?.code === "ENOENT") this.clipboardError(res, 503, "unsupported_platform", `clipboard tool unavailable: ${err.message}`);
      else this.clipboardError(res, 502, "clipboard_failed", err instanceof Error ? err.message : String(e));
    }
  }

  /**
   * /fs/* handler. `clientKey` (query ?client_key= or header
   * X-Roblox-Mcp-Client-Key) selects a per-client sandbox rooted at
   * <vfsRoot>/<sanitized key>; without a key the legacy single root is used
   * (back-compat with existing /fs callers and tests).
   */
  private async handleFsRoute(res: ServerResponse, path: string, body: unknown, clientKey: string | null): Promise<void> {
    const rec = (body ?? {}) as Record<string, unknown>;
    const p = typeof rec.path === "string" ? rec.path : (rec.path as unknown);
    const content = typeof rec.content === "string" ? rec.content : (rec.content as unknown);
    const vfs = this.vfsForClient(clientKey);
    try {
      switch (path) {
        case "/fs/read": {
          const text = await vfs.readfile(p as string);
          this.sendJson(res, 200, { ok: true, content: text });
          return;
        }
        case "/fs/write": {
          await vfs.writefile(p as string, content as string);
          this.sendJson(res, 200, { ok: true });
          return;
        }
        case "/fs/append": {
          await vfs.appendfile(p as string, content as string);
          this.sendJson(res, 200, { ok: true });
          return;
        }
        case "/fs/list": {
          const entries = await vfs.listfiles(p === undefined ? "" : (p as string));
          this.sendJson(res, 200, { ok: true, entries });
          return;
        }
        case "/fs/stat": {
          const isfile = await vfs.isfile(p as string);
          const isfolder = isfile ? false : await vfs.isfolder(p as string);
          this.sendJson(res, 200, { ok: true, isfile, isfolder });
          return;
        }
        case "/fs/mkdir": {
          await vfs.makefolder(p as string);
          this.sendJson(res, 200, { ok: true });
          return;
        }
        case "/fs/remove": {
          const recursive = typeof rec.recursive === "boolean" ? rec.recursive : undefined;
          if (await vfs.isfolder(p as string)) {
            await vfs.delfolder(p as string, recursive === undefined ? {} : { recursive });
          } else {
            await vfs.delfile(p as string);
          }
          this.sendJson(res, 200, { ok: true });
          return;
        }
        default:
          this.sendJson(res, 404, { ok: false, code: "not_found", message: `not found: POST ${path}`, error: `not found: POST ${path}` });
          return;
      }
    } catch (e) {
      this.sendVfsError(res, e);
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;
      const method = req.method ?? "GET";
      // Host/Origin validation BEFORE auth on all routes (incl. /loader.lua).
      const rejection = this.hostOriginRejection(req);
      if (rejection) {
        this.sendJson(res, 403, { ok: false, code: rejection.code, error: rejection.code, message: rejection.message });
        return;
      }
      // GET /loader.lua is the token bootstrap: loopback non-browser
      // requests (already Host/Origin/remote-validated above) receive the
      // substituted loader even without presenting the token yet. Every
      // other route requires the timing-safe token check.
      const isLoaderBootstrap = method === "GET" && path === "/loader.lua";
      if (!isLoaderBootstrap && !this.authorized(req)) {
        this.sendJson(res, 401, {
          ok: false,
          code: "unauthorized",
          error: "invalid or missing x-roblox-mcp-token",
          hint: "fetch the served loader from GET /loader.lua on this bridge (its copy embeds the per-session token as __ROBLOX_MCP_BRIDGE_TOKEN__ substitution) and execute that copy; the raw roblox/loader.lua on disk keeps the placeholder and fails closed",
        });
        return;
      }

      if (method === "GET" && path === "/health") {
        this.sendJson(res, 200, {
          ok: true,
          ...this.clientStatus(),
          ...this.handshakeFields(),
          pid: process.pid,
          lockNonce: this.lockNonce,
          ...(this.token ? { tokenHash: tokenHashOf(this.token) } : {}),
          // Additive: present (true) only when an McpServer is attached to /mcp.
          ...(this.mcpServer ? { mcpHttp: true } : {}),
        }, this.protocolHeaders());
        return;
      }
      if (path === "/mcp") {
        // MCP Streamable HTTP. Host/Origin (403) and token (401) guards above
        // already ran; the loader-bootstrap exception does not apply here.
        await this.handleMcpRoute(req, res);
        return;
      }
      if (method === "GET" && path === "/wait-for-client") {
        // Long-poll session-start surface: hold the request until a client
        // attaches (or the deadline passes) instead of busy-polling /health.
        // Params: timeoutMs (default 30000), ready=1, attached=1,
        // client_key=..., pollIntervalMs=... Always 200 once answered;
        // honesty is in {connected, timedOut, client:null}.
        const bad = (msg: string): void => { this.sendJson(res, 400, { ok: false, code: "invalid_argument", message: msg, error: msg }); };
        const timeoutRaw = url.searchParams.get("timeoutMs");
        const timeoutMs = timeoutRaw === null ? DEFAULT_JOB_TIMEOUT_MS : Number(timeoutRaw);
        if (!Number.isFinite(timeoutMs) || timeoutMs < 0) { bad(`wait-for-client: timeoutMs must be a finite number >= 0 (got ${JSON.stringify(timeoutRaw)})`); return; }
        const intervalRaw = url.searchParams.get("pollIntervalMs");
        const pollIntervalMs = intervalRaw === null ? undefined : Number(intervalRaw);
        if (pollIntervalMs !== undefined && (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0)) { bad(`wait-for-client: pollIntervalMs must be a positive number (got ${JSON.stringify(intervalRaw)})`); return; }
        const truthy = (v: string | null): boolean => v === "1" || v === "true";
        const clientKey = url.searchParams.get("client_key");
        try {
          const result = await this.waitForClient({
            timeoutMs,
            ...(clientKey ? { clientKey } : {}),
            ...(truthy(url.searchParams.get("ready")) ? { requireReady: true } : {}),
            ...(truthy(url.searchParams.get("attached")) ? { requireAttached: true } : {}),
            ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
          });
          this.sendJson(res, 200, {
            ok: true,
            connected: result.connected,
            timedOut: result.timedOut,
            aborted: result.aborted,
            closed: result.closed,
            waitedMs: result.waitedMs,
            client: result.client,
            clients: result.status.clients,
            attachment: result.status.attachment,
            protocolVersion: BRIDGE_PROTOCOL_VERSION,
            port: this.port,
          }, this.protocolHeaders());
        } catch (e) {
          bad(e instanceof Error ? e.message : String(e));
        }
        return;
      }
      if (method === "GET" && path === "/loader.lua") {
        const p = this.loaderPath();
        if (!p) { this.sendJson(res, 404, { ok: false, error: "roblox/loader.lua not found; check the loader exists at <project>/roblox/loader.lua and restart the server" }); return; }
        // Served copy ONLY: substitute the active token for the placeholder.
        // The file on disk keeps __ROBLOX_MCP_BRIDGE_TOKEN__ (no secret at
        // rest in the repo), so a pasted raw loader presents no/wrong token
        // and fails closed with the 401 re-fetch hint above.
        let text = readFileSync(p, "utf8");
        if (this.token) {
          // Anchored substitution: rewrite ONLY the const assignment
          // (`local BRIDGE_TOKEN = "<placeholder>"`), never every mention —
          // prose/hint strings keep the literal placeholder, and the loader's
          // placeholder guard (built by concatenation) can never be corrupted.
          const needle = `local BRIDGE_TOKEN = "${TOKEN_PLACEHOLDER}"`;
          const ni = text.indexOf(needle);
          if (ni >= 0) {
            text = text.slice(0, ni) + `local BRIDGE_TOKEN = "${this.token}"` + text.slice(ni + needle.length);
          } else {
            const fi = text.indexOf(TOKEN_PLACEHOLDER);
            if (fi >= 0) text = text.slice(0, fi) + this.token + text.slice(fi + TOKEN_PLACEHOLDER.length);
          }
        }
        // Served copy ONLY: rewrite the port in the BRIDGE_URL assignment to
        // the port this bridge actually bound, so a non-default
        // ROBLOX_MCP_PORT works straight from GET /loader.lua with no manual
        // loader edit (anchored to the const assignment, first occurrence).
        text = text.replace(/(local BRIDGE_URL = "http:\/\/127\.0\.0\.1:)\d+(")/, `$1${this.port}$2`);
        // Served text wins: parse its anchor and freeze it as the cached loader
        // version so this response and later polls agree (substitution never
        // touches the anchor line), even if the cache computed null earlier.
        const servedLoaderVersion = parseLoaderVersion(text);
        this.cachedLoaderVersion = servedLoaderVersion;
        const data = Buffer.from(text, "utf8");
        const loaderHeaders = this.protocolHeaders();
        if (servedLoaderVersion) loaderHeaders[LOADER_VERSION_HEADER] = servedLoaderVersion;
        res.writeHead(200, { "content-type": "text/x-lua", "content-length": data.length, ...loaderHeaders });
        res.end(data);
        return;
      }
      if (method === "GET" && path === "/polyfills.lua") {
        const p = this.polyfillsPath();
        if (!p) { this.sendJson(res, 404, { ok: false, code: "not_found", error: "roblox/polyfills.lua not found; check the polyfill pack exists at <project>/roblox/polyfills.lua and restart the server" }); return; }
        const data = readFileSync(p);
        res.writeHead(200, { "content-type": "text/x-lua", "content-length": data.length });
        res.end(data);
        return;
      }
      if (method === "POST" && path === "/proxy/http") {
        const body = await this.readBody(req);
        const rec = (body ?? {}) as Record<string, unknown>;
        try {
          const proxied = await handleProxyRequest(
            {
              method: rec.method as string,
              url: rec.url as string,
              ...(rec.headers !== undefined ? { headers: rec.headers as Record<string, string> } : {}),
              ...(rec.body !== undefined ? { body: rec.body as string } : {}),
            },
            { timeoutMs: 15_000, allowPrivateHosts: false, ...(this.proxyFetchFn ? { fetchFn: this.proxyFetchFn } : {}) },
          );
          this.sendJson(res, 200, { ok: true, ...proxied });
        } catch (e) {
          if (e instanceof ProxyError) {
            this.sendJson(res, 400, { ok: false, code: e.code, message: e.message, error: e.message });
          } else {
            const msg = e instanceof Error ? e.message : String(e);
            this.sendJson(res, 400, { ok: false, code: "invalid_proxy_request", message: msg, error: msg });
          }
        }
        return;
      }
      if (path === "/clipboard" && (method === "POST" || method === "GET")) {
        await this.handleClipboardRoute(req, res);
        return;
      }
      if (method === "POST" && (path === "/fs/read" || path === "/fs/write" || path === "/fs/append" || path === "/fs/list" || path === "/fs/stat" || path === "/fs/mkdir" || path === "/fs/remove")) {
        await this.handleFsRoute(res, path, await this.readBody(req), this.requestClientKey(req, url));
        return;
      }
      if (method === "GET" && path === "/capabilities") {
        this.sendJson(res, 200, { ok: true, capabilities: this.capabilities, ...this.handshakeFields() }, this.protocolHeaders());
        return;
      }
      if (method === "POST" && path === "/capabilities") {
        const body = await this.readBody(req);
        const bodyRec = (body ?? {}) as Record<string, unknown>;
        const bodyKey = typeof bodyRec.client_key === "string" && bodyRec.client_key.trim().length > 0 ? bodyRec.client_key.trim() : null;
        const key = bodyKey ?? this.requestClientKey(req, url);
        const report = this.setCapabilities(body);
        let session: Session | null = null;
        if (key) session = this.touch(key, Date.now(), false, { executor: report.executor ?? null, capabilities: report });
        else this.touch(null);
        this.noteProtocol(session, this.inboundProtocol(req));
        if (session) {
          session.capabilities = report;
          const exVer = extractExecutorVersion(report);
          if (exVer !== null) session.executorVersion = exVer;
          if (typeof bodyRec.pid === "number" && Number.isFinite(bodyRec.pid)) session.pid = bodyRec.pid;
 // loaders that report game identity in the capability body populate clients[].game.
          const capGame = extractGameIdentity(bodyRec);
          if (capGame !== null) session.game = mergeGameIdentity(session.game, capGame);
        }
        this.emitClientEvent({
          type: "capabilities",
          clientKey: key ?? "",
          executor: report.executor ?? null,
          scanVersion: computeScanVersion(report),
          capabilities: report,
          raw: body,
        });
        this.sendJson(res, 200, { ok: true, capabilities: report, ...this.handshakeFields() }, this.protocolHeaders());
        return;
      }
      if (method === "POST" && path === "/log") {
        const body = (await this.readBody(req)) as Record<string, unknown>;
        this.addLog(typeof body.level === "string" ? body.level : "info", typeof body.message === "string" ? body.message : JSON.stringify(body));
        this.captureSaveinstanceProgress(body.message);
        const key = typeof body.client_key === "string" && body.client_key.trim().length > 0 ? body.client_key : null;
        const session = this.touch(key);
        this.noteProtocol(session, this.inboundProtocol(req));
        if (session && typeof body.pid === "number" && Number.isFinite(body.pid)) session.pid = body.pid;
        this.sendJson(res, 200, { ok: true }, this.protocolHeaders());
        return;
      }
      if (method === "POST" && path === "/result") {
        const body = (await this.readBody(req)) as JobResult & Record<string, unknown>;
        this.counters.bytesInApprox += Bridge.approxJsonBytes(body);
        const id = typeof body.id === "string" ? body.id : "";
        const pending = this.pending.get(id);
        const bodyKey = typeof body.client_key === "string" && body.client_key.trim().length > 0 ? body.client_key : null;
        dbg("result POST id=", id.slice(0, 8), "pending=", !!pending, "ok=", body.ok, "client_key=", bodyKey ?? "(none)");
        // touch on any result (client is alive)
        let session: Session | null = null;
        if (bodyKey) session = this.touch(bodyKey);
        else this.touch(null);
        if (session && typeof body.pid === "number" && Number.isFinite(body.pid)) session.pid = body.pid;
        if (!pending) { this.sendJson(res, 404, { ok: false, error: `unknown or expired job id ${id}` }); return; }
        clearTimeout(pending.timer);
        this.pending.delete(id);
        this.releaseDelivered(pending);
        const result: JobResult = { id, ok: !!body.ok, value: body.value, error: typeof body.error === "string" ? body.error : undefined, logs: body.logs };
        if (pending.kind === "scan" && result.ok && result.value && typeof result.value === "object") {
          try {
            const report = this.setCapabilities(result.value);
            const capSession = (pending.sessionKey ? this.sessions.get(pending.sessionKey) : null) ?? session;
            if (capSession) capSession.capabilities = report;
            this.notifyAttachmentWaiters();
          } catch { /* keep raw result */ }
        }
        if (Array.isArray(body.logs)) for (const l of body.logs as unknown[]) {
          this.addLog("info", typeof l === "string" ? l : JSON.stringify(l));
          this.captureSaveinstanceProgress(l);
        }
 // learn the session's game identity from game_info / join / server_hop results.
        if (result.ok && result.value !== null && typeof result.value === "object") {
          const resGame = extractGameIdentity(result.value);
          const target = (pending.sessionKey ? this.sessions.get(pending.sessionKey) : null) ?? session;
          if (resGame !== null && target) target.game = mergeGameIdentity(target.game, resGame);
        }
        if (result.ok) this.counters.jobsCompleted += 1; else this.counters.jobsFailed += 1;
        pending.resolve(result);
        // B7: an ok shutdown result is definitive - expire that session now
        // (via the normal prune path) instead of showing it active/connected
        // until offlineAfterMs elapses with no further polls to correct it.
        if (pending.kind === "shutdown" && result.ok) {
          const shutKey = pending.sessionKey ?? session?.key ?? null;
          const shutSession = shutKey !== null ? this.sessions.get(shutKey) : undefined;
          if (shutSession) {
            shutSession.lastSeenAt = Date.now() - this.sessionTtlMs - 1;
            this.pruneSessions(Date.now());
          }
        }
        this.sendJson(res, 200, { ok: true });
        return;
      }
      if (method === "GET" && path === "/poll") {
        const now = Date.now();
        this.counters.pollsReceived += 1;
        this.pruneSessions(now);
        const rawKey = url.searchParams.get("client_key");
        const key = rawKey && rawKey.trim().length > 0 ? rawKey : "unknown";
        const session = this.touch(key, now, true);
        if (!session) { this.sendJson(res, 500, { ok: false, error: "poll session registration failed" }); return; }
        this.noteProtocol(session, this.inboundProtocol(req));
        const pidParam = Number(url.searchParams.get("pid") ?? "");
        if (Number.isFinite(pidParam) && pidParam > 0) session.pid = pidParam;
        // Per-session delivery: only jobs targeted at this session (or legacy untargeted jobs).
        let job: BridgeJob | undefined = session.queue.shift();
        if (!job) job = this.legacyQueue.shift();
        dbg("poll entry", key, "delivered=", job ? `${job.kind}@${job.id.slice(0, 8)}` : "none", "queued=", session.queue.length + this.legacyQueue.length);
        if (job) {
          this.markDelivered(job, session);
          this.sendJson(res, 200, job, this.protocolHeaders());
          return;
        }
        // Per-session waiter: a new poll from the SAME session replaces its previous
        // waiter (204); polls from other sessions are independent.
        if (session.waiter) {
          const old = session.waiter;
          session.waiter = null;
          if (session.pollTimer) { clearTimeout(session.pollTimer); session.pollTimer = null; }
          old(null);
        }
        await new Promise<void>((done) => {
          let finished = false;
          let timer: NodeJS.Timeout | null = null;
          const finish = (jobOrNull: BridgeJob | null) => {
            if (finished) return;
            finished = true;
            dbg("poll finish", key, "job=", jobOrNull ? jobOrNull.kind : "null(timeout/close)");
            if (session.waiter === waiter) session.waiter = null;
            // Identity-guarded: a stale finish must not clear a newer waiter's timer.
            if (timer !== null && session.pollTimer === timer) { clearTimeout(timer); session.pollTimer = null; }
            if (jobOrNull) this.markDelivered(jobOrNull, session);
            if (!res.writableEnded && !res.destroyed) {
              try {
                if (jobOrNull) this.sendJson(res, 200, jobOrNull, this.protocolHeaders());
                else { res.writeHead(204, this.protocolHeaders()); res.end(); }
              } catch { /* client already gone */ }
            }
            done();
          };
          const waiter = (jobOrNull: BridgeJob | null) => finish(jobOrNull);
          session.waiter = waiter;
          timer = setTimeout(() => finish(null), POLL_MS);
          session.pollTimer = timer;
          if (typeof timer.unref === "function") timer.unref();
          // Client disconnect only: never abandon a response the client is
          // still waiting on (executor request() calls may have no timeout,
          // so a hanging response would wedge the loader thread forever).
          res.on("close", () => { if (!res.writableEnded) finish(null); });
        });
        return;
      }
      this.sendJson(res, 404, { ok: false, error: `not found: ${method} ${path}` });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!res.headersSent) this.sendJson(res, 400, { ok: false, error: msg });
      else res.end();
    }
  }
}

export function createBridge(port?: number, opts?: BridgeOptions): Bridge {
  return new Bridge(port, opts);
}
export default Bridge;
