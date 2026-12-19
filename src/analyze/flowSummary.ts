// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Flow summary: a pure, defensive digest of a recorded remote-call flow.
// Input contract is shared with the loader recorder:
//   { t?: number, remote?: string, method?: string, args?: unknown[] }
// Garbage in produces an empty summary; summarizeFlow never throws.

export interface FlowEventLike {
  t?: number;
  remote?: string;
  method?: string;
  args?: unknown[];
}

export interface FlowStep {
  remote: string;
  method: string;
  argsSummary: string;
  atMs: number | null;
  deltaMs: number | null;
  repeat?: number;
}

export interface FlowSummary {
  steps: FlowStep[];
  counts: Record<string, number>;
  totalEvents: number;
  durationMs: number | null;
  recipe: string;
  truncated: boolean;
}

const MAX_ARG_STRING = 40;
const MAX_ARGS_SUMMARY = 120;
const MAX_RECIPE_STEPS = 200;

interface ValidEvent {
  t: number | null;
  remote: string;
  method: string;
  argsSummary: string;
  index: number;
}

function emptySummary(): FlowSummary {
  return {
    steps: [],
    counts: {},
    totalEvents: 0,
    durationMs: null,
    recipe: "",
    truncated: false,
  };
}

function cleanName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const cleaned = v.replace(/[\r\n]+/g, " ").trim();
  return cleaned.length > 0 ? cleaned : null;
}

function quoteString(s: string): string {
  let body = s;
  let truncated = false;
  if (body.length > MAX_ARG_STRING) {
    body = body.slice(0, MAX_ARG_STRING - 3);
    truncated = true;
  }
  const escaped = body
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
  return `"${escaped}${truncated ? "..." : ""}"`;
}

function renderValue(v: unknown): string {
  if (v === null || v === undefined) return "nil";
  if (typeof v === "string") return quoteString(v);
  if (typeof v === "number") {
    if (Number.isNaN(v)) return "nan";
    if (v === Infinity) return "inf";
    if (v === -Infinity) return "-inf";
    return String(v);
  }
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "function") return "function";
  if (typeof v === "symbol") return v.toString();
  if (typeof v === "object") {
    try {
      const count = Array.isArray(v) ? v.length : Object.keys(v as object).length;
      return `table(${count} keys)`;
    } catch {
      return "table(0 keys)";
    }
  }
  return String(v);
}

function capArgsSummary(s: string): string {
  if (s.length <= MAX_ARGS_SUMMARY) return s;
  return s.slice(0, MAX_ARGS_SUMMARY - 3) + "...";
}

function summarizeArgs(args: unknown): string {
  if (args === undefined || args === null) return "";
  if (!Array.isArray(args)) return capArgsSummary(renderValue(args));
  return capArgsSummary(args.map((a) => renderValue(a)).join(", "));
}

function readT(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function formatOffset(ms: number): string {
  return `@+${Math.round(ms)}ms`;
}

export function summarizeFlow(events: unknown): FlowSummary {
  if (!Array.isArray(events)) return emptySummary();

  const valid: ValidEvent[] = [];
  for (let i = 0; i < events.length; i++) {
    const raw = events[i];
    if (!isRecord(raw)) continue;
    const remote = cleanName(raw.remote);
    const method = cleanName(raw.method);
    if (remote === null || method === null) continue;
    valid.push({
      t: readT(raw.t),
      remote,
      method,
      argsSummary: summarizeArgs(raw.args),
      index: i,
    });
  }

  if (valid.length === 0) return emptySummary();

  const hasAnyTs = valid.some((e) => e.t !== null);
  const ordered = valid.slice();
  if (hasAnyTs) {
    ordered.sort((a, b) => {
      if (a.t === null && b.t === null) return a.index - b.index;
      if (a.t === null) return 1;
      if (b.t === null) return -1;
      if (a.t !== b.t) return a.t - b.t;
      return a.index - b.index;
    });
  }

  const counts: Record<string, number> = {};
  for (const ev of ordered) {
    const key = `${ev.method} ${ev.remote}`;
    counts[key] = (Object.prototype.hasOwnProperty.call(counts, key) ? counts[key] : 0) + 1;
  }

  const steps: FlowStep[] = [];
  for (const ev of ordered) {
    const prev = steps.length > 0 ? steps[steps.length - 1] : null;
    const sameAsPrev =
      prev !== null &&
      prev.remote === ev.remote &&
      prev.method === ev.method &&
      prev.argsSummary === ev.argsSummary;
    if (sameAsPrev && prev !== null) {
      prev.repeat = (prev.repeat ?? 1) + 1;
      continue;
    }
    const prevAt = prev ? prev.atMs : null;
    const deltaMs = ev.t !== null && prevAt !== null ? ev.t - prevAt : null;
    const step: FlowStep = {
      remote: ev.remote,
      method: ev.method,
      argsSummary: ev.argsSummary,
      atMs: ev.t,
      deltaMs,
    };
    steps.push(step);
  }

  const timed = ordered.filter((e) => e.t !== null);
  const durationMs =
    timed.length > 0
      ? (timed[timed.length - 1].t as number) - (timed[0].t as number)
      : null;
  const baseT: number | null = timed.length > 0 ? (timed[0].t as number) : null;

  const truncated = steps.length > MAX_RECIPE_STEPS;
  const recipeLines: string[] = [];
  const recipeStepCount = Math.min(steps.length, MAX_RECIPE_STEPS);
  for (let i = 0; i < recipeStepCount; i++) {
    const step = steps[i];
    const suffix =
      step.atMs !== null && baseT !== null ? ` ${formatOffset(step.atMs - baseT)}` : "";
    recipeLines.push(
      `${i + 1}. ${step.method} ${step.remote}(${step.argsSummary})${suffix}`,
    );
  }

  return {
    steps,
    counts,
    totalEvents: valid.length,
    durationMs,
    recipe: recipeLines.join("\n"),
    truncated,
  };
}
