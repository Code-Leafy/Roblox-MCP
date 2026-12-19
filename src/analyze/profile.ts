// Copyright (c) 2026 Code-Leafy. MIT License - see LICENSE.
// Per-place game profile store: merged/deduped inventories accumulated from
// the source analyzer, bytecode parser, and runtime discovery payloads.
// One versioned JSON file per placeId, atomic tmp+rename writes, in-process
// per-place write queue. Validation uses zod (a direct dependency).
//
// Retention / prune
// -----------------
// prune({maxProfiles?, maxAgeMs?, nowFn?}) removes profiles oldest-updatedAt
// first until both caps hold, returning {removed, kept}:
//  - maxProfiles (prune default 50, DEFAULT_PRUNE_MAX_PROFILES): keep at most
//    this many profile files in the directory.
//  - maxAgeMs (prune default 90 days, DEFAULT_PRUNE_MAX_AGE_MS): drop profiles
//    whose updatedAt is older than now - maxAgeMs (strict >). 0 DISABLES age
//    eviction (otherwise 0 would wipe the store).
//  - nowFn defaults to Date.now; inject it to test age eviction.
//  - A file that cannot be parsed (corrupt JSON / schema) is tolerated, never
//    an error: it has unknown age, so age eviction keeps it, while count
//    eviction sorts it as the oldest (it is removed first when over the count
//    cap). Only `*.json` files with a valid placeId-shaped name are candidates;
//    anything else in the directory is never touched.
//  - unlink failures are recorded in lastErrors and the file counts as kept.
//  - prune is serialized with itself; before unlinking, each removal is
//    re-checked inside that place's ingest queue against the raw bytes read
//    at selection time, so a concurrent ingest rewrite is never deleted
//    (skipped removals count as kept). Ingest's opportunistic prune holds
//    its own place queue and re-checks that place inline.
// Construction options maxProfiles (default 1000, unchanged) and maxAgeMs
// (default 90 days) are applied opportunistically at the end of every ingest,
// so normal use keeps the directory bounded without an explicit prune call.
// prune({}) uses ITS OWN defaults (50 / 90d) rather than the constructor
// values; pass {maxProfiles: store.maxProfiles, maxAgeMs: store.maxAgeMs} to
// apply exactly the configured policy.
//
// History / versions (additive)
// -----------------------------
// Every ingest that CHANGES the merged inventories appends one history entry
// `{ at, summary, hash, values? }` and persists it in the same atomic write:
//  - `hash` is sha256 over a stable stringify (sorted keys) of `inventories`.
//  - `summary` is the per-kind count map (scripts/remotes/urls/services/tags/
//    gui/modules/constants.strings/constants.numbers + derived `constants` and
//    `total`).
//  - `values` is an optional bounded snapshot (HISTORY_SNAPSHOT_CAP strings per
//    kind) so `diffHistory` can report string-level added/removed sets; it is
//    omitted in `listHistory` output to keep that cheap.
//  - An ingest whose hash equals the newest entry's hash appends nothing
//    (identical inventories are not a new version), so history length grows
//    only on real change.
//  - The list is capped at `maxHistory` (constructor, default 20), oldest
//    entries dropped first. `maxHistory: 0` disables history recording.
//  - `history` is read tolerantly: entries that are malformed are dropped
//    instead of failing the whole profile (corrupt history never loses data).
// `listHistory(placeId)` returns entries oldest-first; `diffHistory(placeId,
// indexA?, indexB?)` compares two entries (default: previous -> newest) as
// count deltas plus capped string-set added/removed per kind.
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

export class ProfileError extends Error {
  code: string;
  constructor(message: string, code: string = "profile-error") {
    super(message);
    this.name = "ProfileError";
    this.code = code;
  }
}

export interface ProfileMeta {
  placeName?: string;
  universeId?: number;
  capturedAt?: string;
  [key: string]: unknown;
}

export interface ProfileInventories {
  scripts: string[];
  remotes: string[];
  urls: string[];
  services: string[];
  tags: string[];
  gui: string[];
  modules: string[];
  constants: { strings: string[]; numbers: number[] };
}

export interface ProfileHistoryEntry {
  /** ISO timestamp of the ingest that produced this version. */
  at: string;
  /** Per-kind counts for this version (plus derived `constants` / `total`). */
  summary: Record<string, number>;
  /** sha256 (hex) of the stable-stringified `inventories` at this version. */
  hash: string;
  /** Optional bounded per-kind string snapshot enabling string-level diffs. */
  values?: Record<string, string[]>;
}

export interface ProfileHistoryPoint {
  index: number;
  at: string;
  hash: string;
}

export interface ProfileHistoryDiff {
  placeId: string;
  from: ProfileHistoryPoint | null;
  to: ProfileHistoryPoint | null;
  /** True when the two versions' hashes differ (inventories changed). */
  changed: boolean;
  hashChanged: boolean;
  /** Per-kind count delta: to - from (union of summary keys). */
  counts: Record<string, { from: number; to: number; delta: number }>;
  /** String-level set diffs, per kind, capped at HISTORY_DIFF_CAP entries. */
  added: Record<string, string[]>;
  removed: Record<string, string[]>;
  /** True when that kind's added/removed list was cut at HISTORY_DIFF_CAP. */
  truncated: Record<string, boolean>;
  /** False when either version lacks a bounded snapshot (added/removed empty). */
  detailAvailable: boolean;
}

/** First-class "what changed" view over two history entries (see whatChanged). */
export interface ProfileWhatChanged {
  placeId: string;
  from: ProfileHistoryPoint | null;
  to: ProfileHistoryPoint | null;
  counts: {
    scripts: { from: number; to: number; delta: number };
    remotes: { from: number; to: number; delta: number };
    urls: { from: number; to: number; delta: number };
    constants: { from: number; to: number; delta: number };
  };
  changes: {
    addedScripts: string[];
    removedScripts: string[];
    addedRemotes: string[];
    removedRemotes: string[];
    addedUrls: string[];
    removedUrls: string[];
  };
  /** Per-kind true when that kind's added/removed list was cut at HISTORY_DIFF_CAP. */
  truncated: { scripts: boolean; remotes: boolean; urls: boolean; constants: boolean };
  /** Degradation notes (e.g. a kind's snapshot values unavailable for an entry). */
  notes: string[];
}

export interface GameProfile {
  schemaVersion: 1;
  placeId: string;
  updatedAt: string;
  meta: ProfileMeta;
  inventories: ProfileInventories;
  truncated: boolean;
  truncatedKinds: string[];
  /** Additive version history (capped at maxHistory, oldest dropped first). */
  history?: ProfileHistoryEntry[];
  [key: string]: unknown;
}

export type IngestMeta = ProfileMeta;

export interface IngestInput {
  sourceAnalysis?: unknown;
  bytecode?: unknown;
  discovery?: Record<string, unknown>;
  meta?: IngestMeta;
}

export interface ProfileSummary {
  placeId: string;
  updatedAt: string;
  counts: Record<string, number>;
}

export interface ProfileSearchResult {
  placeId: string;
  kind: string;
  value: string;
  score: number;
}

export interface ProfileDiff {
  added: Record<string, string[]>;
  removed: Record<string, string[]>;
  common: number;
}

export interface GameProfileStoreOptions {
  dir?: string;
  /** Count cap applied to the directory on every ingest (default 1000). */
  maxProfiles?: number;
  maxEntriesPerKind?: number;
  /** Age cap applied on every ingest (default 90 days; 0 disables). */
  maxAgeMs?: number;
  /** Version history entries kept per place (default 20; 0 disables history). */
  maxHistory?: number;
}

export interface PruneOptions {
  /** Keep at most this many profile files (default 50). */
  maxProfiles?: number;
  /** Drop profiles older than this many ms (default 90 days; 0 disables). */
  maxAgeMs?: number;
  /** Clock seam; default Date.now. */
  nowFn?: () => number;
}

export interface PruneResult {
  /** placeIds whose profile file was removed, sorted ascending. */
  removed: string[];
  /** Profile files still present in the directory after pruning. */
  kept: number;
}

/** Default prune count cap (prune({}) only; constructor default stays 1000). */
export const DEFAULT_PRUNE_MAX_PROFILES = 50;
/** Default prune age cap: 90 days. */
export const DEFAULT_PRUNE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
/** Default number of history versions kept per place. */
export const DEFAULT_MAX_HISTORY = 20;
/** Max strings per kind kept in a history entry's bounded snapshot. */
export const HISTORY_SNAPSHOT_CAP = 200;
/** Max added/removed strings per kind returned by diffHistory. */
export const HISTORY_DIFF_CAP = 100;

const KIND_KEYS = ["scripts", "remotes", "urls", "services", "tags", "gui", "modules"] as const;
type StringKind = (typeof KIND_KEYS)[number];
const FLAT_KINDS: string[] = [...KIND_KEYS, "constants.strings", "constants.numbers"];

const metaSchema = z
  .object({
    placeName: z.string().optional(),
    universeId: z.number().finite().optional(),
    capturedAt: z.string().optional(),
  })
  .passthrough();

const inventoriesSchema = z.object({
  scripts: z.array(z.string()),
  remotes: z.array(z.string()),
  urls: z.array(z.string()),
  services: z.array(z.string()),
  tags: z.array(z.string()),
  gui: z.array(z.string()),
  modules: z.array(z.string()),
  constants: z.object({
    strings: z.array(z.string()),
    numbers: z.array(z.number().finite()),
  }),
});

const profileSchema = z.object({
  schemaVersion: z.literal(1),
  placeId: z.string().min(1),
  updatedAt: z.string().min(1),
  meta: metaSchema.default({}),
  inventories: inventoriesSchema,
  truncated: z.boolean().optional().default(false),
  truncatedKinds: z.array(z.string()).optional().default([]),
});

const ingestSchema = z.object({
  sourceAnalysis: z.record(z.string(), z.unknown()).optional(),
  bytecode: z.record(z.string(), z.unknown()).optional(),
  discovery: z.record(z.string(), z.unknown()).optional(),
  meta: metaSchema.optional(),
});

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedStrings(values: Iterable<string>): string[] {
  return Array.from(new Set(values)).sort(cmpStr);
}

function sortedNumbers(values: Iterable<number>): number[] {
  const nums: number[] = [];
  for (const n of values) if (typeof n === "number" && Number.isFinite(n)) nums.push(n);
  return Array.from(new Set(nums)).sort((a: number, b: number) => a - b);
}

/** Extract candidate strings from a single unknown inventory item. */
function extractStrings(item: unknown, out: string[]): void {
  if (typeof item === "string") {
    if (item.length > 0) out.push(item);
    return;
  }
  if (typeof item === "number" && Number.isFinite(item)) {
    out.push(String(item));
    return;
  }
  if (!isRecord(item)) return;
  for (const key of ["path", "name", "value", "target", "title", "className", "id"]) {
    const v = item[key];
    if (typeof v === "string" && v.length > 0) out.push(v);
    else if (typeof v === "number" && Number.isFinite(v)) out.push(String(v));
  }
}

function extractFromArray(value: unknown, out: string[]): void {
  if (!Array.isArray(value)) return;
  for (const item of value) extractStrings(item, out);
}

function extractNumbers(value: unknown, out: number[]): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (typeof item === "number" && Number.isFinite(item)) out.push(item);
    else if (isRecord(item) && typeof item["value"] === "number" && Number.isFinite(item["value"] as number)) {
      out.push(item["value"] as number);
    } else if (typeof item === "string" && item.trim() !== "" && Number.isFinite(Number(item))) {
      out.push(Number(item));
    }
  }
}

function emptyInventories(): ProfileInventories {
  return {
    scripts: [], remotes: [], urls: [], services: [], tags: [], gui: [], modules: [],
    constants: { strings: [], numbers: [] },
  };
}

// --- History helpers -------------------------------------------------------

/** Deterministic JSON: object keys sorted, undefined members omitted. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    return typeof s === "string" ? s : "null";
  }
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v === undefined ? null : v)).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).filter((k) => rec[k] !== undefined).sort(cmpStr);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(",")}}`;
}

/** sha256 hex of the stable-stringified inventories. */
function hashInventories(inv: ProfileInventories): string {
  return createHash("sha256").update(stableStringify(inv), "utf8").digest("hex");
}

/** Per-kind counts (+ derived `constants` and `total`) for a history entry. */
function summarizeInventories(inv: ProfileInventories): Record<string, number> {
  const out: Record<string, number> = {};
  let total = 0;
  for (const k of KIND_KEYS) {
    out[k] = inv[k].length;
    total += inv[k].length;
  }
  out["constants.strings"] = inv.constants.strings.length;
  out["constants.numbers"] = inv.constants.numbers.length;
  out["constants"] = inv.constants.strings.length + inv.constants.numbers.length;
  total += out["constants"];
  out["total"] = total;
  return out;
}

/** Bounded per-kind string snapshot (values as strings; numbers stringified). */
function snapshotInventories(inv: ProfileInventories): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const k of KIND_KEYS) out[k] = inv[k].slice(0, HISTORY_SNAPSHOT_CAP);
  out["constants.strings"] = inv.constants.strings.slice(0, HISTORY_SNAPSHOT_CAP);
  out["constants.numbers"] = inv.constants.numbers.slice(0, HISTORY_SNAPSHOT_CAP).map(String);
  return out;
}

/** Tolerant history reader: malformed entries are dropped, never fatal. */
function sanitizeHistory(raw: unknown): ProfileHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: ProfileHistoryEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const at = item["at"];
    const hash = item["hash"];
    const summaryRaw = item["summary"];
    if (typeof at !== "string" || at.length === 0) continue;
    if (typeof hash !== "string" || hash.length === 0) continue;
    if (!isRecord(summaryRaw)) continue;
    const summary: Record<string, number> = {};
    for (const [k, v] of Object.entries(summaryRaw)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      if (typeof v === "number" && Number.isFinite(v)) summary[k] = v;
    }
    const entry: ProfileHistoryEntry = { at, summary, hash };
    const valuesRaw = item["values"];
    if (isRecord(valuesRaw)) {
      const values: Record<string, string[]> = {};
      for (const [k, v] of Object.entries(valuesRaw)) {
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
        if (!Array.isArray(v)) continue;
        values[k] = v.filter((s): s is string => typeof s === "string").slice(0, HISTORY_SNAPSHOT_CAP);
      }
      entry.values = values;
    }
    out.push(entry);
  }
  return out;
}

function validatePlaceId(placeId: string | number): string {
  const id = typeof placeId === "number" ? String(placeId) : placeId;
  if (typeof id !== "string" || id.length === 0) {
    throw new ProfileError("placeId must be a non-empty string or number", "invalid-place-id");
  }
  // Strict allow-list: rejects "../evil", separators, dots, null bytes, etc.
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    throw new ProfileError(`invalid placeId ${JSON.stringify(id)}: only [A-Za-z0-9_-] allowed`, "invalid-place-id");
  }
  return id;
}

function validateCap(v: number | undefined, fallback: number, name: string): number {
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
    throw new ProfileError(`${name} must be a non-negative finite number`, "invalid-option");
  }
  return Math.floor(v);
}

export class GameProfileStore {
  dir: string;
  maxProfiles: number;
  maxEntriesPerKind: number;
  /** Age cap applied at end of ingest (default 90 days; 0 disables). */
  maxAgeMs: number;
  /** History versions kept per place (default 20; 0 disables history). */
  maxHistory: number;
  lastErrors: string[] = [];
  private queues = new Map<string, Promise<void>>();
  private pruneTail: Promise<void> = Promise.resolve();
  private tmpCounter = 0;

  constructor(opts?: GameProfileStoreOptions) {
    const o = opts ?? {};
    this.dir = o.dir !== undefined ? path.resolve(o.dir) : path.resolve(process.cwd(), ".roblox-mcp", "profiles");
    this.maxEntriesPerKind = validateCap(o.maxEntriesPerKind, 10000, "maxEntriesPerKind");
    this.maxProfiles = validateCap(o.maxProfiles, 1000, "maxProfiles");
    this.maxAgeMs = validateCap(o.maxAgeMs, DEFAULT_PRUNE_MAX_AGE_MS, "maxAgeMs");
    this.maxHistory = validateCap(o.maxHistory, DEFAULT_MAX_HISTORY, "maxHistory");
  }

  private fileFor(placeId: string): string {
    return path.join(this.dir, `${placeId}.json`);
  }

  /** Back-compat alias for collected read errors. */
  get errors(): string[] {
    return this.lastErrors;
  }

  private enqueue<T>(placeId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(placeId) ?? Promise.resolve();
    const run = prev.then(task, task);
    const tail: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(placeId, tail);
    void tail.then(() => {
      if (this.queues.get(placeId) === tail) this.queues.delete(placeId);
    });
    return run;
  }

  private async readProfile(placeId: string): Promise<GameProfile | null> {
    let raw: string;
    try {
      raw = await readFile(this.fileFor(placeId), "utf8");
    } catch {
      return null; // missing (or unreadable-as-missing) is not corruption
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (e) {
      this.lastErrors.push(`${placeId}: corrupt profile JSON: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
    const check = profileSchema.safeParse(parsed);
    if (!check.success || check.data.placeId !== placeId) {
      this.lastErrors.push(
        `${placeId}: corrupt profile schema: ${check.success ? "placeId mismatch" : check.error.issues.map((i) => i.message).join("; ")}`,
      );
      return null;
    }
    const profile = check.data as GameProfile;
    // History is deliberately validated separately (tolerant): a malformed
    // history entry is dropped, it never invalidates the whole profile.
    profile.history = sanitizeHistory(isRecord(parsed) ? parsed["history"] : undefined);
    return profile;
  }

  private async writeProfile(profile: GameProfile): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const target = this.fileFor(profile.placeId);
    const tmp = `${target}.${process.pid}.${++this.tmpCounter}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(profile, null, 2) + "\n", "utf8");
      await rename(tmp, target);
    } catch (e) {
      try { await unlink(tmp); } catch { /* best effort */ }
      throw e;
    }
  }

  /** Extract inventories from analyzer/bytecode/discovery inputs into `acc`. */
  private extract(input: IngestInput, acc: ProfileInventories): void {
    const sa = input.sourceAnalysis;
    if (isRecord(sa)) {
      const strs: string[] = [];
      extractFromArray(sa["strings"], strs);
      // strings entries are {value,...}; extractStrings covers value but also
      // picks up e.g. confidence? No: keys limited to path/name/value/... so fine.
      acc.constants.strings.push(...strs);
      const nums: number[] = [];
      extractNumbers(sa["numbers"], nums);
      acc.constants.numbers.push(...nums);
      extractFromArray(sa["urls"], acc.urls);
      extractFromArray(sa["remoteNames"], acc.remotes);
      extractFromArray(sa["remote_names"], acc.remotes);
      extractFromArray(sa["remotes"], acc.remotes);
      // requires targets are module/script names: string targets -> modules,
      // numeric ids -> scripts (as strings).
      if (Array.isArray(sa["requires"])) {
        for (const r of sa["requires"] as unknown[]) {
          if (typeof r === "string") acc.modules.push(r);
          else if (typeof r === "number") acc.scripts.push(String(r));
          else if (isRecord(r)) {
            const t = r["target"];
            if (typeof t === "string" && t.length > 0) acc.modules.push(t);
            else if (typeof t === "number" && Number.isFinite(t)) acc.scripts.push(String(t));
            else extractStrings(r, acc.modules);
          }
        }
      }
      if (Array.isArray(sa["decoded"])) {
        for (const d of sa["decoded"] as unknown[]) {
          if (isRecord(d) && typeof d["decoded"] === "string") acc.constants.strings.push(d["decoded"]);
        }
      }
    }

    const bc = input.bytecode;
    if (isRecord(bc)) {
      const strs: string[] = [];
      extractFromArray(bc["strings"], strs);
      acc.constants.strings.push(...strs);
      if (Array.isArray(bc["protos"])) {
        for (const p of bc["protos"] as unknown[]) {
          if (!isRecord(p)) continue;
          for (const nameKey of ["name", "debugName", "protoName"]) {
            const nv = p[nameKey];
            if (typeof nv === "string" && nv.length > 0) acc.scripts.push(nv);
          }
          const c = p["constants"];
          if (isRecord(c)) {
            const cs: string[] = [];
            if (Array.isArray(c["strings"])) {
              for (const s of c["strings"] as unknown[]) if (typeof s === "string") cs.push(s);
            }
            acc.constants.strings.push(...cs);
            const cn: number[] = [];
            extractNumbers(c["numbers"], cn);
            acc.constants.numbers.push(...cn);
          } else if (Array.isArray(c)) {
            extractFromArray(c, acc.constants.strings);
          }
        }
      }
      // Direct constants shape fallback.
      if (isRecord(bc["constants"])) {
        const c = bc["constants"] as Record<string, unknown>;
        const cs: string[] = [];
        extractFromArray(c["strings"], cs);
        acc.constants.strings.push(...cs);
        const cn: number[] = [];
        extractNumbers(c["numbers"], cn);
        acc.constants.numbers.push(...cn);
      }
    }

    let disc: Record<string, unknown> | undefined = input.discovery;
    if (disc) {
      // Unwrap one container level: {data|result|payload: {...}}.
      for (const wrap of ["data", "result", "payload"]) {
        const inner: unknown = disc[wrap];
        if (isRecord(inner)) disc = { ...inner, ...disc };
      }
      const map: Record<string, StringKind[] | "urls"> = {
        remotes: ["remotes"], remote: ["remotes"], remote_events: ["remotes"],
        scripts: ["scripts"], script: ["scripts"],
        services: ["services"], service: ["services"],
        tags: ["tags"], tag: ["tags"],
        gui: ["gui"], guiElements: ["gui"], screenGuis: ["gui"], ui: ["gui"],
        modules: ["modules"], module: ["modules"], moduleScripts: ["modules"],
        urls: ["urls"], url: ["urls"],
      };
      for (const [key, kinds] of Object.entries(map)) {
        if (!(key in disc)) continue;
        for (const kind of kinds) {
          if (kind === "urls") extractFromArray(disc[key], acc.urls);
          else extractFromArray(disc[key], acc[kind as StringKind]);
        }
      }
      if (isRecord(disc["constants"])) {
        const c = disc["constants"] as Record<string, unknown>;
        const cs: string[] = [];
        extractFromArray(c["strings"], cs);
        acc.constants.strings.push(...cs);
        const cn: number[] = [];
        extractNumbers(c["numbers"], cn);
        acc.constants.numbers.push(...cn);
      }
    }
  }

  /** Next history list for an ingest: append only when inventories changed. */
  private nextHistory(prevRaw: unknown, inventories: ProfileInventories, at: string): ProfileHistoryEntry[] {
    if (this.maxHistory === 0) return [];
    const prev = sanitizeHistory(prevRaw);
    const hash = hashInventories(inventories);
    const last = prev[prev.length - 1];
    if (last !== undefined && last.hash === hash) return prev; // identical inventories: not a new version
    const entry: ProfileHistoryEntry = {
      at,
      summary: summarizeInventories(inventories),
      hash,
      values: snapshotInventories(inventories),
    };
    const next = [...prev, entry];
    return next.length > this.maxHistory ? next.slice(next.length - this.maxHistory) : next;
  }

  async ingest(placeId: string | number, input: IngestInput): Promise<GameProfile> {
    const id = validatePlaceId(placeId);
    if (!isRecord(input)) throw new ProfileError("ingest input must be an object", "invalid-input");
    const check = ingestSchema.safeParse(input);
    if (!check.success) {
      throw new ProfileError(
        `invalid ingest input: ${check.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
        "invalid-input",
      );
    }
    const clean: IngestInput = {
      sourceAnalysis: input.sourceAnalysis,
      bytecode: input.bytecode,
      discovery: input.discovery as Record<string, unknown> | undefined,
      meta: (input.meta ?? {}) as IngestMeta,
    };
    return this.enqueue(id, async () => {
      const existing = await this.readProfile(id);
      const acc: ProfileInventories = emptyInventories();
      if (existing) {
        for (const k of KIND_KEYS) acc[k].push(...existing.inventories[k]);
        acc.constants.strings.push(...existing.inventories.constants.strings);
        acc.constants.numbers.push(...existing.inventories.constants.numbers);
      }
      this.extract(clean, acc);

      const cap = this.maxEntriesPerKind;
      const truncatedKinds = new Set<string>(existing?.truncatedKinds ?? []);
      const capStrings = (kind: string, vals: string[]): string[] => {
        const s = sortedStrings(vals);
        if (s.length > cap) { truncatedKinds.add(kind); return s.slice(0, cap); }
        return s;
      };
      const capNums = (vals: number[]): number[] => {
        const s = sortedNumbers(vals);
        if (s.length > cap) { truncatedKinds.add("constants.numbers"); return s.slice(0, cap); }
        return s;
      };

      const meta: ProfileMeta = { ...(existing?.meta ?? {}) };
      for (const [k, v] of Object.entries(clean.meta ?? {})) {
        if (v !== undefined) meta[k] = v;
      }
      if (meta.capturedAt === undefined && clean.meta?.capturedAt !== undefined) meta.capturedAt = clean.meta.capturedAt;

      const nowIso = new Date().toISOString();
      const inventories: ProfileInventories = {
        scripts: capStrings("scripts", acc.scripts),
        remotes: capStrings("remotes", acc.remotes),
        urls: capStrings("urls", acc.urls),
        services: capStrings("services", acc.services),
        tags: capStrings("tags", acc.tags),
        gui: capStrings("gui", acc.gui),
        modules: capStrings("modules", acc.modules),
        constants: {
          strings: capStrings("constants.strings", acc.constants.strings),
          numbers: capNums(acc.constants.numbers),
        },
      };
      const profile: GameProfile = {
        schemaVersion: 1,
        placeId: id,
        updatedAt: nowIso,
        meta,
        inventories,
        truncated: truncatedKinds.size > 0 || (existing?.truncated ?? false),
        truncatedKinds: Array.from(truncatedKinds).sort(cmpStr),
        history: this.nextHistory(existing?.history, inventories, nowIso),
      };
      // Validate the exact object we persist.
      const vcheck = profileSchema.safeParse(profile);
      if (!vcheck.success) {
        throw new ProfileError(`invalid profile: ${vcheck.error.issues.map((i) => i.message).join("; ")}`, "invalid-profile");
      }
      await mkdir(this.dir, { recursive: true });
      await this.writeProfile(profile);
      // Opportunistic retention: the policy configured on the store
      // (maxProfiles, maxAgeMs) is applied after every write. Runs inside
      // this place's queue, so pass heldPlace=id to avoid self-deadlock when
      // prune re-acquires per-place queues for its re-check. Deliberately
      // NOT routed through enqueuePrune/pruneTail: an external prune holding
      // pruneTail may be queued on THIS place's queue awaiting this ingest;
      // waiting for pruneTail here would deadlock that cycle. Concurrent
      // pruneNow runs stay safe because removals re-check raw bytes inside
      // the per-place queue (and a second unlink attempt no-ops/fails soft).
      await this.pruneNow(this.maxProfiles, this.maxAgeMs, Date.now(), id);
      return profile;
    });
  }

  /**
   * Prune profiles by count and age. See the module header for the full
   * semantics; corrupt files are tolerated (never dated by age, evicted first
   * by count).
   */
  async prune(opts?: PruneOptions): Promise<PruneResult> {
    const raw: unknown = opts === undefined ? {} : opts;
    if (!isRecord(raw)) throw new ProfileError("prune options must be an object", "invalid-input");
    const o = raw as PruneOptions;
    const maxProfiles = validateCap(o.maxProfiles, DEFAULT_PRUNE_MAX_PROFILES, "maxProfiles");
    const maxAgeMs = validateCap(o.maxAgeMs, DEFAULT_PRUNE_MAX_AGE_MS, "maxAgeMs");
    const nowFn = o.nowFn ?? Date.now;
    if (typeof nowFn !== "function") throw new ProfileError("nowFn must be a function", "invalid-option");
    const now = nowFn();
    if (typeof now !== "number" || !Number.isFinite(now)) {
      throw new ProfileError("nowFn must return a finite number", "invalid-option");
    }
    return this.enqueuePrune(() => this.pruneNow(maxProfiles, maxAgeMs, now));
  }

  private enqueuePrune<T>(task: () => Promise<T>): Promise<T> {
    const run = this.pruneTail.then(task, task);
    this.pruneTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async pruneNow(maxProfiles: number, maxAgeMs: number, now: number, heldPlaceId?: string): Promise<PruneResult> {
    let files: string[];
    try {
      files = await readdir(this.dir);
    } catch {
      return { removed: [], kept: 0 };
    }
    interface Entry {
      file: string;
      placeId: string;
      /** null = unknown age (corrupt/unreadable): kept by age, oldest by count. */
      updatedAt: number | null;
      /** Raw content at selection time; removal re-checks it (see below). */
      raw: string | null;
    }
    const updatedAtOf = (raw: string | null): number | null => {
      if (raw === null) return null;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!isRecord(parsed)) return null;
        const u = parsed["updatedAt"];
        if (typeof u !== "string" || u.length === 0) return null;
        const ms = Date.parse(u);
        return Number.isFinite(ms) ? ms : null;
      } catch { return null; }
    };
    const entries: Entry[] = [];
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      const id = f.slice(0, -".json".length);
      if (!/^[A-Za-z0-9_-]+$/.test(id)) continue;
      let raw: string | null = null;
      try { raw = await readFile(this.fileFor(id), "utf8"); } catch { raw = null; }
      entries.push({ file: f, placeId: id, updatedAt: updatedAtOf(raw), raw });
    }

    const toRemove: Entry[] = [];
    const survivors: Entry[] = [];
    for (const e of entries) {
      const expired = maxAgeMs > 0 && e.updatedAt !== null && now - e.updatedAt > maxAgeMs;
      if (expired) toRemove.push(e);
      else survivors.push(e);
    }
    if (survivors.length > maxProfiles) {
      const oldestFirst = [...survivors].sort((a, b) => {
        const ta = a.updatedAt === null ? Number.NEGATIVE_INFINITY : a.updatedAt;
        const tb = b.updatedAt === null ? Number.NEGATIVE_INFINITY : b.updatedAt;
        return ta - tb || cmpStr(a.file, b.file);
      });
      const excess = survivors.length - maxProfiles;
      for (let i = 0; i < excess; i += 1) {
        const e = oldestFirst[i] as Entry;
        toRemove.push(e);
        const idx = survivors.indexOf(e);
        if (idx >= 0) survivors.splice(idx, 1);
      }
    }

    const removed: string[] = [];
    // Race guard: selection read a snapshot; a concurrent ingest for the
    // same place (serialized on the per-place queue, which prune does NOT
    // hold) may have written a fresh profile after selection. Re-check the
    // raw bytes inside that place's queue before unlinking: if the file
    // changed, skip removal (correctness over hitting the cap exactly).
    // ingest's opportunistic prune holds its own place queue, so for that
    // place the re-check runs inline (heldPlaceId) instead of deadlocking.
    const removeIfUnchanged = async (e: Entry): Promise<boolean> => {
      let current: string | null = null;
      try { current = await readFile(this.fileFor(e.placeId), "utf8"); } catch { return false; }
      if (current !== e.raw) return false; // rewritten concurrently: keep
      try {
        await unlink(path.join(this.dir, e.file));
        return true;
      } catch (err) {
        this.lastErrors.push(
          `${e.placeId}: prune could not remove profile: ${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      }
    };
    for (const e of toRemove) {
      const didRemove = e.placeId === heldPlaceId
        ? await removeIfUnchanged(e)
        : await this.enqueue(e.placeId, () => removeIfUnchanged(e));
      if (didRemove) removed.push(e.placeId);
    }
    removed.sort(cmpStr);
    return { removed, kept: entries.length - removed.length };
  }

  async get(placeId: string | number): Promise<GameProfile | null> {
    const id = validatePlaceId(placeId);
    // Go through the queue so a read never observes a half-queued sequence oddly.
    return this.enqueue(id, () => this.readProfile(id));
  }

  async list(): Promise<ProfileSummary[]> {
    let files: string[];
    try {
      files = await readdir(this.dir);
    } catch {
      return [];
    }
    const summaries: ProfileSummary[] = [];
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      const id = f.slice(0, -".json".length);
      if (!/^[A-Za-z0-9_-]+$/.test(id)) continue;
      const p = await this.readProfile(id);
      if (!p) continue;
      const counts: Record<string, number> = {};
      for (const k of KIND_KEYS) counts[k] = p.inventories[k].length;
      counts["constants.strings"] = p.inventories.constants.strings.length;
      counts["constants.numbers"] = p.inventories.constants.numbers.length;
      summaries.push({ placeId: p.placeId, updatedAt: p.updatedAt, counts });
    }
    summaries.sort((a, b) => cmpStr(a.placeId, b.placeId));
    return summaries;
  }

  private flatValues(p: GameProfile): { kind: string; value: string }[] {
    const out: { kind: string; value: string }[] = [];
    for (const k of KIND_KEYS) for (const v of p.inventories[k]) out.push({ kind: k, value: v });
    for (const v of p.inventories.constants.strings) out.push({ kind: "constants.strings", value: v });
    for (const v of p.inventories.constants.numbers) out.push({ kind: "constants.numbers", value: String(v) });
    return out;
  }

  async search(query: string, opts?: { kinds?: string[]; limit?: number }): Promise<ProfileSearchResult[]> {
    if (typeof query !== "string") throw new ProfileError("search query must be a string", "invalid-input");
    const limit = validateCap(opts?.limit, 100, "limit");
    if (limit === 0 || query.length === 0) return [];
    let kindFilter: Set<string> | null = null;
    if (opts?.kinds && opts.kinds.length > 0) {
      kindFilter = new Set<string>();
      for (const k of opts.kinds) {
        if (k === "constants") { kindFilter.add("constants.strings"); kindFilter.add("constants.numbers"); }
        else kindFilter.add(k);
      }
    }
    const q = query.toLowerCase();
    const results: ProfileSearchResult[] = [];
    for (const s of await this.list()) {
      if (kindFilter && kindFilter.size === 0) continue;
      const p = await this.readProfile(s.placeId);
      if (!p) continue;
      for (const { kind, value } of this.flatValues(p)) {
        if (kindFilter && !kindFilter.has(kind)) continue;
        const lv = value.toLowerCase();
        const idx = lv.indexOf(q);
        if (idx < 0) continue;
        const score = lv === q ? 100 : idx === 0 ? 50 : 10;
        results.push({ placeId: p.placeId, kind, value, score });
      }
    }
    results.sort(
      (a, b) => b.score - a.score || cmpStr(a.placeId, b.placeId) || cmpStr(a.kind, b.kind) || cmpStr(a.value, b.value),
    );
    return results.slice(0, limit);
  }

  async diff(placeIdA: string | number, placeIdB: string | number): Promise<ProfileDiff> {
    const a = await this.get(placeIdA);
    const b = await this.get(placeIdB);
    const empty = (): GameProfile => ({
      schemaVersion: 1, placeId: "", updatedAt: "", meta: {}, inventories: emptyInventories(),
      truncated: false, truncatedKinds: [],
    });
    const pa = a ?? empty();
    const pb = b ?? empty();
    const added: Record<string, string[]> = {};
    const removed: Record<string, string[]> = {};
    let common = 0;
    const sets = (p: GameProfile) => {
      const m = new Map<string, Set<string>>();
      for (const kind of KIND_KEYS) m.set(kind, new Set(p.inventories[kind]));
      m.set("constants.strings", new Set(p.inventories.constants.strings));
      m.set("constants.numbers", new Set(p.inventories.constants.numbers.map(String)));
      return m;
    };
    const ma = sets(pa);
    const mb = sets(pb);
    for (const kind of FLAT_KINDS) {
      const sa = ma.get(kind) ?? new Set<string>();
      const sb = mb.get(kind) ?? new Set<string>();
      added[kind] = Array.from(sb).filter((v) => !sa.has(v)).sort(cmpStr);
      removed[kind] = Array.from(sa).filter((v) => !sb.has(v)).sort(cmpStr);
      for (const v of sa) if (sb.has(v)) common++;
    }
    return { added, removed, common };
  }

  /**
   * Version history for a place, oldest first. Returns shallow copies of
   * `{ at, summary, hash }` (the bounded `values` snapshot is intentionally
   * omitted here). Unknown place / no history -> `[]`.
   */
  async listHistory(placeId: string | number): Promise<ProfileHistoryEntry[]> {
    const id = validatePlaceId(placeId);
    const p = await this.get(id);
    return sanitizeHistory(p?.history).map((e) => ({ at: e.at, summary: { ...e.summary }, hash: e.hash }));
  }

  /**
   * Compare two history entries of a place. Indexes default to
   * `from = last-1`, `to = last` (so the default is "previous version ->
   * newest"; with a single entry both point at it and nothing changed).
   * Returns the count delta per kind (`to - from`) and, when both versions
   * carry the bounded snapshot, string-level added/removed sets per kind
   * (each sorted and capped at HISTORY_DIFF_CAP, with per-kind `truncated`).
   */
  async diffHistory(placeId: string | number, indexA?: number, indexB?: number): Promise<ProfileHistoryDiff> {
    const id = validatePlaceId(placeId);
    const p = await this.get(id);
    const history = sanitizeHistory(p?.history);
    const added: Record<string, string[]> = {};
    const removed: Record<string, string[]> = {};
    const truncated: Record<string, boolean> = {};
    const counts: Record<string, { from: number; to: number; delta: number }> = {};
    for (const k of FLAT_KINDS) {
      added[k] = [];
      removed[k] = [];
      truncated[k] = false;
      counts[k] = { from: 0, to: 0, delta: 0 };
    }
    if (history.length === 0) {
      return { placeId: id, from: null, to: null, changed: false, hashChanged: false, counts, added, removed, truncated, detailAvailable: false };
    }
    const bIdx = indexB === undefined ? history.length - 1 : indexB;
    const aIdx = indexA === undefined ? Math.max(0, bIdx - 1) : indexA;
    const inRange = (i: unknown): i is number =>
      typeof i === "number" && Number.isInteger(i) && i >= 0 && i < history.length;
    if (!inRange(aIdx) || !inRange(bIdx)) {
      throw new ProfileError(`history index out of range (0..${history.length - 1})`, "invalid-input");
    }
    const from = history[aIdx] as ProfileHistoryEntry;
    const to = history[bIdx] as ProfileHistoryEntry;
    const kinds = new Set<string>(FLAT_KINDS);
    for (const k of Object.keys(from.summary)) kinds.add(k);
    for (const k of Object.keys(to.summary)) kinds.add(k);
    for (const k of kinds) {
      const f = from.summary[k] ?? 0;
      const t = to.summary[k] ?? 0;
      counts[k] = { from: f, to: t, delta: t - f };
    }
    const detailAvailable = from.values !== undefined && to.values !== undefined;
    if (detailAvailable) {
      for (const kind of FLAT_KINDS) {
        const sa = new Set(from.values?.[kind] ?? []);
        const sb = new Set(to.values?.[kind] ?? []);
        const add = Array.from(sb).filter((v) => !sa.has(v)).sort(cmpStr);
        const rem = Array.from(sa).filter((v) => !sb.has(v)).sort(cmpStr);
        if (add.length > HISTORY_DIFF_CAP || rem.length > HISTORY_DIFF_CAP) truncated[kind] = true;
        added[kind] = add.slice(0, HISTORY_DIFF_CAP);
        removed[kind] = rem.slice(0, HISTORY_DIFF_CAP);
      }
    }
    const hashChanged = from.hash !== to.hash;
    return {
      placeId: id,
      from: { index: aIdx, at: from.at, hash: from.hash },
      to: { index: bIdx, at: to.at, hash: to.hash },
      changed: hashChanged,
      hashChanged,
      counts,
      added,
      removed,
      truncated,
      detailAvailable,
    };
  }

  /**
   * First-class "what changed" between two history versions, built on
   * diffHistory (same defaults: previous -> newest; unknown place mirrors
   * diffHistory's null/null, zero-counts result). Added/removed name lists
   * come from the entries' bounded `values` snapshots via diffHistory; when
   * a kind's values are absent in either entry the lists stay empty (no
   * fabrication) and a note explains the degradation.
   */
  async whatChanged(placeId: string | number, fromIndex?: number, toIndex?: number): Promise<ProfileWhatChanged> {
    const id = validatePlaceId(placeId);
    const diff = await this.diffHistory(id, fromIndex, toIndex);
    const zero = { from: 0, to: 0, delta: 0 };
    const pick = (kind: string) => diff.counts[kind] ?? { ...zero };
    const constantsCount = diff.counts["constants"] ?? {
      from: (diff.counts["constants.strings"]?.from ?? 0) + (diff.counts["constants.numbers"]?.from ?? 0),
      to: (diff.counts["constants.strings"]?.to ?? 0) + (diff.counts["constants.numbers"]?.to ?? 0),
      delta:
        (diff.counts["constants.strings"]?.delta ?? 0) + (diff.counts["constants.numbers"]?.delta ?? 0),
    };
    const notes: string[] = [];
    const changes: ProfileWhatChanged["changes"] = {
      addedScripts: [], removedScripts: [], addedRemotes: [], removedRemotes: [], addedUrls: [], removedUrls: [],
    };
    const truncated: ProfileWhatChanged["truncated"] = {
      scripts: false, remotes: false, urls: false, constants: false,
    };
    if (diff.from === null || diff.to === null) {
      notes.push(`no history available for place ${id}`);
      return {
        placeId: id, from: diff.from, to: diff.to,
        counts: { scripts: pick("scripts"), remotes: pick("remotes"), urls: pick("urls"), constants: constantsCount },
        changes, truncated, notes,
      };
    }
    // Per-kind snapshot presence: diffHistory treats a missing kind as an
    // empty set, which would fabricate adds/removes, so clear those kinds.
    const p = await this.get(id);
    const history = sanitizeHistory(p?.history);
    const fromEntry = history[diff.from.index];
    const toEntry = history[diff.to.index];
    const kindNotes: Record<string, string> = {
      scripts: "script names unavailable for history entry",
      remotes: "remote names unavailable for history entry",
      urls: "url names unavailable for history entry",
    };
    const applyKind = (kind: "scripts" | "remotes" | "urls", addedKey: keyof ProfileWhatChanged["changes"], removedKey: keyof ProfileWhatChanged["changes"]): void => {
      const present =
        fromEntry?.values !== undefined && toEntry?.values !== undefined &&
        kind in fromEntry.values && kind in toEntry.values;
      if (!present) {
        notes.push(kindNotes[kind] as string);
        return;
      }
      changes[addedKey] = diff.added[kind] ?? [];
      changes[removedKey] = diff.removed[kind] ?? [];
      truncated[kind] = diff.truncated[kind] ?? false;
    };
    applyKind("scripts", "addedScripts", "removedScripts");
    applyKind("remotes", "addedRemotes", "removedRemotes");
    applyKind("urls", "addedUrls", "removedUrls");
    truncated.constants = (diff.truncated["constants.strings"] ?? false) || (diff.truncated["constants.numbers"] ?? false);
    return {
      placeId: id, from: diff.from, to: diff.to,
      counts: { scripts: pick("scripts"), remotes: pick("remotes"), urls: pick("urls"), constants: constantsCount },
      changes, truncated, notes,
    };
  }
}

