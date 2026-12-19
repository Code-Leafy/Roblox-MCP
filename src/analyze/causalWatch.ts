// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Causal watch: after a remote call fires, which recorded events follow it
// within a short window, and how far after?
//
// Input contract matches the loader flow recorder / flowSummary.ts:
//   { t?: number (ms), remote?: string, method?: string, args?: unknown[] }
//
// `sameRemote` marks echoes (same remote that fired); echoes are NOT excluded.
// Arg summaries reuse the flowReplay-compatible Luau renderer exported by
// remoteTemplate.ts (short, capped).
//
// Pure and defensive: never throws; garbage input yields empty candidates.

import { renderArgsLuau } from "./remoteTemplate.js";

export interface CausalFire {
  remote: string;
  atMs: number;
}

export interface CausalCandidate {
  remote: string;
  method: string;
  /** Candidate time minus fired time; always > 0 and <= windowMs. */
  deltaMs: number;
  /** Short literal rendering of the candidate's args. */
  argsSummary: string;
  /** True when the candidate's remote equals the fired remote (echo). */
  sameRemote: boolean;
}

export interface CausalCorrelation {
  fired: CausalFire;
  candidates: CausalCandidate[];
  windowMs: number;
}

export interface SequenceFire extends CausalFire {
  method: string;
  /** Position of the fired event in the input array. */
  index: number;
}

export interface SequenceLink {
  fired: SequenceFire;
  candidates: CausalCandidate[];
}

export interface CausalSequenceResult {
  windowMs: number;
  links: SequenceLink[];
  /** True when more FireServer/InvokeServer events existed beyond the link cap. */
  truncated: boolean;
}

export const DEFAULT_WINDOW_MS = 2000;
export const MAX_SEQUENCE_LINKS = 20;
export const MAX_ARGS_SUMMARY = 60;

const FIRE_METHODS = new Set<string>(["FireServer", "InvokeServer"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const cleaned = v.replace(/[\r\n]+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : null;
}

function readTime(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Positive finite window in ms; anything else -> 0 (no window). */
function normalizeWindow(windowMs: unknown): number {
  return typeof windowMs === "number" && Number.isFinite(windowMs) && windowMs > 0
    ? windowMs
    : 0;
}

/**
 * Find recorded events with t in (atMs, atMs + windowMs], sorted by deltaMs
 * ascending (ties keep array order). Echoes are included with sameRemote=true.
 */
export function correlateResponses(
  fired: CausalFire,
  laterEvents: unknown,
  windowMs: number = DEFAULT_WINDOW_MS,
): CausalCorrelation {
  const win = normalizeWindow(windowMs);

  let firedRemote: string | null = null;
  let firedAt: number | null = null;
  try {
    const rawFired: unknown = fired;
    if (isRecord(rawFired)) {
      firedRemote = cleanName(rawFired.remote);
      firedAt = readTime(rawFired.atMs);
    }
  } catch {
    firedRemote = null;
    firedAt = null;
  }

  const echo: CausalFire = { remote: firedRemote ?? "", atMs: firedAt ?? 0 };
  if (firedRemote === null || firedAt === null || win <= 0 || !Array.isArray(laterEvents)) {
    return { fired: echo, candidates: [], windowMs: win };
  }

  const found: Array<{ candidate: CausalCandidate; index: number }> = [];
  for (let i = 0; i < laterEvents.length; i++) {
    try {
      const raw: unknown = laterEvents[i];
      if (!isRecord(raw)) continue;
      const t = readTime(raw.t);
      if (t === null) continue;
      const deltaMs = t - firedAt;
      if (!(deltaMs > 0) || deltaMs > win) continue;
      const remote = cleanName(raw.remote);
      const method = cleanName(raw.method);
      if (remote === null || method === null) continue;
      const argsSummary = renderArgsLuau(raw.args, MAX_ARGS_SUMMARY);
      found.push({
        candidate: {
          remote,
          method,
          deltaMs,
          argsSummary,
          sameRemote: remote === firedRemote,
        },
        index: i,
      });
    } catch {
      continue;
    }
  }

  found.sort((a, b) => a.candidate.deltaMs - b.candidate.deltaMs || a.index - b.index);
  return { fired: echo, candidates: found.map((f) => f.candidate), windowMs: win };
}

/**
 * For each FireServer / InvokeServer event that carries a finite t, correlate
 * the events that follow it within windowMs. Links are emitted in input order
 * and capped at MAX_SEQUENCE_LINKS.
 */
export function correlateSequence(
  events: unknown,
  windowMs: number = DEFAULT_WINDOW_MS,
): CausalSequenceResult {
  const win = normalizeWindow(windowMs);
  const result: CausalSequenceResult = { windowMs: win, links: [], truncated: false };
  try {
    if (!Array.isArray(events)) return result;

    for (let i = 0; i < events.length; i++) {
      try {
        const raw: unknown = events[i];
        if (!isRecord(raw)) continue;
        const method = cleanName(raw.method);
        if (method === null || !FIRE_METHODS.has(method)) continue;
        const remote = cleanName(raw.remote);
        const t = readTime(raw.t);
        if (remote === null || t === null) continue;

        if (result.links.length >= MAX_SEQUENCE_LINKS) {
          result.truncated = true;
          break;
        }

        const correlation = correlateResponses({ remote, atMs: t }, events, win);
        result.links.push({
          fired: { remote, method, atMs: t, index: i },
          candidates: correlation.candidates,
        });
      } catch {
        continue;
      }
    }
  } catch {
    // never throw
  }
  return result;
}
