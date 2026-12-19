// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Per-client token-bucket rate limiting for high-impact input/remote tools.
 *
 * Gated tools: remote_fire, network_fire, click, type_text, key_press.
 * Buckets are keyed by clientKey (per-clientKey, as required); a refused call
 * returns { ok:false, code:"rate_limited", retryAfterMs } and the tool handler
 * is never invoked, so nothing is dispatched to the client.
 *
 * Caps are environment-configurable and resolved dynamically per call so tests
 * can lower them without re-registering tools. Defaults are generous enough
 * not to trip existing suites (capacity 30, refill 15 tokens/sec).
 *
 * Recognised env vars (first match wins):
 *   Disable:        ROBLOX_MCP_RATE_LIMIT_DISABLED=1|true
 *   JSON config:    ROBLOX_MCP_RATE_LIMIT={"capacity":5,"refillPerSec":2}
 *   Capacity:       ROBLOX_MCP_RATE_LIMIT_CAPACITY, ..._BURST, ..._MAX,
 *                   ROBLOX_MCP_RATE_LIMIT (numeric), ROBLOX_RATE_LIMIT_*
 *   Refill/sec:     ROBLOX_MCP_RATE_LIMIT_REFILL_PER_SEC,
 *                   ROBLOX_MCP_RATE_LIMIT_REFILL_PER_SECOND,
 *                   ROBLOX_MCP_RATE_LIMIT_REFILL_RATE, ..._RPS, ..._REFILL,
 *                   ROBLOX_RATE_LIMIT_*
 *   Refill ms/token:ROBLOX_MCP_RATE_LIMIT_REFILL_MS
 *   Window:         ROBLOX_MCP_RATE_LIMIT_WINDOW_MS (capacity tokens/window),
 *                   ROBLOX_MCP_RATE_LIMIT_PER_MINUTE / _RPM
 *   Per-tool:       ROBLOX_MCP_RATE_LIMIT_<TOOL>_CAPACITY / _REFILL_PER_SEC
 *                   (TOOL uppercased, e.g. REMOTE_FIRE)
 */

export const RATE_LIMITED_TOOLS: ReadonlySet<string> = new Set([
  "remote_fire",
  "network_fire",
  "click",
  "type_text",
  "key_press",
]);

export interface RateLimitConfig {
  enabled: boolean;
  /** Maximum burst size (tokens). */
  capacity: number;
  /** Tokens replenished per second. */
  refillPerSec: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  /** Present when allowed === false: milliseconds until a token is available. */
  retryAfterMs?: number;
  /** Remaining whole tokens after this decision. */
  remaining: number;
  /** Effective bucket capacity. */
  limit: number;
}

const DEFAULT_CAPACITY = 30;
const DEFAULT_REFILL_PER_SEC = 15;

function readNum(env: Record<string, string | undefined>, names: string[]): number | undefined {
  for (const name of names) {
    const raw = env[name];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed === "") continue;
    const n = Number(trimmed);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function readJson(env: Record<string, string | undefined>, names: string[]): Record<string, unknown> | undefined {
  for (const name of names) {
    const raw = env[name];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* ignore malformed JSON, fall through */ }
  }
  return undefined;
}

function posNum(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

/** Resolve the rate-limit config from env, optionally per tool. */
export function rateLimitConfigFromEnv(tool: string, env: Record<string, string | undefined> = process.env): RateLimitConfig {
  const disabled = env.ROBLOX_MCP_RATE_LIMIT_DISABLED ?? env.ROBLOX_RATE_LIMIT_DISABLED;
  if (disabled === "1" || String(disabled).toLowerCase() === "true") {
    return { enabled: false, capacity: DEFAULT_CAPACITY, refillPerSec: DEFAULT_REFILL_PER_SEC };
  }
  const toolEnv = tool.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const prefixes = ["ROBLOX_MCP_RATE_LIMIT", "ROBLOX_RATE_LIMIT"];
  const globalNames = (suffix: string): string[] => prefixes.flatMap((p) => [`${p}_${suffix}`, `${p}${suffix}`]);
  const toolNames = (suffix: string): string[] => prefixes.map((p) => `${p}_${toolEnv}_${suffix}`);

  const json = readJson(env, [...prefixes]);
  let capacity = DEFAULT_CAPACITY;
  let refillPerSec = DEFAULT_REFILL_PER_SEC;
  if (json) {
    const c = posNum(json.capacity ?? json.burst ?? json.max ?? json.limit);
    if (c !== undefined) capacity = c;
    const r = posNum(json.refillPerSec ?? json.refillPerSecond ?? json.refillRate ?? json.rps ?? json.refill);
    if (r !== undefined) refillPerSec = r;
    const windowMs = posNum(json.windowMs ?? json.window_ms);
    if (windowMs !== undefined) refillPerSec = capacity / (windowMs / 1000);
  }

  // Numeric global ROBLOX_MCP_RATE_LIMIT / ROBLOX_RATE_LIMIT also acts as capacity.
  for (const p of prefixes) {
    const raw = env[p];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("{")) continue;
    const n = Number(trimmed);
    if (Number.isFinite(n) && n > 0) capacity = n;
  }

  const capGlobal = readNum(env, [
    ...globalNames("CAPACITY"),
    ...globalNames("BURST"),
    ...globalNames("MAX"),
    ...globalNames("MAX_REQUESTS"),
  ]);
  if (capGlobal !== undefined && capGlobal > 0) capacity = capGlobal;

  const refill = readNum(env, [
    ...globalNames("REFILL_PER_SEC"),
    ...globalNames("REFILL_PER_SECOND"),
    ...globalNames("REFILL_RATE"),
    ...globalNames("RPS"),
    ...globalNames("REFILL"),
  ]);
  if (refill !== undefined && refill > 0) refillPerSec = refill;

  const refillMs = readNum(env, [...globalNames("REFILL_MS"), ...globalNames("REFILL_INTERVAL_MS")]);
  if (refillMs !== undefined && refillMs > 0) refillPerSec = 1000 / refillMs;

  const windowMs = readNum(env, [...globalNames("WINDOW_MS")]);
  if (windowMs !== undefined && windowMs > 0) refillPerSec = capacity / (windowMs / 1000);

  const perMin = readNum(env, [...globalNames("PER_MINUTE"), ...globalNames("PER_MIN"), ...globalNames("RPM")]);
  if (perMin !== undefined && perMin > 0) refillPerSec = perMin / 60;

  // Per-tool overrides.
  const capTool = readNum(env, [...toolNames("CAPACITY"), ...toolNames("BURST"), ...prefixes.map((p) => `${p}_${toolEnv}`)]);
  if (capTool !== undefined && capTool > 0) capacity = capTool;
  const refillTool = readNum(env, [...toolNames("REFILL_PER_SEC"), ...toolNames("REFILL_PER_SECOND"), ...toolNames("RPS"), ...toolNames("REFILL")]);
  if (refillTool !== undefined && refillTool > 0) refillPerSec = refillTool;

  capacity = Math.max(1, Math.floor(capacity));
  if (!Number.isFinite(refillPerSec) || refillPerSec <= 0) refillPerSec = DEFAULT_REFILL_PER_SEC;
  return { enabled: true, capacity, refillPerSec };
}

interface BucketState {
  tokens: number;
  updatedAt: number;
}

export class ClientRateLimiter {
  private readonly buckets = new Map<string, BucketState>();

  /**
   * Consume one token for `clientKey`. Returns allowed:false with
   * retryAfterMs when the bucket is empty.
   */
  check(clientKey: string, tool: string, now: number = Date.now(), env: Record<string, string | undefined> = process.env): RateLimitDecision {
    const cfg = rateLimitConfigFromEnv(tool, env);
    if (!cfg.enabled) return { allowed: true, remaining: cfg.capacity, limit: cfg.capacity };
    const key = typeof clientKey === "string" && clientKey.length > 0 ? clientKey : "default";
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: cfg.capacity, updatedAt: now };
    } else {
      const elapsedMs = Math.max(0, now - bucket.updatedAt);
      bucket.tokens = Math.min(cfg.capacity, bucket.tokens + (elapsedMs / 1000) * cfg.refillPerSec);
      bucket.updatedAt = now;
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      this.buckets.set(key, bucket);
      return { allowed: true, remaining: Math.floor(bucket.tokens), limit: cfg.capacity };
    }
    const deficit = 1 - bucket.tokens;
    const retryAfterMs = Math.max(1, Math.ceil((deficit / cfg.refillPerSec) * 1000));
    this.buckets.set(key, bucket);
    return { allowed: false, retryAfterMs, remaining: 0, limit: cfg.capacity };
  }

  /** Test hook: clear one client's bucket, or all buckets when omitted. */
  reset(clientKey?: string): void {
    if (clientKey === undefined) this.buckets.clear();
    else this.buckets.delete(clientKey);
  }

  bucketCount(): number {
    return this.buckets.size;
  }
}

/** Alias for callers that prefer the token-bucket name. */
export const TokenBucketRateLimiter = ClientRateLimiter;
