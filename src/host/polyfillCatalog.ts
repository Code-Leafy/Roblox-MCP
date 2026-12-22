// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Polyfill availability catalog (pure lookup, no I/O).
 *
 * Built from unc-proof.json (121 items: A26/B19/C15/D61) and
 * cross-checked against what actually exists in this repo:
 *  - roblox/polyfills.lua: tryInstall(...) guards that really assign a
 *    global/path (recorded in __ROBLOX_MCP_POLYFILLS__). Tier A/C items
 *    with a real installer are "available" (pure-luau / standard-api).
 *    crypt.encrypt/crypt.decrypt are tier A in research but the pack
 *    explicitly records them skipped (no verified AES port) -> "gated".
 *    Drawing.new is installed only as an *erroring stub* and recorded
 *    skipped, so it stays tier D / impossible (never "available").
 *  - src/host/proxy.ts: handleProxyRequest exists -> request/syn.request
 *    are available via bridge-proxy at /proxy/http.
 *  - src/host/vfs.ts: VirtualFS implements readfile, writefile,
 *    appendfile, isfile, isfolder, listfiles, makefolder, delfile,
 *    delfolder -> available via bridge-vfs at /fs/*.
 *  Tier B items with no handler above are "gated" (honest: a route is
 *  named as the future bridge route, but nothing serves it yet).
 *  Tier D items are "impossible" in pure Luau, except executor-dependent
 *  native capabilities (hooks/closure fabrication/loadstring/checkcaller/
 *  isexecutorclosure) which are "gated": another executor may expose them
 *  natively, but no polyfill/bridge can synthesize them.
 */

export interface PolyfillEntry {
  name: string;
  tier: "A" | "B" | "C" | "D";
  status: "available" | "gated" | "impossible";
  via?: "pure-luau" | "bridge-proxy" | "bridge-vfs" | "bridge-clipboard" | "standard-api";
  route?: string;
  reason?: string;
}

// Tier membership verbatim from unc-proof.json item names.
const TIER_A = [
  "Drawing", "Drawing.Fonts", "WebSocket",
  "base64decode", "base64encode", "crypt.base64decode", "crypt.base64encode",
  "crypt.decrypt", "crypt.encrypt", "crypt.generatebytes", "crypt.generatekey",
  "crypt.hash", "getgenv", "getrenv", "identifyexecutor", "iscclosure",
  "islclosure", "isreadonly", "lz4compress", "lz4decompress", "rconsoleclear",
  "rconsolecreate", "rconsoledestroy", "rconsoleinput", "rconsoleprint",
  "rconsolesettitle",
] as const;

const TIER_B = [
  "WebSocket.connect", "appendfile", "delfile", "delfolder", "dofile",
  "getclipboard", "getcustomasset", "isfolder", "isfile", "listfiles", "loadfile",
  "makefolder", "messagebox", "queue_on_teleport", "readfile", "request",
  "setclipboard", "setrbxclipboard", "syn.request", "writefile",
] as const;

const TIER_C = [
  "getinstances", "getloadedmodules", "getrunnablescripts", "getrunningscripts",
  "getscripts", "isrbxactive", "mouse1click", "mouse1press", "mouse1release",
  "mouse2click", "mouse2press", "mouse2release", "mousemoveabs",
  "mousemoverel", "mousescroll",
] as const;

const TIER_D = [
  "Drawing.new", "cache.invalidate", "cache.iscached", "cache.replace",
  "checkcaller", "cleardrawcache", "cloneref", "clonefunction",
  "compareinstances", "debug.getconstant", "debug.getconstants",
  "debug.getinfo", "debug.getproto", "debug.getprotos", "debug.getstack",
  "debug.getupvalue", "debug.getupvalues", "debug.setconstant",
  "debug.setstack", "debug.setupvalue", "decompile", "filtergc",
  "fireclickdetector", "fireproximityprompt", "firesignal", "firetouchinterest",
  "fireresource", "getcallbackvalue", "getcallingscript", "getconnections",
  "getfunctionhash", "getgc", "gethiddenproperty", "gethui",
  "getnamecallmethod", "getnilinstances", "getrawmetatable", "getreg",
  "getscriptbytecode", "getscriptclosure", "getscriptfromthread",
  "getscripthash", "getsenv", "getthreadidentity", "hookfunction",
  "hookmetamethod", "isexecutorclosure", "isrenderobj", "isscriptable",
  "loadstring", "newcclosure", "getrenderproperty", "replicatesignal",
  "restorefunction", "setfpscap", "sethiddenproperty", "setrawmetatable",
  "setreadonly", "setscriptable", "setthreadidentity", "setrenderproperty",
] as const;

// Tier A/C names with a real installer in roblox/polyfills.lua (assignGlobal/
// assignPath under a tryInstall guard). Everything A/C except the two below.
const NOT_IN_PACK = new Set(["crypt.encrypt", "crypt.decrypt"]);

// Tier B names with an existing host handler.
const B_VFS = new Set([
  "readfile", "writefile", "appendfile", "isfile", "isfolder",
  "listfiles", "makefolder", "delfile", "delfolder",
]);
const B_PROXY = new Set(["request", "syn.request"]);
const B_CLIPBOARD = new Set(["setclipboard", "getclipboard", "setrbxclipboard"]);

// Tier D names that are executor-dependent rather than impossible in
// principle: a (different) executor may provide them natively.
const D_HOOK_GATED = new Set([
  "hookmetamethod", "hookfunction", "getnamecallmethod",
  "newcclosure", "clonefunction", "restorefunction",
]);
const D_NATIVE_GATED = new Set(["loadstring", "checkcaller", "isexecutorclosure"]);

function entryFor(name: string, tier: PolyfillEntry["tier"]): PolyfillEntry {
  if (tier === "A" || tier === "C") {
    if (NOT_IN_PACK.has(name)) {
      return {
        name, tier, status: "gated", via: "pure-luau",
        reason: "catalogued tier A but not in pack: roblox/polyfills.lua records crypt.encrypt/crypt.decrypt skipped (AES-256 port unverified; recommended host bridge crypto endpoint does not exist yet)",
      };
    }
    const e: PolyfillEntry = {
      name, tier, status: "available",
      via: tier === "A" ? "pure-luau" : "standard-api",
    };
    if (name === "Drawing") e.reason = "shell table only (Drawing.new is tier D; no renderer)";
    if (name === "WebSocket") e.reason = "shell table only (WebSocket.connect is tier B)";
    if (name === "crypt.hash") e.reason = "fnv1a/djb2 only in the pure-Luau pack; md5/sha are not faked";
    return e;
  }
  if (tier === "B") {
    if (B_PROXY.has(name)) {
      return { name, tier, status: "available", via: "bridge-proxy", route: "/proxy/http" };
    }
    if (B_VFS.has(name)) {
      return { name, tier, status: "available", via: "bridge-vfs", route: "/fs/*" };
    }
    if (B_CLIPBOARD.has(name)) {
      return { name, tier, status: "available", via: "bridge-clipboard", route: "/clipboard" };
    }
    const planned: Record<string, { via: PolyfillEntry["via"]; route: string; note: string }> = {
      getcustomasset: { via: "bridge-vfs", route: "/fs/customasset", note: "no handler in src/host/vfs.ts yet" },
      loadfile: { via: "bridge-vfs", route: "/fs/*", note: "no handler in src/host/vfs.ts yet; also needs loadstring (tier D)" },
      dofile: { via: "bridge-vfs", route: "/fs/*", note: "no handler in src/host/vfs.ts yet; also needs loadstring (tier D)" },
      "WebSocket.connect": { via: "bridge-proxy", route: "/proxy/websocket", note: "no WebSocket relay handler in src/host/proxy.ts yet" },
      messagebox: { via: "bridge-proxy", route: "/host/messagebox", note: "no OS-dialog handler yet" },
      queue_on_teleport: { via: "bridge-proxy", route: "/host/queue_on_teleport", note: "no teleport-queue handler yet" },
    };
    const p = planned[name] ?? { via: "bridge-proxy" as const, route: "/proxy/http", note: "no handler yet" };
    return { name, tier, status: "gated", via: p.via, route: p.route, reason: `tier B bridge item gated: ${p.note}` };
  }
  // Tier D: never available.
  if (D_HOOK_GATED.has(name)) {
    return { name, tier, status: "gated", reason: "native-hook-required" };
  }
  if (D_NATIVE_GATED.has(name)) {
    return { name, tier, status: "gated", reason: "executor-dependent: native capability required; not polyfillable in pure Luau" };
  }
  return {
    name, tier, status: "impossible",
    reason: "tier D: native VM/engine internals required; no pure-Luau polyfill or bridge route",
  };
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const raw: PolyfillEntry[] = [
  ...TIER_A.map((n) => entryFor(n, "A")),
  ...TIER_B.map((n) => entryFor(n, "B")),
  ...TIER_C.map((n) => entryFor(n, "C")),
  ...TIER_D.map((n) => entryFor(n, "D")),
];

/** All 121 unc-proof items plus getclipboard parity, deterministically ordered by name (code-unit). */
export const POLYFILL_CATALOG: PolyfillEntry[] = [...raw].sort((x, y) => cmp(x.name, y.name));

const BY_NAME = new Map(POLYFILL_CATALOG.map((e) => [e.name, e]));

/**
 * Alias (lowercase) -> canonical catalog name. Sourced from
 * executor-api.json aliases plus names the polyfill pack itself installs
 * as aliases. The aliases below take precedence over an exact catalog
 * name only where the task/research treats them as the same API:
 * syn.request -> request, crypt.base64encode -> base64encode, etc.
 */
const ALIASES: Record<string, string> = {
  "syn.request": "request",
  "syn.http_request": "request",
  "syn.http.request": "request",
  "http_request": "request",
  "http.request": "request",
  "httprequest": "request",
  "crypt.base64encode": "base64encode",
  "crypt.base64decode": "base64decode",
  "crypt.base64_encode": "base64encode",
  "crypt.base64_decode": "base64decode",
  "crypt.base64.encode": "base64encode",
  "crypt.base64.decode": "base64decode",
  "base64.encode": "base64encode",
  "base64.decode": "base64decode",
  "base64_encode": "base64encode",
  "base64_decode": "base64decode",
  "base64encode": "base64encode",
  "base64decode": "base64decode",
  "getexecutorname": "identifyexecutor",
  "isgameactive": "isrbxactive",
  "consoleclear": "rconsoleclear",
  "consolecreate": "rconsolecreate",
  "consoledestroy": "rconsoledestroy",
  "consoleinput": "rconsoleinput",
  "consoleprint": "rconsoleprint",
  "consolesettitle": "rconsolesettitle",
  "rconsolename": "rconsolesettitle",
  "hookfunc": "hookfunction",
  "createfolder": "makefolder",
  "toclipboard": "setclipboard",
  "set_clipboard": "setclipboard",
  "syn.write_clipboard": "setclipboard",
  "queueonteleport": "queue_on_teleport",
  "queueteleport": "queue_on_teleport",
  "syn.queue_on_teleport": "queue_on_teleport",
  "crypt.lz4compress": "lz4compress",
  "crypt.lz4decompress": "lz4decompress",
  "crypt.custom.encrypt": "crypt.encrypt",
  "crypt.custom.decrypt": "crypt.decrypt",
};

/** Every lookup key (canonical + alias, lowercase) that resolves to an entry. */
const ALIAS_KEYS_FOR = new Map<string, string[]>();
for (const e of POLYFILL_CATALOG) {
  const keys = [e.name.toLowerCase()];
  ALIAS_KEYS_FOR.set(e.name, keys);
}
for (const [alias, canonical] of Object.entries(ALIASES)) {
  const keys = ALIAS_KEYS_FOR.get(canonical);
  if (keys && !keys.includes(alias)) keys.push(alias);
}

/** Alias-aware lookup. Returns the canonical catalog entry, or undefined. */
export function polyfillFor(name: string): PolyfillEntry | undefined {
  if (typeof name !== "string" || name === "") return undefined;
  const key = name.toLowerCase();
  const aliased = ALIASES[key];
  if (aliased !== undefined) return BY_NAME.get(aliased);
  return BY_NAME.get(name) ?? BY_NAME.get(key);
}

export type AvailabilityStatus = "native" | "polyfill" | "bridge" | "gated" | "impossible";
export interface AvailabilityEntry {
  name: string;
  status: AvailabilityStatus;
}

/** Accepts a flat present-map or a { present: {...} } report-shaped object. */
export type PresentInput =
  | Record<string, string>
  | { present: Record<string, string> };

function presentKeys(input: PresentInput | undefined | null): Set<string> {
  const out = new Set<string>();
  if (!input || typeof input !== "object") return out;
  const map: Record<string, unknown> =
    "present" in input && input.present && typeof input.present === "object"
      ? (input.present as Record<string, unknown>)
      : (input as Record<string, unknown>);
  for (const [k, v] of Object.entries(map)) {
    const t = typeof v === "string" ? v : typeof v;
    if (t === "nil" || t === "undefined" || t === "") continue;
    out.add(k.toLowerCase());
  }
  return out;
}

/**
 * Given a live scan's present map (name -> typeof string, as in
 * CapabilityReport.present), classify every catalog entry:
 * native if present (canonical or alias key), else polyfill if an
 * available tier A/C entry, bridge if an available tier B entry,
 * else gated/impossible per the catalog.
 *
 * Honesty note (Tier-A L2): "native" here means present-in-the-supplied
 * scan map only. A name->typeof map carries no provenance, and a loader
 * rescan taken after roblox/polyfills.lua loaded reports polyfill-
 * installed names identically to executor-native ones — so "native"
 * from this function must not be read as "proven executor-provided" or
 * as behavioural proof. Distinguishing those needs a pre-polyfill scan
 * or the loader's installed-names record, neither of which this pure
 * lookup can see; callers that report counts should say so (see
 * resolveCapabilities in src/capabilities.ts).
 */
export function availabilityFor(
  capabilityReportPresent: Record<string, string> | { present: Record<string, string> },
): AvailabilityEntry[] {
  const present = presentKeys(capabilityReportPresent);
  return POLYFILL_CATALOG.map((e) => {
    const keys = ALIAS_KEYS_FOR.get(e.name) ?? [e.name.toLowerCase()];
    if (keys.some((k) => present.has(k))) return { name: e.name, status: "native" as const };
    if (e.status === "available") {
      return { name: e.name, status: e.tier === "B" ? ("bridge" as const) : ("polyfill" as const) };
    }
    return { name: e.name, status: e.status === "gated" ? ("gated" as const) : ("impossible" as const) };
  });
}

export interface CoverageSummary {
  native: number;
  polyfill: number;
  bridge: number;
  gated: number;
  impossible: number;
  total: number;
}

/**
 * Counts by availability status. With no report, counts the catalog's
 * intrinsic availability (native = 0). With a report, counts
 * availabilityFor(report) — native then reflects the live scan.
 */
export function coverageSummary(report?: PresentInput): CoverageSummary {
  const rows: AvailabilityEntry[] = report
    ? availabilityFor(report as Record<string, string> & { present: Record<string, string> })
    : POLYFILL_CATALOG.map((e) => ({
        name: e.name,
        status: (e.status === "available"
          ? e.tier === "B" ? "bridge" : "polyfill"
          : e.status) as AvailabilityStatus,
      }));
  const s: CoverageSummary = { native: 0, polyfill: 0, bridge: 0, gated: 0, impossible: 0, total: rows.length };
  for (const r of rows) s[r.status] += 1;
  return s;
}
