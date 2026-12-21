// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Orientation brief builder: a pure, defensive digest of whatever profile /
// ref-graph / coverage / history facts the caller has on hand. Garbage in
// produces a safe empty brief; buildBrief never throws.

export interface BriefCounts {
  scripts: number;
  remotes: number;
  urls: number;
  constants: number;
}

export interface BriefInput {
  placeId?: string | number;
  gameName?: string;
  counts: BriefCounts;
  topRemotes?: Array<{ name: string; calls: number }>;
  entryPoints?: Array<{ path: string; inbound: number }>;
  coverageSummary?: Record<string, number>;
  historyTrend?: Array<{ at: string; scripts: number; remotes: number }>;
  obfuscationHints?: string[];
}

export interface BriefTopRemote { name: string; calls: number }
export interface BriefEntryPoint { path: string; inbound: number }
export interface BriefHistoryPoint { at: string; scripts: number; remotes: number }

export interface BriefHistoryTrend {
  first: BriefHistoryPoint;
  last: BriefHistoryPoint;
  deltas: { scripts: number; remotes: number };
}

export interface Brief {
  title: string;
  headline: string;
  counts: BriefCounts;
  /** Validated numeric placeId when supplied (MB-20); absent otherwise. */
  placeId?: number;
  topRemotes: BriefTopRemote[];
  entryPoints: BriefEntryPoint[];
  historyTrend: BriefHistoryTrend | null;
  startHere: string[];
  caveats: string[];
}

/**
 * strict placeId validation. Accepts a finite positive integer number
 * or a decimal-digit string (trimmed). Returns null for anything else
 * (non-numeric strings, floats, <= 0, NaN/Infinity, > MAX_SAFE_INTEGER) so the
 * caller can reject with a typed invalid_argument error instead of building a
 * zeroed brief titled "Place not-a-number".
 */
export function parsePlaceId(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const t = raw.trim();
    if (!/^\d+$/.test(t)) return null;
    const n = Number(t);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

/** Alias matching the "orientation brief" name. */
export type OrientationBrief = Brief;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function toCount(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

function toCleanString(v: unknown): string {
  return typeof v === "string" ? v.replace(/[\r\n]+/g, " ").trim() : "";
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function emptyBrief(): Brief {
  return {
    title: "Unknown place",
    headline: "Unknown place: 0 scripts, 0 remotes, 0 urls, 0 constants",
    counts: { scripts: 0, remotes: 0, urls: 0, constants: 0 },
    topRemotes: [],
    entryPoints: [],
    historyTrend: null,
    startHere: [
      "Run harvest (script/remote discovery) for this place — no profile data supplied yet.",
    ],
    caveats: ["no profile data supplied"],
  };
}

/** Coverage percent (0..100) from a summary record, or null when unknown. */
function coveragePercent(summary: Record<string, number>): number | null {
  const pick = (k: string): number | null => {
    const v = summary[k];
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  };
  const direct = pick("percentCoveredOfPossible") ?? pick("percentCovered") ?? pick("percent");
  if (direct !== null) return direct;
  const covered = pick("covered");
  const gated = pick("gated");
  if (covered !== null && gated !== null && covered + gated > 0) {
    return (covered / (covered + gated)) * 100;
  }
  if (covered !== null) {
    const impossible = pick("impossible") ?? 0;
    const total = covered + gated0(gated) + impossible;
    return total > 0 ? (covered / total) * 100 : null;
  }
  return null;
}
function gated0(v: number | null): number { return v ?? 0; }

function buildBriefInner(raw: unknown): Brief {
  const input: Record<string, unknown> = isRecord(raw) ? raw : {};
  const countsRaw: Record<string, unknown> = isRecord(input["counts"]) ? input["counts"] : {};
  const counts: BriefCounts = {
    scripts: toCount(countsRaw["scripts"]),
    remotes: toCount(countsRaw["remotes"]),
    urls: toCount(countsRaw["urls"]),
    constants: toCount(countsRaw["constants"]),
  };

  const placeIdRaw = input["placeId"];
  const placeIdProvided =
    placeIdRaw !== undefined && placeIdRaw !== null &&
    !(typeof placeIdRaw === "string" && placeIdRaw.trim() === "");
 // an invalid placeId is never echoed into the title or headline.
  const placeIdNum = placeIdProvided ? parsePlaceId(placeIdRaw) : null;
  const placeId = placeIdNum !== null ? String(placeIdNum) : "";
  const gameName = toCleanString(input["gameName"]);
  // Never fabricate a resolved-looking title from an id: a numeric placeId
  // alone is an identifier, not a title. Real titles arrive as gameName.
  const title = gameName || (placeId ? `Place ${placeId} (title unresolved)` : "Unknown place");

  // Top remotes: valid entries only, most-called first, top 10 passthrough.
  const topRemotes: BriefTopRemote[] = [];
  if (Array.isArray(input["topRemotes"])) {
    for (const item of input["topRemotes"] as unknown[]) {
      if (!isRecord(item)) continue;
      const name = toCleanString(item["name"]) || toCleanString(item["path"]);
      if (!name) continue;
      topRemotes.push({ name, calls: toCount(item["calls"]) });
    }
  }
  topRemotes.sort((a, b) => b.calls - a.calls || cmpStr(a.name, b.name));
  const topRemotesTotal = topRemotes.length;
  const topRemotesTop = topRemotes.slice(0, 10);

  const entryPoints: BriefEntryPoint[] = [];
  if (Array.isArray(input["entryPoints"])) {
    for (const item of input["entryPoints"] as unknown[]) {
      if (!isRecord(item)) continue;
      const path = toCleanString(item["path"]);
      if (!path) continue;
      entryPoints.push({ path, inbound: toCount(item["inbound"]) });
    }
  }
  entryPoints.sort((a, b) => b.inbound - a.inbound || cmpStr(a.path, b.path));
  const entryPointsTotal = entryPoints.length;
  const entryPointsTop = entryPoints.slice(0, 10);

  // Coverage summary (sanitized copy).
  const coverageSummary: Record<string, number> = {};
  if (isRecord(input["coverageSummary"])) {
    for (const [k, v] of Object.entries(input["coverageSummary"])) {
      if (typeof v === "number" && Number.isFinite(v)) coverageSummary[k] = v;
    }
  }
  const pct = Object.keys(coverageSummary).length ? coveragePercent(coverageSummary) : null;
  const coverageLow = pct !== null && pct < 50;

  // History trend.
  let historyTrend: BriefHistoryTrend | null = null;
  if (Array.isArray(input["historyTrend"])) {
    const points: BriefHistoryPoint[] = [];
    for (const item of input["historyTrend"] as unknown[]) {
      if (!isRecord(item)) continue;
      const at = toCleanString(item["at"]);
      if (!at) continue;
      points.push({ at, scripts: toCount(item["scripts"]), remotes: toCount(item["remotes"]) });
    }
    if (points.length > 0) {
      const first = points[0] as BriefHistoryPoint;
      const last = points[points.length - 1] as BriefHistoryPoint;
      historyTrend = {
        first, last,
        deltas: { scripts: last.scripts - first.scripts, remotes: last.remotes - first.remotes },
      };
    }
  }

  const hints: string[] = [];
  if (Array.isArray(input["obfuscationHints"])) {
    for (const h of input["obfuscationHints"] as unknown[]) {
      const s = toCleanString(h);
      if (s) hints.push(s);
    }
  }

  const headlineParts = [
    `${counts.scripts} scripts`,
    `${counts.remotes} remotes`,
    `${counts.urls} urls`,
    `${counts.constants} constants`,
  ];
  let headline = `${title}: ${headlineParts.join(", ")}`;
  const topRemote = topRemotesTop[0];
  const topEntry = entryPointsTop[0];
  if (topRemote) headline += `; most-called remote ${topRemote.name} (${topRemote.calls} calls)`;
  if (topEntry) headline += `; top entry point ${topEntry.path} (${topEntry.inbound} inbound)`;

  // Start-here suggestions, generated only from what is actually present.
  const startHere: string[] = [];
  const push = (s: string): void => {
    if (startHere.length < 6 && !startHere.includes(s)) startHere.push(s);
  };
  if (counts.scripts === 0) {
    push("Run harvest (script discovery) for this place — 0 scripts recorded so far.");
  }
  if (topEntry) {
    push(`Start at entry script ${topEntry.path} (${topEntry.inbound} inbound references) in the ref-graph.`);
  }
  if (topRemote) {
    push(`Inspect most-called remote ${topRemote.name} (${topRemote.calls} calls) via ref-graph, then shadow it.`);
  }
  if (coverageLow) {
    push(`Coverage is low (${Math.round(pct as number)}% of possible covered) — run shadow-capture to observe live remotes/state.`);
  } else if (counts.remotes > 0 && topRemotesTop.length === 0) {
    push("Run shadow-capture / remote-spy to rank these remotes by call volume.");
  } else if (topRemote) {
    push(`Shadow-capture ${topRemote.name} to observe its live traffic.`);
  }
  if (counts.scripts === 0 && counts.remotes === 0) {
    push("Run harvest first (place discovery) before deeper analysis.");
  }
  if (historyTrend && (historyTrend.deltas.scripts > 0 || historyTrend.deltas.remotes > 0)) {
    push(`Inventory grew (scripts ${historyTrend.deltas.scripts >= 0 ? "+" : ""}${historyTrend.deltas.scripts}, remotes ${historyTrend.deltas.remotes >= 0 ? "+" : ""}${historyTrend.deltas.remotes}) — check whatChanged for the latest version.`);
  }
  if (counts.urls > 0 && startHere.length < 6) {
    push(`Review the ${counts.urls} recorded URLs/endpoints for external surfaces.`);
  }
  if (hints.length > 0) {
    push(`Obfuscation hint: ${hints[0]} — deobfuscate/analyze the top entry script first.`);
  }
  if (startHere.length === 0) {
    push("Start from the profile report and ref-graph for this place.");
  }

  const caveats: string[] = [];
  if (placeIdProvided && placeIdNum === null) {
    caveats.push(`invalid placeId ${JSON.stringify(placeIdRaw)} (expected a positive integer) - ignored`);
  }
  if (!gameName && placeId) {
    caveats.push("game title not resolved (no gameName supplied) - title shows the placeId only");
  }
  if (!gameName && !placeId) caveats.push("place identity not supplied");
  if (counts.scripts === 0 && counts.remotes === 0 && counts.urls === 0 && counts.constants === 0) {
    caveats.push("no profile counts supplied (all zero)");
  }
  if (counts.scripts === 0) caveats.push("no scripts recorded");
  if (counts.remotes === 0) caveats.push("no remotes recorded");
  if (coverageLow) caveats.push(`coverage low: ${Math.round(pct as number)}% of possible covered`);
  if (hints.length > 0) caveats.push(`obfuscation hints present (${hints.length})`);
  if (topRemotesTop.length === 0 && counts.remotes > 0) caveats.push("remote call volumes unavailable");
  if (entryPointsTop.length === 0 && counts.scripts > 0) caveats.push("entry points unavailable");
  if (topRemotesTotal > topRemotesTop.length) {
    caveats.push(`top remotes truncated: showing ${topRemotesTop.length} of ${topRemotesTotal}`);
  }
  if (entryPointsTotal > entryPointsTop.length) {
    caveats.push(`entry points truncated: showing ${entryPointsTop.length} of ${entryPointsTotal}`);
  }

  return {
    title,
    headline,
    counts,
    ...(placeIdNum !== null ? { placeId: placeIdNum } : {}),
    topRemotes: topRemotesTop,
    entryPoints: entryPointsTop,
    historyTrend,
    startHere: startHere.slice(0, 6),
    caveats,
  };
}

export function buildBrief(input: BriefInput): Brief;
export function buildBrief(input?: unknown): Brief {
  try {
    return buildBriefInner(input);
  } catch {
    return emptyBrief();
  }
}
