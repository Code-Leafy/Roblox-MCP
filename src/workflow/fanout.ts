// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Fan-out PLANNER only — never dispatches, never touches a client.
//
// Pure function over DATA:
//   - `clients`: client-list-shaped input like Bridge.listClients() output
//     (array of { clientKey, connected, attached?, ready?, state?, ... }).
//   - `tier`: "read-only" | "mutating" | "destructive" (same vocabulary as
//     src/security/confirmation.ts, passed in as data to avoid coupling).
//   - `confirm`: mirrors the confirm:true gate. A destructive tier without
//     confirm:true refuses every target with reason "confirmation_required".
//   - `budgets`: per-client rate-budget state passed in (remaining tokens,
//     optional retryAfterMs), keyed by clientKey (plain record or Map), with
//     an optional defaultBudget fallback. Targets whose required estimated
//     cost exceeds the remaining budget are refused with reason
//     "rate_limited" (and retryAfterMs echoed when supplied), mirroring the
//     rate-limit refusal vocabulary.
//
// Refusal precedence (deterministic): invalid tier / invalid cost ->
// confirmation_required -> client_offline -> client_not_attached ->
// client_not_ready -> invalid_budget -> rate_limited.
//
// The planner never mutates its inputs, sorts targets by clientKey, and
// reports honest counts. Erasable TypeScript only.

export type FanoutTier = "read-only" | "mutating" | "destructive";

export const FANOUT_TIERS: readonly FanoutTier[] = ["read-only", "mutating", "destructive"];

export interface FanoutClientLike {
  clientKey?: unknown;
  connected?: unknown;
  attached?: unknown;
  ready?: unknown;
  active?: unknown;
  selected?: unknown;
  state?: unknown;
  pendingJobs?: unknown;
  queuedJobs?: unknown;
  alias?: unknown;
  [key: string]: unknown;
}

export interface FanoutBudgetState {
  /** Remaining tokens in the per-client rate bucket at planning time. */
  remaining: number;
  /** Bucket capacity at planning time (informational). */
  capacity?: number;
  /** Milliseconds until a token refills when the budget is exhausted. */
  retryAfterMs?: number;
}

export type FanoutBudgets =
  | Readonly<Record<string, FanoutBudgetState | undefined>>
  | ReadonlyMap<string, FanoutBudgetState | undefined>;

export interface FanoutPlanInput {
  clients: readonly FanoutClientLike[];
  tier: FanoutTier;
  /** Explicit confirmation; required true for the destructive tier. */
  confirm?: boolean;
  /** Token cost per client; defaults: read-only 0, mutating 1, destructive 1. */
  estimatedCost?: number;
  budgets?: FanoutBudgets;
  defaultBudget?: FanoutBudgetState;
  /** Restrict planning to these clientKeys (exact match). */
  targets?: readonly string[];
  requireAttached?: boolean;
  requireReady?: boolean;
  /** Plan offline clients as allowed (skips the offline refusal). */
  allowOffline?: boolean;
}

export type FanoutRefusalReason =
  | "confirmation_required"
  | "rate_limited"
  | "invalid_budget"
  | "invalid_cost"
  | "invalid_tier"
  | "client_offline"
  | "client_not_attached"
  | "client_not_ready";

export interface FanoutTargetPlan {
  clientKey: string;
  allowed: boolean;
  reason?: FanoutRefusalReason;
  message?: string;
  estimatedCost: number;
  retryAfterMs?: number;
}

export interface FanoutPlan {
  tier: string;
  requiresConfirmation: boolean;
  confirmed: boolean;
  /** Required tokens per planned target for this operation. */
  estimatedCost: number;
  totalClients: number;
  plannedCount: number;
  allowedCount: number;
  refusedCount: number;
  excludedByFilter: number;
  duplicatesIgnored: number;
  malformedIgnored: number;
  unmatchedTargets: string[];
  /** Refusal counts per reason (keys sorted). */
  reasons: Record<string, number>;
  targets: FanoutTargetPlan[];
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function defaultCostForTier(tier: FanoutTier): number {
  return tier === "read-only" ? 0 : 1;
}

function isValidTier(tier: unknown): tier is FanoutTier {
  return tier === "read-only" || tier === "mutating" || tier === "destructive";
}

function lookupBudget(input: FanoutPlanInput, clientKey: string): FanoutBudgetState | undefined {
  const budgets = input.budgets;
  if (budgets instanceof Map) {
    if (budgets.has(clientKey)) return budgets.get(clientKey);
  } else if (isPlainRecord(budgets)) {
    if (Object.prototype.hasOwnProperty.call(budgets, clientKey)) {
      return budgets[clientKey] as FanoutBudgetState | undefined;
    }
  }
  return input.defaultBudget;
}

interface Refusal {
  reason: FanoutRefusalReason;
  message: string;
  retryAfterMs?: number;
}

function refundTime(retryAfterMs: unknown): number | undefined {
  return typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
    ? retryAfterMs
    : undefined;
}

/**
 * Build a per-client fan-out plan. Pure: inputs are never mutated and no
 * dispatch occurs. Malformed clients are ignored and counted.
 */
export function planFanout(input: FanoutPlanInput): FanoutPlan {
  const safeInput: FanoutPlanInput =
    isPlainRecord(input)
      ? input
      : ({ clients: [], tier: "read-only" } as FanoutPlanInput);
  const clientsRaw: unknown[] = Array.isArray(safeInput.clients) ? (safeInput.clients as unknown[]) : [];
  const tierRaw: unknown = safeInput.tier;
  const tierValid = isValidTier(tierRaw);
  const tier: FanoutTier = tierValid ? tierRaw : "read-only";

  const requiresConfirmation = tierValid && tier === "destructive";
  const confirmed = safeInput.confirm === true;

  let cost = defaultCostForTier(tier);
  let costValid = true;
  if (safeInput.estimatedCost !== undefined) {
    if (
      typeof safeInput.estimatedCost === "number" &&
      Number.isFinite(safeInput.estimatedCost) &&
      safeInput.estimatedCost >= 0
    ) {
      cost = safeInput.estimatedCost;
    } else {
      costValid = false;
      cost = 0;
    }
  }

  // Deduplicate valid client entries (first occurrence wins).
  const seenKeys = new Set<string>();
  const uniqueClients: Array<{ clientKey: string; client: Record<string, unknown> }> = [];
  let malformedIgnored = 0;
  let duplicatesIgnored = 0;
  for (const raw of clientsRaw) {
    if (!isPlainRecord(raw)) {
      malformedIgnored++;
      continue;
    }
    const key = raw["clientKey"];
    if (typeof key !== "string" || key.length === 0) {
      malformedIgnored++;
      continue;
    }
    if (seenKeys.has(key)) {
      duplicatesIgnored++;
      continue;
    }
    seenKeys.add(key);
    uniqueClients.push({ clientKey: key, client: raw });
  }
  const totalClients = uniqueClients.length;

  let filter: Set<string> | null = null;
  const unmatchedTargets: string[] = [];
  if (Array.isArray(safeInput.targets)) {
    filter = new Set<string>();
    for (const t of safeInput.targets) if (typeof t === "string" && t.length > 0) filter.add(t);
    for (const t of Array.from(filter).sort(cmpStr)) {
      if (!seenKeys.has(t)) unmatchedTargets.push(t);
    }
  }

  const considered = uniqueClients
    .filter((c) => filter === null || filter.has(c.clientKey))
    .sort((a, b) => cmpStr(a.clientKey, b.clientKey));

  const targets: FanoutTargetPlan[] = [];
  const reasonsCount = new Map<string, number>();
  let allowedCount = 0;

  for (const { clientKey, client } of considered) {
    const refusal = evaluateTarget({
      clientKey,
      client,
      tierValid,
      requiresConfirmation,
      confirmed,
      costValid,
      cost,
      input: safeInput,
    });
    if (refusal === null) {
      allowedCount++;
      targets.push({ clientKey, allowed: true, estimatedCost: cost });
    } else {
      reasonsCount.set(refusal.reason, (reasonsCount.get(refusal.reason) ?? 0) + 1);
      const entry: FanoutTargetPlan = {
        clientKey,
        allowed: false,
        reason: refusal.reason,
        message: refusal.message,
        estimatedCost: cost,
      };
      if (refusal.retryAfterMs !== undefined) entry.retryAfterMs = refusal.retryAfterMs;
      targets.push(entry);
    }
  }

  const reasons: Record<string, number> = {};
  for (const key of Array.from(reasonsCount.keys()).sort(cmpStr)) {
    reasons[key] = reasonsCount.get(key) as number;
  }

  return {
    tier: typeof tierRaw === "string" ? tierRaw : String(tierRaw),
    requiresConfirmation,
    confirmed,
    estimatedCost: cost,
    totalClients,
    plannedCount: targets.length,
    allowedCount,
    refusedCount: targets.length - allowedCount,
    excludedByFilter: totalClients - targets.length,
    duplicatesIgnored,
    malformedIgnored,
    unmatchedTargets,
    reasons,
    targets,
  };
}

interface EvaluateContext {
  clientKey: string;
  client: Record<string, unknown>;
  tierValid: boolean;
  requiresConfirmation: boolean;
  confirmed: boolean;
  costValid: boolean;
  cost: number;
  input: FanoutPlanInput;
}

function evaluateTarget(ctx: EvaluateContext): Refusal | null {
  const { client, cost, input } = ctx;

  if (!ctx.tierValid) {
    return { reason: "invalid_tier", message: `unknown fan-out tier; expected one of ${FANOUT_TIERS.join(", ")}` };
  }
  if (!ctx.costValid) {
    return { reason: "invalid_cost", message: "estimatedCost must be a non-negative finite number" };
  }
  if (ctx.requiresConfirmation && !ctx.confirmed) {
    return {
      reason: "confirmation_required",
      message: `destructive fan-out for "${ctx.clientKey}" requires confirm:true before dispatch`,
    };
  }

  const offline = client["connected"] === false || client["state"] === "offline";
  if (offline && input.allowOffline !== true) {
    return { reason: "client_offline", message: `client "${ctx.clientKey}" is offline` };
  }
  if (input.requireAttached === true && client["attached"] === false) {
    return { reason: "client_not_attached", message: `client "${ctx.clientKey}" is not attached (loader has not polled)` };
  }
  if (input.requireReady === true && client["ready"] === false) {
    return { reason: "client_not_ready", message: `client "${ctx.clientKey}" has no completed capability scan` };
  }

  if (cost > 0) {
    const budget = lookupBudget(input, ctx.clientKey);
    if (budget !== undefined) {
      const remaining: unknown = isPlainRecord(budget) ? budget["remaining"] : undefined;
      if (typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0) {
        return {
          reason: "invalid_budget",
          message: `rate budget for "${ctx.clientKey}" has an invalid remaining value`,
        };
      }
      if (remaining < cost) {
        const retryAfterMs = refundTime(budget["retryAfterMs"]);
        const refusal: Refusal = {
          reason: "rate_limited",
          message: `client "${ctx.clientKey}" is rate limited: needs ${cost} token(s), ${remaining} remaining`,
        };
        if (retryAfterMs !== undefined) refusal.retryAfterMs = retryAfterMs;
        return refusal;
      }
    }
  }
  return null;
}
