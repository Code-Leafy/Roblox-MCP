/**
 * Unauthenticated Roblox web client (public data + deeplink builder).
 *
 * Research basis: research/features-web.json / .md (live-verified 2026-12-17,
 * plain GETs, no cookies/tokens). Only researched endpoints are used:
 *   - place -> universe   GET apis.roblox.com/universes/v1/places/{id}/universe
 *   - universe detail     GET games.roblox.com/v1/games?universeIds={id}
 *   - public servers      GET games.roblox.com/v1/games/{id}/servers/Public
 *         *** 3 requests / 60s (429 captured live) -> default limit small (10),
 *         TTL cache >= 20s for server URLs (30s default), Retry-After aware
 *         exponential backoff with jitter. Cache aggressively. ***
 *   - omni-search         GET apis.roblox.com/search-api/omni-search
 *         (sessionId is REQUIRED in practice: omitting it returns HTTP 200
 *          with an empty envelope; we always send a generated UUID.)
 *   - explore sorts       GET apis.roblox.com/explore-api/v1/get-sorts
 *         (research explore-sorts, verified:true)
 *   - explore sort content (charts)
 *                         GET apis.roblox.com/explore-api/v1/get-sort-content?sortId=..&sessionId=..
 *                         (research explore-sort-content, verified:true; no pagination, ~30-100 games)
 *   - asset/product info  GET economy.roblox.com/v2/assets/{assetId}/details
 *                         (NOT in research/features-web.json; verified live 2026-12-17 by
 *                          unauthenticated plain GET: HTTP 200 {AssetId,Name,AssetTypeId,
 *                          Creator:{Id,Name,CreatorType,HasVerifiedBadge},PriceInRobux,...}
 *                          for asset 1818 "Crossroads" and 1026492; PriceInRobux:null when
 *                          not for sale. catalog.roblox.com/v1/catalog/items/details returned
 *                          HTTP 404 for the same id, so the economy shape is the one used.)
 * Deliberately NOT used (per research):
 *   - games/multiget-place-details  (401, cookie-only)
 *   - games/list, /v2/games/search  (404, dead)
 *   - roblox-player: legacy protocol (needs an auth ticket from
 *     .ROBLOSECURITY; usableUnauthenticated:false). We never build it, but
 *     parseDeepLink() can parse it tolerantly.
 *
 * No Cookie / Authorization header is EVER sent. Global fetch is used unless
 * a fetchFn is injected (tests inject fixture mocks; zero network in tests).
 *
 * Deeplink `verified` semantics follow research exactly: the roblox://
 * formats are high-confidence *formats* from official/community sources but
 * were never launched, and research marks them verified:false. We therefore
 * return verified:false with explanatory notes for every built roblox://
 * string. Strings only — this module never launches anything.
 */

/** Minimal fetch surface we rely on (real fetch satisfies it; mocks may too). */
export type FetchFn = (input: string, init?: Record<string, unknown>) => Promise<unknown>;

export interface RobloxWebOptions {
  fetchFn?: FetchFn;
  /** Base TTL for cached GETs (ms). Default 60_000. Servers URLs are forced
   *  to at least 20_000ms when a positive TTL is given (3 req/min limit),
   *  defaulting to 30_000ms. Pass 0 to disable caching entirely. */
  cacheTtlMs?: number;
  /** Servers-specific TTL override (ms); still floored at 20_000 if > 0. */
  serversCacheTtlMs?: number;
  /** Per-attempt AbortSignal timeout (ms). Default 10_000. */
  timeoutMs?: number;
  /** Retries AFTER the first attempt for 429/5xx/network errors. Default 2
   *  (so up to 3 attempts total). */
  maxRetries?: number;
  /** Base backoff delay (ms). Default 250. */
  backoffBaseMs?: number;
  /** Injectable sleep (tests pass a recorder; no real timers needed). */
  sleepFn?: (ms: number) => Promise<void>;
  /** Injectable jitter source in [0,1). Default Math.random. */
  randomFn?: () => number;
  /** Injectable clock (ms epoch) for cache expiry. Default Date.now. */
  nowFn?: () => number;
  /** Stable omni-search sessionId; generated (UUID) once per client if unset. */
  sessionId?: string;
}

export class RobloxWebError extends Error {
  status: number | undefined;
  bodySnippet: string | undefined;
  code: string | undefined;
  constructor(message: string, opts?: { status?: number; bodySnippet?: string; code?: string }) {
    super(message);
    this.name = "RobloxWebError";
    this.status = opts?.status;
    this.bodySnippet = opts?.bodySnippet;
    this.code = opts?.code;
  }
}

export interface PlaceInfo {
  placeId: number;
  universeId: number;
  name: string;
  rootPlaceId: number;
  playing: number;
  visits: number;
  favorites: number;
  favoritedCount: number;
  description: string;
  creator: { id: number; name: string; type: string; isRNVAccount?: boolean; hasVerifiedBadge?: boolean };
  creatorName: string;
  maxPlayers: number;
  created: string;
  updated: string;
  genre: string | null;
  canonicalUrlPath: string | null;
  price: number | null;
  /** Raw universe-game-detail item, verbatim (all researched fields). */
  detail: Record<string, unknown>;
}

export interface ServerEntry {
  jobId: string;
  /** Alias of jobId (== gameInstanceId in roblox://experiences/start). */
  gameInstanceId: string;
  playing: number;
  maxPlayers: number;
  fps: number | null;
  ping: number | null;
}

export interface ServersPage {
  servers: ServerEntry[];
  previousPageCursor: string | null;
  nextPageCursor: string | null;
  /** MB-15: limit passed by the caller (null when omitted). */
  limitRequested?: number | null;
  /** MB-15: limit actually sent to the Roblox servers API (10..100). */
  effectiveLimit?: number;
  /** MB-15: true when limitRequested was outside 10..100 (or non-finite) and got clamped. */
  limitClamped?: boolean;
  /** MB-15: true when no limit was requested and the default (10) was applied. */
  limitDefaulted?: boolean;
}

export interface SearchGame {
  universeId: number;
  rootPlaceId: number;
  name: string;
  description: string;
  playerCount: number;
  playing: number;
  totalUpVotes: number;
  totalDownVotes: number;
  creatorName: string;
  creatorId: number;
  canonicalUrlPath: string;
  isSponsored: boolean;
  minimumAge: number;
  contentMaturity: string;
}

export interface SearchPage {
  results: SearchGame[];
  nextPageToken: string;
}

/** One row of an explore-sort chart (research explore-sort-content games[]). */
export interface ChartEntry {
  /** Root place id (== placeId to join). */
  placeId: number;
  rootPlaceId: number;
  universeId: number;
  name: string;
  /** Current players (playerCount in the raw shape). */
  playing: number;
  playerCount: number;
  /** Total visits when present in the raw row; explore rows omit it -> null. */
  visits: number | null;
  totalUpVotes: number;
  totalDownVotes: number;
  isSponsored: boolean;
  minimumAge: number;
  contentMaturity: string;
  genreL1: string | null;
  /**
   * Raw explore games[] item, verbatim. Omitted by default since MB-33 (the
   * normalized fields above already carry the useful data and duplicating the
   * raw object bloated roblox_charts payloads); pass `includeDetail: true` to
   * get it back.
   */
  detail?: Record<string, unknown>;
}

/** MB-33: default cap for charts when the caller does not pass `limit`. */
export const DEFAULT_CHARTS_LIMIT = 20;
/** MB-33: hard cap on charts rows returned per call. */
export const MAX_CHARTS_LIMIT = 100;

/** MB-33: paginated/echoed chart page. */
export interface ChartsPage {
  charts: ChartEntry[];
  /** Rows returned by the upstream sort before the limit was applied. */
  totalCount: number;
  /** True when the effective limit cut rows (totalCount > charts.length). */
  truncated: boolean;
  /** Sort id actually requested upstream (default "top-trending"). */
  effectiveSort: string;
  /** Limit passed by the caller (null when omitted). */
  limitRequested: number | null;
  /** Limit actually applied (default 20, max 100). */
  effectiveLimit: number;
  /** True when limitRequested exceeded MAX_CHARTS_LIMIT and got clamped. */
  limitClamped: boolean;
  /** True when no limit was requested and DEFAULT_CHARTS_LIMIT was applied. */
  limitDefaulted: boolean;
}

export interface ExploreSort {
  sortId: string;
  displayName: string;
  contentType: string;
  treatmentType: string | null;
}

export interface AssetCreator {
  id: number;
  name: string;
  type: string;
  hasVerifiedBadge?: boolean;
}

/** Normalized economy asset/product details (GET economy.roblox.com/v2/assets/{id}/details). */
export interface AssetInfo {
  id: number;
  assetId: number;
  name: string;
  description: string;
  /** Human type name mapped from AssetTypeId (e.g. "Place", "Image"); null when unmapped/absent. */
  type: string | null;
  assetTypeId: number | null;
  creator: AssetCreator;
  creatorName: string;
  /** Authoritative price as returned (Robux); null when not for sale / free-null. */
  priceInRobux: number | null;
  /**
   * Legacy shape field: priceInRobux * 100, or null when priceInRobux is null.
   * Robux are NOT cents — prefer priceInRobux; this exists only for shape compat.
   */
  priceCents: number | null;
  productId: number | null;
  isForSale: boolean;
  sales: number | null;
  isLimited: boolean;
  isLimitedUnique: boolean;
  created: string;
  updated: string;
  iconImageAssetId: number | null;
  /** Raw economy details object, verbatim. */
  detail: Record<string, unknown>;
}

const ASSET_TYPE_NAMES: Record<number, string> = {
  1: "Image", 2: "TShirt", 3: "Audio", 4: "Mesh", 5: "Lua", 6: "HTML", 7: "Text",
  8: "Hat", 9: "Place", 10: "Gear", 11: "Model", 12: "Shirt", 13: "Pants",
  17: "Head", 18: "Face", 19: "Package", 24: "Decal", 25: "Plugin", 27: "MeshPart",
  32: "FaceAccessory", 33: "HairAccessory", 34: "BackAccessory", 35: "FrontAccessory",
  40: "NeckAccessory", 41: "ShoulderAccessory", 42: "WaistAccessory",
  43: "HatAccessory", 44: "Animation", 45: "ShirtAccessory", 46: "PantsAccessory",
  47: "AvatarPart", 48: "LocalizationsTable", 50: "Video", 51: "GamePass",
  52: "Badge", 53: "MaterialVariant", 61: "FontFamily", 62: "FontFace",
};

export type PickSortBy = "balanced" | "playing" | "empty" | "ping" | "fps" | "fullest";

export interface PickPreference {
  minPlayers?: number;
  maxPlayers?: number;
  sortBy?: PickSortBy | string;
}

export interface PickedServer extends ServerEntry {
  rank: number;
  fillRatio: number;
}

export interface PickResult {
  placeId: number;
  candidates: PickedServer[];
  best: PickedServer | null;
  reasoning: string[];
}

export type DeepLinkFormat = "roblox" | "legacy";

export interface DeepLinkResult {
  uri: string;
  format: DeepLinkFormat;
  placeId: number;
  gameInstanceId?: string;
  launchData?: string;
  /** False for built roblox:// strings: research verified:false (format
   *  high-confidence from sources, launch never executed). */
  verified: boolean;
  notes: string;
}

export interface ParsedDeepLink {
  format: string;
  placeId: number;
  gameInstanceId?: string;
  launchData?: string;
  linkCode?: string;
}

interface CacheEntry { expiresAt: number; value: unknown }

const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_SERVERS_CACHE_TTL_MS = 30_000;
const MIN_SERVERS_CACHE_TTL_MS = 20_000; // 3 req/min bucket: never poll faster
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BACKOFF_BASE_MS = 250;
const MAX_BACKOFF_MS = 30_000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function snippet(text: string): string {
  return text.length > 500 ? text.slice(0, 500) : text;
}

function shapeError(what: string, detail: string, status?: number, body?: string): RobloxWebError {
  return new RobloxWebError(`Roblox web shape mismatch (${what}): ${detail}`, {
    status, bodySnippet: body === undefined ? undefined : snippet(body), code: "shape_mismatch",
  });
}

/** Param-edge audit: non-finite coercion result -> fallback (NaN limits previously reached URLs / slice(0,NaN)). */
function finiteCoerced(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
function clampLimit(v: unknown, fallback: number, min: number, max: number): number {
  const n = finiteCoerced(v);
  return n === undefined ? fallback : Math.min(max, Math.max(min, Math.floor(n)));
}
/** Search/charts slice limit: 0 = unlimited (documented semantics); NaN -> fallback. */
function sliceLimit(v: unknown, fallback: number): number {
  const n = finiteCoerced(v);
  return n === undefined ? fallback : Math.max(0, Math.floor(n));
}
function cleanToken(v: unknown, fallback: string): string {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : fallback;
}
function normalizeSortOrder(v: unknown): "Asc" | "Desc" {
  return typeof v === "string" && v.trim().toLowerCase() === "asc" ? "Asc" : "Desc";
}

function requirePositiveId(v: number, what: string): number {
  if (!Number.isSafeInteger(v) || v <= 0) {
    throw new RobloxWebError(`${what} must be a positive integer, got ${String(v)}`, { code: "invalid_argument" });
  }
  return v;
}

function numField(obj: Record<string, unknown>, key: string, what: string, status?: number, body?: string): number {
  const v = obj[key];
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw shapeError(what, `field "${key}" must be a finite number, got ${typeof v}`, status, body);
  }
  return v;
}

function strField(obj: Record<string, unknown>, key: string, what: string, status?: number, body?: string): string {
  const v = obj[key];
  if (typeof v !== "string") {
    throw shapeError(what, `field "${key}" must be a string, got ${typeof v}`, status, body);
  }
  return v;
}

function optStringOrNull(obj: Record<string, unknown>, key: string): string | null {
  const v = obj[key];
  return typeof v === "string" ? v : null;
}

function headerGet(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== "object") return null;
  const h = headers as { get?: unknown };
  if (typeof h.get === "function") {
    try {
      const v = (h.get as (n: string) => unknown).call(headers, name);
      return typeof v === "string" ? v : null;
    } catch { return null; }
  }
  const rec = headers as Record<string, unknown>;
  for (const k of Object.keys(rec)) {
    if (k.toLowerCase() === name.toLowerCase()) {
      const v = rec[k];
      return typeof v === "string" ? v : null;
    }
  }
  return null;
}

function genSessionId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: unknown } }).crypto;
  if (c && typeof c.randomUUID === "function") {
    return String((c.randomUUID as () => unknown).call(c));
  }
  return `roblox-web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const defaultSleep = (ms: number): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

export class RobloxWebClient {
  fetchFn: FetchFn;
  cacheTtlMs: number;
  serversCacheTtlMs: number;
  timeoutMs: number;
  maxRetries: number;
  backoffBaseMs: number;
  sleepFn: (ms: number) => Promise<void>;
  randomFn: () => number;
  nowFn: () => number;
  sessionId: string;
  cache: Map<string, CacheEntry>;

  constructor(opts?: RobloxWebOptions) {
    const o: RobloxWebOptions = opts ?? {};
    this.fetchFn = o.fetchFn ?? ((input: string, init?: Record<string, unknown>) =>
      (globalThis.fetch as (u: string, i?: Record<string, unknown>) => Promise<unknown>)(input, init));
    // Param-edge audit: NaN/Infinity here previously disabled cache/timeout or
    // made the retry loop run zero/unbounded times — sanitize to defaults.
    const ttlIn = o.cacheTtlMs !== undefined ? finiteCoerced(o.cacheTtlMs) : undefined;
    this.cacheTtlMs = o.cacheTtlMs !== undefined ? Math.max(0, ttlIn ?? DEFAULT_CACHE_TTL_MS) : DEFAULT_CACHE_TTL_MS;
    const srvRaw = o.serversCacheTtlMs !== undefined ? o.serversCacheTtlMs
      : (o.cacheTtlMs !== undefined ? o.cacheTtlMs : DEFAULT_SERVERS_CACHE_TTL_MS);
    const srv = srvRaw === 0 ? 0 : (finiteCoerced(srvRaw) ?? DEFAULT_SERVERS_CACHE_TTL_MS);
    // Floor servers TTL at 20s (3/min) unless caching explicitly disabled (0).
    this.serversCacheTtlMs = srv === 0 ? 0 : Math.max(MIN_SERVERS_CACHE_TTL_MS, srv);
    this.timeoutMs = o.timeoutMs !== undefined ? Math.max(0, finiteCoerced(o.timeoutMs) ?? DEFAULT_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
    this.maxRetries = o.maxRetries !== undefined ? Math.min(100, Math.max(0, Math.floor(finiteCoerced(o.maxRetries) ?? DEFAULT_MAX_RETRIES))) : DEFAULT_MAX_RETRIES;
    this.backoffBaseMs = o.backoffBaseMs !== undefined ? Math.max(0, finiteCoerced(o.backoffBaseMs) ?? DEFAULT_BACKOFF_BASE_MS) : DEFAULT_BACKOFF_BASE_MS;
    this.sleepFn = o.sleepFn ?? defaultSleep;
    this.randomFn = o.randomFn ?? Math.random;
    this.nowFn = o.nowFn ?? Date.now;
    this.sessionId = cleanToken(o.sessionId, genSessionId());
    this.cache = new Map<string, CacheEntry>();
  }

  clearCache(): void { this.cache.clear(); }

  ttlFor(url: string): number {
    if (url.includes("/servers/Public")) return this.serversCacheTtlMs;
    return this.cacheTtlMs;
  }

  /** GET JSON with cache, per-attempt timeout, and 429/5xx backoff retry.
   *  Returns the parsed body plus HTTP status. Throws RobloxWebError. */
  async getJson(url: string): Promise<{ body: unknown; status: number }> {
    const ttl = this.ttlFor(url);
    if (ttl > 0) {
      const hit = this.cache.get(url);
      if (hit && hit.expiresAt > this.nowFn()) {
        return { body: hit.value, status: 200 };
      }
      if (hit) this.cache.delete(url);
    }

    let lastErr: RobloxWebError | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (controller && this.timeoutMs > 0) {
        timer = setTimeout(() => { try { controller.abort(); } catch { /* noop */ } }, this.timeoutMs);
      }
      let res: Record<string, unknown>;
      try {
        // NO Cookie/Authorization headers ever — only Accept (asserted in tests).
        const init: Record<string, unknown> = {
          method: "GET",
          headers: { accept: "application/json" },
        };
        if (controller) init.signal = controller.signal;
        res = (await this.fetchFn(url, init)) as Record<string, unknown>;
      } catch (e) {
        if (timer) clearTimeout(timer);
        const aborted = controller?.signal.aborted === true;
        lastErr = new RobloxWebError(
          aborted ? `request timed out after ${this.timeoutMs}ms: ${url}`
            : `network error fetching ${url}: ${e instanceof Error ? e.message : String(e)}`,
          { code: aborted ? "timeout" : "network_error" },
        );
        if (attempt < this.maxRetries) { await this.sleepFn(this.backoffDelay(attempt, null)); continue; }
        break;
      }
      if (timer) clearTimeout(timer);

      const status = typeof res.status === "number" ? res.status : 0;
      let text = "";
      if (typeof res.text === "function") {
        text = String(await (res.text as () => Promise<unknown>).call(res));
      } else if (typeof res.json === "function") {
        const j = await (res.json as () => Promise<unknown>).call(res);
        text = JSON.stringify(j);
      }
      const ok = status >= 200 && status < 300;
      if (!ok) {
        lastErr = new RobloxWebError(`Roblox web HTTP ${status} for ${url}`, {
          status, bodySnippet: snippet(text), code: status === 429 ? "rate_limited" : "http_error",
        });
        const retryable = status === 429 || status >= 500;
        if (retryable && attempt < this.maxRetries) {
          const retryAfter = headerGet(res.headers, "retry-after");
          await this.sleepFn(this.backoffDelay(attempt, retryAfter));
          continue;
        }
        throw lastErr;
      }
      let body: unknown;
      try {
        body = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        throw shapeError(url, "response is not valid JSON", status, text);
      }
      if (ttl > 0) {
        // Store a deep copy so callers cannot mutate the cached entry.
        let stored: unknown = body;
        try { stored = JSON.parse(JSON.stringify(body)) as unknown; } catch { stored = body; }
        this.cache.set(url, { expiresAt: this.nowFn() + ttl, value: stored });
      }
      return { body, status };
    }
    throw lastErr ?? new RobloxWebError(`request failed: ${url}`, { code: "network_error" });
  }

  backoffDelay(attempt: number, retryAfter: string | null): number {
    const exponential = this.backoffBaseMs * Math.pow(2, attempt);
    const jitter = this.randomFn() * this.backoffBaseMs;
    let delay = exponential + jitter;
    if (retryAfter !== null && retryAfter !== "") {
      const secs = Number(retryAfter);
      if (Number.isFinite(secs) && secs >= 0) {
        delay = Math.max(delay, secs * 1000);
      } else {
        const t = Date.parse(retryAfter);
        if (Number.isFinite(t)) delay = Math.max(delay, t - this.nowFn());
      }
    }
    return Math.min(Math.max(0, delay), MAX_BACKOFF_MS);
  }

  /** placeId -> universeId (research: {universeId:number|null}; null => unknown). */
  async universeIdForPlace(placeId: number): Promise<number> {
    requirePositiveId(placeId, "placeId");
    const url = `https://apis.roblox.com/universes/v1/places/${placeId}/universe`;
    const { body, status } = await this.getJson(url);
    if (!isRecord(body) || !("universeId" in body)) {
      throw shapeError("place-to-universe", "expected object with universeId", status);
    }
    const uid = body.universeId;
    if (uid === null) {
      throw new RobloxWebError(`unknown placeId ${placeId} (universeId is null)`, {
        status: 404, code: "unknown_place",
      });
    }
    if (typeof uid !== "number" || !Number.isFinite(uid) || uid <= 0) {
      throw shapeError("place-to-universe", `universeId must be positive number or null, got ${String(uid)}`, status);
    }
    return uid;
  }

  /** place -> universe -> universe game detail, merged (researched fields). */
  async placeInfo(placeId: number): Promise<PlaceInfo> {
    requirePositiveId(placeId, "placeId");
    const universeId = await this.universeIdForPlace(placeId);
    const url = `https://games.roblox.com/v1/games?universeIds=${universeId}`;
    const { body, status } = await this.getJson(url);
    const what = "universe-game-detail";
    if (!isRecord(body) || !Array.isArray(body.data)) {
      throw shapeError(what, "expected { data: [...] }", status);
    }
    const items = (body.data as unknown[]).filter(isRecord);
    // Unknown universe returns a placeholder id===0 item: treat as not found.
    const item = items.find((i) => i.id === universeId) ?? items.find((i) => typeof i.id === "number" && i.id !== 0);
    if (!item) {
      throw new RobloxWebError(`unknown universeId ${universeId} for place ${placeId} (no usable detail item)`, {
        status: 404, code: "unknown_universe",
      });
    }
    const name = strField(item, "name", what, status);
    const rootPlaceId = numField(item, "rootPlaceId", what, status);
    const playing = numField(item, "playing", what, status);
    const visits = numField(item, "visits", what, status);
    const favorited = numField(item, "favoritedCount", what, status);
    const creatorRaw = isRecord(item.creator) ? item.creator : {};
    const creator = {
      id: typeof creatorRaw.id === "number" ? creatorRaw.id : 0,
      name: typeof creatorRaw.name === "string" ? creatorRaw.name : "",
      type: typeof creatorRaw.type === "string" ? creatorRaw.type : "User",
      isRNVAccount: typeof creatorRaw.isRNVAccount === "boolean" ? creatorRaw.isRNVAccount : undefined,
      hasVerifiedBadge: typeof creatorRaw.hasVerifiedBadge === "boolean" ? creatorRaw.hasVerifiedBadge : undefined,
    };
    return {
      placeId,
      universeId,
      name,
      rootPlaceId,
      playing,
      visits,
      favorites: favorited,
      favoritedCount: favorited,
      description: typeof item.description === "string" ? item.description : "",
      creator,
      creatorName: creator.name,
      maxPlayers: typeof item.maxPlayers === "number" ? item.maxPlayers : 0,
      created: typeof item.created === "string" ? item.created : "",
      updated: typeof item.updated === "string" ? item.updated : "",
      genre: typeof item.genre_l1 === "string" ? item.genre_l1 : (typeof item.genre === "string" ? item.genre : null),
      canonicalUrlPath: optStringOrNull(item, "canonicalUrlPath"),
      price: typeof item.price === "number" ? item.price : null,
      detail: item,
    };
  }

  /** One page of public servers; nextPageCursor passthrough for pagination.
   *  MB-15: echo limitRequested / effectiveLimit / limitClamped so a silent
   *  clamp (API accepts 10..100 only) is visible to callers. */
  async serversPage(placeId: number, opts?: { sortOrder?: "Asc" | "Desc"; limit?: number; cursor?: string | null }): Promise<ServersPage> {
    requirePositiveId(placeId, "placeId");
    const sortOrder = normalizeSortOrder(opts?.sortOrder);
    // Roblox servers API rejects limit < 10 (HTTP 400, live-verified) and caps at 100.
    // Param-edge audit: NaN limit previously produced limit=NaN in the URL.
    const requestedRaw = opts?.limit;
    const limitRequested =
      typeof requestedRaw === "number" && Number.isFinite(requestedRaw) ? Math.floor(requestedRaw) : null;
    const limit = opts?.limit !== undefined ? clampLimit(opts.limit, 10, 10, 100) : 10;
    const limitDefaulted = opts?.limit === undefined;
    const limitClamped = !limitDefaulted && limitRequested !== limit;
    let url = `https://games.roblox.com/v1/games/${placeId}/servers/Public?sortOrder=${sortOrder}&limit=${limit}`;
    const cursor = typeof opts?.cursor === "string" && opts.cursor.trim().length > 0 ? opts.cursor.trim() : undefined;
    if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
    const { body, status } = await this.getJson(url);
    const what = "public-servers-list";
    if (!isRecord(body) || !Array.isArray(body.data)) {
      throw shapeError(what, "expected { data: [...], previousPageCursor, nextPageCursor }", status);
    }
    const servers: ServerEntry[] = [];
    for (const raw of body.data as unknown[]) {
      if (!isRecord(raw)) throw shapeError(what, "server entry must be an object", status);
      const id = strField(raw, "id", what, status);
      const maxPlayers = numField(raw, "maxPlayers", what, status);
      const playing = numField(raw, "playing", what, status);
      servers.push({
        jobId: id,
        gameInstanceId: id,
        playing,
        maxPlayers,
        fps: typeof raw.fps === "number" && Number.isFinite(raw.fps) ? raw.fps : null,
        ping: typeof raw.ping === "number" && Number.isFinite(raw.ping) ? raw.ping : null,
      });
    }
    return {
      servers,
      previousPageCursor: typeof body.previousPageCursor === "string" ? body.previousPageCursor : null,
      nextPageCursor: typeof body.nextPageCursor === "string" ? body.nextPageCursor : null,
      limitRequested,
      effectiveLimit: limit,
      limitClamped,
      limitDefaulted,
    };
  }

  /** Public servers as a plain array [{jobId, playing, maxPlayers, fps, ping}].
   *  Default limit is small (10) because the bucket is 3 req/min; pass
   *  cursor (from serversPage().nextPageCursor) to paginate. */
  async servers(placeId: number, opts?: { sortOrder?: "Asc" | "Desc"; limit?: number; cursor?: string | null }): Promise<ServerEntry[]> {
    const page = await this.serversPage(placeId, opts);
    return page.servers;
  }

  /** One page of omni-search. sessionId is always sent (generated UUID per
   *  client unless overridden) — without it Roblox returns an empty 200. */
  async searchGamesPage(keyword: string, opts?: { limit?: number; pageToken?: string; pageType?: string; sessionId?: string }): Promise<SearchPage> {
    const q = typeof keyword === "string" ? keyword.trim() : "";
    const limit = opts?.limit !== undefined ? sliceLimit(opts.limit, 10) : 10;
    const pageType = opts?.pageType && opts.pageType.length > 0 ? opts.pageType : "all";
    const sessionId = cleanToken(opts?.sessionId, this.sessionId);
    let url = `https://apis.roblox.com/search-api/omni-search?searchQuery=${encodeURIComponent(q)}&sessionId=${encodeURIComponent(sessionId)}&pageType=${encodeURIComponent(pageType)}`;
    const pageToken = cleanToken(opts?.pageToken, "");
    if (pageToken) url += `&pageToken=${encodeURIComponent(pageToken)}`;
    if (q.length === 0) {
      // Researched: empty query yields the empty envelope live; don't waste quota.
      return { results: [], nextPageToken: "" };
    }
    const { body, status } = await this.getJson(url);
    const what = "omni-search";
    if (!isRecord(body) || !Array.isArray(body.searchResults)) {
      throw shapeError(what, "expected { searchResults: [...], nextPageToken }", status);
    }
    const out: SearchGame[] = [];
    for (const group of body.searchResults as unknown[]) {
      if (!isRecord(group) || !Array.isArray(group.contents)) {
        throw shapeError(what, "searchResults group must have contents[]", status);
      }
      for (const raw of group.contents as unknown[]) {
        if (!isRecord(raw)) throw shapeError(what, "search result must be an object", status);
        const playerCount = typeof raw.playerCount === "number" ? raw.playerCount : 0;
        out.push({
          universeId: numField(raw, "universeId", what, status),
          rootPlaceId: typeof raw.rootPlaceId === "number" ? raw.rootPlaceId : 0,
          name: typeof raw.name === "string" ? raw.name : "",
          description: typeof raw.description === "string" ? raw.description : "",
          playerCount,
          playing: playerCount,
          totalUpVotes: typeof raw.totalUpVotes === "number" ? raw.totalUpVotes : 0,
          totalDownVotes: typeof raw.totalDownVotes === "number" ? raw.totalDownVotes : 0,
          creatorName: typeof raw.creatorName === "string" ? raw.creatorName : "",
          creatorId: typeof raw.creatorId === "number" ? raw.creatorId : 0,
          canonicalUrlPath: typeof raw.canonicalUrlPath === "string" ? raw.canonicalUrlPath : "",
          isSponsored: raw.isSponsored === true,
          minimumAge: typeof raw.minimumAge === "number" ? raw.minimumAge : 0,
          contentMaturity: typeof raw.contentMaturity === "string" ? raw.contentMaturity : "",
        });
      }
    }
    return {
      results: limit === 0 ? out : out.slice(0, limit),
      nextPageToken: typeof body.nextPageToken === "string" ? body.nextPageToken : "",
    };
  }

  /** Search hits (single page, sliced to limit; use searchGamesPage + pageToken to paginate). */
  async searchGames(keyword: string, opts?: { limit?: number; pageToken?: string; pageType?: string; sessionId?: string }): Promise<SearchGame[]> {
    const page = await this.searchGamesPage(keyword, opts);
    return page.results;
  }

  /** Explore sorts list (research explore-sorts, verified:true).
   *  GET https://apis.roblox.com/explore-api/v1/get-sorts?sessionId=..&device=..&country=..
   *  sessionId is REQUIRED (400 validation envelope without it); we always send one. */
  async getSorts(opts?: { device?: string; country?: string; sessionId?: string }): Promise<ExploreSort[]> {
    const sessionId = cleanToken(opts?.sessionId, this.sessionId);
    const device = opts?.device && opts.device.length > 0 ? opts.device : "computer";
    const country = opts?.country && opts.country.length > 0 ? opts.country : "all";
    const url = `https://apis.roblox.com/explore-api/v1/get-sorts?sessionId=${encodeURIComponent(sessionId)}&device=${encodeURIComponent(device)}&country=${encodeURIComponent(country)}`;
    const { body, status } = await this.getJson(url);
    const what = "explore-sorts";
    if (!isRecord(body) || !Array.isArray(body.sorts)) {
      throw shapeError(what, "expected { sorts: [...] }", status);
    }
    const out: ExploreSort[] = [];
    for (const raw of body.sorts as unknown[]) {
      if (!isRecord(raw)) continue;
      const sortId = typeof raw.sortId === "string" && raw.sortId.length > 0 ? raw.sortId
        : (typeof raw.id === "string" ? raw.id : "");
      if (sortId.length === 0) continue;
      out.push({
        sortId,
        displayName: typeof raw.sortDisplayName === "string" ? raw.sortDisplayName : "",
        contentType: typeof raw.contentType === "string" ? raw.contentType : "",
        treatmentType: typeof raw.treatmentType === "string" ? raw.treatmentType : null,
      });
    }
    return out;
  }

  /** Alias for getSorts(). */
  async listSorts(opts?: { device?: string; country?: string; sessionId?: string }): Promise<ExploreSort[]> {
    return this.getSorts(opts);
  }

  /**
   * Charts/discovery rows for one explore sort (research explore-sort-content, verified:true).
   * GET https://apis.roblox.com/explore-api/v1/get-sort-content?sortId=<sortId>&sessionId=<sessionId>&device=computer&country=all
   * No pagination (researched); rows lack visits/description/creator — hydrate via placeInfo if needed.
   * Default sortId "top-trending" (observed live in research).
   */
  async getCharts(opts?: { sort?: string; sortId?: string; limit?: number; device?: string; country?: string; sessionId?: string; includeDetail?: boolean }): Promise<ChartEntry[]> {
    const page = await this.chartsPage(opts?.sort ?? opts?.sortId, opts);
    return page.charts;
  }

  /** MB-33: chart rows plus totalCount/truncated/effectiveSort/limit echoes. */
  async getChartsPage(opts?: { sort?: string; sortId?: string; limit?: number; device?: string; country?: string; sessionId?: string; includeDetail?: boolean }): Promise<ChartsPage> {
    return this.chartsPage(opts?.sort ?? opts?.sortId, opts);
  }

  /** Alias form: charts(sortId?, {limit?, device?, country?, sessionId?}).
   *  MB-33: default cap DEFAULT_CHARTS_LIMIT (20), max MAX_CHARTS_LIMIT (100);
   *  use chartsPage()/getChartsPage() to read totalCount/truncated/effectiveSort. */
  async charts(sortId?: string, opts?: { limit?: number; device?: string; country?: string; sessionId?: string; includeDetail?: boolean }): Promise<ChartEntry[]> {
    const page = await this.chartsPage(sortId, opts);
    return page.charts;
  }

  /** MB-33: full chart page with effective sort/limit echoes and bounded detail. */
  async chartsPage(sortId?: string, opts?: { limit?: number; device?: string; country?: string; sessionId?: string; includeDetail?: boolean }): Promise<ChartsPage> {
    const sid = typeof sortId === "string" && sortId.trim().length > 0 ? sortId.trim() : "top-trending";
    const sessionId = cleanToken(opts?.sessionId, this.sessionId);
    const device = opts?.device && opts.device.length > 0 ? opts.device : "computer";
    const country = opts?.country && opts.country.length > 0 ? opts.country : "all";
    const url = `https://apis.roblox.com/explore-api/v1/get-sort-content?sortId=${encodeURIComponent(sid)}&sessionId=${encodeURIComponent(sessionId)}&device=${encodeURIComponent(device)}&country=${encodeURIComponent(country)}`;
    const { body, status } = await this.getJson(url);
    const what = "explore-sort-content";
    if (!isRecord(body) || !Array.isArray(body.games)) {
      throw shapeError(what, "expected { games: [...] }", status);
    }
    const includeDetail = opts?.includeDetail === true;
    const out: ChartEntry[] = [];
    for (const raw of body.games as unknown[]) {
      if (!isRecord(raw)) throw shapeError(what, "games entry must be an object", status);
      const universeId = numField(raw, "universeId", what, status);
      const rootPlaceId = typeof raw.rootPlaceId === "number" && Number.isFinite(raw.rootPlaceId) ? raw.rootPlaceId : 0;
      const playerCount = typeof raw.playerCount === "number" && Number.isFinite(raw.playerCount) ? raw.playerCount : 0;
      const entry: ChartEntry = {
        placeId: rootPlaceId,
        rootPlaceId,
        universeId,
        name: typeof raw.name === "string" ? raw.name : "",
        playing: playerCount,
        playerCount,
        visits: typeof raw.visits === "number" && Number.isFinite(raw.visits) ? raw.visits : null,
        totalUpVotes: typeof raw.totalUpVotes === "number" ? raw.totalUpVotes : 0,
        totalDownVotes: typeof raw.totalDownVotes === "number" ? raw.totalDownVotes : 0,
        isSponsored: raw.isSponsored === true,
        minimumAge: typeof raw.minimumAge === "number" ? raw.minimumAge : 0,
        contentMaturity: typeof raw.contentMaturity === "string" ? raw.contentMaturity : "",
        genreL1: typeof raw.genreL1 === "string" ? raw.genreL1 : null,
      };
      if (includeDetail) entry.detail = raw;
      out.push(entry);
    }
    const totalCount = out.length;
    let limitRequested: number | null = null;
    let effectiveLimit: number;
    let limitDefaulted = false;
    let limitClamped = false;
    if (opts?.limit !== undefined) {
      if (typeof opts.limit === "number" && Number.isFinite(opts.limit)) limitRequested = Math.floor(opts.limit);
      // Historical: limit <= 0 meant "no slice"; keep that, but echo it.
      const requestedSlice = sliceLimit(opts.limit, 0);
      if (requestedSlice === 0) {
        effectiveLimit = totalCount;
      } else if (requestedSlice > MAX_CHARTS_LIMIT) {
        effectiveLimit = MAX_CHARTS_LIMIT;
        limitClamped = true;
      } else {
        effectiveLimit = requestedSlice;
      }
    } else {
      limitDefaulted = true;
      effectiveLimit = DEFAULT_CHARTS_LIMIT;
    }
    const charts = totalCount > effectiveLimit ? out.slice(0, effectiveLimit) : out;
    return {
      charts,
      totalCount,
      truncated: totalCount > charts.length,
      effectiveSort: sid,
      limitRequested,
      effectiveLimit,
      limitClamped,
      limitDefaulted,
    };
  }

  /**
   * Public asset/product info for any asset or place id.
   * GET https://economy.roblox.com/v2/assets/{assetId}/details (no auth/cookies ever;
   * see header citation: verified live 2026-12-17, absent from research/features-web.json).
   * Tolerates PascalCase (live) and camelCase shapes for Creator/price fields.
   */
  async assetInfo(assetId: number): Promise<AssetInfo> {
    requirePositiveId(assetId, "assetId");
    const url = `https://economy.roblox.com/v2/assets/${assetId}/details`;
    const { body, status } = await this.getJson(url);
    const what = "economy-asset-details";
    if (!isRecord(body)) {
      throw shapeError(what, "expected asset details object", status);
    }
    const rawId = typeof body.AssetId === "number" ? body.AssetId : (typeof body.assetId === "number" ? body.assetId : NaN);
    if (!Number.isFinite(rawId) || rawId <= 0) {
      throw shapeError(what, `AssetId must be a positive number, got ${String(body.AssetId ?? body.assetId)}`, status);
    }
    const name = typeof body.Name === "string" ? body.Name : (typeof body.name === "string" ? body.name : null);
    if (name === null) {
      throw shapeError(what, "Name must be a string", status);
    }
    const assetTypeIdRaw = typeof body.AssetTypeId === "number" ? body.AssetTypeId : (typeof body.assetTypeId === "number" ? body.assetTypeId : null);
    const creatorRaw = isRecord(body.Creator) ? body.Creator : (isRecord(body.creator) ? body.creator : {});
    const creator: AssetCreator = {
      id: typeof creatorRaw.Id === "number" ? creatorRaw.Id : (typeof creatorRaw.id === "number" ? creatorRaw.id : 0),
      name: typeof creatorRaw.Name === "string" ? creatorRaw.Name : (typeof creatorRaw.name === "string" ? creatorRaw.name : ""),
      type: typeof creatorRaw.CreatorType === "string" ? creatorRaw.CreatorType
        : (typeof creatorRaw.type === "string" ? creatorRaw.type : "User"),
      hasVerifiedBadge: typeof creatorRaw.HasVerifiedBadge === "boolean" ? creatorRaw.HasVerifiedBadge
        : (typeof creatorRaw.hasVerifiedBadge === "boolean" ? creatorRaw.hasVerifiedBadge : undefined),
    };
    if (creator.hasVerifiedBadge === undefined) delete creator.hasVerifiedBadge;
    const priceRaw = body.PriceInRobux !== undefined ? body.PriceInRobux : body.priceInRobux;
    const priceInRobux = typeof priceRaw === "number" && Number.isFinite(priceRaw) ? priceRaw : null;
    return {
      id: rawId,
      assetId: rawId,
      name,
      description: typeof body.Description === "string" ? body.Description : (typeof body.description === "string" ? body.description : ""),
      type: assetTypeIdRaw !== null && assetTypeIdRaw in ASSET_TYPE_NAMES ? ASSET_TYPE_NAMES[assetTypeIdRaw] : null,
      assetTypeId: assetTypeIdRaw,
      creator,
      creatorName: creator.name,
      priceInRobux,
      priceCents: priceInRobux === null ? null : priceInRobux * 100,
      productId: typeof body.ProductId === "number" ? body.ProductId : (typeof body.productId === "number" ? body.productId : null),
      isForSale: body.IsForSale === true || body.isForSale === true,
      sales: typeof body.Sales === "number" ? body.Sales : (typeof body.sales === "number" ? body.sales : null),
      isLimited: body.IsLimited === true || body.isLimited === true,
      isLimitedUnique: body.IsLimitedUnique === true || body.isLimitedUnique === true,
      created: typeof body.Created === "string" ? body.Created : (typeof body.created === "string" ? body.created : ""),
      updated: typeof body.Updated === "string" ? body.Updated : (typeof body.updated === "string" ? body.updated : ""),
      iconImageAssetId: typeof body.IconImageAssetId === "number" ? body.IconImageAssetId
        : (typeof body.iconImageAssetId === "number" ? body.iconImageAssetId : null),
      detail: body,
    };
  }

  /** Fetch servers and rank deterministically for AI choice.
   *  Default sortBy "balanced": highest fill ratio first (full servers
   *  excluded), then lowest ping, then highest fps, then jobId A->Z.
   *  Full servers are dropped; min/maxPlayers filter on `playing` first,
   *  falling back to all non-full servers if the filter empties the set. */
  async pickServer(placeId: number, opts?: { prefer?: PickPreference; limit?: number; sortOrder?: "Asc" | "Desc" }): Promise<PickResult> {
    requirePositiveId(placeId, "placeId");
    const prefer: PickPreference = opts?.prefer ?? {};
    const sortBy = typeof prefer.sortBy === "string" && prefer.sortBy.trim().length > 0 ? prefer.sortBy.trim().toLowerCase() : "balanced";
    // Ranking wants a fuller page than servers() default; 100 is the API max.
    const fetched = await this.servers(placeId, {
      sortOrder: opts?.sortOrder ?? "Desc",
      limit: opts?.limit !== undefined ? opts.limit : 100,
    });
    const reasoning: string[] = [];
    reasoning.push(`fetched ${fetched.length} public server(s) for place ${placeId} (servers bucket is 3 req/min; result is TTL-cached >=20s)`);
    const nonFull = fetched.filter((s) => s.maxPlayers <= 0 || s.playing < s.maxPlayers);
    if (nonFull.length !== fetched.length) {
      reasoning.push(`excluded ${fetched.length - nonFull.length} full server(s)`);
    }
    let pool = nonFull;
    // Param-edge audit: NaN/negative bounds poisoned comparisons (empty filter);
    // sanitize to finite >=0 integers, ignore invalid, and ignore an inverted range.
    const sanBound = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : undefined);
    let minP = sanBound(prefer.minPlayers);
    let maxP = sanBound(prefer.maxPlayers);
    if (minP !== undefined && maxP !== undefined && minP > maxP) {
      reasoning.push(`prefer minPlayers=${minP} > maxPlayers=${maxP} (inverted range); ignoring player-count filter`);
      minP = undefined; maxP = undefined;
    }
    if (minP !== undefined || maxP !== undefined) {
      const filtered = nonFull.filter((s) =>
        (minP === undefined || s.playing >= minP) && (maxP === undefined || s.playing <= maxP));
      reasoning.push(`applied prefer minPlayers=${String(minP)} maxPlayers=${String(maxP)}: ${filtered.length} of ${nonFull.length} non-full server(s) match`);
      if (filtered.length > 0) {
        pool = filtered;
      } else {
        reasoning.push("player-count filter matched nothing; falling back to all non-full servers");
      }
    }
    if (pool.length === 0) reasoning.push("no non-full servers available");

    const fill = (s: ServerEntry): number => (s.maxPlayers > 0 ? s.playing / s.maxPlayers : 0);
    const pingKey = (s: ServerEntry): number => (s.ping === null ? Number.POSITIVE_INFINITY : s.ping);
    const fpsKey = (s: ServerEntry): number => (s.fps === null ? Number.NEGATIVE_INFINITY : s.fps);
    const byJobId = (a: ServerEntry, b: ServerEntry): number => (a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0);

    const sorted = [...pool].sort((a, b) => {
      let c = 0;
      if (sortBy === "playing" || sortBy === "fullest") {
        c = b.playing - a.playing;
      } else if (sortBy === "empty" || sortBy === "emptiest") {
        c = a.playing - b.playing;
      } else if (sortBy === "ping") {
        c = pingKey(a) - pingKey(b);
      } else if (sortBy === "fps") {
        c = fpsKey(b) - fpsKey(a);
      } else {
        // balanced (default, and any unknown sortBy)
        c = fill(b) - fill(a);
        if (c === 0) c = pingKey(a) - pingKey(b);
        if (c === 0) c = fpsKey(b) - fpsKey(a);
      }
      if (c === 0) c = byJobId(a, b);
      return c;
    });

    const candidates: PickedServer[] = sorted.map((s, i) => ({
      ...s, rank: i + 1, fillRatio: Math.round(fill(s) * 1000) / 1000,
    }));
    const effectiveSort = ["playing", "fullest", "empty", "emptiest", "ping", "fps"].includes(sortBy) ? sortBy : "balanced";
    reasoning.push(`ranked by "${effectiveSort}" (deterministic; jobId tie-break A->Z)`);
    if (candidates.length > 0) {
      const top = candidates[0];
      reasoning.push(`top candidate ${top.jobId}: ${top.playing}/${top.maxPlayers} players (fill ${top.fillRatio}), ping=${top.ping === null ? "unknown" : top.ping}ms, fps=${top.fps === null ? "unknown" : top.fps}`);
    }
    return { placeId, candidates, best: candidates[0] ?? null, reasoning };
  }
}

export function createRobloxWebClient(opts?: RobloxWebOptions): RobloxWebClient {
  return new RobloxWebClient(opts);
}

/* ------------------------------- Deeplinks ------------------------------- */

/**
 * Build a researched roblox:// deeplink string (never launched here).
 *  - format "roblox" (default): `roblox://experiences/start?placeId=..`
 *    plus gameInstanceId/launchData when given — the community-standard
 *    form for joining a specific server (JobId from servers/Public).
 *    Without gameInstanceId/launchData needs it still works as a plain join.
 *  - format "legacy": the older simple official form
 *    `roblox://placeId={id}[&gameInstanceId=..][&launchData=..]`.
 *    (The roblox-player: protocol is NOT built: it requires an auth ticket.)
 * Both return verified:false — research marks every roblox:// entry
 * verified:false because launch was deliberately never executed.
 */
export function buildDeepLink(input: {
  placeId: number;
  gameInstanceId?: string;
  launchData?: string;
  format?: DeepLinkFormat;
}): DeepLinkResult {
  if (!isRecord(input)) {
    throw new RobloxWebError("buildDeepLink: input must be an object with a positive placeId", { code: "invalid_argument" });
  }
  const placeId = requirePositiveId(input.placeId, "placeId");
  const format: DeepLinkFormat = input.format === "legacy" ? "legacy" : "roblox";
  const gid = input.gameInstanceId && input.gameInstanceId.length > 0 ? input.gameInstanceId : undefined;
  const ld = input.launchData && input.launchData.length > 0 ? input.launchData : undefined;

  let uri: string;
  let notes: string;
  if (format === "legacy") {
    uri = `roblox://placeId=${placeId}`;
    if (gid) uri += `&gameInstanceId=${encodeURIComponent(gid)}`;
    if (ld) uri += `&launchData=${encodeURIComponent(ld)}`;
    notes = "Legacy simple form roblox://placeId= (official Developer Deeplinking announcement, Link 2; launchData supported, gameInstanceId appending is community-confirmed). "
      + "Research verified:false — format is high-confidence but launch was never executed; requires the user's own logged-in Roblox client. "
      + "Not built: roblox-player: legacy protocol (requires an auth ticket / .ROBLOSECURITY, usableUnauthenticated:false in research).";
  } else {
    uri = `roblox://experiences/start?placeId=${placeId}`;
    if (gid) uri += `&gameInstanceId=${encodeURIComponent(gid)}`;
    if (ld) uri += `&launchData=${encodeURIComponent(ld)}`;
    notes = "Modern form roblox://experiences/start?placeId=..&gameInstanceId=<JobId from servers/Public> (multiple independent DevForum reports 2023-2025; THE way to join a specific public server). "
      + "Research verified:false — format is high-confidence but launch was never executed; requires the user's own logged-in Roblox client. "
      + "A full/dead gameInstanceId may fall back to another server client-side.";
  }
  // Param-edge audit: cap built URI at the same 4096 launchUri accepts
  // (src/host/windows.ts validateLaunchUri) so built links are launchable.
  if (uri.length > 4096) {
    throw new RobloxWebError(`buildDeepLink: uri exceeds 4096 characters (launchData/gameInstanceId too large), got ${uri.length}`, { code: "invalid_argument" });
  }
  const out: DeepLinkResult = {
    uri, format, placeId, verified: false, notes,
  };
  if (gid) out.gameInstanceId = gid;
  if (ld) out.launchData = ld;
  return out;
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** Parse `a=1&b=2` (after a `?` or after `roblox://`) into a record. */
function parseParams(qs: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of qs.split("&")) {
    if (part.length === 0) continue;
    const eq = part.indexOf("=");
    if (eq < 0) { out[safeDecode(part)] = ""; continue; }
    out[safeDecode(part.slice(0, eq))] = safeDecode(part.slice(eq + 1));
  }
  return out;
}

function placeIdFromParams(p: Record<string, string>): number | undefined {
  const raw = p.placeId ?? p.placeid ?? p.place_id;
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/**
 * Tolerantly parse roblox:// and roblox-player: deeplinks back to
 * {placeId, gameInstanceId?, launchData?} (plus linkCode when present).
 * Also accepts the researched https://www.roblox.com/games/start form.
 * Throws RobloxWebError when no usable placeId can be found.
 */
export function parseDeepLink(uriInput: string): ParsedDeepLink {
  if (typeof uriInput !== "string" || uriInput.trim().length === 0) {
    throw new RobloxWebError("parseDeepLink: empty uri", { code: "invalid_argument" });
  }
  const uri = uriInput.trim();

  // roblox-player:1+launchmode:play+gameinfo:{ticket}+...+placelauncherurl:{enc}+...
  if (uri.startsWith("roblox-player:")) {
    const m = /placelauncherurl:([^+\s]+)/i.exec(uri);
    let target = m ? safeDecode(m[1]) : "";
    let placeId: number | undefined;
    const qIdx = target.indexOf("?");
    if (qIdx >= 0) placeId = placeIdFromParams(parseParams(target.slice(qIdx + 1)));
    if (placeId === undefined) {
      const dm = /placeId=(\d+)/.exec(target) ?? /placeId=(\d+)/.exec(uri);
      if (dm) placeId = Number(dm[1]);
    }
    if (placeId === undefined) {
      throw new RobloxWebError(`parseDeepLink: no placeId in roblox-player uri ${snippet(uri)}`, { code: "unparsable_deeplink" });
    }
    const out: ParsedDeepLink = { format: "roblox-player", placeId };
    // launchData is unsupported by this protocol (research) — surface none.
    return out;
  }

  if (uri.startsWith("roblox://")) {
    const rest = uri.slice("roblox://".length);
    const qIdx = rest.indexOf("?");
    let params: Record<string, string>;
    let format = "roblox";
    if (qIdx >= 0) {
      const path = rest.slice(0, qIdx);
      params = parseParams(rest.slice(qIdx + 1));
      if (path.includes("experiences/start")) format = "roblox-experiences-start";
      else if (path.length > 0) format = `roblox://${path}`;
    } else {
      // roblox://placeId=123&gameInstanceId=... form (no '?')
      params = parseParams(rest);
      format = "roblox-placeId";
    }
    const placeId = placeIdFromParams(params);
    if (placeId === undefined) {
      throw new RobloxWebError(`parseDeepLink: no placeId in roblox uri ${snippet(uri)}`, { code: "unparsable_deeplink" });
    }
    const out: ParsedDeepLink = { format, placeId };
    const gid = params.gameInstanceId ?? params.gameId;
    if (gid) out.gameInstanceId = gid;
    if (params.launchData) out.launchData = params.launchData;
    if (params.linkCode) out.linkCode = params.linkCode;
    return out;
  }

  // https://www.roblox.com/games/start?placeId=..&launchData=.. (researched, verified URL)
  // https://www.roblox.com/games/{placeId}/...?gameInstanceId=.. (tolerant bonus)
  const gamesPath = /\/games\/(\d+)(?:\/|\?|$)/.exec(uri);
  const qIdx = uri.indexOf("?");
  const params = qIdx >= 0 ? parseParams(uri.slice(qIdx + 1)) : {};
  let placeId = placeIdFromParams(params);
  if (placeId === undefined && gamesPath) placeId = Number(gamesPath[1]);
  if (placeId !== undefined && Number.isSafeInteger(placeId) && placeId > 0 &&
    (/^https?:\/\//i.test(uri) || uri.startsWith("/games/"))) {
    const out: ParsedDeepLink = { format: "web", placeId };
    const gid = params.gameInstanceId ?? params.gameId;
    if (gid) out.gameInstanceId = gid;
    if (params.launchData) out.launchData = params.launchData;
    if (params.privateServerLinkCode) out.linkCode = params.privateServerLinkCode;
    return out;
  }

  throw new RobloxWebError(`parseDeepLink: unrecognized deeplink ${snippet(uri)}`, { code: "unparsable_deeplink" });
}

/* ------------------------------ Share links ------------------------------ */
//
// Research basis: research/fix18-research.json `.shareLinks` (7 formats with
// verified flags from research/features-web.json). Only formats listed there
// are built/parsed:
//   private-server-share-link-new        https://www.roblox.com/share?code={code}&type=Server                 verified:true
//   deeplink-roblox-navigation-share-links  roblox://navigation/share_links?code={code}&type=Server            verified:false (launch unverified)
//   private-server-link-old              https://www.roblox.com/games/{placeId}?privateServerLinkCode={code}  verified:true
//   deeplink-roblox-experiences-start    roblox://experiences/start?placeId=..&gameInstanceId=..[&linkCode=..] verified:false
//   deeplink-roblox-placeid              roblox://placeId={placeId}&launchData=..                             verified:false
//   deeplink-web-games-start             https://www.roblox.com/games/start?placeId={placeId}&launchData=..   verified:true
//   deeplink-appsflyer-one-link          https://ro.blox.com/Ebh5?af_dp=..                                    verified:false (not parsed/built here)
//
// Codes are 32 hex chars (^[0-9a-fA-F]{32}$). New share codes are OPAQUE:
// never derive a placeId/linkCode from them (and never embed placeId in a new
// share link). The ledger/builder never launches anything.

const SHARE_CODE_RE = /^[0-9a-fA-F]{32}$/;

export type ShareLinkType = "Server" | "PrivateServer";

export interface ShareLinkBuildInput {
  placeId?: number;
  code?: string;
  jobId?: string;
  type?: ShareLinkType;
}

export interface ShareLinkBuildResult {
  uri: string;
  verified: boolean;
  notes: string;
}

export interface ParsedShareLink {
  placeId?: number;
  code?: string;
  jobId?: string;
  /** "Server" for the opaque new share link; "PrivateServer" for legacy placeId+linkCode forms. */
  type?: ShareLinkType;
}

interface ShareParseInternal {
  parsed: ParsedShareLink;
  verified: boolean;
  format: string;
  notes: string;
}

function validateShareCodeInput(code: string, label: string): string {
  if (!SHARE_CODE_RE.test(code)) {
    throw new RobloxWebError(
      `buildShareLink: invalid ${label} (expected 32 hex characters, research INVALID_SHARE_CODE); got ${snippet(code)}`,
      { code: "INVALID_SHARE_CODE" },
    );
  }
  return code;
}

function placeIdFromSearchParams(sp: URLSearchParams): number | undefined {
  const raw = sp.get("placeId") ?? sp.get("placeid") ?? sp.get("place_id");
  if (raw === null || raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function parseShareLinkInternal(uriInput: string): ShareParseInternal | null {
  if (typeof uriInput !== "string") return null;
  const raw = uriInput.trim();
  if (raw.length === 0) return null;

  // roblox://... deeplink forms (parsed by hand: URL() lowercases/merges the
  // `placeId=` style authority-less form).
  if (/^roblox:\/\//i.test(raw)) {
    const rest = raw.slice("roblox://".length);
    const qIdx = rest.indexOf("?");
    const pathRaw = qIdx >= 0 ? rest.slice(0, qIdx) : "";
    const qs = qIdx >= 0 ? rest.slice(qIdx + 1) : rest;
    const sp = new URLSearchParams(qs);
    const path = pathRaw.toLowerCase();

    if (path === "navigation/share_links") {
      const code = sp.get("code") ?? "";
      if (!SHARE_CODE_RE.test(code)) return null;
      if ((sp.get("type") ?? "") !== "Server") return null;
      return {
        parsed: { code, type: "Server" },
        verified: false,
        format: "deeplink-roblox-navigation-share-links",
        notes: "native counterpart of the new share link; format high confidence (observed 302 af_dp) but launch never executed (verified:false). Code is opaque; no placeId/linkCode can be derived.",
      };
    }

    if (path === "experiences/start") {
      const placeId = placeIdFromSearchParams(sp);
      if (placeId === undefined) return null;
      const linkCode = sp.get("linkCode");
      if (linkCode !== null) {
        if (!SHARE_CODE_RE.test(linkCode)) return null;
        return {
          parsed: { placeId, code: linkCode, type: "PrivateServer" },
          verified: false,
          format: "deeplink-roblox-experiences-start",
          notes: "old private-server form roblox://experiences/start?placeId=&linkCode= (medium confidence for linkCode, launch unverified, verified:false).",
        };
      }
      const gid = sp.get("gameInstanceId") ?? sp.get("gameId");
      const parsed: ParsedShareLink = { placeId };
      if (gid) parsed.jobId = gid;
      return {
        parsed,
        verified: false,
        format: "deeplink-roblox-experiences-start",
        notes: "roblox://experiences/start?placeId=[&gameInstanceId=<JobId>] (high confidence for placeId+gameInstanceId, launch never executed, verified:false).",
      };
    }

    // roblox://placeId={id}&launchData=... (also tolerates &gameInstanceId=)
    if (path === "" || path === "placeid" || /^placeid=/i.test(qs)) {
      const placeId = placeIdFromSearchParams(sp);
      if (placeId === undefined) return null;
      const parsed: ParsedShareLink = { placeId };
      const gid = sp.get("gameInstanceId") ?? sp.get("gameId");
      if (gid) parsed.jobId = gid;
      return {
        parsed,
        verified: false,
        format: "deeplink-roblox-placeid",
        notes: "roblox://placeId=..[&launchData=..] (high confidence format, launch never executed, verified:false).",
      };
    }

    return null;
  }

  let url: URL;
  try {
    let candidate = raw;
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) candidate = "https://" + candidate;
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase();
  if (host !== "www.roblox.com" && host !== "roblox.com") return null;
  const pathname = url.pathname;
  const sp = url.searchParams;

  // New opaque share link: https://www.roblox.com/share?code=<32hex>&type=Server
  if (pathname === "/share" || pathname === "/share/") {
    const code = sp.get("code") ?? "";
    if (!SHARE_CODE_RE.test(code)) return null;
    if ((sp.get("type") ?? "") !== "Server") return null;
    return {
      parsed: { code, type: "Server" },
      verified: true,
      format: "private-server-share-link-new",
      notes: "new private-server share link (verified:true — live GET returned 302 to ro.blox.com with af_dp=roblox://navigation/share_links). Code is opaque: no placeId/jobId derived; join by launching the URL verbatim.",
    };
  }

  // Web games/start fallback: placeId (+launchData); MUST NOT parse gameInstanceId.
  if (pathname === "/games/start" || pathname === "/games/start/") {
    const placeId = placeIdFromSearchParams(sp);
    if (placeId === undefined) return null;
    return {
      parsed: { placeId },
      verified: true,
      format: "deeplink-web-games-start",
      notes: "https://www.roblox.com/games/start?placeId=.. (&launchData=..) web fallback (verified:true for the URL; launch not executed). gameInstanceId is NOT honored/parsed by this form.",
    };
  }

  // Legacy private-server link: https://www.roblox.com/games/{placeId}?privateServerLinkCode=<32hex>
  const gamesMatch = /^\/games\/(\d+)\/?$/.exec(pathname);
  if (gamesMatch) {
    const linkCode = sp.get("privateServerLinkCode");
    if (linkCode === null) return null; // plain game page, not a share/private-server link
    if (!SHARE_CODE_RE.test(linkCode)) return null;
    const placeId = Number(gamesMatch[1]);
    if (!Number.isSafeInteger(placeId) || placeId <= 0) return null;
    return {
      parsed: { placeId, code: linkCode, type: "PrivateServer" },
      verified: true,
      format: "private-server-link-old",
      notes: "legacy private-server link (verified:true — dummy link returned 200 HTML; actual join not tested). linkCode can also be fed to roblox://experiences/start?placeId=&linkCode= (medium confidence, launch unverified).",
    };
  }

  return null;
}

/**
 * Build a researched share/join link. Strings only — never launches anything.
 *  - code + type "Server" (default): new opaque share link
 *    `https://www.roblox.com/share?code=<32hex>&type=Server` (verified:true;
 *    placeId/jobId inputs are ignored because the code is opaque).
 *  - code + type "PrivateServer": legacy private-server link
 *    `https://www.roblox.com/games/{placeId}?privateServerLinkCode=<32hex>`
 *    (verified:true; requires placeId).
 *  - no code: public-server / place join deeplink via buildDeepLink
 *    `roblox://experiences/start?placeId=..[&gameInstanceId=<jobId>]` (verified:false).
 * Throws RobloxWebError with code "INVALID_SHARE_CODE" for bad codes.
 */
export function buildShareLink(input: ShareLinkBuildInput): ShareLinkBuildResult {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new RobloxWebError("buildShareLink: input must be an object", { code: "invalid_argument" });
  }
  const rawCode = typeof input.code === "string" && input.code.trim().length > 0 ? input.code.trim() : undefined;
  const code = rawCode !== undefined ? validateShareCodeInput(rawCode, "code") : undefined;
  const type: ShareLinkType = input.type === "PrivateServer" ? "PrivateServer" : "Server";
  const jobId = typeof input.jobId === "string" && input.jobId.length > 0 ? input.jobId : undefined;

  if (type === "PrivateServer") {
    if (code === undefined) {
      throw new RobloxWebError("buildShareLink: type PrivateServer requires a 32-hex code", { code: "invalid_argument" });
    }
    if (typeof input.placeId !== "number") {
      throw new RobloxWebError("buildShareLink: type PrivateServer requires a positive placeId", { code: "invalid_argument" });
    }
    const placeId = requirePositiveId(input.placeId, "placeId");
    const uri = `https://www.roblox.com/games/${placeId}?privateServerLinkCode=${code}`;
    return {
      uri,
      verified: true,
      notes: "Legacy private-server link https://www.roblox.com/games/{placeId}?privateServerLinkCode=<32hex> (research private-server-link-old: verified:true — dummy link returned 200 HTML; actual join not tested). placeId owns the private server; linkCode may also be used with roblox://experiences/start?placeId=&linkCode= (medium confidence, launch unverified).",
    };
  }

  if (code !== undefined) {
    const uri = `https://www.roblox.com/share?code=${encodeURIComponent(code)}&type=Server`;
    const ignored: string[] = [];
    if (input.placeId !== undefined) ignored.push("placeId");
    if (jobId !== undefined) ignored.push("jobId");
    return {
      uri,
      verified: true,
      notes: "New private-server share link https://www.roblox.com/share?code=<32hex>&type=Server (research private-server-share-link-new: verified:true — live 302 to ro.blox.com with af_dp=roblox://navigation/share_links). Code is opaque: no placeId/linkCode inside or derivable"
        + (ignored.length > 0 ? `; ignored opaque-unrelated input field(s): ${ignored.join(", ")}` : "")
        + ". Cannot mint codes (owner Configure UI only); join by launching this URL verbatim or roblox://navigation/share_links?code=<code>&type=Server (launch unverified; /share rate limit 10 req/60s).",
    };
  }

  if (input.placeId === undefined) {
    throw new RobloxWebError("buildShareLink: provide placeId, or a 32-hex code (optionally type PrivateServer with placeId)", { code: "invalid_argument" });
  }
  const built = buildDeepLink({ placeId: input.placeId, gameInstanceId: jobId });
  return { uri: built.uri, verified: built.verified, notes: built.notes };
}

/**
 * Tolerantly parse researched share/join link formats. Returns null when the
 * input is not a recognized share link, has an invalid 32-hex code (research
 * INVALID_SHARE_CODE), or uses a non-Server share `type` (e.g. ExperienceInvite
 * is a different invite type). Never throws.
 *
 * Result shape: {placeId?, code?, jobId?, type?}
 *  - new share link / roblox://navigation/share_links -> {code, type:"Server"} (no placeId, ever)
 *  - legacy games/{id}?privateServerLinkCode= / roblox://experiences/start?...&linkCode= -> {placeId, code, type:"PrivateServer"}
 *  - roblox://experiences/start?placeId=&gameInstanceId= -> {placeId, jobId?}
 *  - roblox://placeId=.. -> {placeId, jobId? if gameInstanceId appended}
 *  - https://www.roblox.com/games/start?placeId=.. -> {placeId} (gameInstanceId NOT parsed for this form)
 */
export function parseShareLink(urlInput: string): ParsedShareLink | null {
  const internal = parseShareLinkInternal(urlInput);
  return internal === null ? null : internal.parsed;
}

export interface JoinInput {
  placeId?: number | string;
  uri?: string;
  /** Optional server targeting when building from a placeId (alias gameInstanceId). */
  jobId?: string;
  gameInstanceId?: string;
  launchData?: string;
}

export interface JoinResolution {
  uri: string;
  verified: boolean;
  notes: string;
}

/**
 * Module-level join-input resolver for roblox_join_server.
 *  - uri given: share links pass through verbatim with their researched
 *    verified flag (new /share and legacy games/{id} and games/start:true;
 *    all roblox:// deeplinks:false); other recognized deeplinks pass through
 *    verified:false; unrecognized URIs pass through verified:false (caller's
 *    explicit responsibility, matching the tool's prior as-is behavior).
 *  - placeId given (no uri): built via buildDeepLink -> verified:false.
 * Throws RobloxWebError("invalid_argument") when neither is usable.
 */
export function resolveJoinInput(input: JoinInput): JoinResolution {
  const inp: JoinInput = isRecord(input) ? (input as JoinInput) : {};
  const uriIn = typeof inp.uri === "string" ? inp.uri.trim() : "";
  if (uriIn.length > 0) {
    const share = parseShareLinkInternal(uriIn);
    if (share !== null) {
      return {
        uri: uriIn,
        verified: share.verified,
        notes: `Share link recognized as ${share.format}; passed through verbatim (verified:${share.verified}). ${share.notes}`,
      };
    }
    let parsed: ParsedDeepLink | null = null;
    try {
      parsed = parseDeepLink(uriIn);
    } catch {
      parsed = null;
    }
    if (parsed !== null) {
      return {
        uri: uriIn,
        verified: false,
        notes: `Caller-supplied ${parsed.format} uri passed through verbatim; not a live-verified share format (verified:false).`,
      };
    }
    return {
      uri: uriIn,
      verified: false,
      notes: "Caller-supplied uri passed through as-is; format not recognized by the share/deeplink parsers (verified:false).",
    };
  }
  const pidRaw = inp.placeId;
  const pidNum = typeof pidRaw === "string" && pidRaw.trim().length > 0 ? Number(pidRaw) : pidRaw;
  if (typeof pidNum !== "number" || !Number.isFinite(pidNum)) {
    throw new RobloxWebError("resolveJoinInput: provide a positive placeId or a uri", { code: "invalid_argument" });
  }
  const jobId = typeof inp.gameInstanceId === "string" && inp.gameInstanceId.length > 0
    ? inp.gameInstanceId
    : (typeof inp.jobId === "string" && inp.jobId.length > 0 ? inp.jobId : undefined);
  const launchData = typeof inp.launchData === "string" && inp.launchData.length > 0 ? inp.launchData : undefined;
  const built = buildDeepLink({ placeId: pidNum, gameInstanceId: jobId, launchData });
  return { uri: built.uri, verified: built.verified, notes: built.notes };
}
