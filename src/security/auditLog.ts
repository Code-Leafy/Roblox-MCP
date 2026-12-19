// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
/**
 * Append-only JSONL audit log for MCP tool invocations.
 *
 * Every tool call appends one line to <anchored state dir>/audit.jsonl:
 *   { ts, tool, clientKey, tier, ok, code, elapsedMs, argsHash, argsLen }
 *
 * Only a SHA-256 hash and serialized length of the arguments are recorded —
 * never raw code, typed text, remote arguments, secrets, or file contents.
 *
 * Writes are asynchronous and best-effort: a failed write (disk full,
 * permissions, etc.) is swallowed and never fails or blocks the tool call.
 * The pending write queue is exposed via flushAudit()/readAuditTail() so
 * executor_status can show a consistent tail without polling.
 */

import { createHash } from "node:crypto";
import { mkdir, appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { anchoredStateDir } from "../bridge.js";

export const AUDIT_FILENAME = "audit.jsonl";
export const AUDIT_TAIL_DEFAULT = 20;

export interface AuditEntry {
  ts: string;
  tool: string;
  clientKey: string;
  tier: string;
  ok: boolean;
  code: string | null;
  elapsedMs: number;
  argsHash: string;
  argsLen: number;
}

export interface AuditInput {
  tool: string;
  clientKey: string;
  tier: string;
  ok: boolean;
  code?: string | null;
  elapsedMs: number;
  argsHash: string;
  argsLen: number;
  ts?: string;
}

/** Resolve the audit-log path. Defaults to <anchoredStateDir>/audit.jsonl. */
export function auditLogPath(dir?: string): string {
  const override = process.env.ROBLOX_MCP_AUDIT_LOG;
  if (typeof override === "string" && override.trim().length > 0 && dir === undefined) return override.trim();
  return join(dir ?? anchoredStateDir(), AUDIT_FILENAME);
}

/** SHA-256 hex digest of a stable JSON serialization of args (never stored raw). */
export function hashArgs(args: unknown): { argsHash: string; argsLen: number } {
  let serialized: string;
  try {
    serialized = JSON.stringify(args ?? {}) ?? "{}";
  } catch {
    serialized = "{}";
  }
  let argsHash: string;
  try {
    argsHash = createHash("sha256").update(serialized).digest("hex");
  } catch {
    argsHash = "";
  }
  return { argsHash, argsLen: serialized.length };
}

/** Normalize an audit input into the canonical entry shape. */
export function makeAuditEntry(input: AuditInput): AuditEntry {
  return {
    ts: input.ts ?? new Date().toISOString(),
    tool: input.tool,
    clientKey: input.clientKey,
    tier: input.tier,
    ok: input.ok === true,
    code: typeof input.code === "string" && input.code.length > 0 ? input.code : null,
    elapsedMs: Number.isFinite(input.elapsedMs) ? Math.max(0, Math.round(input.elapsedMs)) : 0,
    argsHash: input.argsHash,
    argsLen: Number.isFinite(input.argsLen) ? Math.max(0, Math.round(input.argsLen)) : 0,
  };
}

// Module-level write queue serializes appends and lets readers await pending
// writes. Failures are dropped so the queue never rejects.
let pending: Promise<void> = Promise.resolve();

/** Append one audit entry asynchronously; never rejects. Returns the queued promise. */
export function recordAudit(input: AuditInput, opts: { path?: string } = {}): Promise<void> {
  const entry = makeAuditEntry(input);
  const path = opts.path ?? auditLogPath();
  const line = JSON.stringify(entry) + "\n";
  pending = pending
    .then(async () => {
      await mkdir(join(path, ".."), { recursive: true }).catch(() => undefined);
      await appendFile(path, line, "utf8");
    })
    .catch(() => undefined);
  return pending;
}

/** Wait for all queued audit writes to settle (best-effort; never rejects). */
export async function flushAudit(): Promise<void> {
  try { await pending; } catch { /* never fail callers */ }
}

/**
 * Read the last `limit` valid audit entries from the JSONL file. Never throws;
 * missing/unreadable/malformed lines yield an empty array / are skipped.
 */
export async function readAuditTail(limit: number = AUDIT_TAIL_DEFAULT, dir?: string): Promise<AuditEntry[]> {
  await flushAudit();
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : AUDIT_TAIL_DEFAULT;
  try {
    const raw = await readFile(auditLogPath(dir), "utf8");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const out: AuditEntry[] = [];
    for (let i = lines.length - 1; i >= 0 && out.length < max; i -= 1) {
      try {
        const parsed = JSON.parse(lines[i]!) as unknown;
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          out.push(parsed as AuditEntry);
        }
      } catch { /* skip malformed line */ }
    }
    return out.reverse();
  } catch {
    return [];
  }
}

/** Alias: tailAudit. */
export const tailAudit = readAuditTail;
