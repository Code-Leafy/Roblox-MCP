// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Pure analyzer for the loader's `remote_spy_poll` fallback job.
 *
 * Why a fallback at all: some executors expose no hookmetamethod /
 * hookfunction, so the loader's real remote spy cannot be installed. The
 * honest workaround is *snapshot sampling*: `remote_spy_poll` installs NO
 * hooks and only records, over a short window, the RemoteEvent /
 * RemoteFunction instance counts plus a cheap tree signature. Comparing two
 * snapshots says whether the client's instance tree changed while the window
 * ran — evidence of *activity*, never proof of a specific remote call.
 *
 * This module is deterministic and does zero I/O. It accepts either:
 *   - an array of SpySample objects (the loader's `samples` field), or
 *   - the whole `remote_spy_poll` result envelope `{ samples, windowMs, ... }`.
 *
 * Loader signature format (produced by roblox/loader.lua):
 *   "ev=<n>|fn=<n>|rem=<n>|desc=<n>|h=<hex>"
 * Older/opaque signatures without "=" tokens are tolerated and treated as a
 * single opaque `sig` value.
 */

export type SpyConfidence = "low" | "medium" | "high";

/** One `remote_spy_poll` sample (loader fields, all optional for tolerance). */
export interface SpySample {
  /** elapsed ms from poll start */
  t?: number | null;
  remoteCount?: number | null;
  descendantCount?: number | null;
  /** loader signature: "ev=n|fn=n|rem=n|desc=n|h=hex" (or opaque string) */
  sig?: string | null;
  [key: string]: unknown;
}

/** The `remote_spy_poll` result envelope returned by the loader. */
export interface SpyPollEnvelope {
  samples?: SpySample[] | null;
  windowMs?: number | null;
  [key: string]: unknown;
}

export type SpyPollInput = readonly SpySample[] | SpyPollEnvelope | null | undefined;

/** Deterministic comparison result for two samples / two polls. */
export interface SpyDiff {
  /** things present/growing in the current snapshot (numeric increases, new sig parts) */
  added: string[];
  /** things missing/shrinking versus the baseline */
  removed: string[];
  /** transitions and pure shape changes (counts, hash) */
  changed: string[];
  /** honest, hedged interpretations of the diff (never claims proof) */
  likelyActivity: string[];
  confidence: SpyConfidence;
  /** current minus baseline for numeric sample fields (0 when unknown) */
  deltas: { remoteCount: number; descendantCount: number };
  /** true only when both sides had at least one usable snapshot signal */
  comparable: boolean;
  /** samples inspected on each side (diffSnapshots uses 0/1) */
  sampleCounts: { a: number; b: number };
  /** B4: always true for this fallback - evidence is tree signatures/counts only. */
  signaturesOnly: true;
  /** B4: this analyzer never captures remote arguments or events. */
  capturesArguments: false;
}

const HONESTY_NOTE =
  "inferred from snapshot sampling only (no hooks installed): correlation, not proof of remote calls";

const COUNT_SIG_KEYS: ReadonlySet<string> = new Set(["ev", "fn", "rem", "desc"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function numFromString(v: string): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseSig(sig: unknown): Record<string, string> | null {
  if (typeof sig !== "string") return null;
  const trimmed = sig.trim();
  if (trimmed === "") return null;
  const parts: Record<string, string> = {};
  let parsedAny = false;
  for (const chunk of trimmed.split("|")) {
    const eq = chunk.indexOf("=");
    if (eq <= 0) continue;
    const key = chunk.slice(0, eq).trim();
    const value = chunk.slice(eq + 1).trim();
    if (key === "") continue;
    parts[key] = value;
    parsedAny = true;
  }
  if (parsedAny) return parts;
  // Opaque signature: keep it under the key "sig".
  return { sig: trimmed };
}

function isHashKey(key: string): boolean {
  return key === "h" || key === "hash" || key === "hashes" || key === "sig";
}

function sigLabel(key: string): string {
  return key === "sig" ? "sig" : `sig.${key}`;
}

function rawSig(sig: unknown): string {
  return typeof sig === "string" ? sig.trim() : "";
}

function hasSignal(sample: Record<string, unknown>): boolean {
  return (
    num(sample.remoteCount) !== null ||
    num(sample.descendantCount) !== null ||
    parseSig(sample.sig) !== null
  );
}

function diffMetric(
  name: string,
  a: number | null,
  b: number | null,
  added: string[],
  removed: string[],
  changed: string[],
): number | null {
  if (a !== null && b !== null) {
    const delta = b - a;
    if (delta > 0) added.push(`${name} +${delta}`);
    else if (delta < 0) removed.push(`${name} ${-delta}`);
    if (delta !== 0) changed.push(`${name} ${a} -> ${b}`);
    return delta;
  }
  if (a === null && b !== null) {
    added.push(`${name} ${b} (baseline missing)`);
    return null;
  }
  if (a !== null && b === null) {
    removed.push(`${name} ${a} (current missing)`);
    return null;
  }
  return null;
}

/**
 * Compare two samples (from two `remote_spy_poll` runs, or two `snapshot_take`
 * snapshots that were reduced to this shape). Empty / partial samples never
 * throw: missing fields simply yield low confidence and an honest note.
 */
export function diffSnapshots(
  aRaw: SpySample | null | undefined,
  bRaw: SpySample | null | undefined,
): SpyDiff {
  const aRecord = isRecord(aRaw) ? (aRaw as Record<string, unknown>) : null;
  const bRecord = isRecord(bRaw) ? (bRaw as Record<string, unknown>) : null;
  const a = aRecord ?? {};
  const b = bRecord ?? {};

  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];

  const aRemote = num(a.remoteCount);
  const bRemote = num(b.remoteCount);
  const remoteDelta = diffMetric("remoteCount", aRemote, bRemote, added, removed, changed);
  const aDesc = num(a.descendantCount);
  const bDesc = num(b.descendantCount);
  const descDelta = diffMetric("descendantCount", aDesc, bDesc, added, removed, changed);
  const remoteComparable = aRemote !== null && bRemote !== null;
  const descComparable = aDesc !== null && bDesc !== null;

  const partsA = parseSig(a.sig);
  const partsB = parseSig(b.sig);
  let sigChanged = false;
  let sigHashChanged = false;

  if (partsA !== null || partsB !== null) {
    if (partsA === null || partsB === null) {
      if (partsA === null) {
        added.push(`sig ${rawSig(b.sig)}`);
        sigHashChanged = true;
      } else {
        removed.push(`sig ${rawSig(a.sig)}`);
        sigHashChanged = true;
      }
      sigChanged = true;
    } else {
      const keys: string[] = [];
      for (const k of Object.keys(partsA)) keys.push(k);
      for (const k of Object.keys(partsB)) {
        if (!Object.prototype.hasOwnProperty.call(partsA, k)) keys.push(k);
      }
      for (const k of keys) {
        const inA = Object.prototype.hasOwnProperty.call(partsA, k);
        const inB = Object.prototype.hasOwnProperty.call(partsB, k);
        const label = sigLabel(k);
        if (inA && !inB) {
          removed.push(`${label}=${partsA[k]}`);
          sigChanged = true;
          if (isHashKey(k)) sigHashChanged = true;
          continue;
        }
        if (!inA && inB) {
          added.push(`${label}=${partsB[k]}`);
          sigChanged = true;
          if (isHashKey(k)) sigHashChanged = true;
          continue;
        }
        const av = partsA[k];
        const bv = partsB[k];
        if (av === bv) continue;
        sigChanged = true;
        if (isHashKey(k)) sigHashChanged = true;
        // Top-level numeric fields already describe rem/desc changes; avoid
        // double-reporting the same delta from the duplicated sig parts.
        if (k === "rem" && remoteComparable) continue;
        if (k === "desc" && descComparable) continue;
        if (COUNT_SIG_KEYS.has(k)) {
          const na = numFromString(av);
          const nb = numFromString(bv);
          if (na !== null && nb !== null) {
            if (nb > na) added.push(`${label} +${nb - na}`);
            else if (nb < na) removed.push(`${label} ${na - nb}`);
          }
        }
        changed.push(`${label} ${av} -> ${bv}`);
      }
    }
  }

  const aHas = aRecord !== null && hasSignal(aRecord);
  const bHas = bRecord !== null && hasSignal(bRecord);
  const comparable = aHas && bHas;
  const anyChange = added.length + removed.length + changed.length > 0;

  const likelyActivity: string[] = [];
  let confidence: SpyConfidence = "low";

  if (!comparable) {
    if (aHas && !bHas) {
      likelyActivity.push(
        "current sample missing: only the baseline snapshot was provided, so activity cannot be inferred",
      );
    } else if (!aHas && bHas) {
      likelyActivity.push(
        "baseline missing: only a single snapshot was provided, so observed values cannot be compared to anything",
      );
    } else {
      likelyActivity.push(
        "insufficient data: no usable remoteCount/descendantCount/sig fields on both sides",
      );
    }
    likelyActivity.push(HONESTY_NOTE);
    return {
      added,
      removed,
      changed,
      likelyActivity,
      confidence: "low",
      deltas: { remoteCount: remoteDelta ?? 0, descendantCount: descDelta ?? 0 },
      comparable: false,
      sampleCounts: { a: aRecord !== null ? 1 : 0, b: bRecord !== null ? 1 : 0 },
      signaturesOnly: true,
      capturesArguments: false,
    };
  }

  if (!anyChange) {
    likelyActivity.push(
      "no observable change between snapshots (steady state or activity below the sampling resolution)",
    );
    likelyActivity.push(HONESTY_NOTE);
    return {
      added,
      removed,
      changed,
      likelyActivity,
      confidence: "low",
      deltas: { remoteCount: remoteDelta ?? 0, descendantCount: descDelta ?? 0 },
      comparable: true,
      sampleCounts: { a: 1, b: 1 },
      signaturesOnly: true,
      capturesArguments: false,
    };
  }

  if (remoteDelta !== null && remoteDelta > 0) {
    likelyActivity.push(
      "remote instance count grew: possible new RemoteEvent/RemoteFunction instances (streaming-in, UI/region build, or spawned remotes)",
    );
  }
  if (remoteDelta !== null && remoteDelta < 0) {
    likelyActivity.push(
      "remote instance count shrank: possible remote destruction, cleanup, or streaming-out",
    );
  }
  if (remoteDelta === 0 && (sigChanged || (descDelta !== null && descDelta !== 0))) {
    likelyActivity.push(
      "remote count unchanged while the tree signature/descendants changed: likely local or cosmetic activity rather than new remote traffic",
    );
  }
  if (remoteDelta !== null && remoteDelta !== 0 && !sigChanged) {
    likelyActivity.push(
      "remote count changed without any tree hash change: remotes were added/removed in place",
    );
  }
  if (descDelta !== null && descDelta > 0) {
    likelyActivity.push(
      "descendant count grew: instances were added (local effects, characters, streamed regions)",
    );
  }
  if (descDelta !== null && descDelta < 0) {
    likelyActivity.push(
      "descendant count shrank: instances were removed (effect expiry, cleanup, streaming out)",
    );
  }
  if (remoteDelta === null && descDelta === null && sigHashChanged) {
    likelyActivity.push(
      "only the instance tree signature changed: possible local effects, movement, or name/parent changes",
    );
  }
  if (likelyActivity.length === 0) {
    likelyActivity.push("snapshot fields changed in a way not explained by remote/descendant counts");
  }
  likelyActivity.push(HONESTY_NOTE);

  if (remoteDelta !== null && remoteDelta !== 0) {
    confidence = sigChanged ? "high" : "medium";
  } else {
    confidence = "medium";
  }

  return {
    added,
    removed,
    changed,
    likelyActivity,
    confidence,
    deltas: { remoteCount: remoteDelta ?? 0, descendantCount: descDelta ?? 0 },
    comparable: true,
    sampleCounts: { a: 1, b: 1 },
    signaturesOnly: true,
    capturesArguments: false,
  };
}

function extractSamples(input: SpyPollInput): SpySample[] {
  if (input === null || input === undefined) return [];
  if (Array.isArray(input)) {
    return input.filter((s): s is SpySample => isRecord(s));
  }
  if (isRecord(input)) {
    const samples = (input as SpyPollEnvelope).samples;
    if (Array.isArray(samples)) {
      return samples.filter((s): s is SpySample => isRecord(s));
    }
  }
  return [];
}

function insufficientDiff(counts: { a: number; b: number }, note: string): SpyDiff {
  return {
    added: [],
    removed: [],
    changed: [],
    likelyActivity: [note, HONESTY_NOTE],
    confidence: "low",
    deltas: { remoteCount: 0, descendantCount: 0 },
    comparable: false,
    sampleCounts: counts,
    signaturesOnly: true,
    capturesArguments: false,
  };
}

/**
 * Analyze `remote_spy_poll` results.
 *
 * - `analyzeSpyPoll(samples)` (one poll, no B): compares the FIRST sample of
 *   the window with its LAST sample (intra-window change). Needs >= 2 samples.
 * - `analyzeSpyPoll(samplesA, samplesB)`: compares the LAST sample of poll A
 *   (baseline) with the LAST sample of poll B (current) — end-state to
 *   end-state across two polls.
 *
 * Each argument may be the `samples` array or the whole `{ samples }` result
 * envelope. Empty / missing inputs return a low-confidence diff, never throw.
 */
export function analyzeSpyPoll(inputA: SpyPollInput, inputB?: SpyPollInput): SpyDiff {
  const a = extractSamples(inputA);

  if (inputB === undefined) {
    if (a.length < 2) {
      return insufficientDiff(
        { a: a.length, b: 0 },
        a.length === 1
          ? "only one sample in the poll window: a baseline is recorded but no change can be measured"
          : "no samples in the poll window: nothing to compare",
      );
    }
    const diff = diffSnapshots(a[0], a[a.length - 1]);
    return { ...diff, sampleCounts: { a: a.length, b: 0 } };
  }

  const b = extractSamples(inputB);
  if (a.length === 0 || b.length === 0) {
    return insufficientDiff(
      { a: a.length, b: b.length },
      "missing samples on at least one side: need at least one usable sample from each poll",
    );
  }
  const diff = diffSnapshots(a[a.length - 1], b[b.length - 1]);
  return { ...diff, sampleCounts: { a: a.length, b: b.length } };
}
