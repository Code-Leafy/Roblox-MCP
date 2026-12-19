// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Dead-remote finder: profile remotes that no harvested script references and
// that shadow traffic never showed.
//
// Pure: no I/O, no timers. Input is plain name lists:
//   { profileRemotes: string[], referencedNames: string[],
//     shadowSeenNames?: string[] }
//
// - Each profile remote is normalised to its last path segment
//   ("ReplicatedStorage.Remotes.BuyItem" -> "BuyItem"; "." "/" "\" are
//   separators). Empty and non-string entries are ignored.
// - Profile names are deduplicated case-SENSITIVELY (Roblox instance names are
//   case-sensitive), so "Buy" and "buy" stay distinct.
// - Matching against referencedNames / shadowSeenNames tries an exact
//   (case-sensitive) match first, then a case-insensitive fallback; either
//   counts as a match.
// - Dead = matched by neither list. Reasons:
//     "never referenced in harvested corpus"
//     "never seen in shadow traffic"   (only when shadowSeenNames was supplied)
//   When shadowSeenNames is omitted, summary.trafficChecked is false and
//   summary.seenInTraffic is 0.
//
// Garbage in, empty out: never throws.
// Erasable TypeScript only (no enums / namespaces / parameter properties).

export interface DeadRemoteEntry {
  /** Last path segment of the profile remote, e.g. "BuyItem". */
  name: string;
  /** Why this remote is considered dead, in stable order. */
  reasons: string[];
}

export interface DeadRemotesSummary {
  /** Distinct profile remotes after last-segment normalisation + dedupe. */
  total: number;
  /** Remotes matched by neither list. */
  dead: number;
  /** Remotes matched by referencedNames (exact or case-insensitive). */
  referenced: number;
  /** Remotes matched by shadowSeenNames (exact or case-insensitive). */
  seenInTraffic: number;
  /** True when shadowSeenNames was supplied as an array. */
  trafficChecked: boolean;
}

export interface DeadRemotesResult {
  dead: DeadRemoteEntry[];
  summary: DeadRemotesSummary;
}

export interface DeadRemotesInput {
  /** Profile remote paths or bare names (garbage entries ignored). */
  profileRemotes?: unknown;
  /** Remote names harvested from script sources (reference graph keys). */
  referencedNames?: unknown;
  /** Remote names observed in shadow traffic; omitted = traffic not checked. */
  shadowSeenNames?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Trimmed, non-empty strings from a possibly-garbage array. */
function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length > 0) out.push(trimmed);
  }
  return out;
}

/**
 * Last path segment of a remote path, stripping ".", "/" and "\" containers.
 * "ReplicatedStorage.Remotes.BuyItem" -> "BuyItem"; "BuyItem" -> "BuyItem".
 */
export function remoteLastName(full: string): string {
  if (typeof full !== "string") return "";
  const parts = full.split(/[./\\]/);
  for (let i = parts.length - 1; i >= 0; i--) {
    const seg = (parts[i] as string).trim();
    if (seg.length > 0) return seg;
  }
  return "";
}

function emptyResult(): DeadRemotesResult {
  return {
    dead: [],
    summary: { total: 0, dead: 0, referenced: 0, seenInTraffic: 0, trafficChecked: false },
  };
}

function matches(name: string, exact: Set<string>, lower: Set<string>): boolean {
  return exact.has(name) || lower.has(name.toLowerCase());
}

/**
 * Find profile remotes absent from the harvested corpus (and, when supplied,
 * from shadow traffic). Never throws.
 */
export function findDeadRemotes(input?: DeadRemotesInput | null): DeadRemotesResult {
  try {
    if (!isRecord(input)) return emptyResult();

    const profile = stringList(input.profileRemotes)
      .map(remoteLastName)
      .filter((name) => name.length > 0);
    const referenced = stringList(input.referencedNames);
    const trafficChecked = Array.isArray(input.shadowSeenNames);
    const shadow = trafficChecked ? stringList(input.shadowSeenNames) : [];

    // Case-sensitive dedupe, first occurrence wins.
    const names: string[] = [];
    const seenNames = new Set<string>();
    for (const name of profile) {
      if (seenNames.has(name)) continue;
      seenNames.add(name);
      names.push(name);
    }

    const refExact = new Set(referenced);
    const refLower = new Set(referenced.map((n) => n.toLowerCase()));
    const shadowExact = new Set(shadow);
    const shadowLower = new Set(shadow.map((n) => n.toLowerCase()));

    let referencedCount = 0;
    let seenCount = 0;
    const dead: DeadRemoteEntry[] = [];

    for (const name of names) {
      const isReferenced = matches(name, refExact, refLower);
      const isSeen = trafficChecked && matches(name, shadowExact, shadowLower);
      if (isReferenced) referencedCount++;
      if (isSeen) seenCount++;
      if (isReferenced || isSeen) continue;

      const reasons: string[] = [];
      reasons.push("never referenced in harvested corpus");
      if (trafficChecked) reasons.push("never seen in shadow traffic");
      dead.push({ name, reasons });
    }

    dead.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    return {
      dead,
      summary: {
        total: names.length,
        dead: dead.length,
        referenced: referencedCount,
        seenInTraffic: seenCount,
        trafficChecked,
      },
    };
  } catch {
    return emptyResult();
  }
}

export default findDeadRemotes;
