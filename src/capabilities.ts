// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Capability registry + resolver (pure, no I/O).
 *
 * Registry data lives in ../capabilities.json (repo root), generated from
 * by an inline node script (see "_generated" key
 * in capabilities.json). Imported here with a JSON import attribute; the
 * emitted dist/capabilities.js resolves ../capabilities.json to the repo
 * root, and `npm run build` (tsc, NodeNext) stays clean.
 *
 * Conforms to CapabilityReport in ./bridge.ts — that interface is not
 * changed here. Matching never assumes: a canonical is "present" only when
 * the canonical name, an alias, or a namespace.name form was actually
 * reported in the scan (values "nil"/"undefined"/"" count as absent,
 * mirroring gate() in ./tools.ts).
 *
 * Scan honesty (Tier-A L2): the loader scan runs in the loader+polyfill
 * environment, and any rescan after roblox/polyfills.lua has loaded will
 * report polyfill-installed names exactly like executor-native ones. A
 * "present" verdict below therefore means present-in-scan only — it is
 * not proof that the executor natively provides the API, nor that the API
 * behaves correctly (presence != behavioural proof; see probe tiers in
 * src/probe/probes.ts). `polyfillAvailable` on a resolved entry marks the
 * ambiguous case: the polyfill catalog (src/host/polyfillCatalog.ts) has
 * an available polyfill/bridge for that name, so this scan hit could have
 * been polyfill-provided rather than executor-native.
 */
import type { CapabilityReport } from "./bridge.js";
import { polyfillFor } from "./host/polyfillCatalog.js";
import registryJson from "../capabilities.json" with { type: "json" };

/** One normalized registry entry (shape of each item in capabilities.json). */
export interface CanonicalApi {
  canonical: string;
  aliases: string[];
  namespaces: string[];
  signature: string;
  probe: string;
  fallback: string;
  confidence: string;
  verified: boolean;
  sources: string[];
}

/** Shape of capabilities.json. */
export interface RegistryFile {
  _generated?: string;
  generated_from: string;
  entries: CanonicalApi[];
}

export interface ResolvedEntry {
  status: "present" | "missing";
  /** Actual scan key that matched (scan casing preserved), or null. */
  matchedName: string | null;
  typeof: string | null;
  /**
   * True when the polyfill catalog has an available polyfill/bridge for
   * this canonical/matched name. Such a scan hit is ambiguous: it may be
   * polyfill-provided (loader rescan after polyfills.lua) rather than
   * executor-native. False does not prove native provenance either (the
   * loader itself installs some globals); it only means the catalog
   * offers no polyfill for the name. Presence alone never proves
   * behaviour — that is the probe tiers' job.
   */
  polyfillAvailable: boolean;
}

export interface CapabilityResolution {
  executor: string;
  scannedAt: string;
  resolved: Record<string, ResolvedEntry>;
  /** Present canonicals grouped by namespace (declared, plus dotted prefix). */
  byNamespace: Record<string, string[]>;
  /** Gated tools whose requirements are not met by this scan. */
  missingTools: string[];
  summary: string;
}

function stringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/**
 * Validate/normalize registry JSON (RegistryFile or bare CanonicalApi[])
 * into CanonicalApi[]. Pure: copies, never mutates the input.
 * Throws TypeError when the shape is not a registry at all.
 */
export function loadRegistry(json: unknown): CanonicalApi[] {
  const raw: unknown = Array.isArray(json)
    ? json
    : json && typeof json === "object" && Array.isArray((json as { entries?: unknown }).entries)
      ? (json as { entries: unknown[] }).entries
      : null;
  if (!raw) throw new TypeError("loadRegistry: expected { entries: [...] } or CanonicalApi[]");
  return (raw as Record<string, unknown>[]).map((e, i) => {
    if (!e || typeof e.canonical !== "string" || e.canonical === "") {
      throw new TypeError(`loadRegistry: entry ${i} has no canonical name`);
    }
    return {
      canonical: e.canonical,
      aliases: stringArray(e.aliases),
      namespaces: stringArray(e.namespaces),
      signature: typeof e.signature === "string" ? e.signature : "",
      probe: typeof e.probe === "string" ? e.probe : "",
      fallback: typeof e.fallback === "string" ? e.fallback : "",
      confidence: typeof e.confidence === "string" ? e.confidence : "unknown",
      verified: e.verified === true,
      sources: stringArray(e.sources),
    };
  });
}

/** Default registry, loaded from the generated capabilities.json. */
export const DEFAULT_REGISTRY: CanonicalApi[] = loadRegistry(registryJson);

/**
 * Capability requirements per gated tool, mirroring REQUIRED in ./tools.ts
 * gate() verbatim (same literal alternative names). Encoded as groups:
 * AND across groups, OR ("any of") within a group — every current tool has
 * a single group. Tools absent here have no gate requirement in tools.ts.
 * Note "screenshot" and "sendevent" are gate literals with no canonical
 * registry entry; they are matched against the raw scan directly.
 */
export const REQUIRED_FOR_TOOL: Record<string, string[][]> = {
  screenshot: [["screenshot", "takescreenshot", "takesscreenshot"]],
  script_decompile: [["decompile", "getscriptbytecode"]],
  remote_spy_start: [["hookmetamethod", "hookfunction"]],
  remote_spy_stop: [["hookmetamethod", "hookfunction"]],
  remote_events: [["hookmetamethod", "hookfunction"]],
  remote_spy_events: [["hookmetamethod", "hookfunction"]],
  click: [["VirtualInputManager", "keypress", "mouse1press", "mouse1click", "mousemoveabs", "sendevent"]],
  key_press: [["VirtualInputManager", "keypress", "keyclick", "sendevent"]],
  type_text: [["VirtualInputManager", "keypress", "keyclick", "sendevent"]],
};

function presentMap(report: CapabilityReport): Map<string, { name: string; type: string }> {
  const m = new Map<string, { name: string; type: string }>();
  for (const [k, v] of Object.entries(report?.present ?? {})) {
    const t = typeof v === "string" ? v : typeof v;
    if (t === "nil" || t === "undefined" || t === "") continue;
    m.set(k.toLowerCase(), { name: k, type: t });
  }
  return m;
}

/** Candidate scan keys for an entry, in priority order, de-duplicated. */
function candidates(entry: CanonicalApi): string[] {
  const out: string[] = [];
  const add = (s: string) => { if (s && !out.includes(s)) out.push(s); };
  add(entry.canonical);
  for (const a of entry.aliases) add(a);
  const tail = entry.canonical.split(".").pop() ?? entry.canonical;
  for (const ns of entry.namespaces) {
    add(`${ns}.${tail}`);
    // e.g. canonical "request" with namespace "http.request" -> "http.request"
    if (ns.endsWith(`.${tail}`)) add(ns);
  }
  return out;
}

/**
 * Executor name: report.executor when the scan reported one (verbatim).
 * Otherwise a clearly-labelled inference from scan namespaces — currently
 * only "syn.*" keys, which indicate the Synapse family. Other families
 * mostly expose shared global names, so no inference is attempted and the
 * result is "unknown" rather than a guess.
 */
export function detectExecutorName(report: CapabilityReport): string {
  if (report?.executor) return report.executor;
  for (const k of Object.keys(report?.present ?? {})) {
    const lower = k.toLowerCase();
    if (lower === "syn" || lower.startsWith("syn.")) return "synapse-family (inferred)";
  }
  return "unknown";
}

export function resolveCapabilities(
  report: CapabilityReport,
  registry: CanonicalApi[] = DEFAULT_REGISTRY,
): CapabilityResolution {
  const present = presentMap(report);
  const resolved: Record<string, ResolvedEntry> = {};
  const byNamespace: Record<string, string[]> = {};
  let presentCount = 0;

  for (const entry of registry) {
    let hit: { name: string; type: string } | undefined;
    for (const cand of candidates(entry)) {
      hit = present.get(cand.toLowerCase());
      if (hit) break;
    }
    if (hit) {
      presentCount += 1;
      const polyfillAvailable =
        polyfillFor(hit.name)?.status === "available" || polyfillFor(entry.canonical)?.status === "available";
      resolved[entry.canonical] = { status: "present", matchedName: hit.name, typeof: hit.type, polyfillAvailable };
      const namespaces = [...entry.namespaces];
      const dot = entry.canonical.indexOf(".");
      if (dot > 0) {
        const prefix = entry.canonical.slice(0, dot);
        if (!namespaces.includes(prefix)) namespaces.push(prefix);
      }
      for (const ns of namespaces) (byNamespace[ns] ??= []).push(entry.canonical);
    } else {
      resolved[entry.canonical] = { status: "missing", matchedName: null, typeof: null, polyfillAvailable: false };
    }
  }

  // Gate-faithful: a name counts when it was scanned literally (tools.ts
  // gate is case-insensitive over scan keys) or resolved via a canonical
  // entry (canonical/alias/namespace form matched).
  const namePresent = (name: string): boolean =>
    present.has(name.toLowerCase()) || resolved[name]?.status === "present";

  const missingTools = Object.entries(REQUIRED_FOR_TOOL)
    .filter(([, groups]) => !groups.every((group) => group.some(namePresent)))
    .map(([tool]) => tool);

  const executor = detectExecutorName(report);
  const scannedAt = report?.scannedAt ?? "";
  const summary =
    `executor=${executor} scannedAt=${scannedAt} present ${presentCount}/${registry.length} canonicals ` +
    `(scan-presence only, in the loader+polyfill environment: not proof of native executor APIs or of behaviour; ` +
    `per-entry polyfillAvailable marks hits a catalog polyfill/bridge could have provided); ` +
    (missingTools.length ? `missingTools: ${missingTools.join(", ")}` : "missingTools: none (all gated tools satisfied)");
  return { executor, scannedAt, resolved, byNamespace, missingTools, summary };
}

/** Human explanation of what a tool needs and what this scan is missing. */
export function missingExplanation(
  tool: string,
  resolution: CapabilityResolution,
  registry: CanonicalApi[] = DEFAULT_REGISTRY,
): string {
  const groups = REQUIRED_FOR_TOOL[tool];
  if (!groups) {
    return `Tool "${tool}" has no capability-gate requirement in src/tools.ts (no REQUIRED entry); nothing to explain for executor=${resolution.executor} scannedAt=${resolution.scannedAt}.`;
  }
  const byCanonical = new Map(registry.map((e) => [e.canonical, e]));
  const describe = (name: string): string => {
    const e = byCanonical.get(name);
    if (!e) return `${name} (no canonical registry entry; literal scan name required by the tools.ts gate)`;
    const sig = e.signature ? ` signature: ${e.signature}` : "";
    const fb = e.fallback ? ` fallback: ${e.fallback}` : "";
    return `${name} (${e.canonical}${sig};${fb})`;
  };
  // Verdict comes from resolution.missingTools (computed in
  // resolveCapabilities, where the raw scan is available — including direct
  // gate literals like "screenshot"/"sendevent" that have no canonical
  // entry). Per-name detail below uses resolved canonicals, which already
  // reflect alias/namespace matches via matchedName.
  const met = (name: string): boolean => resolution.resolved[name]?.status === "present";
  if (!resolution.missingTools.includes(tool)) {
    const got = groups.flat().filter(met);
    const detail = got.length ? `present: ${got.join(", ")}` : "satisfied via a direct gate-literal scan name";
    return `Tool "${tool}" requirements satisfied by executor=${resolution.executor} scannedAt=${resolution.scannedAt} (${detail}).`;
  }
  const missingGroups = groups.filter((g) => !g.some(met));
  const shownGroups = missingGroups.length ? missingGroups : groups;
  const needs = shownGroups.map((g) => `any of [${g.map(describe).join(" | ")}]`).join(" AND ");
  return `Tool "${tool}" is blocked: needs ${needs}. None of those were present in the scan (executor=${resolution.executor}, scannedAt=${resolution.scannedAt}); absent from the scan counts as missing — load/provide an executor+loader exposing one and re-scan; do not dispatch a guessed call.`;
}

export interface ExplainMissingOptions {
  /** Real bridge clientKey (e.g. from bridge.clientStatus().clientKey); never fabricated. */
  clientKey?: string | null;
  /** Raw scan report, when `source` is a resolution, for executor/present detail. */
  report?: CapabilityReport | null;
  /** Explicit required alternatives, used when the tool has no REQUIRED_FOR_TOOL entry. */
  required?: string[];
}

export type ExplainMissingSource = CapabilityResolution | CapabilityReport;

function isResolution(v: ExplainMissingSource): v is CapabilityResolution {
  return !!v && typeof v === "object" && "resolved" in v && "missingTools" in v;
}

function usableName(v: string | null | undefined): string | undefined {
  const t = typeof v === "string" ? v.trim() : "";
  return t && t.toLowerCase() !== "unknown" ? t : undefined;
}

/**
 * Data-driven, executor-specific explanation for a capability-gate failure.
 * Pure: derives the searched/missing API lists and the executor name from the
 * actual CapabilityReport / CapabilityResolution (present/missing), never
 * hardcoding an executor name and never inventing function names.
 * Accepts either a CapabilityResolution (from resolveCapabilities) or a raw
 * CapabilityReport (resolved internally).
 */
export function explainMissing(
  toolName: string,
  source: ExplainMissingSource,
  options: ExplainMissingOptions = {},
): string {
  const canonicalTool = toolName === "remote_spy_events" ? "remote_spy_start" : toolName;
  const report: CapabilityReport | null =
    options.report ?? (!isResolution(source) ? (source as CapabilityReport) : null);
  const resolution: CapabilityResolution = isResolution(source)
    ? source
    : resolveCapabilities(source as CapabilityReport);
  // report.executor ?? clientKey ?? resolution executor ?? "connected executor"
  const executorName =
    usableName(report?.executor) ??
    usableName(options.clientKey ?? null) ??
    usableName(resolution.executor) ??
    "connected executor";

  const groups =
    REQUIRED_FOR_TOOL[canonicalTool] ??
    REQUIRED_FOR_TOOL[toolName] ??
    (options.required && options.required.length ? [options.required] : []);
  const searched = [...new Set(groups.flat())];

  if (!groups.length) {
    return `Tool "${toolName}" has no capability-gate requirement for ${executorName}; nothing is missing (scannedAt=${resolution.scannedAt || report?.scannedAt || "unknown"}).`;
  }

  // Satisfied verdict comes from the resolver (it accounts for gate literals
  // with no canonical entry, e.g. "screenshot", matched directly in the scan).
  const satisfied =
    !resolution.missingTools.includes(canonicalTool) && !resolution.missingTools.includes(toolName);
  if (satisfied) {
    return `Tool "${toolName}" requirements satisfied on ${executorName} (present from searched canonical APIs: ${searched.join(", ")}; scannedAt=${resolution.scannedAt || report?.scannedAt || "unknown"}).`;
  }

  const presentLower = new Set<string>();
  if (report) {
    for (const [k, v] of Object.entries(report.present ?? {})) {
      if (v !== "nil" && v !== "undefined" && v !== "") presentLower.add(k.toLowerCase());
    }
  }
  for (const [k, e] of Object.entries(resolution.resolved)) {
    if (e.status === "present") {
      presentLower.add(k.toLowerCase());
      if (e.matchedName) presentLower.add(e.matchedName.toLowerCase());
    }
  }
  const missing = searched.filter((n) => !presentLower.has(n.toLowerCase()));
  // Resolver verdict wins over literal-name detail: if it says blocked but a
  // listed name looks present only via resolved detail, still list searched set.
  const missingShown = missing.length ? missing : searched;
  const scannedAt = resolution.scannedAt || report?.scannedAt || "unknown";

  const isSpy = canonicalTool.startsWith("remote_spy") || canonicalTool === "remote_events";
  if (isSpy) {
    return `${executorName} does not expose remote-spy hooks in its capability scan (searched canonical APIs: ${searched.join(", ")}; missing: ${missingShown.join(", ")}), so remote spy hooks are unavailable on ${executorName} and "${toolName}" was not dispatched. Working alternative on this executor: use snapshot_take/snapshot_diff together with instance_search polling to observe changes.`;
  }
  if (canonicalTool === "screenshot") {
    return `${executorName} exposes no screenshot API in its capability scan (searched canonical APIs: ${searched.join(", ")}; missing: ${missingShown.join(", ")}), so screenshot was not dispatched. Working alternative on this executor: use snapshot_take/instance_tree to inspect the game state.`;
  }
  return `Tool "${toolName}" is blocked on ${executorName}: searched canonical APIs [${searched.join(", ")}], missing [${missingShown.join(", ")}] in the scan (scannedAt=${scannedAt}). Not dispatching a guessed call; re-scan with an executor exposing a required API, or use a working alternative available on this executor (e.g. snapshot_take/instance_search polling where applicable).`;
}
